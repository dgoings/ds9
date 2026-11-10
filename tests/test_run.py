import unittest

from ds9.run import CommandError, Result, Runner
from tests.fakes import FakeRunner


class CommandErrorTest(unittest.TestCase):
    def test_message_omits_input(self):
        err = CommandError(["tailscale", "up"], Result(1, "", "boom"))
        self.assertIn("tailscale up", str(err))
        self.assertIn("boom", str(err))

    def test_input_is_not_stored_in_message(self):
        runner = FakeRunner([(["tailscale"], Result(1, "", "denied"))])
        with self.assertRaises(CommandError) as cm:
            runner.run(["tailscale", "up"], input="tskey-secret")
        self.assertNotIn("tskey-secret", str(cm.exception))


class RealRunnerTest(unittest.TestCase):
    def test_runs_and_captures(self):
        r = Runner().run(["sh", "-c", "echo out; echo err >&2; exit 0"])
        self.assertEqual((r.code, r.stdout, r.stderr), (0, "out\n", "err\n"))

    def test_input_goes_to_stdin(self):
        r = Runner().run(["cat"], input="hello")
        self.assertEqual(r.stdout, "hello")

    def test_check_raises_on_nonzero(self):
        with self.assertRaises(CommandError) as cm:
            Runner().run(["sh", "-c", "exit 3"])
        self.assertEqual(cm.exception.result.code, 3)

    def test_check_false_returns_result(self):
        self.assertEqual(Runner().run(["sh", "-c", "exit 3"], check=False).code, 3)

    def test_cwd_and_env(self):
        r = Runner().run(["sh", "-c", "echo $FOO; pwd"], cwd="/", env={"FOO": "bar", "PATH": "/bin:/usr/bin"})
        self.assertEqual(r.stdout, "bar\n/\n")

    def test_timeout_raises_command_error(self):
        with self.assertRaises(CommandError):
            Runner().run(["sleep", "5"], timeout=0.2)


class FakeRunnerTest(unittest.TestCase):
    def test_default_response(self):
        self.assertEqual(FakeRunner().run(["anything"]), Result(0, "", ""))

    def test_prefix_match_consumed_once_in_order(self):
        fake = FakeRunner([
            (["sbx", "ls"], Result(0, "one", "")),
            (["sbx", "ls"], Result(0, "two", "")),
        ])
        self.assertEqual(fake.run(["sbx", "ls", "--json"]).stdout, "one")
        self.assertEqual(fake.run(["sbx", "ls"]).stdout, "two")
        self.assertEqual(fake.run(["sbx", "ls"]).stdout, "")

    def test_non_matching_prefix_ignored(self):
        fake = FakeRunner([(["sbx", "rm"], Result(0, "x", ""))])
        self.assertEqual(fake.run(["sbx", "ls"]).stdout, "")

    def test_records_calls_with_input(self):
        fake = FakeRunner()
        fake.run(["a", "b"], input="secret")
        fake.run(["c"])
        self.assertEqual(fake.calls, [(["a", "b"], "secret"), (["c"], None)])

    def test_check_raises_unless_disabled(self):
        fake = FakeRunner([(["x"], Result(2, "", "bad")), (["x"], Result(2, "", "bad"))])
        with self.assertRaises(CommandError):
            fake.run(["x"])
        self.assertEqual(fake.run(["x"], check=False).code, 2)


if __name__ == "__main__":
    unittest.main()
