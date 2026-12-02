# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the material-archive branch with a fixed layer count.

    ORACLE_DATA=rasterpipe-archive tools/oracle/run.sh python tools/oracle/gen_rasterpipe_archive.py

Covers core/pipeline/p03_core_processing.py _run_material_archive_branch (fixed layer count) and
_snap_svg_to_fill_palette, the material-archive branch of core/pipeline/s02_image_processing.py run, and
core/pipeline/s03_color_replacement.py _apply_material_archive_color_replacements (directly and through run).

The materials are the synthetic ones of tests/fixtures/material_cache/expected.json, and the persisted solver caches
are the ones of tests/fixtures/material_cache/cache_root (both written by gen_material_cache.py; read only here):
MATERIALS_DIR points there, so load_solver_cache finds them like a user's library. Palettes without a cache there
use a candidate runtime that is built during the call. Images and SVGs come from tests/fixtures/common.

Writes tests/fixtures/rasterpipe/archive/{cases.json,arrays.npz}. The comparison rules are in
web/test/pipeline/archive_branch.test.ts.
"""
from __future__ import annotations

import copy
import json
import os
from typing import Any

import numpy as np

from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()

from core import material_cache as mc
from core import material_lut_synthesis as synthesis
from core.material_color_solver import MaterialParams
from core.pipeline import p03_core_processing as p03
from core.pipeline import s02_image_processing as s02
from core.pipeline import s03_color_replacement as s03

OUT = FIXTURES / "rasterpipe" / "archive"
CACHE_FIXTURES = FIXTURES / "material_cache"
mc.MATERIALS_DIR = str(CACHE_FIXTURES / "cache_root")
synthesis.MATERIALS_DIR = mc.MATERIALS_DIR
# run.sh points the launcher cache override at the data directory; the source-deployment location is used here.
os.environ["LUMINA_RUNTIME_CACHE_DIR"] = ""

_expected = json.loads((CACHE_FIXTURES / "expected.json").read_text(encoding="utf-8"))
ALL = [
    MaterialParams(
        name=m["name"], directory_name=m["directory_name"], E=np.asarray(m["E"], dtype=np.float64),
        k=np.asarray(m["k"], dtype=np.float64), C0_white=np.asarray(m["C0_white"], dtype=np.float64),
        estimated_rgb=np.asarray(m["estimated_rgb"], dtype=np.uint8), material_type=m["material_type"],
    )
    for m in _expected["materials"]
]
WHITE, RED, BLUE, YELLOW, BLACK = 0, 1, 2, 3, 4
assert [ALL[i].name for i in (WHITE, RED, BLUE, YELLOW, BLACK)] == [
    "PLA White", "PLA Red", "PLA Blue", "PLA Yellow", "PLA Black"]

arrays: dict[str, np.ndarray] = {}


def store(prefix: str, value: Any, seen: dict[int, str]) -> Any:
    """JSON form of a ctx value; arrays go to arrays.npz (one entry per distinct array object)."""
    if isinstance(value, np.ndarray):
        if id(value) in seen:
            return {"array": seen[id(value)], "dtype": value.dtype.name, "shape": list(value.shape)}
        name = f"{prefix}{len(arrays)}"
        arrays[name] = np.ascontiguousarray(value)
        seen[id(value)] = name
        return {"array": name, "dtype": value.dtype.name, "shape": list(value.shape)}
    if isinstance(value, dict):
        return {str(k): store(prefix, v, seen) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [store(prefix, v, seen) for v in value]
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, MaterialParams):
        raise TypeError("MaterialParams in an output")
    return value


def p03_ctx(image: str, mode: str, width_mm: float, quantize: int, materials: list[int], layers: int,
            **extra: Any) -> dict[str, Any]:
    return {
        "material_source": "material_archive", "image_path": image, "target_width_mm": width_mm,
        "modeling_mode": mode, "quantize_colors": quantize, "materials": materials, "color_layers": layers,
        "layer_height_mm": 0.08, "material_substrate": "white", **extra,
    }


def python_ctx(spec: dict[str, Any]) -> dict[str, Any]:
    ctx = {k: copy.deepcopy(v) for k, v in spec.items() if k != "materials"}
    ctx["image_path"] = str(FIXTURES / spec["image_path"])
    ctx["_material_params"] = [ALL[i] for i in spec["materials"]]
    return ctx


def outputs(before: dict[str, Any], after: dict[str, Any], prefix: str) -> dict[str, Any]:
    seen: dict[int, str] = {}
    changed = {}
    for key, value in after.items():
        if key in before and before[key] is value:
            continue
        changed[key] = store(prefix, value, seen)
    text = json.dumps(changed, ensure_ascii=False, default=str)
    for bad in ("/Users/", "/private/", "/var/folders/"):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    return {"keys": list(after.keys()), "changed": changed}


def run_p03(name: str, spec: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    deterministic()
    ctx = python_ctx(spec)
    before = dict(ctx)
    result = p03.run(ctx)
    assert result is ctx
    return {"name": name, "input": spec, **outputs(before, ctx, f"{name}/")}, ctx


def hex_of(rgb: np.ndarray) -> str:
    return "#%02x%02x%02x" % tuple(int(v) for v in rgb)


def most_common(image: np.ndarray, mask: np.ndarray, rank: int) -> str:
    colors, counts = np.unique(image[mask].reshape(-1, 3), axis=0, return_counts=True)
    order = np.argsort(-counts, kind="stable")
    return hex_of(colors[order[min(rank, len(order) - 1)]])


def replay_regions(base: dict[str, Any], invalid_target: bool) -> list[dict[str, Any]]:
    """Records like the preview request carries: one by matched colour, one by quantized colour."""
    regions = [
        {"matched": most_common(base["matched_rgb"], base["mask_solid"], 0), "replacement": "#3366cc"},
        {"quantized": most_common(base["quantized_image"], base["mask_solid"], 1), "replacement": "#e0c020"},
        {"matched": "zzzzzz", "replacement": "#000000"},
    ]
    if invalid_target:
        regions.append({"matched": most_common(base["matched_rgb"], base["mask_solid"], 2), "replacement": "#12"})
    return regions


def main() -> None:
    p03_cases = []
    bases: dict[str, dict[str, Any]] = {}
    specs = [
        # Candidate runtime built during the call (no cache of this palette); auto dynamic range finds no cache.
        ("hifi_photo_runtime_m3n5", p03_ctx("common/images/photo.png", "high-fidelity", 5.0, 12,
                                            [WHITE, RED, YELLOW], 5, auto_dynamic_range=True), None),
        # Persisted cache of gen_material_cache.py; auto dynamic range uses its lab_centers.
        ("hifi_photo_cache_m4n5", p03_ctx("common/images/photo.png", "high-fidelity", 4.0, 10,
                                          [WHITE, RED, BLUE, YELLOW], 5, auto_dynamic_range=True), None),
        # Pixel mode within the colour budget (no K-Means), runtime of the full 4**6 space: cross-N fallback.
        ("pixel_art_m4n6_nocleanup", p03_ctx("common/images/pixel_art.png", "pixel", 3.2, 64,
                                             [WHITE, RED, BLUE, YELLOW], 6, enable_cleanup=False), None),
        # Pixel mode over the budget: partial alpha flattened, masked K-Means; 11 layers.
        ("pixel_alpha_m2n11", p03_ctx("common/images/alpha.png", "pixel", 4.0, 4, [WHITE, BLACK], 11,
                                      auto_dynamic_range=True), None),
        # No visible pixel: empty colour set, no solver.
        ("hifi_transparent", p03_ctx("common/images/fully_transparent.png", "high-fidelity", 2.0, 8,
                                     [WHITE, RED, YELLOW], 5), None),
        # SVG fill-palette snapping.
        ("svg_shapes_m3n5", p03_ctx("common/svg/basic_shapes.svg", "high-fidelity", 12.0, 32,
                                    [WHITE, RED, BLUE], 5, svg_pixels_per_mm=4.0), None),
        ("svg_shapes_pixel_budget2", p03_ctx("common/svg/basic_shapes.svg", "pixel", 10.0, 2,
                                             [WHITE, RED, BLUE], 5), None),
        # Preview replacements replayed after cleanup: cache path, MITM path, runtime path (N > 10).
        ("hifi_photo_cache_m4n5_replay", None, ("hifi_photo_cache_m4n5", True)),
        ("pixel_art_m4n6_replay", None, ("pixel_art_m4n6_nocleanup", False)),
        ("pixel_alpha_m2n11_replay", None, ("pixel_alpha_m2n11", False)),
    ]
    for name, spec, replay in specs:
        if replay is not None:
            base_name, invalid_target = replay
            base_spec = next(c["input"] for c in p03_cases if c["name"] == base_name)
            spec = {**base_spec, "replacement_regions": replay_regions(bases[base_name], invalid_target)}
        case, ctx = run_p03(name, spec)
        p03_cases.append(case)
        bases[name] = ctx

    # S02: the material-archive branch runs P03 without replacements and keeps them in the ctx.
    s02_cases = []
    s02_spec = {**next(c["input"] for c in p03_cases if c["name"] == "pixel_art_m4n6_replay")}
    deterministic()
    ctx = python_ctx(s02_spec)
    before = dict(ctx)
    assert s02.run(ctx) is ctx
    s02_cases.append({"name": "s02_pixel_art", "input": s02_spec, **outputs(before, ctx, "s02_pixel_art/")})
    # S02 reusing the saved preview arrays (of hifi_photo_runtime_m3n5).
    reuse_base = bases["hifi_photo_runtime_m3n5"]
    paths = {}
    for key in ("matched_rgb", "mask_solid", "material_matrix"):
        path = DATA / f"reuse_{key}.npy"
        np.save(path, reuse_base[key])
        paths[f"{key}_path"] = path
    reuse_spec = {**next(c["input"] for c in p03_cases if c["name"] == "hifi_photo_runtime_m3n5"),
                  "reuse_preview_analysis": True, "reuse_from": "hifi_photo_runtime_m3n5"}
    ctx = python_ctx(reuse_spec)
    ctx.update({k: str(v) for k, v in paths.items()})
    before = dict(ctx)
    assert s02.run(ctx) is ctx
    reuse_out = outputs(before, ctx, "s02_reuse/")
    for key in paths:
        reuse_out["changed"].pop(key, None)
    s02_cases.append({"name": "s02_reuse", "input": reuse_spec, **reuse_out})

    # S03: _apply_material_archive_color_replacements directly, with a dict, on P03 results.
    s03_cases = []
    for name, base_name, layers, grid in [
        ("direct_mitm_m3n5", "hifi_photo_runtime_m3n5", 5, None),
        ("direct_cache_m4n5", "hifi_photo_cache_m4n5", 5, 64),
        ("direct_runtime_m2n11", "pixel_alpha_m2n11", 11, None),
        # A 6-layer matrix solved with 5 layers: the matrix is trimmed.
        ("direct_trim_m4", "pixel_art_m4n6_nocleanup", 5, None),
    ]:
        base = bases[base_name]
        spec = next(c["input"] for c in p03_cases if c["name"] == base_name)
        replacements = {
            most_common(base["matched_rgb"], base["mask_solid"], 0): "#3366cc",
            most_common(base["matched_rgb"], base["mask_solid"], 1).upper(): " #80FF40 ",
            "#123456": "#ffffff",
            most_common(base["matched_rgb"], base["mask_solid"], 2): "not a colour",
        }
        deterministic()
        jobs = s03._color_replacement_jobs(
            s03._normalize_color_replacements_input(replacements), base["matched_rgb"], base["mask_solid"])
        matched, matrix, applied = s03._apply_material_archive_color_replacements(
            base["matched_rgb"], base["original_material_matrix"], base["mask_solid"], jobs,
            [ALL[i] for i in spec["materials"]], layers, 0.08, "white", grid_resolution=grid)
        seen: dict[int, str] = {}
        s03_cases.append({
            "name": name, "base": base_name, "layer_count": layers, "grid_resolution": grid,
            "replacements": replacements,
            "result": store(f"{name}/", [matched, matrix, applied], seen),
        })

    # S03 run in a material archive (layer settings from the ctx).
    base = bases["pixel_art_m4n6_nocleanup"]
    spec = next(c["input"] for c in p03_cases if c["name"] == "pixel_art_m4n6_nocleanup")
    replacements = {most_common(base["matched_rgb"], base["mask_solid"], 1): "#c03030"}
    deterministic()
    ctx = {
        "material_source": "material_archive", "_material_params": [ALL[i] for i in spec["materials"]],
        "color_layers": 6, "layer_height_mm": 0.08, "material_substrate": "white",
        "matched_rgb": base["matched_rgb"], "material_matrix": base["original_material_matrix"],
        "mask_solid": base["mask_solid"], "quantized_image": base["quantized_image"],
        "color_replacements": replacements,
    }
    before = dict(ctx)
    assert s03.run(ctx) is ctx
    out = outputs(before, ctx, "s03_run/")
    s03_cases.append({"name": "run_pixel_art", "base": "pixel_art_m4n6_nocleanup", "replacements": replacements,
                      "run": True, **out})

    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", {
        "materials": [i for i in range(len(ALL))], "p03": p03_cases, "s02": s02_cases, "s03": s03_cases,
        "numpy": np.__version__,
    })
    write_manifest(OUT, source="Upstream ec3df716 results on tests/fixtures/common inputs", license="AGPL-3.0-only")


main()
