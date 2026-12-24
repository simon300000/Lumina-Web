# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for apply_matched_rgb_overrides_to_analysis (core/vector_engine.py) with pristine artifacts
(the edit delta), source_grid_shape (an edit grid replayed after the size changed) and strict mode, and for the
vector branch's edit_projection / reuse_preview_analysis handling (core/pipeline/vector_branch.py:1785-1990)
(block E3 of the vector port).

    tools/oracle/run.sh python tools/oracle/gen_vector_edit_projection.py

Writes tests/fixtures/vector_edit_projection/{cases.json,arrays.npz,manifest.json}. Generated once per upstream version (e31d78c8).

As gen_vector_matched_rgb_overrides.py: the preview cache of the original generate_preview_cached at 60 mm, with
synthetic region edits on matched_rgb / material_matrix (original_matched_rgb and original_material_matrix stay
pristine), and an analysis of VectorProcessor(rybw4.npy).analyze_svg at the width of the case. Recorded for each
function case: the error or the return value, matched_rgb_override_metrics, and the analysis fields matched_shapes,
slot_names, preview_colors, num_layers, num_channels. Input arrays go to arrays.npz under "<case>/<key>".

3MF cases: generate_final_model (vector, Double-sided, spacer 1.2) at the width of the case with the arrays written
as .npy files and the reuse_preview_analysis / edit_projection values that /generate passes
(api/routers/converter/generate.py:2225-2345, 2593-2596): "required" replay at the preview size, and the "delta"
projection after a size change. Recorded: the error, or the status and the 3MF summary of gen_vector_branch.py.
"""
from __future__ import annotations

import os
from pathlib import Path

import numpy as np

from gen_vector_analysis import enc
from gen_vector_branch import summarise_3mf
from gen_vector_matched_rgb_overrides import analyse, first_part, recolor, region_at, svg_path, unused_lut_indices
from gen_vector_recipe_overrides import merge_same_recipe
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, save_npz, write_manifest

from config import ModelingMode  # noqa: E402
from core.converter import generate_final_model, generate_preview_cached  # noqa: E402
from core.vector_engine import apply_matched_rgb_overrides_to_analysis  # noqa: E402

OUT = FIXTURES / "vector_edit_projection"
LUT = FIXTURES / "common" / "luts" / "rybw4.npy"
COLOR_MODE = "4-Color (RYBW)"
WIDTH_MM = 60.0
FIELDS = ["matched_shapes", "slot_names", "preview_colors", "num_layers", "num_channels"]
CACHE_KEYS = ["matched_rgb", "mask_solid", "material_matrix", "height_identity_rgb", "original_matched_rgb",
              "original_material_matrix"]
ARGUMENTS = {"matched_rgb": "matched_rgb", "mask_solid": "mask_solid", "material_matrix": "material_matrix",
             "height_identity_rgb": "height_identity_rgb", "original_matched_rgb": "original_matched_rgb",
             "original_material_matrix": "original_material_matrix"}

arrays_out: dict[str, np.ndarray] = {}
_previews: dict[str, dict] = {}


def preview(name: str) -> dict:
    """Fresh copies of the preview cache arrays of an SVG, with the pristine ones."""
    if name not in _previews:
        deterministic()
        _image, cache, status = generate_preview_cached(
            str(svg_path(name)), str(LUT), WIDTH_MM, COLOR_MODE, modeling_mode=ModelingMode.VECTOR,
            quantize_colors=48,
        )
        assert cache is not None, f"no preview cache for {name}: {status}"
        _previews[name] = {key: np.array(cache[key]) for key in CACHE_KEYS}
    return {key: value.copy() for key, value in _previews[name].items()}


def without(cache: dict, *keys: str) -> dict:
    for key in keys:
        cache[key] = None
    return cache


def build_cases(lut_rgb: np.ndarray, ref_stacks: np.ndarray) -> list[tuple[str, str, dict, dict]]:
    specs = []

    def pick(cache: dict, k: int) -> int:
        free = unused_lut_indices(cache, lut_rgb)
        return free[(k * len(free)) // 5]

    def edited_basic() -> dict:
        cache = preview("basic_shapes")
        recolor(cache, region_at(cache, "basic_shapes", 12, 9), pick(cache, 0), lut_rgb, ref_stacks)
        return cache

    delta80 = {"width_mm": 80.0, "source_grid_shape": [400, 600], "strict": True}
    specs.append(("delta_resized_80mm", "basic_shapes", edited_basic(), delta80))

    cache = preview("basic_shapes")
    cache["material_matrix"][region_at(cache, "basic_shapes", 36, 10)] = (
        np.asarray(ref_stacks[pick(cache, 4)]).astype(cache["material_matrix"].dtype))
    specs.append(("delta_resized_matrix_only_80mm", "basic_shapes", cache, delta80))

    specs.append(("delta_resized_noop_80mm", "basic_shapes", preview("basic_shapes"), delta80))

    cache = preview("compound")
    recolor(cache, region_at(cache, "compound", 12, 15), pick(cache, 1), lut_rgb, ref_stacks)
    specs.append(("delta_compound_one_part_70mm", "compound", cache,
                  {"width_mm": 70.0, "source_grid_shape": [300, 600], "strict": True, "merge": True}))

    # Same size, not strict: only the edited 40% of the ellipse votes.
    cache = edited_basic()
    recolor(cache, first_part(region_at(cache, "basic_shapes", 50, 28), 0.4), pick(cache, 2), lut_rgb, ref_stacks)
    specs.append(("delta_same_size_partial", "basic_shapes", cache, {}))

    # A pristine matrix with fewer layers: an edit beyond its depth is not part of the delta.
    cache = preview("basic_shapes")
    cache["original_material_matrix"] = cache["original_material_matrix"][:, :, :4].copy()
    cache["material_matrix"][region_at(cache, "basic_shapes", 12, 9), 4] = 3
    cache["material_matrix"][region_at(cache, "basic_shapes", 36, 10), 0] = 2
    specs.append(("delta_pristine_depth_4", "basic_shapes", cache, {}))

    specs.append(("strict_replay", "basic_shapes", without(edited_basic(), "original_matched_rgb",
                                                            "original_material_matrix"), {"strict": True}))
    specs.append(("strict_empty_shapes", "basic_shapes", without(preview("basic_shapes"), "original_matched_rgb",
                                                                  "original_material_matrix"),
                  {"strict": True, "clear_shapes": True}))

    def strict_error(name: str, change, options=None):
        cache = without(edited_basic(), "original_matched_rgb", "original_material_matrix")
        change(cache)
        specs.append((name, "basic_shapes", cache, {"strict": True, **(options or {})}))

    strict_error("strict_mask_uint8", lambda c: c.update(mask_solid=c["mask_solid"].astype(np.uint8)))
    strict_error("strict_grid_mismatch_50mm", lambda c: None, {"width_mm": 50.0})
    strict_error("strict_matrix_float", lambda c: c.update(material_matrix=c["material_matrix"].astype(np.float64)))
    strict_error("strict_matrix_depth_0",
                 lambda c: c.update(material_matrix=np.zeros(c["mask_solid"].shape + (0,), dtype=np.int8)))
    strict_error("strict_identity_int32",
                 lambda c: c.update(height_identity_rgb=c["height_identity_rgb"].astype(np.int32)))
    strict_error("strict_rgb_int16", lambda c: c.update(matched_rgb=c["matched_rgb"].astype(np.int16)))
    strict_error("strict_missing_rgb", lambda c: c.update(matched_rgb=None))

    for strict in (False, True):
        suffix = "strict" if strict else "nonstrict"
        cache = edited_basic()
        cache["original_matched_rgb"] = cache["original_matched_rgb"].astype(np.int16)
        specs.append((f"original_rgb_invalid_{suffix}", "basic_shapes", cache, {"strict": strict}))
        cache = without(edited_basic(), "material_matrix")
        specs.append((f"original_matrix_without_matrix_{suffix}", "basic_shapes", cache, {"strict": strict}))

    for name, grid in (("source_grid_zero", [0, 600]), ("source_grid_text", ["a", 600]),
                       ("source_grid_one_value", [400]), ("source_grid_mismatch", [401, 600])):
        specs.append((name, "basic_shapes", edited_basic(), {"width_mm": 80.0, "source_grid_shape": grid,
                                                              "strict": True}))
    return specs


def store_inputs(name: str, cache: dict) -> dict:
    inputs = {}
    for key in CACHE_KEYS:
        if cache.get(key) is None:
            inputs[key] = None
            continue
        arrays_out[f"{name}/{key}"] = cache[key]
        inputs[key] = f"{name}/{key}"
    return inputs


def function_cases() -> list[dict]:
    deterministic()
    probe, _analysis = analyse("basic_shapes")
    lut_rgb = np.asarray(probe.img_processor.lut_rgb)
    ref_stacks = np.asarray(probe.img_processor.ref_stacks)
    cases = []
    for name, svg, cache, options in build_cases(lut_rgb, ref_stacks):
        deterministic()
        width = options.get("width_mm", WIDTH_MM)
        processor, analysis = analyse(svg, width)
        merged = merge_same_recipe(analysis) if options.get("merge") else None
        if options.get("clear_shapes"):
            analysis.matched_shapes = []
        grid = options.get("source_grid_shape")
        case = {"name": name, "svg": svg, "width_mm": width, "merged": merged,
                "clear_shapes": bool(options.get("clear_shapes")), "strict": bool(options.get("strict")),
                "source_grid_shape": grid, "inputs": store_inputs(name, cache)}
        try:
            case["result"] = enc(apply_matched_rgb_overrides_to_analysis(
                analysis, img_processor=processor.img_processor, pixels_per_mm=10.0,
                source_grid_shape=None if grid is None else tuple(grid), strict=bool(options.get("strict")),
                **{argument: cache[key] for key, argument in ARGUMENTS.items()},
            ))
            case["analysis"] = {field: enc(getattr(analysis, field)) for field in FIELDS}
        except Exception as exc:  # an error is also a result
            case["error"] = [type(exc).__name__, str(exc)]
        case["metrics"] = enc(getattr(analysis, "matched_rgb_override_metrics", None))
        cases.append(case)
        print(name, case.get("result"), case.get("error"), len(analysis.matched_shapes), flush=True)
    return cases


def threemf_specs(cases: list[dict]) -> list[dict]:
    by_name = {case["name"]: case for case in cases}
    all_keys = CACHE_KEYS
    no_originals = ["matched_rgb", "mask_solid", "material_matrix", "height_identity_rgb"]
    delta = {"mode": "delta", "source_shape": [400, 600]}
    return [
        {"name": "3mf_delta_resized_80mm", "from_case": "delta_resized_80mm", "width_mm": 80.0, "keys": all_keys,
         "reuse_preview_analysis": False, "edit_projection": delta},
        {"name": "3mf_required_replay_60mm", "from_case": "strict_replay", "width_mm": 60.0, "keys": no_originals,
         "reuse_preview_analysis": "required", "edit_projection": None},
        {"name": "3mf_required_incomplete", "from_case": "strict_replay", "width_mm": 60.0,
         "keys": ["matched_rgb", "mask_solid", "height_identity_rgb"], "reuse_preview_analysis": "required",
         "edit_projection": None},
        {"name": "3mf_delta_missing_originals", "from_case": "delta_resized_80mm", "width_mm": 80.0,
         "keys": no_originals, "reuse_preview_analysis": False, "edit_projection": delta},
        {"name": "3mf_required_projection_fails", "from_case": "strict_mask_uint8", "width_mm": 60.0,
         "keys": no_originals, "reuse_preview_analysis": "required", "edit_projection": None},
        {"name": "3mf_nonstrict_bad_rgb", "from_case": "strict_rgb_int16", "width_mm": 60.0, "keys": no_originals,
         "reuse_preview_analysis": False, "edit_projection": None},
    ] if all(spec in by_name for spec in ("delta_resized_80mm", "strict_replay", "strict_mask_uint8",
                                          "strict_rgb_int16")) else []


def threemf_case(spec: dict, cases: list[dict]) -> dict:
    deterministic()
    source = next(case for case in cases if case["name"] == spec["from_case"])
    work = DATA / "work"
    work.mkdir(parents=True, exist_ok=True)
    paths = {}
    for key in spec["keys"]:
        ref = source["inputs"][key]
        if ref is None:
            continue
        path = work / f"{spec['name']}_{key}.npy"
        np.save(path, arrays_out[ref], allow_pickle=False)
        paths[f"{key}_path"] = str(path)
    record = {**spec, "paths": sorted(paths)}
    del record["keys"]
    try:
        result = generate_final_model(
            str(svg_path(source["svg"])), str(LUT), spec["width_mm"], 1.2, "Double-sided", COLOR_MODE, False, 4.0,
            8.0, 2.5, None, modeling_mode=ModelingMode.VECTOR, quantize_colors=48,
            reuse_preview_analysis=spec["reuse_preview_analysis"], edit_projection=spec["edit_projection"], **paths,
        )
        threemf, _glb, _preview, status, _recipe = result
        record["status"] = status
        record["threemf"] = None if threemf is None else {"file": Path(threemf).suffix, **summarise_3mf(threemf)}
    except Exception as exc:  # an error is also a result
        record["error"] = [type(exc).__name__, str(exc)]
    return record


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    cases = function_cases()
    generate = [threemf_case(spec, cases) for spec in threemf_specs(cases)]
    for record in generate:
        print(record["name"], record.get("status"), record.get("error"), flush=True)
    save_json(OUT / "cases.json", {
        "inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": COLOR_MODE, "preview_width_mm": WIDTH_MM,
                   "pixels_per_mm": 10.0, "quantize_colors": 48, "spacer_thick": 1.2},
        "cases": cases, "generate": generate,
    })
    save_npz(OUT / "arrays.npz", **arrays_out)
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    by_name = {case["name"]: case for case in cases}
    assert by_name["delta_resized_80mm"].get("result", 0) > 0, "the delta changed nothing"
    assert len(generate) == 6, "3MF cases missing"
    assert "threemf" in generate[0] and generate[0]["threemf"], "no 3MF for the delta case"
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
