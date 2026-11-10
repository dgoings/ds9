import contextlib
import io
import json
import unittest

from ds9.output import emit


class EmitTest(unittest.TestCase):
    def capture(self, *args):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            emit(*args)
        return buf.getvalue()

    def test_json_is_one_line(self):
        out = self.capture({"a": 1, "b": ["x", "y"]}, True, "ignored")
        self.assertEqual(out.count("\n"), 1)
        self.assertEqual(json.loads(out), {"a": 1, "b": ["x", "y"]})

    def test_text_mode_prints_text(self):
        self.assertEqual(self.capture({"a": 1}, False, "hello"), "hello\n")


if __name__ == "__main__":
    unittest.main()
