import contextlib
import io
import json
import unittest
from unittest import mock

from ds9 import __main__ as cli
from ds9.__main__ import COMMANDS, main
from ds9.config import Config
from ds9.run import CommandError, Result

STUBS = [c for c in COMMANDS if c not in ("create", "link")]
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


class StubTests(unittest.TestCase):
    def test_commands_not_built_yet_are_stubs_exiting_2(self):
        self.assertEqual(
            COMMANDS, ["create", "link", "ls", "pair", "move", "stop", "rm", "sweep"]
        )
        for cmd in STUBS:
            for extra in ([], ["--json"]):
                code, _, err = run_main([cmd] + extra)
                self.assertEqual(code, 2, cmd)
                self.assertIn("not implemented", err)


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


if __name__ == "__main__":
    unittest.main()
