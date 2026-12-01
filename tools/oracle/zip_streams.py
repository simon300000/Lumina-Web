# SPDX-License-Identifier: AGPL-3.0-only
"""Small bzip2 and LZMA writers used by ``gen_lib.py``.

They follow the public file formats and write any values, so they can make streams that a compressor never
makes. ``RANDOM_LENGTHS`` is the fixed table of the bzip2 format (``BZ2_rNums`` in libbzip2 1.0.8, see
``web/licenses/bzip2.txt``).
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence

RANDOM_LENGTHS = (
    619, 720, 127, 481, 931, 816, 813, 233, 566, 247, 985, 724, 205, 454, 863, 491, 741, 242, 949, 214,
    733, 859, 335, 708, 621, 574, 73, 654, 730, 472, 419, 436, 278, 496, 867, 210, 399, 680, 480, 51,
    878, 465, 811, 169, 869, 675, 611, 697, 867, 561, 862, 687, 507, 283, 482, 129, 807, 591, 733, 623,
    150, 238, 59, 379, 684, 877, 625, 169, 643, 105, 170, 607, 520, 932, 727, 476, 693, 425, 174, 647,
    73, 122, 335, 530, 442, 853, 695, 249, 445, 515, 909, 545, 703, 919, 874, 474, 882, 500, 594, 612,
    641, 801, 220, 162, 819, 984, 589, 513, 495, 799, 161, 604, 958, 533, 221, 400, 386, 867, 600, 782,
    382, 596, 414, 171, 516, 375, 682, 485, 911, 276, 98, 553, 163, 354, 666, 933, 424, 341, 533, 870,
    227, 730, 475, 186, 263, 647, 537, 686, 600, 224, 469, 68, 770, 919, 190, 373, 294, 822, 808, 206,
    184, 943, 795, 384, 383, 461, 404, 758, 839, 887, 715, 67, 618, 276, 204, 918, 873, 777, 604, 560,
    951, 160, 578, 722, 79, 804, 96, 409, 713, 940, 652, 934, 970, 447, 318, 353, 859, 672, 112, 785,
    645, 863, 803, 350, 139, 93, 354, 99, 820, 908, 609, 772, 154, 274, 580, 184, 79, 626, 630, 742,
    653, 282, 762, 623, 680, 81, 927, 626, 789, 125, 411, 521, 938, 300, 821, 78, 343, 175, 128, 250,
    170, 774, 972, 275, 999, 639, 495, 78, 352, 126, 857, 956, 358, 619, 580, 124, 737, 594, 701, 612,
    669, 112, 134, 694, 363, 992, 809, 743, 168, 974, 944, 375, 748, 52, 600, 747, 642, 182, 862, 81,
    344, 805, 988, 739, 511, 655, 814, 334, 249, 515, 897, 955, 664, 981, 649, 113, 974, 459, 893, 228,
    433, 837, 553, 268, 926, 240, 102, 654, 459, 51, 686, 754, 806, 760, 493, 403, 415, 394, 687, 700,
    946, 670, 656, 610, 738, 392, 760, 799, 887, 653, 978, 321, 576, 617, 626, 502, 894, 679, 243, 440,
    680, 879, 194, 572, 640, 724, 926, 56, 204, 700, 707, 151, 457, 449, 797, 195, 791, 558, 945, 679,
    297, 59, 87, 824, 713, 663, 412, 693, 342, 606, 134, 108, 571, 364, 631, 212, 174, 643, 304, 329,
    343, 97, 430, 751, 497, 314, 983, 374, 822, 928, 140, 206, 73, 263, 980, 736, 876, 478, 430, 305,
    170, 514, 364, 692, 829, 82, 855, 953, 676, 246, 369, 970, 294, 750, 807, 827, 150, 790, 288, 923,
    804, 378, 215, 828, 592, 281, 565, 555, 710, 82, 896, 831, 547, 261, 524, 462, 293, 465, 502, 56,
    661, 821, 976, 991, 658, 869, 905, 758, 745, 193, 768, 550, 608, 933, 378, 286, 215, 979, 792, 961,
    61, 688, 793, 644, 986, 403, 106, 366, 905, 644, 372, 567, 466, 434, 645, 210, 389, 550, 919, 135,
    780, 773, 635, 389, 707, 100, 626, 958, 165, 504, 920, 176, 193, 713, 857, 265, 203, 50, 668, 108,
    645, 990, 626, 197, 510, 357, 358, 850, 858, 364, 936, 638,
)

BZIP2_BLOCK = 0x314159265359
BZIP2_END = 0x177245385090


# bzip2 ------------------------------------------------------------------------------------------------------

def _crc_table() -> list[int]:
    table = []
    for value in range(256):
        crc = value << 24
        for _ in range(8):
            crc = (crc << 1) ^ 0x04C11DB7 if crc & 0x80000000 else crc << 1
        table.append(crc & 0xFFFFFFFF)
    return table


_CRC_TABLE = _crc_table()


def bzip2_crc(data: bytes) -> int:
    crc = 0xFFFFFFFF
    for byte in data:
        crc = ((crc << 8) & 0xFFFFFFFF) ^ _CRC_TABLE[(crc >> 24) ^ byte]
    return crc ^ 0xFFFFFFFF


def random_mask(length: int) -> bytes:
    """The bits that are changed in a randomised block."""
    mask = bytearray(length)
    left = index = 0
    for position in range(length):
        if left == 0:
            left = RANDOM_LENGTHS[index % 512]
            index += 1
        left -= 1
        mask[position] = left == 1
    return bytes(mask)


def xor(first: bytes, second: bytes) -> bytes:
    return bytes(a ^ b for a, b in zip(first, second, strict=True))


def undo_runs(block: bytes) -> bytes:
    """Undo the first run-length coding. A missing last count is ignored."""
    out = bytearray()
    run = 0
    position = 0
    while position < len(block):
        byte = block[position]
        run = run + 1 if out and byte == out[-1] and run else 1
        out.append(byte)
        position += 1
        if run == 4:
            if position < len(block):
                out += bytes([byte]) * block[position]
            position += 1
            run = 0
    return bytes(out)


def to_bytes(bits: str) -> bytes:
    bits += "0" * (-len(bits) % 8)
    return int("1" + bits, 2).to_bytes(len(bits) // 8 + 1, "big")[1:] if bits else b""


def to_bits(data: bytes) -> str:
    return "".join(f"{byte:08b}" for byte in data)


def rotate(block: bytes, key: int = 200) -> tuple[bytes, int]:
    """Burrows-Wheeler transform. Rotations must differ in their first ``key`` bytes, or repeat completely."""
    doubled = block * (key // max(1, len(block)) + 2)
    order = sorted(range(len(block)), key=lambda start: doubled[start:start + key])
    return bytes(block[start - 1] for start in order), order.index(0) if block else 0


def block_symbols(last: bytes) -> tuple[list[int], list[int]]:
    """Used byte values and the symbols after move-to-front and zero-run coding."""
    used = sorted(set(last))
    table = list(used)
    symbols: list[int] = []
    zeros = 0

    def flush() -> None:
        nonlocal zeros
        symbols.extend(run_symbols(zeros))
        zeros = 0

    for byte in last:
        index = table.index(byte)
        if index == 0:
            zeros += 1
            continue
        flush()
        table.insert(0, table.pop(index))
        symbols.append(index + 1)
    flush()
    return used, [*symbols, len(used) + 1]


def run_symbols(length: int) -> list[int]:
    symbols = []
    while length > 0:
        symbols.append(0 if length & 1 else 1)
        length = (length - 1) >> 1 if length & 1 else (length - 2) >> 1
    return symbols


def canonical_codes(lengths: Sequence[int]) -> dict[int, str]:
    codes = {}
    code = 0
    previous = min(lengths)
    for length in range(min(lengths), max(lengths) + 1):
        code <<= length - previous
        previous = length
        for symbol, value in enumerate(lengths):
            if value == length:
                codes[symbol] = f"{code:0{length}b}"
                code += 1
    return codes


def write_lengths(lengths: Sequence[int]) -> str:
    current = lengths[0]
    bits = f"{current:05b}"
    for length in lengths:
        bits += ("10" if length > current else "11") * abs(length - current) + "0"
        current = length
    return bits


def bzip2_block(block: bytes, output: bytes | None = None, *, crc: int | None = None, randomised: bool = False,
                origin: int | None = None, used: Iterable[int] | None = None, groups: int | None = None,
                selectors: Sequence[int] | None = None, selector_count: int | None = None,
                lengths: Sequence[Sequence[int]] | None = None, length_bits: str | None = None,
                symbols: Sequence[int] | None = None, data_bits: str | None = None, key: int = 200) -> tuple[str, int]:
    """Bits and CRC of one block. ``block`` is the data after the first run-length coding and the random bits.

    ``selectors`` are the values after move-to-front coding. The default code lengths are all the same.
    """
    last, start = rotate(block, key)
    real_used, real_symbols = block_symbols(last)
    used = set(real_used if used is None else used)
    symbols = real_symbols if symbols is None else symbols
    if crc is None:
        crc = bzip2_crc(undo_runs(block) if output is None else output)
    alphabet = len(used) + 2
    if lengths is None:
        lengths = [[max(1, (alphabet - 1).bit_length())] * alphabet] * 2
    if selectors is None:
        selectors = [0] * (len(symbols) // 50 + 1)
    parts = [
        f"{BZIP2_BLOCK:048b}{crc:032b}{int(randomised)}{start if origin is None else origin:024b}",
        "".join("01"[any(value >> 4 == high for value in used)] for high in range(16)),
    ]
    parts += ["".join("01"[high * 16 + low in used] for low in range(16))
              for high in range(16) if any(value >> 4 == high for value in used)]
    parts.append(f"{len(lengths) if groups is None else groups:03b}")
    parts.append(f"{len(selectors) if selector_count is None else selector_count:015b}")
    parts.append("".join("1" * value + "0" for value in selectors))
    parts.append("".join(map(write_lengths, lengths)) if length_bits is None else length_bits)
    if data_bits is None:
        tables = [canonical_codes(item) for item in lengths]
        front = list(range(len(tables)))
        order = []
        for value in selectors:
            front.insert(0, front.pop(min(value, len(front) - 1)))
            order.append(front[0])
        order = order or [0]
        data_bits = "".join(tables[order[min(index // 50, len(order) - 1)]][symbol]
                            for index, symbol in enumerate(symbols))
    parts.append(data_bits)
    return "".join(parts), crc


def bzip2_stream(*blocks: tuple[str, int], level: bytes = b"9", combined: int | None = None, end: str | None = None) -> bytes:
    total = 0
    for _, crc in blocks:
        total = (((total << 1) | (total >> 31)) & 0xFFFFFFFF) ^ crc
    if end is None:
        end = f"{BZIP2_END:048b}{total if combined is None else combined:032b}"
    return b"BZh" + level + to_bytes("".join(bits for bits, _ in blocks) + end)


def set_randomised(stream: bytes, output: bytes) -> bytes:
    """Set the randomised flag of a stream with one block, whose new output is ``output``."""
    crc = bzip2_crc(output)
    data = bytearray(stream)
    data[10:14] = crc.to_bytes(4, "big")
    data[14] |= 0x80
    bits = to_bits(bytes(data))
    end = bits.rindex(f"{BZIP2_END:048b}") + 48
    return to_bytes(bits[:end] + f"{crc:032b}")


# LZMA -------------------------------------------------------------------------------------------------------

class LengthModel:
    def __init__(self) -> None:
        self.choice = [1024, 1024]
        self.low = [[1024] * 8 for _ in range(16)]
        self.mid = [[1024] * 8 for _ in range(16)]
        self.high = [1024] * 256


class LzmaWriter:
    """Write raw LZMA data symbol by symbol. Distances start at 0, as in the format."""

    def __init__(self, lc: int = 3, lp: int = 0, pb: int = 2) -> None:
        self.lc, self.lp, self.pb = lc, lp, pb
        self.data = bytearray()
        self.out = bytearray()
        self.low = 0
        self.range = 0xFFFFFFFF
        self.cache = 0
        self.pending = 1
        self.state = 0
        self.reps = [0, 0, 0, 0]
        self.is_match = [[1024] * 16 for _ in range(12)]
        self.is_rep = [1024] * 12
        self.is_rep0 = [1024] * 12
        self.is_rep1 = [1024] * 12
        self.is_rep2 = [1024] * 12
        self.is_rep0_long = [[1024] * 16 for _ in range(12)]
        self.literals = [1024] * (0x300 << (lc + lp))
        self.slots = [[1024] * 64 for _ in range(4)]
        self.special = [1024] * 128
        self.align = [1024] * 16
        self.match_length = LengthModel()
        self.rep_length = LengthModel()

    def properties(self, dict_size: int) -> bytes:
        return bytes([(self.pb * 5 + self.lp) * 9 + self.lc]) + dict_size.to_bytes(4, "little")

    def _shift(self) -> None:
        if self.low < 0xFF000000 or self.low > 0xFFFFFFFF:
            carry = self.low >> 32
            while self.pending:
                self.out.append((self.cache + carry) & 0xFF)
                self.cache = 0xFF
                self.pending -= 1
            self.cache = (self.low >> 24) & 0xFF
        self.pending += 1
        self.low = (self.low & 0x00FFFFFF) << 8

    def _normalise(self) -> None:
        while self.range < 1 << 24:
            self.range = (self.range << 8) & 0xFFFFFFFF
            self._shift()

    def _bit(self, model: list[int], index: int, bit: int) -> None:
        bound = (self.range >> 11) * model[index]
        if bit:
            self.low += bound
            self.range -= bound
            model[index] -= model[index] >> 5
        else:
            self.range = bound
            model[index] += (2048 - model[index]) >> 5
        self._normalise()

    def _tree(self, model: list[int], bits: int, value: int) -> None:
        symbol = 1
        for shift in reversed(range(bits)):
            bit = (value >> shift) & 1
            self._bit(model, symbol, bit)
            symbol = symbol * 2 + bit

    def _reverse_tree(self, model: list[int], start: int, bits: int, value: int) -> None:
        symbol = 1
        for shift in range(bits):
            bit = (value >> shift) & 1
            self._bit(model, start + symbol, bit)
            symbol = symbol * 2 + bit

    @property
    def _position(self) -> int:
        return len(self.data) & ((1 << self.pb) - 1)

    def _length(self, model: LengthModel, length: int) -> None:
        value = length - 2
        self._bit(model.choice, 0, value >= 8)
        if value < 8:
            self._tree(model.low[self._position], 3, value)
            return
        self._bit(model.choice, 1, value >= 16)
        if value < 16:
            self._tree(model.mid[self._position], 3, value - 8)
        else:
            self._tree(model.high, 8, value - 16)

    def _copy(self, length: int) -> None:
        distance = self.reps[0] + 1
        for _ in range(length):
            self.data.append(self.data[-distance] if distance <= len(self.data) else 0)

    def literal(self, byte: int) -> "LzmaWriter":
        self._bit(self.is_match[self.state], self._position, 0)
        previous = self.data[-1] if self.data else 0
        context = ((len(self.data) & ((1 << self.lp) - 1)) << self.lc) + (previous >> (8 - self.lc))
        base = 0x300 * context
        symbol = 1
        matched = self.state >= 7
        match = self.data[-self.reps[0] - 1] if matched and self.reps[0] < len(self.data) else 0
        for shift in reversed(range(8)):
            bit = (byte >> shift) & 1
            if matched:
                match_bit = (match >> shift) & 1
                self._bit(self.literals, base + ((1 + match_bit) << 8) + symbol, bit)
                matched = match_bit == bit
            else:
                self._bit(self.literals, base + symbol, bit)
            symbol = symbol * 2 + bit
        self.data.append(byte)
        self.state = 0 if self.state < 4 else self.state - 3 if self.state < 10 else self.state - 6
        return self

    def text(self, data: bytes) -> "LzmaWriter":
        for byte in data:
            self.literal(byte)
        return self

    def match(self, distance: int, length: int, *, copy: bool = True) -> "LzmaWriter":
        self._bit(self.is_match[self.state], self._position, 1)
        self._bit(self.is_rep, self.state, 0)
        self._length(self.match_length, length)
        if distance < 4:
            slot = distance
        else:
            top = distance.bit_length() - 1
            slot = top * 2 + ((distance >> (top - 1)) & 1)
        self._tree(self.slots[min(length - 2, 3)], 6, slot)
        if slot >= 4:
            count = (slot >> 1) - 1
            base = (2 | (slot & 1)) << count
            rest = distance - base
            if slot < 14:
                self._reverse_tree(self.special, base - slot - 1, count, rest)
            else:
                for shift in reversed(range(4, count)):
                    self.range >>= 1
                    if (rest >> shift) & 1:
                        self.low += self.range
                    self._normalise()
                self._reverse_tree(self.align, 0, 4, rest & 15)
        self.state = 7 if self.state < 7 else 10
        self.reps = [distance, *self.reps[:3]]
        if copy:
            self._copy(length)
        return self

    def rep(self, index: int, length: int) -> "LzmaWriter":
        self._bit(self.is_match[self.state], self._position, 1)
        self._bit(self.is_rep, self.state, 1)
        self._bit(self.is_rep0, self.state, index > 0)
        if index == 0:
            self._bit(self.is_rep0_long[self.state], self._position, 1)
        else:
            self._bit(self.is_rep1, self.state, index > 1)
            if index > 1:
                self._bit(self.is_rep2, self.state, index > 2)
        self.reps.insert(0, self.reps.pop(index))
        self._length(self.rep_length, length)
        self.state = 8 if self.state < 7 else 11
        self._copy(length)
        return self

    def short_rep(self) -> "LzmaWriter":
        self._bit(self.is_match[self.state], self._position, 1)
        self._bit(self.is_rep, self.state, 1)
        self._bit(self.is_rep0, self.state, 0)
        self._bit(self.is_rep0_long[self.state], self._position, 0)
        self.state = 9 if self.state < 7 else 11
        self._copy(1)
        return self

    def end(self, length: int = 2) -> "LzmaWriter":
        return self.match(0xFFFFFFFF, length, copy=False)

    def finish(self) -> bytes:
        for _ in range(5):
            self._shift()
        return bytes(self.out)


def lzma_member(data: bytes, properties: bytes, *, version: bytes = b"\x09\x04", size: int | None = None) -> bytes:
    """LZMA data as it is stored in a ZIP member."""
    return version + (len(properties) if size is None else size).to_bytes(2, "little") + properties + data
