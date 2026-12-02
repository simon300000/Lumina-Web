# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/vector_matchers.py (MaterialVectorMatcher, fixed layer count).

    ORACLE_DATA=vector-matchers tools/oracle/run.sh python tools/oracle/gen_vector_matchers.py

Materials: the archives of tests/fixtures/material_solver/materials (PLA White, PLA Red, Brand/PLA Blue; written by
gen_material_solver_basics.py, read only here). The solver cache directory is run.sh's LUMINA_RUNTIME_CACHE_DIR
(<data>/cache/_solver_cache, emptied first): a bucketed grid-64 cache for 5 layers is built and saved there, so
from_materials loads it, and the saved files are copied to tests/fixtures/vector_matchers/cache_root/_solver_cache
for the Web test; for 6 layers nothing is saved and load_solver_runtime builds a preview-safe candidate
runtime on the fly (which also runs the cross-N "not worse" fallback). Writes tests/fixtures/vector_matchers/
expected.json. The dynamic branch (_solve_dynamic_for_coverage) is not called: it is replaced on the instance by a
stub that records the coverage map it would get.

Rules for the comparison (fixed before the Web results were seen):
  E: every recorded property (scalars, color_conf, slot_names, preview_colors, dynamic_layer_info,
     material_solver_info), lut_rgb and ref_stacks (shape, dtype, values), the exact-index table, the results of
     exact_lut_index_for_rgb and dynamic_metadata_for_fill, the KDTree points (OpenCV 8-bit Lab, integral) and query
     indices, _rgb_to_lab_static, _normalise_recipes, the runtime mode/actual grid and the dynamic coverage maps.
  N: KDTree query distances: |web - ref| <= 1e-12 * max(1, ref).
"""
from __future__ import annotations

import shutil
from types import SimpleNamespace
from typing import Any

import numpy as np

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

from core import material_cache as mc  # noqa: E402
from core import material_lut_provider as provider  # noqa: E402
from core import material_lut_synthesis as synthesis  # noqa: E402
from core import vector_matchers as vm  # noqa: E402

MATERIALS = FIXTURES / "material_solver" / "materials"
OUT = FIXTURES / "vector_matchers"
ROOT = OUT / "cache_root"
NAMES = ["PLA White", "PLA Red", "Brand/PLA Blue"]
HEIGHT = 0.08


def ints(array: Any) -> list[int]:
    return [int(x) for x in np.asarray(array).reshape(-1)]


def plain(value: Any) -> Any:
    if isinstance(value, dict):
        if any(not isinstance(k, str) for k in value):
            return {"$int_keys": [[k, plain(v)] for k, v in value.items()]}
        return {k: plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, np.ndarray):
        return value.tolist()
    return value


def params_json(p: Any) -> dict[str, Any]:
    return {
        "name": p.name, "directory_name": p.directory_name, "E": [float(x) for x in p.E],
        "k": [float(x) for x in p.k], "C0_white": [float(x) for x in p.C0_white],
        "estimated_rgb": ints(p.estimated_rgb), "material_type": p.material_type,
    }


def snapshot(m: vm.MaterialVectorMatcher) -> dict[str, Any]:
    tree = m.kdtree
    return {
        "lut_path": m.lut_path, "color_mode": m.color_mode, "layer_count": m.layer_count,
        "layer_height_mm": m.layer_height_mm, "substrate": m.substrate,
        "actual_grid_resolution": m.actual_grid_resolution, "hue_weight": m.hue_weight,
        "neighbor_coherence": m.neighbor_coherence, "dynamic_layer_count_enabled": m.dynamic_layer_count_enabled,
        "dynamic_min_layer_count": m.dynamic_min_layer_count, "dynamic_max_layer_count": m.dynamic_max_layer_count,
        "dynamic_delta_e00_tolerance": m.dynamic_delta_e00_tolerance,
        "backing_material_index": m.backing_material_index,
        "color_conf": plain(m.color_conf), "slot_names": m.slot_names, "preview_colors": plain(m.preview_colors),
        "lut_rgb": {"shape": list(m.lut_rgb.shape), "dtype": str(m.lut_rgb.dtype), "data": ints(m.lut_rgb)},
        "ref_stacks": {"shape": list(m.ref_stacks.shape), "dtype": str(m.ref_stacks.dtype), "data": ints(m.ref_stacks)},
        "kdtree": None if tree is None else {"n": int(tree.n), "data": [float(x) for x in tree.data.reshape(-1)]},
        "exact_fill_indices": [[list(k), v] for k, v in m._exact_fill_indices.items()],
        "dynamic_layer_info": plain(m.dynamic_layer_info),
        "material_solver_info": plain(m.material_solver_info),
    }


QUERIES: list[Any] = [
    [255, 0, 0], (0, 0, 0), [0, 0, 1], [-3, 0, 0], [300, -5, 10.7], "123", [9, 9, 9], None, [1, 2], "abc",
    [True, False, 7], [10, 200, 30], [128, 128, 128],
]


def queries(m: vm.MaterialVectorMatcher) -> list[dict[str, Any]]:
    out = []
    for q in QUERIES:
        out.append({
            "rgb": plain(q), "exact": m.exact_lut_index_for_rgb(q),
            "dynamic": plain(m.dynamic_metadata_for_fill(q)),
        })
    return out


def tree_queries(m: vm.MaterialVectorMatcher, rgbs: list[list[int]]) -> list[dict[str, Any]]:
    out = []
    for rgb in rgbs:
        dist, idx = m.kdtree.query(m._rgb_to_lab(np.array([rgb], dtype=np.uint8)))
        out.append({"rgb": rgb, "distance": float(np.asarray(dist).reshape(-1)[0]), "index": int(np.asarray(idx).reshape(-1)[0])})
    return out


def matcher(layer_count: int, **kwargs: Any) -> vm.MaterialVectorMatcher:
    return vm.MaterialVectorMatcher.from_materials(
        materials=MATS, layer_count=layer_count, layer_height_mm=HEIGHT, substrate="white", slot_names=SLOTS,
        preview_colors=PREVIEW, color_conf=CONF, grid_resolution=64, **kwargs,
    )


def stub_dynamic(m: vm.MaterialVectorMatcher, calls: list[Any]) -> None:
    def record() -> None:
        calls.append([[list(k), v] for k, v in m._coverage_by_fill.items()])

    m._solve_dynamic_for_coverage = record  # type: ignore[method-assign]


def area(value: float) -> SimpleNamespace:
    return SimpleNamespace(area=value)


FILLS1: list[Any] = [
    [255, 0, 0], [255, 0, 0], (0, 0, 0), [0, 0, 1], [300, -5, 10.7], "abc", None, [1, 2], "123", [True, False, 7],
    [10, 200, 30],
]
FILLS2: list[Any] = [[128, 128, 128], [255, 0, 0], [0, 0, 0], [200, 220, 240], [5, 5, 5]]
FILLS6: list[Any] = [[255, 255, 255], [230, 40, 40], [30, 60, 200], [120, 120, 120], [250, 200, 200], [20, 20, 20]]
SHAPES: list[Any] = [
    {"color": [10, 20, 30]}, {"color": [10, 20, 30], "match_color": [40, 50, 60]},
    {"color": [1, 1, 1], "match_color": None}, "not a dict", {"color": None}, {},
]


def main() -> None:
    global MATS, SLOTS, PREVIEW, CONF
    synthesis.MATERIALS_DIR = str(MATERIALS)
    provider.MATERIALS_DIR = str(MATERIALS)
    cache_dir = mc.default_cache_directory()
    if not str(cache_dir).startswith(str(DATA)):
        raise RuntimeError("the solver cache directory is not in the oracle data directory")
    for path in (cache_dir, ROOT):
        if path.exists():
            shutil.rmtree(path)
    MATS = provider.load_materials(NAMES)
    SLOTS = synthesis.build_material_slot_names(MATS)
    PREVIEW = synthesis.build_material_preview_colors(MATS)
    CONF = {"name": "Material", "slots": SLOTS, "preview": PREVIEW, "map": {n: i for i, n in enumerate(SLOTS)}}

    built = mc.build_material_solver_cache(MATS, 5, HEIGHT, "white", grid_resolution=64, mode="bucketed")
    mc.save_material_solver_cache(built)
    shutil.copytree(cache_dir, ROOT / "_solver_cache")

    result: dict[str, Any] = {"materials": [params_json(p) for p in MATS], "names": NAMES, "layer_height_mm": HEIGHT}
    result["rgb_to_lab"] = {
        "flat": vm._rgb_to_lab_static(np.array([[0, 0, 0], [255, 255, 255], [12, 200, 77]], dtype=np.uint8)).tolist(),
        "image": vm._rgb_to_lab_static(
            np.array([[[1, 2, 3], [250, 10, 10]], [[0, 128, 255], [77, 77, 77]]], dtype=np.uint8)).tolist(),
    }

    fixed = matcher(5, hue_weight=0.0)
    runtime = fixed._solver_cache
    fixed_case: dict[str, Any] = {
        "runtime": {"type": type(runtime).__name__, "mode": runtime.mode, "grid": fixed.actual_grid_resolution},
        "initial": snapshot(fixed),
    }
    fixed.solve_for_fills(FILLS1)
    fixed_case["after_fills1"] = snapshot(fixed)
    fixed_case["queries1"] = queries(fixed)
    fixed_case["tree1"] = tree_queries(fixed, [[255, 0, 0], [0, 0, 1], [100, 100, 100], [12, 200, 40]])
    fixed.solve_for_fills(FILLS2)
    fixed_case["after_fills2"] = snapshot(fixed)
    fixed_case["queries2"] = queries(fixed)
    fixed_case["tree2"] = tree_queries(fixed, [[255, 0, 0], [129, 127, 128], [6, 5, 5]])
    fixed.solve_for_fills([None, "x", [1]])
    fixed_case["after_invalid"] = snapshot(fixed)
    fixed_case["normalise_recipes"] = [
        {"input": ints(r), "shape": list(r.shape), "output": ints(out := fixed._normalise_recipes(r)),
         "output_shape": list(out.shape)}
        for r in [
            np.zeros((0, 5), dtype=np.int32), np.array([[2], [1]], dtype=np.int32),
            np.array([[0, 1, 2], [2, 2, 1]], dtype=np.int32),
            np.array([[0, 1, 2, 0, 1, 2, 1]], dtype=np.int32),
            np.array([[0, 1, 2, 1, 0]], dtype=np.int32),
        ]
    ]
    result["fixed5"] = fixed_case

    clipped = matcher(5)
    clipped.solve_for_clipped_shapes(SHAPES, scale_factor=2.0)
    result["clipped5"] = {"shapes": SHAPES, "after": snapshot(clipped), "queries": queries(clipped)}

    six = matcher(6, hue_weight=0.0)
    runtime6 = six._solver_cache
    baseline = runtime6.lookup(np.array(sorted({tuple(c) for c in FILLS6}), dtype=np.uint8), MATS)
    six.solve_for_fills(FILLS6)
    result["fixed6"] = {
        "runtime": {"type": type(runtime6).__name__, "mode": runtime6.mode, "grid": six.actual_grid_resolution,
                    "valid_cell_count": int(runtime6.valid_cell_count)},
        "baseline": {"rgb": ints(baseline[0]), "recipes": ints(baseline[1]), "delta_e": [float(x) for x in baseline[2]]},
        "fills": FILLS6, "after": snapshot(six), "tree": tree_queries(six, [[255, 255, 255], [119, 121, 120]]),
    }

    dynamic = matcher(5, dynamic_layer_count_enabled=True, dynamic_min_layer_count=6, dynamic_max_layer_count=7,
                      dynamic_delta_e00_tolerance=0.75, backing_material_index=1)
    calls: list[Any] = []
    stub_dynamic(dynamic, calls)
    initial = snapshot(dynamic)
    geom_shapes = [
        {"color": [10, 20, 30], "geometry": area(1.5)},
        {"color": [10, 20, 30], "geometry": area(0.25)},
        {"color": [1, 2, 3], "match_color": [4, 5, 6], "geometry": area(2.0e-7)},
        {"color": [7, 8, 9], "geometry": area(0.0)},
        {"color": [7, 8, 9], "geometry": area(-1.0)},
        {"color": [300, 8, 9], "geometry": None},
        {"color": [11, 12, 13], "geometry": area(3.000000125)},
        "not a dict",
    ]
    dynamic.solve_for_clipped_shapes(geom_shapes, scale_factor=0.5)
    dynamic.solve_for_fills([[50, 60, 70], [10, 20, 30]])
    dynamic.solve_for_clipped_shapes([{"color": [9, 9, 9], "geometry": area(0.0)}, {"color": [8, 8, 8]}],
                                     scale_factor="bad")
    dynamic.solve_for_clipped_shapes([{"color": None, "geometry": area(1.0)}], scale_factor=1.0)
    result["dynamic"] = {
        "initial": initial,
        "shapes": [
            {k: (v.area if isinstance(v, SimpleNamespace) else v) for k, v in s.items()} if isinstance(s, dict) else s
            for s in geom_shapes
        ],
        "coverage_calls": calls,
    }

    text = str(result)
    for bad in ("/Users/", "/private/", "/var/folders/"):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    result["numpy"] = np.__version__
    save_json(OUT / "expected.json", result)


main()
