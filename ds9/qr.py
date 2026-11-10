"""A small QR code encoder: byte mode, error correction level L, versions 1-10.

Enough for a pairing URL (about 100 bytes, version 5). ``encode`` returns the
module matrix (``True`` is dark) and ``render`` draws it for a terminal.
Tested against matrices made by the Python ``qrcode`` library.
"""
from __future__ import annotations

from typing import List, Optional, Tuple

Matrix = List[List[bool]]

MAX_VERSION = 10

# Level L, versions 1-10: (data codewords per block, ec codewords per block,
# blocks of that size, blocks one codeword bigger).
_BLOCKS = {
    1: (19, 7, 1, 0),
    2: (34, 10, 1, 0),
    3: (55, 15, 1, 0),
    4: (80, 20, 1, 0),
    5: (108, 26, 1, 0),
    6: (68, 18, 2, 0),
    7: (78, 20, 2, 0),
    8: (97, 24, 2, 0),
    9: (116, 30, 2, 0),
    10: (68, 18, 2, 2),
}

# Alignment pattern centers (rows and columns), versions 2-10.
_ALIGNMENT = {
    2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
    7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
}

_FORMAT_L = 0b01
_PAD = (0xEC, 0x11)


def encode(data: bytes, mask: Optional[int] = None) -> Matrix:
    """The QR symbol for ``data`` (no quiet zone).

    ``mask`` is 0-7; None picks the one with the lowest penalty score.
    Raises ``ValueError`` if ``data`` does not fit in version 10.
    """
    if mask is not None and not 0 <= mask <= 7:
        raise ValueError("mask must be 0-7, not %r" % (mask,))
    version = _pick_version(len(data))
    codewords = _interleave(_data_codewords(data, version), version)
    size = 17 + 4 * version
    modules, is_function = _function_patterns(version)
    _place(modules, is_function, codewords, size)
    if mask is not None:
        return _finish(modules, is_function, version, mask)
    best: Optional[Matrix] = None
    best_score = 0
    for candidate in range(8):
        matrix = _finish(modules, is_function, version, candidate)
        score = _penalty(matrix)
        if best is None or score < best_score:
            best, best_score = matrix, score
    assert best is not None
    return best


def render(matrix: Matrix, color: bool = True) -> str:
    """Terminal text for ``matrix`` with a 4-module quiet zone.

    Two module rows share one line of half blocks, so the code is about
    square. With ``color`` the colors are set explicitly (black on white), so
    it scans on dark and light terminals alike. Without it the text has no
    escape codes: dark modules are block characters and light ones spaces,
    for a place that draws them on its own background (a chat's code block).
    """
    quiet = 4
    width = len(matrix) + 2 * quiet
    grid = [[False] * width for _ in range(quiet)]
    grid += [[False] * quiet + list(row) + [False] * quiet for row in matrix]
    grid += [[False] * width for _ in range(quiet)]
    if len(grid) % 2:
        grid.append([False] * width)
    glyphs = {(True, True): "█", (True, False): "▀", (False, True): "▄", (False, False): " "}
    lines = []
    for y in range(0, len(grid), 2):
        row = "".join(glyphs[(a, b)] for a, b in zip(grid[y], grid[y + 1]))
        lines.append("\x1b[30;47m" + row + "\x1b[0m" if color else row)
    return "\n".join(lines)


# -- data ----------------------------------------------------------------


def _capacity(version: int) -> int:
    per_block, _, small, large = _BLOCKS[version]
    codewords = per_block * small + (per_block + 1) * large
    header_bits = 4 + (8 if version <= 9 else 16)
    return (codewords * 8 - header_bits) // 8


def _pick_version(length: int) -> int:
    for version in range(1, MAX_VERSION + 1):
        if length <= _capacity(version):
            return version
    raise ValueError("%d bytes do not fit in a version %d QR code (the limit is %d)"
                     % (length, MAX_VERSION, _capacity(MAX_VERSION)))


def _data_codewords(data: bytes, version: int) -> List[int]:
    per_block, _, small, large = _BLOCKS[version]
    total = per_block * small + (per_block + 1) * large
    bits: List[int] = []

    def put(value: int, count: int) -> None:
        bits.extend((value >> i) & 1 for i in range(count - 1, -1, -1))

    put(0b0100, 4)  # byte mode
    put(len(data), 8 if version <= 9 else 16)
    for byte in data:
        put(byte, 8)
    bits.extend([0] * min(4, total * 8 - len(bits)))  # terminator
    bits.extend([0] * (-len(bits) % 8))
    out = [int("".join(map(str, bits[i:i + 8])), 2) for i in range(0, len(bits), 8)]
    pad = 0
    while len(out) < total:
        out.append(_PAD[pad % 2])
        pad += 1
    return out


def _interleave(data: List[int], version: int) -> List[int]:
    per_block, ec_count, small, large = _BLOCKS[version]
    sizes = [per_block] * small + [per_block + 1] * large
    blocks, start = [], 0
    for n in sizes:
        blocks.append(data[start:start + n])
        start += n
    ecs = [_reed_solomon(block, ec_count) for block in blocks]
    out: List[int] = []
    for i in range(max(sizes)):
        out.extend(block[i] for block in blocks if i < len(block))
    for i in range(ec_count):
        out.extend(ec[i] for ec in ecs)
    return out


# GF(256) with x^8 + x^4 + x^3 + x^2 + 1.
_EXP = [0] * 512
_LOG = [0] * 256
_x = 1
for _i in range(255):
    _EXP[_i] = _x
    _LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    _EXP[_i] = _EXP[_i - 255]


def _gf_mul(a: int, b: int) -> int:
    return 0 if a == 0 or b == 0 else _EXP[_LOG[a] + _LOG[b]]


def _generator(degree: int) -> List[int]:
    poly = [1]
    for i in range(degree):
        nxt = [0] * (len(poly) + 1)
        for j, coef in enumerate(poly):
            nxt[j] ^= coef
            nxt[j + 1] ^= _gf_mul(coef, _EXP[i])
        poly = nxt
    return poly


def _reed_solomon(block: List[int], degree: int) -> List[int]:
    """The ``degree`` error-correction codewords for ``block``."""
    generator = _generator(degree)
    remainder = [0] * degree
    for byte in block:
        factor = byte ^ remainder[0]
        remainder = remainder[1:] + [0]
        for i in range(degree):
            remainder[i] ^= _gf_mul(generator[i + 1], factor)
    return remainder


# -- the matrix ------------------------------------------------------------


def _function_patterns(version: int) -> Tuple[Matrix, Matrix]:
    size = 17 + 4 * version
    modules = [[False] * size for _ in range(size)]
    is_function = [[False] * size for _ in range(size)]

    def put(x: int, y: int, dark: bool) -> None:
        modules[y][x] = dark
        is_function[y][x] = True

    for i in range(size):  # timing patterns
        put(6, i, i % 2 == 0)
        put(i, 6, i % 2 == 0)
    for cx, cy in ((3, 3), (size - 4, 3), (3, size - 4)):  # finders and separators
        for dy in range(-4, 5):
            for dx in range(-4, 5):
                x, y = cx + dx, cy + dy
                if 0 <= x < size and 0 <= y < size:
                    put(x, y, max(abs(dx), abs(dy)) not in (2, 4))
    centers = _ALIGNMENT.get(version, [])
    for cy in centers:
        for cx in centers:
            if (cx, cy) in ((6, 6), (6, centers[-1]), (centers[-1], 6)):
                continue  # these would overlap a finder
            for dy in range(-2, 3):
                for dx in range(-2, 3):
                    put(cx + dx, cy + dy, max(abs(dx), abs(dy)) != 1)
    _draw_format(modules, is_function, size, 0)  # reserve the format areas
    if version >= 7:
        _draw_version(modules, is_function, version, size)
    return modules, is_function


def _draw_format(modules: Matrix, is_function: Matrix, size: int, mask: int) -> None:
    data = _FORMAT_L << 3 | mask
    rem = data
    for _ in range(10):
        rem = (rem << 1) ^ ((rem >> 9) * 0x537)
    bits = (data << 10 | rem) ^ 0x5412

    def put(x: int, y: int, i: int) -> None:
        modules[y][x] = bool((bits >> i) & 1)
        is_function[y][x] = True

    for i in range(0, 6):
        put(8, i, i)
    put(8, 7, 6)
    put(8, 8, 7)
    put(7, 8, 8)
    for i in range(9, 15):
        put(14 - i, 8, i)
    for i in range(0, 8):
        put(size - 1 - i, 8, i)
    for i in range(8, 15):
        put(8, size - 15 + i, i)
    modules[size - 8][8] = True  # the always-dark module
    is_function[size - 8][8] = True


def _draw_version(modules: Matrix, is_function: Matrix, version: int, size: int) -> None:
    rem = version
    for _ in range(12):
        rem = (rem << 1) ^ ((rem >> 11) * 0x1F25)
    bits = version << 12 | rem
    for i in range(18):
        dark = bool((bits >> i) & 1)
        a, b = size - 11 + i % 3, i // 3
        modules[b][a] = modules[a][b] = dark
        is_function[b][a] = is_function[a][b] = True


def _place(modules: Matrix, is_function: Matrix, codewords: List[int], size: int) -> None:
    """Zigzag the data bits up and down column pairs, right to left."""
    total = len(codewords) * 8
    i = 0
    right = size - 1
    while right >= 1:
        if right == 6:
            right = 5
        upward = ((right + 1) & 2) == 0
        for vert in range(size):
            y = size - 1 - vert if upward else vert
            for x in (right, right - 1):
                if not is_function[y][x] and i < total:
                    modules[y][x] = bool((codewords[i >> 3] >> (7 - (i & 7))) & 1)
                    i += 1
        right -= 2


_MASKS = [
    lambda x, y: (x + y) % 2 == 0,
    lambda x, y: y % 2 == 0,
    lambda x, y: x % 3 == 0,
    lambda x, y: (x + y) % 3 == 0,
    lambda x, y: (x // 3 + y // 2) % 2 == 0,
    lambda x, y: x * y % 2 + x * y % 3 == 0,
    lambda x, y: (x * y % 2 + x * y % 3) % 2 == 0,
    lambda x, y: ((x + y) % 2 + x * y % 3) % 2 == 0,
]


def _finish(modules: Matrix, is_function: Matrix, version: int, mask: int) -> Matrix:
    """A copy of ``modules`` with ``mask`` applied to the data and its format bits."""
    size = len(modules)
    rule = _MASKS[mask]
    out = [
        [modules[y][x] ^ (not is_function[y][x] and rule(x, y)) for x in range(size)]
        for y in range(size)
    ]
    scratch = [row[:] for row in is_function]
    _draw_format(out, scratch, size, mask)
    return out


# -- choosing a mask -------------------------------------------------------

_FINDER_LIKE = ([True, False, True, True, True, False, True] + [False] * 4,
                [False] * 4 + [True, False, True, True, True, False, True])


def _penalty(matrix: Matrix) -> int:
    """The standard four-rule penalty score (lower is better)."""
    size = len(matrix)
    lines = [list(row) for row in matrix] + [[matrix[y][x] for y in range(size)] for x in range(size)]
    score = 0
    for line in lines:
        run = 1
        for i in range(1, size + 1):
            if i < size and line[i] == line[i - 1]:
                run += 1
                continue
            if run >= 5:
                score += 3 + run - 5
            run = 1
        for i in range(size - 10):
            window = line[i:i + 11]
            if window == _FINDER_LIKE[0] or window == _FINDER_LIKE[1]:
                score += 40
    for y in range(size - 1):
        for x in range(size - 1):
            if matrix[y][x] == matrix[y][x + 1] == matrix[y + 1][x] == matrix[y + 1][x + 1]:
                score += 3
    dark = sum(row.count(True) for row in matrix)
    percent = dark * 100 // (size * size)
    score += abs(percent - 50) // 5 * 10
    return score
