# SPDX-License-Identifier: AGPL-3.0-only
"""Larger generated inputs and desktop timings for web/test/core/vector_bench.test.ts.
Writes to tests/local-data/vector_bench (not committed)."""
from __future__ import annotations

import math
import resource
import time

import numpy as np
import shapely
from oracle_common import LOCAL, array_digest, deterministic, save_json, save_npz
from shapely.geometry import Polygon, box

from core.svg_coordinate_domain import PRINT_GRID_KEY, project_print_regions
from core.vector_layer_geometry import VectorLayerGeometryPolicy, build_vector_layered_volume
from geos_common import Pool

deterministic()
OUT = LOCAL / "vector_bench"
GRID = 2.0**-13
rng = np.random.default_rng(20261205)


def star(cx, cy, radius, n):
    angles = np.sort(rng.uniform(0, 2 * math.pi, n))
    radii = radius * (1 - 0.3 * rng.random(n))
    return Polygon(np.column_stack((cx + radii * np.cos(angles), cy + radii * np.sin(angles))))


def regions(count, points):
    side = math.ceil(math.sqrt(count))
    step = 180.0 / side
    return [star((i % side) * step, (i // side) * step, step * 0.8, points) for i in range(count)]


def many_holes(count):
    side = math.ceil(math.sqrt(count))
    step = 180.0 / side
    holes = [np.asarray(star((i % side + 0.5) * step, (i // side + 0.5) * step, step * 0.4, 12).exterior.coords)
             for i in range(count)]
    return Polygon([(0, 0), (180, 0), (180, 180), (0, 180)], holes)


def staircase(steps):
    points = [(0.0, 0.0), (180.0, 0.0)]
    for i in range(steps):
        x = 180.0 - i * 180.0 / steps
        points += [(x, 10.0 + (i % 7) * 0.01), (x - 90.0 / steps, 10.0 + (i % 7) * 0.01)]
    return Polygon(points)


CASES = {
    "regions_100x50": regions(100, 50), "regions_1000x50": regions(1000, 50), "regions_4000x50": regions(4000, 50),
    "region_1x50000": [star(90, 90, 90, 50000)],
    "holes_100": [many_holes(100)], "holes_1000": [many_holes(1000)], "holes_4000": [many_holes(4000)],
    "stairs_2000": [staircase(2000)], "stairs_10000": [staircase(10000)],
}
pool = Pool()
cases = []
for name, geometries in CASES.items():
    metrics: dict = {}
    start = time.perf_counter()
    union = shapely.union_all(geometries)
    union_s = time.perf_counter() - start
    start = time.perf_counter()
    projected = project_print_regions(geometries, mm_per_unit=1.0, grid_mm=GRID, metrics=metrics)
    projection_s = time.perf_counter() - start
    # Four materials, as for a four-color model.
    materials = [[{"geometry": g, "height": 0.08, "z_offset": 0.0, PRINT_GRID_KEY: GRID}
                  for g in projected[slot::4]] for slot in range(4)]
    start = time.perf_counter()
    meshes = [build_vector_layered_volume(slabs, scale_mm_per_svg_unit=1.0, policy=VectorLayerGeometryPolicy(GRID))
              if slabs else None for slabs in materials]
    mesh_s = time.perf_counter() - start
    cases.append({
        "name": name, "grid": GRID, "input": [pool.add(g) for g in geometries],
        "projected": [pool.add(g) for g in projected], "union_area": union.area,
        "coordinates": int(shapely.get_num_coordinates(geometries).sum()), "cells": metrics["print_projection_cell_count"],
        "meshes": [None if m is None else {
            "faces": array_digest(np.asarray(m.faces).astype(np.uint32)), "face_count": len(m.faces),
            "vertices": array_digest(np.asarray(m.vertices) + 0.0)} for m in meshes],
        "desktop_s": {"union": union_s, "projection": projection_s, "mesh": mesh_s},
        "desktop_peak_rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20,
    })
    print(name, {k: round(v, 3) for k, v in cases[-1]["desktop_s"].items()}, flush=True)
save_npz(OUT / "geometry.npz", **pool.arrays("pool"))
save_json(OUT / "cases.json", cases)
