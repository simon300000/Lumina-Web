# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the dynamic-material projection of replacement records in VectorProcessor.analyze_svg
(core/vector_engine.py:5093-5145, _project_dynamic_replacement_targets).

    ORACLE_DATA=vector-dynamic-replacement tools/oracle/run.sh python tools/oracle/gen_vector_dynamic_replacement.py

Writes tests/fixtures/vector_dynamic_replacement/{cases.json,manifest.json}. Generated once.

Matcher and settings: those of gen_vector_material_dynamic.py (PLA White, PLA Red, Brand/PLA Blue; dynamic layer
count, min 5, max 6, ΔE00 tolerance 0.5; a fresh matcher per case; the catalog and match caches in run.sh's
runtime cache directory, emptied first). SVG: basic_shapes.svg at 60 mm.

Function cases (analyze_svg with color_replacements = the records):
  by_source: one record whose quantized colour is the red fill, target blue.
  by_matched: one record whose matched_hex is the palette match of the green triangle in an analysis without
    replacements (recorded as "matched_hex"), target white.
  source_wins: a source record and a matched record for the same shape with different targets.
  no_match: a record whose colours match no shape (nothing is projected).
Recorded: matched_shapes, slot_names, preview_colors, num_layers, num_channels, material_dynamic_layer_info,
material_solver_info, and the matcher's lut_rgb and ref_stacks.
3MF case: generate_final_model (vector, Double-sided, spacer 1.2, the material archive with the dynamic settings
above) with replacement_regions = the by_source record. Errors are recorded as [type, message].
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path

import numpy as np

from gen_vector_analysis import enc
from gen_vector_branch import summarise_3mf
from gen_vector_material_dynamic import FIELDS, HEIGHT, MATERIALS, PIPELINE, SVG, new_matcher
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, write_manifest

from config import ModelingMode  # noqa: E402
from core import material_cache as mc  # noqa: E402
from core import material_lut_provider as provider  # noqa: E402
from core import material_lut_synthesis as synthesis  # noqa: E402
from core.converter import generate_final_model  # noqa: E402
from core.vector_engine import VectorProcessor  # noqa: E402

OUT = FIXTURES / "vector_dynamic_replacement"
RED = "#d22630"


def analyse(records):
    processor = VectorProcessor.from_img_processor(new_matcher(), "Material Archive")
    processor.layer_height_mm = HEIGHT
    analysis = processor.analyze_svg(svg_path=str(SVG), target_width_mm=60.0, color_replacements=records)
    return processor, analysis


def hexof(rgb) -> str:
    return "#{:02x}{:02x}{:02x}".format(*(int(v) for v in rgb))


def case(name: str, records: list) -> dict:
    deterministic()
    record = {"name": name, "replacements": records}
    try:
        processor, analysis = analyse(records)
        record["analysis"] = {field: enc(getattr(analysis, field)) for field in FIELDS}
        record["matcher"] = {"lut_rgb": enc(np.asarray(processor.img_processor.lut_rgb)),
                             "ref_stacks": enc(np.asarray(processor.img_processor.ref_stacks))}
    except Exception as exc:  # an error is also a result
        record["error"] = [type(exc).__name__, str(exc)]
    print(name, record.get("error"), flush=True)
    return record


def main() -> None:
    synthesis.MATERIALS_DIR = str(MATERIALS)
    provider.MATERIALS_DIR = str(MATERIALS)
    cache_dir = mc.default_cache_directory()
    if not str(cache_dir).startswith(str(DATA)):
        raise RuntimeError("the solver cache directory is not in the oracle data directory")
    if cache_dir.exists():
        shutil.rmtree(cache_dir)
    OUT.mkdir(parents=True, exist_ok=False)

    deterministic()
    _processor, baseline = analyse(None)
    green = next(shape for shape in baseline.matched_shapes if tuple(shape["color"]) == (0, 128, 0))
    matched_hex = hexof(green["matched_rgb"])
    by_source = [{"quantized_hex": RED, "matched_hex": "#000000", "replacement_hex": "#124ebe"}]
    cases = [
        case("by_source", by_source),
        case("by_matched", [{"matched_hex": matched_hex, "replacement_hex": "#ffffff"}]),
        case("source_wins", [{"quantized_hex": "#008000", "matched_hex": "#000000", "replacement_hex": "#ff0000"},
                             {"matched_hex": matched_hex, "replacement_hex": "#ffffff"}]),
        case("no_match", [{"quantized_hex": "#010203", "matched_hex": "#040506", "replacement_hex": "#ffffff"}]),
    ]
    deterministic()
    generate = {"name": "3mf_by_source", "replacement_regions": by_source}
    try:
        result = generate_final_model(
            str(SVG), "", 60.0, 1.2, "Double-sided", "4-Color (RYBW)", False, 4.0, 8.0, 2.5, None,
            modeling_mode=ModelingMode.VECTOR, quantize_colors=48, replacement_regions=by_source, **PIPELINE,
        )
        threemf, _glb, _preview, status, _recipe = result
        generate["status"] = status
        generate["threemf"] = None if threemf is None else {"file": Path(threemf).suffix, **summarise_3mf(threemf)}
    except Exception as exc:  # an error is also a result
        generate["error"] = [type(exc).__name__, str(exc)]
    print(generate["name"], generate.get("status"), generate.get("error"), flush=True)
    save_json(OUT / "cases.json", {
        "inputs": {"svg": str(SVG.relative_to(ROOT)), "target_width_mm": 60.0, "pipeline": PIPELINE,
                   "matched_hex": matched_hex},
        "cases": cases, "generate": [generate],
    })
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG of tests/fixtures/common and material archives of tests/fixtures/material_solver "
                   "(synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
