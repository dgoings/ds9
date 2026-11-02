import contextlib
import io
import json
import unittest
from unittest import mock

from ds9 import __main__ as cli
from ds9.__main__ import COMMANDS, main
from ds9 import qr
from ds9.config import Config
from ds9.launchd import repo_root
from ds9.manage import RemoveError, RemoveReport
from ds9.move import MoveError
from ds9.run import CommandError, Result
from tests.sticky import StickyRunner

DESCRIPTION = {
    "host": "ds9-workbook-ab12", "sbx_name": "ds9-workbook-ab12", "side": "local",
    "url": "https://ds9-workbook-ab12.tail.ts.net", "environmentId": "env-1",
    "projectId": "proj-1", "repo": "dgoings/workbook", "branch": "ds9/ds9-workbook-ab12",
}


def run_main(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = main(argv)
    return code, out.getvalue(), err.getvalue()


class CommandTests(unittest.TestCase):
    MINIMAL = {"create": ["o/r"], "link": ["ds9-a-1234"], "pair": ["ds9-a-1234"],
               "move": ["ds9-a-1234", "--to", "cloud"], "start": ["ds9-a-1234"], "stop": ["ds9-a-1234"], "rm": ["ds9-a-1234"]}

    def test_the_commands(self):
        self.assertEqual(
            COMMANDS, ["create", "link", "ls", "pair", "move", "start", "stop", "rm", "sweep",
                       "install-sweep", "uninstall-sweep"]
        )
        self.assertEqual(sorted(cli._HANDLERS), sorted(COMMANDS))

    def test_every_command_parses_with_its_json_flag(self):
        parser = cli.build_parser()
        for cmd in COMMANDS:
            args = parser.parse_args([cmd] + self.MINIMAL.get(cmd, []) + ["--json"])
            self.assertEqual(args.command, cmd)
            self.assertTrue(args.json, cmd)


class CreateCommandTests(unittest.TestCase):
    def setUp(self):
        patches = [
            mock.patch.object(cli, "load_config", return_value=Config()),
            mock.patch.object(cli, "Runner"),
            mock.patch.object(cli, "TailscaleAPI"),
            mock.patch.object(cli, "create_worker", return_value=dict(DESCRIPTION)),
        ]
        self.mocks = [p.start() for p in patches]
        for p in patches:
            self.addCleanup(p.stop)
        self.create = self.mocks[3]
        self.api_class = self.mocks[2]

    def test_defaults_to_local_and_passes_the_arguments(self):
        code, out, _ = run_main(["create", "dgoings/workbook", "--json"])
        self.assertEqual(code, 0)
        _, kwargs = self.create.call_args
        self.assertEqual((kwargs["repo"], kwargs["side"], kwargs["branch"], kwargs["host"], kwargs["task"]),
                         ("dgoings/workbook", "local", None, None, {}))

    def test_json_output_is_one_line_with_the_fields(self):
        code, out, _ = run_main(["create", "dgoings/workbook", "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(len(out.strip().splitlines()), 1)
        self.assertEqual(json.loads(out), DESCRIPTION)

    def test_text_output_for_people(self):
        _, out, _ = run_main(["create", "dgoings/workbook"])
        self.assertIn("ds9-workbook-ab12", out)
        self.assertIn("https://ds9-workbook-ab12.tail.ts.net", out)
        with self.assertRaises(ValueError):
            json.loads(out)

    def test_flags(self):
        run_main(["create", "o/r", "--cloud", "--branch", "b", "--host", "ds9-x-0001",
                  "--task-id", "T-1", "--task-title", "Do it", "--board", "main"])
        _, kwargs = self.create.call_args
        self.assertEqual(kwargs["side"], "cloud")
        self.assertEqual(kwargs["branch"], "b")
        self.assertEqual(kwargs["host"], "ds9-x-0001")
        self.assertEqual(kwargs["task"], {"task_id": "T-1", "task_title": "Do it", "board": "main"})

    def test_local_and_cloud_conflict(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            main(["create", "o/r", "--local", "--cloud"])

    def test_the_api_is_not_built_until_something_needs_it(self):
        run_main(["create", "o/r"])
        self.api_class.from_keychain.assert_not_called()
        api = self.create.call_args[0][2]
        api.mint_login_key()
        self.api_class.from_keychain.assert_called_once()

    def test_a_failure_prints_the_message_to_stderr_and_exits_1(self):
        self.create.side_effect = RuntimeError("it broke\nWorker ds9-x exists: `ds9 rm ds9-x` removes it")
        code, out, err = run_main(["create", "o/r", "--json"])
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("ds9 rm ds9-x", err)


class LinkCommandTests(unittest.TestCase):
    def setUp(self):
        patches = [
            mock.patch.object(cli, "load_config", return_value=Config()),
            mock.patch.object(cli, "Runner"),
            mock.patch.object(cli, "TailscaleAPI"),
            mock.patch.object(cli, "link", return_value="env-1"),
            mock.patch.object(cli, "worker_url", return_value="https://h.tail.ts.net"),
        ]
        self.mocks = [p.start() for p in patches]
        for p in patches:
            self.addCleanup(p.stop)

    def test_link_prints_the_environment_and_never_touches_the_keychain(self):
        code, out, _ = run_main(["link", "ds9-h-0001", "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"host": "ds9-h-0001", "url": "https://h.tail.ts.net",
                                           "environmentId": "env-1"})
        self.mocks[2].from_keychain.assert_not_called()

    def test_link_text(self):
        _, out, _ = run_main(["link", "ds9-h-0001"])
        self.assertIn("env-1", out)

    def test_link_error_exits_1(self):
        self.mocks[3].side_effect = ValueError("no worker ds9-h-0001")
        code, _, err = run_main(["link", "ds9-h-0001"])
        self.assertEqual(code, 1)
        self.assertIn("no worker ds9-h-0001", err)


class _CliCase(unittest.TestCase):
    def setUp(self):
        self.mocks = {}
        for name, kwargs in self.patches().items():
            p = mock.patch.object(cli, name, **kwargs)
            self.mocks[name] = p.start()
            self.addCleanup(p.stop)

    def patches(self):
        return {}


BASE = {"load_config": {"return_value": Config()}, "Runner": {}, "TailscaleAPI": {}}


class LsCommandTests(_CliCase):
    SURVEY = {
        "workers": [{"host": "ds9-a", "sbx_name": "ds9-a", "side": "local", "status": "running",
                     "repo": "o/r", "branch": "b", "task_id": "T-1", "task_title": None, "age": "2h",
                     "created_at": None, "linked": True, "link_status": "reachable", "link_expires": None,
                     "url": "https://ds9-a.t.ts.net", "node_online": True}],
        "sources": [], "templates": [],
    }

    def patches(self):
        return dict(BASE, survey={"return_value": self.SURVEY})

    def test_json_is_one_line_with_workers_sources_and_templates(self):
        code, out, _ = run_main(["ls", "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(len(out.strip().splitlines()), 1)
        self.assertEqual(json.loads(out), self.SURVEY)

    def test_text_is_the_table(self):
        code, out, _ = run_main(["ls"])
        self.assertEqual(code, 0)
        self.assertIn("HOST", out.splitlines()[0])
        self.assertIn("ds9-a", out)
        with self.assertRaises(ValueError):
            json.loads(out)

    def test_the_keychain_is_read_only_if_the_api_is_used(self):
        run_main(["ls"])
        self.mocks["TailscaleAPI"].from_keychain.assert_not_called()
        api = self.mocks["survey"].call_args[0][2]
        api.list_sbx_nodes()
        self.mocks["TailscaleAPI"].from_keychain.assert_called_once()


class PairCommandTests(_CliCase):
    DONE = {"url": "https://ds9-a.t.ts.net/pair#token=TOK", "appLink": "t3code://pair?pairingUrl=x"}

    def patches(self):
        return dict(BASE, pair_worker={"return_value": dict(self.DONE)})

    PLAIN_QR = qr.render(qr.encode(DONE["url"].encode()), color=False)

    def test_json_is_url_app_link_and_the_plain_qr(self):
        code, out, err = run_main(["pair", "ds9-a", "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), dict(self.DONE, qr=self.PLAIN_QR))
        self.assertNotIn("\x1b", json.loads(out)["qr"])
        self.assertEqual(len(out.strip().splitlines()), 1)
        self.assertEqual(err, "")

    def test_text_has_the_url_the_app_link_and_the_qr_of_the_url(self):
        code, out, err = run_main(["pair", "ds9-a"])
        self.assertEqual(code, 0)
        self.assertIn(self.DONE["url"], out)
        self.assertIn(self.DONE["appLink"], out)
        self.assertIn(self.PLAIN_QR, out)  # stdout is not a terminal here
        self.assertNotIn("\x1b", out)
        self.assertEqual(err, "")

    def test_the_text_qr_has_color_only_on_a_terminal(self):
        class Tty(io.StringIO):
            def isatty(self):
                return True

        out = Tty()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(main(["pair", "ds9-a"]), 0)
        self.assertIn(qr.render(qr.encode(self.DONE["url"].encode()), color=True), out.getvalue())
        self.assertIn("\x1b[30;47m", out.getvalue())

    def test_the_device_label_defaults_to_phone(self):
        run_main(["pair", "ds9-a"])
        self.assertEqual(self.mocks["pair_worker"].call_args[0][2:], ("ds9-a",))
        self.assertEqual(self.mocks["pair_worker"].call_args[1], {"device": "phone"})
        run_main(["pair", "ds9-a", "--device", "ipad"])
        self.assertEqual(self.mocks["pair_worker"].call_args[1], {"device": "ipad"})

    def test_a_failure_exits_1_with_the_message_on_stderr(self):
        self.mocks["pair_worker"].side_effect = ValueError("no worker ds9-a on this machine or in cloud")
        code, out, err = run_main(["pair", "ds9-a"])
        self.assertEqual((code, out), (1, ""))
        self.assertIn("no worker ds9-a", err)


class PairEndToEndTests(unittest.TestCase):
    def test_the_token_shows_up_only_in_the_urls_and_the_qr(self):
        token = "SECRETTOKEN-abc_123"
        suffix = "tailxxxxxx.ts.net"
        runner = StickyRunner([
            (["tailscale", "status", "--json"],
             Result(0, json.dumps({"Self": {"DNSName": "hub.%s." % suffix, "UserID": 1},
                                   "MagicDNSSuffix": suffix}), "")),
            (["sbx", "ls"], Result(0, json.dumps([{"name": "ds9-a", "status": "running"}]), "")),
            (["sbx", "exec", "ds9-a", "--", "t3", "pair"],
             Result(0, "Server: x\nToken: %s\n" % token, "warn %s" % token)),
        ])
        with mock.patch.object(cli, "load_config", return_value=Config()), \
                mock.patch.object(cli, "Runner", return_value=runner):
            code, out, err = run_main(["pair", "ds9-a"])
        self.assertEqual(code, 0)
        self.assertEqual(err, "")
        carrying = [line for line in out.splitlines() if token in line or "token%3D" in line]
        self.assertEqual(len(carrying), 2, carrying)
        self.assertTrue(any(line.strip().startswith("https://") for line in carrying))
        self.assertTrue(any("t3code://" in line for line in carrying))
        url = "https://ds9-a.%s/pair#token=%s" % (suffix, token)
        self.assertIn(qr.render(qr.encode(url.encode()), color=False), out)
        for argv, stdin in runner.calls:
            self.assertNotIn(token, " ".join(argv) + (stdin or ""))


class StartCommandTests(_CliCase):
    INFO = {"host": "ds9-a", "sbx_name": "ds9-a", "side": "local", "url": "https://ds9-a.t.ts.net"}

    def patches(self):
        return dict(BASE, start_worker={"return_value": (dict(self.INFO), True)})

    def test_json_is_host_sbx_name_side_and_url(self):
        code, out, _ = run_main(["start", "ds9-a", "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), self.INFO)

    def test_text_says_what_happened(self):
        _, out, _ = run_main(["start", "ds9-a"])
        self.assertIn("started ds9-a", out)
        self.assertIn(self.INFO["url"], out)

    def test_an_already_running_worker_says_so_and_exits_0(self):
        self.mocks["start_worker"].return_value = (dict(self.INFO), False)
        code, out, _ = run_main(["start", "ds9-a"])
        self.assertEqual(code, 0)
        self.assertIn("already running", out)
        code, out, _ = run_main(["start", "ds9-a", "--json"])
        self.assertEqual(json.loads(out), self.INFO)

    def test_a_failure_exits_1(self):
        self.mocks["start_worker"].side_effect = ValueError("no worker ds9-a on this machine or in cloud")
        code, _, err = run_main(["start", "ds9-a"])
        self.assertEqual(code, 1)
        self.assertIn("ds9-a", err)


class PairJsonEndToEndTests(unittest.TestCase):
    def test_the_token_is_only_in_url_app_link_and_qr(self):
        token = "SECRETTOKEN-abc_123"
        suffix = "tailxxxxxx.ts.net"
        runner = StickyRunner([
            (["tailscale", "status", "--json"],
             Result(0, json.dumps({"Self": {"DNSName": "hub.%s." % suffix, "UserID": 1},
                                   "MagicDNSSuffix": suffix}), "")),
            (["sbx", "ls"], Result(0, json.dumps([{"name": "ds9-a", "status": "running"}]), "")),
            (["sbx", "exec", "ds9-a", "--", "t3", "pair"], Result(0, "Token: %s\n" % token, "")),
        ])
        with mock.patch.object(cli, "load_config", return_value=Config()), \
                mock.patch.object(cli, "Runner", return_value=runner):
            code, out, err = run_main(["pair", "ds9-a", "--json"])
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertEqual(sorted(data), ["appLink", "qr", "url"])
        self.assertNotIn("\x1b", data["qr"])
        self.assertEqual(data["qr"], qr.render(qr.encode(data["url"].encode()), color=False))
        # The QR encodes the token but shows it only as modules, never as text.
        self.assertEqual(sorted(k for k, v in data.items() if token in v), ["appLink", "url"])
        self.assertEqual(err, "")


class StopCommandTests(_CliCase):
    def patches(self):
        return dict(BASE, stop_worker={"return_value": ("cloud", "ds9-a")})

    def test_stop_json_and_text(self):
        code, out, _ = run_main(["stop", "ds9-a", "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"host": "ds9-a", "side": "cloud", "sbx_name": "ds9-a",
                                           "status": "stopped"})
        _, out, _ = run_main(["stop", "ds9-a"])
        self.assertIn("stopped ds9-a", out)

    def test_an_absent_worker_exits_1(self):
        self.mocks["stop_worker"].side_effect = ValueError("no worker ds9-a on this machine or in cloud")
        code, _, err = run_main(["stop", "ds9-a"])
        self.assertEqual(code, 1)
        self.assertIn("ds9-a", err)


class RmCommandTests(_CliCase):
    def report(self, **kw):
        report = RemoveReport("ds9-a")
        report.removed.append("local sandbox ds9-a")
        for key, value in kw.items():
            setattr(report, key, value)
        return report

    def patches(self):
        return dict(BASE, remove_worker={"return_value": self.report()})

    def test_success_exits_0_and_prints_what_was_removed(self):
        code, out, _ = run_main(["rm", "ds9-a"])
        self.assertEqual(code, 0)
        self.assertIn("local sandbox ds9-a", out)
        _, kwargs = self.mocks["remove_worker"].call_args
        self.assertEqual(kwargs["force"], False)

    def test_force_is_passed_on(self):
        run_main(["rm", "ds9-a", "--force"])
        self.assertEqual(self.mocks["remove_worker"].call_args[1]["force"], True)

    def test_a_failed_step_exits_1_but_still_reports(self):
        self.mocks["remove_worker"].return_value = self.report(failed=["T3 link e1: boom"])
        code, out, _ = run_main(["rm", "ds9-a"])
        self.assertEqual(code, 1)
        self.assertIn("T3 link e1", out)
        code, out, _ = run_main(["rm", "ds9-a", "--json"])
        self.assertEqual(code, 1)
        data = json.loads(out)
        self.assertEqual((data["ok"], data["failed"]), (False, ["T3 link e1: boom"]))

    def test_a_backup_failure_exits_1_with_the_message_on_stderr(self):
        self.mocks["remove_worker"].side_effect = RemoveError("push failed\nNothing was removed. ds9 rm --force")
        code, out, err = run_main(["rm", "ds9-a"])
        self.assertEqual((code, out), (1, ""))
        self.assertIn("--force", err)


class MoveCommandTests(_CliCase):
    DONE = {"host": "ds9-a", "sbx_name": "ds9-a-zq9", "side": "cloud", "url": "https://ds9-a.t.ts.net",
            "template_id": "tmpl_1", "notified": ["t1"], "warnings": []}

    def patches(self):
        return dict(BASE, move_to_cloud={"return_value": dict(self.DONE)})

    def test_json_is_the_result_dict(self):
        code, out, _ = run_main(["move", "ds9-a", "--to", "cloud", "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), self.DONE)
        args, _ = self.mocks["move_to_cloud"].call_args
        self.assertEqual(args[3], "ds9-a")

    def test_text_names_the_new_sandbox_and_the_url(self):
        code, out, _ = run_main(["move", "ds9-a", "--to", "cloud"])
        self.assertEqual(code, 0)
        self.assertIn("ds9-a-zq9", out)
        self.assertIn("https://ds9-a.t.ts.net", out)

    def test_to_local_exits_2_and_makes_no_call_at_all(self):
        code, out, err = run_main(["move", "ds9-a", "--to", "local"])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("Moving to local isn't built yet.", err)
        self.mocks["move_to_cloud"].assert_not_called()
        self.mocks["load_config"].assert_not_called()
        self.mocks["Runner"].assert_not_called()
        self.mocks["TailscaleAPI"].from_keychain.assert_not_called()

    def test_to_is_required(self):
        with self.assertRaises(SystemExit) as caught:
            run_main(["move", "ds9-a"])
        self.assertEqual(caught.exception.code, 2)

    def test_a_failure_exits_1_with_the_message_on_stderr(self):
        self.mocks["move_to_cloud"].side_effect = MoveError("unpacking failed\nds9 create o/r --cloud --host ds9-a")
        code, out, err = run_main(["move", "ds9-a", "--to", "cloud"])
        self.assertEqual((code, out), (1, ""))
        self.assertIn("--host ds9-a", err)

    def test_a_refusal_exits_1(self):
        self.mocks["move_to_cloud"].side_effect = ValueError("ds9-a is already in cloud")
        code, _, err = run_main(["move", "ds9-a", "--to", "cloud"])
        self.assertEqual(code, 1)
        self.assertIn("already in cloud", err)


class SweepCommandTests(_CliCase):
    def result(self, dry_run=False):
        from ds9.sweep import Action, SweepResult
        stop = Action("stop", "ds9-a-ab12", "ds9-a-ab12", "local", "idle 5h (threshold 4h)", done=not dry_run)
        gone = Action("remove", "ds9-b-cd34", "ds9-b-cd34", "local", "stopped 80h (limit 72h)",
                      error="could not back up ds9-b-cd34")
        return SweepResult([stop, gone], ["ds9-b-cd34: could not back up"], dry_run=dry_run)

    def patches(self):
        return dict(BASE, run_sweep={"return_value": self.result()})

    def test_text_prints_a_line_per_action_and_the_warnings(self):
        code, out, _ = run_main(["sweep"])
        self.assertEqual(code, 0)  # a per-worker failure is a warning, not an exit code
        self.assertIn("stop ds9-a-ab12: idle 5h (threshold 4h)", out)
        self.assertIn("warning: ds9-b-cd34: could not back up", out)

    def test_json_has_actions_and_warnings(self):
        code, out, _ = run_main(["sweep", "--json"])
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertEqual(sorted(data), ["actions", "warnings"])
        self.assertEqual(data["actions"][0]["kind"], "stop")

    def test_dry_run_is_passed_on(self):
        run_main(["sweep"])
        self.assertFalse(self.mocks["run_sweep"].call_args[1]["dry_run"])
        self.mocks["run_sweep"].return_value = self.result(dry_run=True)
        code, out, _ = run_main(["sweep", "--dry-run"])
        self.assertEqual(code, 0)
        self.assertTrue(self.mocks["run_sweep"].call_args[1]["dry_run"])
        self.assertIn("[dry run] stop ds9-a-ab12", out)

    def test_a_sweep_that_cannot_run_exits_1(self):
        self.mocks["run_sweep"].side_effect = CommandError(["sbx", "ls", "--json"], Result(1, "", "no daemon"))
        code, out, err = run_main(["sweep"])
        self.assertEqual((code, out), (1, ""))
        self.assertIn("no daemon", err)


class InstallSweepCommandTests(_CliCase):
    DONE = {"plist": "/h/Library/LaunchAgents/com.ds9.sweep.plist", "content": "<plist/>", "written": True,
            "loaded": True, "commands": [["launchctl", "bootstrap", "gui/501", "/h/x.plist"]]}

    def patches(self):
        return dict(BASE, install_sweep={"return_value": dict(self.DONE)},
                    uninstall_sweep={"return_value": {"plist": "/h/x.plist", "removed": True,
                                                      "commands": [["launchctl", "bootout", "gui/501/com.ds9.sweep"]]}})

    def test_install_passes_the_path_of_this_shell(self):
        with mock.patch.dict("os.environ", {"PATH": "/opt/homebrew/bin:/usr/bin"}):
            code, out, _ = run_main(["install-sweep"])
        self.assertEqual(code, 0)
        kwargs = self.mocks["install_sweep"].call_args[1]
        self.assertEqual(kwargs["path"], "/opt/homebrew/bin:/usr/bin")
        self.assertFalse(kwargs["dry_run"])
        self.assertEqual(kwargs["repo"], repo_root())
        self.assertEqual(kwargs["extra_env"], {})
        self.assertIn("com.ds9.sweep.plist", out)

    def test_the_ds9_settings_of_this_shell_are_passed_on(self):
        env = {"PATH": "/usr/bin", "DS9_HOME": "/h/ds9", "DS9_T3_CLI": "/bin/t3", "DS9_CLAUDE_IMAGE": "img",
               "DS9_OTHER": "no"}
        with mock.patch.dict("os.environ", env, clear=True):
            run_main(["install-sweep"])
        self.assertEqual(self.mocks["install_sweep"].call_args[1]["extra_env"],
                         {"DS9_HOME": "/h/ds9", "DS9_T3_CLI": "/bin/t3", "DS9_CLAUDE_IMAGE": "img"})

    def test_dry_run_prints_the_plist_and_the_commands(self):
        self.mocks["install_sweep"].return_value = dict(self.DONE, written=False, loaded=False,
                                                        content="<plist>FILLED</plist>")
        code, out, _ = run_main(["install-sweep", "--dry-run"])
        self.assertEqual(code, 0)
        self.assertTrue(self.mocks["install_sweep"].call_args[1]["dry_run"])
        self.assertIn("<plist>FILLED</plist>", out)
        self.assertIn("launchctl bootstrap gui/501 /h/x.plist", out)

    def test_json(self):
        code, out, _ = run_main(["install-sweep", "--json"])
        self.assertEqual(json.loads(out)["plist"], self.DONE["plist"])

    def test_uninstall(self):
        code, out, _ = run_main(["uninstall-sweep", "--dry-run", "--json"])
        self.assertEqual(code, 0)
        self.assertTrue(self.mocks["uninstall_sweep"].call_args[1]["dry_run"])
        self.assertTrue(json.loads(out)["removed"])


if __name__ == "__main__":
    unittest.main()
