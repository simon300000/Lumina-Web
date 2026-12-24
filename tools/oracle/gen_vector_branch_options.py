# SPDX-License-Identifier: AGPL-3.0-only
"""References for the build options of the vector branch added up to upstream e31d78c8.

    tools/oracle/run.sh python tools/oracle/gen_vector_branch_options.py

Writes tests/fixtures/vector_branch_options/{cases.json,manifest.json}. generate_final_model in vector mode (60 mm,
"4-Color (RYBW)", quantize_colors 48, spacer 1.2, LUT rybw4.npy) with a separate backing, an outline through it, an
inner outline, a separate backing project, the face orientation, relief and a keychain loop. The 3MF is recorded with
summarise_3mf of gen_vector_branch.py; a ZIP of two projects as {member name: summary}.
`relief_points` is `vector_relief_points` of generate_preview_cached for each document.
"""
from __future__ import annotations

import io
import os
import zipfile
from pathlib import Path

import numpy as np
from gen_vector_branch import LUT, no_timestamp, summarise_3mf, svg_path
from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

from config import ModelingMode  # noqa: E402
from core.converter import generate_final_model, generate_preview_cached  # noqa: E402

OUT = FIXTURES / "vector_branch_options"
MODE = "4-Color (RYBW)"
APART = {"separate_backing": True, "separate_backing_color_id": 0}
LINE = {"enable_outline": True, "outline_width": 1.5}
INNER = {"enable_inner_outline": True, "inner_outline_width": .6}
RELIEF = {"enable_relief": True}  # with a height for every matched colour, see main
LOOP = {"add_loop": True, "loop_position_preset": "top-center"}
CASES = [
    ("apart", "holes", "Single-sided", APART),
    ("apart_outline", "holes", "Single-sided", {**APART, **LINE}),
    ("apart_outline_through", "holes", "Single-sided", {**APART, **LINE, "outline_through_backing": True}),
    ("apart_double", "basic_shapes", "Double-sided", {**APART, **LINE}),
    ("two_widths", "holes", "Single-sided", {**LINE, **INNER}),
    ("inner_only", "holes", "Single-sided", INNER),
    ("outer_only", "holes", "Single-sided", {**LINE, "enable_inner_outline": False}),
    ("face_up", "touching", "Single-sided", {**LINE, "face_orientation": "up"}),
    ("face_down", "touching", "Single-sided", {"face_orientation": "down"}),
    ("split", "holes", "Single-sided", {**APART, "backing_output": "separate_project"}),
    ("split_outline_loop", "holes", "Single-sided", {**APART, **LINE, **LOOP, "backing_output": "separate_project"}),
    ("relief", "basic_shapes", "Single-sided", RELIEF),
    ("relief_apart_outline", "basic_shapes", "Single-sided", {**RELIEF, **APART, **LINE}),
    ("relief_loop_outline", "basic_shapes", "Single-sided", {**RELIEF, **LINE, **LOOP}),
    ("loop_detached", "touching", "Single-sided", {**LOOP, "loop_offset_y": 30.0}),
    ("loop_detached_outline", "touching", "Single-sided", {**LINE, **LOOP, "loop_offset_y": 30.0}),
]


def run_case(name: str, svg: str, structure: str, options: dict) -> dict:
    deterministic()
    rest = dict(options)
    result = generate_final_model(
        str(svg_path(svg)), str(LUT), 60.0, 1.2, structure, MODE, rest.pop("add_loop", False), 4.0, 8.0, 2.5, None,
        modeling_mode=ModelingMode.VECTOR, quantize_colors=48, **rest)
    path, out = result[0], {"status": result[3]}
    if path is None:
        return {**out, "threemf": None}
    if Path(path).suffix == ".zip":
        files = {}
        with zipfile.ZipFile(path) as archive:
            for member in sorted(archive.namelist()):
                files[no_timestamp(member)] = (
                    summarise_3mf(io.BytesIO(archive.read(member))) if member.endswith(".3mf") else None)
        return {**out, "projects": files}
    return {**out, "threemf": summarise_3mf(path)}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=False)
    points, heights = {}, {}
    for svg in ("basic_shapes", "holes", "touching", "nested_viewbox"):
        deterministic()
        cache = generate_preview_cached(
            str(svg_path(svg)), str(LUT), 60.0, MODE, modeling_mode=ModelingMode.VECTOR, quantize_colors=48)[1]
        points[svg] = cache["vector_relief_points"].tolist()
        colors = np.unique(cache["matched_rgb"][cache["mask_solid"]], axis=0)
        heights[svg] = {"#%02x%02x%02x" % tuple(color): round(1.7 + .37 * i, 2) for i, color in enumerate(colors)}
    cases = []
    for name, svg, structure, options in CASES:
        if options.get("enable_relief"):
            options = {**options, "color_height_map": heights[svg]}
        try:
            result = run_case(name, svg, structure, options)
        except Exception as exc:  # an error is also a result
            result = {"error": [type(exc).__name__, str(exc)]}
        cases.append({"name": name, "svg": svg, "structure_mode": structure, "options": options, **result})
        parts = [o["name"] for s in [result.get("threemf"), *(result.get("projects") or {}).values()] if s
                 for m in s["models"].values() for o in m["objects"]]
        print(name, result.get("status"), result.get("error"), list(result.get("projects") or []), parts, flush=True)
    save_json(OUT / "cases.json", {"cases": cases, "relief_points": points})
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures/common (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
