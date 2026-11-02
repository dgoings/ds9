import os
import unittest

from ds9 import qr

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")


def load(name):
    """``(data, mask, matrix)`` from a fixture written with the qrcode library."""
    header, rows = {}, []
    with open(os.path.join(FIXTURES, name)) as f:
        for line in f.read().splitlines():
            if line.startswith("# "):
                key, _, value = line[2:].partition(": ")
                header[key] = value
            elif line:
                rows.append([c == "1" for c in line])
    return header["data"].encode(), int(header["mask"]), rows


class EncodeFixtureTests(unittest.TestCase):
    def check(self, name):
        data, mask, expected = load(name)
        self.assertEqual(qr.encode(data, mask=mask), expected)

    def test_pairing_length_url_with_mask_0(self):
        data, _, matrix = load("qr_pairing_m0.txt")
        self.assertTrue(data.startswith(b"https://ds9-workbook-ab12.tailxxxxxx.ts.net/pair#token="))
        self.assertEqual(len(data), 98)
        self.assertEqual(len(matrix), 37)  # version 5
        self.check("qr_pairing_m0.txt")

    def test_pairing_length_url_with_mask_5(self):
        self.check("qr_pairing_m5.txt")

    def test_version_10_has_blocks_of_two_sizes_and_version_info(self):
        self.check("qr_v10_m2.txt")

    def test_version_1(self):
        self.check("qr_v1_m1.txt")


class EncodeTests(unittest.TestCase):
    def test_the_smallest_version_that_fits_is_chosen(self):
        # Byte mode, level L: 17, 32, 53, 78, 106, 134, 154, 192, 230, 271 bytes.
        for length, version in [(1, 1), (17, 1), (18, 2), (106, 5), (107, 6), (154, 7),
                                (155, 8), (230, 9), (231, 10), (271, 10)]:
            matrix = qr.encode(b"x" * length)
            self.assertEqual(len(matrix), 17 + 4 * version, length)

    def test_too_long_for_version_10_is_an_error(self):
        with self.assertRaises(ValueError):
            qr.encode(b"x" * 272)

    def test_auto_mask_returns_a_square_matrix_with_the_fixed_patterns(self):
        data, _, _ = load("qr_pairing_m0.txt")
        matrix = qr.encode(data)
        self.assertEqual(len(matrix), 37)
        self.assertTrue(all(len(row) == 37 for row in matrix))
        # Finder patterns, timing and the dark module do not depend on the mask.
        finder = [[True] * 7, [True] + [False] * 5 + [True], [True, False, True, True, True, False, True]]
        for x, y in ((0, 0), (30, 0), (0, 30)):
            self.assertEqual([matrix[y][x:x + 7]], [finder[0]])
            self.assertEqual([matrix[y + 6][x:x + 7]], [finder[0]])
            self.assertEqual([matrix[y + 1][x:x + 7]], [finder[1]])
            self.assertEqual([matrix[y + 2][x:x + 7]], [finder[2]])
        self.assertEqual([matrix[6][i] for i in range(8, 29)], [i % 2 == 0 for i in range(8, 29)])
        self.assertTrue(matrix[4 * 5 + 9][8])

    def test_auto_mask_picks_the_lowest_penalty(self):
        data, _, _ = load("qr_pairing_m0.txt")
        scores = {m: qr._penalty(qr.encode(data, mask=m)) for m in range(8)}
        self.assertEqual(qr._penalty(qr.encode(data)), min(scores.values()))

    def test_bad_mask_is_an_error(self):
        for mask in (-1, 8):
            with self.assertRaises(ValueError):
                qr.encode(b"x", mask=mask)


class RenderTests(unittest.TestCase):
    def test_quiet_zone_and_half_blocks(self):
        matrix = qr.encode(b"HELLO")
        text = qr.render(matrix)
        plain = text.replace("\x1b[30;47m", "").replace("\x1b[0m", "")
        lines = plain.split("\n")
        size = len(matrix)
        width = size + 8
        self.assertTrue(all(len(line) == width for line in lines))
        self.assertEqual(len(lines), (size + 8 + 1) // 2)
        # The quiet zone is blank, 4 modules on each side.
        self.assertEqual(lines[0], " " * width)
        self.assertEqual(lines[1], " " * width)
        self.assertTrue(lines[2].startswith(" " * 4) and lines[2].endswith(" " * 4))
        # Symbol rows 0 and 1 are padded-grid rows 4 and 5: text line 2.
        top, bottom = matrix[0], matrix[1]
        expected = "".join(
            {(True, True): "█", (True, False): "▀", (False, True): "▄", (False, False): " "}[(a, b)]
            for a, b in zip(top, bottom)
        )
        self.assertEqual(lines[2][4:4 + size], expected)

    def test_colors_are_explicit_so_the_terminal_theme_does_not_matter(self):
        text = qr.render(qr.encode(b"HELLO"))
        for line in text.split("\n"):
            self.assertTrue(line.startswith("\x1b[30;47m"))
            self.assertTrue(line.endswith("\x1b[0m"))

    def test_color_false_is_plain_text_with_no_escapes(self):
        matrix = qr.encode(b"HELLO")
        plain = qr.render(matrix, color=False)
        self.assertNotIn("\x1b", plain)
        # Same characters as the colored rendering, minus its escapes.
        colored = qr.render(matrix)
        self.assertEqual(plain, colored.replace("\x1b[30;47m", "").replace("\x1b[0m", ""))
        self.assertEqual(qr.render(matrix, color=True), colored)
        # Dark modules are block characters, light ones spaces.
        lines = plain.split("\n")
        self.assertEqual(lines[0], " " * (len(matrix) + 8))
        self.assertTrue(set("".join(lines)) <= set(" █▀▄"))


if __name__ == "__main__":
    unittest.main()
