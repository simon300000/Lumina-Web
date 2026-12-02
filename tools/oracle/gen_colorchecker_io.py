# SPDX-License-Identifier: AGPL-3.0-only
"""References for core/colorchecker_adapter.decode_colorchecker_file and core/colorchecker/image_io
(rules: tests/fixtures/colorchecker_io/rules.json).

    tools/oracle/run.sh python tools/oracle/gen_colorchecker_io.py

Writes the small input files it makes to tests/fixtures/colorchecker_io/files/, and results to
tests/fixtures/colorchecker_io/cases.json. Also reads (and does not change) a few files of
tests/fixtures/heicraw/: run gen_heicraw_raw.py and gen_heicraw_heif.py first.
"""
import io

import cv2
import numpy as np
from PIL import Image

from oracle_common import FIXTURES, array_digest, deterministic, save_json, sha256_file

deterministic()
from core import colorchecker_adapter as adapter  # noqa: E402
from core.colorchecker import image_io  # noqa: E402

OUT = FIXTURES / "colorchecker_io"
FILES = OUT / "files"
rng = np.random.default_rng(20261202)


def noise(height, width, channels=3, dtype=np.uint8, high=256):
    shape = (height, width) if channels == 1 else (height, width, channels)
    return rng.integers(0, high, shape, dtype=np.int64).astype(dtype)


def saved(image, format_, **options):
    out = io.BytesIO()
    image.save(out, format_, **options)
    return out.getvalue()


def attempt(function):
    try:
        return function()
    except Exception as exc:  # noqa: BLE001 - the error is the result
        return {"error": type(exc).__name__, "message": str(exc)}


def describe(array):
    return {"shape": list(array.shape), "dtype": str(array.dtype), "sha256": array_digest(array)}


def made_files():
    rgb = Image.fromarray(noise(17, 23))
    exif = Image.Exif()
    exif[0x0112] = 6
    files = {
        "rgb.png": saved(rgb, "PNG"),
        "rgba.png": saved(Image.fromarray(noise(9, 11, 4)), "PNG"),
        "palette.png": saved(rgb.convert("P", palette=Image.Palette.ADAPTIVE, colors=16), "PNG"),
        "gray16.png": saved(Image.fromarray(noise(8, 10, 1, np.uint16, 65536)), "PNG"),
        "la.png": saved(Image.fromarray(noise(8, 10, 2)), "PNG"),
        "photo.jpg": saved(rgb, "JPEG", quality=90),
        "exif6.jpg": saved(rgb, "JPEG", quality=95, exif=exif.tobytes()),
        "cmyk.jpg": saved(rgb.convert("CMYK"), "JPEG"),
        "image.bmp": saved(rgb, "BMP"),
        "image.gif": saved(rgb, "GIF"),
        "image.tif": saved(rgb, "TIFF"),
        "image.webp": saved(rgb, "WEBP", lossless=True),
        "empty.jpg": b"",
        "garbage.png": noise(1, 300, 1).tobytes(),
    }
    jpeg = files["photo.jpg"]
    files["truncated.jpg"] = jpeg[: len(jpeg) * 2 // 3]
    # Pillow cannot open Radiance HDR; cv2.imread can.
    ok, hdr = cv2.imencode(".hdr", noise(6, 7, 3, np.float32, 4) / np.float32(3))
    assert ok
    files["radiance.hdr"] = hdr.tobytes()
    # A standard name: the cv2.imread fallback reads it.
    files["radiance.png"] = files["radiance.hdr"]
    return files


# (name of the file for decode_colorchecker_file, file in tests/fixtures, mime type)
OTHER = [
    ("photo.heic", "heicraw/heif/brand_mif1.heic", "application/octet-stream"),
    ("chart.dng", "heicraw/raw/bayer_rggb.dng", "application/octet-stream"),
    ("CHART.NEF", "heicraw/raw/bayer_rggb.dng", "application/octet-stream"),
    ("chart", "heicraw/raw/bayer_rggb.dng", "application/octet-stream"),
    ("chart", "heicraw/raw/bayer_rggb.dng", "image/x-adobe-dng"),
    ("chart.png", "heicraw/raw/bayer_rggb.dng", "application/octet-stream"),
    ("bad.dng", "heicraw/raw/bad_garbage.dng", "application/octet-stream"),
    ("empty.dng", "heicraw/raw/bad_empty.dng", "application/octet-stream"),
]


def decode(path, file_name, mime_type):
    """The result of decode_colorchecker_file and which decoders ran."""
    calls = []
    standard, raw = image_io.decode_standard_image_file, image_io.decode_raw_image_file

    def standard_logged(*args, **kwargs):
        result = standard(*args, **kwargs)
        calls.append("standard:" + ("none" if result is None else "image"))
        return result

    def raw_logged(*args, **kwargs):
        calls.append("raw")
        return raw(*args, **kwargs)

    image_io.decode_standard_image_file, image_io.decode_raw_image_file = standard_logged, raw_logged
    try:
        def run():
            decoded = adapter.decode_colorchecker_file(str(path), file_name=file_name, mime_type=mime_type)
            return {**describe(decoded.image_bgr), "source_type": decoded.source_type}

        result = attempt(run)
    finally:
        image_io.decode_standard_image_file, image_io.decode_raw_image_file = standard, raw

    def pillow():
        with Image.open(path) as image:
            image.load()
        return True

    # Whether Pillow alone opens the file: tells the Pillow path from the cv2.imread fallback.
    return {"file_name": file_name, "mime_type": mime_type, "result": result, "calls": calls,
            "pillow_opens": attempt(pillow) is True}


def display_cases():
    floats = np.array([[[-1.0, 0.0, 0.4], [0.6, 254.5, 255.0]], [[255.9, 300.0, np.nan], [np.inf, -np.inf, 1e10]]])
    arrays = {
        "uint8": noise(3, 4, 3),
        "uint16": noise(3, 4, 3, np.uint16, 65536),
        "int16": np.array([[[-300, -1, 0], [1, 255, 256]]], np.int16),
        "int32": np.array([[[-70000, 128, 70000]]], np.int32),
        "float32": floats.astype(np.float32),
        "float64": floats,
        "gray_uint16": noise(2, 3, 1, np.uint16, 65536),
    }
    out = {}
    for name, array in arrays.items():
        def run(array=array):
            result = image_io.image_to_uint8_display(array)
            return {"dtype": str(result.dtype), "shape": list(result.shape), "values": result.ravel().tolist(),
                    "same_object": result is array}

        out[name] = {"input": {"dtype": str(array.dtype), "shape": list(array.shape),
                               "values": [None if not np.isfinite(v) else v for v in array.ravel().tolist()]
                               if array.dtype.kind == "f" else array.ravel().tolist(),
                               "nonfinite": [("nan" if np.isnan(v) else "inf" if v > 0 else "-inf")
                                             if not np.isfinite(v) else None for v in array.ravel().tolist()]
                               if array.dtype.kind == "f" else None},
                     "output": attempt(run)}
    return out


def jpeg_cases(bgr):
    inputs = {
        "bgr": bgr,
        "bgr16": bgr.astype(np.uint16) * 257,
        "gray": bgr[..., 0].copy(),
        "bgra": np.dstack([bgr, bgr[..., :1]]),
        "two_channels": bgr[..., :2].copy(),
    }
    arrays = {}
    out = {}
    for name, image in inputs.items():
        arrays[name] = image
        for quality in (95, 50):
            def run(image=image, quality=quality):
                data = image_io.encode_jpeg_bytes(image, quality=quality)
                return {"size": len(data), "sha256": __import__("hashlib").sha256(data).hexdigest()}

            out[f"{name}.q{quality}"] = attempt(run)
    return out, arrays


def main():
    FILES.mkdir(parents=True, exist_ok=True)
    decoded = []
    for name, data in made_files().items():
        path = FILES / name
        path.write_bytes(data)
        decoded.append({"file": f"colorchecker_io/files/{name}", **decode(path, name, "application/octet-stream")})
    for name, source, mime in OTHER:
        decoded.append({"file": source, **decode(FIXTURES / source, name, mime)})

    bgr = image_io.decode_standard_image_file(FILES / "rgb.png")
    jpeg, inputs = jpeg_cases(bgr)
    np.savez_compressed(OUT / "jpeg_inputs.npz", **inputs)

    names = ["photo.jpg", "x.JPEG", "x.heic", "x.dng", "X.CR3", "x.raw", "x.txt", "x", "", "dir.dng/x",
             "x.tar.gz", ".dng"]
    mimes = ["application/octet-stream", "", "image/jpeg", "image/x-canon-cr2", "image/dng", "image/x-raw",
             "IMAGE/X-RAW", "application/x-raw-data", "text/plain"]
    looks = [[mime, name, image_io.looks_like_raw_input(mime, name)] for mime in mimes for name in names]

    save_json(OUT / "cases.json", {
        "generator": "tools/oracle/gen_colorchecker_io.py",
        "inputs": {p.name: sha256_file(p) for p in sorted(FILES.iterdir())},
        "raw_extensions": sorted(image_io.RAW_EXTENSIONS),
        "standard_extensions": sorted(image_io.STANDARD_IMAGE_EXTENSIONS),
        "errors": {cls.__name__: [base.__name__ for base in cls.__mro__[1:]]
                   for cls in (adapter.ColorCheckerUnavailableError, adapter.ColorCheckerCalibrationError)},
        "decode": decoded,
        "display": display_cases(),
        "jpeg": jpeg,
        "looks_like_raw_input": looks,
    })
    for case in decoded:
        print(case["file_name"].ljust(14), case["calls"], case["pillow_opens"], case["result"])
    print(jpeg)


if __name__ == "__main__":
    main()
