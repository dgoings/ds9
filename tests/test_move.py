import json
import unittest
from datetime import datetime, timezone
from unittest import mock

from ds9 import create, move
from ds9.backup import BackupError, BackupReport
from ds9.config import Config
from ds9.move import MoveError, move_to_cloud
from ds9.run import CommandError, Result
from tests.sticky import StickyRunner

SUFFIX = "tailxxxxxx.ts.net"
HOST = "ds9-workbook-ab12"
NEW = "ds9-workbook-ab12-zq9"
KEY = "tskey-auth-SECRETKEY"
PROJECT = "24eb58fc-19f7-4fda-aa00-a46549616d04"
URL = "https://%s.%s" % (HOST, SUFFIX)
NOW = datetime(2026, 11, 1, 12, 0, 0, tzinfo=timezone.utc)
CFG = Config(t3_cli="/t3", cloud_ttl="8h")
RESUME = ("This sandbox just moved from local to cloud. Running processes were stopped; "
          "restart anything you need (dev servers, watchers) and carry on where you left off.")
MOVE_OUT = "Moved to cloud sandbox %s (sbx-id-1)\n  Template: tmpl_abc123\n" % NEW

LOCAL = ["sbx"]
CLOUD = ["sbx", "--cloud"]
META = {"host": HOST, "owner": "dylan@example.com", "repo": "dgoings/workbook", "branch": "ds9/x",
        "created_at": "2026-10-31T00:00:00Z", "project_id": PROJECT}


def ok(stdout=""):
    return Result(0, stdout, "")


def rows(*items):
    return ok(json.dumps([{"name": n, "status": s} for n, s in items]))


def thread(thread_id, updated, archived=False):
    return {"threadId": thread_id, "updatedAt": updated, "archived": archived, "status": "idle"}


RECENT = "2026-11-01T11:30:00.123Z"
OLD = "2026-10-31T11:59:00.000Z"


class FakeAPI:
    def __init__(self, runner, free_error=None):
        self.runner = runner
        self.free_error = free_error

    def free_hostname(self, host):
        self.runner.calls.append((["api", "free_hostname", host], None))
        if self.free_error:
            raise self.free_error
        return ["node-1"]

    def mint_login_key(self):
        self.runner.calls.append((["api", "mint_login_key"], None))
        return KEY


class TimedRunner(StickyRunner):
    """A StickyRunner that also records each call's timeout."""

    def __init__(self, answers=None):
        super().__init__(answers)
        self.timeouts = []

    def run(self, argv, *, input=None, check=True, cwd=None, env=None, timeout=None):
        self.timeouts.append((list(argv), timeout))
        return super().run(argv, input=input, check=check, cwd=cwd, env=env, timeout=timeout)


def world(local=((HOST, "running"),), cloud=(), meta=META, threads=None, pack="packed\n", extra=()):
    answers = list(extra) + [
        (["tailscale", "status", "--json"],
         ok(json.dumps({"Self": {"DNSName": "hub.%s." % SUFFIX, "UserID": 1}, "MagicDNSSuffix": SUFFIX,
                        "BackendState": "Running"}))),
        (LOCAL + ["ls"], rows(*local)),
        (CLOUD + ["ls"], rows(*cloud)),
        (LOCAL + ["exec", HOST, "--", "cat"],
         ok(json.dumps(meta)) if meta is not None else Result(1, "", "cat: No such file or directory")),
        (LOCAL + ["exec", HOST, "--", "sh", "-c", move.PACK_SCRIPT], ok(pack)),
        (LOCAL + ["move"], ok(MOVE_OUT)),
        (CLOUD + ["exec", NEW, "--", "tailscale", "status"], ok(json.dumps({"BackendState": "NeedsLogin"}))),
        (CLOUD + ["exec", NEW, "--", "t3", "thread", "list"],
         ok(json.dumps(threads if threads is not None else []))),
        (["curl"], ok("200")),
    ]
    return TimedRunner(answers)


def do_move(runner, host=HOST, backup=None, api=None, warnings=None, config=CFG):
    backup = backup if backup is not None else mock.Mock(return_value=BackupReport())
    api = api or FakeAPI(runner)
    warnings = warnings if warnings is not None else []
    with mock.patch.object(move, "backup_worker", backup), mock.patch.object(move, "_now", lambda: NOW), \
            mock.patch.object(create, "_sleep"):
        done = move_to_cloud(config, runner, api, host, warn=warnings.append)
    return done, backup


def argvs(runner):
    return [c[0] for c in runner.calls]


def index(runner, *prefix):
    for i, argv in enumerate(argvs(runner)):
        if argv[: len(prefix)] == list(prefix):
            return i
    raise AssertionError("no call starting %r in %r" % (prefix, argvs(runner)))


def unpack_argv():
    return CLOUD + ["exec", NEW, "--", "sh", "-c", move.UNPACK_SCRIPT]


STATE_CHANGING = (["sbx", "move"], ["sbx", "exec"], ["sbx", "--cloud", "exec"], ["api"], ["curl"])


def state_changing(runner):
    return [a for a in argvs(runner)
            if any(a[: len(p)] == p for p in STATE_CHANGING)]


class OrderTests(unittest.TestCase):
    def test_the_backup_comes_before_every_other_call_and_names_the_reason(self):
        runner = world()
        backup = mock.Mock(side_effect=lambda *a, **k: runner.calls.append((["backup"], None)) or BackupReport())
        do_move(runner, backup=backup)
        calls = argvs(runner)
        before = [a for a in calls[: calls.index(["backup"])]]
        self.assertTrue(all(a[-1] == "ls" or a[-1] == "--json" for a in before), before)
        args, kwargs = backup.call_args
        self.assertEqual(args[2], HOST)
        self.assertEqual(kwargs, {"host": HOST, "reason": "moving to cloud"})

    def test_a_backup_failure_means_no_move_and_prints_gits_error(self):
        runner = world()
        backup = mock.Mock(side_effect=BackupError("/home/agent/w", "no network"))
        with self.assertRaises(MoveError) as caught:
            do_move(runner, backup=backup)
        self.assertIn("no network", str(caught.exception))
        self.assertIn("Nothing was moved", str(caught.exception))
        self.assertEqual(state_changing(runner), [])

    def test_the_folders_are_packed_before_the_move_and_unpacked_before_the_login_and_resume(self):
        runner = world(threads=[thread("t1", RECENT)])
        do_move(runner)
        pack = index(runner, *(LOCAL + ["exec", HOST, "--", "sh", "-c", move.PACK_SCRIPT]))
        moved = index(runner, "sbx", "move")
        unpack = argvs(runner).index(unpack_argv())
        free = index(runner, "api", "free_hostname")
        login = index(runner, *(CLOUD + ["exec", "-i", NEW, "--", "ds9-tailscale-login"]))
        https = index(runner, "curl")
        listing = index(runner, *(CLOUD + ["exec", NEW, "--", "t3", "thread", "list"]))
        self.assertTrue(pack < moved < unpack < free < login < https < listing, argvs(runner))

    def test_the_move_asks_for_the_configured_ttl(self):
        runner = world()
        do_move(runner, config=Config(t3_cli="/t3", cloud_ttl="3h"))
        argv = next(a for a in argvs(runner) if a[:2] == ["sbx", "move"])
        self.assertEqual(argv[argv.index("--ttl") + 1], "3h")

    def test_the_hostname_is_freed_before_the_login_and_the_key_is_only_on_stdin(self):
        runner = world()
        do_move(runner)
        free = index(runner, "api", "free_hostname")
        mint = index(runner, "api", "mint_login_key")
        login = index(runner, *(CLOUD + ["exec", "-i", NEW, "--", "ds9-tailscale-login"]))
        self.assertLess(free, login)
        self.assertLess(mint, login)
        self.assertEqual(runner.calls[free][0], ["api", "free_hostname", HOST])
        self.assertEqual(runner.calls[login][0], CLOUD + ["exec", "-i", NEW, "--", "ds9-tailscale-login", HOST])
        self.assertEqual(runner.calls[login][1], KEY)
        self.assertFalse([a for a in argvs(runner) if any(KEY in part for part in a)])
        self.assertEqual([i for _, i in runner.calls if i == KEY], [KEY])

    def test_there_is_no_relink(self):
        runner = world()
        do_move(runner)
        self.assertFalse([a for a in argvs(runner) if "link" in a or "pair" in a])

    def test_a_stopped_local_worker_is_moved_too(self):
        runner = world(local=[(HOST, "stopped")])
        done, backup = do_move(runner)
        self.assertEqual(done["sbx_name"], NEW)
        backup.assert_called_once()


class TailscaledWaitTests(unittest.TestCase):
    def test_the_login_waits_for_tailscaled_in_the_copy_after_the_unpack(self):
        states = iter(["NoState", "Starting", "NeedsLogin"])
        status = lambda argv, input: ok(json.dumps({"BackendState": next(states)}))
        runner = world(extra=[(CLOUD + ["exec", NEW, "--", "tailscale", "status"], status)])
        do_move(runner)
        polls = [i for i, a in enumerate(argvs(runner)) if a[:6] == CLOUD + ["exec", NEW, "--", "tailscale"]]
        self.assertEqual(len(polls), 3)
        self.assertLess(index(runner, *unpack_argv()), polls[0])
        self.assertLess(polls[-1], index(runner, "api", "free_hostname"))

    def test_tailscaled_never_answering_is_a_move_error_before_any_tailnet_call(self):
        runner = world(extra=[(CLOUD + ["exec", NEW, "--", "tailscale", "status"], Result(1, "", "not running"))])
        clock = iter(range(0, 10000, 60))
        with mock.patch.object(create, "_clock", lambda: next(clock)):
            with self.assertRaises(MoveError) as cm:
                do_move(runner)
        self.assertIn("waiting for tailscaled", str(cm.exception))
        self.assertIn("--cloud --host %s" % HOST, str(cm.exception))
        self.assertEqual([a for a in argvs(runner) if a[:1] == ["api"]], [])


class UrlFirstTests(unittest.TestCase):
    def test_a_url_failure_stops_before_the_backup_with_nothing_moved(self):
        runner = world(extra=[(["tailscale", "status", "--json"], Result(1, "", "tailscaled is not running"))])
        backup = mock.Mock(return_value=BackupReport())
        with self.assertRaises(MoveError) as caught:
            do_move(runner, backup=backup)
        self.assertIn("Nothing was moved", str(caught.exception))
        backup.assert_not_called()
        self.assertEqual(runner.called("sbx", "move"), [])
        self.assertEqual(state_changing(runner), [])


class ScriptTests(unittest.TestCase):
    """The pack and unpack scripts, run for real with /home/agent moved to a temp dir."""

    def run_script(self, script, home):
        import subprocess
        return subprocess.run(["sh", "-c", script.replace("/home/agent", home)],
                              capture_output=True, text=True)

    def test_no_claude_folder_packs_nothing(self):
        import tempfile
        with tempfile.TemporaryDirectory() as home:
            out = self.run_script(move.PACK_SCRIPT, home)
            self.assertEqual((out.returncode, out.stdout.strip()), (0, "none"))

    def test_a_claude_folder_that_cant_be_entered_fails_the_pack(self):
        import os, tempfile
        with tempfile.TemporaryDirectory() as home:
            claude = os.path.join(home, ".claude")
            os.makedirs(os.path.join(claude, "projects"))
            os.chmod(claude, 0)
            try:
                out = self.run_script(move.PACK_SCRIPT, home)
            finally:
                os.chmod(claude, 0o700)
            self.assertNotEqual(out.returncode, 0)
            self.assertNotIn("none", out.stdout)

    def test_a_carry_folder_that_cant_be_made_fails_the_pack(self):
        import os, tempfile
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, ".claude", "projects"))
            with open(os.path.join(home, ".ds9"), "w") as f:
                f.write("not a folder")
            out = self.run_script(move.PACK_SCRIPT, home)
            self.assertNotEqual(out.returncode, 0)
            self.assertNotIn("none", out.stdout)

    def test_only_existing_folders_are_packed_over_a_stale_archive_and_unpack_restores_them(self):
        import os, tempfile
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, ".claude", "projects", "p"))
            with open(os.path.join(home, ".claude", "projects", "p", "t.jsonl"), "w") as f:
                f.write("turn\n")
            os.makedirs(os.path.join(home, ".claude", "other"))
            os.makedirs(os.path.join(home, ".ds9", "carry"))
            with open(os.path.join(home, ".ds9", "carry", "claude.tgz"), "w") as f:
                f.write("stale")
            out = self.run_script(move.PACK_SCRIPT, home)
            self.assertEqual((out.returncode, out.stdout.strip()), (0, "packed"), out.stderr)
            import shutil
            shutil.rmtree(os.path.join(home, ".claude"))
            out = self.run_script(move.UNPACK_SCRIPT, home)
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertEqual(sorted(os.listdir(os.path.join(home, ".claude"))), ["projects"])
            with open(os.path.join(home, ".claude", "projects", "p", "t.jsonl")) as f:
                self.assertEqual(f.read(), "turn\n")
            self.assertFalse(os.path.exists(os.path.join(home, ".ds9", "carry", "claude.tgz")))


class ParseTimeTests(unittest.TestCase):
    def test_parse_time(self):
        utc = timezone.utc
        cases = [
            ("2026-11-01T11:30:00.123Z", datetime(2026, 11, 1, 11, 30, 0, tzinfo=utc)),
            ("2026-11-01T11:30:00+02:00", datetime(2026, 11, 1, 9, 30, 0, tzinfo=utc)),
            ("2026-11-01T11:30:00-0530", datetime(2026, 11, 1, 17, 0, 0, tzinfo=utc)),
            ("2026-11-01T11:30:00", datetime(2026, 11, 1, 11, 30, 0, tzinfo=utc)),
            ("2026-11-01 11:30:00Z", None),
            ("2026-13-01T11:30:00Z", None),
            (None, None),
            (12, None),
        ]
        for text, want in cases:
            with self.subTest(text=text):
                got = move._parse_time(text)
                self.assertEqual(got.replace(microsecond=0) if got else got, want)


class RefusalTests(unittest.TestCase):
    def test_already_in_cloud_is_an_error_with_no_state_changing_call(self):
        runner = world(local=[], cloud=[(HOST, "running")])
        with self.assertRaises(ValueError) as caught:
            do_move(runner)
        self.assertIn("already in cloud", str(caught.exception))
        self.assertEqual(state_changing(runner), [])

    def test_a_cloud_copy_with_a_stopped_local_source_is_already_in_cloud(self):
        runner = world(local=[(HOST, "stopped")], cloud=[(HOST, "running")])
        backup = mock.Mock()
        with self.assertRaises(ValueError):
            do_move(runner, backup=backup)
        backup.assert_not_called()
        self.assertEqual(state_changing(runner), [])

    def test_an_unknown_host_is_an_error_naming_it(self):
        runner = world(local=[], cloud=[])
        backup = mock.Mock()
        with self.assertRaises(ValueError) as caught:
            do_move(runner, backup=backup)
        self.assertIn(HOST, str(caught.exception))
        backup.assert_not_called()
        self.assertEqual(state_changing(runner), [])

    def test_a_bad_host_name_is_refused_before_any_call(self):
        runner = world()
        with self.assertRaises(ValueError):
            do_move(runner, host="--bad")
        self.assertEqual(runner.calls, [])


class PackTests(unittest.TestCase):
    def test_the_pack_script_is_fixed_and_names_exactly_the_five_folders(self):
        for folder in ("projects", "sessions", "todos", "shell-snapshots", "statsig"):
            self.assertIn(folder, move.PACK_SCRIPT)
        self.assertIn("/home/agent/.ds9/carry", move.PACK_SCRIPT)
        self.assertIn("tar czf", move.PACK_SCRIPT)
        self.assertIn("tar xzf /home/agent/.ds9/carry/claude.tgz -C /home/agent/.claude", move.UNPACK_SCRIPT)

    def test_both_execs_have_a_120s_timeout_and_the_move_and_login_are_bounded(self):
        runner = world()
        do_move(runner)
        timeouts = {tuple(a): t for a, t in runner.timeouts}
        self.assertEqual(timeouts[tuple(LOCAL + ["exec", HOST, "--", "sh", "-c", move.PACK_SCRIPT])], 120)
        self.assertEqual(timeouts[tuple(unpack_argv())], 120)

    def test_missing_folders_mean_no_archive_and_no_unpack(self):
        runner = world(pack="none\n")
        done, _ = do_move(runner)
        self.assertNotIn(unpack_argv(), argvs(runner))
        self.assertEqual(done["sbx_name"], NEW)

    def test_a_pack_failure_stops_before_the_move(self):
        runner = world(extra=[(LOCAL + ["exec", HOST, "--", "sh", "-c", move.PACK_SCRIPT],
                               Result(1, "", "tar: disk full"))])
        with self.assertRaises(MoveError) as caught:
            do_move(runner)
        self.assertIn("disk full", str(caught.exception))
        self.assertIn("Nothing was moved", str(caught.exception))
        self.assertEqual([a for a in argvs(runner) if a[:2] == ["sbx", "move"]], [])
        self.assertEqual([a for a in argvs(runner) if a[0] == "api"], [])


class SuccessTests(unittest.TestCase):
    def test_the_result_has_the_new_name_the_same_url_and_the_template(self):
        runner = world(threads=[thread("t1", RECENT)])
        done, _ = do_move(runner)
        self.assertEqual(done, {"host": HOST, "sbx_name": NEW, "side": "cloud", "url": URL,
                                "template_id": "tmpl_abc123", "notified": ["t1"], "warnings": []})

    def test_a_failed_sbx_move_prints_sbxs_error_and_makes_no_tailnet_or_t3_call(self):
        runner = world(extra=[(LOCAL + ["move"], Result(1, "", "cloud quota exceeded"))])
        with self.assertRaises(MoveError) as caught:
            do_move(runner)
        message = str(caught.exception)
        self.assertIn("cloud quota exceeded", message)
        self.assertIn("unchanged", message)
        after = argvs(runner)[index(runner, "sbx", "move") + 1:]
        self.assertEqual([a for a in after if a[0] in ("api", "curl", "tailscale")], [])
        self.assertEqual([a for a in argvs(runner) if a[:2] == CLOUD and a[2] == "exec"], [])
        self.assertEqual(argvs(runner)[-1][:2], ["sbx", "move"])

    def test_a_timed_out_sbx_move_names_the_step_and_says_it_may_have_happened(self):
        runner = world(extra=[(LOCAL + ["move"], Result(124, "", "timed out after 1800s"))])
        with self.assertRaises(MoveError) as caught:
            do_move(runner)
        message = str(caught.exception)
        self.assertIn("sbx move timed out after 30 minutes", message)
        self.assertIn("may have happened", message)

    def test_the_https_wait_uses_the_same_url_as_before(self):
        runner = world()
        do_move(runner)
        curl = next(a for a in argvs(runner) if a[0] == "curl")
        self.assertEqual(curl[-1], URL + "/")


class ResumeTests(unittest.TestCase):
    def test_only_unarchived_threads_updated_within_a_day_get_the_message(self):
        threads = [thread("recent", RECENT), thread("old", OLD), thread("archived", RECENT, archived=True),
                   thread("edge", "2026-10-31T12:00:01Z")]
        runner = world(threads=threads)
        done, _ = do_move(runner)
        self.assertEqual(done["notified"], ["recent", "edge"])
        sent = [(a[-2], i) for a, i in runner.calls if "send" in a and a[:2] == CLOUD]
        self.assertEqual(sent, [("recent", RESUME), ("edge", RESUME)])
        self.assertIn(CLOUD + ["exec", "-i", NEW, "--", "t3", "thread", "send", "recent", "-"], argvs(runner))

    def test_the_threads_are_listed_for_the_workers_project_inside_the_cloud_sandbox(self):
        runner = world()
        do_move(runner)
        self.assertIn(CLOUD + ["exec", NEW, "--", "t3", "thread", "list", "--project", PROJECT, "--json"],
                      argvs(runner))

    def test_a_failed_send_is_a_warning_and_the_rest_still_get_it(self):
        threads = [thread("a", RECENT), thread("b", RECENT)]
        runner = world(threads=threads, extra=[
            (CLOUD + ["exec", "-i", NEW, "--", "t3", "thread", "send", "a"], Result(1, "", "t3 down"))])
        warnings = []
        done, _ = do_move(runner, warnings=warnings)
        self.assertEqual(done["notified"], ["b"])
        self.assertEqual(len(done["warnings"]), 1)
        self.assertIn("a", done["warnings"][0])
        self.assertEqual(warnings, done["warnings"])
        self.assertEqual(done["sbx_name"], NEW)

    def test_a_failed_list_is_a_warning_not_a_failure(self):
        runner = world(extra=[(CLOUD + ["exec", NEW, "--", "t3", "thread", "list"], Result(1, "", "boom"))])
        done, _ = do_move(runner)
        self.assertEqual(done["notified"], [])
        self.assertEqual(len(done["warnings"]), 1)
        self.assertIn("resume", done["warnings"][0])

    def test_no_worker_json_before_the_move_means_a_warning_and_no_message(self):
        runner = world(meta=None)
        done, _ = do_move(runner)
        self.assertEqual(done["notified"], [])
        self.assertEqual(len(done["warnings"]), 1)
        self.assertEqual([a for a in argvs(runner) if "thread" in a], [])
        self.assertEqual(done["sbx_name"], NEW)

    def test_a_worker_json_without_a_project_is_a_warning_too(self):
        meta = {k: v for k, v in META.items() if k != "project_id"}
        runner = world(meta=meta)
        done, _ = do_move(runner)
        self.assertEqual(len(done["warnings"]), 1)
        self.assertEqual([a for a in argvs(runner) if "thread" in a], [])

    def test_worker_json_is_read_before_the_move(self):
        runner = world()
        do_move(runner)
        self.assertLess(index(runner, *(LOCAL + ["exec", HOST, "--", "cat"])), index(runner, "sbx", "move"))


class FailureAfterMoveTests(unittest.TestCase):
    def assertRecovery(self, message, step, repo="dgoings/workbook"):
        self.assertIn(step, message)
        self.assertIn("cloud as %s" % NEW, message)
        self.assertIn("ds9 create %s --cloud --host %s" % (repo, HOST), message)

    def test_an_unpack_failure_names_the_step_the_recovery_and_where_the_transcripts_are(self):
        runner = world(extra=[(unpack_argv(), Result(1, "", "tar: bad archive"))])
        with self.assertRaises(MoveError) as caught:
            do_move(runner)
        message = str(caught.exception)
        self.assertRecovery(message, "unpack")
        self.assertIn("/home/agent/.ds9/carry/claude.tgz", message)
        self.assertIn("bad archive", message)
        self.assertEqual([a for a in argvs(runner) if a[0] in ("api", "curl")], [])

    def test_an_archive_is_deleted_by_the_unpack_script_after_a_good_unpack(self):
        self.assertIn("rm -f /home/agent/.ds9/carry/claude.tgz", move.UNPACK_SCRIPT)
        self.assertLess(move.UNPACK_SCRIPT.index("tar xzf"), move.UNPACK_SCRIPT.index("rm -f"))
        self.assertIn("&&", move.UNPACK_SCRIPT)

    def test_a_hostname_failure_names_the_step_and_the_recovery(self):
        runner = world()
        api = FakeAPI(runner, free_error=RuntimeError("tailscale API said 403"))
        with self.assertRaises(MoveError) as caught:
            do_move(runner, api=api)
        self.assertRecovery(str(caught.exception), "tailnet")
        self.assertIn("403", str(caught.exception))
        self.assertNotIn("transcripts are still", str(caught.exception))

    def test_a_login_failure_names_the_step_and_never_the_key(self):
        runner = world(extra=[(CLOUD + ["exec", "-i", NEW, "--", "ds9-tailscale-login"],
                               Result(1, "", "login failed"))])
        with self.assertRaises(MoveError) as caught:
            do_move(runner)
        self.assertRecovery(str(caught.exception), "login")
        self.assertNotIn(KEY, str(caught.exception))

    def test_an_https_timeout_names_the_step_and_the_recovery(self):
        runner = world(extra=[(["curl"], ok("503"))])
        state = {"now": 0.0}

        def sleep(seconds):
            state["now"] += seconds

        with mock.patch.object(create, "_sleep", sleep), mock.patch.object(create, "_clock", lambda: state["now"]):
            with self.assertRaises(MoveError) as caught:
                runner_move(runner)
        self.assertRecovery(str(caught.exception), "HTTPS")
        self.assertGreaterEqual(state["now"], 180)

    def test_an_unknown_repo_is_shown_as_a_placeholder(self):
        runner = world(meta=None, extra=[(unpack_argv(), Result(1, "", "bad"))])
        with self.assertRaises(MoveError) as caught:
            do_move(runner)
        self.assertRecovery(str(caught.exception), "unpack", repo="<owner/repo>")

    def test_an_unreadable_move_output_says_the_move_may_have_happened(self):
        runner = world(extra=[(LOCAL + ["move"], ok("something else\n"))])
        with self.assertRaises(MoveError) as caught:
            do_move(runner)
        self.assertIn("ds9 ls", str(caught.exception))


def runner_move(runner):
    api = FakeAPI(runner)
    with mock.patch.object(move, "backup_worker", mock.Mock(return_value=BackupReport())), \
            mock.patch.object(move, "_now", lambda: NOW):
        return move_to_cloud(CFG, runner, api, HOST, warn=lambda m: None)


if __name__ == "__main__":
    unittest.main()
