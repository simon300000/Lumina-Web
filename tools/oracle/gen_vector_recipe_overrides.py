# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for apply_recipe_overrides_to_analysis (core/vector_engine.py) and its use in the vector branch
(block E1 of the vector port).

    tools/oracle/run.sh python tools/oracle/gen_vector_recipe_overrides.py

Writes tests/fixtures/vector_recipe_overrides/{cases.json,masks.npz,manifest.json}. Generated once per upstream version (e31d78c8).

Function cases: VectorProcessor(rybw4.npy, "4-Color (RYBW)").analyze_svg(svg, 60 mm), then
apply_recipe_overrides_to_analysis with synthetic region masks on the preview grid of the function (10 px/mm, at
most 1600 px wide): halves and boxes of the canvas, a mask of one component of a compound shape, a repeated region
id, a virtual material, layer orders, a target layer count, a base channel, and masks of the wrong size. Recorded:
the analysis fields that the function changes (matched_shapes, slot_names, preview_colors, color_conf, num_layers,
num_channels), encoded as gen_vector_analysis.py does. The masks go to masks.npz under "<case>/<region id>".

3MF case: generate_final_model (vector, Double-sided, spacer 1.2) with the recipe overrides of case "halves_boxes"
and its masks as the pickle file of recipe_override_masks_path, summarised as gen_vector_branch.py does.
"""
from __future__ import annotations

import os
import pickle
from pathlib import Path

import numpy as np
import shapely

from gen_vector_analysis import enc
from gen_vector_branch import summarise_3mf
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, save_npz, write_manifest

from config import ModelingMode  # noqa: E402
from core.converter import generate_final_model  # noqa: E402
from core.vector_engine import VectorProcessor, apply_recipe_overrides_to_analysis  # noqa: E402

OUT = FIXTURES / "vector_recipe_overrides"
LUT = FIXTURES / "common" / "luts" / "rybw4.npy"
SVG = FIXTURES / "common" / "svg"
EXTRA = FIXTURES / "vector_extra_svg"  # compound.svg: one path of two disjoint rectangles
COLOR_MODE = "4-Color (RYBW)"
FIELDS = ["matched_shapes", "slot_names", "preview_colors", "color_conf", "num_layers", "num_channels"]
GOLD = {"name": "Gold", "hex": "#d4af37"}
masks_out: dict[str, np.ndarray] = {}


def analyse(svg: str):
    processor = VectorProcessor(str(LUT), COLOR_MODE)
    processor.layer_height_mm = 0.08
    path = EXTRA / f"{svg}.svg" if (EXTRA / f"{svg}.svg").exists() else SVG / f"{svg}.svg"
    analysis = processor.analyze_svg(svg_path=str(path), target_width_mm=60.0, color_replacements=None)
    return processor, analysis


def grid(analysis) -> tuple[int, int, float]:
    """The preview grid of apply_recipe_overrides_to_analysis without source_grid_shape."""
    w_mm = float(analysis.bbox[2]) * float(analysis.scale_factor)
    h_mm = float(analysis.bbox[3]) * float(analysis.scale_factor)
    ppm = 10.0
    w_px = max(1, int(round(w_mm * ppm)))
    h_px = max(1, int(round(h_mm * ppm)))
    if w_px > 1600:
        ratio = 1600 / w_px
        w_px = 1600
        h_px = max(1, int(round(h_px * ratio)))
        ppm = w_px / w_mm
    return h_px, w_px, float(analysis.scale_factor) * ppm


def left_half(h: int, w: int) -> np.ndarray:
    mask = np.zeros((h, w), dtype=bool)
    mask[:, : w // 2] = True
    return mask


def centre_box(h: int, w: int) -> np.ndarray:
    mask = np.zeros((h, w), dtype=bool)
    mask[h // 4: 3 * h // 4, w // 4: 3 * w // 4] = True
    return mask


def first_component_box(analysis, h: int, w: int, scale: float) -> np.ndarray | None:
    """A box around the first component of the first shape with several polygon components."""
    for shape in analysis.matched_shapes:
        parts = list(getattr(shape.get("geometry"), "geoms", []))
        if len(parts) > 1:
            x0, y0, x1, y1 = parts[0].bounds
            mask = np.zeros((h, w), dtype=bool)
            mask[max(0, int(y0 * scale) - 1): int(y1 * scale) + 2, max(0, int(x0 * scale) - 1): int(x1 * scale) + 2] = True
            return mask
    return None


def merge_same_recipe(analysis) -> list[int] | None:
    """Join the first two polygon shapes with the same recipe: shape i gets MultiPolygon([gi, gj]), j is removed."""
    shapes = analysis.matched_shapes
    for i, first in enumerate(shapes):
        for j in range(i + 1, len(shapes)):
            second = shapes[j]
            if list(first.get("recipe") or []) != list(second.get("recipe") or []):
                continue
            if first["geometry"].geom_type != "Polygon" or second["geometry"].geom_type != "Polygon":
                continue
            first["geometry"] = shapely.MultiPolygon([first["geometry"], second["geometry"]])
            del shapes[j]
            return [i, j]
    return None


def function_cases() -> list[dict]:
    specs = []

    def halves_boxes(analysis, h, w, s):
        return ([{"region_id": "left", "recipe": [1, 2, 3, 1, 2], "layer_order": "Bottom2Top"},
                 {"region_id": "box", "recipe": [3, 3, 3, 3, 3, 3, 3], "layer_order": "Top2Bottom"}],
                {"left": left_half(h, w), "box": centre_box(h, w)}, None, 0)
    specs.append(("halves_boxes", "basic_shapes", halves_boxes))

    def repeat_virtual(analysis, h, w, s):
        return ([{"region_id": "box", "recipe": [1, 1, 1, 1, 1]},
                 {"region_id": "left", "recipe": [4, 0, 4, 0, 4], "layer_order": "Top2Bottom", "virtual_materials": [GOLD]},
                 {"region_id": "box", "recipe": [2, 2, 2, 2, 2], "layer_order": "Bottom2Top"}],
                {"left": left_half(h, w), "box": centre_box(h, w)}, 8, 0)
    specs.append(("repeat_virtual_target8", "occlusion", repeat_virtual))

    # analyze_svg splits disconnected shapes, so a multi-component shape is made here: merge_same_recipe joins the
    # first two shapes with the same recipe into one MultiPolygon (recorded as "merged", for the Web to repeat).
    def compound_split(analysis, h, w, s):
        mask = first_component_box(analysis, h, w, s)
        if mask is None:
            return None
        return ([{"region_id": "part", "recipe": [2, 0, 0, 0, 0]},
                 {"region_id": "gold", "recipe": [4, 4], "virtual_materials": [GOLD]}],
                {"part": mask, "gold": np.zeros((h, w), dtype=bool)}, None, 0)
    specs.append(("compound_split", "compound", compound_split))

    def compound_whole(analysis, h, w, s):
        return ([{"region_id": "all", "recipe": [2, 0, 0, 0, 0]}], {"all": np.ones((h, w), dtype=bool)}, None, 0)
    specs.append(("compound_whole", "compound", compound_whole))

    def wrong_size(analysis, h, w, s):
        return ([{"region_id": "bad", "recipe": [1, 1, 1, 1, 1]}, {"region_id": "left", "recipe": [2, 1, 2, 1, 2]}],
                {"bad": np.ones((h + 1, w), dtype=bool), "left": left_half(h, w)}, None, 3)
    specs.append(("wrong_size_base3", "touching", wrong_size))

    def all_wrong(analysis, h, w, s):
        return ([{"region_id": "bad", "recipe": [1, 1, 1, 1, 1, 1, 1, 1]}], {"bad": np.ones((h, w + 2), dtype=bool)}, 9, 0)
    specs.append(("all_masks_wrong_size", "basic_shapes", all_wrong))

    # A material archive with a backing-only slot: the recipes number the virtual materials from recipe_channels.
    def backing_only(analysis, h, w, s):
        analysis.slot_names = [*analysis.slot_names, "Backing"]
        analysis.num_channels += 1
        return ([{"region_id": "left", "recipe": [4, 0, 5, 1, 4], "virtual_materials": [GOLD, {"name": "Teal", "hex": "008080"}]},
                 {"region_id": "box", "recipe": [4, 2], "virtual_materials": [{"name": "teal", "hex": "008080"}]}],
                {"left": left_half(h, w), "box": centre_box(h, w)}, None, 4)
    specs.append(("backing_only_slot", "basic_shapes", backing_only))

    def bad_hex(analysis, h, w, s):
        return ([{"region_id": "left", "recipe": [4], "virtual_materials": [{"name": "X", "hex": "zz"}]}],
                {"left": left_half(h, w)}, None, 0)
    specs.append(("bad_hex", "basic_shapes", bad_hex))

    cases = []
    for name, svg, build in specs:
        deterministic()
        try:
            processor, analysis = analyse(svg)
        except ValueError as exc:  # an SVG without shapes for analyze_svg: no case
            print(name, "analyze_svg failed:", exc, flush=True)
            continue
        h, w, scale = grid(analysis)
        merged = merge_same_recipe(analysis) if svg == "compound" else None
        spec = build(analysis, h, w, scale)
        if spec is None:
            continue
        overrides, masks, target, base = spec
        for rid, mask in masks.items():
            masks_out[f"{name}/{rid}"] = mask
        channels = 4 if name == "backing_only_slot" else None
        case = {"name": name, "recipe_channels": channels, "svg": svg, "grid": [h, w], "recipe_overrides": overrides, "target_layers": target,
                "base_channel_idx": base, "masks": list(masks), "merged": merged}
        try:
            apply_recipe_overrides_to_analysis(
                analysis, recipe_overrides=overrides, region_masks=masks, target_layers=target,
                recipe_channels=channels, base_channel_idx=base, img_processor=processor.img_processor, pixels_per_mm=10.0,
            )
            case["analysis"] = {field: enc(getattr(analysis, field)) for field in FIELDS}
        except Exception as exc:  # an error is also a result
            case["error"] = [type(exc).__name__, str(exc)]
        cases.append(case)
        print(name, case.get("error"), len(analysis.matched_shapes), analysis.num_layers, flush=True)
    return cases


def threemf_case(function_case: dict) -> dict:
    deterministic()
    name = function_case["name"]
    masks = {rid: masks_out[f"{name}/{rid}"] for rid in function_case["masks"]}
    masks_path = DATA / "work" / f"{name}_masks.pkl"
    masks_path.parent.mkdir(parents=True, exist_ok=True)
    masks_path.write_bytes(pickle.dumps(masks))
    result = generate_final_model(
        str(SVG / f"{function_case['svg']}.svg"), str(LUT), 60.0, 1.2, "Double-sided", COLOR_MODE, False, 4.0, 8.0,
        2.5, None, modeling_mode=ModelingMode.VECTOR, quantize_colors=48,
        recipe_overrides=function_case["recipe_overrides"], recipe_override_masks_path=str(masks_path),
    )
    threemf, _glb, _preview, status, _recipe = result
    return {"name": f"3mf_{name}", "from_case": name, "status": status,
            "threemf": None if threemf is None else {"file": Path(threemf).suffix, **summarise_3mf(threemf)}}


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    cases = function_cases()
    try:
        generate = [threemf_case(next(c for c in cases if c["name"] == "halves_boxes"))]
    except Exception as exc:  # an error is also a result
        generate = [{"name": "3mf_halves_boxes", "error": [type(exc).__name__, str(exc)]}]
    print("3mf", generate[0].get("status"), generate[0].get("error"), flush=True)
    save_json(OUT / "cases.json", {
        "inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": COLOR_MODE, "target_width_mm": 60.0,
                   "pixels_per_mm": 10.0},
        "cases": cases, "generate": generate,
    })
    save_npz(OUT / "masks.npz", **masks_out)
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    assert any("analysis" in case for case in cases), "no analysis recorded"
    assert any(case["name"].startswith("compound_") for case in cases), "no compound shape found"
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures/common (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
