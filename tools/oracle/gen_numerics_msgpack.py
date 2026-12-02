# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/msgpack.ts, from msgpack 1.2.4 (the Cython extension of the wheel).

    tools/oracle/run.sh python tools/oracle/gen_numerics_msgpack.py

Writes tests/fixtures/numerics/msgpack/cases.json with
  decode   bytes -> what ``unpackb(data, raw=False)`` returns or raises
  encode   typed value -> what ``packb(value, use_bin_type=True)`` returns or raises
  classes  base classes of the msgpack exceptions
Values are "typed": {"t": "nil|bool|int|float|str|bin|list|dict|ext|ts", ...}. Integers are decimal
strings, floats are the 16 hex digits of their big-endian float64, a dict is a list of [key, value] pairs
in insertion order. Large expected values are stored as the SHA-256 of their canonical typed JSON
(`json.dumps(typed, separators=(",", ":"), ensure_ascii=False)`). All inputs are synthetic.
"""
from __future__ import annotations

import base64
import hashlib
import json
import random
import sys
import zlib
import struct
from typing import Any

import msgpack
from msgpack import ExtType, Timestamp
from oracle_common import FIXTURES, deterministic, write_manifest

OUT = FIXTURES / "numerics" / "msgpack"
FULL_LIMIT = 400  # characters of canonical JSON kept in full


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:24]


# ------------------------------------------------------------------ typed values

def typed(v: Any) -> dict[str, Any]:
    if v is None:
        return {"t": "nil"}
    if v is True or v is False:
        return {"t": "bool", "v": v}
    if isinstance(v, int):
        return {"t": "int", "v": str(v)}
    if isinstance(v, float):
        return {"t": "float", "v": struct.pack(">d", v).hex()}
    if isinstance(v, str):
        return {"t": "str", "v": v}
    if isinstance(v, bytes):
        return {"t": "bin", "v": v.hex()}
    if isinstance(v, ExtType):
        return {"t": "ext", "code": v.code, "v": v.data.hex()}
    if isinstance(v, Timestamp):
        return {"t": "ts", "s": str(v.seconds), "n": v.nanoseconds}
    if isinstance(v, list):
        return {"t": "list", "v": [typed(x) for x in v]}
    if isinstance(v, dict):
        return {"t": "dict", "v": [[typed(k), typed(x)] for k, x in v.items()]}
    raise TypeError(type(v))


def build(t: dict[str, Any]) -> Any:
    kind = t["t"]
    n = t.get("n")
    if kind == "nil":
        return None
    if kind in ("bool", "bin_none"):
        return t["v"]
    if kind == "int":
        return int(t["v"])
    if kind == "float":
        return struct.unpack(">d", bytes.fromhex(t["v"]))[0]
    if kind == "str":
        text = "".join(map(chr, t["cp"])) if "cp" in t else t["v"]
        return text * n if n else text
    if kind == "bin":
        return bytes.fromhex(t["v"]) * (n or 1)
    if kind == "ext":
        return ExtType(t["code"], bytes.fromhex(t["v"]) * (n or 1))
    if kind == "ts":
        return Timestamp(int(t["s"]), t["n"])
    if kind == "list":
        if "nest" in t:
            value: Any = []
            for _ in range(t["nest"]):
                value = [value]
            return value
        return [build(x) for x in t["v"]] * (n or 1)
    if kind == "dict":
        if "nest" in t:
            value = {}
            for _ in range(t["nest"]):
                value = {"a": value}
            return value
        if "gen" in t:
            return {f"k{i}": i for i in range(t["gen"])}
        return {build(k): build(x) for k, x in t["v"]}
    if kind == "unsupported":
        return {"set": {1}, "complex": 1j, "object": object()}[t["name"]]
    raise ValueError(kind)


def canonical(v: Any) -> str:
    return json.dumps(typed(v), separators=(",", ":"), ensure_ascii=False)


def error(ex: BaseException) -> dict[str, Any]:
    """Class, message and fields. A UnicodeDecodeError keeps [start, end, reason]; its text follows from them."""
    mod = type(ex).__module__
    name = type(ex).__name__
    out: dict[str, Any] = {"cls": f"msgpack.{name}" if mod.startswith("msgpack") else name}
    if isinstance(ex, UnicodeDecodeError):
        out["u"] = [ex.start, ex.end, ex.reason]
    else:
        out["msg"] = str(ex)
    if isinstance(ex, UnicodeEncodeError):
        out["u"] = [ex.start, ex.end, ex.reason]
    elif isinstance(ex, msgpack.ExtraData):
        text = canonical(ex.unpacked)
        unpacked: dict[str, Any] = (
            {"unpacked": typed(ex.unpacked)} if len(text) <= FULL_LIMIT else {"unpacked_sha": sha(text.encode())}
        )
        out["fields"] = {**unpacked, "extra": ex.extra.hex()}
    return out


def pack_input(data: bytes) -> dict[str, Any]:
    """Short inputs as hex, long ones as deflated base64."""
    if len(data) <= 200:
        return {"h": data.hex()}
    return {"z": base64.b64encode(zlib.compress(data, 9)).decode()}


# ------------------------------------------------------------------ cases

decode: list[dict[str, Any]] = []
encode: list[dict[str, Any]] = []


def add_decode(data: bytes, repack: bool = False) -> None:
    case: dict[str, Any] = pack_input(data)
    try:
        value = msgpack.unpackb(data, raw=False)
    except BaseException as ex:  # noqa: BLE001 - the oracle records every error
        case["err"] = error(ex)
    else:
        text = canonical(value)
        if len(text) <= FULL_LIMIT:
            case["ok"] = typed(value)
        else:
            case["sha"] = sha(text.encode())
        if repack:
            case["repack"] = msgpack.packb(value, use_bin_type=True).hex()
    decode.append(case)


def add_encode(t: dict[str, Any]) -> None:
    case: dict[str, Any] = {"in": t}
    try:
        data = msgpack.packb(build(t), use_bin_type=True)
    except BaseException as ex:  # noqa: BLE001
        case["err"] = error(ex)
    else:
        case["out"] = data.hex() if len(data) <= 120 else {"len": len(data), "sha": sha(data)}
    encode.append(case)


def be(fmt: str, *values: Any) -> bytes:
    return struct.pack(">" + fmt, *values)


def make_decode_headers() -> None:
    # every first byte followed by 0..16 bytes of a fixed pattern
    pattern = bytes([0x01, 0x61, 0x02, 0x62, 0x03, 0x63, 0x04, 0x64, 0x05, 0x65, 0x06, 0x66, 0x07, 0x67, 0x08, 0x68])
    for b in range(256):
        for n in (0, 1, 2, 4, 8, 9, 16):
            add_decode(bytes([b]) + pattern[:n])
    # complete forms of every type
    forms = [
        b"\xc0", b"\xc2", b"\xc3", b"\x00", b"\x7f", b"\xe0", b"\xff", b"\xcc\x80", b"\xcc\xff", b"\xcd\x01\x00",
        b"\xcd\xff\xff", b"\xce\x00\x01\x00\x00", b"\xce\xff\xff\xff\xff", b"\xcf" + be("Q", 1),
        b"\xcf" + be("Q", 2**53 - 1), b"\xcf" + be("Q", 2**53), b"\xcf" + be("Q", 2**53 + 1),
        b"\xcf" + be("Q", 2**64 - 1), b"\xd0\x80", b"\xd0\xdf", b"\xd1\x80\x00", b"\xd1\xff\xdf",
        b"\xd2" + be("i", -(2**31)), b"\xd2" + be("i", 5), b"\xd3" + be("q", -(2**63)),
        b"\xd3" + be("q", -(2**53)), b"\xd3" + be("q", -(2**53) + 1), b"\xd3" + be("q", -(2**53) - 1),
        b"\xd3" + be("q", 2**63 - 1), b"\xd3" + be("q", 2**53 - 1), b"\xd3" + be("q", 2**53), b"\xd3" + be("q", -1),
    ]
    for f in forms:
        add_decode(f)
    # floats: float32 widening and special values
    for bits in (0, 0x80000000, 0x3F800000, 0x7F800000, 0xFF800000, 0x7FC00000, 0x00000001, 0x7F7FFFFF,
                 0x3DCCCCCD, 0xC2F6E979, 0x00800000, 0x007FFFFF):
        add_decode(b"\xca" + be("I", bits))
    for bits in (0, 1 << 63, 0x3FF0000000000000, 0x7FF0000000000000, 0xFFF0000000000000, 0x7FF8000000000000,
                 1, 0x7FEFFFFFFFFFFFFF, 0x3FB999999999999A, 0x4340000000000000, 0xC340000000000000):
        add_decode(b"\xcb" + be("Q", bits))


def make_decode_strings() -> None:
    for text in ("", "a", "é", "中文", "😀", "a\x00b", "\x7f", " ", "﻿", "\U0010ffff", "x" * 31, "x" * 32,
                 "x" * 255, "x" * 256, "é" * 200, "x" * 65535, "x" * 65536):
        raw = text.encode()
        n = len(raw)
        add_decode(bytes([0xA0 | n]) + raw if n < 32 else b"\xd9" + bytes([n]) + raw if n < 256 else
                   b"\xda" + be("H", n) + raw if n < 65536 else b"\xdb" + be("I", n) + raw)
        add_decode(b"\xdb" + be("I", n) + raw)
        if n < 256:
            add_decode(b"\xd9" + bytes([n]) + raw)
        if n < 65536:
            add_decode(b"\xda" + be("H", n) + raw)
    for n in (0, 1, 31, 255, 256, 65535, 65536):
        raw = bytes(range(256)) * (n // 256 + 1)
        raw = raw[:n]
        add_decode((b"\xc4" + bytes([n]) if n < 256 else b"\xc5" + be("H", n) if n < 65536 else b"\xc6" + be("I", n)) + raw)
        add_decode(b"\xc6" + be("I", n) + raw)
    # invalid UTF-8: lead bytes and following bytes chosen around every boundary of the decoder
    leads = [0xBF, 0xC0, 0xC1, 0xC2, 0xDF, 0xE0, 0xE1, 0xED, 0xF0, 0xF1, 0xF4, 0xF5, 0xFF]
    follow = [0x41, 0x80, 0x8F, 0x90, 0xA0, 0xBF]
    for lead in leads:
        for length in range(1, 5):
            if length == 1:
                combos: list[tuple[int, ...]] = [()]
            else:
                import itertools

                combos = list(itertools.product(follow, repeat=length - 1))
            for combo in combos:
                raw = bytes([lead, *combo])
                add_decode(bytes([0xA0 | len(raw)]) + raw)
    # the error position inside a longer string, and a second error after a first
    for raw in (b"ab\xffcd", b"\xc3\xa9\xc3", b"x" * 40 + b"\xe2\x82", b"\xe2\x82\xac\xf0\x9f\x98", b"\xed\xa0\x80",
                b"\xed\xbf\xbf", b"\xf4\x90\x80\x80", b"\xc0\x80", b"\xe0\x80\x80", b"\xf0\x80\x80\x80"):
        add_decode((bytes([0xA0 | len(raw)]) if len(raw) < 32 else b"\xd9" + bytes([len(raw)])) + raw)


def make_decode_ext() -> None:
    for code in (0, 1, 5, 127, 128 - 1, -1, -2, -128, 100):
        c = code & 0xFF
        for n in (1, 2, 4, 8, 16):
            add_decode(bytes([{1: 0xD4, 2: 0xD5, 4: 0xD6, 8: 0xD7, 16: 0xD8}[n], c]) + bytes(range(1, n + 1)))
        for n in (0, 1, 3, 12, 255):
            add_decode(b"\xc7" + bytes([n, c]) + bytes([7]) * n)
        for n in (0, 3, 300):
            add_decode(b"\xc8" + be("H", n) + bytes([c]) + bytes([9]) * n)
        add_decode(b"\xc9" + be("I", 5) + bytes([c]) + bytes([1, 2, 3, 4, 5]))
        add_decode(b"\xc9" + be("I", 0) + bytes([c]))
    # truncated ext
    add_decode(b"\xd6\x05\x01\x02")
    add_decode(b"\xc7")
    add_decode(b"\xc7\x03")
    add_decode(b"\xc7\x03\x05\x01")
    # timestamps
    ts32 = lambda s: b"\xd6\xff" + be("I", s)  # noqa: E731
    for s in (0, 1, 2**32 - 1):
        add_decode(ts32(s))
    for sec, nsec in ((0, 0), (1, 1), (2**34 - 1, 999999999), (2**34 - 1, 0), (5, 1000000000 - 1), (0, 1 << 29)):
        add_decode(b"\xd7\xff" + be("Q", (nsec << 34) | sec))
    add_decode(b"\xd7\xff" + be("Q", ((1 << 30) - 1) << 34))
    for sec, nsec in ((0, 0), (-1, 999999999), (2**34, 1), (2**63 - 1, 0), (-(2**63), 5), (2**53, 0), (2**53 - 1, 0),
                      (-(2**53), 0), (-(2**53) - 1, 0), (7, 1000000000), (7, 2**32 - 1)):
        add_decode(b"\xc7\x0c\xff" + be("Iq", nsec, sec))
    for n in (0, 1, 2, 3, 5, 7, 9, 11, 13, 16):
        add_decode(b"\xc7" + bytes([n, 0xFF]) + bytes([1]) * n)
    add_decode(b"\xd4\xff\x01")
    add_decode(b"\xd5\xff\x01\x02")
    add_decode(b"\xd8\xff" + bytes(16))
    add_decode(b"\xd6\xff\x00\x00")  # truncated
    add_decode(b"\xc7\x0c\xff" + be("I", 1))


def make_decode_maps() -> None:
    def m(*pairs: bytes) -> bytes:
        return bytes([0x80 | len(pairs) // 2]) + b"".join(pairs)

    s = lambda text: bytes([0xA0 | len(text)]) + text.encode()  # noqa: E731
    for keys in (["1", "2"], ["10", "2", "1"], ["b", "a", "b"], ["__proto__", "constructor", "toString"],
                 ["", "a", ""], ["-1", "01", "1e3", "4294967295", "4294967294", "0"], ["é", "e", "é"]):
        add_decode(m(*[x for i, k in enumerate(keys) for x in (s(k), bytes([i]))]))
    # bytes keys, str/bytes keys with the same text, duplicate bytes keys
    b = lambda data: bytes([0xC4, len(data)]) + data  # noqa: E731
    add_decode(m(b(b"a"), b"\x01", s("a"), b"\x02"))
    add_decode(m(b(b"a"), b"\x01", b(b"a"), b"\x02", b(b""), b"\x03"))
    add_decode(m(b(b"\xff\x00"), b"\x01", b(b"\x00\xff"), b"\x02"))
    # keys that are not allowed, with every value state
    bad_keys = {
        "int": b"\x01", "float": b"\xcb" + be("d", 1.0), "float32": b"\xca" + be("f", 1.0), "nil": b"\xc0",
        "true": b"\xc3", "false": b"\xc2", "list": b"\x90", "list2": b"\x91\x01", "dict": b"\x80",
        "dict2": b"\x81\xa1a\x01", "ext": b"\xd4\x05\x01", "ts": b"\xd6\xff\x00\x00\x00\x01", "big": b"\xcf" + be("Q", 2**64 - 1),
        "neg": b"\xd0\xe0",
    }
    for key in bad_keys.values():
        add_decode(m(key, b"\x01"))  # error after the value
        add_decode(b"\x81" + key)  # incomplete value
        add_decode(b"\x81" + key + b"\xc1")  # format error in the value
        add_decode(b"\x82\xa1a\x01" + key + b"\x01")
        add_decode(b"\x81" + key + b"\x91")  # incomplete container as value
    # the stack error comes before the key error because the value is read first
    add_decode(b"\x81\x01" + b"\x91" * 1030)
    add_decode(b"\x81\xa1a" + b"\x81\xa1a" * 1030)
    # dict inside list inside dict, empty containers, mixed
    add_decode(b"\x82\xa1a\x90\xa1b\x80")
    add_decode(b"\x91\x81\xa1a\x91\x81\xa1b\x90")
    # map32/map16 headers and counts above the limit
    add_decode(b"\xde" + be("H", 0))
    add_decode(b"\xdf" + be("I", 0))
    add_decode(b"\xde" + be("H", 3))
    add_decode(b"\xdf" + be("I", 2**32 - 1))
    add_decode(b"\xdf" + be("I", 3) + b"\x01")
    for total in range(0, 12):
        add_decode(b"\xde" + be("H", total) + b"\xa1a\x01" * 3)  # map length against len(data)//2
    for total in range(0, 12):
        add_decode(b"\xdc" + be("H", total) + b"\x01" * 4)
        add_decode(b"\xdd" + be("I", total) + b"\x01" * 4)
    add_decode(b"\xdd" + be("I", 2**32 - 1))
    add_decode(b"\xdd" + be("I", 2**32 - 1) + b"\x01" * 10)
    add_decode(b"\xdc" + be("H", 65535))
    # a str/bin/ext length above len(data) is "incomplete", never "exceeds max_*_len"
    for header in (b"\xdb" + be("I", 2**32 - 1), b"\xc6" + be("I", 2**32 - 1), b"\xc9" + be("I", 2**32 - 1) + b"\x05",
                   b"\xda" + be("H", 65535), b"\xc5" + be("H", 65535), b"\xc8" + be("H", 65535) + b"\x05"):
        add_decode(header)
        add_decode(header + b"abc")


def make_decode_nesting() -> None:
    for depth in (1, 2, 1022, 1023, 1024, 1025, 1026, 1100):
        add_decode(b"\x91" * depth + b"\xc0")  # depth arrays around nil
        add_decode(b"\x91" * depth + b"\x90")  # ... around an empty array
        add_decode(b"\x91" * depth)  # truncated
        add_decode(b"\x91" * depth + b"\xc1")
        add_decode(b"\x81\xa1a" * depth + b"\xc0")
        add_decode(b"\x81\xa1a" * depth + b"\x80")
        add_decode((b"\x91\x81\xa1a") * (depth // 2) + b"\xc0")
        add_decode(b"\x91" * depth + b"\xc0" + b"\x00")  # extra data
        add_decode(b"\x92" * depth)
    add_decode(b"\xdc" + be("H", 1) + b"\xdc" + be("H", 1) + b"\xc0")
    # the depth check comes before the length check
    add_decode(b"\x91" * 1024 + b"\xdd" + be("I", 2**32 - 1))
    add_decode(b"\x91" * 1025 + b"\xdd" + be("I", 2**32 - 1))


def make_decode_prefixes() -> None:
    value = {"a": [1, -1, 2**40, -(2**40), 1.5, "é", b"\x00\x01", None, True, False, {"k": [[], {}]}],
             "bb": ExtType(3, b"xyz"), "c": Timestamp(1, 2), "d": "x" * 40, "e": 2**64 - 1, "f": -(2**63)}
    data = msgpack.packb(value, use_bin_type=True)
    for n in range(len(data) + 1):
        add_decode(data[:n])
    add_decode(data + b"\x00")
    add_decode(data + data)
    add_decode(data + b"\xc1")


def make_decode_random() -> None:
    rng = random.Random(20261202)

    def rnd(depth: int) -> Any:
        k = rng.randrange(14 if depth < 4 else 10)
        if k == 0:
            return None
        if k == 1:
            return rng.random() < 0.5
        if k == 2:
            return rng.choice([0, 1, 127, 128, 255, 256, 65535, 65536, 2**32 - 1, 2**32, 2**53 - 1, 2**53, 2**64 - 1,
                               -1, -32, -33, -128, -129, -32768, -32769, -(2**31), -(2**31) - 1, -(2**53), -(2**63)])
        if k == 3:
            return rng.randrange(-(2**63), 2**64)
        if k == 4:
            return rng.choice([0.0, -0.0, 1.0, -1.0, 0.1, 1e300, 5e-324, float("inf"), float("-inf"), 3.0, 2.0**53, 1e-7])
        if k == 5:
            return rng.uniform(-1e6, 1e6)
        if k == 6:
            return "".join(rng.choice("abcxyzé中😀 \x00\n\"\\") for _ in range(rng.choice([0, 1, 5, 31, 32, 40, 300])))
        if k == 7:
            return bytes(rng.randrange(256) for _ in range(rng.choice([0, 1, 5, 255, 256, 300])))
        if k == 8:
            return ExtType(rng.choice([0, 7, 127]), bytes(rng.randrange(256) for _ in range(rng.choice([0, 1, 2, 3, 4, 8, 16, 20]))))
        if k == 9:
            return Timestamp(rng.choice([0, 1, 2**32 - 1, 2**34, -5, 2**40, 2**62]), rng.choice([0, 1, 999999999]))
        if k in (10, 11):
            return [rnd(depth + 1) for _ in range(rng.choice([0, 1, 2, 3, 15, 16, 17]))]
        return {rng.choice(["a", "b", "1", "10", "2", "", "é", "key" + str(i)]) if rng.random() < 0.8 else bytes([i]):
                rnd(depth + 1) for i in range(rng.choice([0, 1, 2, 3, 15, 16, 17]))}

    for _ in range(160):
        value = rnd(0)
        data = msgpack.packb(value, use_bin_type=True)
        # the packed form and the form of "float 32 / non canonical integer" inputs both decode
        add_decode(data, repack=True)
        encode.append({"in": typed(value), "out": data.hex() if len(data) <= 120 else {"len": len(data), "sha": sha(data)}})


def make_encode() -> None:
    ints = [0, 1, 127, 128, 255, 256, 65535, 65536, 2**32 - 1, 2**32, 2**53 - 1, 2**53, 2**53 + 1, 2**63 - 1, 2**63,
            2**64 - 1, 2**64, 2**64 + 1, -1, -31, -32, -33, -127, -128, -129, -32767, -32768, -32769, -(2**31 - 1),
            -(2**31), -(2**31) - 1, -(2**53) + 1, -(2**53), -(2**53) - 1, -(2**63) + 1, -(2**63), -(2**63) - 1]
    for v in ints:
        add_encode({"t": "int", "v": str(v)})
    for t in (True, False):
        add_encode({"t": "bool", "v": t})
    add_encode({"t": "nil"})
    for bits in (0, 1 << 63, 0x3FF0000000000000, 0x7FF0000000000000, 0xFFF0000000000000, 0x7FF8000000000000,
                 1, 0x7FEFFFFFFFFFFFFF, 0x3FB999999999999A, 0x4340000000000000, 0x3FF8000000000000, 0x4008000000000000):
        add_encode({"t": "float", "v": f"{bits:016x}"})
    for text in ("", "a", "é", "中", "😀", "\x00", "a\x00b", " ", "x" * 31, "x" * 32, "x" * 255, "x" * 256, "é" * 127,
                 "é" * 128, "x" * 65535, "x" * 65536, "中" * 21845, "中" * 21846):
        add_encode({"t": "str", "v": text})
    for cp in ([0xD800], [0xDFFF], [0x61, 0xD800, 0x62], [0xD800, 0xD801], [0xDC00, 0xDC01, 0xDC02], [0x1F600, 0xDBFF],
               [0x61, 0x1F600, 0xDC00, 0x62]):
        add_encode({"t": "str", "cp": cp})
    for n in (0, 1, 255, 256, 65535, 65536):
        add_encode({"t": "bin", "v": "ab", "n": n})
    for n in (0, 1, 2, 3, 4, 5, 8, 9, 16, 17, 255, 256, 65535, 65536):
        for code in (0, 5, 127):
            add_encode({"t": "ext", "code": code, "v": "07", "n": n})
    for s, n in ((0, 0), (1, 0), (2**32 - 1, 0), (2**32, 0), (0, 1), (1, 999999999), (2**34 - 1, 999999999),
                 (2**34, 0), (2**34, 1), (-1, 0), (-1, 999999999), (2**63 - 1, 0), (-(2**63), 0), (2**53, 5), (2**63, 0), (2**70, 0), (-(2**63) - 1, 0)):
        add_encode({"t": "ts", "s": str(s), "n": n})
    for n in (0, 1, 15, 16, 17, 65535, 65536):
        add_encode({"t": "list", "v": [{"t": "int", "v": "1"}], "n": n})
    for n in (0, 1, 15, 16, 17, 65535, 65536):
        add_encode({"t": "dict", "gen": n})
    # dict order, keys of other types, equal-looking keys, nesting
    i = lambda v: {"t": "int", "v": str(v)}  # noqa: E731
    s = lambda v: {"t": "str", "v": v}  # noqa: E731
    add_encode({"t": "dict", "v": [[s("10"), i(1)], [s("2"), i(2)], [s("1"), i(3)], [s("b"), i(4)], [s("a"), i(5)]]})
    add_encode({"t": "dict", "v": [[i(1), i(2)], [i(-1), i(3)], [{"t": "bin", "v": "00"}, i(4)], [{"t": "nil"}, i(5)]]})
    add_encode({"t": "dict", "v": [[{"t": "float", "v": "3ff8000000000000"}, i(1)], [{"t": "bool", "v": True}, i(2)]]})
    add_encode({"t": "dict", "v": [[s("__proto__"), i(1)], [s("constructor"), i(2)]]})
    add_encode({"t": "list", "v": [{"t": "list", "v": []}, {"t": "dict", "v": []}, {"t": "bin", "v": ""}, s("")]})
    for depth in (1, 2, 1020, 1021, 1022, 1023, 1024, 1025, 1026, 1100):
        add_encode({"t": "list", "nest": depth})
        add_encode({"t": "dict", "nest": depth})
    for name in ("set", "complex", "object"):
        add_encode({"t": "unsupported", "name": name})
        add_encode({"t": "list", "v": [{"t": "unsupported", "name": name}]})


ctors: list[dict[str, Any]] = []


def add_ctor(name: str, *args: Any) -> None:
    case: dict[str, Any] = {"c": name, "a": [typed(a) for a in args]}
    try:
        case["ok"] = typed({"ExtType": ExtType, "Timestamp": Timestamp}[name](*args))
    except BaseException as ex:  # noqa: BLE001
        case["err"] = error(ex)
    ctors.append(case)


def make_ctors() -> None:
    for args in ((0, b""), (127, b"ab"), (128, b""), (-1, b""), (-128, b"x"), ("a", b""), (1.5, b""), (None, b""),
                 (1, "x"), (1, None), (1, 5), (5, b"\x00" * 20)):
        add_ctor("ExtType", *args)
    for args in ((0, 0), (1,), (1, 999999999), (1, 10**9), (1, -1), (1.5, 0), (1, 1.5), ("a", 0), (0, "a"), (2**70, 0),
                 (-(2**70), 5), (2**63, 0), (-(2**63) - 1, 0)):
        add_ctor("Timestamp", *args)


def make_classes() -> dict[str, Any]:
    names = ("UnpackException", "BufferFull", "OutOfData", "FormatError", "StackError", "ExtraData")
    return {n: [c.__name__ for c in getattr(msgpack.exceptions, n).__mro__ if c is not object] for n in names}


def main() -> None:
    deterministic()
    sys.setrecursionlimit(20000)
    make_decode_headers()
    make_decode_strings()
    make_decode_ext()
    make_decode_maps()
    make_decode_nesting()
    make_decode_prefixes()
    make_decode_random()
    make_encode()
    make_ctors()
    OUT.mkdir(parents=True, exist_ok=True)
    text = json.dumps({"version": list(msgpack.version), "classes": make_classes(), "decode": decode, "encode": encode, "ctors": ctors},
                      separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    (OUT / "cases.json").write_text(text + "\n", encoding="utf-8")
    write_manifest(OUT, source="Synthetic samples made by this script with formulas and seeded random numbers",
                   license="AGPL-3.0-only", extra={"msgpack": ".".join(map(str, msgpack.version))})
    total = sum(p.stat().st_size for p in OUT.iterdir())
    print(f"{len(decode)} decode cases, {len(encode)} encode cases, {total} bytes")


if __name__ == "__main__":
    main()
