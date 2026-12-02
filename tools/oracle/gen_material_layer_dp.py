# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/material_layer_dp.py.

    tools/oracle/run.sh python tools/oracle/gen_material_layer_dp.py

Runs upstream ec3df716 with seeded synthetic materials. Writes tests/fixtures/material_layer_dp/:
  cases.json   materials, arguments, metadata, progress calls and the dtype, shape and SHA-256 of each result
               array, or the error
  arrays.npz   the smaller result arrays
"""
from __future__ import annotations

from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from core import material_layer_dp as dp
from core.material_color_solver import MaterialParams, linear_to_srgb_uint8

OUT = FIXTURES / "material_layer_dp"


def materials(count: int, seed: int) -> list[MaterialParams]:
    rng = np.random.default_rng(seed)
    out = []
    for index in range(count):
        e = rng.uniform(0.02, 0.95, 3)
        out.append(MaterialParams(
            name=f"M{index}", directory_name=f"m{index}", E=e, k=rng.uniform(2.0, 40.0, 3),
            C0_white=rng.uniform(0.3, 1.0, 3), estimated_rgb=linear_to_srgb_uint8(e.reshape(1, 3))[0]))
    return out


def describe(mats: list[MaterialParams]) -> list[dict[str, Any]]:
    return [{"name": m.name, "E": m.E.tolist(), "k": m.k.tolist(), "C0_white": m.C0_white.tolist(),
             "estimated_rgb": m.estimated_rgb.tolist()} for m in mats]


def main() -> None:
    arrays: dict[str, np.ndarray] = {}

    def entry(key: str, value: np.ndarray) -> dict[str, Any]:
        out = {"dtype": str(value.dtype), "shape": list(value.shape), "sha256": array_digest(value)}
        if value.size <= 60_000:
            arrays[key] = value
            out["array"] = key
        return out

    def result_entry(key: str, result: dp.LayerDpResult) -> dict[str, Any]:
        return {"recipes": entry(f"{key}_recipes", result.recipes), "linear_rgb": entry(f"{key}_linear", result.linear_rgb),
                "switch_counts": entry(f"{key}_switches", result.switch_counts), "metadata": result.metadata()}

    cases: list[dict[str, Any]] = []
    settings = [
        (3, 1, "white", {}), (3, 5, "white", {}), (5, 5, "black", {}), (5, 10, "white", {}), (8, 10, "white", {}),
        (4, 30, "white", {"state_cell_lab": 2.0}), (5, 15, "black", {"state_cell_lab": 1.0}),
        (6, 8, "white", {"max_states": 50}), (6, 8, "white", {"max_states": 6}), (5, 6, "white", {"recipe_dtype": "uint16"}),
        (5, 5, "WHITE", {}), (0, 5, "white", {}), (3, 0, "white", {}), (3, 5, "white", {"state_cell_lab": 0.0}),
        (5, 5, "white", {"max_states": 4}), (300, 2, "white", {}), (3, 5, "gray", {}),
    ]
    for number, (count, layers, substrate, options) in enumerate(settings):
        mats = materials(count, 300 + number)
        case: dict[str, Any] = {"materials": describe(mats), "layer_count": layers, "layer_height_mm": 0.08,
                                "substrate": substrate, "options": options, "progress": []}
        kwargs = {**options}
        if "recipe_dtype" in kwargs:
            kwargs["recipe_dtype"] = np.dtype(kwargs["recipe_dtype"])
        try:
            result = dp.generate_layer_dp_recipes(
                mats, layers, 0.08, substrate,
                progress_callback=lambda fraction, info: case["progress"].append([fraction, info]), **kwargs)
        except Exception as error:  # noqa: BLE001
            case["error"] = {"type": type(error).__name__, "message": str(error)}
        else:
            case["result"] = result_entry(str(number), result)
        cases.append(case)

    # The memo continues from a shallower result; every depth must equal a direct build.
    dp.clear_layer_dp_memo()
    mats = materials(5, 900)
    cached = []
    for depth in (5, 10, 7, 10, 12):
        result = dp.generate_layer_dp_recipes_cached(mats, depth, 0.08, "white")
        cached.append({"depth": depth, "result": result_entry(f"cached_{depth}_{len(cached)}", result)})
    save_json(OUT / "cases.json", {"cases": cases, "cached": {"materials": describe(mats), "runs": cached},
                                   "defaults": {"state_cell_lab": dp.DEFAULT_STATE_CELL_LAB, "max_states": dp.DEFAULT_MAX_STATES}})
    save_npz(OUT / "arrays.npz", **arrays)
    write_manifest(OUT, source="Upstream ec3df716 outputs for inputs made by gen_material_layer_dp.py", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
