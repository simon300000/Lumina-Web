# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of resvg-py 0.5.0 and upstream's rasterize_svg.

    tools/oracle/run.sh python tools/oracle/gen_heicraw_svg.py

resvg-py scans the system fonts for every SVG with a <text> element unless skip_system_fonts is set.
This script must never scan them: SVG files with text only use that option and one given font file, and
never go through upstream, which does not set the option.
"""
import base64
import gzip
import io
import re

import numpy as np
import resvg_py
from PIL import Image, ImageFont

from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json, save_npz

deterministic()
from core.pipeline.processing_ops import svg_rasterizer  # noqa: E402

OUT = FIXTURES / "heicraw"
SVG = OUT / "svg"
NS = 'xmlns="http://www.w3.org/2000/svg"'
_svg_to_bytes = resvg_py.svg_to_bytes


# The only file that Python cannot decompress. It holds no SVG at all.
BAD_GZIP = b"\x1f\x8b\x08\0broken"


def has_text(data: bytes) -> bool:
    if data == BAD_GZIP:
        return False
    if data[:2] == b"\x1f\x8b":
        data = gzip.decompress(data)
    # Entities or namespaces could hide the element name, so be stricter than resvg-py.
    return re.search(rb"text", data, re.I) is not None or b"<!ENTITY" in data


def guarded(*args, **kwargs):
    with open(kwargs["svg_path"], "rb") as file:
        if has_text(file.read()) and not kwargs.get("skip_system_fonts"):
            raise SystemExit(f"refusing to scan system fonts for {kwargs['svg_path']}")
    return _svg_to_bytes(*args, **kwargs)


svg_rasterizer.resvg_py.svg_to_bytes = guarded


def png_data_url():
    y, x = np.mgrid[0:9, 0:13]
    buffer = io.BytesIO()
    Image.fromarray(np.stack([x * 19, y * 28, x * y * 2, 255 - x * 9], -1).astype(np.uint8)).save(buffer, "PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


def extra():
    shapes = '<circle cx="30" cy="20" r="17.3" fill="#c33" fill-opacity=".6"/><path d="M3 35 Q30 1 57 35Z" fill="#24a"/>'
    return {
        "physical_units.svg": f'<svg {NS} width="24mm" height="1.5cm" viewBox="0 0 60 40">{shapes}</svg>'.encode(),
        "no_size.svg": f"<svg {NS}>{shapes}</svg>".encode(),
        "percent_size.svg": f'<svg {NS} width="100%" height="100%" viewBox="0 0 60 40">{shapes}</svg>'.encode(),
        "filters.svg": (f'<svg {NS} viewBox="0 0 60 40"><filter id="f"><feGaussianBlur stdDeviation="1.7"/>'
                        f'<feOffset dx="2" dy="1"/></filter><g filter="url(#f)">{shapes}</g></svg>').encode(),
        "blend_layers.svg": (f'<svg {NS} viewBox="0 0 60 40"><rect width="60" height="40" fill="#fd6"/>'
                             f'<g opacity=".7" style="mix-blend-mode:multiply">{shapes}</g></svg>').encode(),
        "embedded_png.svg": (f'<svg {NS} viewBox="0 0 60 40"><image x="4" y="3" width="50" height="33" '
                             f'href="{png_data_url()}"/></svg>').encode(),
        "missing_file_image.svg": (f'<svg {NS} viewBox="0 0 60 40">{shapes}<image width="9" height="9" '
                                   f'href="does-not-exist.png"/></svg>').encode(),
        "compressed.svgz": gzip.compress(f'<svg {NS} viewBox="0 0 60 40">{shapes}</svg>'.encode(), mtime=0),
        "spaces_around.svg": f' \n<svg {NS} viewBox="0 0 60 40">{shapes}</svg>\n '.encode(),
        "bad_empty.svg": b"", "bad_spaces.svg": b"  \n ", "bad_utf8.svg": b"<svg>\xff\xfe</svg>",
        "bad_gzip.svg": BAD_GZIP, "bad_not_svg_root.svg": b"<html/>",
        "bad_zero_size.svg": f'<svg {NS} width="0" height="10"/>'.encode(),
    }


def attempt(function, name):
    try:
        return function()
    except Exception as exc:  # noqa: BLE001 - the error is the result
        return {"error": type(exc).__name__, "message": str(exc).replace(name, "PATH")}


def describe(array):
    return {"shape": list(array.shape), "dtype": str(array.dtype), "sha256": array_digest(array)}


SVG.mkdir(parents=True, exist_ok=True)
for name, data in extra().items():
    (SVG / name).write_bytes(data)
files = sorted((FIXTURES / "common/svg").glob("*.svg")) + sorted(p for p in SVG.iterdir() if p.suffix != ".ttf")
arrays, cases, skipped = {}, {}, []
for path in files:
    if path.name.startswith("text_"):
        continue
    if has_text(path.read_bytes()):
        skipped.append(path.name)
        continue
    result = {}

    def render(width, key):
        image = Image.open(io.BytesIO(bytes(guarded(svg_path=str(path), width=width, dpi=96))))
        arrays[key] = np.array(image.convert("RGBA"))
        return {**describe(arrays[key]), "array": key}

    for width in (1, 97, 400):
        result[f"width_{width}"] = attempt(lambda: render(width, f"{path.name}@{width}"), str(path))
    for label, kwargs in {
        "default": {"target_width_mm": 12.0, "pixels_per_mm": 10.0},
        "full_canvas": {"target_width_mm": 12.0, "crop_to_content": False, "_min_quality_px": 1},
        "longest": {"target_width_mm": 60.0, "_max_longest_px": 150},
        "pixels": {"target_width_mm": 60.0, "_max_total_pixels": 20000, "crop_to_content": False},
    }.items():
        result[label] = attempt(
            lambda: describe(svg_rasterizer.rasterize_svg(str(path), _cache_result=False, **kwargs)), str(path))
    cases[path.relative_to(FIXTURES).as_posix()] = result

# Text: one font file, no system fonts. Aileron (CC0) is the font embedded in Pillow.
font = base64.b64encode(ImageFont.load_default(size=10).path.getvalue() if hasattr(
    ImageFont.load_default(size=10).path, "getvalue") else open(ImageFont.load_default(size=10).path, "rb").read())
(SVG / "aileron.ttf").write_bytes(base64.b64decode(font))
text_cases = {}
for name, family, body in (
    ("text_named.svg", "Aileron", "Lumina 123"), ("text_fallback.svg", "No Such Font", "Layers"),
    ("text_missing_glyph.svg", "Aileron", "中文"),
):
    (SVG / name).write_bytes(
        f'<svg {NS} viewBox="0 0 120 40"><text x="5" y="28" font-family="{family}" font-size="20">{body}</text>'
        "</svg>".encode())
    for label, fonts in (("with_font", [str(SVG / "aileron.ttf")]), ("without_font", None)):
        key = f"{name}@{label}"

        def text_render():
            png = guarded(svg_path=str(SVG / name), width=360, dpi=96, skip_system_fonts=True, font_files=fonts)
            arrays[key] = np.array(Image.open(io.BytesIO(bytes(png))).convert("RGBA"))
            return {**describe(arrays[key]), "array": key}

        text_cases[key] = attempt(text_render, str(SVG / name))

save_npz(OUT / "svg.npz", **arrays)
save_json(OUT / "svg.json", {
    "generator": "tools/oracle/gen_heicraw_svg.py",
    "license": "AGPL-3.0-only; svg/ is generated, except svg/aileron.ttf (Aileron by dotcolon, https://dotcolon.net/fonts/aileron: CC0-1.0; subset embedded in Pillow 13.0.0)",
    "resvg_py": resvg_py.__version__, "resvg": resvg_py.__resvg_version__,
    "not_rendered_because_of_text": skipped, "cases": cases, "text_cases": text_cases,
})
print(len(cases), "files,", len(text_cases), "text cases, not rendered:", skipped)
