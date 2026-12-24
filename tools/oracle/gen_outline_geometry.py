# SPDX-License-Identifier: AGPL-3.0-only
"""Generates tests/fixtures/outline_geometry/cases.json from the raster part of core/outline_geometry.py and from
core/outline_backing_policy.py. expand_outline is in gen_vector_structure_plan.py.

Run: tools/oracle/run.sh python tools/oracle/gen_outline_geometry.py
"""
from __future__ import annotations

import random
from typing import Any

import numpy as np

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

from core.outline_backing_policy import plan_frame_layers
from core.outline_geometry import dilate_raster_outline, outline_pixels, outline_widths, raster_outline_holes

OUT = FIXTURES / "outline_geometry"
deterministic()
rng = np.random.default_rng(20261224)
pyrng = random.Random(20261224)


def rows(mask: np.ndarray) -> list[str]:
    return ["".join("#" if value else "." for value in row) for row in mask]


def masks() -> list[np.ndarray]:
    nested = np.ones((15, 15), dtype=bool)
    nested[3:12, 3:12] = False
    nested[7, 7] = True
    nested[:2, 7] = False
    diagonal = np.array([[0, 1, 0], [1, 0, 1], [0, 1, 0]], dtype=bool)
    result = [nested, diagonal, np.zeros((4, 5), dtype=bool), np.ones((1, 1), dtype=bool), np.ones((3, 9), dtype=bool)]
    for density in (0.1, 0.4, 0.6, 0.8, 0.93):
        for _ in range(4):
            height, width = rng.integers(1, 28, 2)
            result.append(rng.random((height, width)) < density)
    return result


def attempt(function) -> dict[str, Any]:
    try:
        return {"value": function()}
    except Exception as exc:
        return {"error": [type(exc).__name__, str(exc)]}


raster = []
for mask in masks():
    dilations = []
    for outer, inner in [(1, None), (3, None), (2, 2), (2, 0), (0, 1), (1, 3), (4, 1), (0, 0)]:
        expanded, pad = dilate_raster_outline(mask, outer, inner)
        dilations.append({"outer": outer, "inner": inner, "pad": pad, "mask": rows(expanded)})
    raster.append({"mask": rows(mask), "holes": rows(raster_outline_holes(mask)), "dilations": dilations})

bands = []
for total, intervals in [
    (0, []), (10, []), (10, [(0, 5)]), (10, [(5, 10)]), (10, [(0, 3), (7, 10)]), (10, [(2, 4), (4, 6)]),
    (10, [(2, 6), (3, 5), (5, 8)]), (10, [(4, 4)]), (10, [(-1, 4)]), (10, [(8, 11)]), (-1, []),
    *[(20, [tuple(sorted(pyrng.sample(range(21), 2))) for _ in range(pyrng.randint(1, 5))]) for _ in range(40)],
]:
    for through in (False, True):
        bands.append({"total": total, "intervals": intervals, "through": through, "expected": attempt(
            lambda: [[band.start, band.stop, band.owner] for band in plan_frame_layers(total, intervals, through=through)])})

widths = []
for enable in (True, False, None):
    for width in (1.3, 0, None):
        for inner in ({}, {"enable_inner_outline": None}, {"enable_inner_outline": False},
                      {"enable_inner_outline": True}, {"enable_inner_outline": True, "inner_outline_width": 0.8}):
            params = {"enable_outline": enable, "outline_width": width, **inner}
            widths.append([params, list(outline_widths(params))])

save_json(OUT / "cases.json", {
    "raster": raster, "bands": bands, "widths": widths,
    "pixels": [[width, scale, outline_pixels(width, scale)]
               for width in (0, 0.01, 0.5, 1.0, 1.3, 2.0, 2.1) for scale in (0.1, 0.2, 0.4, 0.42)],
})
write_manifest(OUT, source="Synthetic masks; expected values from Lumina-Layers e31d78c8", license="AGPL-3.0-only")
