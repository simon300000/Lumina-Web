# SPDX-License-Identifier: AGPL-3.0-only
"""Generate reference results for ``web/src/lib/zlib.ts``.

Run with ``tools/oracle/run.sh python tools/oracle/gen_lib_zlib.py``. All inputs are made here. Only the tested
call is inside ``try``.

* ``zlib``: ``d = zlib.decompressobj(); d.decompress(data, max_length)``, as in core/color_replay_scope.py.
* ``gzip``: ``gzip.GzipFile(fileobj=BytesIO(data)).read(limit)``, as in api/editor_project.py.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import struct
import zlib
from io import BytesIO
from typing import Any

from oracle_common import FIXTURES, deterministic, save_json

TEXT = b"Lumina color edit scope " * 3
LARGE = bytes(range(256)) * 160 + b"end"  # 40963 bytes: more than one 32 KiB window


def compressed(data: bytes, level: int = 6, wbits: int = 15, strategy: int = zlib.Z_DEFAULT_STRATEGY) -> bytes:
    compressor = zlib.compressobj(level, zlib.DEFLATED, wbits, 9, strategy)
    return compressor.compress(data) + compressor.flush()


def with_dictionary(data: bytes) -> bytes:
    compressor = zlib.compressobj(zdict=b"Lumina")
    return compressor.compress(data) + compressor.flush()


def header(cmf: int, flg: int) -> bytes:
    """A header with a valid check value for any CMF and FLG bits."""
    flg = (flg & 0xE0) | (31 - ((cmf * 256 + (flg & 0xE0)) % 31)) % 31
    return bytes([cmf, flg])


def raw(data: bytes, level: int = 6) -> bytes:
    return compressed(data, level, -15)


def adler(data: bytes) -> bytes:
    return struct.pack(">I", zlib.adler32(data))


def zlib_inputs() -> list[tuple[str, bytes, int]]:
    good = compressed(TEXT)
    large = compressed(LARGE)
    fixed = compressed(TEXT, strategy=zlib.Z_FIXED)
    stored = compressed(TEXT, level=0)
    body = raw(TEXT)
    # A raw block that ends after the data, then a broken block.
    damaged_after = raw(TEXT)[:-1] + bytes([raw(TEXT)[-1] & 0xFE]) + b"\xff\xff\xff"
    cases = [
        ("empty", b"", 10), ("one byte", good[:1], 10), ("header only", good[:2], 10),
        ("good", good, len(TEXT) + 1), ("good, exact size", good, len(TEXT)), ("good, one byte short", good, len(TEXT) - 1),
        ("good, half", good, len(TEXT) // 2), ("good, no limit", good, 0), ("large", large, len(LARGE) + 1),
        ("large, exact size", large, len(LARGE)), ("large, 40000", large, 40000), ("fixed codes", fixed, len(TEXT) + 1),
        ("stored", stored, len(TEXT) + 1), ("stored, half", stored, len(TEXT) // 2), ("level 9", compressed(LARGE, 9), len(LARGE) + 1),
        ("window 9 bits", compressed(TEXT, wbits=9), len(TEXT) + 1), ("window 8 bits header", header(0x08, 0) + body + adler(TEXT), len(TEXT) + 1),
        ("extra data", good + b"tail", len(TEXT) + 1), ("extra data, exact size", good + b"tail", len(TEXT)),
        ("truncated in data", good[:10], len(TEXT) + 1), ("truncated in checksum", good[:-2], len(TEXT) + 1),
        ("no checksum", good[:-4], len(TEXT) + 1), ("wrong checksum", good[:-1] + bytes([good[-1] ^ 1]), len(TEXT) + 1),
        ("wrong checksum, exact size", good[:-1] + bytes([good[-1] ^ 1]), len(TEXT)),
        ("wrong checksum, short", good[:-1] + bytes([good[-1] ^ 1]), len(TEXT) - 1),
        ("bad header check", bytes([0x78, 0x9D]) + good[2:], 100), ("method 7", header(0x77, 0) + body + adler(TEXT), 100),
        ("window 16 bits", header(0x88, 0) + body + adler(TEXT), 100), ("preset dictionary", with_dictionary(TEXT), 100),
        ("preset dictionary flag only", header(0x78, 0x20) + b"\x00\x00\x00\x01" + body, 100),
        ("bad block type", header(0x78, 0) + b"\x07", 100), ("damaged after the data", header(0x78, 0) + damaged_after, len(TEXT) + 1),
        ("damaged after the data, exact size", header(0x78, 0) + damaged_after, len(TEXT)),
        ("damaged after the data, short", header(0x78, 0) + damaged_after, len(TEXT) - 1),
        ("invalid stored lengths", header(0x78, 0) + b"\x01\x05\x00\x00\x00abcde", 100),
        ("distance too far back", header(0x78, 0) + bytes.fromhex("7300020000"), 100),
        ("two streams", good + good, 2 * len(TEXT) + 1),
    ]
    return cases


def gzip_member(data: bytes, mtime: int = 0, **header_fields: bytes) -> bytes:
    flags = 0
    extra = b""
    if "extra" in header_fields:
        flags |= 4
        extra += struct.pack("<H", len(header_fields["extra"])) + header_fields["extra"]
    if "name" in header_fields:
        flags |= 8
        extra += header_fields["name"] + b"\x00"
    if "comment" in header_fields:
        flags |= 16
        extra += header_fields["comment"] + b"\x00"
    if "hcrc" in header_fields:
        flags |= 2
        extra += header_fields["hcrc"]
    start = b"\x1f\x8b\x08" + bytes([flags]) + struct.pack("<I", mtime) + b"\x00\xff"
    return start + extra + raw(data) + struct.pack("<II", zlib.crc32(data), len(data) & 0xFFFFFFFF)


def gzip_inputs() -> list[tuple[str, bytes, int]]:
    good = gzip.compress(TEXT, mtime=0)
    limit = 1000
    member = gzip_member(TEXT)
    return [
        ("empty", b"", limit), ("good", good, limit), ("good, limit is the size", good, len(TEXT)),
        ("good, limit one below", good, len(TEXT) - 1), ("large", gzip.compress(LARGE, mtime=0), 50_000),
        ("large, small limit", gzip.compress(LARGE, mtime=0), 10_000), ("empty member", gzip.compress(b"", mtime=0), limit),
        ("two members", member + gzip_member(b"second"), limit), ("zero padding", good + b"\x00" * 7, limit),
        ("padding then member", good + b"\x00\x00" + gzip_member(b"more"), limit),
        ("all header fields", gzip_member(TEXT, extra=b"xy", name=b"a.json", comment=b"c", hcrc=b"\x00\x00"), limit),
        ("not gzip", b"PK\x03\x04", limit), ("one byte", b"\x1f", limit), ("extra byte after member", good + b"\x01", limit),
        ("garbage after member", good + b"\x1f\x8bxx", limit), ("method 7", b"\x1f\x8b\x07" + good[3:], limit),
        ("truncated header", good[:6], limit), ("truncated name", gzip_member(TEXT, name=b"abc")[:12], limit),
        ("truncated data", good[:20], limit), ("truncated trailer", good[:-3], limit), ("no trailer", good[:-8], limit),
        ("wrong CRC", good[:-8] + b"\x00\x00\x00\x00" + good[-4:], limit),
        ("wrong length", good[:-4] + struct.pack("<I", len(TEXT) + 1), limit),
        ("wrong CRC, limit reached first", good[:-8] + b"\x00\x00\x00\x00" + good[-4:], len(TEXT) - 1),
        ("damaged deflate", good[:10] + b"\xff" + good[11:], limit), ("second member damaged", member + b"\x1f\x8b\x08\x00", limit),
    ]


def run_zlib(data: bytes, max_length: int) -> dict[str, Any]:
    decoder = zlib.decompressobj()
    try:
        output = decoder.decompress(data, max_length)
    except zlib.error as exc:
        return {"error": "zlib.error", "message": str(exc)}
    return {"output": output.hex(), "eof": decoder.eof, "unused": decoder.unused_data.hex()}


def run_gzip(data: bytes, limit: int) -> dict[str, Any]:
    try:
        with gzip.GzipFile(fileobj=BytesIO(data)) as compressed_file:
            output = compressed_file.read(limit)
    except (OSError, EOFError, zlib.error) as exc:
        name = "zlib.error" if isinstance(exc, zlib.error) else type(exc).__name__
        return {"error": name, "message": str(exc)}
    return {"size": len(output), "sha256": hashlib.sha256(output).hexdigest()}


def main() -> None:
    deterministic()
    result = {
        "zlib": [{"name": name, "input": data.hex(), "max_length": length, **run_zlib(data, length)}
                 for name, data, length in zlib_inputs()],
        "gzip": [{"name": name, "input": data.hex(), "limit": limit, **run_gzip(data, limit)}
                 for name, data, limit in gzip_inputs()],
    }
    save_json(FIXTURES / "lib" / "zlib.json", result)
    print(json.dumps({
        kind: {case["name"]: case.get("message", case.get("eof", case.get("size"))) for case in cases}
        for kind, cases in result.items()
    }, indent=1))


if __name__ == "__main__":
    main()
