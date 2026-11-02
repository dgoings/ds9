import json
import unittest
from unittest import mock

from ds9 import manage
from ds9.backup import BackupError, BackupReport
from ds9.config import Config
from ds9.manage import RemoveError, pair_worker, remove_worker, stop_worker
from ds9.run import Result
from tests.sticky import StickyRunner

SUFFIX = "tailxxxxxx.ts.net"
TOKEN = "SECRETTOKEN-abc_123"
T3 = "/t3"
CFG = Config(t3_cli=T3)


def ok(stdout=""):
    return Result(0, stdout, "")


def rows(*items):
    """`sbx ls --json` output: items are (name, status) or (name, status, template)."""
    out = []
    for item in items:
        row = {"name": item[0], "status": item[1]}
        if len(item) > 2:
            row["template"] = item[2]
        out.append(row)
    return ok(json.dumps(out))


def env(host, env_id=None, suffix=SUFFIX):
    return {"environmentId": env_id or "env-" + host, "label": host,
            "urls": ["https://%s.%s" % (host, suffix)], "status": "reachable"}


class FakeAPI:
    def __init__(self, runner, error=None):
        self.runner = runner
        self.error = error

    def free_hostname(self, hostname):
        self.runner.calls.append((["api", "free_hostname", hostname], None))
        if self.error is not None:
            raise self.error
        return ["node-1"]


def world(local=(), cloud=(), envs=(), templates=(), extra=()):
    answers = list(extra) + [
        (["tailscale", "status", "--json"],
         ok(json.dumps({"Self": {"DNSName": "hub.%s." % SUFFIX, "UserID": 1}, "MagicDNSSuffix": SUFFIX,
                        "BackendState": "Running"}))),
        ([T3, "environment", "list"], ok(json.dumps(list(envs)))),
        (["sbx", "ls"], rows(*local)),
        (["sbx", "--cloud", "ls"], rows(*cloud)),
        (["sbx", "--cloud", "template", "ls"], ok(json.dumps(list(templates)))),
    ]
    return StickyRunner(answers)


def argvs(runner):
    return [c[0] for c in runner.calls]


# -- pair -------------------------------------------------------------------

MINT = ["sbx", "exec", "ds9-a", "--", "t3", "pair", "--label", "phone", "--ttl", "10m"]


def pair_world(token_out=None, **kw):
    out = token_out if token_out is not None else "Server: x\nToken: %s\nExpires in 10m\n" % TOKEN
    return world(local=[("ds9-a", "running")], extra=[(MINT, ok(out))], **kw)


class PairTests(unittest.TestCase):
    def test_mints_in_the_worker_and_builds_the_urls(self):
        runner = pair_world()
        done = pair_worker(CFG, runner, "ds9-a")
        url = "https://ds9-a.%s/pair#token=%s" % (SUFFIX, TOKEN)
        self.assertEqual(done["url"], url)
        # Encoded as kits/tailnet/scripts/ds9-t3-pair does: % : / # = become %XX.
        encoded = url.replace("%", "%25").replace(":", "%3A").replace("/", "%2F").replace("#", "%23").replace("=", "%3D")
        self.assertEqual(done["appLink"], "t3code://pair?pairingUrl=" + encoded)
        self.assertEqual(sorted(done), ["appLink", "url"])
        self.assertEqual(len(runner.called(*MINT)), 1)

    def test_the_device_label_goes_into_the_mint_command(self):
        runner = world(local=[("ds9-a", "running")],
                       extra=[(["sbx", "exec", "ds9-a", "--", "t3", "pair", "--label", "ipad"],
                               ok("Token: %s\n" % TOKEN))])
        pair_worker(CFG, runner, "ds9-a", device="ipad")
        self.assertEqual(len(runner.called("sbx", "exec", "ds9-a", "--", "t3", "pair", "--label", "ipad",
                                           "--ttl", "10m")), 1)

    def test_a_cloud_worker_is_minted_through_cloud_exec(self):
        mint = ["sbx", "--cloud", "exec", "ds9-c", "--", "t3", "pair"]
        runner = world(cloud=[("ds9-c", "running")], extra=[(mint, ok("Token: %s\n" % TOKEN))])
        self.assertIn("ds9-c." + SUFFIX, pair_worker(CFG, runner, "ds9-c")["url"])

    def test_the_token_is_never_in_argv_or_stdin(self):
        runner = pair_world()
        pair_worker(CFG, runner, "ds9-a")
        for argv, stdin in runner.calls:
            self.assertNotIn(TOKEN, " ".join(argv))
            self.assertNotIn(TOKEN, stdin or "")

    def test_a_failed_mint_raises_without_the_commands_output(self):
        runner = world(local=[("ds9-a", "running")],
                       extra=[(MINT, Result(1, "Token: %s\n" % TOKEN, "boom %s" % TOKEN))])
        with self.assertRaises(RuntimeError) as caught:
            pair_worker(CFG, runner, "ds9-a")
        self.assertNotIn(TOKEN, str(caught.exception))
        self.assertNotIn("boom", str(caught.exception))
        self.assertIn("ds9-a", str(caught.exception))

    def test_no_token_in_the_output_raises_without_it(self):
        runner = pair_world(token_out="Server: x\nsomething else SECRETLOOKING\n")
        with self.assertRaises(RuntimeError) as caught:
            pair_worker(CFG, runner, "ds9-a")
        self.assertNotIn("SECRETLOOKING", str(caught.exception))

    def test_a_stopped_worker_is_not_started_to_pair(self):
        runner = world(local=[("ds9-a", "stopped")])
        with self.assertRaises(ValueError) as caught:
            pair_worker(CFG, runner, "ds9-a")
        self.assertIn("stopped", str(caught.exception))
        self.assertEqual(runner.called("sbx", "exec"), [])

    def test_an_unknown_worker_names_the_host(self):
        with self.assertRaises(ValueError) as caught:
            pair_worker(CFG, world(), "ds9-zzz")
        self.assertIn("ds9-zzz", str(caught.exception))

    def test_bad_names_and_labels_are_refused_before_any_command(self):
        runner = world()
        for host, device in (("Bad Host", "phone"), ("ds9-a", "-x"), ("ds9-a", ""), ("ds9-a", "a\nb")):
            with self.assertRaises(ValueError):
                pair_worker(CFG, runner, host, device=device)
        self.assertEqual(runner.calls, [])


# -- stop -------------------------------------------------------------------


class StopTests(unittest.TestCase):
    def test_stops_a_local_worker(self):
        runner = world(local=[("ds9-a", "running")])
        self.assertEqual(stop_worker(CFG, runner, "ds9-a"), ("local", "ds9-a"))
        self.assertEqual(len(runner.called("sbx", "stop", "ds9-a")), 1)

    def test_stops_a_cloud_worker_on_its_side(self):
        runner = world(cloud=[("ds9-c", "running")])
        self.assertEqual(stop_worker(CFG, runner, "ds9-c"), ("cloud", "ds9-c"))
        self.assertEqual(len(runner.called("sbx", "--cloud", "stop", "ds9-c")), 1)

    def test_stops_the_cloud_copy_of_a_moved_worker_not_its_source(self):
        runner = world(local=[("ds9-m", "stopped")], cloud=[("ds9-m", "running")])
        self.assertEqual(stop_worker(CFG, runner, "ds9-m"), ("cloud", "ds9-m"))

    def test_an_absent_worker_is_an_error_naming_the_host(self):
        runner = world()
        with self.assertRaises(ValueError) as caught:
            stop_worker(CFG, runner, "ds9-zzz")
        self.assertIn("ds9-zzz", str(caught.exception))
        self.assertEqual(runner.called("sbx", "stop"), [])


# -- rm ---------------------------------------------------------------------


def rm(runner, host="ds9-a", force=False, api=None, backup=None, warnings=None):
    api = api or FakeAPI(runner)
    backup = backup or mock.Mock(return_value=BackupReport())
    warnings = warnings if warnings is not None else []
    with mock.patch.object(manage, "backup_worker", backup):
        report = remove_worker(CFG, runner, api, host, force=force, warn=warnings.append)
    return report, backup


class RemoveTests(unittest.TestCase):
    def test_backs_up_then_frees_unlinks_and_removes_in_that_order(self):
        runner = world(local=[("ds9-a", "running")], envs=[env("ds9-a", "e1")])
        backup = mock.Mock(side_effect=lambda *a, **k: runner.calls.append((["backup"], None)) or BackupReport())
        report, _ = rm(runner, backup=backup)
        self.assertTrue(report.ok)
        order = [a for a in argvs(runner) if a[0] in ("backup", "api") or a[:3] == [T3, "environment", "unlink"]
                 or a[:2] == ["sbx", "rm"]]
        self.assertEqual(order, [["backup"], ["api", "free_hostname", "ds9-a"],
                                 [T3, "environment", "unlink", "e1"], ["sbx", "rm", "--force", "ds9-a"]])
        args, kwargs = backup.call_args
        self.assertEqual((args[2], kwargs), ("ds9-a", {"host": "ds9-a", "reason": "removal"}))

    def test_a_backup_failure_stops_everything_and_says_how_to_force(self):
        runner = world(local=[("ds9-a", "running")], envs=[env("ds9-a")])
        backup = mock.Mock(side_effect=BackupError("/home/agent/w", "no network"))
        with self.assertRaises(RemoveError) as caught:
            rm(runner, backup=backup)
        self.assertIn("--force", str(caught.exception))
        self.assertIn("no network", str(caught.exception))
        self.assertEqual(runner.called("api"), [])
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])
        self.assertEqual(runner.called(T3, "environment", "unlink"), [])
        self.assertEqual(runner.called("sbx", "rm"), [])

    def test_any_backup_failure_counts_not_just_a_push(self):
        runner = world(local=[("ds9-a", "running")])
        with self.assertRaises(RemoveError):
            rm(runner, backup=mock.Mock(side_effect=RuntimeError("exec failed")))
        self.assertEqual(runner.called("sbx", "rm"), [])

    def test_force_skips_the_backup_and_warns(self):
        runner = world(local=[("ds9-a", "running")])
        warnings = []
        report, backup = rm(runner, force=True, warnings=warnings)
        backup.assert_not_called()
        self.assertTrue(report.ok)
        self.assertEqual(len(warnings), 1)
        self.assertIn("lost", warnings[0])
        self.assertEqual(len(runner.called("sbx", "rm", "--force", "ds9-a")), 1)

    def test_it_continues_past_an_unlink_failure_and_reports_it(self):
        runner = world(
            local=[("ds9-a", "running")], envs=[env("ds9-a", "e1"), env("ds9-a", "e2")],
            extra=[([T3, "environment", "unlink", "e1"], Result(1, "", "t3 broke"))],
        )
        report, _ = rm(runner)
        self.assertFalse(report.ok)
        self.assertEqual(len(report.failed), 1)
        self.assertIn("e1", report.failed[0])
        self.assertEqual(len(runner.called(T3, "environment", "unlink", "e2")), 1)
        self.assertEqual(len(runner.called("sbx", "rm", "--force", "ds9-a")), 1)

    def test_it_continues_past_a_failed_node_delete(self):
        runner = world(local=[("ds9-a", "running")], envs=[env("ds9-a", "e1")])
        api = FakeAPI(runner, error=RuntimeError("keychain item is missing"))
        report, _ = rm(runner, api=api)
        self.assertFalse(report.ok)
        self.assertIn("tailnet", report.failed[0])
        self.assertEqual(len(runner.called(T3, "environment", "unlink", "e1")), 1)
        self.assertEqual(len(runner.called("sbx", "rm", "--force", "ds9-a")), 1)

    def test_a_failed_sandbox_removal_is_reported_and_later_steps_still_run(self):
        runner = world(
            local=[("ds9-m", "stopped")], cloud=[("ds9-m", "running", "tmpl_1")],
            templates=[{"id": "tmpl_1", "name": "moved-ds9-m-aa"}],
            extra=[(["sbx", "--cloud", "rm"], Result(1, "", "denied"))],
        )
        report, _ = rm(runner, host="ds9-m")
        self.assertFalse(report.ok)
        self.assertEqual(len(runner.called("sbx", "rm", "--force", "ds9-m")), 1)  # the source still goes
        self.assertEqual(runner.called("sbx", "--cloud", "template", "rm"), [])  # the worker remains

    def test_unlinks_only_environments_at_this_hosts_tailnet_url(self):
        runner = world(
            local=[("ds9-a", "running")],
            envs=[env("ds9-a", "mine"), env("ds9-ab", "other-host"), env("ds9-a", "foreign", suffix="x.ts.net")],
        )
        rm(runner)
        self.assertEqual([a[3] for a in argvs(runner) if a[:3] == [T3, "environment", "unlink"]], ["mine"])

    def test_an_absent_sandbox_still_cleans_up_leftovers(self):
        runner = world(envs=[env("ds9-gone", "e1")])
        report, backup = rm(runner, host="ds9-gone")
        backup.assert_not_called()
        self.assertTrue(report.ok)
        self.assertTrue(report.already_gone)
        self.assertEqual(len(runner.called("api", "free_hostname", "ds9-gone")), 1)
        self.assertEqual(len(runner.called(T3, "environment", "unlink", "e1")), 1)
        self.assertEqual(runner.called("sbx", "rm"), [])
        self.assertIn("already gone", report.text())

    def test_the_hostname_is_kept_while_another_live_sandbox_holds_it(self):
        # A running local copy and a running cloud copy of the same name.
        runner = world(local=[("ds9-a", "running")], cloud=[("ds9-a", "running")])
        report, _ = rm(runner)
        self.assertTrue(report.ok)
        self.assertEqual(runner.called("api", "free_hostname"), [])
        self.assertEqual(len(runner.called("sbx", "rm", "--force", "ds9-a")), 1)
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])
        self.assertIn("another", report.text())

    def test_a_moved_worker_takes_its_source_and_template_with_it(self):
        runner = world(
            local=[("ds9-m", "stopped"), ("ds9-other", "stopped")],
            cloud=[("ds9-m", "running", "tmpl_1"), ("ds9-c", "running", "tmpl_2")],
            templates=[{"id": "tmpl_1", "name": "moved-ds9-m-aa"}, {"id": "tmpl_2", "name": "moved-ds9-c-bb"}],
        )
        report, backup = rm(runner, host="ds9-m")
        self.assertTrue(report.ok)
        # The backup is of the live cloud copy, never the stopped source.
        self.assertEqual(backup.call_args[0][1].side, "cloud")
        self.assertEqual(len(runner.called("api", "free_hostname", "ds9-m")), 1)
        self.assertEqual(len(runner.called("sbx", "--cloud", "rm", "--force", "ds9-m")), 1)
        self.assertEqual(len(runner.called("sbx", "rm", "--force", "ds9-m")), 1)
        self.assertEqual(runner.called("sbx", "rm", "--force", "ds9-other"), [])
        self.assertEqual(len(runner.called("sbx", "--cloud", "template", "rm", "--force", "tmpl_1")), 1)
        self.assertEqual(runner.called("sbx", "--cloud", "template", "rm", "--force", "tmpl_2"), [])

    def test_a_template_another_sandbox_still_uses_is_kept(self):
        runner = world(
            cloud=[("ds9-m", "running", "tmpl_1"), ("ds9-c", "running", "tmpl_1")],
            templates=[{"id": "tmpl_1", "name": "moved-ds9-m-aa"}],
        )
        rm(runner, host="ds9-m")
        self.assertEqual(runner.called("sbx", "--cloud", "template", "rm"), [])

    def test_only_moved_templates_are_removed(self):
        runner = world(
            cloud=[("ds9-c", "running", "tmpl_kit")],
            templates=[{"id": "tmpl_kit", "name": "kit3src-sbx-kit-set-abc"}],
        )
        rm(runner, host="ds9-c")
        self.assertEqual(runner.called("sbx", "--cloud", "template", "rm"), [])

    def test_a_local_worker_is_removed_with_a_plain_sbx_rm(self):
        runner = world(local=[("ds9-a", "stopped")])
        report, backup = rm(runner)
        self.assertTrue(report.ok)
        self.assertEqual(backup.call_args[0][1].side, "local")
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])

    def test_the_report_dict_and_text(self):
        runner = world(local=[("ds9-a", "running")], envs=[env("ds9-a", "e1")])
        report, _ = rm(runner)
        data = report.to_dict()
        self.assertEqual((data["host"], data["ok"], data["failed"], data["alreadyGone"]),
                         ("ds9-a", True, [], False))
        self.assertTrue(data["removed"])
        json.dumps(data)
        self.assertIn("ds9-a", report.text())

    def test_the_text_says_what_the_backup_did(self):
        clean = manage.RemoveReport("ds9-a", backup=BackupReport())
        self.assertIn("backup: nothing to push", clean.text())
        pushed = manage.RemoveReport("ds9-a", backup=BackupReport(pushed=["/home/agent/w:ds9/ds9-a"]))
        self.assertIn("backed up: /home/agent/w:ds9/ds9-a", pushed.text())
        forced = manage.RemoveReport("ds9-a", backup_skipped=True)
        self.assertIn("backup: skipped (--force)", forced.text())

    def test_a_bad_host_is_refused_before_any_command(self):
        runner = world()
        with self.assertRaises(ValueError):
            rm(runner, host="Bad Host")
        self.assertEqual(runner.calls, [])


if __name__ == "__main__":
    unittest.main()
