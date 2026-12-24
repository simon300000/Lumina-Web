# SPDX-License-Identifier: AGPL-3.0-only
"""Generates tests/fixtures/print_layers/cases.json from core/print_layers.py, is_five_color_extended_mode in
core/color_modes.py, should_mirror_vector_export in core/svg_coordinate_domain.py and cloisonne_wire_width_limits in config.py.

Run: tools/oracle/run.sh python tools/oracle/gen_print_layers.py
"""
from __future__ import annotations

import random
from dataclasses import asdict
from typing import Any

import numpy as np

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

import core.print_layers as pl
from config import cloisonne_wire_width_limits
from core.color_modes import is_five_color_extended_mode
from core.svg_coordinate_domain import should_mirror_vector_export

OUT = FIXTURES / "print_layers"
HEIGHTS = [0.04, 0.06, 0.08, 0.1, 0.12, 0.14, 0.16, 0.2, 0.24, 0.28]


def attempt(function, *args, **options) -> dict[str, Any]:
    try:
        return {"value": function(*args, **options)}
    except Exception as exc:
        return {"error": [type(exc).__name__, str(exc)]}


def plan(params: dict[str, Any], line_width: str | None) -> dict[str, Any]:
    result = pl.resolve_export_plan(params)
    return {
        **asdict(result),
        "structure": list(result.structure),
        "mirror_single_sided": result.mirror_single_sided,
        "optical_layers": result.optical_layers,
        "settings": result.layer_settings(vector_line_width=line_width),
        "metadata": result.mesh_metadata(),
    }


def random_params(rng: random.Random) -> dict[str, Any]:
    params: dict[str, Any] = {}

    def maybe(name: str, values: list[Any], chance: float = 0.5) -> None:
        if rng.random() < chance:
            params[name] = rng.choice(values)

    maybe("structure_mode", ["Single-sided", "Double-sided", "单面", "双面 (钥匙扣)", None, ""], 0.8)
    maybe("color_mode", ["4-Color", "5-Color Extended", "8-Color Max", "5-Color (Extended)", None], 0.8)
    maybe("material_source", ["lut", "material_archive"], 0.7)
    maybe("lut_name", ["__material_archive__", "x"], 0.2)
    maybe("layer_height_mm", [*HEIGHTS, None, 0, "0.1", "x"], 0.7)
    maybe("material_layer_height_mm", [0.04, 0.1, None], 0.3)
    maybe("nozzle_size", ["0.2", "0.4", "0.6", 0.4, "0.25", None], 0.7)
    maybe("spacer_thick", [0, 0.1, 0.2, 0.4, 1.0, 1.2, 1.6, 2.4, 6.4, 8.0, round(rng.uniform(0, 9), 3), None], 0.9)
    maybe("color_layers", [0, 1, 5, 6, 10, None], 0.9)
    maybe("face_orientation", ["up", "down", None], 0.7)
    maybe("enable_relief", [True, False], 0.25)
    maybe("enable_cloisonne", [True, False], 0.15)
    maybe("surface_overlay_enabled", [True, False], 0.12)
    maybe("surface_model_file_id", ["id", "", None], 0.08)
    if params.get("surface_overlay_enabled"):
        maybe("display_layer_heights_mm", [
            [0.08] * 3, [0.08, 0.08, 0.16], [0.1, 0.1, 0.08], [], [0.08, -1], ["x"], 3, None], 0.6)
    maybe("enable_coating", [True, False], 0.5)
    maybe("coating_height_mm", [0.08, 0.04, 0.16, 0.2, 0.3, 0.13, None], 0.6)
    maybe("enable_fridge_magnet", [True, False], 0.35)
    maybe("fridge_magnets", [
        [], None, [{"thickness_mm": 2.0}], [{"thickness_mm": 1.0}, {"thickness_mm": 3.05}],
        [{"thickness_mm": None}, {}], [{"thickness_mm": 0.8}],
    ], 0.7)
    maybe("backing_output", ["same_project", "separate_project"], 0.4)
    maybe("enable_base_layer_height_modifier", [True, False, None], 0.4)
    maybe("backing_infill_density_percent", [100, 15, 50, 5, 4, "20", 12.5], 0.35)
    maybe("bambu_base_height_mm", [0.0, 1.2, 1.6, 8.0, None], 0.2)
    maybe("bambu_color_height_mm", [0.4, 0.56, 0.44, None], 0.2)
    maybe("bambu_face_orientation", ["down", "up", "double", "side", None], 0.2)
    return params


deterministic()
rng = random.Random(20261224)
thicknesses = [0, 0.05, 0.19, 0.2, 0.2 - 1e-10, 0.28, 0.3, 0.36, 0.4, 0.44, 1.2, 1.24, 2.0, 5.0, -1.0]
relief64 = [i * 0.02 for i in range(120)] + [rng.uniform(0, 8) for _ in range(200)]
relief32 = np.asarray(relief64, dtype=np.float32)


def compatible(rng: random.Random) -> dict[str, Any]:
    fixed = rng.choice([0.0, 0.0, 0.08, 0.2])
    options = {
        "base_height_mm": rng.choice([0.0, 0.2, 0.4, 0.96, 1.2, 1.6, 2.0, 2.4, 3.36, 1.23, float("nan")]),
        "nozzle_mm": rng.choice([0.2, 0.4, 0.6, 0.8, 0.0]),
        "fine_layer_height_mm": rng.choice([0.04, 0.08, 0.1, 0.12, 0.28]),
        "fixed_first_layer_height_mm": fixed,
        "backing_planes_mm": rng.choice([[], [], [0.4], [0.4, 1.2], [0.48, 0.96], [0.01, 5.0]]),
        "min_layer_height_mm": rng.choice([None, None, 0.08, 0.16, -1.0]),
        "max_layer_height_mm": rng.choice([None, None, 0.28, 0.14, 0.0]),
    }
    return {"options": {k: None if v != v else v for k, v in options.items()},
            "expected": pl.compatible_backing_layer_height_mm(**options)}


names = [None, "", "5-Color Extended", "5-Color (Extended)", "5 color extended", "x 5-Color Extended y", "4-Color",
         "Merged", "extended"]
plans = []
for _ in range(1500):
    params = random_params(rng)
    line_width = rng.choice([None, None, "0.42"])
    plans.append({"params": params, "line_width": line_width, "expected": attempt(plan, params, line_width)})

save_json(OUT / "cases.json", {
    "backing": [[t, h, pl.backing_layers(t, h), pl.backing_thickness_mm(t, h)] for t in thicknesses for h in HEIGHTS],
    "relief": {
        "heights": relief64,
        "float64": {str(h): pl.relief_layer_counts(np.asarray(relief64), h).tolist() for h in HEIGHTS},
        "float32": {str(h): pl.relief_layer_counts(relief32, h).tolist() for h in HEIGHTS},
    },
    "compatible": [compatible(rng) for _ in range(500)],
    "coating": [[v, pl.resolve_coating_height_mm(v)]
                for v in [None, "x", "0.1", 0, -1, 0.03, 0.05, 0.07, 0.09, 0.11, 0.13, 0.15, 0.17, 0.19, 0.2, 0.21, 1,
                          *[round(rng.uniform(0.02, 0.22), 4) for _ in range(60)]]],
    "magnets": [[t, h, list(pl.magnet_layer_counts(t, h)),
                 pl.minimum_magnet_backing_mm([{"thickness_mm": 0.5}, {"thickness_mm": t}], layer_height_mm=h)]
                for t in [0.3, 1.0, 1.6, 2.0, 3.05] for h in HEIGHTS],
    "line_width": [[v, pl.resolve_vector_line_width_mm(v)] for v in [None, "", "0.2", 0.25, "0.26", 0.4, "0.6 mm", "x"]],
    "five_color": [[name, source, is_five_color_extended_mode(name, source)]
                   for name in names for source in ["lut", "material_archive", None]],
    "wire_width": [[w, n, attempt(lambda: list(cloisonne_wire_width_limits(w, n)))]
                   for w in [0.2, 0.3, 0.4, 0.8, 1.2] for n in [0.2, 0.25, 0.4, 0.6, 0.8]],
    "mirror": [[structure, color, face, relief, source, should_mirror_vector_export(
        structure, color, face_orientation=face, enable_relief=relief, material_source=source)]
        for structure in ["Single-sided", "单面", "Double-sided", "双面", ""] for color in ["4-Color", "5-Color Extended"]
        for face in [None, "up", "down"] for relief in [False, True] for source in ["lut", "material_archive"]],
    "plans": plans,
})
write_manifest(OUT, source="Synthetic parameters; expected values from Lumina-Layers e31d78c8", license="AGPL-3.0-only")
print(len(plans), sum("error" in case["expected"] for case in plans))
