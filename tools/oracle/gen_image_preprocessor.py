# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/image_preprocessor.py (the parts the API uses).

    tools/oracle/run.sh python tools/oracle/gen_image_preprocessor.py

Runs upstream ec3df716. Writes tests/fixtures/image_preprocessor/cases.json:
  inputs  small images made here with Pillow (base64 of the file bytes), and broken files
  crop    for each input and region: get_image_dimensions, then crop_image and the mode, size and pixel
          SHA-256 of the cropped PNG (read back with Pillow), or the error
  colors  analyze_recommended_colors for some inputs and widths
"""
from __future__ import annotations

import base64
import hashlib
import io
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, write_manifest
from PIL import Image

deterministic()

from core.image_preprocessor import ImagePreprocessor

OUT = FIXTURES / "image_preprocessor"


def gradient(width: int, height: int, channels: int) -> np.ndarray:
    y, x = np.mgrid[0:height, 0:width]
    planes = [(x * 37 + y * 11 + c * 53) % 256 for c in range(channels)]
    return np.stack(planes, axis=-1).astype(np.uint8)


def encode(image: Image.Image, fmt: str, **options: Any) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, fmt, **options)
    return buffer.getvalue()


def inputs() -> dict[str, tuple[str, bytes]]:
    rgb = Image.fromarray(gradient(23, 17, 3), "RGB")
    rgba = Image.fromarray(gradient(23, 17, 4), "RGBA")
    gray = Image.fromarray(gradient(23, 17, 1)[..., 0], "L")
    la = Image.fromarray(gradient(23, 17, 2), "LA")
    palette = rgb.quantize(16)
    palette_t = palette.copy()
    palette_t.info["transparency"] = 3
    return {
        "rgb_png": (".png", encode(rgb, "PNG")),
        "rgba_png": (".png", encode(rgba, "PNG")),
        "l_png": (".png", encode(gray, "PNG")),
        "la_png": (".png", encode(la, "PNG")),
        "p_png": (".png", encode(palette, "PNG")),
        "p_transparent_png": (".png", encode(palette_t, "PNG", transparency=3)),
        "one_bit_png": (".png", encode(gray.convert("1"), "PNG")),
        "rgb_bmp": (".bmp", encode(rgb, "BMP")),
        "rgb_gif": (".gif", encode(rgb, "GIF")),
        "not_image": (".png", b"this is not an image"),
        "empty": (".png", b""),
        "truncated_png": (".png", encode(rgb, "PNG")[:60]),
    }


REGIONS = [
    (0, 0, 100, 100), (2, 3, 5, 4), (22, 16, 5, 5), (30, 40, 5, 5), (-5, -7, 10, 10),
    (0, 0, 23, 17), (10, 5, 1, 1), (0, 0, 1000000, 3),
]


FOLDER = ""


def call(function, *args) -> dict[str, Any]:
    try:
        return {"result": function(*args)}
    except Exception as error:  # noqa: BLE001
        # The temporary folder is written as "<dir>", so no machine path is saved.
        return {"error": {"type": type(error).__name__, "message": str(error).replace(FOLDER, "<dir>")}}


def describe_png(path: str) -> dict[str, Any]:
    with Image.open(path) as image:
        image.load()
        pixels = np.asarray(image)
        return {
            "format": image.format, "mode": image.mode, "size": list(image.size),
            "pixels_sha256": hashlib.sha256(np.ascontiguousarray(pixels).tobytes()).hexdigest(),
        }


def main() -> None:
    made = inputs()
    crop_cases: list[dict[str, Any]] = []
    color_cases: list[dict[str, Any]] = []
    global FOLDER
    with tempfile.TemporaryDirectory() as folder:
        FOLDER = folder
        for name, (suffix, data) in made.items():
            path = Path(folder) / f"{name}{suffix}"
            path.write_bytes(data)
            dims = call(ImagePreprocessor.get_image_dimensions, str(path))
            if "result" in dims:
                dims = {"result": list(dims["result"])}
            for region in REGIONS:
                outcome = call(ImagePreprocessor.crop_image, str(path), *region)
                entry: dict[str, Any] = {"input": name, "region": list(region), "dimensions": dims}
                if "result" in outcome:
                    entry["cropped"] = describe_png(outcome["result"])
                    entry["cropped_dimensions"] = list(ImagePreprocessor.get_image_dimensions(outcome["result"]))
                    Path(outcome["result"]).unlink()
                else:
                    entry |= outcome
                crop_cases.append(entry)
            if name in {"rgb_png", "rgba_png", "p_png", "not_image"}:
                for width in (60.0, 10.0, 200.0):
                    color_cases.append({"input": name, "target_width_mm": width,
                                        **call(ImagePreprocessor.analyze_recommended_colors, str(path), width)})
        missing = call(ImagePreprocessor.get_image_dimensions, str(Path(folder) / "missing.png"))
    save_json(OUT / "cases.json", {
        "inputs": {name: {"suffix": suffix, "data": base64.b64encode(data).decode()} for name, (suffix, data) in made.items()},
        "crop": crop_cases,
        "colors": color_cases,
        "missing": missing,
    })
    write_manifest(OUT, source="Upstream ec3df716 outputs for inputs made by gen_image_preprocessor.py",
                   license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
