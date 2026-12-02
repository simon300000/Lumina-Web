# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the dynamic-layer pipeline boundary and the replacement rebuild.

    ORACLE_DATA=material-dynamic-layers tools/oracle/run.sh python tools/oracle/gen_material_dynamic_layers.py

Covers core/pipeline/material_dynamic_layers.py (solve_dynamic_material_targets on the production solver path,
recompute_dynamic_material_benefit_curve, _record_dynamic_material_error), core/material_dynamic_replacement.py
(rebuild_dynamic_material_after_replacement) and api/workers/converter_workers.py worker_prepare_material_catalog.
The solver caches go to a scratch directory (LUMINA_RUNTIME_CACHE_DIR below build/oracle). The worker reads the
material archives of tests/fixtures/material_solver/materials.

Writes tests/fixtures/material_dynamic_layers/expected.json; the comparison rules are in
web/test/material_dynamic_layers.test.ts.
"""
from __future__ import annotations

import json
import os
import shutil
from typing import Any

import numpy as np

from oracle_common import DATA, FIXTURES, array_digest, deterministic

deterministic()
CACHE = DATA / "runtime-cache"
if CACHE.exists():
    shutil.rmtree(CACHE)
CACHE.mkdir(parents=True)
os.environ["LUMINA_RUNTIME_CACHE_DIR"] = str(CACHE)

from api.workers.converter_workers import worker_prepare_material_catalog  # noqa: E402
from core import material_dynamic_solver as ds  # noqa: E402
from core.material_color_solver import MaterialParams, linear_to_srgb_uint8  # noqa: E402
from core.material_dynamic_replacement import rebuild_dynamic_material_after_replacement  # noqa: E402
from core.pipeline import material_dynamic_layers as mdl  # noqa: E402

OUT = FIXTURES / "material_dynamic_layers"
MATERIALS_DIR = FIXTURES / "material_solver" / "materials"
rng = np.random.default_rng(20261203)


def ints(array: Any) -> list[int]:
    return [int(x) for x in np.asarray(array).reshape(-1)]


def bools(array: Any) -> list[int]:
    return [int(bool(x)) for x in np.asarray(array).reshape(-1)]


def floats(array: Any) -> list[float]:
    return [float(x) for x in np.asarray(array, dtype=np.float64).reshape(-1)]


def error(exc: BaseException) -> list[str]:
    text = str(exc)
    for local in (str(OUT), str(MATERIALS_DIR), str(CACHE), "/Users/", "/private/"):
        if local in text:
            return [type(exc).__name__, "<local path>"]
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
BLACK = material("PLA 黑色", [0.01, 0.01, 0.012], [20.0, 20.0, 20.0], None)
ALL = [WHITE, RED, BLUE, BLACK]


def idx(m: MaterialParams) -> int:
    return next(i for i, other in enumerate(ALL) if other is m)


def targets_json(out) -> dict[str, Any]:
    matched, recipes, delta, info, meta = out
    return {
        "matched": {"shape": list(matched.shape), "dtype": str(matched.dtype), "values": ints(matched)},
        "recipes": {"shape": list(recipes.shape), "dtype": str(recipes.dtype), "values": ints(recipes)},
        "delta": {"shape": list(delta.shape), "dtype": str(delta.dtype), "values": floats(delta)},
        "info": info, "meta": meta,
    }


# ---------------------------------------------------------------------------- solve_dynamic_material_targets

SOLVES = [
    {"name": "white_5_6_tol1", "materials": [RED, WHITE, BLUE], "backing": 1, "height": 0.08,
     "substrate": "white", "min": 5, "max": 6, "tolerance": 1.0},
    {"name": "black_5_5_tol0", "materials": [BLUE, BLACK, WHITE], "backing": 0, "height": 0.1,
     "substrate": "black", "min": 5, "max": 5, "tolerance": 0.0},
]


def solve_kwargs(case: dict[str, Any], colors: np.ndarray, counts: np.ndarray) -> dict[str, Any]:
    return {
        "unique_colors": colors, "pixel_counts": counts, "materials": case["materials"],
        "backing_material_index": case["backing"], "layer_height_mm": case["height"],
        "substrate": case["substrate"], "min_layer_count": case["min"], "max_layer_count": case["max"],
        "delta_e00_tolerance": case["tolerance"],
    }


def solve_cases(colors: np.ndarray, counts: np.ndarray) -> dict[str, Any]:
    out: dict[str, Any] = {"colors": ints(colors), "counts": ints(counts), "cases": []}
    for case in SOLVES:
        result = mdl.solve_dynamic_material_targets(**solve_kwargs(case, colors, counts))
        out["cases"].append({
            **{k: v for k, v in case.items() if k != "materials"},
            "materials": [idx(m) for m in case["materials"]], "result": targets_json(result),
        })
    first = SOLVES[0]
    empty = mdl.solve_dynamic_material_targets(**solve_kwargs(
        first, np.zeros((0, 3), dtype=np.uint8), np.zeros((0,), dtype=np.int64)))
    out["empty"] = targets_json(empty)

    def call(**overrides):
        kwargs = {**solve_kwargs(first, colors, counts), **overrides}
        return lambda: mdl.solve_dynamic_material_targets(**kwargs)

    zero_counts = counts.copy()
    zero_counts[2] = 0
    out["errors"] = {
        "backing_bool": capture(call(backing_material_index=True)),
        "backing_str": capture(call(backing_material_index="1")),
        "backing_range": capture(call(backing_material_index=3)),
        "backing_negative": capture(call(backing_material_index=-1)),
        "config_min": capture(call(min_layer_count=4)),
        "config_order": capture(call(min_layer_count=7)),
        "config_tolerance": capture(call(delta_e00_tolerance=6.0)),
        "zero_count": capture(call(pixel_counts=zero_counts)),
        "height_zero": capture(call(layer_height_mm=0.0)),
        "substrate": capture(call(substrate="grey")),
        # Errors before the empty-target shortcut and inside it.
        "empty_backing": capture(call(unique_colors=np.zeros((0, 3), dtype=np.uint8), backing_material_index=5)),
    }
    return out


# ---------------------------------------------------------------------------- benefit curve

def curve_cases(colors_meta: list[dict], colors: np.ndarray) -> dict[str, Any]:
    h, w = 13, 17
    owners = rng.integers(0, len(colors) + 3, (h, w))
    extra = np.asarray([[1, 2, 3], [250, 251, 252], [7, 7, 7]], dtype=np.uint8)
    palette = np.concatenate([colors, extra])
    target_map = palette[owners].astype(np.uint8)
    mask = rng.random((h, w)) < 0.8
    entries = list(colors_meta)
    junk: list[Any] = [
        "not a dict",
        {"target_srgb": [1, 2], "layer_cap_options": [{"max_effective_layer_count": 5, "delta_e00": 1.0}]},
        {"target_srgb": [1, 2, 3], "layer_cap_options": []},
        {"target_srgb": [1, 2, 3], "layer_cap_options": "x"},
        {"target_srgb": (250, 251, 252), "layer_cap_options": [
            "x", {"delta_e00": 1.0}, {"max_effective_layer_count": None, "delta_e00": 1.0},
            {"max_effective_layer_count": "5", "delta_e00": "2.5"}, {"max_effective_layer_count": 6.9, "delta_e00": 3},
            {"max_effective_layer_count": "x", "delta_e00": 1.0}, {"max_effective_layer_count": 7, "delta_e00": None},
            {"max_effective_layer_count": 5, "delta_e00": 0.25}, {"max_effective_layer_count": True, "delta_e00": 9.0},
        ]},
        {"target_srgb": [7.9, 7.2, 7.0], "layer_cap_options": [{"max_effective_layer_count": 4, "delta_e00": 0.5}]},
        {"target_srgb": [9, 9, 9], "layer_cap_options": [{"max_effective_layer_count": 3, "delta_e00": 4.0}]},
        {"target_srgb": list(map(int, colors[0])), "layer_cap_options": [{"max_effective_layer_count": 6, "delta_e00": 8.0}]},
    ]
    mixed = entries[:5] + junk + entries[5:]
    recompute = mdl.recompute_dynamic_material_benefit_curve
    row_mask = rng.random((1, w)) < 0.5
    return {
        "shape": [h, w], "target_map": ints(target_map), "mask": bools(mask), "row_mask": bools(row_mask),
        "junk": junk,
        "masked": recompute(entries, target_map, mask),
        "unmasked": recompute(entries, target_map, None),
        "list_mask": recompute(entries, target_map, mask.tolist()),
        "row_masked": recompute(entries, target_map, row_mask),
        "scalar_mask": recompute(entries, target_map, np.asarray(False)),
        "mixed": recompute(mixed, target_map, mask),
        "junk_only": recompute(junk, target_map, mask),
        "no_entries": recompute([], target_map, mask),
        "no_pixels": recompute(entries, target_map, np.zeros((h, w), dtype=bool)),
        "empty_map": recompute(entries, np.zeros((0, 0, 3), dtype=np.uint8), None),
        "errors": {
            "mask_shape": capture(lambda: recompute(entries, target_map, np.ones((h - 1, w), dtype=bool))),
            "target_overflow": capture(lambda: recompute(
                [{"target_srgb": [256, 0, 0], "layer_cap_options": [{"max_effective_layer_count": 5,
                                                                     "delta_e00": 1.0}]}], target_map, None)),
        },
    }


# ---------------------------------------------------------------------------- replacement rebuild

def scene(case: dict[str, Any], colors: np.ndarray, solved) -> dict[str, np.ndarray]:
    matched_rows, print_rows = solved[0], solved[1]
    h, w = 9, 11
    owners = rng.integers(0, 8, (h, w))
    target_map = colors[owners].astype(np.uint8)
    solid = rng.random((h, w)) < 0.85
    matched = matched_rows[owners].astype(np.uint8)
    matrix = print_rows[owners].astype(np.int32)
    matrix[~solid] = -1
    diff = (rng.random((h, w)) < 0.25) & solid
    diff[0, :3] = True  # includes one transparent pixel when present
    updated = matched.copy()
    new_colors = np.asarray([[200, 30, 90], [12, 200, 140]], dtype=np.uint8)
    choice = rng.integers(0, 3, (h, w))
    updated[diff & (choice == 0)] = new_colors[0]
    updated[diff & (choice == 1)] = new_colors[1]
    updated[diff & (choice == 2)] = colors[9]
    return {"target_map": target_map, "solid": solid, "matched": matched, "matrix": matrix, "diff": diff,
            "updated": updated}


def rebuild_json(result) -> dict[str, Any]:
    return {
        "matched": ints(result.matched_rgb), "matched_dtype": str(result.matched_rgb.dtype),
        "matrix": ints(result.material_matrix), "matrix_dtype": str(result.material_matrix.dtype),
        "matrix_shape": list(result.material_matrix.shape),
        "target_map": ints(result.target_rgb_map), "target_dtype": str(result.target_rgb_map.dtype),
        "info": result.dynamic_layer_info, "solver_info": result.solver_info,
    }


def rebuild_cases(colors: np.ndarray, counts: np.ndarray) -> dict[str, Any]:
    case = SOLVES[0]
    solved = mdl.solve_dynamic_material_targets(**solve_kwargs(case, colors, counts))
    s = scene(case, colors, solved)
    h, w = s["solid"].shape
    region = np.zeros((h, w), dtype=bool)
    region[4:7, 2:6] = True
    stale = np.zeros((h, w), dtype=bool)
    stale[~s["solid"]] = True
    common = {
        "updated_rgb": s["updated"], "diff_mask": s["diff"], "target_rgb_map": s["target_map"],
        "solid_mask": s["solid"], "material_matrix": s["matrix"], "materials": case["materials"],
        "backing_material_index": case["backing"], "layer_height_mm": case["height"],
        "substrate": case["substrate"], "min_layer_count": case["min"], "max_layer_count": case["max"],
        "delta_e00_tolerance": case["tolerance"],
    }
    rebuild = rebuild_dynamic_material_after_replacement
    overrides = [{"region_id": "r1", "recipe": [0, 1, 2]}]
    existing = {"dynamic_engine": "old", "kept": 3}
    with_override = rebuild(**common, region_masks={"r1": region}, recipe_overrides=overrides,
                            existing_solver_info=existing)
    uint8_common = {**common, "material_matrix": np.where(s["matrix"] < 0, 255, s["matrix"]).astype(np.uint8)}
    stale_override = rebuild(**uint8_common, region_masks={"r1": stale}, recipe_overrides=overrides)
    plain = rebuild(**common)

    def call(**overrides_):
        kwargs = {**common, **overrides_}
        return lambda: rebuild(**kwargs)

    def missing_solver(**kwargs):
        out = mdl.solve_dynamic_material_targets(**kwargs)
        info = dict(out[3])
        info["colors"] = info["colors"][1:]
        return (*out[:3], info, out[4])

    def bad_solver(**kwargs):
        out = mdl.solve_dynamic_material_targets(**kwargs)
        info = dict(out[3])
        info["colors"] = [dict(entry) for entry in info["colors"]]
        info["colors"][-1]["print_recipe_top_to_bottom"] = info["colors"][-1]["print_recipe_top_to_bottom"][:-1]
        return (*out[:3], info, out[4])

    def junk_solver(**kwargs):
        out = mdl.solve_dynamic_material_targets(**kwargs)
        info = dict(out[3])
        info["colors"] = ["x", {"target_srgb": [1, 2]}, *info["colors"]]
        return (*out[:3], info, out[4])

    empty_region = np.zeros((h, w), dtype=bool)
    return {
        "shape": [h, w], "layers": case["max"],
        "target_map": ints(s["target_map"]), "solid": bools(s["solid"]), "matched": ints(s["matched"]),
        "matrix": ints(s["matrix"]), "diff": bools(s["diff"]), "updated": ints(s["updated"]),
        "region": bools(region), "overrides": overrides, "existing": existing,
        "with_override": rebuild_json(with_override),
        "stale_override": rebuild_json(stale_override),
        "plain": rebuild_json(plain),
        "junk_solver": rebuild_json(rebuild(**common, solver=junk_solver)),
        "errors": {
            "rgb_shape": capture(call(target_rgb_map=s["target_map"][:-1])),
            "diff_shape": capture(call(diff_mask=s["diff"][:, :-1])),
            "solid_shape": capture(call(solid_mask=s["solid"][:-1])),
            "matrix_shape": capture(call(material_matrix=s["matrix"][:, :-1])),
            "matrix_ndim": capture(call(material_matrix=s["matrix"][:, :, 0])),
            "matrix_width": capture(call(material_matrix=s["matrix"][:, :, :-1])),
            "no_solid": capture(call(solid_mask=np.zeros((h, w), dtype=bool))),
            "override_type": capture(call(region_masks={"r1": region}, recipe_overrides=["x"])),
            "override_missing": capture(call(region_masks={"r1": region}, recipe_overrides=[{"region_id": "r2"}])),
            "override_none_id": capture(call(region_masks={"": region}, recipe_overrides=[{"region_id": None}])),
            "override_shape": capture(call(region_masks={"r1": region[:-1]}, recipe_overrides=overrides)),
            "override_list": capture(call(region_masks={"r1": region.tolist()}, recipe_overrides=overrides)),
            "override_empty": capture(call(region_masks={"r1": empty_region}, recipe_overrides=overrides)),
            "override_no_masks": capture(call(region_masks=None, recipe_overrides=overrides)),
            "solver_missing": capture(call(solver=missing_solver)),
            "solver_bad": capture(call(solver=bad_solver)),
            "solver_config": capture(call(min_layer_count=4)),
        },
    }


# ---------------------------------------------------------------------------- error record and worker

def record_cases() -> dict[str, Any]:
    def record(exc: Exception) -> dict[str, Any]:
        ctx = mdl._record_dynamic_material_error({"kept": 1}, exc)
        info = dict(ctx["material_dynamic_layer_error"])
        assert info.pop("exception") is exc
        return {**ctx, "material_dynamic_layer_error": info}

    return {
        "candidate": record(ds.DynamicMaterialCandidateError(
            "boom", layer_count=6, phase="exact_search", target_srgb=(1, 2, 3))),
        "solver": record(ds.DynamicMaterialSolverError("engines failed")),
        "value": record(ValueError("bad value")),
    }


def worker_cases() -> dict[str, Any]:
    names = ["PLA White", "PLA Red", "Brand/PLA Blue"]
    args = (names, 0, 0.08, 5, 6, str(MATERIALS_DIR))
    first = worker_prepare_material_catalog(*args)
    second = worker_prepare_material_catalog(*args)
    other_backing = worker_prepare_material_catalog(names, 2, 0.08, 5, 6, str(MATERIALS_DIR))
    from core.material_lut_synthesis import load_multiple_materials
    materials = load_multiple_materials(names, materials_dir=str(MATERIALS_DIR))
    cached = ds.prepare_dynamic_material_catalog(
        materials, 0, 0.08, "white", ds.DynamicMaterialSolveConfig(5, 6, 0.0))
    catalog = cached.catalog
    return {
        "names": names, "backing": 0, "height": 0.08, "min": 5, "max": 6,
        "cached": [first, second], "other_backing": other_backing, "hit": cached.cache_hit,
        "before": cached.candidate_count_before_dedup, "rows": int(catalog.score_srgb.shape[0]),
        "digests": {
            "score_srgb": array_digest(catalog.score_srgb), "print_recipes": array_digest(catalog.print_recipes),
            "minimum_actual_layer_counts": array_digest(catalog.minimum_actual_layer_counts),
        },
        "errors": {
            "missing": capture(lambda: worker_prepare_material_catalog(
                ["PLA White", "No Such Material"], 0, 0.08, 5, 6, str(MATERIALS_DIR))),
            "order": capture(lambda: worker_prepare_material_catalog(names, 0, 0.08, 7, 6, str(MATERIALS_DIR))),
            "backing": capture(lambda: worker_prepare_material_catalog(names, 3, 0.08, 5, 6, str(MATERIALS_DIR))),
        },
    }


def main() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    base = rng.integers(0, 256, (12, 3))
    colors = np.unique(np.concatenate([base, [[255, 255, 255], [0, 0, 0]]]).astype(np.uint8), axis=0)
    counts = rng.integers(1, 5000, len(colors)).astype(np.int64)
    solves = solve_cases(colors, counts)
    expected = {
        "materials": [params_json(m) for m in ALL],
        "solve": solves,
        "curve": curve_cases(solves["cases"][0]["result"]["info"]["colors"], colors),
        "rebuild": rebuild_cases(colors, counts),
        "record": record_cases(),
        "worker": worker_cases(),
    }
    text = json.dumps(expected, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
    for local in ("/Users/", "/private/", "/var/folders/"):
        if local in text:
            raise RuntimeError(f"local path in the reference: {local}")
    (OUT / "expected.json").write_text(text, encoding="utf-8")


if __name__ == "__main__":
    main()
