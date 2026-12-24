# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for VectorProcessor.analyze_svg with SVG hole compensation (svg_hole_compensation_enabled).

    tools/oracle/run.sh python tools/oracle/gen_vector_analysis_holes.py

Writes tests/fixtures/vector_analysis_holes/{cases.json,manifest.json}. Generated once. The same inputs and
encoding as gen_vector_analysis.py (API defaults, rybw4.npy, 60 mm), with compensation enabled as
core/pipeline/vector_branch.py:_configure_svg_hole_compensation sets it: the API defaults 0.5 mm² and 0.1 mm, and
larger limits that fill the holes of these small examples.
"""
from __future__ import annotations

import os

from gen_vector_analysis import analysis_fields, COLOR_MODE, LUT, TARGET_WIDTH_MM, enc, non_timing  # noqa: F401
from oracle_common import FIXTURES, ROOT, UPSTREAM, deterministic, save_json, write_manifest

import dataclasses  # noqa: E402

from core.vector_engine import VectorProcessor  # noqa: E402

OUT = FIXTURES / "vector_analysis_holes"
SVG = FIXTURES / "common" / "svg"
CASES = [
    ("holes/defaults", SVG / "holes.svg", 0.5, 0.1),
    ("holes/large", SVG / "holes.svg", 100.0, 10.0),
    ("basic_shapes/large", SVG / "basic_shapes.svg", 100.0, 10.0),
    ("occlusion/large", SVG / "occlusion.svg", 100.0, 10.0),
    ("holes/area_only", SVG / "holes.svg", 100.0, 0.0),
    ("holes/off_by_zero", SVG / "holes.svg", 0.0, 0.0),
    ("mask_pattern/large (legacy parser)", SVG / "mask_pattern.svg", 100.0, 10.0),
]


def run_case(name, path, area, width) -> dict:
    deterministic()
    processor = VectorProcessor(str(LUT), COLOR_MODE)
    processor.layer_height_mm = 0.08
    processor.svg_hole_compensation_enabled = True
    processor.svg_hole_max_area_mm2 = float(area)
    processor.svg_hole_max_width_mm = float(width)
    analysis = processor.analyze_svg(svg_path=str(path), target_width_mm=TARGET_WIDTH_MM, color_replacements=None)
    fields = {}
    for field in analysis_fields(analysis):
        value = getattr(analysis, field.name)
        fields[field.name] = enc(non_timing(value) if field.name == "stage_timings" else value)
    return {"name": name, "svg": path.name, "max_hole_area_mm2": area, "max_hole_width_mm": width,
            "parse_warnings": list(getattr(processor, "parse_warnings", [])),
            "color_mode_after": processor.color_mode, "analysis": fields}


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    cases = []
    for name, path, area, width in CASES:
        try:
            cases.append(run_case(name, path, area, width))
        except Exception as exc:  # an error is also a result
            cases.append({"name": name, "svg": path.name, "max_hole_area_mm2": area, "max_hole_width_mm": width,
                          "error": [type(exc).__name__, str(exc)]})
        timings = cases[-1].get("analysis", {}).get("stage_timings", {})
        print(name, timings, cases[-1].get("error"), flush=True)
    save_json(OUT / "cases.json", {"inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": COLOR_MODE,
                                              "target_width_mm": TARGET_WIDTH_MM, "layer_height_mm": 0.08},
                                   "cases": cases})
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG files of tests/fixtures/common/svg; LUT tests/fixtures/common/luts/rybw4.npy "
                   "(synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
