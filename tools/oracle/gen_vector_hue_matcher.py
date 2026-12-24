# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the hue-aware matcher of VectorProcessor.analyze_svg (core/vector_engine.py
_match_lut_index_for_rgb :6888-6927, hue_weight > 0) and for a LUT without a KDTree.

    ORACLE_DATA=vector-hue-matcher tools/oracle/run.sh python tools/oracle/gen_vector_hue_matcher.py

Writes tests/fixtures/vector_hue_matcher/{cases.json,manifest.json}. Generated once.

LUT tests/fixtures/common/luts/rybw4.npy, colour mode "4-Color (RYBW)", 60 mm, layer height 0.08 (as
gen_vector_analysis.py). The processor is VectorProcessor(LUT, mode, hue_weight=..., chroma_gate=...).

Function cases (analyze_svg, no replacements), each recording every field of the VectorAnalysis as
gen_vector_analysis.py does, and "plain_lut_idx": the lut_idx of every matched shape with hue_weight 0 (to show
which cases the hue matcher changes):
  hue050/<svg>: hue_weight 0.5, chroma_gate 15 for basic_shapes, occlusion, gradient and strokes.
  hue100/gradient: hue_weight 1.0, chroma_gate 15.
  hue050_gate0/gradient: hue_weight 0.5, chroma_gate 0.
  kdtree_none: hue_weight 0, then img_processor.kdtree = None (the error is recorded as [type, message]).
3MF case: generate_final_model (vector, Double-sided, spacer 1.2, quantize 48, no loop) of occlusion.svg with
hue_weight 0.5 and chroma_gate 15, summarised as gen_vector_branch.py does.
"""
from __future__ import annotations

import dataclasses
import os
from pathlib import Path

from gen_vector_analysis import enc, non_timing
from gen_vector_branch import summarise_3mf
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, write_manifest

from config import ModelingMode  # noqa: E402
from core.converter import generate_final_model  # noqa: E402
from core.vector_engine import VectorProcessor  # noqa: E402

OUT = FIXTURES / "vector_hue_matcher"
LUT = FIXTURES / "common" / "luts" / "rybw4.npy"
SVG = FIXTURES / "common" / "svg"
COLOR_MODE = "4-Color (RYBW)"
CASES = [
    ("hue050/basic_shapes", "basic_shapes", 0.5, 15.0),
    ("hue050/occlusion", "occlusion", 0.5, 15.0),
    ("hue050/gradient", "gradient", 0.5, 15.0),
    ("hue050/strokes", "strokes", 0.5, 15.0),
    ("hue100/gradient", "gradient", 1.0, 15.0),
    ("hue050_gate0/gradient", "gradient", 0.5, 0.0),
]


def analyse(svg: str, hue_weight: float, chroma_gate: float, no_kdtree: bool = False):
    processor = VectorProcessor(str(LUT), COLOR_MODE, hue_weight=hue_weight, chroma_gate=chroma_gate)
    processor.layer_height_mm = 0.08
    if no_kdtree:
        processor.img_processor.kdtree = None
    analysis = processor.analyze_svg(svg_path=str(SVG / f"{svg}.svg"), target_width_mm=60.0, color_replacements=None)
    return processor, analysis


def case(name: str, svg: str, hue_weight: float, chroma_gate: float, no_kdtree: bool = False) -> dict:
    record = {"name": name, "svg": svg, "hue_weight": hue_weight, "chroma_gate": chroma_gate}
    try:
        deterministic()
        processor, analysis = analyse(svg, hue_weight, chroma_gate, no_kdtree)
        fields = {}
        for field in dataclasses.fields(analysis):
            value = getattr(analysis, field.name)
            if field.name == "stage_timings":
                value = non_timing(value)
            fields[field.name] = enc(value)
        record["parse_warnings"] = list(getattr(processor, "parse_warnings", []))
        record["color_mode_after"] = processor.color_mode
        record["analysis"] = fields
        deterministic()
        _plain, plain = analyse(svg, 0.0, 15.0)
        record["plain_lut_idx"] = [int(shape["lut_idx"]) for shape in plain.matched_shapes]
    except Exception as exc:  # an error is also a result
        record["error"] = [type(exc).__name__, str(exc)]
    print(name, record.get("error"), flush=True)
    return record


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=False)
    cases = [case(*spec) for spec in CASES]
    cases.append(case("kdtree_none", "basic_shapes", 0.0, 15.0, no_kdtree=True))
    deterministic()
    generate = {"name": "3mf_hue050/occlusion", "svg": "occlusion", "hue_weight": 0.5, "chroma_gate": 15.0}
    try:
        result = generate_final_model(
            str(SVG / "occlusion.svg"), str(LUT), 60.0, 1.2, "Double-sided", COLOR_MODE, False, 4.0, 8.0, 2.5, None,
            modeling_mode=ModelingMode.VECTOR, quantize_colors=48, hue_weight=0.5, chroma_gate=15.0,
        )
        threemf, _glb, _preview, status, _recipe = result
        generate["status"] = status
        generate["threemf"] = None if threemf is None else {"file": Path(threemf).suffix, **summarise_3mf(threemf)}
    except Exception as exc:  # an error is also a result
        generate["error"] = [type(exc).__name__, str(exc)]
    print(generate["name"], generate.get("status"), generate.get("error"), flush=True)
    save_json(OUT / "cases.json", {
        "inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": COLOR_MODE, "target_width_mm": 60.0,
                   "layer_height_mm": 0.08},
        "cases": cases, "generate": [generate],
    })
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures/common (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
