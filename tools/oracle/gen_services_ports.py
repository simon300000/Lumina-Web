# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results for the entry points that services connects at engine start (api/ports_wiring.ts).

Run: ``tools/oracle/run.sh python tools/oracle/gen_services_ports.py``. Output: ``tests/fixtures/services/ports/``.
All sample images are made here with Pillow. Nothing uses the network.

- ``print_photos.json``: ``api.routers.contributions._clean_and_verify_print_photo(value)`` for each sample.
  ``result`` is ``{"ok": <returned text>}`` or ``{"error": [<type>, <message>]}``.
- ``heightmap.json``: ``POST /api/system/validate-heightmap`` (status and body).
- ``browser_preview.json``: ``POST /api/system/image-preview`` (status, body without ``preview_url``) and, for
  200, the served file: ``same_as_upload`` (bytes unchanged), and Pillow's reading of it (format, mode, size and
  SHA-256 of ``convert("RGBA").tobytes()``).

Comparison rules (written before any web result existed): everything listed above is compared exactly:
status codes, details, error types and messages, widths and heights, ``same_as_upload``, and the format, mode,
size and RGBA digest of the served file. Differences that the priority rules allow (error text of rare files)
must be listed as known differences in the test, never by changing these files.
"""
from __future__ import annotations

import base64
import hashlib
import io
import shutil
import warnings

import numpy as np

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

deterministic()
OUT = FIXTURES / "services" / "ports"
WORK = DATA / "services_ports"
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)
shutil.rmtree(OUT, ignore_errors=True)
OUT.mkdir(parents=True)

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

from api import dependencies  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.routers import contributions as contributions_router  # noqa: E402
from api.routers import system as system_module  # noqa: E402

REGISTRY = FileRegistry()
app = FastAPI()
app.include_router(system_module.router)
app.dependency_overrides[dependencies.get_file_registry] = lambda: REGISTRY
client = TestClient(app, base_url="http://127.0.0.1:8000")


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def pattern(mode: str, size: tuple[int, int]) -> Image.Image:
    """A deterministic image whose pixels differ, so a wrong rotation changes the digest."""
    width, height = size
    y, x = np.mgrid[0:height, 0:width]
    r = (x * 37 + y * 11) % 256
    g = (x * 5 + y * 53) % 256
    b = (x * y + 17) % 256
    rgb = Image.fromarray(np.dstack([r, g, b]).astype(np.uint8), "RGB")
    if mode == "RGB":
        return rgb
    if mode == "RGBA":
        alpha = Image.fromarray(((x * 29 + y * 7) % 256).astype(np.uint8), "L")
        image = rgb.copy()
        image.putalpha(alpha)
        return image
    if mode == "I;16":
        return Image.fromarray(((x * 977 + y * 4099) % 65536).astype(np.uint16))
    if mode == "I":
        return Image.fromarray(((x * 977 + y * 4099) % 70000 - 3000).astype(np.int32))
    if mode == "F":
        return Image.fromarray(((x * 0.75 + y * 1.5) % 300).astype(np.float32))
    return rgb.convert(mode)


def encode(image: Image.Image, fmt: str, **kwargs) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format=fmt, **kwargs)
    return buffer.getvalue()


def exif_with(orientation: int) -> bytes:
    exif = Image.Exif()
    exif[274] = orientation
    return exif.tobytes()


def plain(size: tuple[int, int], mode: str = "L", fmt: str = "PNG") -> bytes:
    """A single color image that compresses well, for the size limits."""
    return encode(Image.new(mode, size, 7), fmt)


def animated(fmt: str) -> bytes:
    frames = [pattern("RGB", (6, 5)).point(lambda v, i=i: (v + 60 * i) % 256) for i in range(3)]
    return encode(frames[0], fmt, save_all=True, append_images=frames[1:], duration=100, loop=0)


small = pattern("RGB", (7, 5))
jpeg = encode(small, "JPEG", quality=90)
png = encode(small, "PNG")

# --------------------------------------------------------------------------------------------- print photos

PHOTO_SAMPLES: dict[str, bytes] = {
    "png_rgb": png,
    "png_rgba": encode(pattern("RGBA", (7, 5)), "PNG"),
    "png_l": encode(pattern("L", (7, 5)), "PNG"),
    "png_p": encode(pattern("P", (7, 5)), "PNG"),
    "png_16bit": encode(pattern("I;16", (7, 5)), "PNG"),
    "jpeg": jpeg,
    "jpeg_cmyk": encode(pattern("CMYK", (7, 5)), "JPEG"),
    "jpeg_orientation_6": encode(small, "JPEG", exif=exif_with(6)),
    "webp_lossy": encode(small, "WEBP", quality=80),
    "webp_lossless": encode(pattern("RGBA", (7, 5)), "WEBP", lossless=True),
    "gif_static": encode(pattern("P", (7, 5)), "GIF"),
    "bmp": encode(small, "BMP"),
    "tiff": encode(small, "TIFF"),
    "ppm": encode(small, "PPM"),
    "tga": encode(small, "TGA"),
    "ico": encode(pattern("RGBA", (16, 16)), "ICO"),
    "animated_png": animated("PNG"),
    "animated_gif": animated("GIF"),
    "animated_webp": animated("WEBP"),
    "pixels_16m": plain((4000, 4000)),
    "pixels_over_16m": plain((4001, 4000)),
    "bomb_warning": plain((10000, 9000)),
    "bomb_error": plain((13500, 13500)),
    "truncated_jpeg": encode(pattern("RGB", (64, 64)), "JPEG")[:400],
    "truncated_png": encode(pattern("RGB", (64, 64)), "PNG")[:300],
    "png_bad_crc": png[:-5] + bytes([png[-5] ^ 0xFF]) + png[-4:],
    "png_header_only": png[:33],
    "text": b"not an image",
    "zeros": bytes(64),
}


def check_photo(value: str) -> dict:
    try:
        return {"ok": contributions_router._clean_and_verify_print_photo(value)}
    except Exception as exc:  # noqa: BLE001 - the type is part of the reference
        return {"error": [type(exc).__name__, str(exc)]}


def pillow_format(data: bytes) -> str | None:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        try:
            with Image.open(io.BytesIO(data)) as image:
                return image.format
        except Exception:  # noqa: BLE001
            return None


photos = []
for name, data in PHOTO_SAMPLES.items():
    value = b64(data)
    photos.append({"name": name, "value": value, "pillow_format": pillow_format(data), "result": check_photo(value)})
# Text forms of the value.
for name, value in {
    "data_url": "data:image/png;base64," + b64(png),
    "data_url_other_type": "data:image/webp;base64," + b64(png),
    "not_data_url": "data:text/plain;base64," + b64(png),
    "bad_padding": b64(png)[:-2],
    "bad_character": b64(png)[:8] + "*" + b64(png)[9:],
    "whitespace": b64(png)[:8] + " " + b64(png)[8:],
    "empty_after_prefix": "data:image/png;base64,",
    "non_ascii": "é" + b64(png)[1:],
}.items():
    photos.append({"name": name, "value": value, "pillow_format": None, "result": check_photo(value)})
# Long values are stored as the number of zero bytes that they encode.
for name, zeros in {"oversized": 1024 * 1024 + 1, "exactly_1mb_zeros": 1024 * 1024}.items():
    photos.append({"name": name, "zeros": zeros, "pillow_format": None, "result": check_photo(b64(bytes(zeros)))})
save_json(OUT / "print_photos.json", photos)

# ------------------------------------------------------------------------------------------------ heightmap

HEIGHTMAP_SAMPLES: list[tuple[str, str, str, bytes]] = [
    ("png_l", "h.png", "image/png", encode(pattern("L", (9, 6)), "PNG")),
    ("png_rgb", "h.png", "image/png", encode(pattern("RGB", (9, 6)), "PNG")),
    ("png_rgba", "h.PNG", "image/png", encode(pattern("RGBA", (9, 6)), "PNG")),
    ("png_16bit", "h.png", "image/png", encode(pattern("I;16", (9, 6)), "PNG")),
    ("png_p", "h.png", "image/png", encode(pattern("P", (9, 6)), "PNG")),
    ("jpeg", "h.jpg", "image/jpeg", encode(pattern("RGB", (9, 6)), "JPEG")),
    ("jpeg_cmyk", "h.jpeg", "image/jpeg", encode(pattern("CMYK", (9, 6)), "JPEG")),
    ("jpeg_orientation_6", "h.jpg", "image/jpeg", encode(pattern("RGB", (9, 6)), "JPEG", exif=exif_with(6))),
    ("bmp", "h.bmp", "image/bmp", encode(pattern("RGB", (9, 6)), "BMP")),
    ("tiff", "h.tif", "image/tiff", encode(pattern("RGB", (9, 6)), "TIFF")),
    ("tiff_16bit", "h.tiff", "image/tiff", encode(pattern("I;16", (9, 6)), "TIFF")),
    ("tiff_float", "h.tiff", "image/tiff", encode(pattern("F", (9, 6)), "TIFF")),
    ("webp_named_png", "h.png", "image/png", encode(pattern("RGB", (9, 6)), "WEBP", lossless=True)),
    ("gif_named_png", "h.png", "image/png", encode(pattern("P", (9, 6)), "GIF")),
    ("large", "h.png", "image/png", plain((3000, 2000))),
    ("one_pixel", "h.png", "image/png", plain((1, 1))),
    ("truncated_png", "h.png", "image/png", encode(pattern("RGB", (64, 64)), "PNG")[:300]),
    ("truncated_jpeg", "h.jpg", "image/jpeg", encode(pattern("RGB", (64, 64)), "JPEG")[:400]),
    ("text", "h.png", "image/png", b"not an image"),
    ("empty", "h.png", "image/png", b""),
    ("gif_suffix", "h.gif", "image/gif", encode(pattern("P", (9, 6)), "GIF")),
    ("webp_mime", "h.png", "image/webp", encode(pattern("RGB", (9, 6)), "PNG")),
]


def post(path: str, filename: str, mime: str, data: bytes):
    return client.post(path, files={"file": (filename, data, mime)})


heightmaps = []
for name, filename, mime, data in HEIGHTMAP_SAMPLES:
    response = post("/api/system/validate-heightmap", filename, mime, data)
    heightmaps.append({"name": name, "filename": filename, "type": mime, "data": b64(data),
                       "status": response.status_code, "body": response.json()})
save_json(OUT / "heightmap.json", heightmaps)

# -------------------------------------------------------------------------------------------- image preview

PREVIEW_SAMPLES: list[tuple[str, str, str, bytes]] = [
    ("png_rgb", "a.png", "image/png", png),
    ("png_rgba", "a.png", "image/png", encode(pattern("RGBA", (7, 5)), "PNG")),
    ("png_orientation_6", "a.png", "image/png", encode(small, "PNG", exif=exif_with(6))),
    ("png_orientation_1", "a.png", "image/png", encode(small, "PNG", exif=exif_with(1))),
    ("jpeg", "a.jpg", "image/jpeg", jpeg),
    ("jpeg_orientation_3", "a.jpg", "image/jpeg", encode(small, "JPEG", exif=exif_with(3))),
    ("jpeg_orientation_6", "a.jpeg", "image/jpeg", encode(small, "JPEG", exif=exif_with(6))),
    ("jpeg_orientation_8", "a.jfif", "image/jpeg", encode(small, "JPEG", exif=exif_with(8))),
    ("jpeg_cmyk", "a.jpg", "image/jpeg", encode(pattern("CMYK", (7, 5)), "JPEG")),
    ("jpeg_l", "a.jpg", "image/jpeg", encode(pattern("L", (7, 5)), "JPEG")),
    ("webp_rgba", "a.webp", "image/webp", encode(pattern("RGBA", (7, 5)), "WEBP", lossless=True)),
    ("bmp", "a.bmp", "image/bmp", encode(small, "BMP")),
    ("gif_p", "a.gif", "image/gif", encode(pattern("P", (7, 5)), "GIF", transparency=3)),
    ("tiff_rgb", "a.tif", "image/tiff", encode(small, "TIFF")),
    ("tiff_16bit", "a.tiff", "image/tiff", encode(pattern("I;16", (7, 5)), "TIFF")),
    ("tiff_i32", "a.tiff", "image/tiff", encode(pattern("I", (7, 5)), "TIFF")),
    ("tiff_float", "a.tiff", "image/tiff", encode(pattern("F", (7, 5)), "TIFF")),
    ("png_named_jpg", "a.jpg", "image/jpeg", png),
    ("truncated_png", "a.png", "image/png", encode(pattern("RGB", (64, 64)), "PNG")[:300]),
    ("truncated_jpeg", "a.jpg", "image/jpeg", encode(pattern("RGB", (64, 64)), "JPEG")[:400]),
    ("text", "a.png", "image/png", b"not an image"),
    ("svg", "a.svg", "image/svg+xml", b'<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'),
    ("bomb_error_png", "a.png", "image/png", plain((13500, 13500))),
    ("unsupported_suffix", "a.xyz", "image/png", png),
]


def served_file(file_id: str, upload: bytes) -> dict:
    path, _name = REGISTRY.resolve(file_id)
    with open(path, "rb") as handle:
        data = handle.read()
    info: dict = {"same_as_upload": data == upload}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        with Image.open(io.BytesIO(data)) as image:
            info.update(format=image.format, mode=image.mode, size=list(image.size),
                        rgba_sha256=hashlib.sha256(image.convert("RGBA").tobytes()).hexdigest())
    return info


previews = []
for name, filename, mime, data in PREVIEW_SAMPLES:
    try:
        response = post("/api/system/image-preview", filename, mime, data)
        status, body = response.status_code, response.json()
    except Exception as exc:  # noqa: BLE001 - TestClient raises server errors
        status, body = 500, {"_exception": [type(exc).__name__, str(exc)]}
    case = {"name": name, "filename": filename, "type": mime, "data": b64(data), "status": status}
    if status == 200:
        file_id = body.pop("preview_url").removeprefix("/api/files/")
        case["body"] = body
        case["file"] = served_file(file_id, data)
    else:
        case["body"] = body
    previews.append(case)
save_json(OUT / "browser_preview.json", previews)

write_manifest(OUT, source="Lumina-Layers ec3df716 api/routers/{contributions,system}.py run in the oracle sandbox",
               license="AGPL-3.0-only")
print("done", {p.name: p.stat().st_size for p in OUT.iterdir()})
