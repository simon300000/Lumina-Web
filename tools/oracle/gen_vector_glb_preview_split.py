# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the analytic SVG GLB preview when components have two colours (vector_glb_preview.py).

    tools/oracle/run.sh python tools/oracle/gen_vector_glb_preview_split.py

Writes tests/fixtures/vector_glb_preview_split/{cases.json,manifest.json}. As gen_vector_glb_preview.py, but the left half
of matched_rgb is one colour, so that components are divided along the pixels of their colour groups.
"""
from __future__ import annotations

import os

from gen_vector_glb_preview import LUT, WORK, run_case
from oracle_common import FIXTURES, ROOT, save_json, write_manifest

OUT = FIXTURES / "vector_glb_preview_split"


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    WORK.mkdir(parents=True, exist_ok=True)
    os.chdir(WORK)  # upstream writes relative output files
    save_json(OUT / "cases.json", {
        "inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": "4-Color (RYBW)", "target_width_mm": 60,
                   "quantize_colors": 48},
        "cases": [run_case(name, split=True) for name in ("basic_shapes", "occlusion", "holes", "touching")]})
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures/common (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
