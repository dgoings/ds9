import contextlib
import io
import json
import unittest
import urllib.error
from datetime import datetime, timezone

from ds9 import inventory
from ds9.config import Config
from ds9.inventory import format_ls, list_workers, survey
from ds9.run import Result
from ds9.tailscale_api import TailscaleAPIError
from ds9.worker import META_PATH, WorkerMeta
from tests.sticky import StickyRunner

SUFFIX = "tailxxxxxx.ts.net"
NOW = datetime(2026, 11, 2, 0, 0, 0, tzinfo=timezone.utc)
NO_FILE = Result(1, "", "cat: /home/agent/.ds9/worker.json: No such file or directory")


def ok(stdout=""):
    return Result(0, stdout, "")


def meta(host, **kw):
    values = dict(host=host, owner="dylan", repo="dgoings/workbook", branch="ds9/" + host,
                  created_at="2026-11-01T12:00:00Z")
    values.update(kw)
    return WorkerMeta(**values)


def sbx_ls(side):
    return (["sbx", "--cloud", "ls"] if side == "cloud" else ["sbx", "ls"])


def sbx_exec(side, name):
    return (["sbx", "--cloud"] if side == "cloud" else ["sbx"]) + ["exec", name]


def env(host, status="reachable", expires="2026-12-01T00:00:00Z", env_id=None, suffix=SUFFIX):
    return {"environmentId": env_id or "env-" + host, "label": host,
            "urls": ["https://%s.%s" % (host, suffix)], "status": status, "expiresAt": expires,
            "linkedAt": "2026-11-01T00:00:00Z", "lastReachedAt": None, "lastError": None,
            "access": "full-access"}


def node(host, online=True):
    return {"id": "n-" + host, "hostname": host, "name": "%s.%s" % (host, SUFFIX), "online": online,
            "last_seen": None}


class FakeAPI:
    def __init__(self, nodes=None, error=None):
        self.nodes = nodes or []
        self.error = error

    def list_sbx_nodes(self):
        if self.error is not None:
            raise self.error
        return self.nodes


def world(local=(), cloud=(), metas=None, envs=(), templates=(), cloud_error=False, t3_error=False):
    """A StickyRunner. ``metas`` maps (side, name) to a WorkerMeta."""
    answers = [
        (["tailscale", "status", "--json"],
         ok(json.dumps({"Self": {"DNSName": "hub.%s." % SUFFIX, "UserID": 1}, "MagicDNSSuffix": SUFFIX,
                        "BackendState": "Running"}))),
        (["/t3", "environment", "list"],
         Result(1, "", "t3 broke") if t3_error else ok(json.dumps(list(envs)))),
        (sbx_ls("local"), ok(json.dumps(list(local)))),
        (sbx_ls("cloud"), Result(1, "", "not signed in") if cloud_error else ok(json.dumps(list(cloud)))),
        (["sbx", "--cloud", "template", "ls"], ok(json.dumps(list(templates)))),
    ]
    for (side, name), m in (metas or {}).items():
        answers.append((sbx_exec(side, name) + ["--", "cat", META_PATH], ok(m.to_json())))
    for side, rows in (("local", local), ("cloud", cloud)):
        for row in rows:
            if row.get("status") == "running":
                answers.append((sbx_exec(side, row["name"]), NO_FILE))
    return StickyRunner(answers)


def row(name, status="running", created="2026-11-01T22:00:00Z", **kw):
    return dict(name=name, status=status, created_at=created, **kw)


def quiet_survey(runner, api, **kw):
    warnings = []
    kw.setdefault("now", NOW)
    result = survey(Config(t3_cli="/t3"), runner, api, warn=warnings.append, **kw)
    return result, warnings


class ListingTests(unittest.TestCase):
    def test_merges_local_and_cloud(self):
        runner = world(
            local=[row("ds9-a")], cloud=[row("ds9-c")],
            metas={("local", "ds9-a"): meta("ds9-a", task_id="T-1", task_title="Do it", branch="b1"),
                   ("cloud", "ds9-c"): meta("ds9-c", repo="o/other")},
            envs=[env("ds9-a"), env("ds9-c")],
        )
        result, warnings = quiet_survey(runner, FakeAPI([node("ds9-a"), node("ds9-c")]))
        self.assertEqual(warnings, [])
        by_host = {w["host"]: w for w in result["workers"]}
        self.assertEqual(sorted(by_host), ["ds9-a", "ds9-c"])
        a = by_host["ds9-a"]
        self.assertEqual(
            a,
            {"host": "ds9-a", "sbx_name": "ds9-a", "side": "local", "status": "running",
             "repo": "dgoings/workbook", "branch": "b1", "task_id": "T-1", "task_title": "Do it",
             "age": "2h", "created_at": "2026-11-01T22:00:00Z", "linked": True, "link_status": "reachable",
             "link_expires": "2026-12-01T00:00:00Z", "url": "https://ds9-a.%s" % SUFFIX,
             "node_online": True},
        )
        self.assertEqual((by_host["ds9-c"]["side"], by_host["ds9-c"]["repo"]), ("cloud", "o/other"))

    def test_list_workers_is_the_workers_list(self):
        runner = world(local=[row("ds9-a")], metas={("local", "ds9-a"): meta("ds9-a")})
        workers = list_workers(Config(t3_cli="/t3"), runner, FakeAPI())
        self.assertEqual([w["host"] for w in workers], ["ds9-a"])

    def test_never_execs_into_a_stopped_worker(self):
        runner = world(local=[row("ds9-b", "stopped")], cloud=[row("ds9-s", "stopped")])
        result, _ = quiet_survey(runner, FakeAPI())
        self.assertEqual(runner.called("sbx", "exec"), [])
        self.assertEqual(runner.called("sbx", "--cloud", "exec"), [])
        stopped = {w["host"]: w for w in result["workers"]}
        self.assertEqual(sorted(stopped), ["ds9-b", "ds9-s"])
        self.assertIsNone(stopped["ds9-b"]["repo"])
        self.assertIsNone(stopped["ds9-b"]["branch"])
        self.assertEqual(stopped["ds9-b"]["status"], "stopped")

    def test_marks_unlinked_and_offline(self):
        runner = world(local=[row("ds9-a")], metas={("local", "ds9-a"): meta("ds9-a")},
                       envs=[env("ds9-other")])
        result, _ = quiet_survey(runner, FakeAPI([node("ds9-a", online=False)]))
        w = result["workers"][0]
        self.assertFalse(w["linked"])
        self.assertIsNone(w["link_status"])
        self.assertIsNone(w["link_expires"])
        self.assertFalse(w["node_online"])

    def test_no_tailnet_node_is_offline_too(self):
        runner = world(local=[row("ds9-a")], metas={("local", "ds9-a"): meta("ds9-a")})
        result, _ = quiet_survey(runner, FakeAPI([node("ds9-zzz")]))
        self.assertIs(result["workers"][0]["node_online"], False)

    def test_a_node_renamed_after_a_clash_still_counts(self):
        runner = world(local=[row("ds9-a")], metas={("local", "ds9-a"): meta("ds9-a")})
        clash = {"id": "n1", "hostname": "ds9-a", "name": "ds9-a-1.%s" % SUFFIX, "online": True,
                 "last_seen": None}
        result, _ = quiet_survey(runner, FakeAPI([clash]))
        self.assertIs(result["workers"][0]["node_online"], True)

    def test_a_link_belongs_to_the_environment_with_that_tailnet_url(self):
        runner = world(
            local=[row("ds9-a")], metas={("local", "ds9-a"): meta("ds9-a")},
            envs=[env("ds9-a", suffix="elsewhere.ts.net", env_id="foreign"),
                  env("ds9-a", status="unreachable", env_id="mine")],
        )
        result, _ = quiet_survey(runner, FakeAPI())
        w = result["workers"][0]
        self.assertTrue(w["linked"])
        self.assertEqual(w["link_status"], "unreachable")

    def test_a_worker_with_a_worker_json_counts_whatever_its_name(self):
        runner = world(
            local=[row("scratch"), row("plain")],
            metas={("local", "scratch"): meta("ds9-moved")},
        )
        result, _ = quiet_survey(runner, FakeAPI())
        self.assertEqual([(w["host"], w["sbx_name"]) for w in result["workers"]],
                         [("ds9-moved", "scratch")])

    def test_a_ds9_sandbox_without_meta_still_lists_with_unknown_repo(self):
        runner = world(local=[row("ds9-bare")])
        result, _ = quiet_survey(runner, FakeAPI())
        w = result["workers"][0]
        self.assertEqual((w["host"], w["repo"]), ("ds9-bare", None))

    def test_a_bad_worker_json_is_not_fatal(self):
        runner = world(local=[row("ds9-a")])
        runner.answers.insert(0, (sbx_exec("local", "ds9-a") + ["--", "cat"], ok("{not json")))
        result, _ = quiet_survey(runner, FakeAPI())
        self.assertIsNone(result["workers"][0]["repo"])

    def test_names_that_are_not_ds9_hosts_are_skipped_without_a_file(self):
        runner = world(local=[row("DS9-Upper", "stopped"), row("t3test", "stopped")])
        result, _ = quiet_survey(runner, FakeAPI())
        self.assertEqual(result["workers"], [])


class LeftoverTests(unittest.TestCase):
    def test_a_source_is_a_stopped_local_sandbox_whose_host_is_live_in_cloud(self):
        runner = world(
            local=[row("ds9-m", "stopped"), row("ds9-other", "stopped")],
            cloud=[row("ds9-m", template="tmpl_1")],
            metas={("cloud", "ds9-m"): meta("ds9-m")},
        )
        result, _ = quiet_survey(runner, FakeAPI())
        self.assertEqual(result["sources"], [{"host": "ds9-m", "sbx_name": "ds9-m", "side": "local",
                                              "status": "stopped"}])
        self.assertEqual(sorted((w["side"], w["host"]) for w in result["workers"]),
                         [("cloud", "ds9-m"), ("local", "ds9-other")])

    def test_the_source_is_found_by_the_cloud_workers_meta_host_too(self):
        runner = world(
            local=[row("ds9-m", "stopped")], cloud=[row("ds9-m-2")],
            metas={("cloud", "ds9-m-2"): meta("ds9-m")},
        )
        result, _ = quiet_survey(runner, FakeAPI())
        self.assertEqual([s["sbx_name"] for s in result["sources"]], ["ds9-m"])

    def test_a_running_local_copy_is_not_a_source(self):
        runner = world(local=[row("ds9-m")], cloud=[row("ds9-m")],
                       metas={("local", "ds9-m"): meta("ds9-m"), ("cloud", "ds9-m"): meta("ds9-m")})
        result, _ = quiet_survey(runner, FakeAPI())
        self.assertEqual(result["sources"], [])
        self.assertEqual(len(result["workers"]), 2)

    def test_unused_moved_templates_are_leftovers(self):
        runner = world(
            cloud=[row("ds9-c", template="tmpl_used")],
            metas={("cloud", "ds9-c"): meta("ds9-c")},
            templates=[
                {"id": "tmpl_used", "name": "moved-ds9-c-1a2b"},
                {"id": "tmpl_old", "name": "moved-ds9-gone-3c4d", "created_at": "2026-11-01T22:39:17.434618Z"},
                {"id": "tmpl_kit", "name": "kit3src-sbx-kit-set-abc"},
            ],
        )
        result, _ = quiet_survey(runner, FakeAPI())
        self.assertEqual(result["templates"], [{"id": "tmpl_old", "name": "moved-ds9-gone-3c4d",
                                                    "created_at": "2026-11-01T22:39:17.434618Z"}])


class DegradingTests(unittest.TestCase):
    def check_api_failure(self, error):
        runner = world(local=[row("ds9-a")], metas={("local", "ds9-a"): meta("ds9-a")})
        result, warnings = quiet_survey(runner, FakeAPI(error=error))
        self.assertIsNone(result["workers"][0]["node_online"])
        self.assertEqual(len(warnings), 1)
        return warnings[0]

    def test_api_error(self):
        self.assertIn("tailnet", self.check_api_failure(
            TailscaleAPIError("GET", "/api/v2/tailnet/-/devices", 403, "no")))

    def test_network_errors(self):
        self.check_api_failure(urllib.error.URLError("offline"))
        self.check_api_failure(OSError("timed out"))

    def test_missing_keychain_item(self):
        self.check_api_failure(RuntimeError("keychain item 'ds9-tailscale-oauth-id' is missing."))

    def test_a_failed_cloud_listing_omits_cloud_rows_with_a_warning(self):
        runner = world(local=[row("ds9-a")], cloud=[row("ds9-c")], cloud_error=True,
                       metas={("local", "ds9-a"): meta("ds9-a")})
        result, warnings = quiet_survey(runner, FakeAPI())
        self.assertEqual([w["host"] for w in result["workers"]], ["ds9-a"])
        self.assertEqual(len(warnings), 1)
        self.assertIn("cloud", warnings[0])
        self.assertEqual(runner.called("sbx", "--cloud", "template"), [])

    def test_a_failed_t3_listing_leaves_links_unknown(self):
        runner = world(local=[row("ds9-a")], metas={("local", "ds9-a"): meta("ds9-a")}, t3_error=True)
        result, warnings = quiet_survey(runner, FakeAPI())
        w = result["workers"][0]
        self.assertEqual((w["linked"], w["link_status"], w["link_expires"]), (None, None, None))
        self.assertEqual(len(warnings), 1)

    def test_warnings_default_to_one_line_each_on_stderr(self):
        runner = world(local=[row("ds9-a")], metas={("local", "ds9-a"): meta("ds9-a")})
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            survey(Config(t3_cli="/t3"), runner, FakeAPI(error=OSError("x")), now=NOW)
        self.assertEqual(len(err.getvalue().strip().splitlines()), 1)
        self.assertTrue(err.getvalue().startswith("ds9: warning:"))


class FormatTests(unittest.TestCase):
    def table(self, **kw):
        runner = world(
            local=[row("ds9-a"), row("ds9-b", "stopped"), row("ds9-m", "stopped")],
            cloud=[row("ds9-m"), row("ds9-e"), row("ds9-u"), row("ds9-n")],
            metas={("local", "ds9-a"): meta("ds9-a", task_id="T-1", task_title="Do it"),
                   ("cloud", "ds9-m"): meta("ds9-m"), ("cloud", "ds9-e"): meta("ds9-e"),
                   ("cloud", "ds9-u"): meta("ds9-u"), ("cloud", "ds9-n"): meta("ds9-n")},
            envs=[env("ds9-a"), env("ds9-m"), env("ds9-e", expires="2026-10-01T00:00:00Z"),
                  env("ds9-u", status="unreachable")],
            templates=[{"id": "tmpl_old", "name": "moved-gone-1"}],
        )
        result, _ = quiet_survey(runner, FakeAPI([node("ds9-a")]))
        return format_ls(result, now=NOW)

    def test_columns_and_link_words(self):
        text = self.table()
        header = text.splitlines()[0].split()
        self.assertEqual(header, ["HOST", "SIDE", "STATUS", "REPO@BRANCH", "TASK", "AGE", "LINKED"])
        lines = {l.split()[0]: l for l in text.splitlines()[1:] if l.startswith("ds9-")}
        self.assertIn("dgoings/workbook@ds9/ds9-a", lines["ds9-a"])
        self.assertIn("T-1", lines["ds9-a"])
        self.assertTrue(lines["ds9-a"].rstrip().endswith("yes"))
        self.assertTrue(lines["ds9-n"].rstrip().endswith("no"))
        self.assertTrue(lines["ds9-e"].rstrip().endswith("expired"))
        self.assertTrue(lines["ds9-u"].rstrip().endswith("unreachable"))
        self.assertEqual(lines["ds9-b"].split()[3], "?")  # unknown repo

    def test_leftovers_are_listed_after_the_table(self):
        text = self.table()
        self.assertIn("move source", text)
        self.assertIn("tmpl_old", text)

    def test_no_workers(self):
        self.assertEqual(format_ls({"workers": [], "sources": [], "templates": []}), "no workers")


if __name__ == "__main__":
    unittest.main()
