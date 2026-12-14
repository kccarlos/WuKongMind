"""Dependency-free QR Code encoder (standard library only).

QR Code Model 2, byte mode (UTF-8), error correction level M, versions 1-40.

    matrix(text) -> list[list[bool]]    rows of modules, True = dark, no quiet zone
    svg(text, border=4) -> str          compact inline SVG: one <path>, fill="currentColor"

Coordinates are (x, y) = (column, row) from the top-left module. Tables follow ISO/IEC 18004.
"""
from itertools import groupby

# Level M block structure, indexed by version (ISO/IEC 18004 Table 9): error correction codewords
# per block, and number of blocks. Blocks differ by at most one data codeword, shorter ones first.
_EC_LEN = (0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
           26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28)
_BLOCKS = (0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
           17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49)

# The eight data mask patterns 0-7 (reading order); a module is inverted where the condition holds.
_MASKS = (
    lambda x, y: (x + y) % 2 == 0,                  lambda x, y: y % 2 == 0,
    lambda x, y: x % 3 == 0,                        lambda x, y: (x + y) % 3 == 0,
    lambda x, y: (y // 2 + x // 3) % 2 == 0,        lambda x, y: x * y % 2 + x * y % 3 == 0,
    lambda x, y: (x * y % 2 + x * y % 3) % 2 == 0,  lambda x, y: ((x + y) % 2 + x * y % 3) % 2 == 0,
)

# GF(256) with modulus x^8 + x^4 + x^3 + x^2 + 1 (0x11D) and generator 2. _EXP is doubled so that
# _EXP[_LOG[a] + _LOG[b]] needs no modulo.
_EXP, _LOG = [0] * 510, [0] * 256
_x = 1
for _i in range(255):
    _EXP[_i] = _EXP[_i + 255] = _x
    _LOG[_x] = _i
    _x = _x << 1 ^ (0x11D if _x & 0x80 else 0)


def _mul(a, b):
    return _EXP[_LOG[a] + _LOG[b]] if a and b else 0


def _rs(data, n):
    """The n Reed-Solomon error correction codewords for one block of data codewords."""
    gen = [1]                                   # g(x) = (x - 2^0)(x - 2^1)...(x - 2^(n-1))
    for i in range(n):
        gen = [a ^ _mul(b, _EXP[i]) for a, b in zip(gen + [0], [0] + gen)]
    rem = [0] * n                               # remainder of data(x) * x^n divided by g(x)
    for d in data:
        f = d ^ rem[0]
        rem = [r ^ _mul(g, f) for r, g in zip(rem[1:] + [0], gen[1:])]
    return rem


def _alignment(v):
    """Centre coordinates of the alignment patterns (same list for rows and columns)."""
    if v == 1:
        return []
    count = v // 7 + 2
    step = 26 if v == 32 else (4 * v + 2 * count + 1) // (2 * count - 2) * 2
    return [6] + [4 * v + 10 - i * step for i in range(count - 2, -1, -1)]


def _raw_bits(v):
    """Number of modules left for codewords and remainder bits once function patterns are drawn."""
    bits = (16 * v + 128) * v + 64
    if v >= 2:
        count = v // 7 + 2
        bits -= (25 * count - 10) * count - 55  # alignment patterns, less their timing overlap
    return bits - 36 if v >= 7 else bits        # version information


def _data_codewords(v):
    return _raw_bits(v) // 8 - _EC_LEN[v] * _BLOCKS[v]


def _codewords(data, v):
    """Byte-mode segment -> padded data codewords -> blocks with error correction -> interleaved."""
    total = _data_codewords(v)
    bits = "0100" + format(len(data), "08b" if v < 10 else "016b")
    bits += "".join(format(b, "08b") for b in data)
    bits += "0" * min(4, total * 8 - len(bits))             # terminator
    bits += "0" * (-len(bits) % 8)                          # pad to a codeword boundary
    words = [int(bits[i:i + 8], 2) for i in range(0, len(bits), 8)]
    words += ([0xEC, 0x11] * total)[:total - len(words)]    # pad codewords
    blocks, short, start = [], total // _BLOCKS[v], 0
    for i in range(_BLOCKS[v]):
        size = short + (i >= _BLOCKS[v] - total % _BLOCKS[v])   # the last blocks are one longer
        block = words[start:start + size]
        blocks.append((block, _rs(block, _EC_LEN[v])))
        start += size
    out = [d[i] for i in range(short + 1) for d, _ in blocks if i < len(d)]
    return out + [e[i] for i in range(_EC_LEN[v]) for _, e in blocks]


def _bch(value, n, poly):
    """value followed by its n check bits (remainder of value * x^n divided by poly)."""
    r = value
    for _ in range(n):
        r = r << 1 ^ (poly if r >> (n - 1) & 1 else 0)
    return value << n | r


def _format_modules(n, mask):
    """(x, y, dark) for both copies of the format information, plus the fixed dark module."""
    bits = _bch(mask, 10, 0x537) ^ 0x5412       # level M is 00, so the five data bits are the mask
    out = [(8, n - 8, True)]
    for i in range(15):                         # i = 0 is the least significant bit
        dark = bits >> i & 1 == 1
        # Copy 1 wraps the top-left finder, skipping the timing row and column.
        out.append(((8, i + (i > 5)) if i < 8 else (14 - i + (i < 9), 8)) + (dark,))
        # Copy 2: bits 0-7 under the top-right finder, bits 8-14 beside the bottom-left one.
        out.append(((n - 1 - i, 8) if i < 8 else (8, n - 15 + i)) + (dark,))
    return out


def _function_patterns(v):
    """Grid with every function pattern drawn, and a grid marking the modules they occupy."""
    n = 4 * v + 17
    m = [[False] * n for _ in range(n)]
    fn = [[False] * n for _ in range(n)]

    def put(x, y, dark):
        m[y][x], fn[y][x] = dark, True

    for i in range(n):                          # timing patterns; the finders overwrite their ends
        put(6, i, i % 2 == 0)
        put(i, 6, i % 2 == 0)
    for cx, cy in ((3, 3), (n - 4, 3), (3, n - 4)):         # finders with light separators
        for dy in range(-4, 5):
            for dx in range(-4, 5):
                if 0 <= cx + dx < n and 0 <= cy + dy < n:
                    put(cx + dx, cy + dy, max(abs(dx), abs(dy)) not in (2, 4))
    centres = _alignment(v)
    for cy in centres:
        for cx in centres:
            if (cx, cy) not in ((6, 6), (n - 7, 6), (6, n - 7)):    # not on the three finders
                for dy in range(-2, 3):
                    for dx in range(-2, 3):
                        put(cx + dx, cy + dy, max(abs(dx), abs(dy)) != 1)
    for x, y, dark in _format_modules(n, 0):    # reserve; rewritten for each mask
        put(x, y, dark)
    if v >= 7:                                  # version information, two transposed 6x3 copies
        bits = _bch(v, 12, 0x1F25)
        for i in range(18):
            a, b = n - 11 + i % 3, i // 3
            put(a, b, bits >> i & 1 == 1)
            put(b, a, bits >> i & 1 == 1)
    return m, fn


def _place(m, fn, codewords):
    """Write the codeword bits in the zigzag order, two columns at a time from the right."""
    n = len(m)
    bits = [c >> i & 1 == 1 for c in codewords for i in range(7, -1, -1)]
    k = 0
    for pair, right in enumerate(range(n - 1, 0, -2)):
        right -= right <= 6                     # the column pairs skip the vertical timing column
        for y in (range(n - 1, -1, -1) if pair % 2 == 0 else range(n)):     # up, down, up, ...
            for x in (right, right - 1):
                if not fn[y][x] and k < len(bits):
                    m[y][x] = bits[k]
                    k += 1                      # the 0-7 remainder modules stay light
    assert k == len(bits) == _raw_bits((n - 17) // 4) // 8 * 8


def _penalty(m):
    """Mask evaluation score, rules N1-N4 of ISO/IEC 18004 section 7.8.3 (lower is better)."""
    n = len(m)
    rows = ["".join("1" if dark else "0" for dark in row) for row in m]
    score = 0
    for line in rows + ["".join(col) for col in zip(*rows)]:
        for _, run in groupby(line):            # N1: runs of five or more: 3 + (length - 5)
            length = len(list(run))
            if length >= 5:
                score += length - 2
        # N3: 1:1:3:1:1 finder-like pattern with four light modules on either side: 40 each
        score += 40 * (line.count("10111010000") + line.count("00001011101"))
    for y in range(n - 1):                      # N2: each 2x2 block of one colour: 3
        for x in range(n - 1):
            if m[y][x] == m[y][x + 1] == m[y + 1][x] == m[y + 1][x + 1]:
                score += 3
    dark = sum(map(sum, m))                     # N4: 10 per full 5% the dark share is off 50%
    return score + 10 * (abs(20 * dark - 10 * n * n) // (n * n))


def matrix(text: str) -> list[list[bool]]:
    """QR Code for text as rows of booleans (True = dark), in the smallest version that fits."""
    data = text.encode("utf-8")
    for v in range(1, 41):
        if 4 + (8 if v < 10 else 16) + 8 * len(data) <= 8 * _data_codewords(v):
            break
    else:
        raise ValueError("text is too long for a version 40-M QR Code (2331 bytes)")
    base, fn = _function_patterns(v)
    _place(base, fn, _codewords(data, v))
    n, best = len(base), None
    for k, mask in enumerate(_MASKS):           # try all eight masks, keep the lowest penalty
        m = [[base[y][x] ^ (not fn[y][x] and mask(x, y)) for x in range(n)] for y in range(n)]
        for x, y, dark in _format_modules(n, k):
            m[y][x] = dark
        score = _penalty(m)
        if best is None or score < best[0]:
            best = (score, m)
    return best[1]


def svg(text: str, border: int = 4) -> str:
    """Inline SVG for text: viewBox only (size it with CSS), dark modules in currentColor, no
    background. border is the quiet zone in modules; scanners expect at least 4, on a light ground."""
    m = matrix(text)
    side = len(m) + 2 * border
    path = []
    for y, row in enumerate(m, border):
        x = border
        for dark, run in groupby(row):          # one 1-high rectangle per horizontal run
            width = len(list(run))
            if dark:
                path.append(f"M{x} {y}h{width}v1h-{width}z")
            x += width
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {side} {side}" '
            f'shape-rendering="crispEdges"><path fill="currentColor" d="{"".join(path)}"/></svg>')

