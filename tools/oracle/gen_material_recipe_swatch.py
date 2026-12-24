# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data of the original core/material_recipe_swatch.py.

    ORACLE_DATA=material-recipe-swatch tools/oracle/run.sh python tools/oracle/gen_material_recipe_swatch.py

Calls generate_material_recipe_swatch directly (the routes are not covered here) and writes
tests/fixtures/material_recipe_swatch/expected.json.gz: per case the result (path with the models directory and
timestamp masked, legend mode/size/SHA-256 of the raw pixels, status message) or the raised error, and each call
of export_scene_with_bambu_metadata (arguments, scene and the 3MF package described by threemf_common.describe
with fixed UUIDs).

ImageFont.truetype is replaced by a function that raises OSError for font names and paths, as in
gen_five_color.py: the original tries `ImageFont.truetype("arial.ttf")` and falls back to
`ImageFont.load_default()`; the Web version only has that fallback and the oracle must not look up system fonts.
The comparison rules are in web/test/material_recipe_swatch.test.ts.
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any

import numpy as np

from oracle_common import FIXTURES, deterministic
from threemf_common import describe, fix_metadata_date, fixed_uuids

deterministic()

from PIL import ImageFont  # noqa: E402

_truetype = ImageFont.truetype


def _no_font_files(font: Any, *args: Any, **kwargs: Any) -> Any:
    # load_default() itself calls truetype() with the bundled font as a file object.
    if isinstance(font, (str, bytes, os.PathLike)):
        raise OSError("cannot open resource")
    return _truetype(font, *args, **kwargs)


ImageFont.truetype = _no_font_files

import config  # noqa: E402
import utils.bambu_3mf_writer as bambu_writer  # noqa: E402
from core import material_recipe_swatch as mrs  # noqa: E402

# The 3MF name is written into the package, so the time is fixed: the Web test sets its clock to
# 2026-01-02 03:04:05 local time.
fix_metadata_date()
mrs.time = type("FixedTime", (), {"strftime": staticmethod(lambda _format: "20260102_030405")})

OUT = FIXTURES / "material_recipe_swatch"
OUT.mkdir(parents=True, exist_ok=True)
MODELS = [str(Path(config.MODELS_DIR).resolve()), config.MODELS_DIR]


def local(text: str) -> str:
    for models in MODELS:
        text = text.replace(models + "/", "<models>/")
    return re.sub(r"RecipeSwatch_(\d+)x_\d{8}_\d{6}\.3mf", r"RecipeSwatch_\1x_<timestamp>.3mf", text)


EXPORTS: list[dict[str, Any]] = []
_export = bambu_writer.export_scene_with_bambu_metadata


def describe_scene(scene: Any) -> list[Any]:
    out = []
    for name, mesh in scene.geometry.items():
        out.append({
            "name": name,
            "vertices": base64.b64encode(np.ascontiguousarray(mesh.vertices, dtype=np.float64).tobytes()).decode(),
            "faces": base64.b64encode(np.ascontiguousarray(mesh.faces, dtype=np.int32).tobytes()).decode(),
            "face_colors": np.unique(np.asarray(mesh.visual.face_colors), axis=0).tolist(),
            "metadata": {k: v for k, v in mesh.metadata.items() if isinstance(v, (str, int, float))},
        })
    return out


def recording_export(**kwargs: Any) -> Any:
    record: dict[str, Any] = {"scene": describe_scene(kwargs["scene"])}
    args = {}
    for key, value in kwargs.items():
        if key == "scene":
            continue
        if key == "output_path":
            value = local(value)
        if key == "preview_colors":
            value = {str(k): list(v) for k, v in value.items()}
        args[key] = value
    record["kwargs"] = args
    EXPORTS.append(record)
    with fixed_uuids():
        result = _export(**kwargs)
    record["package"] = describe(Path(kwargs["output_path"]).read_bytes())
    return result


bambu_writer.export_scene_with_bambu_metadata = recording_export


def legend_description(image: Any) -> Any:
    if image is None:
        return None
    return [image.mode, *image.size, hashlib.sha256(image.tobytes()).hexdigest()]


def item(names: list[str], hexes: list[str], result_hex: str, *, layer: float = 0.08,
         types: list[str | None] | None = None, substrate: str = "white") -> dict[str, Any]:
    return {"directory_names": [f"dir-{n}" for n in names], "material_names": names, "material_hexes": hexes,
            "result_hex": result_hex, "layer_height_mm": layer, "substrate": substrate, "material_types": types}


CMYW = ["Cyan", "Magenta", "Yellow", "White"]
CMYW_HEX = ["#00FFFF", "#FF00FF", "#FFFF00", "#FFFFFF"]
LONG = ["Jade White", "Bambu Green", "Scarlet Red", "Cobalt Blue", "Sunflower Yellow", "Charcoal", "Ivory",
        "Mistletoe Green", "Pink", "Orange", "Gray", "Brown"]
LONG_HEX = ["#FFFFFF", "#00AE42", "#DE4343", "#0A2CA5", "#FEC600", "#000000", "#FFFFF0", "#3F8E43", "#F55A74",
            "#FF6A13", "#8E9089", "#9D432C"]

CASES: list[tuple[str, list[dict[str, Any]], dict[str, Any]]] = [
    ("single 3 variable layers", [
        item(CMYW[:3], CMYW_HEX[:3], "#112233", types=["PLA Basic", "PETG", None]),
        item(["White", "Cyan", "Magenta", "Yellow", "Cyan"], ["#FFFFFF", "#00FFFF", "#FF00FF", "#FFFF00", "#00FFFF"],
             "#ABCDEF"),
        item(["Yellow", "Black"], ["#FEFE01", "#000000"], "#808080", types=["PLA Matte"]),
    ], {}),
    ("double 5 cols 2", [
        item(CMYW, CMYW_HEX, "#00FF00", layer=0.04, types=["PLA Basic"] * 4),
        item(CMYW[::-1], CMYW_HEX[::-1], "#0000FF", layer=0.04),
        item(["Cyan"], ["#00FFFF"], "#FF0000", layer=0.1),
        item([], [], "#FFFFFF", layer=0.04),
        item(["Magenta", "Magenta", "Magenta"], ["#FF00FF", "#zz0000", "#FF00FF"], "#FF00FF", layer=0.04),
    ], {"cols": 2, "structure_mode": "Double-sided", "block_size_mm": 10.0, "gap_mm": 1.5}),
    ("双面 cols 7 layer 0.1", [
        item(["青", "品红", "黄"], ["#00FFFF", "#FF00FF", "#FFFF00"], "#102030", layer=0.1,
             types=["PLA Basic", "PLA Basic", "PETG HF"]),
        item(["黄", "青"], ["#FFFF00", "#00FFFF"], "#405060", layer=0.1),
    ], {"structure_mode": "双面模式", "cols": 7}),
    ("long recipes", [
        item(LONG[:8], LONG_HEX[:8], "#123456"),
        item(LONG, LONG_HEX, "#654321", types=["PLA Basic"] * 5),
        item(LONG[:6], LONG_HEX[:6] + ["#GG0000", "#00"], "#ABCDEF"),
        item(["Scarlet Red", "Teal"], ["#DE4343"], "#fedcba"),
    ], {"block_size_mm": 20.0, "gap_mm": 3.0, "printer_id": "bambu-a1", "nozzle_size": "0.2"}),
    ("one recipe cols 3", [item(["Jade White"], ["#FFFFFF"], "#FFFFFF", layer=0.12)], {"cols": 3}),
    ("seven recipes auto cols", [item([LONG[i], LONG[i + 1]], [LONG_HEX[i], LONG_HEX[i + 1]],
                                      LONG_HEX[i + 2]) for i in range(7)], {}),
    ("face up", [
        item(CMYW[:3], CMYW_HEX[:3], "#112233", types=["PLA Basic", "PETG", None]),
        item(["Yellow", "Black"], ["#FEFE01", "#000000"], "#808080"),
    ], {"face_orientation": "up"}),
    ("double-sided ignores face up", [item(["Cyan"], ["#00FFFF"], "#FF0000")],
     {"face_orientation": "up", "structure_mode": "Double-sided"}),
    ("empty", [], {}),
    ("bad slicer", [item(["White"], ["#FFFFFF"], "#FFFFFF")], {"slicer": "NoSuchSlicer"}),
    ("bad material hex", [item(["White", "Red"], ["#FFFFFF", "#XYZ"], "#FFFFFF")], {}),
    ("bad result hex", [item(["White"], ["#FFFFFF"], "#12")], {}),
]

SWATCH = []
for case_id, items, kwargs in CASES:
    EXPORTS.clear()
    recipes = [mrs.MaterialRecipeSwatchItem(**i) for i in items]
    entry: dict[str, Any] = {"id": case_id, "recipes": items, "kwargs": kwargs}
    try:
        path, legend, message = mrs.generate_material_recipe_swatch(recipes, **kwargs)
        entry["result"] = {"path": None if path is None else local(path), "legend": legend_description(legend),
                           "message": local(message)}
    except Exception as exc:  # noqa: BLE001
        entry["error"] = [type(exc).__name__, local(str(exc))]
    entry["exports"] = list(EXPORTS)
    SWATCH.append(entry)

out = {"swatch": SWATCH}
text = json.dumps(out, ensure_ascii=False, allow_nan=False)
for marker in ("/Users/", "/private/", "/var/folders/"):
    assert marker not in text, f"a local path is left: {marker}"
(OUT / "expected.json.gz").write_bytes(gzip.compress((json.dumps(
    out, ensure_ascii=False, indent=1, allow_nan=False) + "\n").encode("utf-8"), compresslevel=9, mtime=0))
print(len(SWATCH), "cases;", len(text), "bytes")
