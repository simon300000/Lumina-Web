# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/pillow_*.ts, from Pillow 13.0.0.

    tools/oracle/run.sh python tools/oracle/gen_numerics_image.py

Every sample is synthetic. Writes tests/fixtures/numerics/image/:
  files.npz      encoded files, one uint8 array per case
  decode.json    what Pillow does with each file, and with damaged copies of some files
  arrays.npz     input pixels and small expected results of the image operations
  ops.json       the operations, their arguments and SHA-256 digests of the results
Digests cover the pixels as `numpy.array(image)` returns them, as little-endian bytes.
"""
from __future__ import annotations

import hashlib
import io
import math
import re
import struct
import warnings
import zlib
from typing import Any, Callable

import cv2
import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
from PIL import Image, ImageDraw, ImageFont, ImageOps, TiffImagePlugin

OUT = FIXTURES / "numerics" / "image"
rng = np.random.default_rng(20261202)
files: dict[str, np.ndarray] = {}
decode: list[dict[str, Any]] = []


# ------------------------------------------------------------------ expected

def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:24]


def pixels(im: Image.Image) -> str:
    array = np.array(im)
    if array.dtype == bool:
        array = array.astype(np.uint8) * 255
    if array.dtype.byteorder == ">":
        array = array.astype(array.dtype.newbyteorder("<"))
    return digest(array.tobytes())


def describe(im: Image.Image) -> list[Any]:
    return [im.mode, im.width, im.height, pixels(im)]


def plain(value: Any) -> Any:
    if isinstance(value, bytes):
        return {"bytes": len(value), "sha256": digest(value)}
    if isinstance(value, (tuple, list)):
        return [plain(v) for v in value]
    if isinstance(value, dict):
        return {"dict": sorted(map(str, value))}
    if isinstance(value, (int, float, str)) or value is None:
        return str(value) if isinstance(value, str) else value
    return float(value)  # IFDRational


def info_of(im: Image.Image) -> dict[str, Any]:
    return {str(k): plain(v) for k, v in sorted(im.info.items(), key=lambda kv: str(kv[0]))}


def attempt(call: Callable[[], Any]) -> Any:
    """The result of call(), or the exception's type and message."""
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        try:
            return call()
        except Exception as exc:  # noqa: BLE001 - the error itself is the reference
            name = "struct.error" if isinstance(exc, struct.error) else type(exc).__name__
            return {"error": [name, re.sub(r" at 0x[0-9a-f]+", "", str(exc))]}


def opened(data: bytes) -> Image.Image:
    return Image.open(io.BytesIO(data))


def resave(data: bytes) -> Any:
    buffer = io.BytesIO()
    opened(data).save(buffer, format="PNG")
    again = opened(buffer.getvalue())
    again.load()
    return [*describe(again), info_of(again)]


def expect_open(data: bytes) -> Any:
    im = opened(data)
    out = {"format": im.format, "mode": im.mode, "size": list(im.size), "info": info_of(im)}
    if im.format in ("PNG", "WEBP", "MPO"):
        out["frames"] = [im.n_frames, im.is_animated]
    return out


def expect_convert(data: bytes, mode: str) -> Any:
    im = opened(data).convert(mode)
    return [*describe(im), plain(im.info.get("transparency"))]


def expect_crop(data: bytes) -> Any:
    im = opened(data)
    w, h = im.size
    buffer = io.BytesIO()
    im.crop((w // 4, h // 4, w - w // 4, h + 2)).save(buffer, format="PNG")
    return [*describe(opened(buffer.getvalue()))]


def expect_transpose(data: bytes) -> Any:
    im = ImageOps.exif_transpose(opened(data))
    return [*describe(im), im.getexif().get(274)]


def add(name: str, data: bytes, *, full: bool = True) -> bytes:
    assert name not in files, name
    files[name] = np.frombuffer(data, np.uint8)
    case: dict[str, Any] = {"file": name, "open": attempt(lambda: expect_open(data))}
    case["load"] = attempt(lambda: describe_loaded(data))
    case["verify"] = attempt(lambda: opened(data).verify())
    if full:
        for mode in ("RGB", "RGBA", "L"):
            case[mode] = attempt(lambda mode=mode: expect_convert(data, mode))
        case["transpose"] = attempt(lambda: expect_transpose(data))
        case["png"] = attempt(lambda: resave(data))
        case["crop"] = attempt(lambda: expect_crop(data))
    decode.append(case)
    return data


def describe_loaded(data: bytes) -> Any:
    im = opened(data)
    im.load()
    return [*describe(im), info_of(im)]


def damage(name: str, count: int = 10) -> None:
    """Expected results for truncated and changed copies, which the test rebuilds."""
    data = files[name].tobytes()
    cuts = {1, 7, 8, 12, 20, 30, 40, len(data) // 2, len(data) - 1, len(data) - 2, len(data) - 5, len(data) - 13}
    cuts |= set(rng.integers(1, len(data), 6).tolist())
    cases = []
    for cut in sorted(c for c in cuts if 0 < c < len(data)):
        cases.append(({"cut": cut}, data[:cut]))
    for _ in range(count):
        at = int(rng.integers(0, len(data)))
        value = data[at] ^ int(rng.integers(1, 256))
        cases.append(({"at": at, "value": value}, data[:at] + bytes([value]) + data[at + 1:]))
    for change, broken in cases:
        decode.append({
            "file": name, **change,
            "open": attempt(lambda broken=broken: expect_open(broken)["size"]),
            "load": attempt(lambda broken=broken: describe_loaded(broken)[:4]),
            "verify": attempt(lambda broken=broken: opened(broken).verify()),
        })


# ------------------------------------------------------------------- samples

def photo(h: int, w: int, channels: int = 3) -> np.ndarray:
    """Gradients, edges and noise, so that lossy codecs use every path."""
    y, x = np.mgrid[0:h, 0:w].astype(np.float64)
    base = np.stack([
        127 + 120 * np.sin(x / 5 + c) * np.cos(y / (4 + c)) + 60 * ((x + 2 * y) % 17 > 8)
        for c in range(channels)
    ], axis=-1)
    noisy = base + rng.normal(0, 12, base.shape)
    return np.clip(noisy, 0, 255).astype(np.uint8)


def noise(shape: tuple[int, ...], high: int = 256, dtype: Any = np.uint8) -> np.ndarray:
    return rng.integers(0, high, shape, dtype=dtype)


def encoded(im: Image.Image, fmt: str, **params: Any) -> bytes:
    buffer = io.BytesIO()
    im.save(buffer, format=fmt, **params)
    return buffer.getvalue()


def exif_bytes(orientation: int, endian: str = "<", prefix: bytes = b"", kind: int = 3) -> bytes:
    head = (b"II*\0" if endian == "<" else b"MM\0*") + struct.pack(endian + "L", 8)
    value = struct.pack(endian + "HH", orientation, 0) if kind == 3 else struct.pack(endian + "L", orientation)
    entries = [
        struct.pack(endian + "HHL", 0x0112, kind, 1) + value,
        struct.pack(endian + "HHLL", 0x011A, 5, 1, 50),
        struct.pack(endian + "HHLHH", 0x0128, 3, 1, 3, 0),
    ]
    body = struct.pack(endian + "H", len(entries)) + b"".join(entries) + struct.pack(endian + "L", 0)
    return prefix + head + body + struct.pack(endian + "LL", 300, 7)


# ----------------------------------------------------------------------- PNG

def chunk(name: bytes, data: bytes) -> bytes:
    return struct.pack(">L", len(data)) + name + data + struct.pack(">L", zlib.crc32(name + data))


ADAM7 = [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
PNG_SIG = b"\x89PNG\r\n\x1a\n"


def pack_rows(samples: np.ndarray, depth: int, filters: bool) -> bytes:
    """Packs (h, w, channels) samples, using every PNG filter in turn."""
    h, w, ch = samples.shape
    if h == 0 or w == 0:
        return b""
    flat = samples.reshape(h, w * ch)
    if depth == 16:
        rows = flat.astype(">u2").view(np.uint8).reshape(h, -1)
    elif depth == 8:
        rows = flat.astype(np.uint8)
    else:
        bits = (flat[..., None] >> np.arange(depth - 1, -1, -1)) & 1
        rows = np.packbits(bits.astype(np.uint8).reshape(h, -1), axis=1)
    bpp = max(1, depth * ch // 8)
    out = bytearray()
    prior = np.zeros(rows.shape[1], np.int64)
    for i, row in enumerate(rows.astype(np.int64)):
        kind = (i + 1) % 5 if filters else 0
        left = np.concatenate([np.zeros(bpp, np.int64), row[:-bpp]]) if bpp < len(row) else np.zeros_like(row)
        corner = np.concatenate([np.zeros(bpp, np.int64), prior[:-bpp]]) if bpp < len(row) else np.zeros_like(row)
        if kind == 4:
            p = left + prior - corner
            pa, pb, pc = abs(p - left), abs(p - prior), abs(p - corner)
            predictor = np.where((pa <= pb) & (pa <= pc), left, np.where(pb <= pc, prior, corner))
        else:
            predictor = [0 * row, left, prior, (left + prior) // 2][kind]
        out += bytes([kind]) + ((row - predictor) & 255).astype(np.uint8).tobytes()
        prior = row
    return bytes(out)


def png(samples: np.ndarray, depth: int, color: int, *, interlace: bool = False, before: bytes = b"",
        after: bytes = b"", idat_size: int = 0, filters: bool = True) -> bytes:
    h, w = samples.shape[:2]
    samples = samples.reshape(h, w, -1)
    if interlace:
        raw = b"".join(pack_rows(samples[y::dy, x::dx], depth, filters) for x, y, dx, dy in ADAM7)
    else:
        raw = pack_rows(samples, depth, filters)
    data = zlib.compress(raw)
    size = idat_size or len(data)
    idat = b"".join(chunk(b"IDAT", data[i:i + size]) for i in range(0, len(data), size))
    header = struct.pack(">LLBBBBB", w, h, depth, color, 0, 0, int(interlace))
    return PNG_SIG + chunk(b"IHDR", header) + before + idat + after + chunk(b"IEND", b"")


def make_png() -> None:
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
    palette = chunk(b"PLTE", noise((256, 3)).tobytes())
    for color, depths in {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}.items():
        for depth in depths:
            for interlace in (False, True):
                h, w = (13, 19) if interlace else (9, 21)
                samples = noise((h, w, channels[color]), 1 << depth, np.int64)
                before = chunk(b"PLTE", noise((1 << depth, 3)).tobytes()) if color == 3 else b""
                add(f"png_c{color}_d{depth}{'_i' if interlace else ''}", png(
                    samples, depth, color, interlace=interlace, before=before, idat_size=97,
                ))
    for size in [(1, 1), (1, 7), (5, 1), (2, 3)]:
        add(f"png_small_{size[0]}x{size[1]}", png(noise((*size, 4)), 8, 6, interlace=True))
    # Transparency
    index = noise((8, 9), 16, np.int64)
    add("png_trns_index", png(index, 8, 3, before=palette + chunk(b"tRNS", b"\xff\xff\xff\0\xff")))
    add("png_trns_index_newline", png(index, 8, 3, before=palette + chunk(b"tRNS", b"\xff\0\n")))
    add("png_trns_bytes", png(index, 4, 3, before=chunk(b"PLTE", noise((16, 3)).tobytes())
                              + chunk(b"tRNS", noise(11).tobytes())))
    add("png_trns_l", png(noise((8, 9), 4) * 60, 8, 0, before=chunk(b"tRNS", struct.pack(">H", 120))))
    add("png_trns_l_wide", png(noise((8, 9), 4) * 60, 8, 0, before=chunk(b"tRNS", struct.pack(">H", 0x1278))))
    add("png_trns_1", png(noise((8, 9), 2), 1, 0, before=chunk(b"tRNS", struct.pack(">H", 1))))
    add("png_trns_i16", png(noise((8, 9), 4).astype(np.int64) * 90, 16, 0,
                            before=chunk(b"tRNS", struct.pack(">H", 90))))
    rgb = (noise((8, 9, 3), 2) * 255)
    add("png_trns_rgb", png(rgb, 8, 2, before=chunk(b"tRNS", struct.pack(">3H", 255, 0, 255))))
    add("png_trns_rgb_wide", png(rgb, 8, 2, before=chunk(b"tRNS", struct.pack(">3H", 511, 256, 255))))
    add("png_trns_short", png(rgb, 8, 2, before=chunk(b"tRNS", b"\0\1")))
    add("png_short_palette", png(index, 8, 3, before=chunk(b"PLTE", noise((5, 3)).tobytes())))
    add("png_no_palette", png(index, 8, 3))
    add("png_big_palette", png(index, 8, 3, before=chunk(b"PLTE", noise((300, 3)).tobytes())))
    # Metadata, which must not change pixels
    icc = chunk(b"iCCP", b"name\0\0" + zlib.compress(noise(300).tobytes()))
    meta = (
        icc + chunk(b"gAMA", struct.pack(">L", 100000)) + chunk(b"cHRM", struct.pack(">8L", *range(1, 9)))
        + chunk(b"sRGB", b"\1") + chunk(b"pHYs", struct.pack(">LLB", 3780, 3000, 1))
        + chunk(b"tEXt", b"Title\0caf\xe9") + chunk(b"tEXt", b"NoValue") + chunk(b"tEXt", b"exif\0abc")
        + chunk(b"zTXt", b"Long\0\0" + zlib.compress(b"text " * 50))
        + chunk(b"zTXt", b"Bad\0\0notzlib")
        + chunk(b"iTXt", "Intl\0\0\0zh\0标题\0值".encode()) + chunk(b"iTXt", b"Short\0")
        + chunk(b"iTXt", b"Zip\0\1\0en\0\0" + zlib.compress(b"zipped")) + chunk(b"iTXt", b"Bad8\0\0\0\0\0\xff\xfe")
    )
    add("png_meta", png(photo(12, 14), 8, 2, before=meta, after=chunk(b"tEXt", b"Late\0after")))
    add("png_meta_gray_alpha", png(photo(7, 8, 2), 8, 4, before=icc))
    xmp = '<x tiff:Orientation="6" a="1"/>'
    add("png_xmp", png(photo(7, 8), 8, 2, before=chunk(b"iTXt", b"XML:com.adobe.xmp\0\0\0\0\0" + xmp.encode())))
    add("png_exif", png(photo(7, 8), 8, 2, before=chunk(b"eXIf", exif_bytes(6))))
    add("png_exif_late", png(photo(7, 8), 8, 2, after=chunk(b"eXIf", exif_bytes(8, ">"))))
    raw = exif_bytes(3, prefix=b"Exif\0\0")
    profile = f"\nexif\n{len(raw):8}\n{raw[:20].hex()}\n{raw[20:].hex()}\n"
    add("png_raw_profile", png(photo(7, 8), 8, 2, before=chunk(
        b"zTXt", b"Raw profile type exif\0\0" + zlib.compress(profile.encode()))))
    add("png_raw_profile_bad", png(photo(7, 8), 8, 2, before=chunk(
        b"tEXt", b"Raw profile type exif\0\nexif\n 4\n12 3z")))
    add("png_bad_exif", png(photo(5, 6), 8, 2, before=chunk(b"eXIf", b"not a tiff header")))
    add("png_bad_exif_short", png(photo(5, 6), 8, 2, before=chunk(b"eXIf", b"II*\0\1")))
    add("png_empty_exif", png(photo(5, 6), 8, 2, before=chunk(b"eXIf", b"")))
    add("png_bomb_text", png(photo(3, 3), 8, 2, before=chunk(
        b"zTXt", b"k\0\0" + zlib.compress(bytes(3_000_000), 9))), full=False)
    # Structure
    add("png_tiny_idat", png(photo(9, 10), 8, 2, idat_size=1, after=chunk(b"prVt", b"private")), full=False)
    add("png_empty_idat", png(photo(9, 10), 8, 2, before=chunk(b"IDAT", b"")))
    add("png_bad_mode", png(noise((4, 4), 4), 2, 0)[:24] + b"\3" + png(noise((4, 4), 4), 2, 0)[25:], full=False)
    good = png(photo(16, 18), 8, 2, idat_size=150)
    add("png_base", good)
    at = good.index(b"IDAT")
    add("png_bad_idat_crc", good[:at + 154] + b"\0\0\0\0" + good[at + 158:], full=False)
    add("png_no_iend", good[:-12], full=False)
    add("png_trailing", good + b"trailing bytes", full=False)
    add("png_no_idat", PNG_SIG + chunk(b"IHDR", struct.pack(">LLBBBBB", 4, 4, 8, 2, 0, 0, 0)) + chunk(b"IEND", b""))
    add("png_short_data", png(photo(16, 18)[:9], 8, 2).replace(
        struct.pack(">LL", 18, 9), struct.pack(">LL", 18, 16)), full=False)
    header = struct.pack(">LLBBBBB", 18, 16, 8, 2, 0, 0, 0)
    add("png_short_data_crc", PNG_SIG + chunk(b"IHDR", header) + chunk(
        b"IDAT", zlib.compress(pack_rows(photo(9, 18), 8, True))) + chunk(b"IEND", b""))
    add("png_extra_rows", PNG_SIG + chunk(b"IHDR", header) + chunk(
        b"IDAT", zlib.compress(pack_rows(photo(20, 18), 8, True))) + chunk(b"IEND", b""), full=False)
    raw_rows = bytearray(pack_rows(photo(16, 18), 8, True))
    raw_rows[55 * 4] = 9
    add("png_bad_filter", PNG_SIG + chunk(b"IHDR", header) + chunk(
        b"IDAT", zlib.compress(bytes(raw_rows))) + chunk(b"IEND", b""), full=False)
    add("png_zero_width", PNG_SIG + chunk(b"IHDR", struct.pack(">LLBBBBB", 0, 4, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(b"")) + chunk(b"IEND", b""), full=False)
    for name, size in {"warning": (10000, 9000), "error": (20000, 20000), "huge": (2**31 - 1, 2**31 - 1)}.items():
        add(f"png_bomb_{name}", PNG_SIG + chunk(b"IHDR", struct.pack(">LLBBBBB", *size, 1, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"\0")) + chunk(b"IEND", b""), full=False)
    # Animation
    frames = [Image.fromarray(photo(10, 12, 4)) for _ in range(3)]
    add("png_animated", encoded(frames[0], "PNG", save_all=True, append_images=frames[1:], duration=70, loop=2))
    add("png_animated_default", encoded(
        frames[0], "PNG", save_all=True, append_images=frames[1:], default_image=True))
    for name in ("png_base", "png_c3_d4_i", "png_meta", "png_animated", "png_c6_d16"):
        damage(name)


# ---------------------------------------------------------------------- JPEG

def make_jpeg() -> None:
    rgb = Image.fromarray(photo(37, 45))
    gray = Image.fromarray(photo(21, 34, 1)[..., 0])
    cmyk = Image.fromarray(photo(25, 30, 4), mode="CMYK")
    for sub in (0, 1, 2):
        for progressive in (False, True):
            add(f"jpeg_sub{sub}{'_prog' if progressive else ''}", encoded(
                rgb, "JPEG", quality=83, subsampling=sub, progressive=progressive))
    factors = {"411": cv2.IMWRITE_JPEG_SAMPLING_FACTOR_411, "440": cv2.IMWRITE_JPEG_SAMPLING_FACTOR_440}
    for name, factor in factors.items():
        ok, data = cv2.imencode(".jpg", np.array(rgb), [
            cv2.IMWRITE_JPEG_SAMPLING_FACTOR, factor, cv2.IMWRITE_JPEG_RST_INTERVAL, 2])
        assert ok
        add(f"jpeg_{name}_rst", data.tobytes())
    for quality in (1, 30, 100):
        add(f"jpeg_q{quality}", encoded(rgb, "JPEG", quality=quality, optimize=True))
    for size in [(1, 1), (1, 9), (8, 8), (9, 1), (16, 16), (17, 15), (2, 2), (3, 3)]:
        add(f"jpeg_size_{size[0]}x{size[1]}", encoded(Image.fromarray(photo(*size)), "JPEG", quality=75))
    add("jpeg_gray", encoded(gray, "JPEG", quality=70))
    add("jpeg_gray_prog", encoded(gray, "JPEG", quality=70, progressive=True, restart_marker_rows=1))
    add("jpeg_keep_rgb", encoded(rgb, "JPEG", quality=90, keep_rgb=True))
    for progressive in (False, True):
        data = encoded(cmyk, "JPEG", quality=88, progressive=progressive)
        suffix = "_prog" if progressive else ""
        add(f"jpeg_cmyk{suffix}", data)
        at = data.index(b"Adobe")
        add(f"jpeg_ycck{suffix}", data[:at + 11] + b"\2" + data[at + 12:])
    data = encoded(cmyk, "JPEG", quality=88)
    at = data.index(b"\xff\xee")
    add("jpeg_cmyk_no_adobe", data[:at] + data[at + 2 + struct.unpack(">H", data[at + 2:at + 4])[0]:])
    data = encoded(rgb, "JPEG", quality=88)
    at = data.index(b"\xff\xe0")
    no_jfif = data[:at] + data[at + 18:]
    add("jpeg_no_jfif", no_jfif)
    adobe = b"\xff\xee\0\x0eAdobe\0\x64\0\0\0\0"
    for transform in (0, 1, 2):
        add(f"jpeg_adobe_{transform}", no_jfif[:2] + adobe + bytes([transform]) + no_jfif[2:])
    # Orientation and metadata
    small = Image.fromarray(photo(9, 14))
    for orientation in range(0, 10):
        add(f"jpeg_exif_{orientation}", encoded(
            small, "JPEG", exif=exif_bytes(orientation, "<>"[orientation % 2], b"Exif\0\0"), quality=90))
    add("jpeg_exif_long", encoded(small, "JPEG", exif=exif_bytes(6, ">", b"Exif\0\0", kind=4)))
    add("jpeg_exif_double_prefix", encoded(small, "JPEG", exif=exif_bytes(6, "<", b"Exif\0\0Exif\0\0")))
    add("jpeg_exif_bad", encoded(small, "JPEG", exif=b"Exif\0\0XX*\0\0\0\0\0rubbish"))
    add("jpeg_exif_short", encoded(small, "JPEG", exif=b"Exif\0\0II*\0"))
    add("jpeg_exif_truncated", encoded(small, "JPEG", exif=exif_bytes(6, "<", b"Exif\0\0")[:30]))
    add("jpeg_meta", encoded(
        small, "JPEG", exif=exif_bytes(8, "<", b"Exif\0\0"), dpi=(300, 301), comment=b"a comment",
        icc_profile=noise(900).tobytes(),
        xmp=b'<x tiff:Orientation="3"/>'))
    add("jpeg_xmp_only", encoded(small, "JPEG", xmp=b"<tiff:Orientation>6</tiff:Orientation>"))
    plain_jpeg = encoded(small, "JPEG")

    def segment(marker: int, body: bytes) -> bytes:
        return b"\xff" + bytes([marker]) + struct.pack(">H", len(body) + 2) + body

    def insert(extra: bytes) -> bytes:
        return plain_jpeg[:2] + extra + plain_jpeg[2:]

    add("jpeg_icc_order", insert(
        segment(0xE2, b"ICC_PROFILE\0\2\2second") + segment(0xE2, b"ICC_PROFILE\0\1\2first")))
    add("jpeg_icc_missing", insert(segment(0xE2, b"ICC_PROFILE\0\1\2first")))
    add("jpeg_padding", insert(b"\xff\xff\xff" + segment(0xFE, b"x")[1:] + b"junk\xff\0"))
    add("jpeg_photoshop", insert(segment(0xED, b"Photoshop 3.0\0" + b"8BIM\x04\x04\0\0\0\0\0\2ab"
                                         + b"8BIM\x03\xed\0\0" + struct.pack(">L", 16) + bytes(16))), full=False)
    add("jpeg_photoshop_bad", insert(segment(0xED, b"Photoshop 3.0\0" + b"8BIM\x03\xed\0\0\0\0\0\2ab")), full=False)
    add("jpeg_photoshop_cut", insert(segment(0xED, b"Photoshop 3.0\0" + b"8BIM\x03\xed")), full=False)
    add("jpeg_zero_size", plain_jpeg.replace(b"\xff\xc0\0\x11\x08\0\x09\0\x0e", b"\xff\xc0\0\x11\x08\0\x00\0\x0e"),
        full=False)
    add("jpeg_taller", plain_jpeg.replace(b"\xff\xc0\0\x11\x08\0\x09\0\x0e", b"\xff\xc0\0\x11\x08\0\x79\0\x0e"),
        full=False)
    add("jpeg_bomb", plain_jpeg.replace(b"\xff\xc0\0\x11\x08\0\x09\0\x0e", b"\xff\xc0\0\x11\x08\xff\xff\xff\xff"),
        full=False)
    add("jpeg_12bit", plain_jpeg.replace(b"\xff\xc0\0\x11\x08", b"\xff\xc0\0\x11\x0c"), full=False)
    # Several images
    mpo = encoded(small, "MPO", save_all=True, append_images=[Image.fromarray(photo(9, 14))])
    add("jpeg_mpo", mpo)
    add("jpeg_mpo_hdr", mpo[:2] + segment(0xE1, b'http://ns.adobe.com/xap/1.0/\0 hdrgm:Version="1.0"') + mpo[2:])
    for name in ("jpeg_sub2", "jpeg_sub2_prog", "jpeg_cmyk", "jpeg_meta", "jpeg_440_rst", "jpeg_mpo"):
        damage(name, 14)


# ---------------------------------------------------------------------- WebP

def make_webp() -> None:
    rgb = Image.fromarray(photo(33, 41))
    rgba = Image.fromarray(photo(33, 41, 4))
    for name, im in {"rgb": rgb, "rgba": rgba}.items():
        for quality in (5, 60, 100):
            add(f"webp_{name}_q{quality}", encoded(im, "WEBP", quality=quality, method=4))
        add(f"webp_{name}_lossless", encoded(im, "WEBP", lossless=True))
        add(f"webp_{name}_exact", encoded(im, "WEBP", lossless=True, exact=True))
    add("webp_alpha_q", encoded(rgba, "WEBP", quality=50, alpha_quality=30))
    few = Image.fromarray((noise((30, 30, 4), 3) * 100).astype(np.uint8))
    add("webp_palette_lossless", encoded(few, "WEBP", lossless=True, exact=True))
    for size in [(1, 1), (1, 17), (17, 1), (2, 2), (16, 16), (31, 33)]:
        add(f"webp_size_{size[0]}x{size[1]}", encoded(Image.fromarray(photo(*size)), "WEBP", quality=80))
    add("webp_meta", encoded(
        rgb, "WEBP", exif=exif_bytes(6, "<", b"Exif\0\0"), icc_profile=noise(200).tobytes(),
        xmp=b"<tiff:Orientation>3</tiff:Orientation>"))
    add("webp_xmp", encoded(rgb, "WEBP", xmp=b"<tiff:Orientation>3</tiff:Orientation>"))
    frames = [Image.fromarray(photo(20, 22, 4)) for _ in range(3)]
    add("webp_animated", encoded(
        frames[0], "WEBP", save_all=True, append_images=frames[1:], duration=90, loop=3,
        background=(10, 20, 30, 40), quality=70))
    add("webp_animated_rgb", encoded(
        rgb, "WEBP", save_all=True, append_images=[Image.fromarray(photo(33, 41))], lossless=True))
    bomb = bytearray(files["webp_meta"].tobytes())
    bomb[24:30] = b"\xff\x3f\0\xff\x3f\0"
    add("webp_bomb", bytes(bomb), full=False)
    for name in ("webp_rgb_q60", "webp_rgba_q60", "webp_rgba_lossless", "webp_meta", "webp_animated"):
        damage(name, 12)


# ----------------------------------------------------------------------- BMP

def bmp(width: int, height: int, bits: int, rows: bytes, *, compression: int = 0, palette: bytes = b"",
        colors: int = 0, header_size: int = 40, masks: tuple[int, ...] = (), top_down: bool = False,
        offset: int | None = None) -> bytes:
    if header_size == 12:
        info = struct.pack("<LHHHH", 12, width, height, 1, bits)
    else:
        info = struct.pack("<LllHHLLLLLL", header_size, width, -height if top_down else height,
                           1, bits, compression, len(rows), 3780, 3780, colors, 0)
        mask_bytes = struct.pack(f"<{len(masks)}L", *masks)
        info += mask_bytes if header_size == 40 else (mask_bytes + bytes(200))[:header_size - 40]
    start = 14 + len(info) + len(palette)
    if offset is not None:
        start = offset
    return b"BM" + struct.pack("<LHHL", 14 + len(info) + len(palette) + len(rows), 0, 0, start) + info + palette + rows


def bmp_rows(samples: np.ndarray, bits: int) -> bytes:
    h = samples.shape[0]
    if bits < 8:
        expanded = (samples[..., None] >> np.arange(bits - 1, -1, -1)) & 1
        rows = np.packbits(expanded.astype(np.uint8).reshape(h, -1), axis=1)
    else:
        rows = np.ascontiguousarray(samples).view(np.uint8).reshape(h, -1)
    pad = -rows.shape[1] % 4
    return b"".join(r.tobytes() + bytes(pad) for r in rows)


def make_bmp() -> None:
    for mode, channels in {"RGB": 3, "L": 1, "RGBA": 4}.items():
        data = photo(11, 13, channels)
        add(f"bmp_pillow_{mode}", encoded(Image.fromarray(data[..., 0] if channels == 1 else data), "BMP"))
    add("bmp_pillow_1", encoded(Image.fromarray(photo(11, 13, 1)[..., 0]).convert("1"), "BMP"))
    add("bmp_pillow_P", encoded(Image.fromarray(photo(11, 13)).quantize(40), "BMP", dpi=(200, 100)))
    for bits in (1, 4, 8):
        n = 1 << bits
        samples = noise((7, 11), n)
        pal = noise((n, 4)).tobytes()
        add(f"bmp_p{bits}", bmp(11, 7, bits, bmp_rows(samples, bits), palette=pal))
        add(f"bmp_p{bits}_top", bmp(11, 7, bits, bmp_rows(samples, bits), palette=pal, top_down=True))
        add(f"bmp_os2_p{bits}", bmp(11, 7, bits, bmp_rows(samples, bits), palette=noise((n, 3)).tobytes(),
                                    header_size=12))
    add("bmp_p8_few", bmp(11, 7, 8, bmp_rows(noise((7, 11), 5), 8), palette=noise((5, 4)).tobytes(), colors=5))
    gray = b"".join(bytes([i, i, i, 0]) for i in range(256))
    add("bmp_gray8", bmp(11, 7, 8, bmp_rows(noise((7, 11)), 8), palette=gray))
    add("bmp_p8_many", bmp(11, 7, 8, bmp_rows(noise((7, 11)), 8), palette=noise((300, 4)).tobytes(), colors=300))
    add("bmp_p8_offset", bmp(11, 7, 8, bmp_rows(noise((7, 11)), 8), palette=gray[::-1], offset=54))
    word = noise((7, 11), 65536, np.uint16)
    add("bmp_16", bmp(11, 7, 16, bmp_rows(word, 16)))
    add("bmp_16_565", bmp(11, 7, 16, bmp_rows(word, 16), compression=3, masks=(0xF800, 0x7E0, 0x1F)))
    add("bmp_16_555_v5", bmp(11, 7, 16, bmp_rows(word, 16), compression=3, header_size=124,
                             masks=(0x7C00, 0x3E0, 0x1F, 0)))
    add("bmp_16_bad_masks", bmp(11, 7, 16, bmp_rows(word, 16), compression=3, masks=(1, 2, 4)))
    quad = noise((7, 11, 4))
    add("bmp_32", bmp(11, 7, 32, bmp_rows(quad, 32)))
    layouts = [
        (0xFF0000, 0xFF00, 0xFF, 0), (0xFF000000, 0xFF0000, 0xFF00, 0), (0xFF000000, 0xFF00, 0xFF, 0),
        (0xFF000000, 0xFF0000, 0xFF00, 0xFF), (0xFF, 0xFF00, 0xFF0000, 0xFF000000),
        (0xFF0000, 0xFF00, 0xFF, 0xFF000000), (0xFF000000, 0xFF00, 0xFF, 0xFF0000), (0, 0, 0, 0),
    ]
    for i, masks in enumerate(layouts):
        add(f"bmp_32_masks{i}", bmp(11, 7, 32, bmp_rows(quad, 32), compression=3, header_size=108, masks=masks))
    add("bmp_24_masks", bmp(11, 7, 24, bmp_rows(noise((7, 11, 3)), 24), compression=3, header_size=56,
                            masks=(0xFF0000, 0xFF00, 0xFF)))
    add("bmp_24_top", bmp(11, 7, 24, bmp_rows(noise((7, 11, 3)), 24), top_down=True))
    pal16, pal256 = noise((16, 4)).tobytes(), noise((256, 4)).tobytes()
    rle8 = (b"\x05\x11\x06\x22\0\0" b"\0\x05abcde\0\x03\x33\0\0" b"\0\2\2\1\4\x44\0\0" b"\x0f\x55\0\0" b"\3\x01\0\1")
    add("bmp_rle8", bmp(11, 5, 8, rle8, compression=1, palette=pal256))
    add("bmp_rle8_full", bmp(4, 3, 8, b"\4\1\0\0\4\2\0\0\4\3\0\1", compression=1, palette=pal256, top_down=True))
    add("bmp_rle8_gray", bmp(4, 2, 8, b"\4\1\0\0\0\4abcd", compression=1, palette=gray))
    rle4 = b"\x05\x12\0\0\0\5\x12\x34\x50\0\0\0\6\x98\0\0\0\2\1\1\4\xab\0\0\x0b\xcd\0\1"
    add("bmp_rle4", bmp(6, 5, 4, rle4, compression=2, palette=pal16))
    add("bmp_rle4_full", bmp(5, 2, 4, b"\5\x12\0\0\0\5\x12\x34\x50\0", compression=2, palette=pal16))
    add("bmp_rle24", bmp(4, 2, 24, b"\4\1\0\1", compression=1))
    add("bmp_bad_compression", bmp(4, 2, 24, bytes(24), compression=4))
    add("bmp_bad_depth", bmp(4, 2, 2, bytes(24)))
    add("bmp_bad_header", b"BM" + bytes(12) + struct.pack("<L", 41) + bytes(60))
    add("bmp_bomb", bmp(20000, 20000, 24, b""), full=False)
    for name in ("bmp_p4", "bmp_32_masks5", "bmp_rle8_full", "bmp_24_top"):
        damage(name, 14)


# ----------------------------------------------------------------------- GIF

def make_gif() -> None:
    few = Image.fromarray(photo(23, 31)).quantize(30)
    add("gif_p", encoded(few, "GIF"))
    add("gif_p_interlace", encoded(few, "GIF", interlace=True))
    add("gif_p_plain", encoded(few, "GIF", interlace=False, comment=b"hello"))
    add("gif_p_transparent", encoded(few, "GIF", transparency=3))
    add("gif_p_transparent0", encoded(few, "GIF", transparency=0, interlace=False))
    add("gif_rgb", encoded(Image.fromarray(photo(23, 31)), "GIF"))
    add("gif_rgba", encoded(Image.fromarray((noise((20, 21, 4), 3) * 127).astype(np.uint8)), "GIF"))
    add("gif_l", encoded(Image.fromarray(photo(23, 31, 1)[..., 0]), "GIF", optimize=False))
    frames = [Image.fromarray(photo(16, 18)).quantize(20) for _ in range(3)]
    add("gif_animated", encoded(
        frames[0], "GIF", save_all=True, append_images=frames[1:], duration=120, loop=4, disposal=2))
    # A first frame smaller or larger than the screen
    data = encoded(few, "GIF", interlace=False, optimize=False)
    at = data.index(b"\x2c\0\0\0\0")
    larger = bytearray(data)
    larger[6:10] = struct.pack("<HH", 40, 35)
    larger[at + 1:at + 5] = struct.pack("<HH", 5, 7)
    add("gif_offset", bytes(larger))
    control = b"\x21\xf9\x04\x01\x05\0\x02\0"
    add("gif_offset_transparent", bytes(larger[:at]) + control + bytes(larger[at:]))
    smaller = bytearray(data)
    smaller[6:10] = struct.pack("<HH", 10, 12)
    add("gif_grows", bytes(smaller))
    bomb = bytearray(data)
    bomb[6:10] = struct.pack("<HH", 65535, 65535)
    add("gif_bomb", bytes(bomb), full=False)
    for name in ("gif_p", "gif_p_transparent", "gif_animated"):
        damage(name, 14)


# ---------------------------------------------------------------------- TIFF

def tiff(tags: dict[int, tuple[int, tuple[int, ...]]], blocks: list[bytes], *, endian: str = "<",
         tiled: bool = False, big: bool = False) -> bytes:
    """Writes one page whose strips or tiles are `blocks`."""
    formats = {1: "B", 3: "H", 4: "L", 7: "B"}
    head = 16 if big else 8
    offsets, body, position = [], b"", head
    for block in blocks:
        block += bytes(len(block) % 2)
        offsets.append(position)
        body += block
        position += len(block)
    entries = dict(tags)
    entries[324 if tiled else 273] = (4, tuple(offsets))
    entries[325 if tiled else 279] = (4, tuple(len(b) for b in blocks))
    inline = 8 if big else 4
    table, extra = b"", b""
    extra_at = position + (8 + 20 * len(entries) + 8 if big else 2 + 12 * len(entries) + 4)
    for tag, (kind, values) in sorted(entries.items()):
        value = struct.pack(f"{endian}{len(values)}{formats[kind]}", *values)
        if len(value) > inline:
            pointer = struct.pack(endian + ("Q" if big else "L"), extra_at + len(extra))
            extra += value + bytes(len(value) % 2)
        else:
            pointer = value.ljust(inline, b"\0")
        table += struct.pack(endian + ("HHQ" if big else "HHL"), tag, kind, len(values)) + pointer
    order = b"II" if endian == "<" else b"MM"
    if big:
        header = order + struct.pack(endian + "HHHQ", 43, 8, 0, position)
        directory = struct.pack(endian + "Q", len(entries)) + table + struct.pack(endian + "Q", 0)
    else:
        header = order + struct.pack(endian + "HL", 42, position)
        directory = struct.pack(endian + "H", len(entries)) + table + struct.pack(endian + "L", 0)
    return header + body + directory + extra


def basic_tags(w: int, h: int, bits: tuple[int, ...], photometric: int, **more: Any) -> dict[int, Any]:
    tags = {
        256: (3, (w,)), 257: (3, (h,)), 258: (3, bits), 259: (3, (more.pop("compression", 1),)),
        262: (3, (photometric,)), 277: (3, (len(bits),)), 278: (3, (more.pop("rows", h),)),
    }
    tags.update({int(k[1:]): v for k, v in more.items()})
    return tags


def make_tiff() -> None:
    sources = {
        "1": Image.fromarray(photo(19, 23, 1)[..., 0]).convert("1"),
        "L": Image.fromarray(photo(19, 23, 1)[..., 0]), "LA": Image.fromarray(photo(19, 23, 2)),
        "P": Image.fromarray(photo(19, 23)).quantize(50), "RGB": Image.fromarray(photo(19, 23)),
        "RGBA": Image.fromarray(photo(19, 23, 4)), "CMYK": Image.fromarray(photo(19, 23, 4), mode="CMYK"),
        "YCbCr": Image.fromarray(photo(19, 23)).convert("YCbCr"),
        "I;16": Image.frombytes("I;16", (23, 19), noise((19, 23), 65536, np.uint16).tobytes()),
        "I": Image.fromarray(rng.integers(-70000, 70000, (19, 23), dtype=np.int32)),
        "F": Image.fromarray(rng.normal(100, 120, (19, 23)).astype(np.float32)),
    }
    for mode, im in sources.items():
        for compression in (None, "tiff_lzw", "tiff_adobe_deflate", "packbits", "lzma"):
            if compression in ("packbits", "lzma") and mode not in ("1", "L", "RGB", "I;16"):
                continue
            name = f"tiff_{mode.replace(';', '')}_{compression or 'raw'}"
            add(name, encoded(im, "TIFF", compression=compression))
    for predictor in (2, 3):
        mode = "RGB" if predictor == 2 else "F"
        add(f"tiff_predictor{predictor}", encoded(
            sources[mode], "TIFF", compression="tiff_lzw", tiffinfo={317: predictor}))
    for compression in ("group3", "group4", "tiff_ccitt"):
        add(f"tiff_1_{compression}", encoded(sources["1"], "TIFF", compression=compression))
    for mode in ("L", "RGB", "YCbCr", "CMYK"):
        add(f"tiff_{mode}_jpeg", encoded(sources[mode], "TIFF", compression="jpeg", quality=85))
    for compression in ("zstd", "webp"):
        # Not available in the wheel: build the files by changing the compression tag.
        value = TiffImagePlugin.COMPRESSION_INFO_REV[compression]
        add(f"tiff_{compression}", tiff(basic_tags(5, 4, (8, 8, 8), 2, compression=value), [noise(60).tobytes()]))
    # Orientation, metadata and pages
    for orientation in range(1, 10):
        for compression in (None, "tiff_lzw"):
            if compression and orientation not in (1, 6, 7):
                continue
            add(f"tiff_orient{orientation}_{compression or 'raw'}", encoded(
                Image.fromarray(photo(6, 9)), "TIFF", tiffinfo={274: orientation}, compression=compression))
    add("tiff_meta", encoded(
        sources["RGB"], "TIFF", dpi=(300, 150), icc_profile=noise(100).tobytes(), description="text",
        tiffinfo={700: b'<x tiff:Orientation="6"/>'}))
    add("tiff_pages", encoded(sources["L"], "TIFF", save_all=True, append_images=[sources["RGB"]]))
    # Layouts that Pillow does not write
    h, w = 13, 17
    for endian in "<>":
        order = "le" if endian == "<" else "be"
        u16 = noise((h, w), 65536, np.uint16)
        raw16 = u16.astype(endian + "u2").tobytes()
        add(f"tiff_u16_{order}", tiff(basic_tags(w, h, (16,), 1), [raw16], endian=endian))
        add(f"tiff_s16_{order}", tiff(basic_tags(w, h, (16,), 1, t339=(3, (2,))), [raw16], endian=endian))
        add(f"tiff_u16_{order}_deflate", tiff(
            basic_tags(w, h, (16,), 1, compression=8), [zlib.compress(raw16)], endian=endian))
        add(f"tiff_s16_{order}_deflate", tiff(
            basic_tags(w, h, (16,), 1, compression=8, t339=(3, (2,))), [zlib.compress(raw16)], endian=endian))
        deep = noise((h, w, 3), 65536, np.uint16).astype(endian + "u2").tobytes()
        add(f"tiff_rgb16_{order}", tiff(basic_tags(w, h, (16,) * 3, 2), [deep], endian=endian))
        add(f"tiff_rgb16_{order}_deflate", tiff(
            basic_tags(w, h, (16,) * 3, 2, compression=8), [zlib.compress(deep)], endian=endian))
        deep4 = noise((h, w, 4), 65536, np.uint16).astype(endian + "u2").tobytes()
        for extra in (0, 1, 2):
            add(f"tiff_rgba16_{order}_x{extra}", tiff(
                basic_tags(w, h, (16,) * 4, 2, t338=(3, (extra,))), [deep4], endian=endian))
        add(f"tiff_f32_{order}", tiff(
            basic_tags(w, h, (32,), 1, t339=(3, (3,))),
            [rng.normal(90, 150, (h, w)).astype(endian + "f4").tobytes()], endian=endian))
        add(f"tiff_strips_{order}", tiff(
            basic_tags(w, h, (8,) * 3, 2, rows=4), [noise((min(4, h - y), w, 3)).tobytes() for y in range(0, h, 4)],
            endian=endian))
    u16 = noise((h, w), 65536, np.uint16)
    add("tiff_u16_inverted", tiff(basic_tags(w, h, (16,), 0), [u16.tobytes()]))
    for extra in (0, 1, 2, 999):
        add(f"tiff_rgba_x{extra}", tiff(
            basic_tags(w, h, (8,) * 4, 2, t338=(3, (extra,))), [noise((h, w, 4)).tobytes()]))
    for extra in (0, 1, 2):
        add(f"tiff_la_x{extra}", tiff(
            basic_tags(w, h, (8, 8), 1, t338=(3, (extra,))), [noise((h, w, 2)).tobytes()]))
    add("tiff_pa", tiff(basic_tags(
        w, h, (8, 8), 3, t338=(3, (2,)), t320=(3, tuple(noise(768, 65536, np.uint16).tolist()))),
        [noise((h, w, 2)).tobytes()]))
    add("tiff_rgbaxx", tiff(basic_tags(w, h, (8,) * 6, 2, t338=(3, (2, 0, 0))), [noise((h, w, 6)).tobytes()]))
    for bits in (1, 2, 4, 8):
        for photometric in (0, 1):
            for fill in (1, 2):
                rows = bmp_rows(noise((h, w), 1 << bits), bits)
                stride = (w * bits + 7) // 8
                padded = (stride + 3) // 4 * 4
                data = b"".join(rows[y * padded:y * padded + stride] for y in range(h))
                add(f"tiff_gray{bits}_p{photometric}_f{fill}", tiff(
                    basic_tags(w, h, (bits,), photometric, t266=(3, (fill,))), [data]))
    add("tiff_gray1_f2_deflate", tiff(
        basic_tags(w, h, (1,), 0, compression=8, t266=(3, (2,))), [zlib.compress(noise((h, 3)).tobytes())]))
    tile = {322: (3, (16,)), 323: (3, (16,))}
    tiles = [noise((16, 16, 3)).tobytes() for _ in range(6)]
    tags = {**basic_tags(40, 25, (8,) * 3, 2), **tile}
    add("tiff_tiles", tiff(tags, tiles, tiled=True))
    add("tiff_tiles_deflate", tiff(
        {**tags, 259: (3, (8,))}, [zlib.compress(t) for t in tiles], tiled=True, endian=">"))
    add("tiff_bigtiff", tiff(basic_tags(w, h, (8,) * 3, 2), [noise((h, w, 3)).tobytes()], big=True))
    planes = [noise((h, w)).tobytes() for _ in range(4)]
    add("tiff_planar", tiff(basic_tags(w, h, (8,) * 3, 2, t284=(3, (2,))), planes[:3]))
    add("tiff_planar_rgba", tiff(basic_tags(w, h, (8,) * 4, 2, t284=(3, (2,)), t338=(3, (2,))), planes))
    add("tiff_planar_deflate", tiff(
        basic_tags(w, h, (8,) * 3, 2, compression=8, t284=(3, (2,))), [zlib.compress(p) for p in planes[:3]]))
    add("tiff_planar_rgba_assoc", tiff(
        basic_tags(w, h, (8,) * 4, 2, compression=8, t284=(3, (2,)), t338=(3, (1,))),
        [zlib.compress(p) for p in planes]))
    add("tiff_ycbcr_sub", tiff(
        basic_tags(16, 8, (8,) * 3, 6, compression=8, t530=(3, (2, 2))), [zlib.compress(noise(8 * 4 * 6).tobytes())]))
    add("tiff_bad_samples", tiff({**basic_tags(4, 4, (8,), 1), 277: (3, (9,))}, [bytes(16)]))
    add("tiff_bad_mode", tiff(basic_tags(4, 4, (3,), 1), [bytes(16)]))
    add("tiff_bad_compression", tiff(basic_tags(4, 4, (8,), 1, compression=77), [bytes(16)]))
    add("tiff_short_strip", tiff(basic_tags(8, 8, (8,), 1), [bytes(20)]))
    no_size = basic_tags(4, 4, (8,), 1)
    del no_size[257]
    add("tiff_no_height", tiff(no_size, [bytes(16)]))
    add("tiff_bomb", tiff({**basic_tags(4, 4, (8,), 1), 256: (4, (30000,)), 257: (4, (30000,))}, [bytes(16)]),
        full=False)
    for name in ("tiff_RGB_raw", "tiff_RGB_tiff_lzw", "tiff_orient6_raw", "tiff_tiles_deflate", "tiff_1_group4"):
        damage(name, 14)


def make_lab() -> None:
    cube = np.stack(np.meshgrid(*[np.arange(0, 256, 15, dtype=np.uint8)] * 3), -1).reshape(-1, 54, 3)
    for name, data in {"lab_noise": noise((31, 29, 3)), "lab_cube": cube}.items():
        h, w = data.shape[:2]
        add(f"tiff_{name}", tiff(basic_tags(w, h, (8,) * 3, 8), [data.tobytes()]))
    info = opened(files["tiff_lab_noise"].tobytes()).convert("RGB").info
    profile = bytearray(info["icc_profile"])
    profile[24:36] = bytes(12)  # creation time
    ops.append({"op": "labProfile", "args": ["tiff_lab_noise"], "expected": [list(info), digest(bytes(profile))]})
    add("tiff_lab_deflate", tiff(
        basic_tags(17, 13, (8,) * 3, 8, compression=8), [zlib.compress(noise((13, 17, 3)).tobytes())]))


def make_regressions() -> None:
    """Header errors that random changes to the other files found in earlier versions of the port."""
    data = files["jpeg_gray_prog"].tobytes()
    at = data.index(b"\xff\xc2")
    add("jpeg_scan_before_frame", data[:at] + data[data.index(b"\xff\xda"):], full=False)
    # XResolution as bytes or text, which Pillow indexes
    small = Image.fromarray(photo(9, 14))
    for name, kind, value in [
        ("byte1", 1, b"\x07"), ("byte2", 1, b"\x07\x02"), ("byte_zero", 1, b"\x07\0"), ("text0", 2, b"\0"),
        ("text1", 2, b"7"), ("text2", 2, b"72"), ("text_letter", 2, b"x"), ("undefined", 7, b"\x07"),
    ]:
        entries = struct.pack("<HHL4s", 0x011A, kind, len(value), value) + struct.pack("<HHLHH", 0x0128, 3, 1, 3, 0)
        exif = b"Exif\0\0II*\0" + struct.pack("<LH", 8, 2) + entries + bytes(4)
        jpeg = encoded(small, "JPEG")
        at = jpeg.index(b"\xff\xe0")
        app1 = b"\xff\xe1" + struct.pack(">H", len(exif) + 2) + exif
        add(f"jpeg_resolution_{name}", jpeg[:at] + app1 + jpeg[at + 18:], full=False)
    add("bmp_rle8_palette", bmp(11, 5, 8, b"\5\1\0\1", compression=1, palette=noise((300, 4)).tobytes(), colors=300))


def make_other() -> None:
    for name, data in {
        "empty": b"", "short": b"B", "text": b"this is not an image file", "zeros": bytes(64),
        "svg": b"<svg xmlns='http://www.w3.org/2000/svg'/>", "bm": b"BM", "gif": b"GIF89a", "riff": b"RIFF\0\0\0\0WEBP",
        "riff2": b"RIFF\x10\0\0\0WEBPVP8 ", "tiff": b"II*\0\x08\0\0\0", "jpeg": b"\xff\xd8\xff",
        "jpeg_eoi": b"\xff\xd8\xff\xd9",
    }.items():
        add(f"other_{name}", data)


# ---------------------------------------------------------------- operations

arrays: dict[str, np.ndarray] = {}
ops: list[dict[str, Any]] = []


def op(name: str, args: Any, im: Image.Image, *, keep: bool = False) -> None:
    entry: dict[str, Any] = {"op": name, "args": args, "expected": describe(im)}
    if keep:
        key = f"out{len(ops)}"
        arrays[key] = np.array(im)
        entry["array"] = key
    ops.append(entry)


def make_ops() -> None:
    arrays["rgba"] = noise((37, 53, 4))
    arrays["rgb"] = photo(41, 29)
    arrays["gray"] = photo(31, 23, 1)[..., 0]
    soft = photo(40, 50, 4)
    soft[..., 3] = np.clip(np.linspace(-80, 330, 50), 0, 255).astype(np.uint8)[None, :]
    arrays["soft"] = soft
    arrays["flat"] = np.full((24, 30, 4), (200, 100, 50, 255), np.uint8)
    arrays["dot"] = noise((1, 1, 4))
    arrays["wide"] = noise((2, 600, 3))
    arrays["tall"] = noise((700, 3, 4))
    sources = {k: Image.fromarray(v) for k, v in arrays.items()}

    sizes = [(1, 1), (2, 1), (1, 5), (7, 11), (28, 40), (53, 37), (52, 36), (54, 38), (100, 3), (3, 100),
             (106, 74), (128, 128), (200, 151), (17, 90)]
    for key, im in sources.items():
        for size in sizes:
            for method in ("NEAREST", "LANCZOS"):
                op("resize", [key, *size, method], im.resize(size, Image.Resampling[method]))
    for n, m in [(1, 1), (1, 9), (7, 3), (3, 7), (1000, 333), (333, 1000), (999, 1000), (6001, 2250), (2250, 6001),
                 (12345, 777), (10, 4097)]:
        row = Image.fromarray(np.arange(n, dtype=np.int32)[None, :]).resize((m, 1), Image.Resampling.NEAREST)
        op("nearestRow", [n, m], row)
        column = Image.fromarray(np.arange(n, dtype=np.int32)[:, None]).resize((1, m), Image.Resampling.NEAREST)
        op("nearestColumn", [n, m], column)
    for _ in range(40):
        n, m = int(rng.integers(1, 5000)), int(rng.integers(1, 5000))
        op("nearestRow", [n, m], Image.fromarray(
            np.arange(n, dtype=np.int32)[None, :]).resize((m, 1), Image.Resampling.NEAREST))
        big = Image.fromarray((np.arange(n * 3) * 7919 % 251).astype(np.uint8).reshape(1, n, 3))
        op("lanczosRow", [n, m], big.resize((m, 1), Image.Resampling.LANCZOS))

    angles = [0, 90, 180, 270, 360, -90, 45, -45, 30, 60, 1, 0.1, 359.9, 135, 22.5, 123.456, -77.7, 719.25, 1e-9,
              89.99999, *np.round(rng.uniform(-360, 360, 12), 3).tolist()]
    for key in ("rgba", "rgb", "soft", "flat", "dot", "gray"):
        for angle in angles:
            rotated = sources[key].rotate(angle, resample=Image.Resampling.BICUBIC, expand=True)
            op("rotate", [key, angle], rotated)

    for key in ("rgba", "rgb", "gray"):
        for method in Image.Transpose:
            op("transpose", [key, method.name], sources[key].transpose(method))
        for box in [(0, 0, 10, 10), (5, 6, 20, 30), (-4, -3, 12, 9), (20, 20, 80, 70), (60, 60, 70, 70),
                    (3, 3, 3, 9), (0.5, 1.5, 10.5, 11.5), (-20, -20, -5, -5)]:
            op("crop", [key, *box], sources[key].crop(box))
    for mode in ("L", "LA", "RGB", "RGBA", "RGBa"):
        op("convert", ["rgba", mode], sources["rgba"].convert(mode))
        if mode != "RGB":
            op("convert", ["rgb", mode], sources["rgb"].convert(mode))
    for band in "RGBA":
        op("getchannel", ["rgba", band], sources["rgba"].getchannel(band))

    # Every alpha pair
    a, b = np.meshgrid(np.arange(256), np.arange(256))
    arrays["alpha_bottom"] = np.dstack([noise((256, 256, 3)), a]).astype(np.uint8)
    arrays["alpha_top"] = np.dstack([noise((256, 256, 3)), b]).astype(np.uint8)
    bottom, top = Image.fromarray(arrays["alpha_bottom"]), Image.fromarray(arrays["alpha_top"])
    op("alphaComposite", ["alpha_bottom", "alpha_top"], Image.alpha_composite(bottom, top))
    op("convert", ["alpha_top", "RGBa"], top.convert("RGBa"))
    arrays["mask"] = b.astype(np.uint8)[:37, :53].copy() + noise((37, 53))
    mask = Image.fromarray(arrays["mask"])
    for x, y in [(0, 0), (5, 9), (-8, -6), (200, 230), (300, 5)]:
        im = bottom.copy()
        im.paste(sources["rgba"], (x, y))
        op("paste", ["alpha_bottom", "rgba", x, y, None], im)
        im = bottom.copy()
        im.paste(sources["rgba"], (x, y), mask)
        op("paste", ["alpha_bottom", "rgba", x, y, "mask"], im)
        im = bottom.convert("RGB")
        im.paste(sources["rgba"], (x, y), mask)
        op("pasteRgb", ["alpha_bottom", "rgba", x, y, "mask"], im)
    for x, y in [(0, 0), (5, 9), (200, 215)]:
        im = bottom.copy()
        im.alpha_composite(sources["rgba"], (x, y))
        op("alphaCompositeInPlace", ["alpha_bottom", "rgba", x, y], im)
    op("compositeAlpha", ["rgba", "mask"], Image.composite(
        sources["rgba"].getchannel("A"), Image.new("L", (53, 37), 0), mask))
    im = sources["rgba"].copy()
    im.putalpha(mask)
    op("putalpha", ["rgba", "mask"], im)


def make_png_writer() -> None:
    """Pixels and structure only: compressed bytes do not need to match."""
    for key in ("rgba", "rgb", "gray", "soft", "flat", "dot"):
        op("savePng", [key], Image.fromarray(arrays[key]))


COLORS = {"L": 1, "RGB": 3, "RGBA": 4}


def color(mode: str) -> Any:
    values = noise(COLORS[mode]).tolist()
    return values[0] if mode == "L" else values


def drawing(mode: str, w: int, h: int, commands: list[list[Any]], background: Any = None) -> None:
    """Draws the commands, which the test repeats, on a background color or a pixel array."""
    if isinstance(background, str):
        im = Image.fromarray(arrays[background]).convert(mode)
    else:
        background = background if background is not None else color(mode)
        im = Image.new(mode, (w, h), background if mode == "L" else tuple(background))
    draw = ImageDraw.Draw(im)

    def ink(value: Any) -> Any:
        return tuple(value) if isinstance(value, list) else value

    for name, *args in commands:
        if name == "line":
            points, fill, width = args
            draw.line([tuple(p) for p in points], fill=ink(fill), width=width)
        elif name == "polygon":
            points, fill = args
            draw.polygon([tuple(p) for p in points], fill=ink(fill))
        elif name == "text":
            x, y, text, fill = args
            draw.text((x, y), text, fill=ink(fill))
        elif name == "rounded_rectangle":
            box, radius, options = args
            draw.rounded_rectangle(box, radius=radius, **{k: ink(v) for k, v in options.items()})
        else:
            box, options = args
            getattr(draw, name)(box, **{k: ink(v) for k, v in options.items()})
    ops.append({"op": "draw", "args": [mode, w, h, background, commands], "expected": describe(im)})


def make_draw() -> None:
    modes = list(COLORS)

    def box(w: int, h: int, low: int = -15) -> list[int]:
        xs = sorted(rng.integers(low, w + 15, 2).tolist())
        ys = sorted(rng.integers(low, h + 15, 2).tolist())
        return [xs[0], ys[0], xs[1], ys[1]]

    for i in range(60):
        mode = modes[i % 3]
        w, h = (int(v) for v in rng.integers(1, 70, 2))
        points = rng.uniform(-20, 90, (int(rng.integers(2, 9)), 2))
        points = points.round(3) if i % 2 else points.round()
        drawing(mode, w, h, [["polygon", points.tolist(), color(mode)]])
        for width in (1, 2, 3, 4, 7, 12):
            line = rng.uniform(-20, 90, (int(rng.integers(1, 6)), 2)).round(2)
            drawing(mode, w, h, [["line", line.tolist(), color(mode), width]])
    for points in [[[5, 5], [5, 5]], [[5, 5], [5, 5], [5, 5]], [[0, 5], [10, 5]], [[3, 0], [3, 12]],
                   [[0, 5], [4, 5], [9, 5], [9, 9]], [[9, 5], [4, 5], [0, 5], [0, 0]], [[1, 1], [8, 1], [4, 1], [4, 7]],
                   [[2, 2], [12, 2], [12, 12], [2, 12], [2, 2]], [[0, 0], [20, 10], [0, 20], [20, 0], [0, 10], [20, 20]],
                   [[-100, -100], [300, -50], [200, 300]], [[0.9, 0.9], [-0.9, 14.5], [13.5, 7.99]],
                   [[10, 0], [20, 20], [0, 5], [20, 5], [0, 20]]]:
        drawing("L", 21, 22, [["polygon", points, 200]], 10)
        for width in (1, 2, 5, 6):
            drawing("RGBA", 21, 22, [["line", points + [points[0]], [20, 184, 166, 255], width]], [0, 0, 0, 0])
    # Smooth outlines with a hole, as for the footprint mask and the keychain loop
    for n in (5, 12, 40, 200):
        angle = np.linspace(0, 2 * math.pi, n, endpoint=False)
        ring = np.stack([60.3 + 50.7 * np.cos(angle), 48.6 + 40.2 * np.sin(angle)], -1)
        hole = np.stack([60.3 + 12.1 * np.cos(angle), 48.6 + 14.4 * np.sin(angle)], -1)
        for outer, inner in ((ring, hole), (np.round(ring), np.round(hole))):
            closed = [[*outer.tolist(), outer[0].tolist()], [*inner.tolist(), inner[0].tolist()]]
            drawing("L", 120, 95, [["polygon", closed[0], 200], ["polygon", closed[1], 0]], 0)

    for i in range(90):
        mode = modes[i % 3]
        w, h = (int(v) for v in rng.integers(1, 60, 2))
        same = color(mode)
        options = [{"fill": color(mode)}, {"outline": color(mode)}, {"fill": color(mode), "outline": color(mode)},
                   {"outline": color(mode), "width": int(rng.integers(0, 9))}, {"fill": same, "outline": same},
                   {"fill": color(mode), "outline": color(mode), "width": int(rng.integers(2, 6))}][i % 6]
        for name in ("rectangle", "ellipse"):
            drawing(mode, w, h, [[name, box(w, h), options]])
        radius = [0, 1, 2, 4, 6, 9, 30, 2.5, 7.75][i % 9]
        rounded = box(w, h)
        if options.get("outline") is not None and i % 2:
            rounded = [2, 3, 2 + int(rng.integers(0, 45)), 3 + int(rng.integers(0, 45))]
        drawing(mode, w, h, [["rounded_rectangle", rounded, radius, options]], color(mode))
    for size in range(0, 26):
        for radius in (1, 4, 6, 8):
            drawing("RGB", 30, 30, [
                ["rounded_rectangle", [1, 2, 1 + size, 2 + 25 - size // 2], radius,
                 {"fill": [250, 10, 20], "outline": [3, 200, 100]}]], [245, 245, 245])
        drawing("RGB", 30, 30, [
            ["ellipse", [1, 2, 1 + size, 2 + 25 - size // 2], {"fill": [1, 2, 3], "outline": [200, 100, 50]}]],
            [245, 245, 245])
    for command in (
        ["polygon", [[1, 1]], 5], ["rectangle", [9, 1, 2, 5], {"fill": 5}], ["rectangle", [1, 9, 5, 2], {"outline": 5}],
        ["ellipse", [9, 1, 2, 5], {"fill": 5}], ["rounded_rectangle", [9, 1, 2, 5], 2, {"fill": 5}],
        ["rounded_rectangle", [1, 9, 5, 2], 2, {"outline": 5}],
        ["rounded_rectangle", [1, 1, 20, 12], 5, {"outline": 5, "width": 0}],
        ["rectangle", [1, 1, 5, 5], {"fill": [1, 2, 3]}], ["line", [[1, 1], [2, 2]], [1, 2], 1],
    ):
        before = len(ops)
        result = attempt(lambda command=command: drawing("L", 24, 16, [command], 0))
        if isinstance(result, dict):
            assert len(ops) == before
            ops.append({"op": "drawError", "args": ["L", 24, 16, [command]], "error": result["error"]})
    # The print bed, and one cell of the color card
    for w, h in ((1024, 1024), (1400, 1280)):
        commands: list[list[Any]] = []
        for step, shade, width in ((40, [42, 42, 48], 1), (200, [90, 90, 100], 3)):
            commands += [["line", [[x, 0], [x, h]], shade, width] for x in range(0, w, step)]
            commands += [["line", [[0, y], [w, y]], shade, width] for y in range(0, h, step)]
        commands.append(["rounded_rectangle", [8, 8, w - 8, h - 8], 32, {"outline": [45, 45, 52], "width": 3}])
        drawing("RGB", w, h, commands, [58, 58, 66])
    drawing("RGB", 224, 124, [
        ["rounded_rectangle", [12, 12, 212, 112], 6, {"fill": [255, 255, 255], "outline": [200, 200, 200]}],
        ["rounded_rectangle", [20, 42, 60, 82], 4, {"fill": [18, 52, 86], "outline": [180, 180, 180]}],
        ["text", 70, 20, "[1,12]", [100, 100, 100]], ["text", 70, 40, "#A1B2C3", [60, 60, 60]],
        ["text", 70, 56, "Cyan > Mage > Whit > Blac > Yell", [120, 120, 120]],
        *[["ellipse", [70 + i * 14, 96, 80 + i * 14, 106],
           {"fill": [i * 50, 90, 200 - i * 30], "outline": [180, 180, 180]}] for i in range(5)],
    ], [245, 245, 245])
    drawing("RGBA", 60, 40, [
        ["rounded_rectangle", [10, 10, 40, 26], 4, {"fill": [15, 23, 42, 176]}],
        ["text", 14, 12, "AB12", [255, 255, 255, 255]]], [0, 0, 0, 0])


def make_text() -> None:
    ascii_text = "".join(map(chr, range(32, 127)))
    texts = [
        *ascii_text, ascii_text, "", " ", "  a  ", "A1", "B12", "AA12", "Jjgpqy", "AVATAR Wa To Ty", "ffi fl",
        "[1,1]", "#00FF7F", "Bambu > PLA > ?", "PLA Basic", "J", "_|_", "日本語 白色", "蓝色A", "café Ångström",
        "a\u0301", "\U0001f600 x", "tab\there", "line\nsecond\n\nfourth", "\n", "\r", "\x00", "\u00a0\u2013\u2014\u2026",
        *[chr(c) for c in range(160, 256)], *[chr(int(c)) for c in rng.integers(256, 0x3000, 20)],
        *["".join(chr(int(c)) for c in rng.integers(32, 127, int(rng.integers(2, 40)))) for _ in range(40)],
    ]
    font = ImageFont.load_default()
    probe = ImageDraw.Draw(Image.new("RGB", (4, 4)))
    for i, text in enumerate(texts):
        x, y = [(0, 0), (3, 5), (-4, -3), (90, 20)][i % 4]
        ops.append({"op": "textbbox", "args": [x, y, text], "expected": list(probe.textbbox((x, y), text, font=font))})
        mode = ("RGB", "RGBA", "L")[i % 3]
        drawing(mode, 120, 30, [["text", x, y, text, color(mode)]])
        if i % 5 == 0:
            drawing("RGBA", 50, 40, [["text", x, y, text, color("RGBA")]], "soft")


def main() -> None:
    deterministic()
    warnings.simplefilter("ignore")
    make_png()
    make_jpeg()
    make_webp()
    make_bmp()
    make_gif()
    make_tiff()
    make_other()
    make_ops()
    make_png_writer()
    make_draw()
    make_text()
    make_lab()
    make_regressions()
    save_npz(OUT / "files.npz", **files)
    save_json(OUT / "decode.json", decode)
    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "ops.json", ops)
    write_manifest(
        OUT, source="Synthetic samples made by this script with formulas and seeded random numbers",
        license="AGPL-3.0-only", extra={"pillow": Image.__version__},
    )
    total = sum(p.stat().st_size for p in OUT.iterdir())
    print(f"{len(files)} files, {len(decode)} decode cases, {len(ops)} operations, {total} bytes")


if __name__ == "__main__":
    main()
