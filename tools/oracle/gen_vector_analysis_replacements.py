# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for VectorProcessor.analyze_svg with colour replacements (static LUT palette).

    tools/oracle/run.sh python tools/oracle/gen_vector_analysis_replacements.py

Writes tests/fixtures/vector_analysis_replacements/{cases.json,manifest.json}. Generated once. The same inputs and
encoding as gen_vector_analysis.py (API defaults, rybw4.npy, 60 mm). The replacements are built from a baseline
analysis of the same SVG, so that they name colours that the LUT really matched, and each case records the exact
replacement input for the Web test.
"""
from __future__ import annotations

import dataclasses
import os

from gen_vector_analysis import COLOR_MODE, LUT, TARGET_WIDTH_MM, enc, non_timing
from oracle_common import FIXTURES, ROOT, deterministic, save_json, write_manifest

from core.vector_engine import VectorProcessor  # noqa: E402

OUT = FIXTURES / "vector_analysis_replacements"
SVG = FIXTURES / "common" / "svg"


def hexof(rgb) -> str:
    return "#{:02x}{:02x}{:02x}".format(*(int(c) for c in rgb))


def analyze(svg, replacements):
    deterministic()
    processor = VectorProcessor(str(LUT), COLOR_MODE)
    processor.layer_height_mm = 0.08
    analysis = processor.analyze_svg(svg_path=str(svg), target_width_mm=TARGET_WIDTH_MM, color_replacements=replacements)
    return processor, analysis


def record(name, svg, replacements) -> dict:
    case = {"name": name, "svg": svg.name, "replacements": replacements}
    try:
        processor, analysis = analyze(svg, replacements)
    except Exception as exc:  # an error is also a result
        return {**case, "error": [type(exc).__name__, str(exc)]}
    fields = {f.name: enc(non_timing(getattr(analysis, f.name)) if f.name == "stage_timings"
                          else getattr(analysis, f.name)) for f in dataclasses.fields(analysis)}
    return {**case, "parse_warnings": list(processor.parse_warnings), "color_mode_after": processor.color_mode,
            "analysis": fields}


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    svg = SVG / "basic_shapes.svg"
    _, base = analyze(svg, None)
    shapes = base.matched_shapes
    first, second = hexof(shapes[0]["matched_rgb"]), hexof(shapes[1]["matched_rgb"])
    source0, source1 = hexof(shapes[0]["color"]), hexof(shapes[1]["color"])
    cases = [
        record("legacy map", svg, {first: "#123456", second.upper(): " #FEDCBA "}),
        record("legacy map to the same colour", svg, {first: first}),
        record("legacy map with an invalid colour", svg, {first: "#123456", "#bad": "#000000"}),
        record("empty list", svg, []),
        record("records", svg, [
            {"quantized_hex": source0, "matched_hex": "#000000", "replacement_hex": "#00ff00"},
            {"quantized": source1, "matched": "#000001", "replacement": "#ff00ff"},
        ]),
        record("records, first source key wins", svg, [
            {"matched": "", "matched_hex": first, "source": "#999999", "replacement_color": "#0000ff"},
        ]),
        record("records with malformed entries", svg, [
            "not a record", {"matched_hex": first}, {"replacement_hex": "#00ff00"},
            {"matched_hex": "  ", "replacement_hex": "#00ff00"}, {"quantized_hex": "zzzzzz", "matched_hex": second,
                                                                   "replacement_hex": "#00ffff"},
            {"selected_color": second, "replacement_hex": 5},
        ]),
        record("records later wins", svg, [
            {"matched_hex": first, "replacement_hex": "#ff0000"},
            {"matched_hex": first, "replacement_hex": "#0000ff"},
        ]),
    ]
    save_json(OUT / "cases.json", {"inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": COLOR_MODE,
                                              "target_width_mm": TARGET_WIDTH_MM, "layer_height_mm": 0.08},
                                   "cases": cases})
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="tests/fixtures/common/svg/basic_shapes.svg; LUT tests/fixtures/common/luts/rybw4.npy "
                   "(synthetic)", license="AGPL-3.0-only")
    for case in cases:
        print(case["name"], case.get("error"), [s.get("matched_rgb") for s in [] ])


if __name__ == "__main__":
    main()
