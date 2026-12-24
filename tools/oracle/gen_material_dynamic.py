# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the dynamic-layer material solver and its caches.

    ORACLE_DATA=material-dynamic tools/oracle/run.sh python tools/oracle/gen_material_dynamic.py

Covers core/colorchecker/color_metrics.py delta_e_2000, core/material_dynamic_solver.py (the Numba ΔE00 kernel,
build_dynamic_candidate_catalog, search_dynamic_catalog_exact with both engines, solve_dynamic_material_colors with
hand-made runtimes and with the production path, build_material_layer_benefit_curve, errors),
core/material_dynamic_catalog_cache.py and core/material_dynamic_match_cache.py (keys, signatures, saved files) and
core/material_layer_fallback_policy.py.

The production solve saves its catalog and match files in
tests/fixtures/material_dynamic/cache_root/_solver_cache (the original file names). Writes
tests/fixtures/material_dynamic/expected.json; the comparison rules are in web/test/material_dynamic*.test.ts.
"""
from __future__ import annotations

import dataclasses
import hashlib
import json
import math
import shutil
from typing import Any

import numpy as np

from oracle_common import FIXTURES, array_digest, deterministic

deterministic()

from core import material_dynamic_catalog_cache as dcc
from core import material_dynamic_match_cache as dmc
from core import material_dynamic_solver as ds
from core import material_layer_fallback_policy as flp
from core.colorchecker.color_metrics import ciede2000_sample_pairs, delta_e_2000
from core.material_cache import MaterialSolverCache, canonical_palette_order
from core.material_candidate_cache import MaterialCandidateRuntime
from core.material_color_solver import MaterialParams, linear_to_srgb_uint8

OUT = FIXTURES / "material_dynamic"
ROOT = OUT / "cache_root"
rng = np.random.default_rng(20261202)


def floats(array: Any) -> list[float]:
    return [float(x) for x in np.asarray(array, dtype=np.float64).reshape(-1)]


def ints(array: Any) -> list[int]:
    return [int(x) for x in np.asarray(array).reshape(-1)]


def error(exc: BaseException) -> list[str]:
    text = str(exc)
    if str(OUT) in text:
        raise RuntimeError(f"local path in an error message: {text}")
    return [type(exc).__name__, text]


def capture(call) -> list[str] | None:
    try:
        call()
    except Exception as exc:  # noqa: BLE001 - every error is a reference value
        return error(exc)
    return None


def material(name: str, E: list[float], k: list[float], material_type: str | None = "PLA") -> MaterialParams:
    E_arr = np.asarray(E, dtype=np.float64)
    return MaterialParams(
        name=name, directory_name=f"Brand/{name}", E=E_arr, k=np.asarray(k, dtype=np.float64),
        C0_white=np.asarray([0.9, 0.9, 0.9], dtype=np.float64),
        estimated_rgb=linear_to_srgb_uint8(E_arr.reshape(1, 3))[0], material_type=material_type,
    )


def params_json(p: MaterialParams) -> dict[str, Any]:
    return {
        "name": p.name, "directory_name": p.directory_name, "E": floats(p.E), "k": floats(p.k),
        "C0_white": floats(p.C0_white), "estimated_rgb": ints(p.estimated_rgb), "material_type": p.material_type,
    }


WHITE = material("PLA White", [0.92, 0.91, 0.90], [9.0, 9.2, 9.4])
RED = material("PLA Red", [0.70, 0.04, 0.03], [6.0, 14.0, 15.0])
BLUE = material("PLA Blue", [0.03, 0.10, 0.65], [12.0, 9.0, 5.0])
YELLOW = material("PLA Yellow", [0.85, 0.70, 0.02], [5.0, 6.0, 16.0])
BLACK = material("PLA 黑色", [0.01, 0.01, 0.012], [20.0, 20.0, 20.0], None)
ALL = [WHITE, RED, BLUE, YELLOW, BLACK]


def idx(m: MaterialParams) -> int:
    return next(i for i, other in enumerate(ALL) if other.name == m.name)


def match_json(match: ds.DynamicMaterialColorMatch) -> dict[str, Any]:
    def option(o: ds.DynamicMaterialLayerOption) -> list[Any]:
        return [o.max_effective_layer_count, o.actual_layer_count, list(o.matched_srgb),
                list(o.actual_recipe_bottom_to_top), list(o.print_recipe_bottom_to_top), o.delta_e00]
    return {
        "target": list(match.target_srgb), "selected": option(match.selected), "best_range": option(match.best_range),
        "fixed_max": match.fixed_max_delta_e00, "sacrifice": match.delta_e00_sacrifice,
        "options": [option(o) for o in match.layer_cap_options],
    }


def result_json(result: ds.DynamicMaterialSolveResult) -> dict[str, Any]:
    return {
        "engine": result.engine, "before": result.candidate_count_before_dedup,
        "after": result.candidate_count_after_dedup, "layer_counts": list(result.layer_counts),
        "matches": [match_json(m) for m in result.matches],
    }


def search_json(search: ds.ExactDynamicSearchResult) -> dict[str, Any]:
    return {
        "engine": search.engine, "indices": ints(search.cumulative_best_candidate_indices),
        "values": floats(search.cumulative_best_delta_e00), "fixed": floats(search.fixed_max_delta_e00),
    }


def catalog_json(catalog: ds.DynamicCandidateCatalog, full: bool) -> dict[str, Any]:
    fields = {
        "score_srgb": catalog.score_srgb, "score_lab": catalog.score_lab, "print_recipes": catalog.print_recipes,
        "minimum_actual_layer_counts": catalog.minimum_actual_layer_counts,
        "max_layer_reachable": catalog.max_layer_reachable, "source_indices": catalog.source_indices,
    }
    out: dict[str, Any] = {"rows": int(catalog.score_srgb.shape[0]), "width": int(catalog.print_recipes.shape[1])}
    for name, array in fields.items():
        out[name] = {"digest": array_digest(array)}
        if full:
            out[name]["values"] = floats(array) if array.dtype == np.float64 else ints(array)
        else:
            out[name]["head"] = (floats if array.dtype == np.float64 else ints)(array[:4])
    return out


# ---------------------------------------------------------------------------- delta E


def hue_lab(L: float, chroma: float, degrees: float) -> list[float]:
    angle = math.radians(degrees)
    return [L, chroma * math.cos(angle), chroma * math.sin(angle)]


def delta_e_cases() -> dict[str, Any]:
    pairs: list[tuple[list[float], list[float]]] = [(a, b) for a, b, _ in ciede2000_sample_pairs()]
    pairs += [
        ([50.0, 10.0, 0.0], [50.0, -10.0, 0.0]),  # dh = +180 exactly
        ([50.0, -10.0, 0.0], [50.0, 10.0, 0.0]),  # dh = -180 exactly
        ([50.0, -10.0, -0.0], [50.0, 10.0, 0.0]),  # atan2(-0, -x): -180 % 360
        ([60.0, -7.0, -0.0], [40.0, 3.0, -0.0]),
        ([50.0, 0.0, 0.0], [60.0, 5.0, 5.0]),  # C1' = 0
        ([50.0, 0.0, 0.0], [50.0, 0.0, 0.0]),
        ([40.0, 0.0, 0.0], [70.0, 0.0, 0.0]),
        ([30.0, 12.0, -0.0], [30.0, 0.0, 0.0]),
        ([0.0, 0.0, 0.0], [100.0, 0.0, 0.0]),
        (hue_lab(55.0, 30.0, 10.0), hue_lab(45.0, 25.0, 200.0)),  # |dh| > 180, sum < 360
        (hue_lab(55.0, 30.0, 350.0), hue_lab(45.0, 25.0, 160.0)),  # |dh| > 180, sum >= 360
        (hue_lab(70.0, 40.0, 275.0), hue_lab(72.0, 38.0, 276.0)),  # rotation term peak
        (hue_lab(50.0, 60.0, 90.0), hue_lab(50.0, 60.0, 270.0)),
        (hue_lab(50.0, 60.0, 0.0), hue_lab(50.0, 60.0, 180.0)),
    ]
    for _ in range(40):  # hue differences close to 180 degrees
        h = float(rng.uniform(0, 360))
        d = 180.0 + float(rng.choice([-1, 1])) * float(rng.uniform(0, 1e-3))
        pairs.append((hue_lab(float(rng.uniform(5, 95)), float(rng.uniform(1, 80)), h),
                      hue_lab(float(rng.uniform(5, 95)), float(rng.uniform(1, 80)), h + d)))
    random1 = rng.uniform([0, -128, -128], [100, 127, 127], (300, 3))
    random2 = rng.uniform([0, -128, -128], [100, 127, 127], (300, 3))
    pairs += [(list(map(float, a)), list(map(float, b))) for a, b in zip(random1, random2)]
    lab1 = np.asarray([p[0] for p in pairs], dtype=np.float64)
    lab2 = np.asarray([p[1] for p in pairs], dtype=np.float64)
    # One target, one candidate: the search returns the colour difference of the compiled kernel.
    native_values = [
        float(ds.kernels.search_exact(
            lab1[i:i + 1].copy(), lab2[i:i + 1].copy(), np.array([5], dtype=np.int16), np.array([True]), 5, 5)[1][0, 0])
        for i in range(len(lab1))
    ]
    numpy_values = floats(delta_e_2000(lab1, lab2))
    weighted = []
    for k in ((2.0, 1.0, 1.0), (1.0, 0.5, 1.5)):
        weighted.append({"k": list(k), "values": floats(delta_e_2000(lab1[:60], lab2[:60], *k))})
    a3 = rng.uniform([0, -100, -100], [100, 100, 100], (2, 1, 3))
    b3 = rng.uniform([0, -100, -100], [100, 100, 100], (4, 3))
    single = delta_e_2000(lab1[0], lab2[0])
    return {
        "lab1": floats(lab1), "lab2": floats(lab2), "numpy": numpy_values, "native": native_values,
        "native_equals_numpy": [a == b for a, b in zip(native_values, numpy_values)],
        "weighted": weighted,
        "broadcast": {
            "a": floats(a3), "a_shape": list(a3.shape), "b": floats(b3), "b_shape": list(b3.shape),
            "values": floats(delta_e_2000(a3, b3)), "shape": list(delta_e_2000(a3, b3).shape),
            "row_vs_table": floats(delta_e_2000(lab1[3], lab2[:7])),
        },
        "single": {"value": float(single), "shape": list(np.shape(single))},
    }


# ---------------------------------------------------------------------------- catalog and search


def catalog_inputs() -> dict[str, np.ndarray]:
    palette = rng.integers(0, 256, (25, 3))
    choice = rng.integers(0, 25, 70)
    srgb = palette[choice].astype(np.uint8)
    counts = rng.integers(5, 8, 70).astype(np.int16)
    counts[choice == 3] = 7  # one colour only reaches the maximum
    recipes = rng.integers(0, 4, (70, 7)).astype(np.int32)
    return {"srgb": srgb, "counts": counts, "recipes": recipes}


def catalog_cases() -> dict[str, Any]:
    inputs = catalog_inputs()
    catalog = ds.build_dynamic_candidate_catalog(inputs["srgb"], inputs["recipes"], inputs["counts"], 7)
    float_catalog = ds.build_dynamic_candidate_catalog(
        inputs["srgb"].astype(np.float64), inputs["recipes"].astype(np.float32), inputs["counts"].astype(np.int64), 7)
    targets = np.concatenate([rng.integers(0, 256, (18, 3)), inputs["srgb"][:3], [[128, 128, 128], [0, 0, 0]]])
    targets = targets.astype(np.uint8)
    searches = {}
    for lo, hi in ((5, 7), (6, 7), (5, 5), (7, 7)):
        native = ds.search_dynamic_catalog_exact(targets, catalog, lo, hi)
        numpy_ = ds.search_dynamic_catalog_exact(targets, catalog, lo, hi, prefer_numba=False)
        searches[f"{lo}-{hi}"] = {"native": search_json(native), "numpy": search_json(numpy_)}
    empty = ds.search_dynamic_catalog_exact(np.empty((0, 3), dtype=np.uint8), catalog, 5, 7)

    # Exact ties: rows 3 and 5 have the same Lab (row 3 needs 7 layers, row 5 six).
    target = np.array([[120, 90, 60]], dtype=np.uint8)
    lab = ds.rgb_to_lab(np.array([[10, 200, 30], [200, 10, 30], [121, 91, 60], [122, 90, 62], [0, 0, 255],
                                  [122, 90, 62], [119, 90, 60]], dtype=np.uint8))
    lab[6] = lab[2]  # row 6 (5 layers) ties with row 2 (6 layers)
    tie_catalog = ds.DynamicCandidateCatalog(
        score_srgb=np.arange(21, dtype=np.uint8).reshape(7, 3), score_lab=lab,
        print_recipes=np.zeros((7, 7), dtype=np.int32),
        minimum_actual_layer_counts=np.array([5, 5, 6, 7, 5, 6, 5], dtype=np.int16),
        max_layer_reachable=np.array([False, True, False, True, False, False, False]),
        source_indices=np.arange(7, dtype=np.int64),
    )
    tie_targets = np.concatenate([target, np.array([[121, 91, 60], [122, 90, 62], [0, 0, 250]], dtype=np.uint8)])
    ties = {
        "lab": floats(lab), "srgb": ints(tie_catalog.score_srgb), "counts": ints(tie_catalog.minimum_actual_layer_counts),
        "reachable": ints(tie_catalog.max_layer_reachable), "targets": ints(tie_targets),
        "native": search_json(ds.search_dynamic_catalog_exact(tie_targets, tie_catalog, 5, 7)),
        "numpy": search_json(ds.search_dynamic_catalog_exact(tie_targets, tie_catalog, 5, 7, prefer_numba=False)),
    }

    def build(*args):
        return lambda: ds.build_dynamic_candidate_catalog(*args)

    s, r, c = inputs["srgb"], inputs["recipes"], inputs["counts"]
    errors = {
        "max_31": capture(build(s, r, c, 31)),
        "max_bool": capture(build(s, r, c, True)),
        "srgb_shape": capture(build(s[:, :2], r, c, 7)),
        "srgb_empty": capture(build(s[:0], r[:0], c[:0], 7)),
        "srgb_range": capture(build(s.astype(np.int32) + 255, r, c, 7)),
        "srgb_fraction": capture(build(s + 0.5, r, c, 7)),
        "srgb_nan": capture(build(np.where(s == s[0, 0], np.nan, s), r, c, 7)),
        "recipes_shape": capture(build(s, r[:, :6], c, 7)),
        "recipes_negative": capture(build(s, r - 1, c, 7)),
        "counts_shape": capture(build(s, r, c[:-1], 7)),
        "counts_range": capture(build(s, r, c + 1, 7)),
        "search_min_gt_max": capture(lambda: ds.search_dynamic_catalog_exact(targets, catalog, 7, 6)),
        "search_min_4": capture(lambda: ds.search_dynamic_catalog_exact(targets, catalog, 4, 6)),
        "search_catalog_type": capture(lambda: ds.search_dynamic_catalog_exact(targets, "catalog", 5, 6)),
        "search_width": capture(lambda: ds.search_dynamic_catalog_exact(targets, catalog, 5, 8)),
        "search_target_shape": capture(lambda: ds.search_dynamic_catalog_exact(targets[:, :2], catalog, 5, 7)),
        "search_target_range": capture(
            lambda: ds.search_dynamic_catalog_exact(targets.astype(np.int32) - 1, catalog, 5, 7)),
        "search_catalog_counts": capture(lambda: ds.search_dynamic_catalog_exact(targets, dataclasses.replace(
            tie_catalog, minimum_actual_layer_counts=np.array([4, 5, 6, 7, 5, 6, 5], dtype=np.int16)), 5, 7)),
        "catalog_shape": capture(lambda: dataclasses.replace(tie_catalog, score_lab=lab[:6])),
        "catalog_vector_shape": capture(
            lambda: dataclasses.replace(tie_catalog, source_indices=np.arange(6, dtype=np.int64))),
    }
    return {
        "inputs": {"srgb": ints(s), "counts": ints(c), "recipes": ints(r)},
        "catalog": catalog_json(catalog, True),
        "float_inputs_equal": all(
            np.array_equal(getattr(catalog, f.name), getattr(float_catalog, f.name))
            for f in dataclasses.fields(catalog)),
        "targets": ints(targets), "searches": searches,
        "empty_search": [list(empty.cumulative_best_candidate_indices.shape), empty.engine],
        "ties": ties, "errors": errors,
    }


# ---------------------------------------------------------------------------- solve with hand-made runtimes

HAND = [YELLOW, WHITE, RED]


def hand_tables() -> dict[int, np.ndarray]:
    full = np.stack(np.meshgrid(*(np.arange(3),) * 5, indexing="ij"), axis=-1).reshape(-1, 5)
    return {
        5: full.astype(np.uint8),
        6: rng.integers(0, 3, (300, 6)).astype(np.uint8),
        7: rng.integers(0, 3, (300, 7)).astype(np.uint8),
    }


def candidate_runtime(recipes: np.ndarray, layer_count: Any) -> MaterialCandidateRuntime:
    count = len(recipes)
    return MaterialCandidateRuntime(
        candidate_recipes=recipes, achieved_srgb=np.zeros((count, 3), dtype=np.uint8),
        achieved_lab=np.zeros((count, 3), dtype=np.float32), pinned_mask=np.zeros(count, dtype=np.bool_),
        metadata={"layer_count": layer_count},
    )


def solver_cache(recipes: np.ndarray, uniform: np.ndarray, layer_count: int) -> MaterialSolverCache:
    count = len(recipes)
    return MaterialSolverCache(
        lab_centers=np.zeros((count, 3), dtype=np.float32), recipes=recipes,
        achieved_srgb=np.zeros((count, 3), dtype=np.uint8), achieved_lab=np.zeros((count, 3), dtype=np.float32),
        center_delta_e=np.zeros(count, dtype=np.float32), uniform_recipes=uniform,
        uniform_achieved_srgb=np.zeros((len(uniform), 3), dtype=np.uint8),
        metadata={"layer_count": layer_count},
    )


def solve_targets() -> np.ndarray:
    base = rng.integers(0, 256, (24, 3))
    return np.concatenate([base, base[:4], [[255, 255, 255], [0, 0, 0], [128, 128, 128]]]).astype(np.uint8)


def hand_solve_cases() -> dict[str, Any]:
    tables = hand_tables()
    targets = solve_targets()
    cache_table = tables[5][::5][:40]
    uniform = np.repeat(np.arange(3, dtype=np.uint8)[:, None], 5, axis=1)

    def loader(materials, layer_count, height, substrate):
        return candidate_runtime(tables[layer_count], layer_count), 64

    def cache_loader(materials, layer_count, height, substrate):
        if layer_count == 5:
            return solver_cache(cache_table, uniform, 5), 64
        return loader(materials, layer_count, height, substrate)

    def paint_loader(materials, layer_count, height, substrate):
        # The loader of an independent backing only sees the paint materials.
        assert len(materials) == 3 and not any(m.backing_only for m in materials)
        return loader(materials, layer_count, height, substrate)

    blue_backing = dataclasses.replace(BLUE, backing_only=True)
    cases = []
    for name, user, backing, height, substrate, lo, hi, tol, use_cache in (
        ("white_5_7_tol0", HAND, 1, 0.08, "white", 5, 7, 0.0, False),
        ("black_5_7_tol2.5", HAND, 0, 0.04, "black", 5, 7, 2.5, False),
        ("white_6_7_tol5", [RED, YELLOW, WHITE], 2, 0.1, "White", 6, 7, 5.0, False),
        ("white_7_7", HAND, 1, 0.08, "white", 7, 7, 0.0, False),
        ("solver_cache_5_6", HAND, 2, 0.08, "white", 5, 6, 1.0, True),
        ("backing_only_5_7", [*HAND, blue_backing], 3, 0.08, "white", 5, 7, 1.0, False),
        ("backing_only_reordered", [RED, YELLOW, WHITE, blue_backing], 3, 0.08, "white", 5, 6, 0.0, False),
    ):
        config = ds.DynamicMaterialSolveConfig(lo, hi, tol)
        result = ds.solve_dynamic_material_colors(
            targets, user, backing, height, substrate, config, cache_loader if use_cache else paint_loader)
        cases.append({
            "name": name, "materials": [idx(m) for m in user], "backing": backing, "height": height,
            "substrate": substrate, "min": lo, "max": hi, "tolerance": tol, "solver_cache": use_cache,
            "backing_only": user[-1].backing_only,
            "canonical_order": list(canonical_palette_order(user)), "result": result_json(result),
        })
    pixels = [int(x) for x in rng.integers(1, 5000, len(targets))]
    matches = ds.solve_dynamic_material_colors(
        targets, HAND, 1, 0.08, "white", ds.DynamicMaterialSolveConfig(5, 7, 0.0), loader).matches
    curve = ds.build_material_layer_benefit_curve(matches, pixels)
    return {
        "materials": [idx(m) for m in HAND], "tables": {str(n): ints(t) for n, t in tables.items()},
        "cache_table": ints(cache_table), "uniform": ints(uniform), "targets": ints(targets), "cases": cases,
        "curve": {"pixels": pixels, "points": [dataclasses.astuple(p) for p in curve]},
        "curve_errors": curve_errors(matches),
        "errors": loader_errors(tables, targets),
    }


def loader_errors(tables: dict[int, np.ndarray], targets: np.ndarray) -> dict[str, Any]:
    config = ds.DynamicMaterialSolveConfig(5, 6, 1.0)

    def solve(loader, **kwargs):
        args = {"target_srgb": targets, "materials": HAND, "backing_material_index": 1, "layer_height_mm": 0.08,
                "substrate": "white", "config": config, "runtime_loader": loader, **kwargs}
        return lambda: ds.solve_dynamic_material_colors(**args)

    def boom(*_args):
        raise ValueError("boom")

    def width4(_m, n, _h, _s):
        return candidate_runtime(tables[5][:, :4], n), None

    out = {
        "raises": capture(solve(boom)),
        "none": capture(solve(lambda *a: (None, None))),
        "three_items": capture(solve(lambda m, n, h, s: (candidate_runtime(tables[n], n), 1, 2))),
        "not_tuple": capture(solve(lambda m, n, h, s: [candidate_runtime(tables[n], n), 1])),
        "layer_6": capture(solve(lambda m, n, h, s: (candidate_runtime(tables[n], 6), 1))),
        "layer_str": capture(solve(lambda m, n, h, s: (candidate_runtime(tables[n], "5"), 1))),
        "layer_fraction": capture(solve(lambda m, n, h, s: (candidate_runtime(tables[n], 5.5), 1))),
        "layer_bool": capture(solve(lambda m, n, h, s: (candidate_runtime(tables[n], True), 1))),
        "out_of_range": capture(solve(lambda m, n, h, s: (candidate_runtime(tables[n] + 1, n), 1))),
        "width": capture(solve(width4)),
        "empty": capture(solve(lambda m, n, h, s: (candidate_runtime(tables[n][:0], n), 1))),
        "unsupported": capture(solve(lambda m, n, h, s: ("runtime", 1))),
        "uniform_out_of_range": capture(solve(lambda m, n, h, s: (solver_cache(
            tables[5][:10], np.full((1, 5), 7, dtype=np.uint8), n), 1))),
    }
    # A float layer count that is integral is accepted.
    ds.solve_dynamic_material_colors(targets, HAND, 1, 0.08, "white", config,
                                     lambda m, n, h, s: (candidate_runtime(tables[n], float(n)), 1))
    good = lambda m, n, h, s: (candidate_runtime(tables[n], n), 1)  # noqa: E731
    out.update({
        "config_type": capture(solve(good, config=(5, 6, 1.0))),
        "materials_empty": capture(solve(good, materials=[])),
        "materials_type": capture(solve(good, materials=[1, 2])),
        "backing_bool": capture(solve(good, backing_material_index=True)),
        "backing_range": capture(solve(good, backing_material_index=3)),
        "backing_negative": capture(solve(good, backing_material_index=-1)),
        "height_type": capture(solve(good, layer_height_mm="0.08")),
        "height_zero": capture(solve(good, layer_height_mm=0.0)),
        "height_nan": capture(solve(good, layer_height_mm=float("nan"))),
        "substrate": capture(solve(good, substrate="grey")),
        "budget_zero": capture(solve(good, material_candidate_budget=0)),
        "budget_bool": capture(solve(good, material_candidate_budget=True)),
        "targets_shape": capture(solve(good, target_srgb=targets[0])),
        "targets_range": capture(solve(good, target_srgb=targets.astype(np.int32) + 1)),
        "targets_fraction": capture(solve(good, target_srgb=targets + 0.25)),
        "targets_inf": capture(solve(good, target_srgb=np.where(targets == targets[0, 0], np.inf, targets))),
        "config_min_4": capture(lambda: ds.DynamicMaterialSolveConfig(4, 7, 1.0)),
        "config_max_31": capture(lambda: ds.DynamicMaterialSolveConfig(5, 31, 1.0)),
        "config_bool": capture(lambda: ds.DynamicMaterialSolveConfig(True, 7, 1.0)),
        "config_order": capture(lambda: ds.DynamicMaterialSolveConfig(8, 7, 1.0)),
        "config_tolerance_type": capture(lambda: ds.DynamicMaterialSolveConfig(5, 7, "1")),
        "config_tolerance_bool": capture(lambda: ds.DynamicMaterialSolveConfig(5, 7, False)),
        "config_tolerance_nan": capture(lambda: ds.DynamicMaterialSolveConfig(5, 7, float("nan"))),
        "config_tolerance_high": capture(lambda: ds.DynamicMaterialSolveConfig(5, 7, 5.5)),
        "config_tolerance_negative": capture(lambda: ds.DynamicMaterialSolveConfig(5, 7, -0.1)),
        "candidate_error_target": capture(lambda: ds.DynamicMaterialCandidateError(
            "m", layer_count=5, phase="p", target_srgb=(1, 2))),
        "candidate_error_text": str(ds.DynamicMaterialCandidateError(
            "msg", layer_count=6, phase="exact_search", target_srgb=(1, 2, 3))),
    })
    return out


def curve_errors(matches) -> dict[str, Any]:
    curve = ds.build_material_layer_benefit_curve
    other = dataclasses.replace(matches[1], layer_cap_options=matches[1].layer_cap_options[:-1])
    return {
        "length": capture(lambda: curve(matches[:2], [1])),
        "type": capture(lambda: curve(["x"], [1])),
        "count_bool": capture(lambda: curve(matches[:2], [1, True])),
        "count_zero": capture(lambda: curve(matches[:2], [1, 0])),
        "caps": capture(lambda: curve([matches[0], other], [1, 2])),
        "empty": [list(curve([], []))],
    }


# ---------------------------------------------------------------------------- production path and files

PROD = [RED, WHITE, BLACK, BLUE]


def production_cases() -> dict[str, Any]:
    config = ds.DynamicMaterialSolveConfig(5, 7, 1.0)
    budget = 2000
    targets1 = solve_targets()
    targets2 = np.concatenate([targets1[::3], rng.integers(0, 256, (12, 3)).astype(np.uint8)])
    result1 = ds.solve_dynamic_material_colors(
        targets1, PROD, 1, 0.08, "white", config, material_candidate_budget=budget, catalog_cache_root=ROOT)
    cached = ds.load_or_build_persistent_dynamic_catalog(
        PROD, 1, 0.08, "white", config, candidate_budget=budget, cache_root=ROOT)
    colors = ds.load_or_build_persistent_dynamic_catalog(
        PROD, 1, 0.08, "white", config, candidate_budget=budget, cache_root=ROOT, colors_only=True)
    key = dcc.build_dynamic_catalog_cache_key(
        PROD, backing_material_index=1, layer_height_mm=0.08, substrate="white", min_layer_count=5,
        max_layer_count=7, candidate_budget=budget)
    signature = dmc._solve_signature(
        PROD, cached.catalog, 1, 0.08, "white", config, budget, "native-then-numpy")
    signature_json = dmc._json_bytes(dataclasses.asdict(signature)).decode("utf-8")
    catalog_file = dcc.find_dynamic_candidate_catalog_file(key, cache_root=ROOT)
    with np.load(catalog_file) as archive:
        stored_catalog = {name: archive[name] for name in archive.files}
    result2 = ds.solve_dynamic_material_colors(
        targets2, PROD, 1, 0.08, "white", config, material_candidate_budget=budget, catalog_cache_root=ROOT)
    match_files = sorted((ROOT / "_solver_cache" / "dynamic-matches").glob("matches-*.npz"))
    with np.load(match_files[0]) as archive:
        stored_match = {name: archive[name] for name in archive.files}
    pixels = [int(x) for x in rng.integers(1, 100000, len(targets1))]
    return {
        "materials": [idx(m) for m in PROD], "backing": 1, "height": 0.08, "substrate": "white",
        "min": 5, "max": 7, "tolerance": 1.0, "budget": budget,
        "dynamic_canonical_order": list(dcc.dynamic_material_canonical_order(PROD)),
        "key": key.as_metadata(), "serialized_palette": dcc._serialized_palette(PROD),
        "catalog_file": catalog_file.name,
        "catalog_meta": (catalog_file.with_suffix(".meta.json")).read_text(encoding="utf-8"),
        "stored_catalog_metadata": stored_catalog["metadata_json"].tobytes().decode("utf-8"),
        "stored_catalog_recipes": {"digest": array_digest(stored_catalog["print_recipes_canonical"])},
        "cache_hit": cached.cache_hit, "colors_hit": colors.cache_hit,
        "colors": {name: array_digest(getattr(colors.catalog, name))
                   for name in ("score_srgb", "score_lab", "minimum_actual_layer_counts")},
        "catalog": catalog_json(cached.catalog, False), "before": cached.candidate_count_before_dedup,
        "signature": signature_json,
        "signature_id": hashlib.sha256(signature_json.encode("utf-8")).hexdigest(),
        "match_file": match_files[0].name,
        "stored_match": {
            "metadata": stored_match["metadata_json"].tobytes().decode("utf-8"),
            "targets": ints(stored_match["target_srgb"]), "indices": ints(stored_match["candidate_indices"]),
            "values": floats(stored_match["delta_e00"]), "fixed": floats(stored_match["fixed_max_delta_e00"]),
        },
        "targets1": ints(targets1), "targets2": ints(targets2),
        "result1": result_json(result1), "result2": result_json(result2),
        "curve": {"pixels": pixels, "points": [
            dataclasses.astuple(p) for p in ds.build_material_layer_benefit_curve(result1.matches, pixels)]},
    }


def key_cases() -> dict[str, Any]:
    def key(**kwargs):
        args = {"backing_material_index": 0, "layer_height_mm": 0.08, "substrate": "white", "min_layer_count": 5,
                "max_layer_count": 7, "candidate_budget": 100, **kwargs}
        return lambda: dcc.build_dynamic_catalog_cache_key(PROD, **args)

    return {
        "orders": [[[idx(m) for m in palette], list(dcc.dynamic_material_canonical_order(palette))]
                   for palette in (PROD, HAND, ALL, ALL[::-1])],
        "legacy_keys": [dcc._legacy_dynamic_enumeration_key(m) for m in ALL],
        "serialized": [dcc._serialized_material(m) for m in ALL],
        "black_key": dcc.build_dynamic_catalog_cache_key(
            HAND, backing_material_index=2, layer_height_mm=1, substrate="BLACK", min_layer_count=6,
            max_layer_count=30, candidate_budget=5).as_metadata(),
        "backing_only_key": dcc.build_dynamic_catalog_cache_key(
            [*HAND, dataclasses.replace(BLUE, backing_only=True)], backing_material_index=3, layer_height_mm=0.08,
            substrate="white", min_layer_count=5, max_layer_count=7, candidate_budget=5).as_metadata(),
        "errors": {
            "duplicate": capture(lambda: dcc.dynamic_material_canonical_order([WHITE, RED, WHITE])),
            "empty": capture(lambda: dcc.dynamic_material_canonical_order([])),
            "backing": capture(key(backing_material_index=4)),
            "backing_bool": capture(key(backing_material_index=False)),
            "range": capture(key(min_layer_count=4)),
            "range_max": capture(key(max_layer_count=31)),
            "order": capture(key(min_layer_count=8)),
            "budget": capture(key(candidate_budget=0)),
            "height": capture(key(layer_height_mm=float("inf"))),
            "height_type": capture(key(layer_height_mm=None)),
            "substrate": capture(key(substrate="red")),
        },
        "budgets": [[b, s, ds.dynamic_per_layer_candidate_budget(b, s)]
                    for b, s in ((1_048_576, 6), (1_048_576, 7), (1_048_576, 26), (100, 26), (67_108_864, 26),
                                 (2000, 3), (33_554_432, 11))],
        "fallback": {
            "space": [[m, n, str(flp.recipe_space_size(m, n))] for m, n in ((0, 5), (4, 0), (4, 5), (8, 30), (3, 1))],
            "run": [
                [path, mode, count, colors, m, n, flp.should_run_cross_n_fallback(
                    solver_path=path, runtime=None if mode is None else type("R", (), {
                        "mode": mode, "valid_cell_count": count})(),
                    unique_color_count=colors, material_count=m, layer_count=n)]
                for path, mode, count, colors, m, n in (
                    ("cache", "exact", 0, 5, 4, 6), ("cache", "candidate_hybrid", 4096, 5, 4, 6),
                    ("cache", "candidate_hybrid", 4095, 5, 4, 6), ("cache_built_on_the_fly", "bucketed", 10**9, 5, 4, 6),
                    ("runtime", None, 0, 5, 4, 6), ("cache", None, 0, 5, 4, 6), ("cache", "EXACT", 0, 5, 4, 6),
                    ("cache", "exact", 0, 0, 4, 6), ("cache", "exact", 0, 5, 4, 5), ("cache", "exact", 0, 5, 0, 6),
                    ("cache", "candidate_hybrid", "x", 5, 4, 6),
                )
            ],
        },
    }


def main() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    expected: dict[str, Any] = {
        "materials": [params_json(m) for m in ALL],
        "delta_e": delta_e_cases(),
        "catalogs": catalog_cases(),
        "hand": hand_solve_cases(),
        "production": production_cases(),
        "keys": key_cases(),
    }
    for lock in ROOT.rglob("*.lock"):
        lock.unlink()
    (OUT / "expected.json").write_text(
        json.dumps(expected, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n", encoding="utf-8")
    for path in OUT.rglob("*"):
        if path.is_file() and str(OUT) in path.read_bytes().decode("latin-1"):
            raise RuntimeError(f"local path in {path.name}")


if __name__ == "__main__":
    main()
