# SPDX-License-Identifier: AGPL-3.0-only
"""References for the wire sources of cloisonné designs (core/cloisonne_structure.py, core/cloisonne_svg_budget.py) and
for custom wire maps (core/cloisonne_wire_map.py).

    tools/oracle/run.sh python tools/oracle/gen_cloisonne_sources.py

Every input is made here. Writes tests/fixtures/cloisonne_sources/:
  lines.json    structural_lines() and lineart_lines()
  native.json   native_lines(), with the SVG text
  budget.json   the smallest limit at which check_svg_source() and native_lines() accept a file, or the error
  maps.json     wire_map_thumbnail() and custom_wire_guide()
  designs.json  build_design() for the four sources that use these lines
  arrays.npz    images, files, and geometry as WKB. "$name" in the JSON files is an array here.
"""
from __future__ import annotations

import io
import re
import tempfile
from pathlib import Path
from types import SimpleNamespace

import lumina_svg_core
import numpy as np
import shapely
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest
from PIL import Image, ImageDraw

deterministic()

from core import cloisonne, cloisonne_svg_budget, cloisonne_wire_map
from core.cloisonne_structure import lineart_lines, native_lines, structural_lines
from core.errors import CoreError

OUT = FIXTURES / "cloisonne_sources"
TEMP = Path(tempfile.mkdtemp())
arrays: dict[str, np.ndarray] = {}
known: dict[str, str] = {}


def store(value) -> str | None:
    if value is None:
        return None
    if isinstance(value, bytes):
        value = np.frombuffer(value, np.uint8)
    if isinstance(value, shapely.geometry.base.BaseGeometry):
        value = np.frombuffer(shapely.to_wkb(value), np.uint8)
    value = np.asarray(value)
    digest = array_digest(value)
    if digest not in known:
        known[digest] = f"a{len(arrays)}"
        arrays[known[digest]] = value.copy()
    return "$" + known[digest]


def failure(error: Exception) -> dict:
    return {"type": getattr(error, "error_type", None) or type(error).__name__, "message": str(error)}


# ---------------------------------------------------------------- pictures
rng = np.random.default_rng(20261224)
h, w = 180, 240
y, x = np.indices((h, w))
ramp = np.stack((x * .8 + 30, y + 40, 210 - x // 2), axis=-1).clip(0, 255).astype(np.uint8)
disks = ramp.copy()
for cx, cy in ((60, 55), (175, 55), (120, 135)):
    disks[(x - cx) ** 2 + (y - cy) ** 2 < 24**2] = [16, 20, 225]
scene = np.zeros((h, w, 3), np.float64)
scene[...] = [120, 170, 215]
scene[y > 110 + 14 * np.sin(x / 24)] = [70, 130, 60]
scene[(x - 180) ** 2 + (y - 45) ** 2 < 22**2] = [245, 210, 70]
scene[(np.abs(x - 80) < (y - 40) * .6) & (y < 120)] = [150, 90, 70]
scene[(np.abs(x - 80) < 9) & (y > 92) & (y < 120)] = [40, 25, 20]
scene += 9 * np.sin(x / 5)[..., None] * np.cos(y / 7)[..., None] + rng.normal(0, 5, scene.shape)
scene = scene.clip(0, 255).astype(np.uint8)
oval = ((x - 120) / 112) ** 2 + ((y - 90) / 80) ** 2 < 1
oval &= (x - 90) ** 2 + (y - 90) ** 2 > 100
flat = np.full((h, w, 3), 128, np.uint8)
noise = np.kron(rng.integers(0, 256, (12, 16, 3)), np.ones((15, 15, 1), int)).astype(np.uint8)


def drawing(paper, ink, draw) -> np.ndarray:
    picture = Image.new("RGB", (w, h), paper)
    draw(ImageDraw.Draw(picture), ink)
    return np.asarray(picture)


def sketch(canvas, ink):
    canvas.ellipse((30, 20, 150, 130), outline=ink, width=4)
    canvas.ellipse((70, 50, 90, 70), fill=ink)
    canvas.line((20, 160, 90, 100, 170, 150, 228, 30), fill=ink, width=6, joint="curve")
    canvas.line((60, 10, 60, 170), fill=ink, width=2)
    canvas.rectangle((180, 100, 220, 160), outline=ink, width=9)
    canvas.line((5, 5, 9, 5), fill=ink)


ink = drawing((235, 230, 220), (12, 10, 16), sketch)
soft = drawing((250, 250, 245), (95, 90, 100), sketch)
dark_paper = drawing((60, 55, 50), (10, 10, 12), sketch)
brush = np.full((h, w, 3), [220, 175, 125], np.uint8)
brush[25:36, 18:220] = 12
brush[25:36, 65] = [220, 175, 125]
brush[60:170, 40:110] = 5
hatch = np.where(((x + y) % 9 < 3)[..., None], 15, 240).astype(np.uint8).repeat(3, axis=2)
speckle = np.where(rng.random((h, w, 1)) < .35, 10, 240).astype(np.uint8).repeat(3, axis=2)
gray_scan = (ink * .55 + 60 * (x / w)[..., None] + rng.normal(0, 4, ink.shape)).clip(0, 255).astype(np.uint8)

full = np.ones((h, w), bool)
lines = []
for kind, extract, cases in (
    ("structural", structural_lines, [
        ("ramp", ramp, full, .2, .64), ("disks", disks, full, .2, .64), ("disks, small pitch", disks, full, .05, .4),
        ("disks, wide", disks, full, .1, 1.2), ("scene", scene, full, .2, .64), ("scene, fine", scene, full, .1, .3),
        ("scene in an oval", scene, oval, .15, .45), ("flat", flat, full, .2, .64), ("blocks", noise, full, .2, .4),
        ("blocks in an oval", noise, oval, .2, .4), ("one row", scene[90:91], full[:1], .2, .64),
        ("odd size", scene[:101, :67], oval[:101, :67], .17, .7)]),
    ("lineart", lineart_lines, [
        ("ink", ink, full, .2, .64), ("ink, fine", ink, full, .1, .3), ("ink, wide", ink, full, .1, 1.2),
        ("ink in an oval", ink, oval, .15, .45), ("soft", soft, full, .2, .64), ("dark paper", dark_paper, full, .2, .64),
        ("brush", brush, full, .15, .64), ("hatch", hatch, full, .2, .4), ("speckle", speckle, full, .2, .4),
        ("scan", gray_scan, full, .1, .4), ("scene", scene, full, .2, .64), ("flat", flat, full, .2, .64),
        ("black", flat * 0, full, .2, .64), ("one row", ink[90:91], full[:1], .2, .64)])):
    for name, rgb, solid, pitch, width in cases:
        result = extract(rgb.copy(), solid.copy(), pitch, width)
        lines.append({"kind": kind, "name": name, "rgb": store(rgb), "solid": store(solid), "pitch": pitch, "width": width,
                      "lines": store(result)})
        print(kind, name, len(shapely.get_parts(result)), round(result.length, 2), flush=True)

# ---------------------------------------------------------------- SVG
NS = 'xmlns="http://www.w3.org/2000/svg"'
badge = (f'<svg {NS} viewBox="0 0 60 60"><rect width="60" height="60" fill="red"/>'
         '<path fill="blue" fill-rule="evenodd" d="M8 8H40V40H8Z M16 16H32V32H16Z"/>'
         '<path transform="translate(0 6)" d="M8 44Q24 52 40 44" stroke="black" stroke-width="4" fill="none"/></svg>')
svgs = {
    "badge": badge,
    "round hole": f'<svg {NS} viewBox="0 0 80 60"><path fill="red" fill-rule="evenodd" d="M0 0H80V60H0Z '
                  'M50 30a10 10 0 1 0 -20 0a10 10 0 1 0 20 0Z"/></svg>',
    "offset silhouette": f'<svg {NS} viewBox="0 0 100 100"><circle cx="40" cy="55" r="30" fill="#e8c040"/>'
                         '<path d="M20 55 L60 55 M40 35 L40 75" stroke="#222" stroke-width="3"/></svg>',
    "stroke styles": f'<svg {NS} viewBox="0 0 120 80"><rect width="120" height="80" fill="#fff"/>'
                     '<g transform="rotate(12 60 40) scale(1.2 .8)" fill="none" stroke="#036">'
                     '<path d="M10 10C40 60 70 -10 90 50S100 70 60 60" stroke-width="5" stroke-linecap="round"/>'
                     '<polyline points="10,60 30,40 50,62 70,40" stroke-width="2" stroke-dasharray="6 3"/>'
                     '<path d="M20 20h20v20h-20z m40 0a8 12 30 1 1 10 10" stroke-width="1.5"/></g></svg>',
    "covered stroke": f'<svg {NS} viewBox="0 0 80 40"><rect width="80" height="40" fill="#fff"/>'
                      '<path d="M5 20H75" stroke="#000" stroke-width="6"/><circle cx="40" cy="20" r="12" fill="#c00"/></svg>',
    "fill and stroke": f'<svg {NS} viewBox="0 0 80 40"><rect x="4" y="4" width="50" height="30" rx="6" fill="#fc0" '
                       'stroke="#000" stroke-width="3"/><ellipse cx="60" cy="20" rx="14" ry="10" fill="#08f"/></svg>',
    "use and css": f'<svg {NS} viewBox="0 0 90 30"><style>.a{{fill:none;stroke:#111;stroke-width:2}}</style><defs>'
                   '<path id="p" class="a" d="M2 15q6 -14 12 0t12 0"/></defs><rect width="90" height="30" fill="#eee"/>'
                   '<use href="#p"/><use href="#p" x="30" y="2"/><use href="#p" transform="translate(60) scale(1 -1) translate(0 -30)"/></svg>',
    "clip path": f'<svg {NS} viewBox="0 0 60 60"><defs><clipPath id="c"><circle cx="30" cy="30" r="22"/></clipPath></defs>'
                 '<rect width="60" height="60" fill="#abc"/><g clip-path="url(#c)"><rect width="60" height="60" fill="#321"/>'
                 '<path d="M0 0L60 60" stroke="#fff" stroke-width="4"/></g></svg>',
    "strokes only": f'<svg {NS} viewBox="0 0 40 40"><path d="M5 5L35 35M5 35L35 5Z" stroke="#000" stroke-width="4" fill="none"/></svg>',
    "gradient": f'<svg {NS} viewBox="0 0 40 40"><linearGradient id="g"><stop stop-color="red"/></linearGradient>'
                '<rect width="40" height="40" fill="url(#g)"/></svg>',
    "empty": f'<svg {NS} viewBox="0 0 40 40"/>',
    "bad path": f'<svg {NS} viewBox="0 0 40 40"><path d="M0 0 L1"/></svg>',
    "inkscape fills": f'<svg {NS} xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" viewBox="0 0 40 40">'
                      '<sodipodi:namedview id="v"/><rect width="40" height="40" fill="#abc"/><circle cx="20" cy="20" r="9" fill="#123"/></svg>',
    "inkscape stroke": f'<svg {NS} xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" viewBox="0 0 40 40">'
                       '<sodipodi:namedview id="v"/><rect width="40" height="40" fill="#abc"/>'
                       '<path d="M5 20C10 5 30 35 35 20" fill="none" stroke="#123" stroke-width="3"/></svg>',
    "huge coordinates": f'<svg {NS} viewBox="0 0 40 40"><path d="M0 0C1e30 0 0 1e30 40 40L0 40Z" fill="#000"/></svg>',
}
file = TEMP / "drawing.svg"
record_paint_commands = lumina_svg_core.record_paint_commands


def corrected_recording(path: str):
    """native_lines() looks up strokes by `native_draw_order`, which does not count clips and groups, in a list that
    has them. It also gets no commands for a file with the metadata of an editor, which analyze_native_svg() removes.
    Both end in a KeyError. This gives it the list that it expects."""
    recorded = lumina_svg_core.record_paint_commands_svg(re.sub("<sodipodi:.*?/>", "", Path(path).read_text()))
    return SimpleNamespace(status=recorded.status, bounds=recorded.bounds,
                           commands=[c for c in recorded.commands if c.kind in ("fill", "stroke")])


native = []
for name, text in svgs.items():
    file.write_text(text)
    for size, height, width in ((20., 20., .4), (87.3, 61.7, .64)):
        entry = {"name": name, "svg": text, "size": size, "height": height, "width": width}
        try:
            entry["lines"], entry["body"] = map(store, native_lines(str(file), size, height, width))
        except (CoreError, ValueError, KeyError) as error:
            entry["error"] = failure(error)
            if isinstance(error, KeyError):
                lumina_svg_core.record_paint_commands = corrected_recording
                entry["lines"], entry["body"] = map(store, native_lines(str(file), size, height, width))
                lumina_svg_core.record_paint_commands = record_paint_commands
        native.append(entry)
        print("native", name, size, entry.get("error"), flush=True)


def smallest(check) -> int:
    """The smallest limit at which `check` passes."""
    low, high = 0, 1
    original = cloisonne_svg_budget.MAX_SEGMENTS

    def passes(limit: int) -> bool:
        cloisonne_svg_budget.MAX_SEGMENTS = limit
        try:
            check()
            return True
        except cloisonne_svg_budget.CloisonneBudgetError:
            return False
    try:
        while not passes(high):
            low, high = high, high * 2
        while high - low > 1:
            middle = (low + high) // 2
            low, high = (low, middle) if passes(middle) else (middle, high)
        return high
    finally:
        cloisonne_svg_budget.MAX_SEGMENTS = original


def svg(body: str) -> str:
    return f'<svg {NS} xmlns:xlink="http://www.w3.org/1999/xlink">{body}</svg>'


budgets = []
for name, text in {**svgs, **{
    "shapes": svg('<rect/><circle r="1"/><ellipse/><line/><polyline points="0,0 1.5.5-3-4 1e3+2"/><polygon points="0 0 1 1 2"/>'),
    "path syntax": svg('<path d="M0 0 1 1 2 2h1 2 3v1 2H4V5zm1 1l2 2c0 0 1 1 2 2 1 1 2 2 3 3s1 1 2 2q1 1 2 2t1 1 2 2z"/>'
                       '<path d="M0 0a1 1 0 0110 10A5 5 0 1 0 3 3 1 1 0 0020 20"/>'),
    "shared shape": svg('<defs><circle id="eye" r="2"/></defs><use href="#eye" x="4"/><use xlink:href="#eye" x="12"/>'),
    "nested use": svg('<defs><path id="a" d="M0 0L1 1"/><g id="b"><use href="#a"/><use href="#a"/></g>'
                      '<g id="c"><use href="#b"/><use href="#b"/></g></defs><use href="#c"/><use href="#c"/>'),
    "references": svg('<clipPath id="c"><rect width="4" height="4"/></clipPath><mask id="m"><circle r="3"/></mask>'
                      '<rect clip-path="url(#c)" mask="url( \'#m\' )" style="fill:red;clip-path:url(#c)"/><g mask="url(#none)"/>'),
    "stylesheet": svg('<style>rect{clip-path:url(#c)} circle{mask:url("#m")}</style><clipPath id="c"><rect/></clipPath>'
                      '<mask id="m"><path d="M0 0L1 1L2 2"/></mask><rect/><circle/><g><line/></g>'),
    "circular": svg('<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>'),
    "deep": svg("<g>" * 1200 + "</g>" * 1200),
    "damaged": "<svg",
}}.items():
    file.write_text(text)
    entry = {"name": name, "svg": text}
    for key, check in (("source", lambda: cloisonne_svg_budget.check_svg_source(str(file))),
                       ("native", lambda: native_lines(str(file), 20., 20., .4))):
        if key == "native" and (name not in svgs or name in ("clip path", "inkscape stroke")):
            continue
        try:
            check()
            entry[key] = smallest(check)
        except (CoreError, ValueError, KeyError, SyntaxError) as error:
            entry[key] = failure(error)
    budgets.append(entry)
    print("budget", name, entry["source"], entry.get("native"), flush=True)

# ---------------------------------------------------------------- wire maps
maps = []


def map_case(name: str, suffix: str, data: bytes, guides=((40, 60, None, False),)):
    path = TEMP / f"map{suffix}"
    path.write_bytes(data)
    entry = {"name": name, "suffix": suffix, "file": store(data), "guides": []}
    try:
        thumbnail, size = cloisonne_wire_map.wire_map_thumbnail(path)
        entry.update(thumbnail=store(np.asarray(thumbnail)), size=list(size))
    except CoreError as error:
        entry["error"] = failure(error)
    for height, width, box, invert in guides:
        guide = {"height": height, "width": width, "box": box, "invert": invert}
        try:
            guide["guide"] = store(cloisonne_wire_map.custom_wire_guide(
                {"cloisonne_wire_map_path": str(path), "cloisonne_wire_map_box": box, "cloisonne_wire_map_invert": invert},
                (height, width))[:, :, 0])
        except CoreError as error:
            guide["error"] = failure(error)
        entry["guides"].append(guide)
    maps.append(entry)
    print("map", name, entry.get("size"), entry.get("error"), flush=True)


def encoded(image: Image.Image, fmt: str, **options) -> bytes:
    data = io.BytesIO()
    image.save(data, fmt, **options)
    return data.getvalue()


boxes = ((90, 120, None, False), (90, 120, None, True), (180, 240, None, False), (33, 47, (0., 0., .5, 1.), False),
         (61, 50, (.25, 1 / 3, .75, .8), True), (400, 500, (.1, .2, .7, .9), False), (18, 24, (.5, .5, .6, .6), False),
         (300, 20, None, False), (20, 300, None, False))
sketch_image = Image.fromarray(ink)
map_case("png", ".png", encoded(sketch_image, "PNG"), boxes)
alpha = Image.new("RGBA", (w, h))
sketch(ImageDraw.Draw(alpha), (0, 0, 0, 200))
map_case("transparent png", ".PNG", encoded(alpha, "PNG"), boxes)
map_case("large png", ".png", encoded(sketch_image.resize((1500, 1100)), "PNG"), boxes[:3])
map_case("gray png", ".png", encoded(sketch_image.convert("L"), "PNG"))
map_case("palette png", ".png", encoded(sketch_image.quantize(8), "PNG", transparency=0))
map_case("one bit png", ".png", encoded(sketch_image.convert("1"), "PNG"))
map_case("16 bit png", ".png", encoded(Image.fromarray((np.arange(6000).reshape(60, 100) * 10).astype(np.uint16)), "PNG"))
exif = Image.Exif()
exif[274] = 6
map_case("rotated jpeg", ".jpg", encoded(sketch_image, "JPEG", exif=exif, quality=95))
map_case("jpeg", ".jpeg", encoded(sketch_image.convert("L"), "JPEG"))
map_case("webp", ".webp", encoded(alpha, "WEBP", lossless=True))
map_case("bmp", ".bmp", encoded(sketch_image, "BMP"))
map_case("narrow png", ".png", encoded(Image.new("L", (3000, 2), 30), "PNG"))
map_case("jpeg named png", ".png", encoded(sketch_image, "JPEG"))
map_case("gif", ".gif", encoded(sketch_image, "GIF"))
map_case("cut off png", ".png", encoded(sketch_image, "PNG")[:700])
map_case("nothing", ".png", b"")
map_case("fully transparent", ".png", encoded(Image.new("RGBA", (20, 20)), "PNG"))
map_case("long edge", ".png", encoded(Image.new("1", (8193, 1)), "PNG"))
map_case("too many pixels", ".png", encoded(Image.new("1", (4001, 2000)), "PNG"))
line = '<path d="M23 0V100M0 40C30 0 60 90 92 30" fill="none" stroke="black" stroke-width="3"/>'
for name, text in {
    "svg": f'<svg {NS} width="92" height="100">{line}</svg>',
    "svg view box": f'<svg {NS} viewBox="0 0 92.4 100.2">{line}</svg>',
    "svg one length": f'<svg {NS} viewBox="0,0 92 100" width="10mm">{line}</svg>',
    "svg height only": f'<svg {NS} viewBox="0 0 92 100" height="2in">{line}</svg>',
    "svg percentages": f'<svg {NS} viewBox="0 0 92 100" width="100%" height="100%">{line}</svg>',
    "svg width only, no view box": f'<svg {NS} width="92">{line}</svg>',
    "svg without a size": f'<svg {NS}>{line}</svg>',
    "svg bad view box": f'<svg {NS} viewBox="0 0 0 100">{line}</svg>',
    "svg view box text": f'<svg {NS} viewBox="0 0 a 100">{line}</svg>',
    "svg image": f'<svg {NS} width="92" height="100"><image href="data:image/png;base64,AA=="/>{line}</svg>',
    "svg foreign object": f'<svg {NS} width="92" height="100"><foreignObject/>{line}</svg>',
    "svg external use": f'<svg {NS} width="92" height="100"><use href="other.svg#a"/>{line}</svg>',
    "svg local use": f'<svg {NS} width="92" height="100"><defs><g id="a">{line}</g></defs><use href=" #a"/><use href="#a" x="20"/></svg>',
    "svg gradient": f'<svg {NS} width="92" height="100"><linearGradient id="g"><stop stop-color="#000"/><stop offset="1" stop-color="#fff"/>'
                    f'</linearGradient><rect width="92" height="50" fill="url(#g)"/>{line}</svg>',
    "svg empty": f'<svg {NS} width="92" height="100"/>',
    "svg other root": f'<g {NS} width="92" height="100">{line}</g>',
    "svg damaged": "<svg",
    "svg too many pixels": f'<svg {NS} width="4000" height="2100">{line}</svg>',
    "svg long": f'<svg {NS} width="9000" height="10">{line}</svg>',
}.items():
    map_case(name, ".svg", text.encode(), boxes[:6] if name in ("svg", "svg view box") else boxes[:1])
map_case("tile of a huge svg", ".svg", f'<svg {NS} width="92" height="100">{line}</svg>'.encode(), ((1000, 1000, (0, 0, .1, .1), False),))

# ---------------------------------------------------------------- designs
designs = []
file.write_text(badge)
recipes = np.stack((x % 2, y % 3, (x + y) % 3), axis=-1).astype(np.int16)
for source, artwork, options in (
        ("structural", disks, {}), ("structural", scene, {"solid": oval}), ("lineart", ink, {}),
        ("lineart", brush, {"printed_fill": False}), ("custom", ink, {"solid": oval}),
        ("svg", scene[:, :180], {"svg_path": str(file)})):
    shape = artwork.shape[:2]
    solid = options.pop("solid", np.ones(shape, bool))
    design = cloisonne.build_design(scene[:, :shape[1]].copy(), solid.copy(), recipes[:, :shape[1]].copy(), .2, .64, .4,
                                    source_rgb=artwork.copy(), wire_source=source, **options)
    entry = {"source": source, "rgb": store(scene[:, :shape[1]]), "artwork": store(artwork), "solid": store(solid),
             "stacks": store(recipes[:, :shape[1]]), "printed_fill": options.get("printed_fill", True),
             "cells": len(design.cells), "fills": len(design.fills), "wire": store(design.wire),
             "panes": store(shapely.GeometryCollection([cell.footprint for cell in design.cells])),
             "max_wire_thickness_mm": design.max_wire_thickness_mm}
    designs.append(entry)
    print("design", source, entry["cells"], entry["fills"], design.max_wire_thickness_mm, flush=True)

save_npz(OUT / "arrays.npz", **arrays)
for name, value in (("lines", lines), ("native", native), ("budget", budgets), ("maps", maps), ("designs", designs)):
    save_json(OUT / f"{name}.json", value if name != "designs" else {"svg": badge, "designs": designs})
write_manifest(OUT, source="generated by tools/oracle/gen_cloisonne_sources.py", license="AGPL-3.0-only",
               extra={"shapely": shapely.__version__, "geos": shapely.geos_version_string})
