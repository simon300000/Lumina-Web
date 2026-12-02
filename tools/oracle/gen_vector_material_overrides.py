# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the vector analysis with a material-archive matcher (fixed layer count): structured colour
replacement records (_rematch_static_vector_replacement_records, which solves the records' source colours before
re-matching them) and the region-edit projection apply_matched_rgb_overrides_to_analysis on that matcher's palette
(block E3 of the vector port).

    ORACLE_DATA=vector-material-overrides tools/oracle/run.sh python tools/oracle/gen_vector_material_overrides.py

Writes tests/fixtures/vector_material_overrides/{cases.json,arrays.npz,manifest.json}. Generated once.

Matcher: MaterialVectorMatcher.from_materials as gen_vector_matchers.py builds it (PLA White, PLA Red,
Brand/PLA Blue of tests/fixtures/material_solver/materials; 5 layers, 0.08 mm, white substrate, grid 64), with the
solver cache of tests/fixtures/vector_matchers/cache_root/_solver_cache copied into run.sh's runtime cache
directory first, then VectorProcessor.from_img_processor(matcher, "Material Archive") (vector_branch.py:1259) and
analyze_svg(basic_shapes.svg, 60 mm). One fresh matcher per case.

Cases:
  replacements_records: analyze_svg with replacement records whose quantized colours are fills of the SVG.
  replacements_unknown_source: a record whose quantized colour is not a fill (it is solved as a new colour).
  region_recolor: the preview cache of VectorProcessor.build_preview_cache of the analysis, with the rectangle
    recoloured to a palette row (lut_rgb / ref_stacks of the matcher after the analysis), then
    apply_matched_rgb_overrides_to_analysis(strict=False).
  region_rgb_off_palette: the rectangle set to an RGB that is not a palette colour, without material matrix.
Recorded: the error, or the return value of the projection, matched_rgb_override_metrics, and matched_shapes,
slot_names, preview_colors, num_layers, num_channels (gen_vector_analysis.py's enc), plus the matcher's lut_rgb and
ref_stacks after the case. Input arrays go to arrays.npz under "<case>/<key>".
"""
from __future__ import annotations

import os
import shutil

import numpy as np

from gen_vector_analysis import enc
from gen_vector_matched_rgb_overrides import region_at
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, save_npz, write_manifest

deterministic()

from core import material_cache as mc  # noqa: E402
from core import material_lut_provider as provider  # noqa: E402
from core import material_lut_synthesis as synthesis  # noqa: E402
from core import vector_matchers as vm  # noqa: E402
from core.vector_engine import VectorProcessor, apply_matched_rgb_overrides_to_analysis  # noqa: E402

MATERIALS = FIXTURES / "material_solver" / "materials"
SOLVER_CACHE = FIXTURES / "vector_matchers" / "cache_root" / "_solver_cache"
SVG = FIXTURES / "common" / "svg" / "basic_shapes.svg"
OUT = FIXTURES / "vector_material_overrides"
NAMES = ["PLA White", "PLA Red", "Brand/PLA Blue"]
HEIGHT = 0.08
FIELDS = ["matched_shapes", "slot_names", "preview_colors", "num_layers", "num_channels"]
CACHE_KEYS = ["matched_rgb", "mask_solid", "material_matrix", "height_identity_rgb"]

arrays_out: dict[str, np.ndarray] = {}


def new_processor():
    materials = provider.load_materials(NAMES)
    slots = synthesis.build_material_slot_names(materials)
    preview = synthesis.build_material_preview_colors(materials)
    conf = {"name": "Material", "slots": slots, "preview": preview, "map": {n: i for i, n in enumerate(slots)}}
    matcher = vm.MaterialVectorMatcher.from_materials(
        materials=materials, layer_count=5, layer_height_mm=HEIGHT, substrate="white", slot_names=slots,
        preview_colors=preview, color_conf=conf, grid_resolution=64,
    )
    processor = VectorProcessor.from_img_processor(matcher, "Material Archive")
    processor.layer_height_mm = HEIGHT
    return processor


def analyse(processor, replacements=None):
    return processor.analyze_svg(svg_path=str(SVG), target_width_mm=60.0, color_replacements=replacements)


def matcher_state(processor) -> dict:
    matcher = processor.img_processor
    return {"lut_rgb": enc(np.asarray(matcher.lut_rgb)), "ref_stacks": enc(np.asarray(matcher.ref_stacks))}


def replacement_case(name: str, records: list) -> dict:
    deterministic()
    processor = new_processor()
    case = {"name": name, "replacements": records}
    try:
        analysis = analyse(processor, records)
        case["analysis"] = {field: enc(getattr(analysis, field)) for field in FIELDS}
    except Exception as exc:  # an error is also a result
        case["error"] = [type(exc).__name__, str(exc)]
    case["matcher"] = matcher_state(processor)
    return case


def region_case(name: str, edit) -> dict:
    deterministic()
    processor = new_processor()
    analysis = analyse(processor)
    cache = processor.build_preview_cache(analysis)
    arrays = {key: np.array(cache[key]) for key in CACHE_KEYS}
    matcher = processor.img_processor
    edit(arrays, np.asarray(matcher.lut_rgb), np.asarray(matcher.ref_stacks))
    case = {"name": name, "inputs": {}}
    for key in CACHE_KEYS:
        if arrays.get(key) is None:
            case["inputs"][key] = None
            continue
        arrays_out[f"{name}/{key}"] = arrays[key]
        case["inputs"][key] = f"{name}/{key}"
    try:
        case["result"] = enc(apply_matched_rgb_overrides_to_analysis(
            analysis, matched_rgb=arrays["matched_rgb"], height_identity_rgb=arrays["height_identity_rgb"],
            material_matrix=arrays["material_matrix"], mask_solid=arrays["mask_solid"], img_processor=matcher,
            pixels_per_mm=10.0,
        ))
        case["analysis"] = {field: enc(getattr(analysis, field)) for field in FIELDS}
    except Exception as exc:  # an error is also a result
        case["error"] = [type(exc).__name__, str(exc)]
    case["metrics"] = enc(getattr(analysis, "matched_rgb_override_metrics", None))
    case["matcher"] = matcher_state(processor)
    return case


def recolor_to_row(arrays: dict, lut_rgb: np.ndarray, ref_stacks: np.ndarray) -> None:
    # The palette holds only the solved fills, so the rectangle takes the row of another fill (the circle's).
    selection = region_at(arrays, "basic_shapes", 12, 9)
    circle = tuple(int(v) for v in arrays["matched_rgb"][int(10 * 600 / 60), int(36 * 600 / 60)])
    rows = [i for i in range(len(lut_rgb)) if tuple(int(v) for v in lut_rgb[i]) == circle]
    assert rows, "the circle's colour is not a palette row"
    row = rows[0]
    arrays["matched_rgb"][selection] = lut_rgb[row]
    matrix = arrays["material_matrix"]
    assert ref_stacks.shape[1] == matrix.shape[2], (ref_stacks.shape, matrix.shape)
    matrix[selection] = ref_stacks[row].astype(matrix.dtype)


def recolor_off_palette(arrays: dict, _lut_rgb: np.ndarray, _ref_stacks: np.ndarray) -> None:
    arrays["matched_rgb"][region_at(arrays, "basic_shapes", 12, 9)] = (10, 200, 30)
    arrays["material_matrix"] = None
    arrays["height_identity_rgb"] = None


def main() -> None:
    synthesis.MATERIALS_DIR = str(MATERIALS)
    provider.MATERIALS_DIR = str(MATERIALS)
    cache_dir = mc.default_cache_directory()
    if not str(cache_dir).startswith(str(DATA)):
        raise RuntimeError("the solver cache directory is not in the oracle data directory")
    if cache_dir.exists():
        shutil.rmtree(cache_dir)
    shutil.copytree(SOLVER_CACHE, cache_dir)
    OUT.mkdir(parents=True, exist_ok=False)
    cases = [
        replacement_case("replacements_records", [
            {"quantized_hex": "#d22630", "matched_hex": "#000000", "replacement_hex": "#124ebe"},
            {"quantized": "#f4dc3c", "matched": "#000001", "replacement": "#ffffff"},
        ]),
        replacement_case("replacements_unknown_source", [
            {"quantized_hex": "#7f3f1f", "matched_hex": "#000000", "replacement_hex": "#00ff00"},
        ]),
        region_case("region_recolor", recolor_to_row),
        region_case("region_rgb_off_palette", recolor_off_palette),
    ]
    for case in cases:
        print(case["name"], case.get("result"), case.get("error"), flush=True)
    save_json(OUT / "cases.json", {
        "inputs": {"svg": str(SVG.relative_to(ROOT)), "materials": NAMES, "layer_count": 5, "layer_height_mm": HEIGHT,
                   "target_width_mm": 60.0, "pixels_per_mm": 10.0},
        "cases": cases,
    })
    save_npz(OUT / "arrays.npz", **arrays_out)
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG of tests/fixtures/common and material archives of tests/fixtures/material_solver "
                   "(synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
