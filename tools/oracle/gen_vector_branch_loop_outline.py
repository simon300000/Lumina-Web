# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the keychain loop and the outline of core/pipeline/vector_branch.py (block C, second round).

    tools/oracle/run.sh python tools/oracle/gen_vector_branch_loop_outline.py

Writes tests/fixtures/vector_branch_loop_outline/{cases.json,manifest.json}. Generated once.

Runs the original core.converter.generate_final_model in vector mode (60 mm, "4-Color (RYBW)", quantize_colors 48,
spacer_thick 1.2, LUT tests/fixtures/common/luts/rybw4.npy) with a keychain loop, an outline, or both, and records
the 3MF with the summary of gen_vector_branch.py (zip entries, objects with vertex and triangle counts, bounding
box and volume, build items, model_settings.config, selected project settings), plus the status.
"""
from __future__ import annotations

import os
from pathlib import Path

from gen_vector_branch import LUT, summarise_3mf, svg_path
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, write_manifest

from config import ModelingMode  # noqa: E402
from core.converter import generate_final_model  # noqa: E402

OUT = FIXTURES / "vector_branch_loop_outline"

# name, svg, structure, loop settings (None: no loop), outline width (None: no outline)
LOOP_DEFAULT = {"loop_width": 4.0, "loop_length": 8.0, "loop_hole": 2.5, "loop_pos": None}
CASES = [
    ("loop_top_center", "basic_shapes", "Double-sided", dict(LOOP_DEFAULT), None),
    ("loop_left_rotated_single", "occlusion", "Single-sided",
     dict(LOOP_DEFAULT, loop_position_preset="left-center", loop_angle=30.0, loop_offset_x=1.0, loop_offset_y=-2.0),
     None),
    ("loop_explicit_pos", "touching", "Double-sided", dict(LOOP_DEFAULT, loop_pos=[10.0, 5.0], loop_width=5.0), None),
    ("outline_double", "holes", "Double-sided", None, 2.0),
    ("outline_single", "touching", "Single-sided", None, 1.0),
    ("loop_and_outline_single", "basic_shapes", "Single-sided", dict(LOOP_DEFAULT, loop_position_preset="top-right"),
     1.0),
    ("legacy_loop_and_outline", "legacy_shapes", "Double-sided", dict(LOOP_DEFAULT), 2.0),
]


def run_case(name: str, svg: str, structure: str, loop: dict | None, outline: float | None) -> dict:
    deterministic()
    settings = dict(LOOP_DEFAULT if loop is None else loop)
    positional = {key: settings.pop(key) for key in ("loop_width", "loop_length", "loop_hole", "loop_pos")}
    result = generate_final_model(
        str(svg_path(svg)), str(LUT), 60.0, 1.2, structure, "4-Color (RYBW)", loop is not None,
        positional["loop_width"], positional["loop_length"], positional["loop_hole"], positional["loop_pos"],
        modeling_mode=ModelingMode.VECTOR, quantize_colors=48,
        enable_outline=outline is not None, outline_width=2.0 if outline is None else outline, **settings,
    )
    threemf, _glb, _preview, status, _recipe = result
    case = {"name": name, "svg": svg, "structure_mode": structure, "loop": loop, "outline_width": outline,
            "status": status}
    case["threemf"] = None if threemf is None else {"file": Path(threemf).suffix, **summarise_3mf(threemf)}
    return case


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    cases = []
    for name, svg, structure, loop, outline in CASES:
        try:
            cases.append(run_case(name, svg, structure, loop, outline))
        except Exception as exc:  # an error is also a result
            cases.append({"name": name, "svg": svg, "structure_mode": structure, "loop": loop, "outline_width": outline,
                          "error": [type(exc).__name__, str(exc)]})
        case = cases[-1]
        objects = [o["name"] for m in ((case.get("threemf") or {}).get("models") or {}).values() for o in m["objects"]]
        print(name, case.get("status"), case.get("error"), objects, flush=True)
    save_json(OUT / "cases.json", {
        "inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": "4-Color (RYBW)", "target_width_mm": 60.0,
                   "quantize_colors": 48, "spacer_thick": 1.2},
        "cases": cases,
    })
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    assert any(case.get("threemf") for case in cases), "no 3MF recorded"
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures/common (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
