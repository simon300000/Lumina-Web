# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/color_diff.ts, from colormath 3.0.0 with NumPy 2.5.5.

    tools/oracle/run.sh python tools/oracle/gen_numerics_color.py

The calls are the ones Lumina-Layers makes (core/lut_merger.py, utils/lut_manager.py, analyze_colors.py):
  convert_color(sRGBColor(r, g, b), LabColor)       rgb_to_lab
  convert_color(LabColor(l, a, b), sRGBColor)       lab_to_rgb  (LabColor has the default D50 / 2 degrees)
  delta_e_cie2000(LabColor, LabColor)               delta_e
Upstream patches ``numpy.asscalar`` (removed in NumPy 2) before calling delta_e_cie2000; so does this script.

Writes tests/fixtures/numerics/color/:
  cases.npz     <name>_in / <name>_out float64 arrays; `lab_to_rgb_out` has 6 columns (rgb_r..rgb_b before
                clamping, then clamped_rgb_r..b), `lab_to_rgb8_out` is int(round(clamped * 255)) as upstream
                writes it. Rows listed in errors.json have NaN in `_out`.
  errors.json   {name: {row: [class, message]}} for inputs on which colormath raises
All inputs are synthetic.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np

setattr(np, "asscalar", lambda a: a.item())  # the same patch upstream applies

from colormath.color_conversions import convert_color  # noqa: E402
from colormath.color_diff import delta_e_cie2000  # noqa: E402
from colormath.color_objects import LabColor, sRGBColor  # noqa: E402
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest  # noqa: E402

OUT = FIXTURES / "numerics" / "color"
rng = np.random.default_rng(20261202)
arrays: dict[str, np.ndarray] = {}
errors: dict[str, dict[str, list[str]]] = {}


def record(name: str, inputs: list[list[float]], func: Any, width: int) -> None:
    rows = np.array(inputs, dtype=np.float64)
    out = np.full((len(rows), width), np.nan)
    errs: dict[str, list[str]] = {}
    with np.errstate(all="ignore"):
        for i, row in enumerate(rows):
            try:
                out[i] = func(*[float(v) for v in row])
            except Exception as ex:  # noqa: BLE001 - the oracle records every error
                errs[str(i)] = [type(ex).__name__, str(ex)]
    arrays[f"{name}_in"] = rows
    arrays[f"{name}_out"] = out
    errors[name] = errs


def rgb_to_lab(r: float, g: float, b: float) -> tuple[float, float, float]:
    lab = convert_color(sRGBColor(r, g, b), LabColor)
    return lab.lab_l, lab.lab_a, lab.lab_b


def lab_to_rgb(l: float, a: float, b: float) -> tuple[float, ...]:
    rgb = convert_color(LabColor(l, a, b), sRGBColor)
    return (rgb.rgb_r, rgb.rgb_g, rgb.rgb_b, rgb.clamped_rgb_r, rgb.clamped_rgb_g, rgb.clamped_rgb_b)


def lab_to_rgb8(l: float, a: float, b: float) -> tuple[int, int, int]:
    """What utils/lut_manager.py does after the conversion."""
    rgb = convert_color(LabColor(l, a, b), sRGBColor)
    return tuple(max(0, min(255, int(round(c * 255)))) for c in (rgb.clamped_rgb_r, rgb.clamped_rgb_g, rgb.clamped_rgb_b))


def delta_e(l1: float, a1: float, b1: float, l2: float, a2: float, b2: float) -> tuple[float]:
    return (float(delta_e_cie2000(LabColor(l1, a1, b1), LabColor(l2, a2, b2))),)


def make_rgb_to_lab() -> None:
    levels = [0, 1, 2, 10, 11, 16, 32, 64, 96, 128, 160, 192, 224, 254, 255]
    rows = [[r / 255.0, g / 255.0, b / 255.0] for r in levels for g in levels for b in levels]
    rows += [[v / 255.0] * 3 for v in range(256)]
    rows += rng.random((1500, 3)).tolist()
    edge = 10.5 / 255.0  # near 0.04045
    for v in (0.04045, np.nextafter(0.04045, 0), np.nextafter(0.04045, 1), edge, 0.0031308, 0.008856, 0.2069):
        rows += [[v, 0.5, 0.5], [0.5, v, 0.5], [0.5, 0.5, v], [v, v, v]]
    specials = [-1.0, -0.5, -1e-9, -0.0, 1.0000001, 2.0, 10.0, 1e10, 1e100, 1e150, 1e200, float("nan"), float("inf"),
                float("-inf")]
    for v in specials:
        rows += [[v, 0.5, 0.5], [0.5, v, 0.5], [0.5, 0.5, v]]
    rows += [[1e155, 1e155, 1e155], [0.0, 0.0, 0.0], [1.0, 1.0, 1.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    record("rgb_to_lab", rows, rgb_to_lab, 3)


def make_lab_to_rgb() -> None:
    rows: list[list[float]] = []
    for l in (0, 1, 10, 25, 50, 75, 90, 99, 100):
        for a in (-128, -64, -20, 0, 20, 64, 127):
            for b in (-128, -64, -20, 0, 20, 64, 127):
                rows.append([float(l), float(a), float(b)])
    uniform = np.column_stack([rng.uniform(0, 100, 2000), rng.uniform(-128, 128, 2000), rng.uniform(-128, 128, 2000)])
    rows += uniform.tolist()
    wide = np.column_stack([rng.uniform(-50, 150, 500), rng.uniform(-1000, 1000, 500), rng.uniform(-1000, 1000, 500)])
    rows += wide.tolist()
    # the product reads Lab values as float32 before converting them
    rows += uniform[:500].astype(np.float32).astype(np.float64).tolist()
    for l in (-16.0, -1.0, 7.99, 7.9996, 8.0, 8.0004, 8.01, 0.0):  # the cube / linear branch of Lab to XYZ
        rows += [[l, 0.0, 0.0], [l, 30.0, -30.0], [l, -30.0, 30.0]]
    for v in (float("nan"), float("inf"), float("-inf"), 1e300, 1e103, -1e103, 1e102, 1e308, -1e300, 1e-300, 5e-324):
        rows += [[v, 10.0, 10.0], [50.0, v, 10.0], [50.0, 10.0, v]]
    record("lab_to_rgb", rows, lab_to_rgb, 6)
    record("lab_to_rgb8", rows, lab_to_rgb8, 3)


def make_delta_e() -> None:
    rows: list[list[float]] = []
    random_lab = np.column_stack([rng.uniform(0, 100, 4000), rng.uniform(-128, 128, 4000), rng.uniform(-128, 128, 4000)])
    other = np.column_stack([rng.uniform(0, 100, 4000), rng.uniform(-128, 128, 4000), rng.uniform(-128, 128, 4000)])
    rows += np.hstack([random_lab, other]).tolist()
    near = random_lab[:1000] + rng.normal(0, 0.5, (1000, 3))
    rows += np.hstack([random_lab[:1000], near]).tolist()
    # hue angles on both sides of 0 and 360 degrees, and differing by about 180 degrees
    for _ in range(600):
        c = rng.uniform(1, 100)
        h1 = rng.choice([0.0, 1e-9, -1e-9, 359.99, 180.0, 179.9999, 90.0, 270.0, rng.uniform(0, 360)])
        h2 = h1 + rng.choice([0.0, 180.0, 179.0, 181.0, 359.0, -359.0, rng.uniform(-360, 360)])
        rows.append([rng.uniform(0, 100), c * math.cos(math.radians(h1)), c * math.sin(math.radians(h1)),
                     rng.uniform(0, 100), c * rng.uniform(0.5, 1.5) * math.cos(math.radians(h2)),
                     c * rng.uniform(0.5, 1.5) * math.sin(math.radians(h2))])
    # Labs of real sRGB colours, as lut_merger compares them
    rgb = rng.integers(0, 256, (2000, 6))
    for r1, g1, b1, r2, g2, b2 in rgb:
        rows.append([*rgb_to_lab(r1 / 255.0, g1 / 255.0, b1 / 255.0), *rgb_to_lab(r2 / 255.0, g2 / 255.0, b2 / 255.0)])
    for lab in random_lab[:100]:
        rows.append([*lab, *lab])
    rows += [[50, 0, 0, 50, 0, 0], [50, 0, 0, 60, 0, 0], [0, 0, 0, 100, 0, 0], [50, 0, 0, 50, 20, 0], [50, 0, 0, 50, 0, -20],
             [50, 0, 0, 50, -0.0, 0.0], [50, -0.0, 0, 50, 0, 0], [50, 1e-300, 0, 50, -1e-300, 0], [15.9, 5, 5, 16.1, 5, 5],
             [-10, 5, 5, 10, 5, 5], [200, 300, 400, -50, -300, -400], [1e10, 1e10, 1e10, -1e10, 1e10, 1e10],
             [1e100, 1e100, 1e100, 0, 0, 0], [50, 1e155, 0, 50, 0, 1e155]]
    for v in (float("nan"), float("inf"), float("-inf")):
        rows += [[v, 10, 10, 50, 10, 10], [50, v, 10, 50, 10, 10], [50, 10, v, 50, 10, 10], [50, 10, 10, v, 10, 10],
                 [50, 10, 10, 50, v, 10], [50, 10, 10, 50, 10, v]]
    record("delta_e", rows, delta_e, 1)


def make_nearest() -> None:
    """Which candidate a nearest-colour search by delta_e_cie2000 picks, and how many are under a threshold."""
    cand_rgb = rng.integers(0, 256, (300, 3))
    cand = np.array([rgb_to_lab(*(c / 255.0)) for c in cand_rgb])
    cand[250:260] = cand[10:20]  # exact duplicates: the first index must win
    query = np.array([rgb_to_lab(*(c / 255.0)) for c in rng.integers(0, 256, (80, 3))])
    query[:5] = cand[3:8]
    picks = []
    for q in query:
        d = np.array([delta_e_cie2000(LabColor(*q), LabColor(*c)) for c in cand])
        picks.append([int(np.argmin(d)), int((d < 5.0).sum()), int((d < 2.3).sum())])
    arrays["nearest_query"] = query
    arrays["nearest_candidates"] = cand
    arrays["nearest_expected"] = np.array(picks, dtype=np.int64)


def main() -> None:
    deterministic()
    make_rgb_to_lab()
    make_lab_to_rgb()
    make_delta_e()
    make_nearest()
    save_npz(OUT / "cases.npz", **arrays)
    save_json(OUT / "errors.json", errors)
    write_manifest(
        OUT, source="Synthetic colours made by this script with formulas and seeded random numbers",
        license="AGPL-3.0-only", extra={"colormath": "3.0.0", "numpy": np.__version__},
    )
    total = sum(p.stat().st_size for p in OUT.iterdir())
    print({k: v.shape for k, v in arrays.items()}, {k: len(v) for k, v in errors.items()}, total, "bytes")


if __name__ == "__main__":
    main()
