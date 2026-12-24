# SPDX-License-Identifier: AGPL-3.0-only
"""Compares lumina-kernels 0.1.1 with the rasterio (GDAL) results that our TypeScript port was made from.

    tools/oracle/run.sh python tools/oracle/check_lumina_kernels.py

Upstream e31d78c8 replaced rasterio by lumina-kernels. web/src/lib/rasterio_features.ts follows rasterio, so
this shows whether that port can stay. It reads tests/fixtures/numerics/rasterio/cases.json and only prints:
for `shapes`, whether the rings are equal including order, start point and direction ("same"), equal except for
the order of polygons, holes and points ("same except for the order"), or only cover the same area, and for `rasterize`, how many pixels differ.
"""
from __future__ import annotations

import hashlib
import json
from collections import Counter

import numpy as np
import shapely
from lumina_kernels import rasterize_touched, trace_mask
from oracle_common import FIXTURES, deterministic

deterministic()
cases = json.loads((FIXTURES / "numerics/rasterio/cases.json").read_text())
cases = cases["cases"] if isinstance(cases, dict) else cases


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:24]


def polygons(xy, rings, parts) -> list[list[list[float]]]:
    return [[xy[rings[r]:rings[r + 1]].ravel().tolist() for r in range(a, b)] for a, b in zip(parts[:-1], parts[1:])]


def canonical(value) -> list:
    """Without the order of polygons and holes and without the start point; the direction is kept."""
    def ring(flat):
        points = [tuple(p) for p in np.reshape(flat, (-1, 2)).tolist()][:-1]
        k = points.index(min(points))
        return points[k:] + points[:k]
    return sorted([ring(p[0]), *sorted(map(ring, p[1:]))] for p in value)


def area(value) -> shapely.Geometry:
    parts = [shapely.Polygon(np.reshape(p[0], (-1, 2)), [np.reshape(r, (-1, 2)) for r in p[1:]]) for p in value]
    return shapely.union_all(parts)


count: Counter = Counter()
for case in cases:
    if case["kind"] == "shapes":
        if not case["product"] or case["connectivity"] != 4:
            continue  # not a call of the product
        mask = np.array(case["mask"], dtype=bool).reshape(case["h"], case["w"])
        ours = polygons(*trace_mask(mask, flip_y=False))
        expected = case["out"]
        if isinstance(expected, dict):
            text = json.dumps([{"v": 1.0, "rings": p} for p in ours], separators=(",", ":"))
            same = len(ours) == expected["len"] and digest(text.encode()) == expected["sha256"]
            result = "same" if same else "different (only a digest is stored)"
        else:
            theirs = [item["rings"] for item in expected if item["v"] == 1]
            result = "same" if ours == theirs else (
                "same except for the order" if canonical(ours) == canonical(theirs) else
                "same area" if len(ours) == len(theirs) and area(ours).equals(area(theirs)) else "different")
        count["shapes", result] += 1
        if result != "same":
            print("shapes:", case["label"], "->", result)
    else:
        rings = [r for p in case["polygons"] for r in p]
        xy = np.array([v for r in rings for v in r], dtype=np.float64).reshape(-1, 2)
        ring_offsets = np.cumsum([0, *(len(r) // 2 for r in rings)], dtype=np.int64)
        parts = np.cumsum([0, *(len(p) for p in case["polygons"])], dtype=np.int64)
        a, _, west, _, _, north = case["transform"]
        mask = rasterize_touched(xy, ring_offsets, parts, case["h"], case["w"], west, north, a)
        data = np.ascontiguousarray(mask, dtype=np.uint8)
        same = digest(data.tobytes()) == case["out"]["sha256"]
        count["rasterize", "same" if same else "different"] += 1
        if not same:
            rows = case["out"].get("rows")
            pixels = "?" if rows is None else int(sum(x != int(y) for x, y in zip(data.ravel().tolist(), "".join(rows))))
            print("rasterize:", case["label"], "->", pixels, "of", data.size, "pixels differ")
print(dict(count))
