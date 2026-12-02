# SPDX-License-Identifier: AGPL-3.0-only
"""PNG files with image data before the header, as Pillow 13.0.0 reads them.

    tools/oracle/run.sh python tools/oracle/gen_png_order.py

The rules are in tests/fixtures/imageformats/rules_png_order.json. Every file is made here from chunks.
Writes tests/fixtures/imageformats_open/png_order.json, with the files as hexadecimal text.
"""
from __future__ import annotations

import hashlib
import io
import re
import struct
import warnings
import zlib
from typing import Any, Callable

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json
from PIL import Image

MAGIC = b"\x89PNG\r\n\x1a\n"
WIDTH, HEIGHT = 5, 3


def chunk(name: bytes, data: bytes = b"", *, length: int | None = None, crc: int | None = None) -> bytes:
    value = zlib.crc32(name + data) if crc is None else crc
    return struct.pack(">I", len(data) if length is None else length) + name + data + struct.pack(">I", value)


def header(depth: int = 8, color: int = 2) -> bytes:
    return chunk(b"IHDR", struct.pack(">IIBBBBB", WIDTH, HEIGHT, depth, color, 0, 0, 0))


def pixels(seed: int) -> bytes:
    rows = [bytes((seed + 7 * x + 31 * y) % 256 for x in range(WIDTH * 3)) for y in range(HEIGHT)]
    return zlib.compress(b"".join(b"\0" + row for row in rows))


def fctl(number: int) -> bytes:
    return chunk(b"fcTL", struct.pack(">IIIIIHHBB", number, WIDTH, HEIGHT, 0, 0, 1, 10, 0, 0))


IHDR, IEND = header(), chunk(b"IEND")
ONE, TWO = pixels(1), pixels(90)
ACTL = chunk(b"acTL", struct.pack(">II", 1, 0))
FILES: dict[str, list[bytes]] = {
    "normal": [IHDR, chunk(b"IDAT", ONE), IEND],
    "idat_ihdr_iend": [chunk(b"IDAT", ONE), IHDR, IEND],
    "idat_ihdr_idat_same": [chunk(b"IDAT", ONE), IHDR, chunk(b"IDAT", ONE), IEND],
    "idat_ihdr_idat_other": [chunk(b"IDAT", TWO), IHDR, chunk(b"IDAT", ONE), IEND],
    "idat_idat_ihdr_idat": [chunk(b"IDAT", TWO), chunk(b"IDAT", TWO), IHDR, chunk(b"IDAT", ONE), IEND],
    "empty_idat_first": [chunk(b"IDAT"), IHDR, chunk(b"IDAT", ONE), IEND],
    "wrong_crc_first": [chunk(b"IDAT", TWO, crc=1), IHDR, chunk(b"IDAT", ONE), IEND],
    "too_long_first": [chunk(b"IDAT", TWO, length=100000), IHDR, chunk(b"IDAT", ONE), IEND],
    "idat_only": [chunk(b"IDAT", ONE)],
    "idat_iend": [chunk(b"IDAT", ONE), IEND],
    "unknown_mode": [header(3, 2), chunk(b"IDAT", ONE), IEND],
    "unknown_mode_twice": [header(3, 2), chunk(b"IDAT", TWO), IHDR, chunk(b"IDAT", ONE), IEND],
    "two_headers_second_unknown": [IHDR, header(3, 2), chunk(b"IDAT", ONE), IEND],
    "actl_idat_ihdr_idat": [ACTL, chunk(b"IDAT", TWO), IHDR, chunk(b"IDAT", ONE), IEND],
    "actl_idat_ihdr_fctl_idat": [ACTL, chunk(b"IDAT", TWO), IHDR, fctl(0), chunk(b"IDAT", ONE), IEND],
    "idat_ihdr_actl_fctl_idat": [chunk(b"IDAT", TWO), IHDR, ACTL, fctl(0), chunk(b"IDAT", ONE), IEND],
    "fdat_first": [chunk(b"fdAT", struct.pack(">I", 0) + TWO), IHDR, chunk(b"IDAT", ONE), IEND],
    "fctl_first": [fctl(0), IHDR, chunk(b"IDAT", ONE), IEND],
    "unknown_mode_fctl_fdat": [
        header(3, 2), ACTL, fctl(0), chunk(b"fdAT", struct.pack(">I", 1) + TWO), IHDR, chunk(b"IDAT", ONE), IEND,
    ],
    "unknown_mode_fctl_fdat_padded": [
        header(3, 2), ACTL, fctl(0),
        # Pillow has already read 4 bytes when it reads the whole length again, so the CRC is 4 bytes later.
        chunk(b"fdAT", struct.pack(">I", 1) + TWO, crc=0x41424344), bytes(4), IHDR, chunk(b"IDAT", ONE), IEND,
    ],
}


def skewed_fdat() -> bytes:
    """An fdAT chunk whose CRC is correct where Pillow reads it after the AttributeError: 4 bytes later."""
    data = struct.pack(">I", 1) + TWO
    tail = b"abcd"
    read = data[4:] + tail
    body = struct.pack(">I", len(data)) + b"fdAT" + data + tail
    return body + struct.pack(">I", zlib.crc32(b"fdAT" + read))


FILES["unknown_mode_fctl_fdat_skewed_crc"] = [
    header(3, 2), ACTL, fctl(0), skewed_fdat(), IHDR, chunk(b"IDAT", ONE), IEND,
]


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:24]


def attempt(call: Callable[[], Any]) -> Any:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        try:
            return call()
        except Exception as exc:  # noqa: BLE001 - the error itself is the reference
            name = "struct.error" if isinstance(exc, struct.error) else type(exc).__name__
            return {"error": [name, re.sub(r" at 0x[0-9a-f]+", "", str(exc))]}


def opened(data: bytes) -> Image.Image:
    return Image.open(io.BytesIO(data))


def info_of(im: Image.Image) -> dict[str, Any]:
    return {
        str(key): list(value) if isinstance(value, tuple) else value
        for key, value in sorted(im.info.items(), key=lambda item: str(item[0]))
    }


def describe_open(data: bytes) -> Any:
    im = opened(data)
    return {
        "format": im.format, "mode": im.mode, "size": list(im.size), "info": info_of(im),
        "frames": [im.n_frames, im.is_animated],
    }


def describe_load(data: bytes) -> Any:
    im = opened(data)
    im.load()
    return [im.mode, im.width, im.height, digest(np.array(im).tobytes()), info_of(im)]


def main() -> None:
    deterministic()
    cases = []
    for name, chunks in FILES.items():
        data = MAGIC + b"".join(chunks)
        cases.append({
            "name": name,
            "file": data.hex(),
            "open": attempt(lambda: describe_open(data)),
            "load": attempt(lambda: describe_load(data)),
            "verify": attempt(lambda: opened(data).verify()),
        })
    save_json(FIXTURES / "imageformats_open" / "png_order.json", cases)
    print(len(cases), "cases")


main()
