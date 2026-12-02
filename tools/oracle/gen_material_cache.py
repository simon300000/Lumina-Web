# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/material_cache.py (descriptors, saved caches and their lookups).

    ORACLE_DATA=material-cache tools/oracle/run.sh python tools/oracle/gen_material_cache.py

Builds a few small caches with upstream's build_material_solver_cache and saves them with
save_material_solver_cache into tests/fixtures/material_cache/cache_root/_solver_cache (the original file names and
.meta.json files). The Web test copies these files into its cache store, loads them and compares the lookups.
The build progress calls are recorded too (without the elapsed time) for the Web build.

Writes tests/fixtures/material_cache/expected.json. The comparison rules are in web/test/material_cache.test.ts.
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

import numpy as np

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

from core import material_cache as mc
from core import material_color_solver as solver
from core.material_color_solver import MaterialParams

OUT = FIXTURES / "material_cache"
ROOT = OUT / "cache_root"
rng = np.random.default_rng(20261203)


def floats(array: Any) -> list[float]:
    return [float(x) for x in np.asarray(array, dtype=np.float64).reshape(-1)]


def ints(array: Any) -> list[int]:
    return [int(x) for x in np.asarray(array).reshape(-1)]


def error(exc: BaseException) -> dict[str, Any]:
    text = str(exc)
    if str(OUT) in text:
        raise RuntimeError(f"local path in an error message: {text}")
    return {"error": [type(exc).__name__, text]}


def material(name: str, E: list[float], k: list[float], c0: list[float] | None = None) -> MaterialParams:
    E_arr = np.asarray(E, dtype=np.float64)
    return MaterialParams(
        name=name, directory_name=f"Brand/{name}", E=E_arr, k=np.asarray(k, dtype=np.float64),
        C0_white=np.asarray(c0 if c0 is not None else [0.9, 0.9, 0.9], dtype=np.float64),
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
# Same optical parameters as WHITE: a tie of the enumeration key that keeps the input order.
WHITE_TWIN = material("PLA White Twin", [0.92, 0.91, 0.90], [9.0, 9.2, 9.4])
# Parameters that differ only after the sixth decimal place: equal descriptors.
RED_NEAR = material("PLA Red", [0.70 + 3e-8, 0.04, 0.03], [6.0, 14.0, 15.0 - 2e-8])
# Integral values: the descriptors keep Python floats (1.0, not 1).
GREY = material("PLA Grey", [0.5, 0.5, 0.5], [10.0, 10.0, 10.0], [1.0, 1.0, 1.0])
CYAN = material("PLA Cyan", [0.02, 0.45, 0.60], [11.0, 6.5, 5.5])
MAGENTA = material("PLA Magenta", [0.62, 0.05, 0.40], [6.5, 13.0, 7.0])

ALL = [WHITE, RED, BLUE, YELLOW, BLACK, WHITE_TWIN, RED_NEAR, GREY, CYAN, MAGENTA]


def idx(m: MaterialParams) -> int:
    return next(i for i, other in enumerate(ALL) if other is m)


def is_white(m: MaterialParams) -> bool:
    return m is WHITE or m is WHITE_TWIN


def descriptor_cases() -> list[dict[str, Any]]:
    palettes = [
        [WHITE, RED, BLUE, YELLOW],
        [YELLOW, BLUE, RED, WHITE],
        [WHITE, WHITE_TWIN, RED],
        [WHITE_TWIN, RED, WHITE],
        [RED_NEAR, WHITE],
        [GREY, BLACK, CYAN, MAGENTA, WHITE],
        [BLACK],
    ]
    cases = []
    for palette in palettes:
        cases.append({
            "materials": [idx(m) for m in palette],
            "canonical_palette_order": mc.canonical_palette_order(palette),
            "describe_palette": mc.describe_palette(palette),
            "legacy_keys": [mc._legacy_material_enumeration_key(m) for m in palette],
        })
    return cases


def recorded_build(materials, layer_count, layer_height, substrate, **kwargs):
    calls = []

    def progress(fraction: float, info: dict[str, Any]) -> None:
        calls.append([fraction, {k: v for k, v in info.items() if k != "elapsed_seconds"}])

    cache = mc.build_material_solver_cache(
        materials, layer_count, layer_height, substrate, progress_callback=progress, **kwargs,
    )
    return cache, calls


# name, materials, layer_count, layer_height, substrate, build kwargs
BUILDS = [
    ("exact4x5", [WHITE, RED, BLUE, YELLOW], 5, 0.08, "white", {}),
    ("bucket4x5g16", [WHITE, RED, BLUE, YELLOW], 5, 0.08, "white", {"mode": "bucketed", "grid_resolution": 16}),
    ("bucket4x5g64", [WHITE, RED, BLUE, YELLOW], 5, 0.08, "white", {"mode": "bucketed", "grid_resolution": 64}),
    ("bucket3x6black", [CYAN, MAGENTA, WHITE], 6, 0.04, "black", {"grid_resolution": 64}),
    ("exact_twin", [WHITE, WHITE_TWIN, RED, BLACK], 5, 0.1, "white", {}),
]


def targets() -> np.ndarray:
    grid = np.stack(np.meshgrid(*(np.arange(0, 256, 51),) * 3, indexing="ij"), axis=-1).reshape(-1, 3)
    rand = rng.integers(0, 256, (120, 3))
    # Close pairs and gradients for the neighbour coherence pass.
    ramp = np.stack([np.arange(40, 220, 6), np.arange(30, 120, 3), np.full(30, 90)], axis=1)
    near = rand[:20] + rng.integers(-4, 5, (20, 3))
    return np.clip(np.concatenate([grid, rand, ramp, near, rand[:5]]), 0, 255).astype(np.uint8)


def lookup_cases(cache, materials, permuted) -> dict[str, Any]:
    t = targets()
    out: dict[str, Any] = {"targets": ints(t), "lookup": [], "lookup_top_k": [], "lookup_candidates": []}
    combos = [(materials, h, c) for h in (0.0, 0.35, 1.0) for c in (0.0, 0.5, 0.95)]
    combos += [(permuted, 0.0, 0.5), (permuted, 0.35, 0.95)]
    for user, hue, coherence in combos:
                rgb, recipes, de = cache.lookup(t, user, hue_weight=hue, neighbor_coherence=coherence)
                out["lookup"].append({
                    "permuted": user is permuted, "hue_weight": hue, "neighbor_coherence": coherence,
                    "matched_rgb": ints(rgb), "recipes": ints(recipes), "recipes_dtype": recipes.dtype.name,
                    "delta_e": floats(de),
                })
    for index in (0, 7, 33, 150, 230):
        for top_k, spacing in ((1, 0.0), (5, 1.5), (20, 1.5), (12, 6.0), (300, 0.0)):
            suggestions = cache.lookup_top_k(t[index], permuted, top_k=top_k, min_spacing=spacing)
            out["lookup_top_k"].append({
                "target": index, "top_k": top_k, "min_spacing": spacing,
                "suggestions": [[ints(s.matched_rgb), ints(s.recipe), s.delta_e] for s in suggestions],
            })
    for k in (1, 16, 100):
        rgb, lab, recipes, de = cache.lookup_candidates(t[:12], permuted, k=k)
        out["lookup_candidates"].append({
            "k": k, "shape": list(rgb.shape), "rgb": ints(rgb), "lab": floats(lab), "recipes": ints(recipes),
            "delta_e": floats(de),
        })
    errors = {}
    for label, call in {
        "lookup_bad_shape": lambda: cache.lookup(t[:, :2], materials),
        "lookup_wrong_palette": lambda: cache.lookup(t, materials[:-1]),
        "top_k_bad_shape": lambda: cache.lookup_top_k(t[:2], materials),
        "top_k_zero": lambda: cache.lookup_top_k(t[0], materials, top_k=0),
        "top_k_negative_spacing": lambda: cache.lookup_top_k(t[0], materials, min_spacing=-1.0),
        "candidates_wrong_palette": lambda: cache.lookup_candidates(t, materials[::-1][:-1]),
    }.items():
        try:
            call()
            errors[label] = None
        except ValueError as exc:
            errors[label] = error(exc)["error"]
    out["errors"] = errors
    empty = cache.lookup(t[:0], materials)
    out["empty_lookup"] = [list(a.shape) + [a.dtype.name] for a in empty]
    return out


def main() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    expected: dict[str, Any] = {
        "materials": [params_json(m) for m in ALL],
        "descriptors": descriptor_cases(),
        "policy": [
            [m, n, mc.exhaustive_cache_build_policy(m, n)]
            for m, n in ((1, 5), (4, 5), (10, 5), (16, 6), (17, 6), (8, 8), (11, 10), (2, 11), (64, 4))
        ],
        "exact_eligible": [
            [m, n, mc._is_exact_mode_eligible(m, n)] for m, n in ((10, 5), (11, 5), (10, 6), (4, 8), (3, 10), (1, 30))
        ],
        "builds": {},
    }
    for name, materials, layers, height, substrate, kwargs in BUILDS:
        cache, calls = recorded_build(materials, layers, height, substrate, **kwargs)
        path = mc.save_material_solver_cache(cache, cache_root=ROOT)
        meta = json.loads(mc._cache_meta_path_for(path).read_text(encoding="utf-8"))
        # Another user order with the same descriptors (the twins keep their relative order).
        permuted = [m for m in materials if not is_white(m)][::-1] + [
            m for m in materials if is_white(m)]
        assert mc.describe_palette(permuted) == mc.describe_palette(materials)
        entry = {
            "materials": [idx(m) for m in materials],
            "permuted": [idx(m) for m in permuted],
            "layer_count": layers, "layer_height_mm": height, "substrate": substrate, "kwargs": kwargs,
            "file": path.name, "mode": cache.mode, "valid_cell_count": cache.valid_cell_count,
            "progress": calls,
            "metadata": {k: v for k, v in meta.items() if k not in ("cache_id", "built_at", "build_time_seconds")},
        }
        loaded, grid = mc.load_material_solver_cache_with_fallback(
            materials, layers, height, substrate, grid_resolution=64, cache_root=ROOT,
        )
        entry["fallback_grid"] = grid
        entry.update(lookup_cases(cache, materials, permuted))
        expected["builds"][name] = entry
    # Every file name and metadata field written by upstream; the Web loader reads these exact files.
    expected["listing"] = [
        {k: v for k, v in e.items() if k not in ("cache_file_path", "cache_meta_path")}
        for e in mc.list_cached_entries(ROOT)
    ]
    # Compact JSON (no indent) keeps the file small; full float64 precision as in save_json.
    (OUT / "expected.json").write_text(
        json.dumps(expected, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n", encoding="utf-8")
    for path in ROOT.rglob("*"):
        if path.is_file() and str(OUT) in path.read_bytes().decode("latin-1"):
            raise RuntimeError(f"local path in {path.name}")


if __name__ == "__main__":
    main()
