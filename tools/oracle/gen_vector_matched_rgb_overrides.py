# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for apply_matched_rgb_overrides_to_analysis (core/vector_engine.py) without pristine artifacts and
without source_grid_shape (the legacy full-cache replay), and for its use in the vector branch (block E2 of the
vector port).

    tools/oracle/run.sh python tools/oracle/gen_vector_matched_rgb_overrides.py

Writes tests/fixtures/vector_matched_rgb_overrides/{cases.json,arrays.npz,manifest.json}. Generated once per upstream version (e31d78c8).

The preview cache comes from the original generate_preview_cached (60 mm, "4-Color (RYBW)", vector, quantize_colors
48, LUT rybw4.npy). A region edit is synthesised on copies of its matched_rgb / material_matrix as /region-replace
does for a LUT (replace.py:1090-1108): the pixels of one connected same-colour region (or a part of it) get another
LUT colour and that LUT entry's ref_stacks row. The analysis is VectorProcessor(rybw4.npy).analyze_svg(svg, width)
as in gen_vector_recipe_overrides.py; then apply_matched_rgb_overrides_to_analysis(strict=False) runs.

Recorded for each function case: the return value, analysis.matched_rgb_override_metrics, and the analysis fields
matched_shapes, slot_names, preview_colors, num_layers, num_channels (encoded as gen_vector_analysis.py does). The
input arrays go to arrays.npz under "<case>/<key>" (a missing key means None).

3MF case: generate_final_model (vector, Double-sided, spacer 1.2) with the arrays of case "recolor_basic" written as
.npy files and passed as matched_rgb_path, mask_solid_path, material_matrix_path and height_identity_rgb_path,
summarised as gen_vector_branch.py does.
"""
from __future__ import annotations

import os
from pathlib import Path

import numpy as np
from scipy import ndimage

from gen_vector_analysis import enc
from gen_vector_branch import summarise_3mf
from gen_vector_recipe_overrides import merge_same_recipe
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, save_npz, write_manifest

from config import ModelingMode  # noqa: E402
from core.converter import generate_final_model, generate_preview_cached  # noqa: E402
from core.vector_engine import VectorProcessor, apply_matched_rgb_overrides_to_analysis  # noqa: E402

OUT = FIXTURES / "vector_matched_rgb_overrides"
LUT = FIXTURES / "common" / "luts" / "rybw4.npy"
SVG = FIXTURES / "common" / "svg"
EXTRA = FIXTURES / "vector_extra_svg"
COLOR_MODE = "4-Color (RYBW)"
WIDTH_MM = 60.0
# viewBox widths: pixel = SVG unit * 600 / width at 60 mm and 10 px/mm.
VIEWBOX_W = {"basic_shapes": 60.0, "occlusion": 40.0, "holes": 60.0, "mask_pattern": 40.0, "compound": 60.0}
FIELDS = ["matched_shapes", "slot_names", "preview_colors", "num_layers", "num_channels"]
CACHE_KEYS = ["matched_rgb", "mask_solid", "material_matrix", "height_identity_rgb"]

arrays_out: dict[str, np.ndarray] = {}
_previews: dict[str, dict] = {}


def svg_path(name: str) -> Path:
    return EXTRA / f"{name}.svg" if (EXTRA / f"{name}.svg").exists() else SVG / f"{name}.svg"


def preview(name: str) -> dict:
    """Fresh copies of the preview cache arrays of an SVG."""
    if name not in _previews:
        deterministic()
        _image, cache, status = generate_preview_cached(
            str(svg_path(name)), str(LUT), WIDTH_MM, COLOR_MODE, modeling_mode=ModelingMode.VECTOR,
            quantize_colors=48,
        )
        assert cache is not None, f"no preview cache for {name}: {status}"
        _previews[name] = {key: np.array(cache[key]) for key in CACHE_KEYS}
    return {key: value.copy() for key, value in _previews[name].items()}


def analyse(name: str, width_mm: float = WIDTH_MM):
    processor = VectorProcessor(str(LUT), COLOR_MODE)
    processor.layer_height_mm = 0.08
    analysis = processor.analyze_svg(svg_path=str(svg_path(name)), target_width_mm=width_mm, color_replacements=None)
    return processor, analysis


def region_at(cache: dict, svg: str, x: float, y: float) -> np.ndarray:
    """The connected region of solid pixels with the colour of the pixel at SVG point (x, y)."""
    scale = 600.0 / VIEWBOX_W[svg]
    r, c = int(y * scale), int(x * scale)
    rgb, solid = cache["matched_rgb"], cache["mask_solid"].astype(bool)
    assert solid[r, c], f"seed ({x}, {y}) of {svg} is not solid"
    same = solid & np.all(rgb == rgb[r, c], axis=-1)
    labels, _count = ndimage.label(same)
    return labels == labels[r, c]


def first_part(mask: np.ndarray, fraction: float) -> np.ndarray:
    """The first floor(fraction * n) pixels of a mask in row-major order."""
    flat = np.flatnonzero(mask)
    out = np.zeros(mask.size, dtype=bool)
    out[flat[: int(len(flat) * fraction)]] = True
    return out.reshape(mask.shape)


def unused_lut_indices(cache: dict, lut_rgb: np.ndarray) -> list[int]:
    present = {tuple(int(v) for v in rgb) for rgb in cache["matched_rgb"][cache["mask_solid"].astype(bool)]}
    return [i for i in range(len(lut_rgb)) if tuple(int(v) for v in lut_rgb[i]) not in present]


def recolor(cache: dict, selection: np.ndarray, index: int, lut_rgb, ref_stacks, rgb=None, matrix=True) -> None:
    """/region-replace for a LUT: the colour, and the ref_stacks row in the material matrix."""
    cache["matched_rgb"][selection] = lut_rgb[index] if rgb is None else np.asarray(rgb, dtype=np.uint8)
    if matrix and cache.get("material_matrix") is not None:
        target = cache["material_matrix"]
        stack = np.asarray(ref_stacks[index])
        assert stack.shape[0] == target.shape[2], (stack.shape, target.shape)
        target[selection] = stack.astype(target.dtype)


def build_cases(lut_rgb: np.ndarray, ref_stacks: np.ndarray) -> list[tuple[str, str, dict, dict]]:
    """(name, svg, cache arrays, options) of each function case."""
    specs = []

    def pick(cache: dict, k: int) -> int:
        free = unused_lut_indices(cache, lut_rgb)
        return free[(k * len(free)) // 5]

    cache = preview("basic_shapes")
    specs.append(("noop_basic", "basic_shapes", cache, {}))

    cache = preview("basic_shapes")
    recolor(cache, region_at(cache, "basic_shapes", 12, 9), pick(cache, 0), lut_rgb, ref_stacks)
    recolor(cache, region_at(cache, "basic_shapes", 50, 28), pick(cache, 1), lut_rgb, ref_stacks)
    specs.append(("recolor_basic", "basic_shapes", cache, {}))

    cache = preview("basic_shapes")
    t0, t1 = pick(cache, 2), pick(cache, 3)
    recolor(cache, first_part(region_at(cache, "basic_shapes", 36, 10), 0.4), t0, lut_rgb, ref_stacks)
    recolor(cache, first_part(region_at(cache, "basic_shapes", 14, 30), 0.6), t1, lut_rgb, ref_stacks)
    specs.append(("minority_majority_basic", "basic_shapes", cache, {}))

    cache = preview("basic_shapes")
    recolor(cache, region_at(cache, "basic_shapes", 12, 9), 0, lut_rgb, ref_stacks, rgb=(10, 200, 30))
    cache["material_matrix"] = None
    cache["height_identity_rgb"] = None
    specs.append(("rgb_only_no_matrix", "basic_shapes", cache, {}))

    cache = preview("basic_shapes")
    selection = region_at(cache, "basic_shapes", 36, 10)
    cache["material_matrix"][selection] = np.asarray(ref_stacks[pick(cache, 4)]).astype(cache["material_matrix"].dtype)
    specs.append(("matrix_only", "basic_shapes", cache, {}))

    # Equal counts: the colour vote and the stack vote tie (an odd pixel gets a third entry).
    cache = preview("basic_shapes")
    flat = np.flatnonzero(region_at(cache, "basic_shapes", 50, 28))
    t0, t1, t2 = pick(cache, 0), pick(cache, 2), pick(cache, 4)
    if len(flat) % 2:
        recolor(cache, np.unravel_index(flat[-1:], cache["mask_solid"].shape), t2, lut_rgb, ref_stacks)
        flat = flat[:-1]
    shape2d = cache["mask_solid"].shape
    recolor(cache, np.unravel_index(flat[0::2], shape2d), t1, lut_rgb, ref_stacks)
    recolor(cache, np.unravel_index(flat[1::2], shape2d), t0, lut_rgb, ref_stacks)
    specs.append(("ties", "basic_shapes", cache, {}))

    cache = preview("compound")
    recolor(cache, region_at(cache, "compound", 12, 15), pick(cache, 1), lut_rgb, ref_stacks)
    specs.append(("compound_one_part", "compound", cache, {"merge": True}))

    cache = preview("compound")
    t = pick(cache, 1)
    recolor(cache, region_at(cache, "compound", 12, 15), t, lut_rgb, ref_stacks)
    recolor(cache, region_at(cache, "compound", 48, 15), t, lut_rgb, ref_stacks)
    specs.append(("compound_both_parts", "compound", cache, {"merge": True}))

    cache = preview("holes")
    recolor(cache, region_at(cache, "holes", 4, 4), pick(cache, 3), lut_rgb, ref_stacks)
    specs.append(("holes_recolor", "holes", cache, {}))

    cache = preview("occlusion")
    recolor(cache, region_at(cache, "occlusion", 3, 3), pick(cache, 2), lut_rgb, ref_stacks)
    specs.append(("occlusion_recolor", "occlusion", cache, {}))

    cache = preview("mask_pattern")
    recolor(cache, region_at(cache, "mask_pattern", 1, 1), pick(cache, 1), lut_rgb, ref_stacks)
    specs.append(("mask_pattern_recolor", "mask_pattern", cache, {}))

    # int32 matrix: air (-1) in the lower layers of one region, a channel above the palette in another.
    cache = preview("basic_shapes")
    cache["material_matrix"] = cache["material_matrix"].astype(np.int32)
    cache["material_matrix"][region_at(cache, "basic_shapes", 12, 9), 3:] = -1
    cache["material_matrix"][region_at(cache, "basic_shapes", 36, 10), 0] = 9
    specs.append(("matrix_int32_air_clamp", "basic_shapes", cache, {}))

    # int64 matrix with a value outside int32: wrapped like NumPy, and too wide for the packed vote.
    cache = preview("basic_shapes")
    cache["material_matrix"] = cache["material_matrix"].astype(np.int64)
    cache["material_matrix"][region_at(cache, "basic_shapes", 12, 9), 1] = 2 ** 31 + 3
    specs.append(("matrix_int64_wide", "basic_shapes", cache, {}))

    # Inputs that the non-strict path rejects or ignores.
    cache = preview("basic_shapes")
    cache["matched_rgb"] = cache["matched_rgb"].astype(np.int16)
    specs.append(("rgb_int16", "basic_shapes", cache, {}))

    cache = preview("basic_shapes")
    recolor(cache, region_at(cache, "basic_shapes", 12, 9), pick(cache, 0), lut_rgb, ref_stacks)
    specs.append(("grid_mismatch_50mm", "basic_shapes", cache, {"width_mm": 50.0}))

    cache = preview("basic_shapes")
    recolor(cache, region_at(cache, "basic_shapes", 12, 9), pick(cache, 0), lut_rgb, ref_stacks)
    cache["material_matrix"] = cache["material_matrix"][:-1]
    cache["height_identity_rgb"] = cache["height_identity_rgb"].astype(np.int32)
    cache["mask_solid"] = cache["mask_solid"].astype(np.uint8)
    specs.append(("matrix_identity_mask_ignored", "basic_shapes", cache, {}))

    cache = preview("basic_shapes")
    specs.append(("empty_shapes", "basic_shapes", cache, {"clear_shapes": True}))

    # The 4x supersampled masks of the preview cache, as generation asks for: whole regions, a mixed component and a
    # compound shape with a thin ring.
    for name, svg, points in [("supersample_basic", "basic_shapes", [(12, 9), (50, 28)]),
                              ("supersample_holes", "holes", [(4, 4)]),
                              ("supersample_occlusion", "occlusion", [(3, 3)]),
                              ("supersample_compound", "compound", [(12, 15)])]:
        cache = preview(svg)
        for k, (x, y) in enumerate(points):
            recolor(cache, region_at(cache, svg, x, y), pick(cache, k), lut_rgb, ref_stacks)
        specs.append((name, svg, cache, {"supersample": 4, "merge": svg == "compound"}))

    # One component whose pixels have colours, height identities and stacks with different majorities: the most
    # frequent combination wins (A 40 %; B and C share their stack, C and D share their identity).
    for name, options in [("combination_votes", {}), ("combination_votes_supersample", {"supersample": 4})]:
        cache = preview("basic_shapes")
        selection = np.flatnonzero(region_at(cache, "basic_shapes", 12, 9))
        a, b, c = pick(cache, 0), pick(cache, 1), pick(cache, 2)
        cuts = [0, int(len(selection) * 0.4), int(len(selection) * 0.7), len(selection)]
        for (start, stop), color, identity, stack in zip(
                zip(cuts, cuts[1:]), (a, b, c), ((1, 2, 3), (9, 9, 9), (9, 9, 9)), (a, b, b)):
            pixels = np.unravel_index(selection[start:stop], cache["mask_solid"].shape)
            recolor(cache, pixels, stack, lut_rgb, ref_stacks, rgb=lut_rgb[color])
            cache["height_identity_rgb"][pixels] = identity
        specs.append((name, "basic_shapes", cache, options))

    # One colour, two equally frequent identities (an odd pixel gets a third one).
    cache = preview("basic_shapes")
    selection = np.flatnonzero(region_at(cache, "basic_shapes", 50, 28))
    for k, value in enumerate([(200, 1, 1), (3, 200, 1)]):
        cache["height_identity_rgb"][np.unravel_index(selection[k::2], cache["mask_solid"].shape)] = value
    if len(selection) % 2:
        cache["height_identity_rgb"][np.unravel_index(selection[-1:], cache["mask_solid"].shape)] = (0, 0, 7)
    specs.append(("identity_ties", "basic_shapes", cache, {}))
    return specs


def function_cases() -> list[dict]:
    deterministic()
    probe, _analysis = analyse("basic_shapes")
    lut_rgb = np.asarray(probe.img_processor.lut_rgb)
    ref_stacks = np.asarray(probe.img_processor.ref_stacks)
    cases = []
    for name, svg, cache, options in build_cases(lut_rgb, ref_stacks):
        deterministic()
        processor, analysis = analyse(svg, options.get("width_mm", WIDTH_MM))
        merged = merge_same_recipe(analysis) if options.get("merge") else None
        if options.get("clear_shapes"):
            analysis.matched_shapes = []
        inputs = {}
        for key in CACHE_KEYS:
            if cache.get(key) is None:
                inputs[key] = None
                continue
            arrays_out[f"{name}/{key}"] = cache[key]
            inputs[key] = f"{name}/{key}"
        case = {"name": name, "svg": svg, "width_mm": options.get("width_mm", WIDTH_MM), "merged": merged,
                "clear_shapes": bool(options.get("clear_shapes")), "supersample": options.get("supersample", 1),
                "inputs": inputs}
        try:
            case["result"] = enc(apply_matched_rgb_overrides_to_analysis(
                analysis, matched_rgb=cache["matched_rgb"], height_identity_rgb=cache["height_identity_rgb"],
                material_matrix=cache["material_matrix"], mask_solid=cache["mask_solid"],
                img_processor=processor.img_processor, pixels_per_mm=10.0,
                mask_supersample=options.get("supersample", 1),
            ))
            case["analysis"] = {field: enc(getattr(analysis, field)) for field in FIELDS}
        except Exception as exc:  # an error is also a result
            case["error"] = [type(exc).__name__, str(exc)]
        case["metrics"] = enc(getattr(analysis, "matched_rgb_override_metrics", None))
        cases.append(case)
        print(name, case.get("result"), case.get("error"), len(analysis.matched_shapes), flush=True)
    return cases


def threemf_case(function_case: dict) -> dict:
    deterministic()
    name = function_case["name"]
    work = DATA / "work"
    work.mkdir(parents=True, exist_ok=True)
    paths = {}
    for key, ref in function_case["inputs"].items():
        if ref is None:
            continue
        path = work / f"{name}_{key}.npy"
        np.save(path, arrays_out[ref], allow_pickle=False)
        paths[f"{key}_path"] = str(path)
    result = generate_final_model(
        str(svg_path(function_case["svg"])), str(LUT), WIDTH_MM, 1.2, "Double-sided", COLOR_MODE, False, 4.0, 8.0,
        2.5, None, modeling_mode=ModelingMode.VECTOR, quantize_colors=48, **paths,
    )
    threemf, _glb, _preview, status, _recipe = result
    return {"name": f"3mf_{name}", "from_case": name, "paths": sorted(paths), "status": status,
            "threemf": None if threemf is None else {"file": Path(threemf).suffix, **summarise_3mf(threemf)}}


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    cases = function_cases()
    try:
        generate = [threemf_case(next(c for c in cases if c["name"] == "recolor_basic"))]
    except Exception as exc:  # an error is also a result
        generate = [{"name": "3mf_recolor_basic", "error": [type(exc).__name__, str(exc)]}]
    print("3mf", generate[0].get("status"), generate[0].get("error"), flush=True)
    save_json(OUT / "cases.json", {
        "inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": COLOR_MODE, "target_width_mm": WIDTH_MM,
                   "pixels_per_mm": 10.0, "quantize_colors": 48, "spacer_thick": 1.2},
        "cases": cases, "generate": generate,
    })
    save_npz(OUT / "arrays.npz", **arrays_out)
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    by_name = {case["name"]: case for case in cases}
    assert by_name["recolor_basic"].get("result", 0) > 0, "the recolour changed nothing"
    assert by_name["compound_one_part"].get("merged"), "no compound shape merged"
    models = (generate[0].get("threemf") or {}).get("models") or {}
    assert any(model["objects"] for model in models.values()), "no 3MF objects recorded"
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
