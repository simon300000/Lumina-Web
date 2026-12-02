# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the dynamic layer count of the vector material-archive matcher
(MaterialVectorMatcher._solve_dynamic_for_coverage, core/vector_matchers.py), the prefer_cached_material_state branch
of apply_matched_rgb_overrides_to_analysis (core/vector_engine.py), and the SVG preview and 3MF with
material_dynamic_layer_count_enabled (core/pipeline/vector_branch.py).

    ORACLE_DATA=vector-material-dynamic tools/oracle/run.sh python tools/oracle/gen_vector_material_dynamic.py

Writes tests/fixtures/vector_material_dynamic/{cases.json,arrays.npz,manifest.json}. Generated once.

Materials: PLA White, PLA Red, Brand/PLA Blue of tests/fixtures/material_solver/materials (MATERIALS_DIR as in
gen_vector_matchers.py). The dynamic path loads no fixed solver cache; its catalog and match caches go to run.sh's
runtime cache directory, emptied first. Dynamic settings: min 5, max 6 layers (the solver allows 5..30), ΔE00 tolerance 0.5, 0.08 mm,
white substrate, backing material 0. SVG: basic_shapes.svg at 60 mm.

Function cases (a fresh matcher each):
  solve_for_fills: matcher.solve_for_fills([[255, 0, 0], [10, 200, 30]]), then solve_for_fills([[0, 0, 255]]);
    a snapshot after each (lut_rgb, ref_stacks, exact rows, dynamic_layer_info, material_solver_info,
    dynamic_metadata_for_fill of each solved fill, layer_count).
  dynamic_analysis: VectorProcessor.from_img_processor(matcher, "Material Archive").analyze_svg; the analysis fields
    and the matcher snapshot.
  prefer_cached_region / lut_region: build_preview_cache of that analysis; the rectangle's pixels get the circle's
    matched_rgb and material_matrix stack; apply_matched_rgb_overrides_to_analysis(strict=False) with
    prefer_cached_material_state True / False.
  prefer_cached_custom_recipe: the rectangle's matrix stack becomes a recipe of no solver entry (its RGB unchanged),
    prefer_cached_material_state True.
Pipeline cases (generate_preview_cached / generate_final_model, vector, quantize_colors 48, spacer 1.2,
  Double-sided, material_source "material_archive", the materials and dynamic settings above):
  preview_dynamic: the status, the cache's color_layers, material_dynamic_layer_info,
    original_material_dynamic_layer_info, material_solver_info, slot_names, preview_colors, and its matched_rgb,
    material_matrix, mask_solid arrays.
  3mf_dynamic: the status and the 3MF summary of gen_vector_branch.py.
  3mf_dynamic_region_required: the preview arrays with the rectangle edit above, replayed with
    reuse_preview_analysis="required" (prefer_cached_material_state is on in the branch).
Errors are recorded as [type, message]. Encoding: gen_vector_analysis.py's enc().
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path

import numpy as np

from gen_vector_analysis import enc
from gen_vector_branch import summarise_3mf
from gen_vector_matched_rgb_overrides import region_at
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, save_npz, write_manifest

deterministic()

from config import ModelingMode  # noqa: E402
from core import material_cache as mc  # noqa: E402
from core import material_lut_provider as provider  # noqa: E402
from core import material_lut_synthesis as synthesis  # noqa: E402
from core import vector_matchers as vm  # noqa: E402
from core.converter import generate_final_model, generate_preview_cached  # noqa: E402
from core.vector_engine import VectorProcessor, apply_matched_rgb_overrides_to_analysis  # noqa: E402

MATERIALS = FIXTURES / "material_solver" / "materials"
SVG = FIXTURES / "common" / "svg" / "basic_shapes.svg"
OUT = FIXTURES / "vector_material_dynamic"
NAMES = ["PLA White", "PLA Red", "Brand/PLA Blue"]
HEIGHT = 0.08
DYNAMIC = {"min": 5, "max": 6, "tolerance": 0.5}
FIELDS = ["matched_shapes", "slot_names", "preview_colors", "num_layers", "num_channels",
          "material_dynamic_layer_info", "material_solver_info"]
CACHE_KEYS = ["matched_rgb", "mask_solid", "material_matrix", "height_identity_rgb"]
PIPELINE = {"material_source": "material_archive", "selected_materials": NAMES, "material_layer_count": 5,
            "material_layer_height_mm": HEIGHT, "material_grid_resolution": 64,
            "material_dynamic_layer_count_enabled": True, "material_min_layer_count": DYNAMIC["min"],
            "material_max_layer_count": DYNAMIC["max"], "material_delta_e00_tolerance": DYNAMIC["tolerance"]}
PREVIEW_KEYS = ["color_layers", "material_dynamic_layer_info", "original_material_dynamic_layer_info",
                "material_solver_info", "slot_names", "preview_colors"]

arrays_out: dict[str, np.ndarray] = {}


def new_matcher():
    materials = provider.load_materials(NAMES)
    slots = synthesis.build_material_slot_names(materials)
    preview = synthesis.build_material_preview_colors(materials)
    conf = {"name": "Material", "slots": slots, "preview": preview, "map": {n: i for i, n in enumerate(slots)}}
    return vm.MaterialVectorMatcher.from_materials(
        materials=materials, layer_count=5, layer_height_mm=HEIGHT, substrate="white", slot_names=slots,
        preview_colors=preview, color_conf=conf, grid_resolution=64, dynamic_layer_count_enabled=True,
        dynamic_min_layer_count=DYNAMIC["min"], dynamic_max_layer_count=DYNAMIC["max"],
        dynamic_delta_e00_tolerance=DYNAMIC["tolerance"], backing_material_index=0,
    )


def snapshot(matcher) -> dict:
    rows = matcher._fill_rgbs.tolist() if matcher._fill_rgbs is not None else []
    return {
        "layer_count": int(matcher.layer_count),
        "lut_rgb": enc(np.asarray(matcher.lut_rgb)), "ref_stacks": enc(np.asarray(matcher.ref_stacks)),
        "exact_rows": [[list(map(int, rgb)), matcher.exact_lut_index_for_rgb(rgb)] for rgb in rows],
        "dynamic_layer_info": enc(matcher.dynamic_layer_info),
        "material_solver_info": enc(matcher.material_solver_info),
        "metadata": [[list(map(int, rgb)), enc(matcher.dynamic_metadata_for_fill(rgb))] for rgb in rows],
    }


def run(case: dict, body) -> dict:
    deterministic()
    try:
        body(case)
    except Exception as exc:  # an error is also a result
        case["error"] = [type(exc).__name__, str(exc)]
    print(case["name"], case.get("result"), case.get("status"), case.get("error"), flush=True)
    return case


def solve_for_fills(case: dict) -> None:
    matcher = new_matcher()
    case["steps"] = []
    for fills in ([[255, 0, 0], [10, 200, 30]], [[0, 0, 255]]):
        matcher.solve_for_fills(fills)
        case["steps"].append({"fills": fills, "snapshot": snapshot(matcher)})


def analyse():
    processor = VectorProcessor.from_img_processor(new_matcher(), "Material Archive")
    processor.layer_height_mm = HEIGHT
    analysis = processor.analyze_svg(svg_path=str(SVG), target_width_mm=60.0, color_replacements=None)
    return processor, analysis


def dynamic_analysis(case: dict) -> None:
    processor, analysis = analyse()
    case["analysis"] = {field: enc(getattr(analysis, field)) for field in FIELDS}
    case["matcher"] = snapshot(processor.img_processor)


def edit_rectangle(arrays: dict, custom_recipe: bool) -> None:
    selection = region_at(arrays, "basic_shapes", 12, 9)
    if custom_recipe:
        depth = arrays["material_matrix"].shape[2]
        arrays["material_matrix"][selection] = np.asarray(([1, 2] * depth)[:depth], dtype=arrays["material_matrix"].dtype)
        return
    r, c = int(10 * 600 / 60), int(36 * 600 / 60)  # a pixel of the circle
    arrays["matched_rgb"][selection] = arrays["matched_rgb"][r, c]
    arrays["material_matrix"][selection] = arrays["material_matrix"][r, c]


def region(prefer: bool, custom_recipe: bool):
    def body(case: dict) -> None:
        processor, analysis = analyse()
        cache = processor.build_preview_cache(analysis)
        arrays = {key: np.array(cache[key]) for key in CACHE_KEYS}
        edit_rectangle(arrays, custom_recipe)
        case["inputs"] = {}
        for key in CACHE_KEYS:
            arrays_out[f"{case['name']}/{key}"] = arrays[key]
            case["inputs"][key] = f"{case['name']}/{key}"
        case["result"] = enc(apply_matched_rgb_overrides_to_analysis(
            analysis, matched_rgb=arrays["matched_rgb"], height_identity_rgb=arrays["height_identity_rgb"],
            material_matrix=arrays["material_matrix"], mask_solid=arrays["mask_solid"],
            img_processor=processor.img_processor, pixels_per_mm=10.0, prefer_cached_material_state=prefer,
        ))
        case["metrics"] = enc(analysis.matched_rgb_override_metrics)
        case["analysis"] = {field: enc(getattr(analysis, field)) for field in FIELDS}
    return body


_preview_arrays: dict = {}


def preview_dynamic(case: dict) -> None:
    _image, cache, status = generate_preview_cached(
        str(SVG), "", 60.0, "4-Color (RYBW)", modeling_mode=ModelingMode.VECTOR, quantize_colors=48, **PIPELINE,
    )
    case["status"] = status
    if cache is None:
        case["cache"] = None
        return
    case["cache"] = {key: enc(cache.get(key)) for key in PREVIEW_KEYS}
    for key in ["matched_rgb", "material_matrix", "mask_solid"]:
        arrays_out[f"preview_dynamic/{key}"] = np.asarray(cache[key])
    case["arrays"] = {key: f"preview_dynamic/{key}" for key in ["matched_rgb", "material_matrix", "mask_solid"]}
    _preview_arrays.update({key: np.array(cache[key]) for key in CACHE_KEYS})


def generate(extra_of):
    def body(case: dict) -> None:
        extra = extra_of(case)
        result = generate_final_model(
            str(SVG), "", 60.0, 1.2, "Double-sided", "4-Color (RYBW)", False, 4.0, 8.0, 2.5, None,
            modeling_mode=ModelingMode.VECTOR, quantize_colors=48, **PIPELINE, **extra,
        )
        threemf, _glb, _preview, status, _recipe = result
        case["status"] = status
        case["threemf"] = None if threemf is None else {"file": Path(threemf).suffix, **summarise_3mf(threemf)}
    return body


def region_required(case: dict) -> dict:
    assert _preview_arrays, "the preview case did not produce arrays"
    arrays = {key: value.copy() for key, value in _preview_arrays.items()}
    edit_rectangle(arrays, False)
    work = DATA / "work"
    work.mkdir(parents=True, exist_ok=True)
    paths = {}
    case["inputs"] = {}
    for key in CACHE_KEYS:
        arrays_out[f"{case['name']}/{key}"] = arrays[key]
        case["inputs"][key] = f"{case['name']}/{key}"
        path = work / f"dynamic_{key}.npy"
        np.save(path, arrays[key], allow_pickle=False)
        paths[f"{key}_path"] = str(path)
    return {"reuse_preview_analysis": "required", **paths}


def main() -> None:
    synthesis.MATERIALS_DIR = str(MATERIALS)
    provider.MATERIALS_DIR = str(MATERIALS)
    cache_dir = mc.default_cache_directory()
    if not str(cache_dir).startswith(str(DATA)):
        raise RuntimeError("the solver cache directory is not in the oracle data directory")
    if cache_dir.exists():
        shutil.rmtree(cache_dir)
    OUT.mkdir(parents=True, exist_ok=False)
    cases = [
        run({"name": "solve_for_fills"}, solve_for_fills),
        run({"name": "dynamic_analysis"}, dynamic_analysis),
        run({"name": "prefer_cached_region"}, region(True, False)),
        run({"name": "lut_region"}, region(False, False)),
        run({"name": "prefer_cached_custom_recipe"}, region(True, True)),
    ]
    pipeline = [
        run({"name": "preview_dynamic"}, preview_dynamic),
        run({"name": "3mf_dynamic"}, generate(lambda case: {})),
        run({"name": "3mf_dynamic_region_required"}, generate(region_required)),
    ]
    save_json(OUT / "cases.json", {
        "inputs": {"svg": str(SVG.relative_to(ROOT)), "target_width_mm": 60.0, "materials": NAMES,
                   "layer_height_mm": HEIGHT, "dynamic": DYNAMIC, "pipeline": PIPELINE},
        "cases": cases, "pipeline": pipeline,
    })
    save_npz(OUT / "arrays.npz", **arrays_out)
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG of tests/fixtures/common and material archives of tests/fixtures/material_solver "
                   "(synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
