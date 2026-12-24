# SPDX-License-Identifier: AGPL-3.0-only
"""References for cloisonné from the request to the files: convert_image_to_3d (S01-S12).

    ORACLE_DATA=cloisonne-pipeline tools/oracle/run.sh python tools/oracle/gen_cloisonne_pipeline.py [name ...]

Every input is made here, except the LUTs of fixtures/common. Writes tests/fixtures/cloisonne_pipeline/: the inputs
and cases.json with the parameters, the error or the meshes, the content of the 3MF file and the digest of the GLB.
With names, only these cases run, and the files go to DATA/out, not to the fixtures.
"""
from __future__ import annotations

import hashlib
import json
import math
import struct
import sys
import time
from pathlib import Path

import numpy as np
from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json, write_manifest
from PIL import Image, ImageDraw

deterministic()

from threemf_common import fix_metadata_date, fixed_uuids  # noqa: E402

import core.converter as converter  # noqa: E402
from config import ModelingMode  # noqa: E402
from core.pipeline import s09_export_3mf as s09, s11_glb_preview as s11  # noqa: E402
from threemf_common import describe  # noqa: E402

fix_metadata_date()
OUT = FIXTURES / "cloisonne_pipeline"
OUT.mkdir(parents=True, exist_ok=True)
FILES = DATA / "out"
FILES.mkdir(parents=True, exist_ok=True)
s09.MODELS_DIR = s11.OUTPUT_DIR = str(FILES)


# --------------------------------------------------------------------------- inputs
def flower(size: int, draw_lines: bool) -> Image.Image:
    """Eight petals in a disc. The edges are smooth, as in a normal illustration."""
    scale = 4
    side = size * scale
    image = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    line = (20, 20, 25, 255) if draw_lines else None
    width = side // 60 if draw_lines else 0
    draw.ellipse([side * 0.02] * 2 + [side * 0.98] * 2, fill=(30, 80, 170, 255), outline=line, width=width)
    colors = [(230, 60, 50), (245, 200, 40), (240, 240, 235), (40, 160, 90)]
    for index in range(8):
        angle = index * math.pi / 4
        x, y = side / 2 + math.cos(angle) * side * 0.28, side / 2 + math.sin(angle) * side * 0.28
        r = side * 0.105
        draw.ellipse([x - r, y - r, x + r, y + r], fill=(*colors[index % 4], 255), outline=line, width=width)
    draw.ellipse([side * 0.38] * 2 + [side * 0.62] * 2, fill=(250, 220, 90, 255), outline=line, width=width)
    return image.resize((size, size), Image.Resampling.LANCZOS)


def picture(size: int) -> Image.Image:
    """Smooth shades with a few edges, like a photo."""
    y, x = np.mgrid[0:size, 0:size] / size
    rgb = np.stack([120 + 110 * np.sin(5 * x + 2 * y), 120 + 90 * np.cos(4 * y - 3 * x), 90 + 140 * x * y], axis=-1)
    rgb[(x - 0.4) ** 2 + (y - 0.45) ** 2 < 0.07] += [40, -50, 60]
    rgb[(np.abs(x - 0.72) < 0.12) & (y > 0.5)] -= [60, 20, 50]
    return Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8))


def wire_map(size: int) -> Image.Image:
    image = Image.new("L", (size, size), 255)
    draw = ImageDraw.Draw(image)
    w = size // 40
    draw.ellipse([size * 0.2] * 2 + [size * 0.8] * 2, outline=0, width=w)
    draw.line([(0, size * 0.5), (size, size * 0.5)], fill=0, width=w)
    draw.line([(size * 0.5, size * 0.1), (size * 0.5, size * 0.9)], fill=0, width=w)
    return image


SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<path d="M50 3 C80 3 97 25 97 50 C97 80 75 97 50 97 C20 97 3 75 3 50 C3 20 25 3 50 3 Z" fill="#2050a0"/>
<path d="M20 50 C30 20 45 20 50 50 C55 80 70 80 80 50 L70 40 C60 60 60 20 45 15 C30 15 20 30 20 50 Z" fill="#e6c832"/>
<circle cx="32" cy="70" r="11" fill="#d23c32"/><rect x="60" y="18" width="18" height="16" fill="#f0f0eb"/>
</svg>
"""

flower(200, False).save(OUT / "flower.png")
flower(200, True).save(OUT / "lined.png")
picture(200).save(OUT / "picture.png")
wire_map(300).save(OUT / "map.png")
Image.fromarray(255 - np.asarray(wire_map(300))).save(OUT / "map_dark.png")
dust = Image.new("RGBA", (200, 200), (0, 0, 0, 0))
dust.paste((200, 30, 30, 255), (100, 100, 102, 102))
dust.save(OUT / "dust.png")
(OUT / "badge.svg").write_text(SVG)
yy, xx = np.mgrid[0:200, 0:200]
np.save(OUT / "backing.npy", (xx > 4) & (xx < 195) & (yy > 4) & (yy < 195))
(OUT / "boundary.json").write_text(json.dumps(
    {"polygon_px": [[30, 20], [180, 35], [170, 120], [190, 180], [40, 185], [15, 100]], "holes_px": []}))

# --------------------------------------------------------------------------- cases
BASE = {
    "image_path": "flower.png", "lut_path": "rybw4.npy", "target_width_mm": 20.0, "spacer_thick": 1.2,
    "structure_mode": "单面", "color_mode": "4-Color (RYBW)", "modeling_mode": "high-fidelity", "quantize_colors": 16,
    "add_loop": False, "loop_width": 5.0, "loop_length": 8.0, "loop_hole": 2.5, "loop_pos": None,
    "enable_cloisonne": True, "wire_width_mm": 0.64, "wire_height_mm": 0.4, "printer_id": "bambu-p2s",
}
CASES: dict[str, dict] = {
    "palette": {},
    "palette_flat_wire": {"cloisonne_wire_profile": "flat"},
    "palette_narrow": {"wire_width_mm": 0.4},
    "palette_empty": {"cloisonne_fill_mode": "empty"},
    "palette_optical": {"cloisonne_enamel_mode": "optical"},
    "palette_flat_enamel": {"cloisonne_enamel_mode": "flat"},
    "palette_picture": {"image_path": "picture.png"},
    "lineart": {"image_path": "lined.png", "cloisonne_wire_source": "lineart"},
    "lineart_flat": {"image_path": "lined.png", "cloisonne_wire_source": "lineart", "cloisonne_enamel_mode": "flat"},
    "lineart_empty": {"image_path": "lined.png", "cloisonne_wire_source": "lineart", "cloisonne_fill_mode": "empty"},
    "structural": {"cloisonne_wire_source": "structural", "wire_width_mm": 0.8},
    "structural_picture": {"cloisonne_wire_source": "structural", "image_path": "picture.png", "wire_width_mm": 0.8},
    "structural_orca": {"cloisonne_wire_source": "structural", "slicer": "OrcaSlicer", "printer_id": "bambu-h2d"},
    "structural_empty": {"cloisonne_wire_source": "structural", "cloisonne_fill_mode": "empty",
                         "cloisonne_wire_profile": "flat"},
    "svg": {"image_path": "badge.svg", "cloisonne_wire_source": "svg"},
    "svg_empty": {"image_path": "badge.svg", "cloisonne_wire_source": "svg", "cloisonne_fill_mode": "empty"},
    "svg_all": {"image_path": "badge.svg", "cloisonne_wire_source": "svg", "separate_backing": True,
                "backing_color_id": -2, "separate_backing_color_id": 0, "enable_outline": True, "outline_width": 1.0,
                "enable_coating": True, "coating_height_mm": 0.2},
    "svg_palette": {"image_path": "badge.svg"},
    "custom": {"image_path": "picture.png", "cloisonne_wire_source": "custom", "cloisonne_wire_map_path": "map.png"},
    "custom_flat": {"cloisonne_wire_source": "custom", "cloisonne_wire_map_path": "map.png",
                    "cloisonne_enamel_mode": "flat"},
    "custom_empty": {"cloisonne_wire_source": "custom", "cloisonne_wire_map_path": "map_dark.png",
                     "cloisonne_wire_map_invert": True, "cloisonne_fill_mode": "empty"},
    "custom_tile": {"image_path": "picture.png", "cloisonne_wire_source": "custom",
                    "cloisonne_wire_map_path": "map.png", "cloisonne_wire_map_box": [0.25, 0.0, 0.75, 0.5],
                    "cloisonne_tiled_export": True},
    "coating": {"enable_coating": True, "coating_height_mm": 0.08},
    "coating_optical": {"image_path": "lined.png", "cloisonne_wire_source": "lineart", "enable_coating": True},
    "outline": {"enable_outline": True, "outline_width": 1.5},
    "outline_coating_loop": {"enable_outline": True, "outline_width": 1.2, "enable_coating": True, "add_loop": True,
                             "loop_pos": [10.0, 20.0]},
    "loop": {"add_loop": True, "loop_pos": [10.0, 20.0]},
    "loop_long": {"add_loop": True, "loop_length": 12.0, "loop_pos": [10.0, 20.0], "enable_coating": True},
    "separate_backing": {"separate_backing": True, "backing_color_id": -2, "separate_backing_color_id": 0},
    "separate_project": {"separate_backing": True, "backing_color_id": -2, "separate_backing_color_id": 1,
                         "backing_output": "separate_project"},
    "backing_mask": {"backing_mask_path": "backing.npy"},
    "only_backing": {"image_path": "dust.png", "backing_mask_path": "backing.npy"},
    "boundary": {"image_path": "picture.png", "piece_boundary_geometry_path": "boundary.json"},
    "magnet": {"spacer_thick": 3.0, "enable_fridge_magnet": True, "fridge_magnets": [
        {"shape": "round", "diameter_mm": 8.0, "thickness_mm": 1.0, "center_x_mm": 1.0, "center_y_mm": -2.0}]},
    "free_color": {"free_color_set": ["<most common>"]},
    "five_color": {"lut_path": "ext5.npy", "color_mode": "5-Color Extended"},
    "x1c_nozzle_02": {"printer_id": "bambu-x1c", "nozzle_size": "0.2", "wire_width_mm": 0.4},
    "dust": {"image_path": "dust.png"},
    "no_map": {"cloisonne_wire_source": "custom"},
    "svg_source_of_png": {"cloisonne_wire_source": "svg"},
}

PATHS = ("image_path", "cloisonne_wire_map_path", "backing_mask_path", "piece_boundary_geometry_path")


def scene_of(scene) -> list[dict]:
    return [{"name": name, "vertices": len(mesh.vertices), "faces": len(mesh.faces),
             "arrays": array_digest(np.asarray(mesh.vertices, np.float64))[:16]
             + array_digest(np.asarray(mesh.faces, np.uint32))[:16],
             "bounds": None if mesh.bounds is None else np.round(mesh.bounds, 5).ravel().tolist(),
             "volume": round(float(mesh.volume), 4)}
            for name, mesh in scene.geometry.items()]


def glb_json(data: bytes) -> str:
    return data[20:20 + struct.unpack("<I", data[12:16])[0]].decode().rstrip()


def run(name: str, changes: dict) -> dict:
    params = {**BASE, **changes}
    given = dict(params)
    for key in PATHS:
        if given.get(key):
            given[key] = str(OUT / given[key])
    given["lut_path"] = str(FIXTURES / "common" / "luts" / given["lut_path"])
    given["modeling_mode"] = ModelingMode(given["modeling_mode"])
    if "free_color_set" in given:
        given["free_color_set"] = set(given["free_color_set"])
    s09.generate_model_filename = lambda *_args, **_kwargs: f"{name}.3mf"
    captured: dict = {}
    original = s09.run

    def capture(ctx):
        result = original(ctx)
        captured["scene"] = scene_of(ctx["scene"])
        return result

    s09.run = capture
    start = time.perf_counter()
    try:
        with fixed_uuids():
            result = converter.convert_image_to_3d(**given)
    except Exception as error:  # noqa: BLE001 - every error is a reference
        return {"params": changes, "error": [type(error).__name__, getattr(error, "error_type", None), str(error)]}
    finally:
        s09.run = original
    case: dict = {"params": changes, "status": result[3]}
    print(name, round(time.perf_counter() - start, 2), "s", result[3][:100])
    if result[0]:
        payload = Path(result[0]).read_bytes()
        case |= {"file": Path(result[0]).name, "scene": captured["scene"], "glb": None, "package": describe(payload)}
        if result[1]:
            glb = Path(result[1]).read_bytes()
            case["glb"] = {"json": hashlib.sha256(glb_json(glb).encode()).hexdigest(),
                           "sha256": hashlib.sha256(glb).hexdigest(), "size": len(glb)}
            Path(result[1]).rename(FILES / f"{name}.glb")
    return case


def most_common_color() -> str:
    """The colour of the background of the flower after the LUT has matched it."""
    from raster_capture import capture_generate
    params = {key: value for key, value in BASE.items()}
    params |= {"image_path": str(OUT / "flower.png"), "lut_path": str(FIXTURES / "common/luts/rybw4.npy"),
               "enable_cloisonne": False, "modeling_mode": ModelingMode.HIGH_FIDELITY}
    index, arrays, _ = capture_generate(hooks=False, **params)
    step = next(s for s in index["steps"] if s["step"] == "S02")["changed"]
    rgb = arrays[step["matched_rgb"]["array"]]
    solid = arrays[step["mask_solid"]["array"]]
    values, counts = np.unique(rgb[solid], axis=0, return_counts=True)
    return "#%02x%02x%02x" % tuple(values[counts.argmax()])


names = sys.argv[1:]
CASES["free_color"]["free_color_set"] = [most_common_color()]
cases = {name: run(name, changes) for name, changes in CASES.items() if not names or name in names}
if names:
    save_json(DATA / "cases.json", cases)
else:
    save_json(OUT / "cases.json", {"base": BASE, "cases": cases})
    write_manifest(OUT, source="made by the generator, with upstream @ e31d78c8", license="AGPL-3.0-only")
print(len(cases), "cases")
