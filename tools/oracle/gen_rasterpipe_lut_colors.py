# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for extract_lut_available_colors and get_lut_color_choices of
core/pipeline/pipeline_utils.py (the LUT /colors route).

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_lut_colors.py

Runs upstream ec3df716 on every LUT in tests/fixtures/common/luts and on synthetic .npy files written to
tests/fixtures/rasterpipe/lut_colors/inputs (duplicates, int64, float64, values above 255, NaN), plus an
empty path and a missing file. Writes tests/fixtures/rasterpipe/lut_colors/cases.json: for each case the
file (relative to tests/fixtures), the colours, the choices, or the class of an error that escapes.
"""
from __future__ import annotations

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from core.pipeline.pipeline_utils import extract_lut_available_colors, get_lut_color_choices

OUT = FIXTURES / "rasterpipe" / "lut_colors"
INPUTS = OUT / "inputs"
INPUTS.mkdir(parents=True, exist_ok=True)

rng = np.random.default_rng(31)
base = rng.integers(0, 256, (40, 3), dtype=np.uint8)
synthetic = {
    "dup_uint8.npy": np.concatenate([base, base[::3], base[:5]]),
    "grid_uint8.npy": np.concatenate([base, base]).reshape(4, 5, 4, 3)[..., :3].copy(),
    "int64.npy": np.concatenate([base, base[:7]]).astype(np.int64),
    "float64.npy": np.concatenate([base, base[:4]]).astype(np.float64) + rng.random((44, 3)) * 0.9,
    "uint16_wide.npy": (rng.integers(0, 700, (30, 3))).astype(np.uint16),
    "neg_int16.npy": np.array([[-3, 4, 5], [0, 0, 0], [-3, 4, 5], [1, -20, 300]], dtype=np.int16),
    "nan.npy": np.array([[1.0, 2.0, 3.0], [np.nan, 0.0, 0.0]]),
    "equal_sums.npy": np.array([[3, 0, 0], [0, 0, 3], [1, 1, 1], [0, 3, 0], [2, 1, 0], [0, 0, 3]], dtype=np.uint8),
}
for name, array in synthetic.items():
    np.save(INPUTS / name, array)

files = sorted(f"common/luts/{p.name}" for p in (FIXTURES / "common" / "luts").iterdir()) + \
    [f"rasterpipe/lut_colors/inputs/{name}" for name in synthetic]

cases = []


def run(name: str, path: str) -> None:
    case: dict = {"name": name}
    try:
        colors = extract_lut_available_colors(path)
        case["colors"] = [[list(c["color"]), c["hex"]] for c in colors]
        case["choices"] = [list(c) for c in get_lut_color_choices(path)]
    except Exception as e:  # noqa: BLE001 - recorded
        case["error"] = type(e).__name__
    cases.append(case)


for rel in files:
    run(rel, str(FIXTURES / rel))
run("", "")
run("missing.npy", str(FIXTURES / "rasterpipe" / "lut_colors" / "missing.npy"))

save_json(OUT / "cases.json", {"cases": cases})
write_manifest(OUT, source="Upstream ec3df716 results; inputs/ are synthetic (fixed seed)",
               license="AGPL-3.0-only")
