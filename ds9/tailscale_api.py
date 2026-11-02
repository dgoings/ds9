"""The Tailscale API: delete old sbx nodes and mint single-use login keys.

ds9 authenticates with an OAuth client kept in the hub's keychain. The client
secret, the access token and a minted key stay out of argv, exceptions, reprs
and files: they live in this object's memory and in HTTPS requests, and a
minted key goes to ``ds9-tailscale-login`` on stdin.
"""
from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, List, Optional, Tuple

API = "https://api.tailscale.com"
TAG = "tag:sbx"
ID_ITEM = "ds9-tailscale-oauth-id"
SECRET_ITEM = "ds9-tailscale-oauth-secret"

# Refresh the access token this long before it expires.
_TOKEN_MARGIN = 60.0
_BODY_LIMIT = 300
# Seconds to wait for one `security find-generic-password`.
_KEYCHAIN_TIMEOUT = 15
# Anything shaped like a Tailscale key or token (api, auth, client).
_KEY_RE = re.compile(r"tskey-[A-Za-z0-9_-]+")

HTTPFunc = Callable[..., Tuple[int, bytes]]


class TailscaleAPIError(RuntimeError):
    """An API call failed. Carries the method, path and status, never headers."""

    def __init__(self, method: str, path: str, status: int, detail: str):
        self.method = method
        self.path = path
        self.status = status
        message = "%s %s returned %d" % (method, path, status)
        if detail:
            message += ": " + detail
        super().__init__(message)


def urllib_http(
    method: str,
    url: str,
    *,
    headers: Dict[str, str],
    data: Optional[bytes],
    timeout: float,
) -> Tuple[int, bytes]:
    """Send one request; HTTP error statuses are returned, not raised."""
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


class TailscaleAPI:
    def __init__(
        self,
        client_id: str,
        client_secret: str,
        *,
        http: Optional[HTTPFunc] = None,
        clock: Callable[[], float] = time.monotonic,
        timeout: float = 30.0,
    ):
        self._client_id = client_id
        self._client_secret = client_secret
        self._http = http or urllib_http
        self._clock = clock
        self._timeout = timeout
        self._token: Optional[str] = None
        self._token_expires = 0.0

    def __repr__(self) -> str:
        return "TailscaleAPI()"

    @classmethod
    def from_keychain(cls, runner, **kwargs: Any) -> "TailscaleAPI":
        return cls(_keychain(runner, ID_ITEM), _keychain(runner, SECRET_ITEM), **kwargs)

    # -- transport ---------------------------------------------------------

    def _scrub(self, text: str) -> str:
        for secret in (self._client_secret, self._token):
            if secret:
                text = text.replace(secret, "<redacted>")
        return _KEY_RE.sub("<redacted>", text)

    def _fail(self, method: str, path: str, status: int, body: bytes) -> TailscaleAPIError:
        text = self._scrub(body.decode("utf-8", "replace")).strip()
        return TailscaleAPIError(method, path, status, text[:_BODY_LIMIT])

    def _send(
        self,
        method: str,
        path: str,
        *,
        headers: Dict[str, str],
        data: Optional[bytes] = None,
    ) -> Tuple[int, bytes]:
        return self._http(method, API + path, headers=headers, data=data, timeout=self._timeout)

    def _json(self, status: int, body: bytes, method: str, path: str) -> Dict[str, Any]:
        """Parse a successful response. A bad body is reported without echoing it."""
        try:
            parsed = json.loads(body.decode("utf-8"))
        except ValueError:
            parsed = None
        if not isinstance(parsed, dict):
            raise TailscaleAPIError(method, path, status, "the response was not a JSON object")
        return parsed

    def token(self) -> str:
        if self._token is not None and self._clock() < self._token_expires:
            return self._token
        path = "/api/v2/oauth/token"
        form = urllib.parse.urlencode(
            {"client_id": self._client_id, "client_secret": self._client_secret}
        ).encode()
        status, body = self._send(
            "POST", path, headers={"Content-Type": "application/x-www-form-urlencoded"}, data=form
        )
        if status != 200:
            raise self._fail("POST", path, status, body)
        parsed = self._json(status, body, "POST", path)
        token = parsed.get("access_token")
        expires_in = parsed.get("expires_in")
        if not isinstance(token, str) or not token or not isinstance(expires_in, (int, float)):
            raise TailscaleAPIError("POST", path, status, "the response had no access token")
        self._token = token
        self._token_expires = self._clock() + expires_in - _TOKEN_MARGIN
        return token

    def _call(
        self,
        method: str,
        path: str,
        *,
        body: Optional[Dict[str, Any]] = None,
        ok: Tuple[int, ...] = (200,),
    ) -> Tuple[int, bytes]:
        headers = {"Authorization": "Bearer " + self.token()}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        status, raw = self._send(method, path, headers=headers, data=data)
        if status not in ok:
            raise self._fail(method, path, status, raw)
        return status, raw

    # -- operations --------------------------------------------------------

    def _tagged_devices(self, *, all_fields: bool = False) -> List[Dict[str, Any]]:
        # Only `?fields=all` includes `connectedToControl`, the online flag.
        path = "/api/v2/tailnet/-/devices" + ("?fields=all" if all_fields else "")
        status, raw = self._call("GET", path)
        devices = self._json(status, raw, "GET", path).get("devices") or []
        return [d for d in devices if TAG in (d.get("tags") or [])]

    def find_nodes(self, hostname: str) -> List[Dict[str, Any]]:
        """``tag:sbx`` devices named ``hostname``, or ``hostname-<n>`` after a clash.

        ``hostname`` is the name given at ``tailscale up --hostname``; a clash
        shows only as a ``-<n>`` suffix on the first label of ``name``.
        """
        suffixed = re.compile("^%s(-[0-9]+)?$" % re.escape(hostname))
        return [
            d
            for d in self._tagged_devices()
            if d.get("hostname") == hostname or suffixed.match((d.get("name") or "").split(".", 1)[0])
        ]

    def list_sbx_nodes(self) -> List[Dict[str, Any]]:
        return [
            {
                "id": d.get("id"),
                "hostname": d.get("hostname"),
                "name": (d.get("name") or "").rstrip("."),
                "online": bool(d.get("connectedToControl", False)),
                "last_seen": d.get("lastSeen"),
            }
            for d in self._tagged_devices(all_fields=True)
        ]

    def delete_node(self, node_id: str) -> None:
        """Delete a device. One that is already gone (404) counts as deleted."""
        path = "/api/v2/device/" + urllib.parse.quote(str(node_id), safe="")
        self._call("DELETE", path, ok=(200, 202, 204, 404))

    def free_hostname(self, hostname: str) -> List[str]:
        """Delete every node ``find_nodes`` matches, so the next login gets exactly ``hostname``."""
        ids = [d["id"] for d in self.find_nodes(hostname)]
        for node_id in ids:
            self.delete_node(node_id)
        return ids

    def mint_login_key(self) -> str:
        """A single-use, pre-approved key for ``tag:sbx``, valid 10 minutes."""
        path = "/api/v2/tailnet/-/keys"
        status, raw = self._call(
            "POST",
            path,
            body={
                "capabilities": {
                    "devices": {
                        "create": {
                            "reusable": False,
                            "ephemeral": False,
                            "preauthorized": True,
                            "tags": [TAG],
                        }
                    }
                },
                "expirySeconds": 600,
            },
        )
        key = self._json(status, raw, "POST", path).get("key")
        if not isinstance(key, str) or not key:
            raise TailscaleAPIError("POST", path, status, "the response had no key")
        return key


def _keychain(runner, item: str) -> str:
    """Read one generic password. Failure never includes the command's output.

    Bounded: a locked keychain can wait on a prompt nobody sees, and the
    sweep runs from launchd.
    """
    result = runner.run(["security", "find-generic-password", "-s", item, "-w"], check=False,
                        timeout=_KEYCHAIN_TIMEOUT)
    if result.code == 124:  # Runner's code for a timeout
        raise RuntimeError(
            "reading keychain item %r timed out after %ds (is the keychain locked?)"
            % (item, _KEYCHAIN_TIMEOUT)
        )
    value = result.stdout.strip() if result.code == 0 else ""
    if not value:
        raise RuntimeError(
            "keychain item %r is missing. Add it with:\n"
            '  security add-generic-password -U -s %s -a "$USER" -w\n'
            "(it prompts for the value). The Tailscale OAuth client needs the "
            "devices:core and auth_keys scopes and tag tag:sbx." % (item, item)
        )
    return value
