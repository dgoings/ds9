import json
import unittest
from urllib.parse import parse_qs

from ds9.run import Result
from ds9.tailscale_api import TailscaleAPI, TailscaleAPIError
from tests.fakes import FakeRunner

SECRET = "tskey-client-SECRET-0123"
TOKEN = "tskey-api-TOKEN-4567"
KEY = "tskey-auth-MINTED-89ab"
BASE = "https://api.tailscale.com"


def reply(status=200, body=None):
    if isinstance(body, (dict, list)):
        body = json.dumps(body)
    return status, (body or "").encode()


class FakeHTTP:
    """Records calls; answers from a list of (method, url) -> (status, body)."""

    def __init__(self, routes):
        self.routes = list(routes)
        self.calls = []

    def __call__(self, method, url, *, headers, data, timeout):
        self.calls.append({"method": method, "url": url, "headers": dict(headers), "data": data})
        for i, (m, u, response) in enumerate(self.routes):
            if m == method and u == url:
                del self.routes[i]
                return response
        raise AssertionError("unexpected %s %s" % (method, url))

    def of(self, method):
        return [c for c in self.calls if c["method"] == method]


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def token_route(expires_in=3600):
    return ("POST", BASE + "/api/v2/oauth/token",
            reply(200, {"access_token": TOKEN, "token_type": "Bearer", "expires_in": expires_in}))


def make(routes, clock=None):
    http = FakeHTTP(routes)
    return TailscaleAPI("client-id", SECRET, http=http, clock=clock or Clock()), http


def device(id, hostname, name=None, tags=("tag:sbx",), **extra):
    d = {"id": id, "hostname": hostname, "name": name or hostname + ".tail1234.ts.net", "tags": list(tags)}
    d.update(extra)
    return d


DEVICES = BASE + "/api/v2/tailnet/-/devices"


class TokenTests(unittest.TestCase):
    def test_token_request_is_form_encoded(self):
        api, http = make([token_route()])
        self.assertEqual(api.token(), TOKEN)
        call = http.calls[0]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["headers"]["Content-Type"], "application/x-www-form-urlencoded")
        self.assertEqual(parse_qs(call["data"].decode()),
                         {"client_id": ["client-id"], "client_secret": [SECRET]})

    def test_token_is_cached_until_shortly_before_expiry(self):
        clock = Clock()
        api, http = make([token_route(3600), token_route(3600)], clock)
        api.token()
        clock.now += 3600 - 61
        api.token()
        self.assertEqual(len(http.calls), 1)
        clock.now += 2  # 59s before expiry: refresh
        api.token()
        self.assertEqual(len(http.calls), 2)

    def test_requests_carry_the_bearer_token(self):
        api, http = make([token_route(), ("GET", DEVICES, reply(200, {"devices": []}))])
        api.find_nodes("host")
        self.assertEqual(http.calls[1]["headers"]["Authorization"], "Bearer " + TOKEN)


class FindNodesTests(unittest.TestCase):
    def devices(self):
        return {"devices": [
            device("1", "host"),
            device("2", "host", name="host-1.tail1234.ts.net"),
            device("3", "host-1"),
            device("4", "host2"),
            device("5", "host", tags=[]),
            device("6", "other"),
            device("7", "host-x"),
            device("8", "hostile", name="host-1x.tail1234.ts.net"),
        ]}

    def test_matches_host_and_numeric_suffix_but_not_look_alikes_or_untagged(self):
        api, _ = make([token_route(), ("GET", DEVICES, reply(200, self.devices()))])
        self.assertEqual([d["id"] for d in api.find_nodes("host")], ["1", "2", "3"])

    def test_regex_metacharacters_in_host_are_literal(self):
        body = {"devices": [device("1", "a.b"), device("2", "axb")]}
        api, _ = make([token_route(), ("GET", DEVICES, reply(200, body))])
        self.assertEqual([d["id"] for d in api.find_nodes("a.b")], ["1"])

    def test_missing_tags_are_untagged(self):
        body = {"devices": [{"id": "1", "hostname": "host", "name": "host.t.ts.net"}]}
        api, _ = make([token_route(), ("GET", DEVICES, reply(200, body))])
        self.assertEqual(api.find_nodes("host"), [])


class ListSbxNodesTests(unittest.TestCase):
    def test_lists_only_tagged_devices_in_the_documented_shape(self):
        body = {"devices": [
            device("1", "ds9-sp1-local", name="ds9-sp1-local-2.tail1234.ts.net.", connectedToControl=True,
                   lastSeen="2026-11-01T10:00:00Z"),
            device("2", "laptop", tags=[]),
            device("3", "ds9-sp2"),
        ]}
        api, _ = make([token_route(), ("GET", DEVICES + "?fields=all", reply(200, body))])
        self.assertEqual(api.list_sbx_nodes(), [
            {"id": "1", "hostname": "ds9-sp1-local", "name": "ds9-sp1-local-2.tail1234.ts.net",
             "online": True, "last_seen": "2026-11-01T10:00:00Z"},
            {"id": "3", "hostname": "ds9-sp2", "name": "ds9-sp2.tail1234.ts.net",
             "online": False, "last_seen": None},
        ])


class DeleteTests(unittest.TestCase):
    def test_delete_node(self):
        api, http = make([token_route(), ("DELETE", BASE + "/api/v2/device/abc", reply(200))])
        api.delete_node("abc")
        self.assertEqual(http.of("DELETE")[0]["headers"]["Authorization"], "Bearer " + TOKEN)

    def test_404_is_success(self):
        api, _ = make([token_route(), ("DELETE", BASE + "/api/v2/device/abc", reply(404, "{}"))])
        api.delete_node("abc")

    def test_other_errors_raise_with_method_path_status(self):
        api, _ = make([token_route(), ("DELETE", BASE + "/api/v2/device/abc", reply(403, "nope"))])
        with self.assertRaises(TailscaleAPIError) as cm:
            api.delete_node("abc")
        msg = str(cm.exception)
        self.assertIn("DELETE", msg)
        self.assertIn("/api/v2/device/abc", msg)
        self.assertIn("403", msg)

    def test_free_hostname_deletes_every_match(self):
        body = {"devices": [device("1", "host"), device("2", "host-1"), device("3", "host2")]}
        api, http = make([
            token_route(),
            ("GET", DEVICES, reply(200, body)),
            ("DELETE", BASE + "/api/v2/device/1", reply(200)),
            ("DELETE", BASE + "/api/v2/device/2", reply(200)),
        ])
        self.assertEqual(api.free_hostname("host"), ["1", "2"])
        self.assertEqual([c["url"] for c in http.of("DELETE")],
                         [BASE + "/api/v2/device/1", BASE + "/api/v2/device/2"])


class MintKeyTests(unittest.TestCase):
    KEYS = BASE + "/api/v2/tailnet/-/keys"

    def test_request_body_is_exact_and_key_is_returned(self):
        api, http = make([token_route(), ("POST", self.KEYS, reply(200, {"id": "k1", "key": KEY}))])
        self.assertEqual(api.mint_login_key(), KEY)
        call = http.calls[1]
        self.assertEqual(call["headers"]["Content-Type"], "application/json")
        self.assertEqual(json.loads(call["data"]), {
            "capabilities": {"devices": {"create": {
                "reusable": False, "ephemeral": False, "preauthorized": True, "tags": ["tag:sbx"]}}},
            "expirySeconds": 600,
        })

    def test_response_without_a_key_is_an_error_that_does_not_echo_the_body(self):
        api, _ = make([token_route(), ("POST", self.KEYS, reply(200, {"id": "k1"}))])
        with self.assertRaises(TailscaleAPIError):
            api.mint_login_key()


class KeychainTests(unittest.TestCase):
    ID_ITEM = "ds9-tailscale-oauth-id"
    SECRET_ITEM = "ds9-tailscale-oauth-secret"

    def runner(self, id_result, secret_result):
        return FakeRunner([
            (["security", "find-generic-password", "-s", self.ID_ITEM, "-w"], id_result),
            (["security", "find-generic-password", "-s", self.SECRET_ITEM, "-w"], secret_result),
        ])

    def test_reads_both_items_and_authenticates_with_them(self):
        runner = self.runner(Result(0, "the-id\n", ""), Result(0, SECRET + "\n", ""))
        http = FakeHTTP([token_route()])
        api = TailscaleAPI.from_keychain(runner, http=http)
        self.assertEqual(
            [argv for argv, _ in runner.calls],
            [["security", "find-generic-password", "-s", self.ID_ITEM, "-w"],
             ["security", "find-generic-password", "-s", self.SECRET_ITEM, "-w"]])
        api.token()
        self.assertEqual(parse_qs(http.calls[0]["data"].decode()),
                         {"client_id": ["the-id"], "client_secret": [SECRET]})

    def test_missing_item_is_named_with_the_command_to_add_it(self):
        runner = self.runner(Result(0, "the-id\n", ""),
                             Result(44, "", "security: SecKeychainSearchCopyNext: not found"))
        with self.assertRaises(RuntimeError) as cm:
            TailscaleAPI.from_keychain(runner)
        msg = str(cm.exception)
        self.assertIn(self.SECRET_ITEM, msg)
        self.assertIn('security add-generic-password -U -s %s -a "$USER" -w' % self.SECRET_ITEM, msg)
        self.assertIn("devices:core", msg)
        self.assertIn("auth_keys", msg)
        self.assertIn("tag:sbx", msg)
        self.assertNotIn("tailscale-oauth.md", msg)

    def test_every_keychain_read_has_a_timeout(self):
        # A locked keychain can sit on a prompt; a launchd job must not hang on it.
        timeouts = []

        class Spy(FakeRunner):
            def run(self, argv, **kw):
                timeouts.append(kw.get("timeout"))
                return super().run(argv, **kw)

        runner = Spy([
            (["security", "find-generic-password", "-s", self.ID_ITEM, "-w"], Result(0, "the-id\n", "")),
            (["security", "find-generic-password", "-s", self.SECRET_ITEM, "-w"], Result(0, SECRET + "\n", "")),
        ])
        TailscaleAPI.from_keychain(runner, http=FakeHTTP([]))
        self.assertEqual(timeouts, [15, 15])

    def test_a_timed_out_read_says_so_instead_of_claiming_the_item_is_missing(self):
        runner = self.runner(Result(124, "", "timed out after 15s"), Result(0, SECRET, ""))
        with self.assertRaises(RuntimeError) as cm:
            TailscaleAPI.from_keychain(runner)
        self.assertIn("timed out", str(cm.exception))
        self.assertIn("locked", str(cm.exception))
        self.assertNotIn("add-generic-password", str(cm.exception))

    def test_empty_item_counts_as_missing(self):
        runner = self.runner(Result(0, "\n", ""), Result(0, SECRET, ""))
        with self.assertRaises(RuntimeError) as cm:
            TailscaleAPI.from_keychain(runner)
        self.assertIn(self.ID_ITEM, str(cm.exception))


class SecretHygieneTests(unittest.TestCase):
    """The secret, token and minted key appear in no error or repr."""

    def assertClean(self, exc, *secrets):
        text = str(exc) + repr(exc) + repr(exc.args)
        cause = exc.__cause__ or exc.__context__
        while cause is not None:
            text += str(cause) + repr(cause)
            cause = cause.__cause__ or cause.__context__
        for s in secrets:
            self.assertNotIn(s, text)

    def test_failed_token_request(self):
        echo = "invalid client_secret=%s for client-id" % SECRET
        api, _ = make([("POST", BASE + "/api/v2/oauth/token", reply(401, echo))])
        with self.assertRaises(TailscaleAPIError) as cm:
            api.token()
        self.assertIn("401", str(cm.exception))
        self.assertIn("/api/v2/oauth/token", str(cm.exception))
        self.assertClean(cm.exception, SECRET, TOKEN, KEY)

    def test_failed_token_request_with_unparseable_success_body(self):
        api, _ = make([("POST", BASE + "/api/v2/oauth/token", reply(200, "not json " + SECRET))])
        with self.assertRaises(TailscaleAPIError) as cm:
            api.token()
        self.assertClean(cm.exception, SECRET, TOKEN, KEY)

    def test_failed_key_mint(self):
        echo = "bad request, token %s secret %s key %s" % (TOKEN, SECRET, KEY)
        api, _ = make([token_route(), ("POST", BASE + "/api/v2/tailnet/-/keys", reply(400, echo * 20))])
        with self.assertRaises(TailscaleAPIError) as cm:
            api.mint_login_key()
        self.assertIn("400", str(cm.exception))
        self.assertLess(len(str(cm.exception)), 500)
        self.assertClean(cm.exception, SECRET, TOKEN, KEY)

    def test_failed_keychain_read(self):
        runner = FakeRunner([
            (["security", "find-generic-password", "-s", "ds9-tailscale-oauth-id"], Result(0, "id\n", "")),
            (["security", "find-generic-password", "-s", "ds9-tailscale-oauth-secret"],
             Result(1, SECRET, "stderr " + SECRET)),
        ])
        with self.assertRaises(RuntimeError) as cm:
            TailscaleAPI.from_keychain(runner)
        self.assertClean(cm.exception, SECRET, TOKEN, KEY)

    def test_repr_hides_credentials(self):
        api, _ = make([token_route()])
        api.token()
        self.assertClean(RuntimeError(repr(api), str(api)), SECRET, TOKEN, KEY)


if __name__ == "__main__":
    unittest.main()
