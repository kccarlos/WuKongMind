"""An independent QR Code decoder, used by build.py to prove the code it is about to ship.

Written separately from the encoder in qr.py: (row, column) coordinates, and its own tables typed
from ISO/IEC 18004 (nothing is imported from qr.py). Level M, byte mode, versions 1-40.

    decode(matrix) -> {"version", "mask", "text", ...}    raises AssertionError on any defect

Path: function patterns -> both format information copies -> version information -> unmask ->
zigzag read -> de-interleave -> Reed-Solomon syndromes -> byte-mode payload -> padding.
"""
# ----------------------------------------------------------------------------------------------
# Reference tables, typed from ISO/IEC 18004. Index 0 of each tuple is unused (version 0).
# ----------------------------------------------------------------------------------------------
# Format information for level M, masks 0-7, most significant bit first (Annex C, Table C.1).
FORMAT_M = ("101010000010010", "101000100100101", "101111001111100", "101101101001011",
            "100010111111001", "100000011001110", "100111110010111", "100101010100000")
# Version information for versions 7-40, most significant bit first (Annex D, Table D.1).
VERSION_INFO = dict(zip(range(7, 41), """
    000111110010010100 001000010110111100 001001101010011001 001010010011010011
    001011101111110110 001100011101100010 001101100001000111 001110011000001101
    001111100100101000 010000101101111000 010001010001011101 010010101000010111
    010011010100110010 010100100110100110 010101011010000011 010110100011001001
    010111011111101100 011000111011000100 011001000111100001 011010111110101011
    011011000010001110 011100110000011010 011101001100111111 011110110101110101
    011111001001010000 100000100111010101 100001011011110000 100010100010111010
    100011011110011111 100100101100001011 100101010000101110 100110101001100100
    100111010101000001 101000110001101001""".split()))
# Alignment pattern centre coordinates (Annex E, Table E.1).
ALIGN = ((), (), (6, 18), (6, 22), (6, 26), (6, 30), (6, 34), (6, 22, 38), (6, 24, 42), (6, 26, 46),
         (6, 28, 50), (6, 30, 54), (6, 32, 58), (6, 34, 62), (6, 26, 46, 66), (6, 26, 48, 70),
         (6, 26, 50, 74), (6, 30, 54, 78), (6, 30, 56, 82), (6, 30, 58, 86), (6, 34, 62, 90),
         (6, 28, 50, 72, 94), (6, 26, 50, 74, 98), (6, 30, 54, 78, 102), (6, 28, 54, 80, 106),
         (6, 32, 58, 84, 110), (6, 30, 58, 86, 114), (6, 34, 62, 90, 118), (6, 26, 50, 74, 98, 122),
         (6, 30, 54, 78, 102, 126), (6, 26, 52, 78, 104, 130), (6, 30, 56, 82, 108, 134),
         (6, 34, 60, 86, 112, 138), (6, 30, 58, 86, 114, 142), (6, 34, 62, 90, 118, 146),
         (6, 30, 54, 78, 102, 126, 150), (6, 24, 50, 76, 102, 128, 154), (6, 28, 54, 80, 106, 132, 158),
         (6, 32, 58, 84, 110, 136, 162), (6, 26, 54, 82, 110, 138, 166), (6, 30, 58, 86, 114, 142, 170))
# Total codewords and remainder bits per version (Table 1).
TOTAL = (0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733, 815, 901,
         991, 1085, 1156, 1258, 1364, 1474, 1588, 1706, 1828, 1921, 2051, 2185, 2323, 2465, 2611,
         2761, 2876, 3034, 3196, 3362, 3532, 3706)
REMAINDER = (0, 0) + (7,) * 5 + (0,) * 7 + (3,) * 7 + (4,) * 7 + (3,) * 7 + (0,) * 6
# Level M block structure (Table 9): groups of (number of blocks, codewords per block, data codewords).
BLOCKS_M = ((), [(1, 26, 16)], [(1, 44, 28)], [(1, 70, 44)], [(2, 50, 32)], [(2, 67, 43)], [(4, 43, 27)],
            [(4, 49, 31)], [(2, 60, 38), (2, 61, 39)], [(3, 58, 36), (2, 59, 37)], [(4, 69, 43), (1, 70, 44)],
            [(1, 80, 50), (4, 81, 51)], [(6, 58, 36), (2, 59, 37)], [(8, 59, 37), (1, 60, 38)],
            [(4, 64, 40), (5, 65, 41)], [(5, 65, 41), (5, 66, 42)], [(7, 73, 45), (3, 74, 46)],
            [(10, 74, 46), (1, 75, 47)], [(9, 69, 43), (4, 70, 44)], [(3, 70, 44), (11, 71, 45)],
            [(3, 67, 41), (13, 68, 42)], [(17, 68, 42)], [(17, 74, 46)], [(4, 75, 47), (14, 76, 48)],
            [(6, 73, 45), (14, 74, 46)], [(8, 75, 47), (13, 76, 48)], [(19, 74, 46), (4, 75, 47)],
            [(22, 73, 45), (3, 74, 46)], [(3, 73, 45), (23, 74, 46)], [(21, 73, 45), (7, 74, 46)],
            [(19, 75, 47), (10, 76, 48)], [(2, 74, 46), (29, 75, 47)], [(10, 74, 46), (23, 75, 47)],
            [(14, 74, 46), (21, 75, 47)], [(14, 74, 46), (23, 75, 47)], [(12, 75, 47), (26, 76, 48)],
            [(6, 75, 47), (34, 76, 48)], [(29, 74, 46), (14, 75, 47)], [(13, 74, 46), (32, 75, 47)],
            [(40, 75, 47), (7, 76, 48)], [(18, 75, 47), (31, 76, 48)])
# Byte-mode data capacity at level M (Table 7).
CAPACITY_M = (0, 14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560,
              624, 666, 711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722,
              1809, 1911, 1989, 2099, 2213, 2331)
# Data mask conditions with i = row and j = column (Table 10).
MASK_RULES = (lambda i, j: (i + j) % 2 == 0,
              lambda i, j: i % 2 == 0,
              lambda i, j: j % 3 == 0,
              lambda i, j: (i + j) % 3 == 0,
              lambda i, j: ((i // 2) + (j // 3)) % 2 == 0,
              lambda i, j: (i * j) % 2 + (i * j) % 3 == 0,
              lambda i, j: ((i * j) % 2 + (i * j) % 3) % 2 == 0,
              lambda i, j: ((i * j) % 3 + (i + j) % 2) % 2 == 0)
FINDER = ("1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111")
ALIGNMENT = ("11111", "10001", "10101", "10001", "11111")


# ----------------------------------------------------------------------------------------------
# Independent decoder
# ----------------------------------------------------------------------------------------------
def check(condition, message):
    if not condition:
        raise AssertionError(message)


def poly_remainder_is_zero(bits, generator):
    """Binary long division of a bit string by a generator polynomial given as a bit string."""
    work = [int(b) for b in bits]
    for i in range(len(work) - len(generator) + 1):
        if work[i]:
            for j, g in enumerate(generator):
                work[i + j] ^= int(g)
    return not any(work)


def gf_mul(a, b):
    """GF(256) product by shift-and-add, reducing by x^8+x^4+x^3+x^2+1 (no tables)."""
    product = 0
    while b:
        if b & 1:
            product ^= a
        a <<= 1
        if a & 0x100:
            a ^= 0x11D
        b >>= 1
    return product


def syndromes(block, ec_count):
    """Evaluate the block polynomial (first codeword = highest power) at 2^0 .. 2^(ec_count-1)."""
    out, root = [], 1
    for _ in range(ec_count):
        value = 0
        for codeword in block:
            value = gf_mul(value, root) ^ codeword
        out.append(value)
        root = gf_mul(root, 2)
    return out


def format_coordinates(n):
    """(row, column) of the 15 format bits, most significant first, for both copies."""
    first = [(8, 0), (8, 1), (8, 2), (8, 3), (8, 4), (8, 5), (8, 7), (8, 8),
             (7, 8), (5, 8), (4, 8), (3, 8), (2, 8), (1, 8), (0, 8)]
    second = [(n - 1 - k, 8) for k in range(7)] + [(8, n - 8 + k) for k in range(8)]
    return first, second


def alignment_centres(v):
    last = ALIGN[v][-1] if ALIGN[v] else None
    return [(r, c) for r in ALIGN[v] for c in ALIGN[v]
            if (r, c) not in ((6, 6), (6, last), (last, 6))]


def function_map(v):
    """True where a module belongs to a function pattern or to format/version information."""
    n = 17 + 4 * v
    fmap = [[False] * n for _ in range(n)]

    def box(r0, c0, r1, c1):
        for r in range(r0, r1 + 1):
            for c in range(c0, c1 + 1):
                fmap[r][c] = True

    box(0, 0, 8, 8)                 # top-left finder, separator, format information
    box(0, n - 8, 8, n - 1)         # top-right finder, separator, format information
    box(n - 8, 0, n - 1, 8)         # bottom-left finder, separator, format information, dark module
    box(6, 0, 6, n - 1)             # horizontal timing
    box(0, 6, n - 1, 6)             # vertical timing
    for r, c in alignment_centres(v):
        box(r - 2, c - 2, r + 2, c + 2)
    if v >= 7:
        box(0, n - 11, 5, n - 9)    # version information, top right
        box(n - 11, 0, n - 9, 5)    # version information, bottom left
    return fmap


def check_function_patterns(m, v):
    n = len(m)

    def cell(r, c):
        return "1" if m[r][c] else "0"

    for r0, c0 in ((0, 0), (0, n - 7), (n - 7, 0)):
        for dr in range(7):
            got = "".join(cell(r0 + dr, c0 + dc) for dc in range(7))
            check(got == FINDER[dr], f"finder at ({r0},{c0}) row {dr}: {got}")
        for dr in range(-1, 8):     # the one-module ring around the finder, where inside the symbol
            for dc in range(-1, 8):
                r, c = r0 + dr, c0 + dc
                if (dr in (-1, 7) or dc in (-1, 7)) and 0 <= r < n and 0 <= c < n:
                    check(not m[r][c], f"separator module ({r},{c}) is dark")
    for k in range(8, n - 8):
        check(m[6][k] == (k % 2 == 0), f"horizontal timing at column {k}")
        check(m[k][6] == (k % 2 == 0), f"vertical timing at row {k}")
    check(m[4 * v + 9][8], "dark module missing")
    for r, c in alignment_centres(v):
        for dr in range(5):
            got = "".join(cell(r - 2 + dr, c - 2 + dc) for dc in range(5))
            check(got == ALIGNMENT[dr], f"alignment pattern centred ({r},{c}) row {dr}: {got}")


def decode(m):
    """Decode a module matrix (True = dark). Returns a dict; raises AssertionError on any defect."""
    n = len(m)
    check(all(len(row) == n for row in m), "matrix is not square")
    check(n >= 21 and (n - 17) % 4 == 0, f"impossible size {n}")
    v = (n - 17) // 4
    check(1 <= v <= 40, f"impossible version {v}")
    check_function_patterns(m, v)

    # Format information: both copies must be identical, valid BCH(15,5) words for level M.
    copies = ["".join("1" if m[r][c] else "0" for r, c in coords) for coords in format_coordinates(n)]
    check(copies[0] == copies[1], f"format copies differ: {copies}")
    check(copies[0] in FORMAT_M, f"format {copies[0]} is not a level M format word")
    unmasked = "".join(str(int(a) ^ int(b)) for a, b in zip(copies[0], "101010000010010"))
    check(poly_remainder_is_zero(unmasked, "10100110111"), "format BCH check failed")
    mask = FORMAT_M.index(copies[0])

    # Version information (versions 7+): 6x3 blocks, least significant bit first within each block.
    if v >= 7:
        top_right = [m[r][n - 11 + k] for r in range(6) for k in range(3)]
        bottom_left = [m[n - 11 + k][c] for c in range(6) for k in range(3)]
        for name, block in (("top-right", top_right), ("bottom-left", bottom_left)):
            word = "".join("1" if b else "0" for b in reversed(block))
            check(word == VERSION_INFO[v], f"{name} version information {word}")

    # Unmask and read the codeword bits: column pairs from the right, alternately up and down,
    # skipping column 6 (vertical timing) and every function module.
    fmap = function_map(v)
    bits, col, upward = [], n - 1, True
    while col > 0:
        if col == 6:
            col -= 1
        for row in (range(n - 1, -1, -1) if upward else range(n)):
            for c in (col, col - 1):
                if not fmap[row][c]:
                    bits.append(int(m[row][c] != MASK_RULES[mask](row, c)))
        col -= 2
        upward = not upward
    check(len(bits) == 8 * TOTAL[v] + REMAINDER[v],
          f"{len(bits)} data modules, expected {8 * TOTAL[v]} + {REMAINDER[v]}")
    check(not any(bits[8 * TOTAL[v]:]), "remainder bits are not zero")
    codewords = [int("".join(map(str, bits[k:k + 8])), 2) for k in range(0, 8 * TOTAL[v], 8)]

    # De-interleave: data codewords column by column (short blocks run out first), then EC.
    sizes = [(total, data) for count, total, data in BLOCKS_M[v] for _ in range(count)]
    blocks, stream = [[] for _ in sizes], iter(codewords)
    for k in range(max(data for _, data in sizes)):
        for block, (_, data) in zip(blocks, sizes):
            if k < data:
                block.append(next(stream))
    ec_count = sizes[0][0] - sizes[0][1]
    for _ in range(ec_count):
        for block in blocks:
            block.append(next(stream))
    check(next(stream, None) is None, "codewords left over after de-interleaving")
    for index, (block, (total, _)) in enumerate(zip(blocks, sizes)):
        check(len(block) == total, f"block {index} has {len(block)} codewords")
        check(not any(syndromes(block, ec_count)), f"block {index}: Reed-Solomon syndromes not zero")

    # Byte-mode payload, terminator and padding.
    data = [cw for block, (_, size) in zip(blocks, sizes) for cw in block[:size]]
    stream_bits = "".join(format(cw, "08b") for cw in data)
    check(stream_bits[:4] == "0100", f"mode indicator {stream_bits[:4]} is not byte mode")
    count_bits = 8 if v <= 9 else 16
    length = int(stream_bits[4:4 + count_bits], 2)
    end = 4 + count_bits + 8 * length
    check(end <= len(stream_bits), "character count runs past the data codewords")
    payload = bytes(int(stream_bits[k:k + 8], 2) for k in range(4 + count_bits, end, 8))
    rest = stream_bits[end:]
    zeros = min(4, len(rest))
    zeros += (-(end + zeros)) % 8
    check(set(rest[:zeros]) <= {"0"}, "terminator or bit padding is not zero")
    pad = [int(rest[k:k + 8], 2) for k in range(zeros, len(rest), 8)]
    check(pad == ([0xEC, 0x11] * len(pad))[:len(pad)], f"pad codewords are not 0xEC, 0x11 alternating: {pad}")
    check(length <= CAPACITY_M[v], "payload exceeds the published capacity")
    check(v == 1 or length > CAPACITY_M[v - 1], f"version {v} is not the smallest that fits {length} bytes")
    return {"version": v, "mask": mask, "text": payload.decode("utf-8"), "bytes": length,
            "blocks": len(blocks), "function_map": fmap}


# ----------------------------------------------------------------------------------------------
# Mask evaluation, written separately from qr._penalty (explicit loops, ISO/IEC 18004 7.8.3)
# ----------------------------------------------------------------------------------------------
