"""Image files for the vectorizer worker, and the SVG the desktop worker returns for each.

Runs upstream's own worker_vectorize (Pillow handoff, removal of EXIF, native loader, color profiles),
each file in a new process like the macOS desktop app. Only num_colors=5 on small images, so the
results mostly depend on the decoded pixels.
"""
from __future__ import annotations

import gzip
import io
import json
import struct
import subprocess
import sys
import zlib
from pathlib import Path


def worker() -> None:
    import os
    import shutil
    import config
    from api.workers.vectorizer_workers import worker_vectorize

    job = json.loads(sys.stdin.read())
    os.makedirs(config.TEMP_DIR, exist_ok=True)
    path = os.path.join(config.TEMP_DIR, "upload" + Path(job["file"]).suffix)
    shutil.copyfile(job["file"], path)
    try:
        result = worker_vectorize(path, job["params"])
        del result["metadata"]["elapsed_ms"]
        result["svg"] = Path(result.pop("svg_path")).read_text(encoding="utf-8")
        # These two wheels cannot be used in the same process.
        assert not any(name.split(".")[0] == "neroued_3mf" for name in sys.modules)
    except Exception as exc:  # noqa: BLE001 - recorded as the expected result
        result = {"error": type(exc).__name__, "message": str(exc)}
    result["input_removed"] = not os.path.exists(path)
    Path(job["out"]).write_text(json.dumps(result), encoding="utf-8")


if "--worker" in sys.argv:
    worker()
    raise SystemExit

import cv2
import numpy as np
from PIL import Image, ImageCms

from oracle_common import DATA, FIXTURES, write_manifest


def picture(w: int = 180, h: int = 140) -> np.ndarray:
    """RGB"""
    img = np.full((h, w, 3), (240, 235, 220), np.uint8)
    cv2.circle(img, (60, 70), 42, (30, 200, 60), -1, cv2.LINE_AA)
    cv2.rectangle(img, (95, 20), (165, 75), (230, 40, 30), -1)
    cv2.ellipse(img, (125, 110), (45, 18), 12, 0, 360, (20, 60, 210), -1, cv2.LINE_AA)
    return img


def s15(value: float) -> bytes:
    return struct.pack(">i", round(value * 65536))


def icc(space: bytes, pcs: bytes, kind: bytes, tags: dict[bytes, bytes]) -> bytes:
    """A minimal ICC v2 profile."""
    table, data, offset = b"", b"", 128 + 4 + 12 * len(tags)
    for name, content in tags.items():
        content += b"\0" * (-len(content) % 4)
        table += name + struct.pack(">II", offset + len(data), len(content))
        data += content
    body = struct.pack(">I", len(tags)) + table + data
    header = struct.pack(">I4sI4s4s4s", 128 + len(body), b"\0" * 4, 0x02400000, kind, space, pcs)
    header += struct.pack(">6H", 2026, 1, 1, 0, 0, 0) + b"acsp" + b"\0" * 28
    header += s15(0.9642) + s15(1.0) + s15(0.8249)
    return header.ljust(128, b"\0") + body


def text_tag(text: str) -> bytes:
    raw = text.encode() + b"\0"
    return b"desc" + b"\0" * 4 + struct.pack(">I", len(raw)) + raw + b"\0" * 78


def wide_gamut_profile() -> bytes:
    """Display P3 primaries (adapted to D50) with gamma 1.8."""
    xyz = lambda *v: b"XYZ " + b"\0" * 4 + b"".join(map(s15, v))
    curve = b"curv" + b"\0" * 4 + struct.pack(">IH", 1, round(1.8 * 256))
    return icc(b"RGB ", b"XYZ ", b"mntr", {
        b"desc": text_tag("Lumina test wide gamut"),
        b"wtpt": xyz(0.9642, 1.0, 0.8249),
        b"rXYZ": xyz(0.51512, 0.2412, -0.00105), b"gXYZ": xyz(0.29198, 0.69225, 0.04189),
        b"bXYZ": xyz(0.1571, 0.06657, 0.78407),
        b"rTRC": curve, b"gTRC": curve, b"bTRC": curve,
    })


def cmyk_profile() -> bytes:
    """A CMYK -> Lab lut8 table from a simple ink model."""
    grid = 5
    steps = np.linspace(0, 1, grid)
    c, m, y, k = np.meshgrid(steps, steps, steps, steps, indexing="ij")
    rgb = np.stack([(1 - c) * (1 - k), (1 - m * 0.9) * (1 - k), (1 - y * 0.8) * (1 - k)], -1)
    srgb, lab_profile = ImageCms.createProfile("sRGB"), ImageCms.createProfile("LAB")
    flat = Image.fromarray(np.rint(rgb.reshape(1, -1, 3) * 255).astype(np.uint8))
    lab = np.asarray(ImageCms.profileToProfile(flat, srgb, lab_profile, outputMode="LAB")).astype(np.int16)
    lab[..., 1:] = (lab[..., 1:].astype(np.int8).astype(np.int16) + 128)
    ramp = bytes(range(256))
    lut = b"mft1" + b"\0" * 4 + bytes([4, 3, grid, 0])
    lut += b"".join(s15(v) for v in (1, 0, 0, 0, 1, 0, 0, 0, 1))
    lut += ramp * 4 + lab.astype(np.uint8).tobytes() + ramp * 3
    return icc(b"CMYK", b"Lab ", b"prtr", {b"desc": text_tag("Lumina test CMYK"), b"A2B0": lut})


def gray_tiff(array: np.ndarray, order: str, sample_format: int) -> bytes:
    """An uncompressed one-strip gray TIFF with any sample type and byte order."""
    h, w = array.shape
    data = array.astype(array.dtype.newbyteorder(order)).tobytes()
    bits = array.dtype.itemsize * 8
    tags = [(256, 4, w), (257, 4, h), (258, 3, bits), (259, 3, 1), (262, 3, 1), (273, 4, 8),
            (277, 3, 1), (278, 4, h), (279, 4, len(data)), (339, 3, sample_format)]
    out = (b"II" if order == "<" else b"MM") + struct.pack(order + "HI", 42, 8 + len(data)) + data
    out += struct.pack(order + "H", len(tags))
    for tag, kind, value in tags:
        packed = struct.pack(order + "HH", value, 0) if kind == 3 else struct.pack(order + "I", value)
        out += struct.pack(order + "HHI", tag, kind, 1) + packed
    return out + struct.pack(order + "I", 0)


def png_chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def files() -> dict[str, bytes]:
    rgb = picture()
    y, x = np.mgrid[0:rgb.shape[0], 0:rgb.shape[1]]
    alpha = np.clip((1 - np.hypot((x - 90) / 85, (y - 70) / 66)) * 600, 0, 255).astype(np.uint8)
    rgba = Image.fromarray(np.dstack([rgb, alpha]))
    image, gray = Image.fromarray(rgb), Image.fromarray(cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY))
    gray16 = np.asarray(gray).astype(np.uint16) * 256 + np.asarray(gray)
    out: dict[str, bytes] = {}

    def save(name: str, im: Image.Image, fmt: str, **options) -> None:
        buffer = io.BytesIO()
        im.save(buffer, fmt, **options)
        out[name] = buffer.getvalue()

    def encode(name: str, array: np.ndarray) -> None:
        out[name] = cv2.imencode(Path(name).suffix, array)[1].tobytes()

    orientation = Image.Exif()
    orientation[274] = 6
    save("rgb.png", image, "PNG")
    save("rgba.png", rgba, "PNG")
    save("gray.png", gray, "PNG")
    save("gray_alpha.png", rgba.convert("LA"), "PNG")
    save("palette.png", image.quantize(8), "PNG")
    save("palette_transparent.png", image.quantize(8), "PNG", transparency=0)
    save("rgb_transparent.png", image, "PNG", transparency=(240, 235, 220))
    save("one_bit.png", gray.convert("1", dither=0), "PNG")
    save("interlace_orientation.png", image, "PNG", exif=orientation)
    encode("gray16.png", gray16)
    encode("bgra16.png", cv2.cvtColor(np.asarray(rgba), cv2.COLOR_RGBA2BGRA).astype(np.uint16) * 257)
    save("rgb.jpg", image, "JPEG", quality=92)
    save("rgb_420_progressive.jfif", image, "JPEG", quality=85, subsampling=2, progressive=True)
    save("gray.jpg", gray, "JPEG", quality=92)
    save("orientation.jpg", image, "JPEG", quality=92, exif=orientation)
    srgb = bytearray(ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes())
    srgb[24:36] = struct.pack(">6H", 2026, 1, 1, 0, 0, 0)  # lcms2 writes the current time
    save("srgb_profile.jpg", image, "JPEG", quality=92, icc_profile=bytes(srgb))
    save("wide_gamut.jpg", image, "JPEG", quality=92, icc_profile=wide_gamut_profile())
    save("wide_gamut_orientation.jpg", image, "JPEG", quality=92, exif=orientation,
         icc_profile=wide_gamut_profile())
    save("gray_rgb_profile.jpg", gray, "JPEG", quality=92, icc_profile=wide_gamut_profile())
    save("broken_profile.jpg", image, "JPEG", quality=92, icc_profile=b"not a profile" * 20)
    save("cmyk.jpg", image.convert("CMYK"), "JPEG", quality=92)
    save("cmyk_profile.jpg", image.convert("CMYK"), "JPEG", quality=92, icc_profile=cmyk_profile())
    save("rgb.bmp", image, "BMP")
    save("rgba.bmp", rgba, "BMP")
    save("palette.bmp", image.quantize(8), "BMP")
    save("rgb.webp", image, "WEBP", quality=90)
    save("rgba_lossless.webp", rgba, "WEBP", lossless=True)
    save("orientation.webp", image, "WEBP", lossless=True, exif=orientation)
    save("webp_named.png", image, "WEBP", lossless=True)
    save("rgb.tif", image, "TIFF", compression="tiff_lzw")
    save("rgba.tiff", rgba, "TIFF")
    save("palette.tif", image.quantize(8), "TIFF")
    save("cmyk.tif", image.convert("CMYK"), "TIFF")
    save("orientation.tif", image, "TIFF", tiffinfo={274: 6})
    save("gray16.tif", Image.fromarray(gray16), "TIFF")
    out["gray16_big_endian.tif"] = gray_tiff(gray16, ">", 1)
    signed = gray16.astype(np.int32) - 20000
    for order, name in (("<", "little"), (">", "big")):
        out[f"signed16_{name}_endian.tif"] = gray_tiff(signed.astype(np.int16), order, 2)
    out["int32.tif"] = gray_tiff((gray16 // 200).astype(np.int32), "<", 2)
    out["float32.tif"] = gray_tiff((gray16 / 300).astype(np.float32), "<", 3)
    save("palette.gif", image.quantize(8), "GIF")
    out["truncated.png"] = out["rgb.png"][: len(out["rgb.png"]) // 2]
    out["truncated.webp"] = out["rgb.webp"][: len(out["rgb.webp"]) // 2]
    out["truncated_orientation.jpg"] = out["orientation.jpg"][: len(out["orientation.jpg"]) // 2]
    # The worker copies PNG files without eXIf and keeps everything else: 16 bits, color profile.
    save("profile_orientation.png", image, "PNG", exif=orientation, icc_profile=wide_gamut_profile())
    exif = png_chunk(b"eXIf", orientation.tobytes().removeprefix(b"Exif\0\0"))
    out["bgra16_orientation.png"] = out["bgra16.png"][:33] + exif + out["bgra16.png"][33:]
    # It does not copy damaged files: a wrong checksum, a truncated file and data after the end.
    for name in ("rgb", "interlace_orientation"):
        damaged = bytearray(out[f"{name}.png"])
        damaged[damaged.index(b"IDAT") + 5] ^= 0xFF  # also breaks the zlib header
        out[f"{name}_damaged.png"] = bytes(damaged)
    out["interlace_orientation_truncated.png"] = out["interlace_orientation.png"][:-20]
    out["interlace_orientation_trailing.png"] = out["interlace_orientation.png"] + b"x"
    out["garbage.png"] = b"this is not an image"
    out["empty.png"] = b""
    return out


def main() -> None:
    out = FIXTURES / "vectorizer-files"
    (out / "files").mkdir(parents=True, exist_ok=True)
    expected = {}
    for name, data in files().items():
        path = out / "files" / name
        path.write_bytes(data)
        result = DATA / "result.json"
        result.unlink(missing_ok=True)
        params = {"num_colors": 5}
        subprocess.run([sys.executable, __file__, "--worker"], check=True, capture_output=True, text=True,
                       input=json.dumps({"file": str(path), "params": params, "out": str(result)}))
        expected[name] = json.loads(result.read_text(encoding="utf-8"))
        info = expected[name]
        print(name, info.get("error") or (info["width"], info["height"], info["num_shapes"], info["palette"]),
              info.get("message", ""), flush=True)
    text = json.dumps(expected, ensure_ascii=False, separators=(",", ":"))
    (out / "expected.json.gz").write_bytes(gzip.compress(text.encode(), 9, mtime=0))
    # api.json and web-output.json are in the manifest if they already exist, so run this script last.
    write_manifest(out, source="generated by this script", license="AGPL-3.0-only")


main()
