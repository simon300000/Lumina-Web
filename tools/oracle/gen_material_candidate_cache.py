# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/material_candidate_cache.py (configs, small builds, saved runtimes and lookups).

    ORACLE_DATA=material-candidate-cache tools/oracle/run.sh python tools/oracle/gen_material_candidate_cache.py

Builds a few small candidate runtimes with upstream's build_material_candidate_runtime (the exact enumeration,
the streaming replacement branch with and without a pool multiplier and execution blocks, and the layer DP
branch) and saves them with save_material_candidate_runtime into
tests/fixtures/material_candidate_cache/cache_root/_solver_cache (the original file names and .meta.json files).
The Web test compares its own builds with the arrays in these files, then loads the files and compares lookups.

Writes tests/fixtures/material_candidate_cache/expected.json. The comparison rules are in
web/test/material_candidate_cache.test.ts.
"""
from __future__ import annotations

import dataclasses
import json
import shutil
from typing import Any

import numpy as np

from oracle_common import FIXTURES, deterministic

deterministic()

from core import material_candidate_cache as mcc
from core import material_color_solver as solver
from core.material_candidate_sampling import generate_candidate_recipes
from core.material_color_solver import MaterialParams

OUT = FIXTURES / "material_candidate_cache"
ROOT = OUT / "cache_root"
rng = np.random.default_rng(20261204)
Config = mcc.MaterialCandidateCacheConfig


def floats(array: Any) -> list[float]:
    return [float(x) for x in np.asarray(array, dtype=np.float64).reshape(-1)]


def ints(array: Any) -> list[int]:
    return [int(x) for x in np.asarray(array).reshape(-1)]


def error(exc: BaseException) -> list[str]:
    text = str(exc)
    if str(OUT) in text:
        raise RuntimeError(f"local path in an error message: {text}")
    return [type(exc).__name__, text]


def material(name: str, E: list[float], k: list[float]) -> MaterialParams:
    E_arr = np.asarray(E, dtype=np.float64)
    return MaterialParams(
        name=name, directory_name=f"Brand/{name}", E=E_arr, k=np.asarray(k, dtype=np.float64),
        C0_white=np.asarray([0.9, 0.9, 0.9], dtype=np.float64),
        estimated_rgb=solver.linear_to_srgb_uint8(E_arr.reshape(1, 3))[0],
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
BLACK = material("PLA Black", [0.01, 0.01, 0.012], [20.0, 20.0, 20.0])
CYAN = material("PLA Cyan", [0.02, 0.45, 0.60], [11.0, 6.5, 5.5])
MAGENTA = material("PLA Magenta", [0.62, 0.05, 0.40], [6.5, 13.0, 7.0])
ALL = [WHITE, RED, BLUE, YELLOW, BLACK, CYAN, MAGENTA]


def idx(m: MaterialParams) -> int:
    return next(i for i, other in enumerate(ALL) if other is m)


def config_json(cfg: Config) -> dict[str, Any]:
    return dataclasses.asdict(cfg)


def config_cases() -> dict[str, Any]:
    named = {
        "preview_safe": Config.preview_safe(),
        "default_persisted": Config.default_persisted(),
        "quality_8m": Config.quality_8m(),
        "recommended_persisted": Config.recommended_persisted(),
        "max_persisted": Config.max_persisted(),
    }
    budgets = [1, 1000, 4_194_304, 4_194_305, 8_388_608, 8_388_609, 33_554_432, 33_554_433, 67_108_864]
    return {
        "constants": {
            name: getattr(mcc, name) for name in (
                "PREVIEW_SAFE_CANDIDATE_BUDGET", "LEGACY_PERSISTED_CANDIDATE_BUDGET", "QUALITY_8M_CANDIDATE_BUDGET",
                "RECOMMENDED_PERSISTED_CANDIDATE_BUDGET", "MAX_PERSISTED_CANDIDATE_BUDGET",
                "DEFAULT_PERSISTED_CANDIDATE_BUDGET", "HYBRID_CANDIDATE_SCHEMA_VERSION",
                "HYBRID_CANDIDATE_ALGORITHM_VERSION",
            )
        },
        "named": {name: config_json(cfg) for name, cfg in named.items()},
        "persisted_for_budget": [[b, config_json(Config.persisted_for_budget(b))] for b in budgets],
        "plain": [[b, config_json(Config(candidate_budget=b))] for b in budgets],
        "explicit_multiplier": [
            [m, config_json(Config(candidate_budget=1000, candidate_pool_multiplier=m))] for m in (0, -3, 1, 5)
        ],
        "uses_layer_dp": [
            [t, n, Config(candidate_budget=10, layer_dp_min_layer_count=t).uses_layer_dp(n)]
            for t in (0, 11, 5, -1) for n in (4, 5, 10, 11, 30)
        ],
    }


def parameter_cases() -> list[dict[str, Any]]:
    cases = []
    for materials, layers, height, substrate, budget, cfg in (
        ([WHITE, RED, BLUE, YELLOW], 5, 0.08, "white", 1_048_576, None),
        ([WHITE, RED, BLUE, YELLOW], 10, 0.04, "black", 33_554_432, None),
        ([WHITE, RED, BLUE], 11, 0.08, "white", 4_000, None),
        ([CYAN, MAGENTA, WHITE], 12, 0.1, "white", 4_000, Config(candidate_budget=4_000, layer_dp_state_cell_lab=2.0)),
        ([CYAN, MAGENTA, WHITE], 12, 0.1, "white", 4_000, Config(candidate_budget=4_000, layer_dp_min_layer_count=0)),
        ([WHITE, BLACK], 3, 1.0, "white", 8, Config.preview_safe()),
    ):
        cases.append({
            "materials": [idx(m) for m in materials], "layer_count": layers, "layer_height_mm": height,
            "substrate": substrate, "candidate_budget": budget,
            "config": None if cfg is None else config_json(cfg),
            "parameters": mcc._candidate_cache_parameters(materials, layers, height, substrate, budget, cfg),
        })
    return cases


def helper_cases() -> dict[str, Any]:
    lab = np.concatenate([
        rng.uniform([-5, -140, -140], [105, 140, 140], (40, 3)),
        np.array([[0, -128, -128], [100, 127, 127], [50, 0, 0], [99.99, 126.9, -127.9]]),
    ]).astype(np.float32)
    out: dict[str, Any] = {
        "chunk_counts": [[t, c, mcc._chunk_counts(t, c)] for t, c in ((0, 5), (1, 5), (10, 5), (11, 5), (7, 100))],
        "lab": floats(lab),
        "lab_cell_keys": [[g, ints(mcc._lab_cell_keys(lab, g))] for g in (0, 1, 16, 64, 1024)],
        "pool_multiplier": [
            [b, mcc._candidate_pool_multiplier_for_budget(b)]
            for b in (1, 4_194_304, 4_194_305, 8_388_608, 8_388_609, 33_554_432, 33_554_433)
        ],
        "anchors": [],
    }
    for m, n, budget in ((4, 5, 1000), (4, 5, 6), (3, 1, 50), (1, 4, 10), (5, 11, 64)):
        anchors = mcc._anchor_candidate_recipes(
            material_count=m, layer_count=n, budget=budget, recipe_dtype=np.dtype(np.uint8))
        out["anchors"].append({"m": m, "n": n, "budget": budget, "shape": list(anchors.shape), "recipes": ints(anchors)})
    return out


def coverage_cases() -> list[dict[str, Any]]:
    cases = []
    for materials, layers, height, substrate, budget, kwargs in (
        ([WHITE, RED, BLUE, YELLOW], 5, 0.08, "white", 200,
         {"candidate_pool_multiplier": 3, "batch_recipe_count": 64, "lab_grid_resolution": 16}),
        ([CYAN, MAGENTA, WHITE, BLACK], 6, 0.04, "black", 150,
         {"candidate_pool_multiplier": 2, "batch_recipe_count": 1000, "lab_grid_resolution": 8, "seed": 5}),
        ([WHITE, RED], 4, 0.08, "white", 30, {"candidate_pool_multiplier": 1}),
    ):
        cfg = Config(candidate_budget=budget, **kwargs)
        initial = generate_candidate_recipes(
            material_count=len(materials), layer_count=layers, candidate_budget=budget, seed=cfg.seed)
        result = mcc._coverage_selected_recipes(
            initial=initial, materials=materials, layer_height_mm=height, substrate=substrate, config=cfg)
        cases.append({
            "materials": [idx(m) for m in materials], "layer_count": layers, "layer_height_mm": height,
            "substrate": substrate, "config": config_json(cfg),
            "initial_recipes": ints(initial.recipes), "initial_pinned": ints(initial.pinned_mask),
            "recipes": ints(result.recipes), "recipes_dtype": result.recipes.dtype.name,
            "pinned": ints(result.pinned_mask),
        })
    return cases


# name, materials, layer_count, layer_height, substrate, config kwargs, persisted budget (for load)
BUILDS = [
    # Exact enumeration: 4 ** 5 = 1024 <= budget, in chunks of 100.
    ("exact4x5", [WHITE, RED, BLUE, YELLOW], 5, 0.08, "white",
     {"candidate_budget": 2048, "batch_recipe_count": 100}),
    # Exact enumeration in execution blocks of 77 rows.
    ("exact3x6_exec", [CYAN, MAGENTA, WHITE], 6, 0.04, "black",
     {"candidate_budget": 729, "batch_recipe_count": 1000, "execution_batch_recipe_count": 77}),
    # Replacement branch with the default pool multiplier (8) and a coarse Lab grid.
    ("stream4x6_pool", [WHITE, RED, BLUE, YELLOW], 6, 0.08, "white",
     {"candidate_budget": 500, "batch_recipe_count": 256, "lab_grid_resolution": 16}),
    # Replacement branch without oversampling, Sobol drawn in execution blocks.
    ("stream5x7_exec", [WHITE, BLACK, CYAN, MAGENTA, YELLOW], 7, 0.1, "black",
     {"candidate_budget": 900, "candidate_pool_multiplier": 1, "batch_recipe_count": 300,
      "execution_batch_recipe_count": 100, "seed": 7, "lab_grid_resolution": 32}),
    # Budget below the material count.
    ("stream5x2_tiny", [WHITE, BLACK, CYAN, MAGENTA, YELLOW], 2, 0.08, "white",
     {"candidate_budget": 3, "batch_recipe_count": 2}),
    # Layer DP branch: 3 ** 11 > budget.
    ("dp3x11", [WHITE, RED, BLUE], 11, 0.08, "white",
     {"candidate_budget": 1500, "batch_recipe_count": 512}),
    # A deep stack that is still enumerated exactly (2 ** 11 <= budget): metadata keeps the layer_dp key.
    ("dp_exact2x11", [WHITE, BLACK], 11, 0.04, "white",
     {"candidate_budget": 4096, "batch_recipe_count": 1000}),
]

STRIP = ("cache_id", "built_at", "build_worker_count")


def targets() -> np.ndarray:
    grid = np.stack(np.meshgrid(*(np.arange(0, 256, 85),) * 3, indexing="ij"), axis=-1).reshape(-1, 3)
    rand = rng.integers(0, 256, (30, 3))
    ramp = np.stack([np.arange(40, 220, 12), np.arange(30, 120, 6), np.full(15, 90)], axis=1)
    near = rand[:8] + rng.integers(-4, 5, (8, 3))
    return np.clip(np.concatenate([grid, rand, ramp, near]), 0, 255).astype(np.uint8)


def lookup_cases(runtime, materials, permuted) -> dict[str, Any]:
    t = targets()
    out: dict[str, Any] = {"targets": ints(t), "lookup": [], "lookup_top_k": []}
    meta = runtime.metadata
    for refine in (True, False):
        runtime.metadata = {**meta, "inverse_refinement": {**meta["inverse_refinement"], "enabled": refine}}
        for user, hue, coherence in (
            (materials, 0.0, 0.0), (materials, 0.35, 0.0), (materials, 0.0, 0.5), (permuted, 0.35, 0.95),
        ):
            rgb, recipes, de = runtime.lookup(t, user, hue_weight=hue, neighbor_coherence=coherence)
            out["lookup"].append({
                "refine": refine, "permuted": user is permuted, "hue_weight": hue, "neighbor_coherence": coherence,
                "matched_rgb": ints(rgb), "recipes": ints(recipes), "recipes_dtype": recipes.dtype.name,
                "delta_e": floats(de),
            })
    runtime.metadata = meta
    one = runtime.lookup(t[:1], permuted, hue_weight=0.2)
    out["lookup_single"] = [ints(one[0]), ints(one[1]), floats(one[2])]
    for index in (0, 9, 40):
        for top_k, spacing in ((1, 0.0), (5, 1.5), (12, 6.0), (100, 0.0)):
            suggestions = runtime.lookup_top_k(t[index], permuted, top_k=top_k, min_spacing=spacing)
            out["lookup_top_k"].append({
                "target": index, "top_k": top_k, "min_spacing": spacing,
                "suggestions": [[ints(s.matched_rgb), ints(s.recipe), s.delta_e] for s in suggestions],
            })
    errors = {}
    for label, call in {
        "lookup_bad_shape": lambda: runtime.lookup(t[:, :2], materials),
        "lookup_1d": lambda: runtime.lookup(t[0], materials),
        "lookup_wrong_palette": lambda: runtime.lookup(t, materials[:-1]),
        "top_k_bad_shape": lambda: runtime.lookup_top_k(t[:2], materials, top_k=3, min_spacing=1.0),
        "top_k_zero": lambda: runtime.lookup_top_k(t[0], materials, top_k=0, min_spacing=1.0),
        "top_k_negative_spacing": lambda: runtime.lookup_top_k(t[0], materials, top_k=3, min_spacing=-1.0),
        "top_k_wrong_palette": lambda: runtime.lookup_top_k(t[0], materials[:-1], top_k=3, min_spacing=1.0),
    }.items():
        try:
            call()
            errors[label] = None
        except ValueError as exc:
            errors[label] = error(exc)
    out["errors"] = errors
    empty = runtime.lookup(t[:0], materials)
    out["empty_lookup"] = [list(a.shape) + [a.dtype.name] for a in empty]
    return out


def main() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    expected: dict[str, Any] = {
        "materials": [params_json(m) for m in ALL],
        "configs": config_cases(),
        "parameters": parameter_cases(),
        "helpers": helper_cases(),
        "coverage": coverage_cases(),
        "builds": {},
    }
    with_lookups = {"stream4x6_pool", "dp3x11", "exact3x6_exec"}
    for name, materials, layers, height, substrate, kwargs in BUILDS:
        cfg = Config(**kwargs)
        runtime = mcc.build_material_candidate_runtime(
            materials=materials, layer_count=layers, layer_height_mm=height, substrate=substrate, config=cfg)
        path = mcc.save_material_candidate_runtime(runtime, cache_root=ROOT)
        meta = json.loads(mcc._candidate_cache_meta_path_for(path).read_text(encoding="utf-8"))
        stripped = {k: v for k, v in meta.items() if k not in STRIP}
        if "layer_dp_build" in stripped:
            stripped["layer_dp_build"] = {
                k: v for k, v in stripped["layer_dp_build"].items() if k != "elapsed_seconds"}
        permuted = materials[::-1]
        entry = {
            "materials": [idx(m) for m in materials], "permuted": [idx(m) for m in permuted],
            "layer_count": layers, "layer_height_mm": height, "substrate": substrate, "config": config_json(cfg),
            "file": path.name, "candidate_count": runtime.valid_cell_count, "metadata": stripped,
            "metadata_keys": list(meta.keys()),
        }
        loaded = mcc.load_material_candidate_runtime(
            materials, layers, height, substrate, candidate_budget=cfg.candidate_budget, cache_root=ROOT, config=cfg)
        entry["loaded"] = loaded is not None and loaded.cache_id == runtime.cache_id
        entry["load_default_config"] = mcc.load_material_candidate_runtime(
            materials, layers, height, substrate, candidate_budget=cfg.candidate_budget, cache_root=ROOT) is not None
        if name in with_lookups:
            entry.update(lookup_cases(loaded, materials, permuted))
        expected["builds"][name] = entry
    (OUT / "expected.json").write_text(
        json.dumps(expected, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n", encoding="utf-8")
    for path in OUT.rglob("*"):
        if path.is_file() and str(OUT) in path.read_bytes().decode("latin-1"):
            raise RuntimeError(f"local path in {path.name}")


if __name__ == "__main__":
    main()
