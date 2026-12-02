# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the material workbench: gamut coverage, cache overview and chart payloads.

    ORACLE_DATA=material-gamut tools/oracle/run.sh python tools/oracle/gen_material_gamut.py

Covers core/material_gamut_coverage.py (reference cells, coverage, colour groups, match accuracy, fixed-layer and
dynamic-layer gamut, material contributions), core/material_cache_overview.py (describe, prepare and delete),
core/material_cache_visualization.py (chart payloads, the blockwise Lab hull) and
api/workers/material_workbench_workers.py. Materials are the archives of tests/fixtures/material_solver/materials
(three materials, small layer counts, so every candidate set is complete and the run is short). Cache files are
written to a new directory below the oracle data directory, not committed.

Writes tests/fixtures/material_gamut/expected.json (compact); the comparison rules are in
web/test/material_gamut.test.ts.
"""
from __future__ import annotations

import dataclasses
import json
import tempfile
from pathlib import Path
from typing import Any

import numpy as np

from oracle_common import DATA, FIXTURES, array_digest, deterministic

deterministic()

from api.workers import material_workbench_workers as ww
from core import material_cache_overview as mco
from core import material_cache_visualization as mcv
from core import material_gamut_coverage as mgc
from core.material_cache import build_material_solver_cache, save_material_solver_cache
from core.material_candidate_cache import (
    PREVIEW_SAFE_CANDIDATE_BUDGET,
    MaterialCandidateCacheConfig,
    build_material_candidate_runtime,
    save_material_candidate_runtime,
)
from core.material_color_solver import MaterialParams, rgb_to_lab
from core.material_lut_synthesis import load_multiple_materials

OUT = FIXTURES / "material_gamut"
MATERIALS = FIXTURES / "material_solver" / "materials"
NAMES = ["PLA White", "PLA Red", "Brand/PLA Blue"]
RUN = Path(tempfile.mkdtemp(prefix="run-", dir=DATA))
rng = np.random.default_rng(20261202)


def floats(array: Any) -> list[float]:
    return [float(x) for x in np.asarray(array, dtype=np.float64).reshape(-1)]


def ints(array: Any) -> list[int]:
    return [int(x) for x in np.asarray(array).reshape(-1)]


def capture(call) -> list[str] | None:
    try:
        call()
    except Exception as exc:  # noqa: BLE001 - every error is a reference value
        return [type(exc).__name__, str(exc)]
    return None


def params_json(p: MaterialParams) -> dict[str, Any]:
    return {
        "name": p.name, "directory_name": p.directory_name, "E": floats(p.E), "k": floats(p.k),
        "C0_white": floats(p.C0_white), "estimated_rgb": ints(p.estimated_rgb), "material_type": p.material_type,
    }


def plain(value: Any) -> Any:
    """dataclasses.asdict with every SrgbCoverage given its percent, and saved-file times left out."""
    if isinstance(value, mgc.SrgbCoverage):
        return {**dataclasses.asdict(value), "percent": value.percent}
    if isinstance(value, mco.SavedFileInfo):
        return {"present": True}
    if isinstance(value, mco.DynamicLayerCacheOverview):
        out = {f.name: plain(getattr(value, f.name)) for f in dataclasses.fields(value)}
        return {**out, "is_ready": value.is_ready}
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {f.name: plain(getattr(value, f.name)) for f in dataclasses.fields(value)}
    if isinstance(value, (list, tuple)):
        return [plain(item) for item in value]
    return value


def root(name: str) -> str:
    path = RUN / name
    path.mkdir()
    return str(path)


def reference_keys() -> dict[str, Any]:
    out: dict[str, Any] = {}
    for cell in (5.0, 12.5):
        keys = mgc.srgb_reference_cell_keys(cell)
        out[str(cell)] = {
            "count": int(keys.shape[0]), "digest": array_digest(keys), "head": ints(keys[:5]), "tail": ints(keys[-5:]),
        }
    out["errors"] = [capture(lambda c=c: mgc.srgb_reference_cell_keys(c)) for c in (0.4, float("nan"), float("inf"))]
    return out


def group_masks() -> dict[str, Any]:
    lab = np.concatenate([
        rng.uniform([0, -110, -110], [100, 110, 110], size=(300, 3)),
        np.array([
            [50, 8, 0], [50, 7.999, 0], [30, 0, 0], [29.999, 0, 0], [35, 10, 10], [60, 20, 20], [85, 20, 20],
            [60, 60, 0], [60, 60.001, 0], [60, 0, 0], [60, -0.0, -0.0], [60, 10 * np.cos(np.radians(25)), 10 * np.sin(np.radians(25))],
        ], dtype=np.float64),
    ])
    masks = mgc.color_group_masks(lab)
    return {"lab": floats(lab), "masks": {group: ints(masks[group].astype(np.uint8)) for group in mgc.COLOR_GROUPS}}


def coverage_and_accuracy() -> dict[str, Any]:
    sets = {
        "random300": rng.integers(0, 256, size=(300, 3), dtype=np.uint8),
        "random5": rng.integers(0, 256, size=(5, 3), dtype=np.uint8),
        "one": np.array([[12, 200, 31]], dtype=np.uint8),
        "empty": np.zeros((0, 3), dtype=np.uint8),
        "repeated": np.repeat(rng.integers(0, 256, size=(9, 3), dtype=np.uint8), 7, axis=0),
        "greys": np.repeat(np.arange(0, 256, 17, dtype=np.uint8)[:, None], 3, axis=1),
    }
    out = {}
    for name, colors in sets.items():
        out[name] = {
            "srgb": ints(colors),
            "coverage": plain(mgc.measure_srgb_coverage(colors)),
            "coverage_12_5": plain(mgc.measure_srgb_coverage(colors, cell_size=12.5)),
            "accuracy": plain(mgc.measure_match_accuracy(colors)),
        }
    return out


def hulls() -> dict[str, Any]:
    random_lab = rng.uniform([0, -90, -90], [100, 90, 90], size=(200, 3)).astype(np.float32)
    line = np.array([[50, t, 2 * t] for t in range(-10, 11)], dtype=np.float32)
    cases = {
        "random_b16": (random_lab, 16), "random_b7": (random_lab, 7), "random_default": (random_lab, 65_536),
        "line_b4": (line, 4), "two": (line[:2], 65_536), "dupes_b3": (np.repeat(random_lab[:4], 3, axis=0), 3),
        "empty": (np.zeros((0, 3), dtype=np.float32), 65_536),
    }
    return {
        name: {"lab": floats(lab), "block_rows": block, "hull": plain(mcv._compute_lab_hull(lab, block_rows=block))}
        for name, (lab, block) in cases.items()
    }


def charts(materials: list[MaterialParams]) -> dict[str, Any]:
    srgb = rng.integers(0, 256, size=(57, 3), dtype=np.uint8)
    lab = rgb_to_lab(srgb)
    out: dict[str, Any] = {"srgb": ints(srgb)}
    out["color_set"] = [
        plain(mcv.build_color_set_chart_details(srgb, lab, metadata=meta, max_points=mp, grid_resolution=grid))
        for meta, mp, grid in [
            ({"layer_count": 6, "layer_height_mm": 0.08, "substrate": "black"}, 20, 64),
            ({"layer_count": 6.7, "layer_height_mm": 1, "substrate": 3}, 0, 32),
            ({"layer_count": "6", "total_cell_count": 1000}, 8000, 64),
            ({"total_cell_count": 0.5, "layer_count": True}, 56, 0),
            ({"total_cell_count": -3}, 19, 0),
        ]
    ]
    out["empty"] = plain(mcv.build_color_set_chart_details(
        np.zeros((0, 3), dtype=np.uint8), np.zeros((0, 3), dtype=np.float32), metadata={}, max_points=10,
    ))
    runtime = build_material_candidate_runtime(
        materials=materials, layer_count=5, layer_height_mm=0.08, substrate="white",
        config=MaterialCandidateCacheConfig.preview_safe(),
    )
    details = mcv.build_material_runtime_details(runtime, max_points=30)
    out["runtime"] = {**plain(details), "palette_hash": None}
    return out


def fixed_layer(materials: list[MaterialParams]) -> dict[str, Any]:
    cache_root = root("fixed")
    steps = []

    def step(name: str) -> None:
        steps.append({
            "step": name,
            "overview": plain(mco.describe_fixed_layer_caches(materials, 5, 0.08, "white", cache_root=cache_root)),
            "gamut": plain(mgc.compute_fixed_layer_gamut(materials, 5, 0.08, "white", max_points=40, cache_root=cache_root)),
        })

    step("cold")
    runtime = build_material_candidate_runtime(
        materials=materials, layer_count=5, layer_height_mm=0.08, substrate="white",
        config=MaterialCandidateCacheConfig.persisted_for_budget(PREVIEW_SAFE_CANDIDATE_BUDGET),
    )
    save_material_candidate_runtime(runtime, cache_root=cache_root)
    step("smart_cache")
    save_material_solver_cache(build_material_solver_cache(materials, 5, 0.08, "white", grid_resolution=64), cache_root=cache_root)
    step("exhaustive")
    black = plain(mgc.compute_fixed_layer_gamut(materials[::-1], 6, 0.04, "black", max_points=25, cache_root=root("fixed_black")))
    return {"steps": steps, "black_6": black}


def dynamic_layer(materials: list[MaterialParams]) -> dict[str, Any]:
    palette = [materials[1], materials[0], materials[2]]
    args = (palette, 1, 0.08, "white", 5, 6)
    cache_root = root("dynamic")
    out: dict[str, Any] = {"order": [1, 0, 2]}
    out["describe_cold"] = plain(mco.describe_dynamic_layer_caches(*args, cache_root=cache_root))
    out["gamut_cold"] = plain(mgc.compute_dynamic_layer_gamut(*args, max_points=40, cache_root=cache_root))
    out["describe_after"] = plain(mco.describe_dynamic_layer_caches(*args, cache_root=cache_root))
    out["gamut_warm"] = plain(mgc.compute_dynamic_layer_gamut(*args, max_points=40, cache_root=cache_root))

    prepare_root = root("prepare")
    out["prepare"] = []
    for _ in range(2):
        result = mco.prepare_dynamic_layer_cache(*args, cache_root=prepare_root)
        out["prepare"].append({**plain(result), "elapsed_seconds": result.elapsed_seconds if not result.built else None})
    out["delete"] = []
    for _ in range(2):
        removed = mco.delete_dynamic_layer_cache(*args, cache_root=prepare_root)
        out["delete"].append({
            "removed": removed,
            "overview": plain(mco.describe_dynamic_layer_caches(*args, cache_root=prepare_root)),
        })
    out["wide"] = plain(mco.describe_dynamic_layer_caches(palette, 0, 0.08, "black", 5, 12, cache_root=prepare_root))
    out["errors"] = [
        capture(lambda: mco.describe_dynamic_layer_caches(palette, 0, 0.08, "white", 4, 6, cache_root=prepare_root)),
        capture(lambda: mco.describe_dynamic_layer_caches(palette, 0, 0.08, "white", 7, 6, cache_root=prepare_root)),
        capture(lambda: mgc.compute_dynamic_layer_gamut(palette, 0, 0.08, "white", 5, 31, cache_root=prepare_root)),
    ]
    return out


def contributions(materials: list[MaterialParams]) -> dict[str, Any]:
    return {
        "three_5": plain(mgc.compute_material_contributions(materials, 5, 0.08, "white")),
        "two_6_black": plain(mgc.compute_material_contributions(materials[1:], 6, 0.04, "black")),
        "one_5": plain(mgc.compute_material_contributions(materials[:1], 5, 0.08, "white")),
    }


def workers() -> dict[str, Any]:
    def params(**changes: Any) -> dict[str, Any]:
        return {
            "directory_names": list(NAMES), "materials_dir": str(MATERIALS), "cache_root": root(changes.pop("root")),
            "layer_mode": "fixed", "layer_count": 5, "min_layer_count": None, "backing_index": None,
            "layer_height_mm": 0.08, "substrate": "white", "max_points": 30, **changes,
        }

    dynamic = params(root="w_dynamic", layer_mode="dynamic", layer_count=6, min_layer_count=5, backing_index=2)
    prepared = ww.worker_material_cache_prepare(dynamic)
    return {
        "fixed": plain(ww.worker_material_gamut_coverage(params(root="w_fixed"))),
        "contributions": plain(ww.worker_material_gamut_contributions(params(root="w_contrib", layer_count=5))),
        "prepare": {**plain(prepared), "elapsed_seconds": None},
        "dynamic": plain(ww.worker_material_gamut_coverage(dynamic)),
        "delete": ww.worker_material_cache_delete(dynamic),
        "missing": capture(lambda: ww.worker_material_gamut_coverage({**params(root="w_missing"), "directory_names": ["missing dir"]})),
    }


def main() -> None:
    materials = load_multiple_materials(NAMES, materials_dir=str(MATERIALS))
    value = {
        "names": NAMES,
        "materials": [params_json(m) for m in materials],
        "reference_keys": reference_keys(),
        "group_masks": group_masks(),
        "sets": coverage_and_accuracy(),
        "hulls": hulls(),
        "charts": charts(materials),
        "fixed": fixed_layer(materials),
        "dynamic": dynamic_layer(materials),
        "contributions": contributions(materials),
        "workers": workers(),
        "numpy": np.__version__,
    }
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    for bad in ("/Users/", "/private/", "/var/folders/", str(DATA)):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "expected.json").write_text(text + "\n", encoding="utf-8")
    print(f"expected.json: {len(text)} bytes")


if __name__ == "__main__":
    main()
