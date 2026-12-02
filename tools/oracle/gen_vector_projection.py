# SPDX-License-Identifier: AGPL-3.0-only
"""References for web/src/core/svg_coordinate_domain.ts, including every lumina-svg-core
call made by project_print_regions. All inputs are generated here."""
from __future__ import annotations

import math

import lumina_svg_core
import numpy as np
import shapely
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
from shapely.geometry import GeometryCollection, MultiPolygon, Point, Polygon, box

from core.svg_coordinate_domain import SvgCoordinateDomain, project_print_regions, should_mirror_vector_export
from geos_common import Pool

deterministic()
OUT = FIXTURES / "vector_projection"
rng = np.random.default_rng(20261203)

calls: list[dict] = []


def plain(regions):
    return [[[shell.reshape(-1).tolist(), [h.reshape(-1).tolist() for h in holes]] for shell, holes in region]
            for region in regions]


def recorded(name, function):
    def call(regions, *args):
        entry = {
            "name": name, "units": float(args[0]) if args else None,
            "input": [[np.asarray(ring, dtype=np.float64).reshape(-1).tolist() for ring in region]
                      for region in regions],
        }
        calls.append(entry)
        try:
            result = function(regions, *args)
        except Exception as error:
            entry["error"] = [type(error).__name__, str(error)]
            raise
        entry["output"] = plain([[(np.asarray(s), [np.asarray(h) for h in hs]) for s, hs in region]
                                 for region in result])
        return result
    return call


# svg_coordinate_domain imports these names inside its functions.
lumina_svg_core.project_regions_to_grid = recorded("project", lumina_svg_core.project_regions_to_grid)
lumina_svg_core.canonicalize_grid_regions = recorded("canonicalize", lumina_svg_core.canonicalize_grid_regions)


def star(cx, cy, radius, n):
    angles = np.sort(rng.uniform(0, 2 * math.pi, n))
    radii = radius * (1 - 0.5 * rng.random(n))
    return Polygon(np.column_stack((cx + radii * np.cos(angles), cy + radii * np.sin(angles))))


bridge = shapely.union_all([box(0, 0, 1000, 1000), box(0, 2000, 1000, 3000), box(500, 1000, 501, 2000)])
frame = Polygon([(0, 0), (20, 0), (20, 20), (0, 20)], [[(4, 4), (16, 4), (16, 16), (4, 16)]])
tiles = [box(x * 3.3, y * 2.7, (x + 1) * 3.3, (y + 1) * 2.7) for x in range(4) for y in range(4)]
stars = [star(*rng.uniform(-8, 8, 2), rng.uniform(2, 8), int(rng.integers(5, 20))) for _ in range(9)]
half = [(0.5, 0.5), (-0.5, -0.5), (7.5, 0.5), (4.5, 6.5)]

CASES = {
    "overlap_later_wins": ([box(0, 0, 4, 4), box(2, 0, 6, 4)], 1.0, 1.0),
    "one_grid_wide": ([box(-12, -7, -11, -4)], 1.0, 1.0),
    "bridge": ([bridge, box(2000, 0, 2100, 100)], 0.0001, 0.0001),
    "bridge_translated": ([shapely.affinity.translate(bridge, -4000, -7000)] if hasattr(shapely, "affinity")
                          else [shapely.transform(bridge, lambda xy: xy + [-4000, -7000])], 0.0001, 0.0001),
    "short_edge_triangle": ([box(0, 0, 10, 10), Polygon([(1, 0), (10, 0), (10, 10), (0, 10), (0, 1)])], 1.0, 1.0),
    "hole_island": ([frame, box(8, 8, 12, 12)], 1.0, 1.0),
    "hole_island_fraction": ([frame, box(8, 8, 12, 12)], 0.37, 0.01),
    "point_contact": ([box(0, 0, 5, 5), box(5, 5, 10, 10)], 1.0, 1.0),
    "corner_contact_multi": ([MultiPolygon([box(0, 0, 5, 5), box(5, 5, 10, 10)]), box(5, 0, 10, 5)], 1.0, 1.0),
    "four_corners": ([box(0, 0, 5, 5), box(5, 0, 10, 5), box(0, 5, 5, 10), box(5, 5, 10, 10)], 1.0, 1.0),
    "contact_hole": ([Polygon([(0, 0), (8, 0), (8, 8), (0, 8)], [[(0, 4), (3, 2), (3, 6)]]),
                      Polygon([(0, 4), (3, 2), (3, 6)])], 1.0, 1.0),
    "half_coordinates": ([Polygon([(x, y) for x, y in half]), Polygon([(-x, -y) for x, y in half])], 1.0, 1.0),
    "shared_fraction_edges": (tiles, 1.0, 2.0**-7),
    "shared_fraction_coarse": (tiles, 1.0, 1.0),
    "stars": (stars, 1.0, 2.0**-10),
    "stars_coarse": (stars, 1.0, 0.5),
    "slivers": ([Polygon([(0, 0), (40, 1.01), (40, 1.02)]), Polygon([(0, 0), (40, 1.02), (0, 9)])], 1.0, 0.01),
    "collapsed": ([box(0, 0, 0.1, 0.1), box(0, 0, 5, 5)], 1.0, 1.0),
    "covered": ([box(1, 1, 3, 3), box(0, 0, 5, 5)], 1.0, 1.0),
    "clockwise": ([Polygon([(0, 0), (0, 5), (5, 5), (5, 0)])], 1.0, 1.0),
    "missing": ([None, box(0, 0, 3, 3), Polygon(), GeometryCollection([Point(1, 1), box(5, 5, 7, 7)])], 1.0, 1.0),
    "nothing": ([], 1.0, 1.0),
    "large": ([box(2**40, 2**40, 2**40 + 9, 2**40 + 5), box(2**40 + 4, 2**40, 2**40 + 20, 2**40 + 5)], 1.0, 1.0),
    "too_large": ([box(2**53, 0, 2**54, 5)], 1.0, 1.0),
    "bad_scale": ([box(0, 0, 1, 1)], 0.0, 1.0),
}

pool = Pool()
cases = []
for name, (geometries, mm, grid) in CASES.items():
    for mode in ("metrics", "owned", "overlapping"):
        calls.clear()
        metrics: dict = {}
        case = {"name": name, "mode": mode, "mm_per_unit": mm, "grid_mm": grid,
                "input": [pool.add(g) for g in geometries]}
        try:
            output = project_print_regions(
                geometries, mm_per_unit=mm, grid_mm=grid,
                metrics=metrics if mode == "metrics" else None, resolve_ownership=mode != "overlapping",
            )
            case |= {"output": [pool.add(g) for g in output], "metrics": {k: float(v) for k, v in metrics.items()}}
        except Exception as error:  # noqa: BLE001 - errors are part of the reference
            case["error"] = [type(error).__name__, str(error)]
        case["calls"] = list(calls)
        cases.append(case)

domains = []
for kwargs in [
    dict(source_grid_size=9.728e-9, source_mm_per_unit=190 / 9728, source_bbox=(0, 0, 9728, 6376)),
    dict(source_grid_size=2.0**-20, source_mm_per_unit=0.5, source_bbox=(-1, -2, 3, 4)),
    dict(source_grid_size=5e-324, source_mm_per_unit=1.0, source_bbox=(0, 0, 1, 1)),
    dict(source_grid_size=1e300, source_mm_per_unit=1.0, source_bbox=(0, 0, 1, 1)),
    dict(source_grid_size=0.3, source_mm_per_unit=0.7, source_bbox=(0, 0, 5, 5), frame_extent_mm=(10.0, 20.0)),
    dict(source_grid_size=0.0, source_mm_per_unit=1.0, source_bbox=(0, 0, 1, 1)),
    dict(source_grid_size=1.0, source_mm_per_unit=1.0, source_bbox=(0, 0, 1, 1), version=2),
    dict(source_grid_size=1.0, source_mm_per_unit=1.0, source_bbox=(0, 0, 1)),
    dict(source_grid_size=1.0, source_mm_per_unit=1.0, source_bbox=(0, 0, 1, 1), frame_origin_mm=(0.0,)),
    dict(source_grid_size=1.0, source_mm_per_unit=1.0, source_bbox=(0, 0, 1, 1), frame_extent_mm=(0.0, 1.0)),
]:
    item: dict = {"fields": kwargs}
    try:
        d = SvgCoordinateDomain(**kwargs)
        item["value"] = [d.grid_size, d.source_units_per_unit, d.mm_per_unit, list(d.bbox)]
    except ValueError as error:
        item["error"] = ["ValueError", str(error)]
    domains.append(item)
mirrors = [[s, c, r, should_mirror_vector_export(s, c, enable_relief=r)]
           for s in ("单面", "Single-sided", "双面", "Double-sided")
           for c in ("4-Color", "5-Color Extended (1444)") for r in (False, True)]

save_npz(OUT / "geometry.npz", **pool.arrays("pool"))
save_json(OUT / "cases.json", {"cases": cases, "domains": domains, "mirrors": mirrors})
write_manifest(OUT, source="generated by tools/oracle/gen_vector_projection.py", license="AGPL-3.0-only",
               extra={"shapely": shapely.__version__, "lumina_svg_core": lumina_svg_core.__version__})
for case in cases:
    if "error" in case:
        print(case["name"], case["mode"], case["error"])
print(len(cases), "cases")
