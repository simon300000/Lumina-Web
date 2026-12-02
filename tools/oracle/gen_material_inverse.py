# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/material_inverse_refinement.py.

    tools/oracle/run.sh python tools/oracle/gen_material_inverse.py

Runs upstream ec3df716 with seeded synthetic materials. Writes tests/fixtures/material_inverse/:
  cases.json   materials, arguments and results of refine_material_matches() and its helpers
  arrays.npz   the larger arrays
"""
from __future__ import annotations

from dataclasses import asdict
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()

from core import material_inverse_refinement as mir
from core.material_color_solver import MaterialParams, linear_to_srgb_uint8, rgb_to_lab

OUT = FIXTURES / "material_inverse"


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
    return [{"name": m.name, "directory_name": m.directory_name, "E": m.E.tolist(), "k": m.k.tolist(),
             "C0_white": m.C0_white.tolist(), "estimated_rgb": m.estimated_rgb.tolist()} for m in mats]


def main() -> None:
    arrays: dict[str, np.ndarray] = {}
    cases: list[dict[str, Any]] = []
    small = {"max_refine_bottom_prefixes": 600, "max_refine_top_suffixes": 300}
    settings = [
        (4, 5, "white", 6, {}, 1), (4, 5, "black", 6, small, 1), (12, 6, "white", 10, small, 1),
        (12, 6, "white", 10, small, 3), (12, 10, "black", 8, {**small, "refine_bottom_neighbors": 1}, 1),
        (12, 10, "white", 8, {**small, "refine_bottom_neighbors": 5, "max_refine_materials": 5}, 1),
        (6, 5, "white", 4, {"enabled": False}, 1), (6, 5, "white", 0, small, 1),
        (6, 5, "white", 4, {**small, "required_color_tolerance": 0.0, "seed": 9}, 1),
        (6, 5, "gray", 3, small, 1), (6, 5, "white", 3, small, 1),
    ]
    for number, (count, layers, substrate, rows, config, parallelism) in enumerate(settings):
        mats = materials(count, 100 + number)
        rng = np.random.default_rng(200 + number)
        targets = rng.integers(0, 256, (rows, 3), dtype=np.uint8)
        recipes = rng.integers(0, count, (rows, layers)).astype(np.int32)
        baseline_srgb = linear_to_srgb_uint8(mir._predict_linear_for_recipes(
            recipes=recipes, materials=mats, layer_height_mm=0.08, substrate="white")) if rows else np.zeros((0, 3), np.uint8)
        delta = (np.linalg.norm(rgb_to_lab(baseline_srgb) - rgb_to_lab(targets), axis=1) if rows else np.zeros(0))
        if number == len(settings) - 1:
            recipes = recipes[:, :-1]  # wrong shape
        case: dict[str, Any] = {"materials": describe(mats), "layer_count": layers, "layer_height_mm": 0.08,
                                "substrate": substrate, "config": config, "parallelism": parallelism}
        for name, value in (("targets", targets), ("baseline_srgb", baseline_srgb), ("baseline_recipes", recipes),
                            ("baseline_delta_e", delta)):
            arrays[f"{number}_{name}"] = value
            case[name] = f"{number}_{name}"
        try:
            result = mir.refine_material_matches(
                target_srgb=targets, baseline_matched_srgb=baseline_srgb, baseline_recipes=recipes,
                baseline_delta_e=delta, materials=mats, layer_count=layers, layer_height_mm=0.08, substrate=substrate,
                config=mir.MaterialInverseRefinementConfig(**config), parallelism=parallelism)
        except Exception as error:  # noqa: BLE001
            case["error"] = {"type": type(error).__name__, "message": str(error)}
        else:
            for name in ("matched_srgb", "recipes", "delta_e", "improved_mask"):
                arrays[f"{number}_out_{name}"] = getattr(result, name)
                case[f"out_{name}"] = f"{number}_out_{name}"
        cases.append(case)

    helpers: dict[str, Any] = {}
    alpha = np.array([[0.5, 0.25, 1.0], [0.0, 0.5, 0.5], [0.0, 0.0, 0.0], [1e-300, 2.0, 0.9]])
    beta = np.array([[0.1, 0.2, 0.0], [0.3, 0.1, 0.6], [0.0, 0.2, 0.0], [0.0, -0.5, 0.05]])
    required = mir.compute_required_bottom_colors(np.array([0.4, 0.3, 0.2]), alpha, beta)
    helpers["required"] = {"alpha": alpha.tolist(), "beta": beta.tolist(), "result": [[repr(float(v)) for v in row] for row in required],
                           "mask": mir.required_bottom_color_mask(required, tolerance=0.03).tolist()}
    mats = materials(12, 7)
    helpers["subset"] = {"materials": describe(mats), "rows": []}
    rng = np.random.default_rng(8)
    for limit in (8, 3, 12, 20):
        target = rng.integers(0, 256, 3, dtype=np.uint8)
        baseline = rng.integers(0, 12, 6).astype(np.int32)
        subset = mir._select_material_subset(target_srgb=target, baseline_recipe=baseline, materials=mats, max_materials=limit)
        helpers["subset"]["rows"].append({"target": target.tolist(), "baseline": baseline.tolist(), "limit": limit,
                                          "result": subset.tolist()})
    save_json(OUT / "cases.json", {"cases": cases, "helpers": helpers,
                                   "defaults": asdict(mir.MaterialInverseRefinementConfig())})
    save_npz(OUT / "arrays.npz", **arrays)
    write_manifest(OUT, source="Upstream ec3df716 outputs for inputs made by gen_material_inverse.py", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
