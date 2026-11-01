import unittest

from ds9.names import HOST_RE, validate_host


class ValidateHostTest(unittest.TestCase):
    def test_accepts_valid(self):
        self.assertEqual(validate_host("ds9-workbook-ab12"), "ds9-workbook-ab12")

    def test_rejects_leading_dash(self):
        with self.assertRaises(ValueError):
            validate_host("-x")

    def test_rejects_uppercase(self):
        with self.assertRaises(ValueError):
            validate_host("X")

    def test_rejects_too_short(self):
        with self.assertRaises(ValueError):
            validate_host("a")

    def test_length_bounds(self):
        self.assertEqual(validate_host("a" * 39), "a" * 39)
        with self.assertRaises(ValueError):
            validate_host("a" * 40)

    def test_rejects_trailing_newline(self):
        with self.assertRaises(ValueError):
            validate_host("ds9-ab\n")

    def test_regex_value(self):
        self.assertEqual(HOST_RE, r"^[a-z0-9][a-z0-9-]{1,38}$")


if __name__ == "__main__":
    unittest.main()
