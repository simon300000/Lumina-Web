# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for VectorProcessor.analyze_svg with LUTs whose palette replaces the colour system's slots.

    tools/oracle/run.sh python tools/oracle/gen_vector_analysis_palette.py

Writes tests/fixtures/vector_analysis_palette/{cases.json,manifest.json}. Generated once. The same encoding and
defaults as gen_vector_analysis.py (60 mm, no hole compensation, no replacements), with the LUT files
tests/fixtures/common/luts/rybw4_keyed.json and merged.npz, whose loaded arrays rasterpipe's lut_data reference
already holds (cases hifi_keyed_no_cleanup and hifi_merged_constrained).
"""
from __future__ import annotations

import dataclasses
import os

from gen_vector_analysis import TARGET_WIDTH_MM, enc, non_timing
from oracle_common import FIXTURES, ROOT, deterministic, save_json, write_manifest

from core.vector_engine import VectorProcessor  # noqa: E402

OUT = FIXTURES / "vector_analysis_palette"
LUTS = FIXTURES / "common" / "luts"
SVG = FIXTURES / "common" / "svg"
CASES = [
    ("basic_shapes/rybw4_keyed.json", SVG / "basic_shapes.svg", LUTS / "rybw4_keyed.json", "4-Color (RYBW)"),
    ("occlusion/rybw4_keyed.json", SVG / "occlusion.svg", LUTS / "rybw4_keyed.json", "4-Color (RYBW)"),
    ("basic_shapes/merged.npz", SVG / "basic_shapes.svg", LUTS / "merged.npz", "Merged"),
]


def run_case(name, svg, lut, color_mode) -> dict:
    deterministic()
    processor = VectorProcessor(str(lut), color_mode)
    processor.layer_height_mm = 0.08
    analysis = processor.analyze_svg(svg_path=str(svg), target_width_mm=TARGET_WIDTH_MM, color_replacements=None)
    fields = {}
    for field in dataclasses.fields(analysis):
        value = getattr(analysis, field.name)
        fields[field.name] = enc(non_timing(value) if field.name == "stage_timings" else value)
    return {"name": name, "svg": svg.name, "lut": lut.name, "color_mode": color_mode,
            "parse_warnings": list(getattr(processor, "parse_warnings", [])),
            "color_mode_after": processor.color_mode, "analysis": fields}


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    cases = []
    for name, svg, lut, color_mode in CASES:
        try:
            cases.append(run_case(name, svg, lut, color_mode))
        except Exception as exc:  # an error is also a result
            cases.append({"name": name, "svg": svg.name, "lut": lut.name, "color_mode": color_mode,
                          "error": [type(exc).__name__, str(exc)]})
        print(name, cases[-1].get("analysis", {}).get("slot_names"), cases[-1].get("error"), flush=True)
    save_json(OUT / "cases.json", {"inputs": {"target_width_mm": TARGET_WIDTH_MM, "layer_height_mm": 0.08},
                                   "cases": cases})
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures/common (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
