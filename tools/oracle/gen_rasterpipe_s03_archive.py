# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of region replacements in core/pipeline/s03_color_replacement.py run for material archives.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_s03_archive.py

Runs upstream e31d78c8 with a synthetic image and the synthetic materials of tests/fixtures/material_cache (without
their persisted caches). Writes tests/fixtures/rasterpipe/s03_archive/{cases.json,arrays.npz}; bool arrays are stored
as 0 and 1. In the case "materials from the directory names", load_materials is replaced: it records its arguments and
returns the materials.
"""
from __future__ import annotations

import json
from typing import Any
from unittest.mock import patch

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from core.material_color_solver import MaterialParams
from core.pipeline import s03_color_replacement as s03

OUT = FIXTURES / "rasterpipe" / "s03_archive"
MATERIALS = [0, 1, 2]
_expected = json.loads((FIXTURES / "material_cache" / "expected.json").read_text(encoding="utf-8"))["materials"]
params = [
    MaterialParams(
        name=m["name"], directory_name=m["directory_name"], E=np.asarray(m["E"], dtype=np.float64),
        k=np.asarray(m["k"], dtype=np.float64), C0_white=np.asarray(m["C0_white"], dtype=np.float64),
        estimated_rgb=np.asarray(m["estimated_rgb"], dtype=np.uint8), material_type=m["material_type"],
    )
    for m in (_expected[i] for i in MATERIALS)
]
arrays: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []


def saved(value: Any) -> Any:
    if isinstance(value, np.ndarray):
        stored = np.array(value.astype(np.uint8) if value.dtype == np.bool_ else value)
        key = array_digest(stored)[:16]
        arrays.setdefault(key, stored)
        return {"array": key, "dtype": value.dtype.name}
    if isinstance(value, dict):
        return {k: saved(v) for k, v in value.items()}
    if isinstance(value, list):
        return [saved(v) for v in value]
    return value


H, W = 8, 10
y, x = np.mgrid[0:H, 0:W]
colors = np.array([[200, 100, 50], [50, 70, 200], [240, 240, 240]], np.uint8)
matched = colors[(x // 4) % 3]
solid = (x + y) % 9 != 0
left, top = x < 5, y < 3


def add(name: str, edits: dict[str, Any], *, given: bool = True, layers: int = 5) -> None:
    ctx: dict[str, Any] = {
        "material_source": "material_archive", "selected_materials": [m.directory_name for m in params],
        "matched_rgb": matched.copy(), "quantized_image": matched.copy(),
        "material_matrix": np.zeros((H, W, layers), np.int32), "mask_solid": solid.copy(), "processor": None,
        "color_layers": layers, "layer_height_mm": 0.08, "material_substrate": "white", **edits,
    }
    if given:
        ctx["_material_params"] = params
    calls: list[Any] = []

    def load(names: list[str], **options: Any) -> list[MaterialParams]:
        calls.append([names, options])
        return params

    with patch("core.material_lut_provider.load_materials", load):
        assert s03.run(ctx) is ctx
    assert (ctx["_material_params"] is params) or not given
    cases.append({
        "name": name, "given": given, "layers": layers, "edits": saved(edits), "loads": calls,
        "result": saved({key: ctx[key] for key in ("matched_rgb", "material_matrix", "height_identity_rgb")}),
    })


masked = {"mask": left & top, "replacement": "#14c814"}
add("a masked region", {"replacement_regions": [masked]})
add("later regions win", {"replacement_regions": [
    masked, {"mask": top, "replacement": "#c80000"}, {"mask": left, "replacement": ""}, {"mask": ~solid, "replacement": "#ffffff"}]})
add("regions, records and colours", {
    "color_replacements": {"#c86432": "#3232c8"},
    "replacement_regions": [{"matched": "#3246c8", "replacement": "#808080"}, masked, {"mask": None, "replacement": "#000000"}],
})
add("records without a selection", {"replacement_regions": [{"matched": "#010203", "replacement": "#ffffff"}]})
add("materials from the directory names", {"replacement_regions": [masked]}, given=False)
add("materials from a directory", {"replacement_regions": [masked], "materials_dir": "session/materials"}, given=False)
add("dynamic layers", {
    "replacement_regions": [masked], "material_dynamic_layer_count_enabled": True, "material_min_layer_count": 5,
    "material_max_layer_count": 6, "material_backing_material_index": 0}, layers=6)

save_json(OUT / "cases.json", {"materials": MATERIALS, "matched": saved(matched), "solid": saved(solid), "cases": cases})
save_npz(OUT / "arrays.npz", **arrays)
write_manifest(OUT, source="Upstream e31d78c8 results for synthetic input", license="AGPL-3.0-only")
print(len(cases), "cases", [c["loads"] for c in cases])
