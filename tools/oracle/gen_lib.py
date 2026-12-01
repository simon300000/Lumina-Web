# SPDX-License-Identifier: AGPL-3.0-only
"""Generate reference results for the shared Python-compatible code in ``web/src/lib``.

Run with ``tools/oracle/run.sh python tools/oracle/gen_lib.py``. All inputs are made here. In every case, only
the tested standard library call is inside ``try``, so an error in this script is never recorded as a result.
"""

from __future__ import annotations

import base64
import bz2
import hashlib
import io
import json
import lzma
import math
import platform
import struct
import warnings
import zipfile
import zlib
from collections import Counter
from typing import Any

from oracle_common import FIXTURES, deterministic, save_json
from zip_streams import (
    LzmaWriter, bzip2_block, bzip2_stream, lzma_member, random_mask, run_symbols, set_randomised, undo_runs, xor,
)

OUT = FIXTURES / "lib"


# JSON -------------------------------------------------------------------------------------------------------

def json_string(value: str) -> Any:
    """Lone surrogates cannot be saved as UTF-8."""
    if any(0xD800 <= ord(char) <= 0xDFFF for char in value):
        return {"utf16": list(struct.unpack(f"<{len(value.encode('utf-16-le', 'surrogatepass')) // 2}H",
                                            value.encode("utf-16-le", "surrogatepass")))}
    return value


def typed(value: Any) -> Any:
    """Keep the difference between int and float, and the exact value."""
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, str):
        return json_string(value)
    if isinstance(value, int):
        return {"int": str(value)}
    if isinstance(value, float):
        return {"float": "nan" if math.isnan(value) else value.hex()}
    if isinstance(value, list):
        return {"array": [typed(item) for item in value]}
    return {"object": [[json_string(key), typed(item)] for key, item in value.items()]}


class DuplicateKey(Exception):
    pass


JSON_DOCUMENTS: list[str] = [
    "{}", "[]", "null", "true", '"x"', " {} ", "\ufeff{}", "", " ", "nul", "{", "[", "[1", "[1,", "[1,]", "[,]", "{,}",
    '{"a"', '{"a":', '{"a":1', '{"a":1,', '{"a":1,}', '{"a" 1}', '{"a":1 "b":2}', "{a:1}", "{'a':1}", "{} {}", "[] x",
    '{"a":1,"a":2}', '{"a":1,"b":2,"a":3,"b":4}', '{"a":1,"\\u0061":2}', '{"":1,"":2}', '{"a":1,"A":2}',
    '{"é":1,"e\u0301":2}', '{"😀":1,"\\ud83d\\ude00":2}', '{"__proto__":1,"__proto__":2}', '{"constructor":1}',
    '{"__proto__":{"x":1},"toString":2}', '{"\\ud800":1,"\\ud800":2}', '{"a\'b":1,"a\'b":2}', '{"a\\n":1,"a\\n":2}',
    '{"x":{"a":1,"a":2}}', '[{"a":1},{"a":2}]', '[[{"a":1,"a":2}]]', '{"x":{},"x":{}}', '{"x":[],"y":{"z":{}}}',
    '{"a":{"b":1,"b":2},"a":3}', '{"a":1,"a":{"b":1,"b":2}}', '{"x":{"a":1,"a":2},"y":{"b":1,"b":2}}',
    # The order of a syntax error and a duplicate key.
    '{"a":1,"a":2', '{"a":1,"a":2,}', '{"a":1,"a":x}', '{"x":{"a":1,"a":2}', '{"x":{"a":1,"a":2},x}',
    '{"a":1,"a":2} x', '[{"a":1,"a":2},x]', '{"a":1,"a":{"b":1,}}', '{"x":{"a":1,"a":2},"y":\x01}',
    *(f'{{"n":{number}}}' for number in (
        "0", "-0", "1", "1.0", "-0.0", "1e2", "1E-2", "1.50", "01", "-", "+1", ".5", "1.", "1e", "0x1", "--1",
        "9007199254740991", "9007199254740992", "9007199254740993", "-9007199254740993", "123456789012345678901234567890",
        "1e400", "-1e400", "1e-400", "0.1", "5e-324", "NaN", "Infinity", "-Infinity", "-NaN", "nan", "Inf", "+Infinity",
        "1_000", "\u0661",
    )),
    '"\\b\\f\\n\\r\\t\\/\\\\\\""', '"\\x"', '"\\', '"\\u12"', '"\\u12g4"', '"\\u+123"', '"\\ud83d"', '"\\ud83dx"',
    '"\\ud83d\\u0041"', '"\\ude00\\ud83d"', '"abc', '"a\nb"', '"a\tb"', '"\x00"', '"\x7f"', '"\u2028"', "'x'",
    '{"😀":x}', '["😀😀", x]', '{"😀":1,\n"b":x}', '\n\n  {"a":😀}', '{"a":1}\n😀', "[1,\r\n\t2]", "[1,\u00a02]", "[1\x0b]",
]


def json_cases() -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    for text in JSON_DOCUMENTS:
        case: dict[str, Any] = {"text": text}
        for name in ("plain", "reject"):
            calls: list[Any] = []

            def hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
                calls.append([[json_string(key), typed(item)] for key, item in pairs])
                result: dict[str, Any] = {}
                for key, item in pairs:
                    if key in result:
                        raise DuplicateKey(key)
                    result[key] = item
                return result

            options = {} if name == "plain" else {"object_pairs_hook": hook}
            try:
                value = json.loads(text, **options)
            except json.JSONDecodeError as exc:
                case[name] = {"error": "JSONDecodeError", "message": str(exc), "pos": exc.pos,
                              "lineno": exc.lineno, "colno": exc.colno}
            except DuplicateKey as exc:
                case[name] = {"error": "DuplicateKey", "key": json_string(exc.args[0])}
            else:
                case[name] = {"value": typed(value)}
            if name == "reject":
                case["calls"] = calls
        cases.append(case)
    return cases


# Every text is the concatenation of [text, count] parts, so long inputs stay small in the fixture.
def json_limit_inputs() -> dict[str, list[list[Any]]]:
    cases: dict[str, list[list[Any]]] = {}
    for depth in (1, 1000, 9996, 9997, 9998, 20000, 200000):
        cases[f"{depth} arrays"] = [["[", depth], ["]", depth]]
        cases[f"{depth} objects"] = [['{"a":', depth], ["1", 1], ["}", depth]]
        cases[f"{depth} mixed levels, array first"] = [
            ['[{"a":', depth // 2], ["[" if depth % 2 else "1", 1], ["]" if depth % 2 else "", 1], ["}]", depth // 2]]
        cases[f"{depth} mixed levels, object first"] = [
            ['{"a":[', depth // 2], ['{"a":1}' if depth % 2 else "1", 1], ["]}", depth // 2]]
    cases.update({
        "9998 arrays without an end": [["[", 9998]], "9997 arrays without an end": [["[", 9997]],
        "9998 objects without an end": [['{"a":', 9998]], "9997 objects without an end": [['{"a":', 9997]],
        "9998 arrays after a syntax error": [["[x,", 1], ["[", 9998]],
        "9997 arrays with a syntax error inside": [["[", 9997], ["x", 1], ["]", 9997]],
        "9998 arrays with a syntax error inside": [["[", 9998], ["x", 1], ["]", 9998]],
        "9998 arrays after a duplicate key": [['[{"a":1,"a":2},', 1], ["[", 9998], ["]", 9998], ["]", 1]],
        "9997 arrays next to each other": [["[", 1], ["[],", 9997], ["1]", 1]],
        "two arrays of 9996 levels": [["[", 1], ["[", 9996], ["]", 9996], [",", 1], ["[", 9996], ["]", 9996], ["]", 1]],
        "9997 levels in an object value": [['{"a":', 1], ["[", 9997], ["]", 9997], ["}", 1]],
        "empty object at level 9998": [["[", 9997], ["{}", 1], ["]", 9997]],
        "text after 9997 arrays": [["[", 9997], ["]", 9997], [" x", 1]],
    })
    # Python needs some of the same limited stack to create an error or to call a hook.
    for depth in (9994, 9995, 9996, 9997):
        for error, text in (("no value", "x"), ("bad string", '"\\x"'), ("open string", '"'), ("bad delimiter", "1 2"),
                            ("long integer", "9" * 4301)):
            cases[f"{error} inside {depth} arrays"] = [["[", depth], [text, 1], ["]", depth]]
            cases[f"{error} inside {depth} objects"] = [['{"a":', depth], [text, 1], ["}", depth]]
        cases[f"no name inside {depth} objects"] = [['{"a":', depth - 1], ["{x", 1], ["}", depth]]
        cases[f"empty object at level {depth}"] = [["[", depth - 1], ["{}", 1], ["]", depth - 1]]
        cases[f"duplicate keys at level {depth}"] = [["[", depth - 1], ['{"a":1,"a":2}', 1], ["]", depth - 1]]
    for count in (4299, 4300, 4301, 10000):
        cases[f"integer of {count} digits"] = [["9", count]]
        cases[f"negative integer of {count} digits"] = [["-", 1], ["9", count]]
        cases[f"integer of {count} digits in an object"] = [['{"a":[1,', 1], ["9", count], ["]}", 1]]
        cases[f"decimal with {count} integer digits"] = [["9", count], [".5", 1]]
        cases[f"decimal with {count} fraction digits"] = [["0.", 1], ["3", count]]
        cases[f"exponent after {count} digits"] = [["1", 1], ["0", count - 1], ["e-", 1], [str(count - 1), 1]]
        cases[f"exponent of {count} digits"] = [["1e", 1], ["0", count - 1], ["1", 1]]
        cases[f"string of {count} digits"] = [['"', 1], ["9", count], ['"', 1]]
    cases.update({
        "long integer before a syntax error": [["[", 1], ["9", 4301], [",x]", 1]],
        "syntax error before a long integer": [["[x,", 1], ["9", 4301], ["]", 1]],
        "long integer before a duplicate key": [['{"a":1,"a":', 1], ["9", 4301], ["}", 1]],
        "long integer after a duplicate key": [['[{"a":1,"a":2},', 1], ["9", 4301], ["]", 1]],
        "leading zero before a long number": [["0", 1], ["9", 4301]],
        "minus sign and zeros": [["-", 1], ["0", 4301]],
    })
    return cases


def json_limit_cases() -> list[dict[str, Any]]:
    def summarize(value: Any) -> dict[str, Any]:
        """The depth, followed by the innermost value. Not recursive, because the values are very deep."""
        depth = 0
        while isinstance(value, (list, dict)) and len(value) == 1:
            value = value[0] if isinstance(value, list) else value["a"]
            depth += 1
        if isinstance(value, int) and not isinstance(value, bool) and abs(value) >= 10**20:
            return {"depth": depth, "int_hex": hex(value)}
        if isinstance(value, str) and len(value) > 100:
            return {"depth": depth, "text_length": len(value)}
        if isinstance(value, (list, dict)):
            return {"depth": depth, "type": type(value).__name__, "length": len(value)}
        return {"depth": depth, "value": typed(value)}

    def reject(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        result = dict(pairs)
        if len(result) != len(pairs):
            raise DuplicateKey("a")
        return result

    cases: list[dict[str, Any]] = []
    for name, parts in json_limit_inputs().items():
        text = "".join(part * count for part, count in parts)
        case: dict[str, Any] = {"name": name, "parts": parts}
        for key, options in (("plain", {}), ("reject", {"object_pairs_hook": reject})):
            try:
                value = json.loads(text, **options)
            except json.JSONDecodeError as exc:
                # The whole message: the position is after thousands of characters.
                case[key] = {"error": "JSONDecodeError", "message": str(exc)}
            except (DuplicateKey, RecursionError, ValueError) as exc:
                case[key] = {"error": type(exc).__name__, "message": str(exc)}
            else:
                case[key] = summarize(value)
                # Free a very deep value here, not inside the next try.
                del value
        cases.append(case)
    return cases


# ZIP --------------------------------------------------------------------------------------------------------

class Member:
    """One ZIP member. Every field can be wrong on purpose."""

    def __init__(self, name: bytes, data: bytes, **options: Any) -> None:
        self.name = name
        self.local_name: bytes = options.pop("local_name", name)
        self.method: int = options.pop("method", 8)
        raw = options.pop("raw", None)
        if raw is None:
            compressor = zlib.compressobj(6, zlib.DEFLATED, -15)
            raw = compressor.compress(data) + compressor.flush() if self.method == 8 else data
        self.raw: bytes = raw
        self.size: int = options.pop("size", len(data))
        self.crc: int = options.pop("crc", zlib.crc32(data))
        self.compressed: int = options.pop("compressed", len(raw))
        self.flags: int = options.pop("flags", 0)
        self.local_flags: int = options.pop("local_flags", self.flags)
        self.extra: bytes = options.pop("extra", b"")
        self.local_extra: bytes = options.pop("local_extra", b"")
        self.system: int = options.pop("system", 3)
        self.version: int = options.pop("version", 20)
        self.attributes: int = options.pop("attributes", 0o100644 << 16)
        self.local_signature: bytes = options.pop("local_signature", b"PK\x03\x04")
        self.signature: bytes = options.pop("signature", b"PK\x01\x02")
        self.offset: int | None = options.pop("offset", None)
        assert not options, options


def build(members: list[Member], *, prefix: bytes = b"", comment: bytes = b"", tail: bytes = b"",
          directory_size: int | None = None, directory_offset: int | None = None, zip64: dict[str, int] | None = None,
          extensible: bytes = b"") -> bytes:
    out = bytearray(prefix)
    offsets = []
    for member in members:
        offsets.append(len(out) - len(prefix))
        out += member.local_signature + struct.pack(
            "<HHHHHLLLHH", member.version, member.local_flags, member.method, 0, 0x21, member.crc,
            member.compressed & 0xFFFFFFFF, member.size & 0xFFFFFFFF, len(member.local_name), len(member.local_extra),
        ) + member.local_name + member.local_extra + member.raw
    start = len(out) - len(prefix)
    for member, offset in zip(members, offsets):
        out += member.signature + struct.pack(
            "<BBBBHHHHLLLHHHHHLL", 20, member.system, member.version, 0, member.flags, member.method, 0, 0x21,
            member.crc, member.compressed & 0xFFFFFFFF, member.size & 0xFFFFFFFF, len(member.name), len(member.extra),
            0, 0, 0, member.attributes, offset if member.offset is None else member.offset,
        ) + member.name + member.extra
    size = len(out) - len(prefix) - start
    if zip64 is not None:
        record = len(out) - len(prefix)
        out += struct.pack(
            "<4sQHHLLQQQQ", zip64.get("signature", 0x06064B50).to_bytes(4, "little"),
            zip64.get("record_size", 44 + len(extensible)), 45, 45, 0, 0, len(members), len(members),
            zip64.get("size", size), zip64.get("offset", start),
        ) + extensible
        out += struct.pack("<4sLQL", b"PK\x06\x07", zip64.get("disk", 0), zip64.get("record", record),
                           zip64.get("disks", 1))
    out += struct.pack(
        "<4sHHHHLLH", b"PK\x05\x06", 0, 0, len(members), len(members),
        size if directory_size is None else directory_size,
        start if directory_offset is None else directory_offset, len(comment),
    ) + comment + tail
    return bytes(out)


def unicode_path(name: bytes, raw_name: bytes, version: int = 1) -> bytes:
    data = struct.pack("<BL", version, zlib.crc32(raw_name)) + name
    return struct.pack("<HH", 0x7075, len(data)) + data


class Bits:
    """Write deflate data bit by bit, to make streams that a compressor never makes."""

    def __init__(self) -> None:
        self.bits: list[int] = []

    def put(self, value: int, count: int) -> "Bits":
        self.bits += [(value >> index) & 1 for index in range(count)]
        return self

    def code(self, text: str) -> "Bits":
        """A Huffman code, which is stored from its first bit."""
        self.bits += [int(bit) for bit in text]
        return self

    def data(self, *, final: bool = True) -> bytes:
        bits = self.bits + [0] * (-len(self.bits) % 8) if final else self.bits
        return bytes(sum(bit << index for index, bit in enumerate(bits[start:start + 8]))
                     for start in range(0, len(bits), 8))


CODE_LENGTH_ORDER = (16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15)


def dynamic(literals: int, distances: int, code_lengths: dict[int, int], count: int = 19) -> Bits:
    bits = Bits().put(1, 1).put(2, 2).put(literals - 257, 5).put(distances - 1, 5).put(count - 4, 4)
    for symbol in CODE_LENGTH_ORDER[:count]:
        bits.put(code_lengths.get(symbol, 0), 3)
    return bits


def deflate_streams() -> dict[str, tuple[bytes, bytes]]:
    """Name to (stream, expected bytes used for the CRC and size)."""
    # With these lengths, symbol 0 has code 0, symbol 1 has code 10, and symbol 18 has code 11.
    lengths = {0: 1, 1: 2, 18: 2}
    streams: dict[str, tuple[bytes, bytes]] = {
        "empty input": (b"", b""),
        "fixed block": (Bits().put(1, 1).put(1, 2).code("01110001").code("0000000").data(), b"A"),
        "stored block": (b"\x01\x03\x00\xfc\xffabc", b"abc"),
        "empty stored block": (b"\x01\x00\x00\xff\xff", b""),
        "bytes after the end": (b"\x01\x03\x00\xfc\xffabcXYZ", b"abc"),
        "invalid block type": (b"\x07", b""),
        "invalid stored lengths": (b"\x01\x03\x00\xfc\xfeabc", b"abc"),
        "short stored header": (b"\x01\x03\x00", b""),
        "short stored data": (b"\x01\x03\x00\xfc\xffab", b"ab"),
        "missing end of fixed block": (Bits().put(1, 1).put(1, 2).code("01110001").data(), b"A"),
        "invalid fixed literal 286": (Bits().put(1, 1).put(1, 2).code("11000110").put(0, 8).data(), b""),
        "invalid fixed distance 30": (
            Bits().put(1, 1).put(1, 2).code("01110001").code("0000001").code("11110").put(0, 16).data(), b"A"),
        "distance too far": (
            Bits().put(1, 1).put(1, 2).code("01110001").code("0000001").code("00001").code("0000000").data(), b"A"),
        "overlapping match": (
            Bits().put(1, 1).put(1, 2).code("01110001").code("0000001").code("00000").code("0000000").data(), b"AAAA"),
        "length 258 as symbol 285": (
            Bits().put(1, 1).put(1, 2).code("01110001").code("11000101").code("00000").code("0000000").data(), b"A" * 259),
        "length 258 as symbol 284": (
            Bits().put(1, 1).put(1, 2).code("01110001").code("11000100").put(31, 5).code("00000").code("0000000").data(),
            b"A" * 259),
        "too many literal codes": (Bits().put(1, 1).put(2, 2).put(30, 5).put(0, 5).put(0, 4).put(0, 60).data(), b""),
        "too many distance codes": (Bits().put(1, 1).put(2, 2).put(0, 5).put(30, 5).put(0, 4).put(0, 60).data(), b""),
        "no code lengths": (dynamic(257, 1, {}).put(0, 40).data(), b""),
        "too many code lengths of 1 bit": (dynamic(257, 1, {0: 1, 1: 1, 2: 1}).put(0, 40).data(), b""),
        "incomplete code lengths": (dynamic(257, 1, {0: 2, 1: 2}).put(0, 40).data(), b""),
        "repeat without a length": (dynamic(257, 1, {16: 1, 0: 1}).code("1").put(0, 40).data(), b""),
        "repeat past the end": (
            dynamic(257, 1, lengths).code("11").put(127, 7).code("11").put(127, 7).code("11").put(0, 7).data(), b""),
        "missing end-of-block code": (
            dynamic(257, 1, lengths).code("10").code("11").put(127, 7).code("11").put(107, 7).code("0").data() + b"\0" * 4,
            b""),
    }

    def tables(literal_lengths: dict[int, int], distance_lengths: list[int]) -> Bits:
        """A block whose code lengths use 0 to 15, each with a 4-bit code."""
        count = 257
        bits = dynamic(count, len(distance_lengths), {symbol: 4 for symbol in range(16)})
        for value in [literal_lengths.get(symbol, 0) for symbol in range(count)] + distance_lengths:
            bits.code(f"{value:04b}")
        return bits

    streams.update({
        "one literal code and no distance code": (tables({256: 1}, [0]).code("0").data(), b""),
        "unused code of a one-code table": (tables({256: 1}, [0]).code("1").put(0, 32).data(), b""),
        "two literal codes": (tables({65: 1, 256: 1}, [0]).code("0").code("0").code("1").data(), b"AA"),
        "oversubscribed literal codes": (tables({65: 1, 66: 1, 256: 1}, [0]).put(0, 32).data(), b""),
        "incomplete literal codes": (tables({65: 2, 256: 2}, [0]).put(0, 32).data(), b""),
        "oversubscribed distance codes": (tables({65: 1, 256: 1}, [1, 1, 1]).put(0, 32).data(), b""),
        "incomplete distance codes": (tables({65: 1, 256: 1}, [2, 2]).put(0, 32).data(), b""),
        "one distance code": (tables({65: 1, 256: 1}, [1]).code("1").data(), b""),
        "codes of 15 bits": (
            tables({**{symbol: symbol + 1 for symbol in range(14)}, 14: 15, 256: 15}, [0])
            .code("10").code("1" * 14 + "0").code("1" * 15).data(), bytes([1, 14])),
    })

    def lengths_block(first: Bits) -> bytes:
        return first.put(0, 64).data()

    streams["invalid distance in a dynamic block"] = (
        lengths_block(_dynamic_with_match(lengths_only=False)), b"A")
    return streams


def _dynamic_with_match(*, lengths_only: bool) -> Bits:
    """Literal A, then a match of length 3 with a distance code that the table does not define."""
    count = 258
    bits = dynamic(count, 1, {symbol: 4 for symbol in range(16)})
    literal = {65: 1, 256: 2, 257: 2}
    for value in [literal.get(symbol, 0) for symbol in range(count)] + [1]:
        bits.code(f"{value:04b}")
    if not lengths_only:
        bits.code("0").code("11").code("1")
    return bits


def zip_inputs() -> dict[str, bytes]:
    text = b"hello hello hello\n" * 10
    plain = Member(b"a.txt", text)
    good = build([plain])
    utf8 = "\u4e2d.txt".encode()
    zeros = b"\0" * 100_000

    def zip64_extra(*values: int) -> bytes:
        return struct.pack("<HH", 1, 8 * len(values)) + b"".join(struct.pack("<Q", value) for value in values)

    raw = plain.raw
    cases: dict[str, bytes] = {
        "empty file": b"", "short file": b"PK\x05\x06", "21 bytes": build([])[:21], "empty archive": build([]),
        "not a ZIP": b"x" * 100, "normal": good, "stored": build([Member(b"a", text, method=0)]),
        "empty member": build([Member(b"a", b"")]), "empty stored member": build([Member(b"a", b"", method=0)]),
        "several": build([plain, Member(b"b/", b"", method=0), Member(b"b/c", zeros), Member(b"d", bytes(range(256)))]),
        "comment": build([plain], comment=b"comment"), "comment with end record": build([plain], comment=b"PK\x05\x06"),
        "comment with complete end record": build([plain], comment=build([])),
        "longest comment": build([plain], comment=b"x" * 65535), "wrong comment length": good + b"x",
        "long data after the archive": good + b"x" * 70000, "data before the archive": build([plain], prefix=b"prefix" * 9),
        "truncated by 1": good[:-1], "truncated end record": good[:-20], "missing first byte": good[1:],
        "directory offset too large": build([plain], directory_offset=10**6),
        "directory offset too small": build([plain], directory_offset=0),
        "directory size too large": build([plain], directory_size=10**6),
        "directory size too small": build([plain], directory_size=10),
        "directory size zero": build([plain], directory_size=0),
        "directory size one less": build([plain], directory_size=46 + 5 - 1),
        "bad directory magic": build([Member(b"a", text, signature=b"PK\x01\x03")]),
        "bad local magic": build([Member(b"a", text, local_signature=b"PK\x03\x05")]),
        "local header in the directory": build([Member(b"a", text, offset=10**4)]),
        "local header past the end": build([Member(b"a", text, offset=10**6)]),
        "local name differs": build([Member(b"a", text, local_name=b"b")]),
        "local name is longer": build([Member(b"a", text, local_name=b"a/x")]),
        "local name with quotes": build([Member(b"a", text, local_name=b"it's \"x\"\\\n\xff")]),
        "local extra field": build([Member(b"a", text, local_extra=b"xxxx")]),
        "UTF-8 name": build([Member(utf8, text, flags=0x800)]), "UTF-8 name without the flag": build([Member(utf8, text)]),
        "UTF-8 flag only in the directory": build([Member(utf8, text, flags=0x800, local_flags=0)]),
        "UTF-8 flag only in the header": build([Member(utf8, text, flags=0, local_flags=0x800)]),
        "invalid UTF-8 name": build([Member(b"a\xff", text, flags=0x800)]),
        "invalid UTF-8 local name": build([Member(b"a\xff", text, flags=0, local_flags=0x800)]),
        "incomplete UTF-8 name": build([Member(b"a\xe4\xb8", text, flags=0x800)]),
        "surrogate in UTF-8 name": build([Member(b"\xed\xa0\x80", text, flags=0x800)]),
        "BOM in UTF-8 name": build([Member(b"\xef\xbb\xbfa", text, flags=0x800)]),
        "all cp437 bytes": build([Member(bytes(range(1, 256)), text)]),
        "NUL in name": build([Member(b"a\0b", text)]), "name is NUL": build([Member(b"\0", text)]),
        "NUL in the local name only": build([Member(b"a", text, local_name=b"a\0b")]),
        "backslash in name": build([Member(b"a\\b", text)]), "empty name": build([Member(b"", text)]),
        "path traversal": build([Member(b"../a", text), Member(b"/a", text), Member(b"C:\\a", text)]),
        "same name twice": build([Member(b"a", b"first"), Member(b"a", b"second!")]),
        "same name after NUL": build([Member(b"a", b"first"), Member(b"a\0b", b"second!")]),
        "systems": build([Member(str(system).encode(), b"x", system=system) for system in (0, 3, 10, 19, 255)]),
        "symbolic link": build([Member(b"link", b"../x", attributes=0o120777 << 16)]),
        "largest attributes": build([Member(b"a", b"x", attributes=0xFFFFFFFF)]),
        "unicode path": build([Member(b"a", text, extra=unicode_path(utf8, b"a"))]),
        "unicode path with NUL": build([Member(b"a", text, extra=unicode_path(b"x\0y", b"a"))]),
        "unicode path with wrong CRC": build([Member(b"a", text, extra=unicode_path(utf8, b"b"))]),
        "unicode path version 2": build([Member(b"a", text, extra=unicode_path(utf8, b"a", 2))]),
        "empty unicode path": build([Member(b"a", text, extra=unicode_path(b"", b"a"))]),
        "invalid unicode path": build([Member(b"a", text, extra=unicode_path(b"\xff", b"a"))]),
        "short unicode path": build([Member(b"a", text, extra=struct.pack("<HH", 0x7075, 3) + b"abc")]),
        "other extra field": build([Member(b"a", text, extra=struct.pack("<HH", 0x5455, 2) + b"ab" + b"xyz")]),
        "extra field too long": build([Member(b"a", text, extra=struct.pack("<HH", 0x5455, 9) + b"ab")]),
        "version 63": build([Member(b"a", text, version=63)]), "version 64": build([Member(b"a", text, version=64)]),
        "version 255": build([Member(b"a", text, version=255)]),
        "encrypted": build([Member(b"it's", text, flags=0x1)]), "patched data": build([Member(b"a", text, flags=0x20)]),
        "strong encryption": build([Member(b"a", text, flags=0x40)]),
        "patched and encrypted": build([Member(b"a", text, flags=0x61)]),
        "encrypted with another local name": build([Member(b"a", text, flags=0x41, local_name=b"b")]),
        "data descriptor flag": build([Member(b"a", text, flags=0x8)]),
        "method 1": build([Member(b"a", text, method=1)]), "method 99": build([Member(b"a", text, method=99)]),
        "encrypted method 99": build([Member(b"a", text, method=99, flags=1)]),
        "wrong CRC": build([Member(b"it's", text, crc=1)]), "wrong CRC of empty member": build([Member(b"a", b"", crc=1)]),
        "wrong stored CRC": build([Member(b"a", text, method=0, crc=1)]),
        "size too small": build([Member(b"a", text, size=10)]), "size too large": build([Member(b"a", text, size=1000)]),
        "size zero": build([Member(b"a", text, size=0)]), "size zero with CRC 0": build([Member(b"a", text, size=0, crc=0)]),
        "size too small with matching CRC": build([Member(b"a", text, size=10, crc=zlib.crc32(text[:10]))]),
        "stored size too small": build([Member(b"a", text, method=0, size=10)]),
        "stored size too small with matching CRC": build([
            Member(b"a", text, method=0, size=10, crc=zlib.crc32(text[:10]))]),
        "stored size too large": build([Member(b"a", text, method=0, size=1000)]),
        "compressed size too small": build([Member(b"a", text, compressed=len(raw) - 3)]),
        "compressed size too small with matching CRC": build([
            Member(b"a", text, compressed=0, size=5, crc=0)]),
        "compressed size zero": build([Member(b"a", text, compressed=0)]),
        "compressed size too large": build([Member(b"a", text, compressed=len(raw) + 1)]),
        "compressed size covers the next member": build([
            Member(b"a", text, compressed=len(raw) + 20), Member(b"it's b", text)]),
        "both point to the first member": build([Member(b"a", text), Member(b"a", text, offset=0)]),
        "second starts inside the first": build([Member(b"a", text), Member(b"a", text, offset=5)]),
        "three point to the same member": build([Member(b"a", b"x"), Member(b"a", b"x", offset=0), Member(b"a", b"x", offset=0)]),
        "members in another order": build([Member(b"a", b"1", offset=34 - 2), Member(b"a", b"1", offset=0)]),
        "highly compressed": build([Member(b"a", b"\0" * 3_000_000)]),
        "declared smaller than the real size": build([Member(b"a", b"\0" * 3_000_000, size=100)]),
        "ZIP64 sizes": build([Member(b"a", text, size=0xFFFFFFFF, compressed=0xFFFFFFFF,
                                    extra=zip64_extra(len(text), len(raw)))]),
        "ZIP64 size only": build([Member(b"a", text, size=0xFFFFFFFF, extra=zip64_extra(len(text)))]),
        "ZIP64 offset": build([Member(b"a", text, offset=0xFFFFFFFF, extra=zip64_extra(0))]),
        "ZIP64 field not needed": build([Member(b"a", text, extra=zip64_extra(1, 2, 3))]),
        "ZIP64 without size": build([Member(b"a", text, size=0xFFFFFFFF, extra=struct.pack("<HH", 1, 0))]),
        "ZIP64 without compressed size": build([
            Member(b"a", text, size=0xFFFFFFFF, compressed=0xFFFFFFFF, extra=zip64_extra(len(text)))]),
        "ZIP64 without offset": build([Member(b"a", text, offset=0xFFFFFFFF, extra=struct.pack("<HH", 1, 4) + b"abcd")]),
        "ZIP64 end record": build([plain], zip64={}),
        "ZIP64 end record with prefix": build([plain], zip64={}, prefix=b"prefix"),
        "ZIP64 end record with data": build([plain], zip64={}, extensible=b"extensible"),
        "ZIP64 wrong disk": build([plain], zip64={"disk": 1}), "ZIP64 two disks": build([plain], zip64={"disks": 2}),
        "ZIP64 no disks": build([plain], zip64={"disks": 0}),
        "ZIP64 record after the locator": build([plain], zip64={"record": 10**6}),
        "ZIP64 record at 0": build([plain], zip64={"record": 0}),
        "ZIP64 wrong signature": build([plain], zip64={"signature": 0}),
        "ZIP64 wrong record size": build([plain], zip64={"record_size": 45}),
        "ZIP64 wrong directory size": build([plain], zip64={"size": 10}),
        "ZIP64 wrong directory offset": build([plain], zip64={"offset": 3}),
        "ZIP64 locator only": b"PK\x06\x07" + bytes(16) + build([]),
    }
    cases.update({
        f"deflate: {name}": build([Member(b"a", data, raw=stream)]) for name, (stream, data) in deflate_streams().items()
    })
    return cases


def describe_error(exc: Exception) -> dict[str, Any]:
    module = type(exc).__module__
    name = type(exc).__name__
    return {"error": f"{module}.{name}" if module in ("zlib", "_lzma") else name, "message": str(exc),
            "bases": [base.__name__ for base in type(exc).__mro__[1:-2]]}


def zip_cases(inputs: dict[str, bytes]) -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    for name, data in inputs.items():
        case: dict[str, Any] = {"name": name, "data": base64.b64encode(zlib.compress(data, 9)).decode()}
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            try:
                archive = zipfile.ZipFile(io.BytesIO(data))
            except Exception as exc:  # noqa: BLE001 - the type is the result
                cases.append({**case, **describe_error(exc)})
                continue
            entries = []
            for info in archive.infolist():
                entry: dict[str, Any] = {
                    "name": info.filename, "origName": info.orig_filename, "createSystem": info.create_system,
                    "method": info.compress_type, "flags": info.flag_bits, "crc": info.CRC,
                    "compressedSize": info.compress_size, "size": info.file_size,
                    "headerOffset": info.header_offset, "externalAttr": info.external_attr, "isDir": info.is_dir(),
                }
                try:
                    content = archive.read(info)
                except Exception as exc:  # noqa: BLE001 - the type is the result
                    entry["read"] = describe_error(exc)
                else:
                    entry["read"] = {"length": len(content), "sha256": hashlib.sha256(content).hexdigest()}
                entries.append(entry)
            case["entries"] = entries
            # The last member with a name wins.
            case["last"] = {key: archive.infolist().index(value) for key, value in archive.NameToInfo.items()}
            try:
                archive.read("missing 'x'")
            except KeyError as exc:
                case["missing"] = describe_error(exc)
        cases.append(case)
    return cases


# bzip2 and LZMA members -------------------------------------------------------------------------------------

LARGE = 1_000_000
GIB = 1 << 30
TEXT = b"".join(b"%d green bottles hanging on wall %d, \n" % (n, n * n % 97) for n in range(99, 0, -1))
# No two bytes next to each other are equal, even after a randomised block changes their lowest bits.
EVEN = bytes(range(0, 60, 2))


def noise(length: int, symbols: int = 256) -> bytes:
    """Pseudo-random bytes that do not depend on Python's random module."""
    out = bytearray()
    value = 12345
    for _ in range(length):
        value = (value * 1103515245 + 12345) & 0x7FFFFFFF
        out.append((value >> 16) % symbols)
    return bytes(out)


def repeat_to(data: bytes, length: int) -> bytes:
    return (data * (length // len(data) + 1))[:length]


class Streams:
    """Streams with one or more cases each.

    A case is one line: change, two numbers, declared size, declared CRC, CRC of the whole archive, and the
    index of its result. The changes are "keep", "cut" (new length), "xor" (position, value) and "add" (a
    number of bytes 0x55).
    """

    def __init__(self) -> None:
        self.streams: list[dict[str, Any]] = []
        self.results: list[dict[str, Any]] = []
        self.indexes: dict[str, int] = {}

    def add(self, name: str, method: int, data: bytes, *cases: tuple[Any, ...], size: int = LARGE) -> None:
        """Each case is (change, number, number) with an optional declared size and CRC."""
        lines = []
        for case in cases or (("keep", 0, 0),):
            change, first, second, declared, crc, *_ = (*case, *(None,) * (5 - len(case)))
            raw = data
            if change == "cut":
                raw = data[:first]
            elif change == "xor":
                raw = data[:first] + bytes([data[first] ^ second]) + data[first + 1:]
            elif change == "add":
                raw = data + b"\x55" * first
            declared = size if declared is None else declared
            if crc is None:
                crc = output_crc(method, raw, declared)
            archive = build([Member(b"a", b"", method=method, raw=raw, size=declared, crc=crc)])
            result = read_first(archive)
            key = json.dumps(result)
            if key not in self.indexes:
                self.indexes[key] = len(self.results)
                self.results.append(result)
            lines.append(f"{change} {first} {second} {declared} {crc} {zlib.crc32(archive)} {self.indexes[key]}")
        self.streams.append({
            "name": name, "method": method, "data": base64.b64encode(zlib.compress(data, 9)).decode(), "cases": lines,
        })

    def add_all(self, name: str, method: int, data: bytes, *, size: int = LARGE) -> None:
        """Every shorter length, and three changes of every byte."""
        self.add(name, method, data, ("keep", 0, 0), ("add", 5, 0), *(("cut", length, 0) for length in range(len(data))),
                 *(("xor", position, value) for position in range(len(data)) for value in (0x01, 0x80, 0xFF)), size=size)


def output_crc(method: int, raw: bytes, size: int) -> int:
    """The CRC of the bytes that zipfile returns, so that its CRC check passes. 0 if it reports an error."""
    info_crc = 0
    archive = zipfile.ZipFile(io.BytesIO(build([Member(b"a", b"", method=method, raw=raw, size=size, crc=0)])))
    with archive.open("a") as file:
        file._expected_crc = None
        try:
            info_crc = zlib.crc32(file.read())
        except (OSError, EOFError, MemoryError, lzma.LZMAError):
            pass  # The error is recorded by `read_first`.
    return info_crc


def read_first(data: bytes) -> dict[str, Any]:
    archive = zipfile.ZipFile(io.BytesIO(data))
    info = archive.infolist()[0]
    try:
        content = archive.read(info)
    except Exception as exc:  # noqa: BLE001 - the type is the result
        return describe_error(exc)
    return {"length": len(content), "sha256": hashlib.sha256(content).hexdigest()}


def bzip2_cases(streams: Streams) -> None:
    def add(name: str, data: bytes, *cases: tuple[Any, ...], size: int = LARGE) -> None:
        streams.add(f"bzip2: {name}", 12, data, *cases, size=size)

    def block(name: str, data: bytes, *cases: tuple[Any, ...], level: bytes = b"9", **options: Any) -> None:
        add(name, bzip2_stream(bzip2_block(data, **options), level=level), *cases)

    # Normal data
    for length in (0, 1, 2, 3, 4, 5, 6, 8, 9, 254, 255, 256, 257, 258, 259, 260, 300, 518, 519, 100_000):
        add(f"{length} equal bytes", bz2.compress(b"a" * length))
    for name, data in (("all bytes", bytes(range(256))), ("noise", noise(3000)), ("text", TEXT),
                       ("two values", noise(5000, 2)), ("zero bytes", bytes(5000)), ("long noise", noise(30_000, 40))):
        add(name, bz2.compress(data))
    several = repeat_to(TEXT, 1_050_000)
    for level in range(1, 10):
        add(f"level {level}", bz2.compress(several, level), size=2_000_000)
    add("several blocks of noise", bz2.compress(noise(120_000), 1))
    add("more than two blocks of level 9", bz2.compress(repeat_to(TEXT, 2_000_000), 9), size=3_000_000)
    add("highly compressed", bz2.compress(bytes(30_000_000)), ("keep", 0, 0), ("keep", 0, 0, 100),
        ("keep", 0, 0, 100, 1), ("keep", 0, 0, 0), ("keep", 0, 0, 0xFFFFFFFE), size=40_000_000)
    first, second = bz2.compress(b"first"), bz2.compress(b"second")
    add("two streams", first + second)
    add("two streams after an empty one", bz2.compress(b"") + first)
    add("zero bytes after the end", first + bytes(20))
    add("declared sizes", bz2.compress(TEXT), *(
        ("keep", 0, 0, size) for size in (0, 1, len(TEXT) - 1, len(TEXT), len(TEXT) + 1, 0xFFFFFFFE)))
    add("wrong declared CRC", bz2.compress(TEXT), ("keep", 0, 0, len(TEXT), 1), ("keep", 0, 0, 0, 1),
        ("keep", 0, 0, 0, 0), ("keep", 0, 0, LARGE, 0))
    add("empty input", b"", ("keep", 0, 0, 0, 0), ("keep", 0, 0, 0, 1), ("keep", 0, 0, 10, 0))

    # Every truncation and damaged byte
    streams.add_all("bzip2: damaged, empty", 12, bz2.compress(b""))
    streams.add_all("bzip2: damaged, short", 12, bz2.compress(b"hello, hello!"))
    streams.add_all("bzip2: damaged, declared size 3", 12, bz2.compress(b"hello, hello!"), size=3)
    streams.add_all("bzip2: damaged, two blocks", 12, bz2.compress(repeat_to(b"bzip2 block ", 150_000), 1))
    streams.add_all("bzip2: damaged, two streams", 12, first + second)
    text = bz2.compress(TEXT)
    add("damaged, text", text, *(("xor", (index * 37) % len(text), 1 << index % 8) for index in range(250)),
        *(("cut", (index * 41) % len(text), 0) for index in range(60)))

    # When all input was used, Python returns only the output that fits in its current buffers.
    for length in (32_767, 32_768, 32_769, 98_303, 98_304, 98_305, 360_448, 360_449, 1_409_024, 1_409_025, 1_500_000):
        for kind, data in (("periodic", repeat_to(b"0123456789", length)), ("zero bytes", bytes(length))):
            stream = bz2.compress(data)
            add(f"last bytes missing, {length} {kind}", stream,
                *(("cut", len(stream) - missing, 0) for missing in range(16)),
                ("cut", len(stream) - 10, 0, 100), ("cut", len(stream) - 10, 0, length),
                ("cut", len(stream) - 10, 0, length, zlib.crc32(data)), size=2_000_000)
    stream = bz2.compress(repeat_to(b"0123456789", 230_000), 1)
    add("every length of three blocks", stream, *(("cut", length, 0) for length in range(len(stream))))
    add("many output buffers", bz2.compress(bytes(200_000_000)), *(("cut", length, 0, 0xFFFFFFFE) for length in (
        len(bz2.compress(bytes(200_000_000))) - missing for missing in (8, 9, 10, 11, 12, 30, 60, 100))))

    # Randomised blocks. The first changed byte is at 617, and the table starts again after 512 values.
    for length in (1, 617, 618, 619, 1336, 1337, 1338, 1339, 5000, 32_768, 98_305, 290_000, 600_000):
        data = repeat_to(EVEN, length)
        output = xor(data, random_mask(length))
        stream = set_randomised(bz2.compress(data), output)
        add(f"randomised, {length} bytes", stream, *(("cut", len(stream) - missing, 0) for missing in (0, 9, 10, 11)))
    for name, result in (
        ("runs", repeat_to(b"aaaa\x03bbb\x00aaaa\x00cc\x01", 3000)), ("one run", b"aaaa\xff" * 400),
        ("no last count", repeat_to(b"ab", 1500) + b"cccc"),
    ):
        data = xor(result, random_mask(len(result)))
        block(f"randomised with {name}", data, output=undo_runs(result), randomised=True, key=4000)
    # The output is exactly one buffer, followed by an error. Only a randomised block reports it later.
    for randomised in (False, True):
        for length in (32_767, 32_768, 32_769):
            count = length - 101
            result = _without_runs(b"a" + noise(count - 1, 20)) + b"cccc"
            data = xor(result, random_mask(len(result))) if randomised else result
            stream = bzip2_stream(bzip2_block(data, b"", randomised=randomised))
            add(f"error after {length} bytes, randomised={randomised}", stream,
                *(("cut", len(stream) - missing, 0) for missing in range(13)))

    # Blocks that the compressor never writes
    for length in range(1, 13):
        block(f"block of {length} equal bytes", b"a" * length)
    for tail in (b"", b"\x00", b"\x00a", b"\x05", b"\x05a", b"\xff", b"\xffaaaa", b"\xffaaaa\x01"):
        block(f"four equal bytes and {tail!r}", b"aaaa" + tail)
    data = b"abracadabra" * 3
    mixed = noise(330, 5)
    last = len(data)
    for level in (b"0", b"1", b"9", b":", b"\x00"):
        add(f"level byte {level!r}", bzip2_stream(bzip2_block(data), level=level))
    block("wrong block CRC", data, crc=1)
    add("wrong stream CRC", bzip2_stream(bzip2_block(data), combined=1))
    add("wrong stream CRC, small declared size", bzip2_stream(bzip2_block(data), combined=1), ("keep", 0, 0, 3))
    add("wrong CRC in the second block", bzip2_stream(bzip2_block(data), bzip2_block(data, crc=1)), ("keep", 0, 0),
        ("keep", 0, 0, 3))
    add("three blocks", bzip2_stream(bzip2_block(data), bzip2_block(b"x"), bzip2_block(data * 2)))
    add("no block and wrong stream CRC", bzip2_stream(combined=1))
    add("unknown block", bzip2_stream(bzip2_block(data), end="0" * 80))
    for origin in (0, 1, last - 1, last, last + 1, 100_000, 100_010, 100_011, 900_010, 900_011, 0xFFFFFF):
        block(f"origin {origin}", data, origin=origin)
    block("origin too large without data", data, origin=900_011, data_bits="")
    block("origin too large for level 1 without data", data, origin=100_011, data_bits="", level=b"1")
    block("no used bytes", b"", used=[], lengths=[[1, 1]] * 2, symbols=[1], crc=0)
    block("empty block", data, symbols=[6], origin=0, crc=0)
    for groups in (0, 1, 7):
        block(f"{groups} groups", data, groups=groups)
    for groups in (2, 3, 4, 5, 6):
        block(f"{groups} tables", mixed, lengths=[[3 + table] * 7 for table in range(groups)],
              selectors=[(index * 5) % groups for index in range(7)])
    block("no selectors", data, selectors=[])
    block("selector too large", data, selectors=[2])
    block("second selector too large", data, selectors=[0, 2])
    block("too few selectors", mixed, selectors=[0] * 3)
    block("unused selectors", data, selectors=[0, 1, 0, 1, 1])
    block("18002 selectors", data, selectors=[0] * 18_002)
    block("18003 selectors", data, selectors=[0] * 18_003)
    block("32767 selectors", data, selectors=[0] * 18_002 + [1] * 14_765)
    block("error in an ignored selector", data, selectors=[0] * 18_010 + [2])
    for length in (0, 1, 2, 19, 20, 21, 31):
        block(f"code lengths {length}", data, lengths=[[length] * 7] * 2, data_bits="0" * 200)
    for length in (3, 4, 19, 20):
        block(f"all codes have {length} bits", data, lengths=[[length] * 7] * 2)
    block("too many codes, only the first ones are used", b"a" * 7, used=b"abcdr", lengths=[[2] * 6 + [1]] * 2,
          symbols=[*run_symbols(7), 6])
    block("code lengths of 1 to 20 bits", noise(2000, 18), lengths=[[*range(1, 20), 20]] * 2)
    block("code length changes to 21 and back", data, length_bits="10100" + "10" + "11" + "0" + "0" * 6)
    block("code length changes to 0", data, length_bits="00001" + "11" + "10" + "0" + "0" * 6)
    block("code that is not used, all ones", data, data_bits="1" * 40, lengths=[[4] * 7] * 2)
    block("code that is not used, 20 bits", data, data_bits="1" * 20, lengths=[[4] * 7] * 2)
    block("too many short codes", data, data_bits="0110" * 20, lengths=[[1] * 7] * 2, selectors=[0, 0])
    block("too many short codes and long codes", data, data_bits="0110" * 20, lengths=[[1, 1, 1, 5, 6, 7, 8]] * 2,
          selectors=[0, 0])
    # A block of level 1 has at most 100,000 bytes.
    for length in (99_998, 99_999, 100_000, 100_001):
        block(f"run of {length} bytes", b"a", output=undo_runs(b"a" * length), level=b"1", used=[97],
              symbols=[*run_symbols(length), 2])
    for count in (16, 17, 18, 19, 20, 21, 22, 23, 40):
        for symbol in (0, 1):
            length = min((symbol + 1) * (2**count - 1), LARGE)
            block(f"run with {count} symbols {symbol}", b"a", output=undo_runs(b"a" * length), used=[97],
                  symbols=[*[symbol] * count, 2])


def _without_runs(data: bytes) -> bytes:
    """Change equal bytes next to each other. The result has no runs, also after random bits."""
    out = bytearray(data)
    for position in range(1, len(out)):
        # Two neighbours always differ in bit 1.
        out[position] = (out[position] | 2) if position % 2 else (out[position] & ~2)
    return bytes(out)


def lzma_cases(streams: Streams) -> None:
    def add(name: str, data: bytes, *cases: tuple[Any, ...], size: int = LARGE) -> None:
        streams.add(f"LZMA: {name}", 14, data, *cases, size=size)

    def compress(data: bytes, **options: Any) -> bytes:
        options = {"id": lzma.FILTER_LZMA1, "dict_size": 1 << 16, **options}
        return lzma_member(lzma.compress(data, lzma.FORMAT_RAW, filters=[options]),
                           lzma._encode_filter_properties(options))

    def writer(name: str, item: LzmaWriter, *cases: tuple[Any, ...], dict_size: int = 1 << 16, size: int = LARGE) -> None:
        add(name, lzma_member(item.finish(), item.properties(dict_size)), *cases, size=size)

    # Normal data
    for name, data in (
        ("empty", b""), ("one byte", b"a"), ("two bytes", b"ab"), ("equal bytes", b"a" * 5000), ("all bytes", bytes(range(256))),
        ("noise", noise(3000)), ("text", TEXT), ("two values", noise(5000, 2)), ("long text", repeat_to(TEXT, 900_000)),
        ("long noise", noise(30_000, 40)),
    ):
        add(name, compress(data))
    for lc in range(5):
        for lp in range(5 - lc):
            for pb in range(5):
                add(f"lc={lc} lp={lp} pb={pb}", compress(TEXT[:1500] + noise(200), lc=lc, lp=lp, pb=pb))
    distant = noise(20_000, 30)
    for dict_size in (4096, 4097, 5000, 1 << 16, 100_000, 1 << 20, 1 << 23):
        add(f"dictionary of {dict_size} bytes", compress(distant + TEXT + distant + TEXT + distant, dict_size=dict_size),
            ("keep", 0, 0), ("keep", 0, 0, 100), ("keep", 0, 0, 30_000))
    for options in ({"mode": lzma.MODE_FAST, "mf": lzma.MF_HC3}, {"nice_len": 5}, {"nice_len": 273},
                    {"preset": 9 | lzma.PRESET_EXTREME}):
        add(f"encoder options {sorted(options.items())}", compress(distant + TEXT + distant, **options))
    add("highly compressed", compress(bytes(30_000_000)), ("keep", 0, 0), ("keep", 0, 0, 100), ("keep", 0, 0, 100, 1),
        ("keep", 0, 0, 0), ("keep", 0, 0, 0xFFFFFFFE), size=40_000_000)
    add("declared sizes", compress(TEXT), *(
        ("keep", 0, 0, size) for size in (0, 1, len(TEXT) - 1, len(TEXT), len(TEXT) + 1, 0xFFFFFFFE)))
    add("wrong declared CRC", compress(TEXT), ("keep", 0, 0, len(TEXT), 1), ("keep", 0, 0, 0, 1), ("keep", 0, 0, 0, 0),
        ("keep", 0, 0, LARGE, 0))
    add("two streams", compress(b"first") + compress(b"second"))

    # Header. Up to 9 bytes with 5 property bytes are never checked.
    add("empty input", b"", ("keep", 0, 0, 0, 0), ("keep", 0, 0, 0, 1), ("keep", 0, 0, 10, 0))
    short = compress(b"hello, hello!")
    raw = short[9:]
    properties = short[4:9]
    add("invalid properties without data", lzma_member(b"", b"\xff" * 5))
    add("invalid properties with one byte", lzma_member(b"\0", b"\xff" * 5))
    for version in (b"\0\0", b"\x09\x14", b"\xff\xff"):
        add(f"version {version!r}", lzma_member(raw, properties, version=version))
    for size in (0, 1, 4, 5, 6, 10, len(short) - 5, len(short) - 4, len(short) - 3, 0xFFFF):
        add(f"property size {size}", lzma_member(raw, properties, size=size))
    for size in (0, 1, 4, 6, 10):
        add(f"{size} property bytes", lzma_member(raw, (properties + bytes(5))[:size]))
    for value in (*range(0, 225, 9), *(value + 8 for value in range(0, 225, 9)), 4, 5, 13, 14, 224, 225, 226, 255):
        add(f"property byte {value}", lzma_member(raw, bytes([value]) + properties[1:]))
    for dict_size in (0, 1, 4095, 4096, 0x7FFFFFFF, 0x80000000, 0xFFFFFFF0, 0xFFFFFFFE, 0xFFFFFFFF):
        add(f"declared dictionary of {dict_size} bytes", lzma_member(raw, properties[:1] + dict_size.to_bytes(4, "little")),
            ("keep", 0, 0), ("keep", 0, 0, 13), ("keep", 0, 0, 0xFFFFFFFE))
    large = compress(bytes(3_000_000))
    add("small declared size and large dictionary", large[:5] + b"\xff" * 4 + large[9:], ("keep", 0, 0, 100))

    # Every truncation and damaged byte
    streams.add_all("LZMA: damaged, empty", 14, compress(b""))
    streams.add_all("LZMA: damaged, short", 14, short)
    streams.add_all("LZMA: damaged, declared size 3", 14, short, size=3)
    streams.add_all("LZMA: damaged, long matches", 14, compress(repeat_to(b"0123456789", 50_000) + bytes(50_000)))
    streams.add_all("LZMA: damaged, lc=0 lp=4 pb=4", 14, compress(b"a-b-c-" * 9 + TEXT[:60], lc=0, lp=4, pb=4))
    text = compress(TEXT)
    add("damaged, text", text, *(("xor", (index * 37) % len(text), 1 << index % 8) for index in range(250)),
        *(("cut", (index * 41) % len(text), 0) for index in range(60)))

    # All symbols, with and without an end marker
    def symbols(lc: int = 3, lp: int = 0, pb: int = 2) -> LzmaWriter:
        item = LzmaWriter(lc, lp, pb).text(b"abcdefgh").match(3, 2).literal(120).short_rep().short_rep().literal(121)
        item.rep(0, 2).literal(122).match(5, 9).match(0, 17).rep(1, 18).rep(2, 10).rep(3, 273).short_rep().text(b"zz")
        item.rep(0, 273).rep(1, 3).match(1, 4).literal(1).match(7, 5).match(40, 6).match(127, 7).match(128, 8)
        for distance in (4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 100, 129, 191, 192, 255, 256, 400, 600):
            item.match(distance, 2 + distance % 20).literal(distance & 255)
        return item

    for parameters in ((3, 0, 2), (0, 0, 0), (4, 0, 0), (0, 4, 0), (0, 0, 4), (2, 2, 3), (1, 3, 1)):
        writer(f"all symbols {parameters}", symbols(*parameters).end(), ("keep", 0, 0), ("keep", 0, 0, 50))
        size = len(symbols(*parameters).data)
        writer(f"all symbols without an end marker {parameters}", symbols(*parameters), ("keep", 0, 0),
               ("keep", 0, 0, size), ("keep", 0, 0, size + 1), ("keep", 0, 0, 50))
    for name, item in (
        ("nothing", LzmaWriter()), ("one byte", LzmaWriter().literal(65)), ("zero bytes", LzmaWriter().text(bytes(40))),
        ("text", LzmaWriter().text(TEXT[:300])), ("a match", LzmaWriter().literal(65).match(0, 273)),
        ("many matches", LzmaWriter().literal(65).match(0, 273).rep(0, 273).rep(0, 273).rep(0, 273).rep(0, 273)),
        ("a short rep", LzmaWriter().literal(65).match(0, 2).short_rep()),
    ):
        size = len(item.data)
        stream = lzma_member(item.finish(), item.properties(1 << 16))
        add(f"no end marker, {name}", stream, ("keep", 0, 0), ("keep", 0, 0, size), ("keep", 0, 0, size + 1),
            ("add", 1, 0), ("add", 40, 0), ("add", 40, 0, size), *(("cut", len(stream) - missing, 0) for missing in range(1, 8)))
    for length in (2, 3, 5, 10, 18, 273):
        writer(f"end marker with length {length}", LzmaWriter().text(b"abc").end(length))
    item = LzmaWriter().text(b"abc").end()
    item.text(b"def")
    writer("symbols after the end marker", item)
    writer("end marker first", LzmaWriter().end())
    add("only zero bytes", lzma_member(bytes(40), properties))
    add("first byte is not zero", lzma_member(b"\x01" + raw[1:], properties))
    add("first byte is not zero, nothing else", lzma_member(b"\x01", properties))

    # Invalid distances
    writer("match without data", LzmaWriter().match(0, 2).end())
    writer("rep without data", LzmaWriter().rep(0, 2).end())
    writer("rep 3 without data", LzmaWriter().rep(3, 2).end())
    writer("short rep without data", LzmaWriter().short_rep().end())
    writer("rep 1 without a match", LzmaWriter().text(b"ab").rep(1, 5).rep(3, 6).end())
    writer("short rep without a match", LzmaWriter().text(b"ab").short_rep().end())
    for distance in (2, 3, 4, 127, 128, 0x7FFFFFFF, 0x80000000, 0xFFFFFFFE):
        writer(f"distance {distance} after three bytes", LzmaWriter().text(b"abc").match(distance, 4).end(),
               ("keep", 0, 0), ("keep", 0, 0, 2))
    # The dictionary has at least 4096 bytes, and its size is rounded up to a multiple of 16.
    for dict_size, limit in ((0, 4096), (1, 4096), (4096, 4096), (4097, 4112), (4112, 4112), (4113, 4128)):
        for distance in (4095, 4096, limit - 1, limit, limit + 1, limit + 400, limit + 576):
            for filler in (4, 5, 8, 40):
                item = LzmaWriter().text(b"abcdefgh" + noise(10)).match(0, 100)
                for number in range(filler):
                    item.literal(number).match(16 + number, 273).rep(1, 273 - number).rep(0, 273)
                writer(f"dictionary of {dict_size}, distance {distance}, {filler} parts",
                       item.match(distance, 30).end(), ("keep", 0, 0), ("keep", 0, 0, 10), ("keep", 0, 0, 4500),
                       dict_size=dict_size)


def limit_cases(streams: Streams) -> None:
    """One decompress() call returns at most 1 GiB. If that is enough, the rest is not checked."""
    data = bytes(1 << 24)
    options = {"id": lzma.FILTER_LZMA1, "dict_size": 1 << 16}
    for extra in (0, 1):
        bzip2 = bz2.BZ2Compressor()
        xz = lzma.LZMACompressor(lzma.FORMAT_RAW, filters=[options])
        parts = [(bzip2.compress(data), xz.compress(data)) for _ in range(GIB // len(data))]
        parts += [(bzip2.compress(data[:extra]), xz.compress(data[:extra])), (bzip2.flush(), xz.flush())]
        raw = b"".join(part[0] for part in parts)
        streams.add(f"bzip2: 1 GiB and {extra} bytes", 12, raw, ("xor", len(raw) - 2, 0xFF, 100))
        raw = lzma_member(b"".join(part[1] for part in parts), lzma._encode_filter_properties(options))
        streams.add(f"LZMA: 1 GiB and {extra} bytes", 14, raw, ("xor", len(raw) - 1, 0xFF, 100))


def method_archives() -> dict[str, bytes]:
    """Complete archives, to test what does not depend on the stream."""
    archives = {}
    for name, method in (("bzip2", zipfile.ZIP_BZIP2), ("LZMA", zipfile.ZIP_LZMA)):
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w", method) as archive:
            for member, data in (("text", TEXT), ("empty", b""), ("zero", bytes(100_000)), ("noise", noise(500))):
                archive.writestr(zipfile.ZipInfo(member), data, compress_type=method)
        archives[f"{name}: written by zipfile"] = output.getvalue()

        data = b"hello hello hello\n" * 10
        with zipfile.ZipFile(io.BytesIO(output.getvalue())) as archive:
            info = archive.getinfo("text")
        start = info.header_offset + 30 + len("text")
        text = output.getvalue()[start:start + info.compress_size]
        options: dict[str, Any] = {"method": method, "raw": text}

        def member(**changes: Any) -> Member:
            return Member(b"it's", TEXT, **{**options, **changes})

        archives.update({f"{name}: {case}": value for case, value in {
            "normal": build([member()]), "data descriptor and end marker flags": build([member(flags=0xA)]),
            "encrypted": build([member(flags=1)]), "wrong CRC": build([member(crc=1)]),
            "patched data": build([member(flags=0x20)]),
            "local method differs": build([member(local_extra=b"xxxx"), Member(b"b", data)]),
            "compressed size too small": build([member(compressed=len(text) - 3)]),
            "compressed size 5": build([member(compressed=5)]),
            "compressed size 0": build([member(compressed=0)]),
            "compressed size 0, empty": build([member(compressed=0, size=0, crc=0)]),
            "compressed size too large": build([member(compressed=len(text) + 1)]),
            "compressed size covers the next member": build([member(compressed=len(text) + 20), Member(b"b", data)]),
        }.items()})

        def at_end(stream: bytes, size: int) -> bytes:
            """The data ends at the end of the file, before its compressed size.

            The member is in the archive comment. A second member at the same position turns off the overlap
            check of the first one.
            """
            changes: dict[str, Any] = {"raw": b"", "size": size, "crc": zlib.crc32(TEXT[:size])}
            local = build([member(raw=stream)])[:30 + len(b"it's") + len(stream)]
            offset = len(build([member(**changes)] * 2))
            return build([member(**changes, offset=offset, compressed=10**6), member(**changes, offset=offset)],
                         comment=local)

        archives.update({f"{name}: file ends early, {case}": value for case, value in {
            "complete stream": at_end(text, LARGE), "no data": at_end(b"", LARGE), "no data and size 0": at_end(b"", 0),
            "incomplete stream": at_end(text[:-30], LARGE), "incomplete stream, size 5": at_end(text[:-30], 5),
            "last 8 bytes missing": at_end(text[:-8], LARGE), "last 8 bytes missing, real size": at_end(text[:-8], len(TEXT)),
            "7 bytes": at_end(text[:7], LARGE), "damaged": at_end(text[:20] + b"\xff" * 300, LARGE),
        }.items()})
    return archives


def zip_method_cases() -> dict[str, Any]:
    streams = Streams()
    bzip2_cases(streams)
    lzma_cases(streams)
    limit_cases(streams)
    return {"streams": streams.streams, "results": streams.results, "archives": zip_cases(method_archives())}


def main() -> None:
    deterministic()
    documents = json_cases()
    save_json(OUT / "python_json.json", documents)
    limits = json_limit_cases()
    save_json(OUT / "python_json_limits.json", {
        # The nesting limit depends on the platform and build. It was measured only here.
        "environment": f"{platform.python_implementation()} {platform.python_version()} "
                       f"{platform.system()} {platform.machine()}",
        "cases": limits,
    })
    archives = zip_cases(zip_inputs())
    save_json(OUT / "zip.json", archives)
    methods = zip_method_cases()
    save_json(OUT / "zip_methods.json", methods)
    print(json.dumps({
        "json": len(documents),
        "json_syntax_errors": sum(case["plain"].get("error") is not None for case in documents),
        "json_duplicates": sum(case["reject"].get("error") == "DuplicateKey" for case in documents),
        "json_limits": len(limits),
        "json_limit_errors": {
            key: sorted({case[key]["message"][:110] for case in limits if "error" in case[key]}) for key in ("plain",)
        },
        "zip": len(archives),
        "zip_rejected": sum("error" in case for case in archives),
        "zip_members": sum(len(case.get("entries", ())) for case in archives),
        "zip_member_errors": sum("error" in entry["read"] for case in archives for entry in case.get("entries", ())),
        "zlib_messages": sorted({
            entry["read"]["message"] for case in archives for entry in case.get("entries", ())
            if entry["read"].get("error") == "zlib.error"
        }),
        "zip_method_streams": len(methods["streams"]),
        "zip_method_cases": sum(len(stream["cases"]) for stream in methods["streams"]),
        "zip_method_archives": len(methods["archives"]),
        "zip_method_errors": dict(sorted(Counter(
            f"{result['error']}: {result['message']}" if "error" in result else "data"
            for stream in methods["streams"] for case in stream["cases"]
            for result in [methods["results"][int(case.split()[-1])]]
        ).items())),
    }, indent=1))


if __name__ == "__main__":
    main()
