import contextlib
import io
import unittest

from ds9.__main__ import COMMANDS, main


class MainTest(unittest.TestCase):
    def test_every_command_is_a_stub_exiting_2(self):
        self.assertEqual(
            COMMANDS, ["create", "adopt", "link", "ls", "pair", "move", "stop", "rm", "sweep"]
        )
        for cmd in COMMANDS:
            for extra in ([], ["--json"]):
                err = io.StringIO()
                with contextlib.redirect_stderr(err):
                    self.assertEqual(main([cmd] + extra), 2, cmd)
                self.assertIn("not implemented", err.getvalue())


if __name__ == "__main__":
    unittest.main()
