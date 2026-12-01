# SPDX-License-Identifier: AGPL-3.0-only
"""Shapely 2.2.0 / GEOS 3.14.1 references for web/src/wasm/geos.ts and mapbox-earcut 2.1.0
references for web/src/wasm/earcut.ts. All inputs are generated here.

GEOS inserts hot pixels in a random order (std::random_device in HotPixelIndex.cpp), so
fixed-precision results can contain 0.0 or -0.0 at random. A new run therefore changes the
bytes of geometry.npz and the WKB text, but nothing else. Tests treat both zeros as equal.
"""
from __future__ import annotations

import math

import mapbox_earcut
import numpy as np
import shapely
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
from shapely import affinity
from shapely.geometry import GeometryCollection, LineString, MultiLineString, MultiPoint, MultiPolygon, Point, Polygon
from shapely.geometry import box
from shapely.ops import nearest_points

from geos_common import Pool

deterministic()
OUT = FIXTURES / "geos"
rng = np.random.default_rng(20261202)


def star(cx: float, cy: float, radius: float, n: int, jitter: float = 0.5) -> np.ndarray:
    angles = np.sort(rng.uniform(0, 2 * math.pi, n))
    radii = radius * (1 - jitter * rng.random(n))
    return np.column_stack((cx + radii * np.cos(angles), cy + radii * np.sin(angles)))


def star_with_hole(cx: float, cy: float, radius: float) -> Polygon:
    return Polygon(star(cx, cy, radius, 17, 0.2), [star(cx, cy, radius * 0.5, 9)])


# name -> geometry. Names are only used in failure messages.
inputs: dict[str, object] = {}
for i in range(8):
    inputs[f"star{i}"] = Polygon(star(*rng.uniform(-6, 6, 2), rng.uniform(4, 12), int(rng.integers(5, 40))))
for i in range(4):
    inputs[f"holed{i}"] = star_with_hole(*rng.uniform(-5, 5, 2), rng.uniform(5, 12))
for i in range(4):
    inputs[f"scribble{i}"] = Polygon(rng.uniform(-10, 10, (int(rng.integers(5, 12)), 2)))  # usually invalid
for i in range(3):
    inputs[f"grid_scribble{i}"] = Polygon(rng.integers(-8, 9, (int(rng.integers(5, 14)), 2)).astype(float))
for i in range(3):
    inputs[f"line{i}"] = LineString(rng.uniform(-10, 10, (6, 2)))
for i, grid in enumerate((1.0, 0.5, 0.1, 2.0**-13, 0.001, 4.0)):
    inputs[f"fixed{i}"] = shapely.set_precision(Polygon(star(0, 0, 9, 21)), grid)
    inputs[f"fixed_hole{i}"] = shapely.set_precision(star_with_hole(1, -1, 10), grid)
inputs |= {
    "bowtie": Polygon([(0, 0), (4, 4), (4, 0), (0, 4)]),
    "shared_left": box(0, 0, 4, 4),
    "shared_right": box(4, 0, 8, 4),
    "shared_partial": Polygon([(4, 1), (6, 1), (6, 3), (4, 3), (4, 2)]),
    "corner": box(4, 4, 6, 6),
    "point_contact_hole": Polygon([(0, 0), (8, 0), (8, 8), (0, 8)], [[(0, 4), (3, 2), (3, 6)]]),
    "two_contact_hole": Polygon([(0, 0), (8, 0), (8, 8), (0, 8)], [[(0, 4), (4, 0), (8, 4)]]),
    "holes_touch": Polygon([(0, 0), (9, 0), (9, 9), (0, 9)], [[(1, 1), (4, 4), (1, 4)], [(4, 4), (7, 4), (7, 7)]]),
    "island": MultiPolygon([Polygon([(0, 0), (9, 0), (9, 9), (0, 9)], [[(1, 1), (8, 1), (8, 8), (1, 8)]]), box(3, 3, 5, 5)]),
    "pinched": MultiPolygon([box(0, 0, 2, 2), box(2, 2, 4, 4)]),
    "overlapping_multi": MultiPolygon([box(0, 0, 3, 3), box(1, 1, 5, 5)]),
    "strip": box(-7, 0, 9, 1),
    "diagonal_strip": Polygon([(0, 0), (9, 8), (9, 9), (0, 1)]),
    "sliver": Polygon([(0, 0), (10, 1e-9), (10, 2e-9), (0, 1e-12)]),
    "thin": Polygon([(0, 0), (1e4, 1), (1e4, 1 + 1e-7)]),
    "tiny": Polygon(star(1, 1, 1e-8, 9)),
    "tiny_near_origin": Polygon(star(0, 0, 1e-12, 7)),
    "repeated": Polygon([(0, 0), (0, 0), (5, 0), (5, 0), (5, 5), (5, 5), (0, 5), (0, 0), (0, 0)]),
    "collinear": Polygon([(0, 0), (1, 0), (2, 0), (5, 0), (5, 3), (5, 5), (0, 5), (0, 2.5)]),
    "spike": Polygon([(0, 0), (4, 0), (4, 2), (9, 2), (4, 2), (4, 4), (0, 4)]),
    "collapsed": Polygon([(0, 0), (5, 5), (0, 0)]),
    "clockwise": Polygon([(0, 0), (0, 5), (5, 5), (5, 0)], [[(1, 1), (2, 1), (2, 2), (1, 2)]]),
    "large_a": Polygon(star(1e9, -1e9, 1e3, 19)),
    "large_b": Polygon(star(1e9 + 300, -1e9, 1e3, 15)),
    "huge_grid": Polygon((star(2**40, 2**40, 5e3, 23)).round()),
    "ring_line": LineString([(0, 0), (5, 0), (5, 5), (0, 0)]),
    "linear_ring": shapely.LinearRing([(0, 0), (5, 0), (5, 5)]),
    "point": Point(1.5, 2.25),
    "points": MultiPoint([(0, 0), (3, 1), (2, 5)]),
    "lines": MultiLineString([[(0, 0), (5, 5)], [(0, 5), (5, 0)], [(5, 0), (9, 0)]]),
    "collection": GeometryCollection([box(0, 0, 2, 2), Point(5, 5), LineString([(1, 1), (6, 3)])]),
    "nested": GeometryCollection([GeometryCollection([box(1, 1, 3, 3)]), MultiPolygon([box(5, 5, 6, 6)])]),
    "collection_with_empty": GeometryCollection([Polygon(), box(0, 0, 1, 1)]),
    "mixed_precision": MultiPolygon([shapely.set_precision(box(0, 0, 2, 2), 0.5), box(3, 3, 4, 4)]),
    "srid": shapely.set_srid(box(0, 0, 3, 2), 4326),
    "empty_polygon": Polygon(),
    "empty_point": Point(),
    "empty_line": LineString(),
    "empty_multi": MultiPolygon(),
    "empty_collection": GeometryCollection(),
    "none": None,
}
names = list(inputs)
values = list(inputs.values())
source = Pool()
for value in values:
    source.add(value)

results = Pool()
cases: list[dict] = []


def record(case: dict, function) -> None:
    try:
        value = function()
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        cases.append({**case, "error": [type(error).__name__, str(error)]})
        return
    if value is None or isinstance(value, shapely.Geometry):
        case["result"] = results.add(value)
    else:
        case["value"] = value
    cases.append(case)


def number(value: float) -> float | str:
    return float(value) if math.isfinite(value) else str(float(value))


# ------------------------------------------------------------ one geometry
UNARY = {
    "boundary": lambda g: shapely.boundary(g),
    "envelope": lambda g: shapely.envelope(g),
    "convex_hull": lambda g: shapely.convex_hull(g),
    "centroid": lambda g: shapely.centroid(g),
    "point_on_surface": lambda g: shapely.point_on_surface(g),
    "normalize": lambda g: shapely.normalize(g),
    "orient": lambda g: shapely.orient_polygons(g),
    "orient_cw": lambda g: shapely.orient_polygons(g, exterior_cw=True),
    "make_valid": lambda g: shapely.make_valid(g),
    "make_valid_structure": lambda g: shapely.make_valid(g, method="structure"),
    "make_valid_structure_drop": lambda g: shapely.make_valid(g, method="structure", keep_collapsed=False),
    "minimum_rotated_rectangle": lambda g: shapely.minimum_rotated_rectangle(g),
    "constrained_delaunay": lambda g: shapely.constrained_delaunay_triangles(g),
    "unary_union": lambda g: shapely.union_all(g),
}
for op, function in UNARY.items():
    for i, g in enumerate(values):
        record({"op": op, "a": i}, lambda: function(g))
for i, g in enumerate(values):
    for tolerance in (0.0, 0.25, 2.0):
        for preserve in (True, False):
            record({"op": "simplify", "a": i, "tolerance": tolerance, "preserve": preserve},
                   lambda: shapely.simplify(g, tolerance, preserve_topology=preserve))
    for grid in (0.0, 1.0, 0.5, 0.1, 2.0**-13):
        for mode in ("valid_output", "pointwise", "keep_collapsed"):
            record({"op": "set_precision", "a": i, "grid": grid, "mode": mode},
                   lambda: shapely.set_precision(g, grid, mode=mode))
    if g is not None:
        record({"op": "measure", "a": i}, lambda: {
            "type": g.geom_type, "area": number(g.area), "length": number(g.length),
            "bounds": [number(v) for v in g.bounds], "empty": g.is_empty, "valid": g.is_valid,
            "simple": g.is_simple, "reason": shapely.is_valid_reason(g),
            "precision": number(shapely.get_precision(g)), "srid": int(shapely.get_srid(g)),
            "coordinates": int(shapely.get_num_coordinates(g)), "parts": len(shapely.get_parts(g)),
            "closed": bool(shapely.is_closed(g)), "ring": bool(shapely.is_ring(g)),
            "wkb": shapely.to_wkb(g, hex=True),
            "wkb_be": shapely.to_wkb(g, hex=True, byte_order=0, output_dimension=2, include_srid=True),
        })

# ----------------------------------------------------------------- buffers
BUFFERS = [
    dict(distance=0.0), dict(distance=1.0), dict(distance=-1.0), dict(distance=0.3, quad_segs=32),
    dict(distance=0.15, join_style="mitre", mitre_limit=2.0),
    dict(distance=0.1, quad_segs=1, join_style="mitre", mitre_limit=2.0),
    dict(distance=-0.1, quad_segs=1, join_style="mitre", mitre_limit=2.0),
    dict(distance=-0.5, join_style="mitre"), dict(distance=0.5, cap_style="flat", join_style="mitre"),
    dict(distance=0.4, cap_style="square", join_style="bevel", mitre_limit=2.0),
    dict(distance=0.4, cap_style="flat", join_style="round", mitre_limit=2.0),
    dict(distance=0.4, single_sided=True, join_style="mitre"),
]
for i, g in enumerate(values):
    for options in BUFFERS:
        record({"op": "buffer", "a": i, **options}, lambda: shapely.buffer(g, **options))

# -------------------------------------------------------------- geometry pairs
BINARY = {
    "intersection": shapely.intersection, "difference": shapely.difference,
    "union": shapely.union, "symmetric_difference": shapely.symmetric_difference,
}
PREDICATES = ("intersects", "within", "contains", "overlaps", "crosses", "touches", "covers",
              "covered_by", "contains_properly", "disjoint", "equals")
pairs = [(int(a), int(b)) for a, b in rng.integers(0, len(values), (90, 2))]
polygons = [i for i, g in enumerate(values) if g is not None and g.area > 0 and g.is_valid]
pairs += [(int(a), int(b)) for a, b in rng.choice(polygons, (130, 2))]
by_name = {name: i for i, name in enumerate(names)}
pairs += [(by_name[a], by_name[b]) for a, b in [
    ("shared_left", "shared_right"), ("shared_left", "corner"), ("shared_left", "shared_partial"),
    ("large_a", "large_b"), ("thin", "strip"), ("sliver", "strip"), ("tiny", "shared_left"),
    ("island", "two_contact_hole"), ("point_contact_hole", "strip"), ("holes_touch", "diagonal_strip"),
    ("bowtie", "shared_left"), ("pinched", "strip"), ("fixed0", "fixed_hole0"), ("fixed0", "fixed1"),
    ("fixed3", "fixed_hole3"), ("fixed2", "star0"), ("none", "strip"), ("repeated", "spike"),
]]
for a, b in pairs:
    x, y = values[a], values[b]
    for op, function in BINARY.items():
        for grid in (None, 0.0, 1.0, 2.0**-13):
            record({"op": op, "a": a, "b": b, "grid": grid}, lambda: function(x, y, grid_size=grid))
    for op in PREDICATES:
        record({"op": "predicate", "a": a, "b": b, "name": op}, lambda: bool(getattr(shapely, op)(x, y)))
        if op != "equals" and x is not None and not x.is_empty:
            def prepared_result():
                other = shapely.from_wkb(shapely.to_wkb(x))
                shapely.prepare(other)
                return bool(getattr(shapely, op)(other, y))
            record({"op": "prepared", "a": a, "b": b, "name": op}, prepared_result)
    record({"op": "equals_exact", "a": a, "b": b}, lambda: bool(shapely.equals_exact(x, y, 1e-6)))
    record({"op": "dwithin", "a": a, "b": b}, lambda: bool(shapely.dwithin(x, y, 2.0)))
    record({"op": "distance", "a": a, "b": b}, lambda: number(shapely.distance(x, y)))
    if x is not None and y is not None:
        record({"op": "nearest_points", "a": a, "b": b}, lambda: MultiPoint(nearest_points(x, y)))

# ------------------------------------------------------------------ reductions
groups = [[], [by_name["none"]], [by_name["strip"]], list(range(8)), polygons,
          [by_name[n] for n in ("shared_left", "shared_right", "corner", "pinched", "none", "empty_polygon")],
          [by_name[n] for n in ("bowtie", "strip", "lines", "points")],
          [by_name[n] for n in ("fixed0", "fixed_hole0", "fixed1")],
          [by_name[n] for n in ("fixed3", "fixed_hole3")]]
groups += [[int(v) for v in rng.choice(polygons, 6)] for _ in range(12)]
for group in groups:
    geometries = [values[i] for i in group]
    for grid in (None, 0.0, 1.0, 0.5, 2.0**-13):
        record({"op": "union_all", "group": group, "grid": grid},
               lambda: shapely.union_all(geometries, grid_size=grid))
    record({"op": "disjoint_subset_union_all", "group": group}, lambda: shapely.disjoint_subset_union_all(geometries))
    record({"op": "symmetric_difference_all", "group": group}, lambda: shapely.symmetric_difference_all(geometries))
    record({"op": "intersection_all", "group": group}, lambda: shapely.intersection_all(geometries))
    record({"op": "polygonize", "group": group}, lambda: shapely.polygonize(geometries))

    def polygonized_cells():
        linework = shapely.union_all(shapely.boundary(geometries), grid_size=1.0)
        return shapely.polygonize(shapely.get_parts(linework))
    record({"op": "polygonize_cells", "group": group}, polygonized_cells)

# ---------------------------------------------------------------------- affine
AFFINE = {
    "scale": lambda g: affinity.scale(g, 2.5, -0.3),
    "scale_origin": lambda g: affinity.scale(g, xfact=0.1, yfact=0.1, origin=(0.0, 0.0)),
    "translate": lambda g: affinity.translate(g, xoff=1.1, yoff=-2.2),
    "rotate_origin": lambda g: affinity.rotate(g, 90.0, origin=(0.0, 0.0)),
    "affine": lambda g: affinity.affine_transform(g, (1.5, 0.2, -0.1, 0.7, 3.3, 4.4)),
}
for op, function in AFFINE.items():
    for i, g in enumerate(values):
        if g is not None:
            record({"op": op, "a": i}, lambda: function(g))

save_npz(OUT / "geometry.npz", **source.arrays("source"), **results.arrays("result"))
save_json(OUT / "geometry.json", {"names": names, "cases": cases})

# --------------------------------------------------------------------- STRtree
tree_pool = Pool()
boxes = []
for i in range(160):
    x, y = rng.integers(0, 40, 2)
    w, h = rng.integers(1, 5, 2)
    boxes.append(box(x, y, x + w, y + h) if i % 3 else Polygon(star(x, y, float(w), 8)))
boxes[5] = None
boxes[17] = Polygon()
queries = [box(x, y, x + w, y + h) for x, y, w, h in rng.integers(1, 12, (25, 4)) * [3, 3, 1, 1]]
queries += [Point(x, y) for x, y in rng.integers(0, 42, (25, 2))] + [None, Point()]
for g in (*boxes, *queries):
    tree_pool.add(g)
tree = shapely.STRtree(boxes)
tree_cases = {"size": len(tree), "boxes": len(boxes), "query": {}, "nearest": [], "contains_xy": {}}
for predicate in (None, *PREDICATES[:9]):
    tree_cases["query"][predicate or ""] = tree.query(queries, predicate=predicate).tolist()
for options in ({}, {"all_matches": False}, {"exclusive": True}, {"max_distance": 0.75},
                {"max_distance": 2.0, "all_matches": False}):
    index, distance = tree.query_nearest(queries, return_distance=True, **options)
    tree_cases["nearest"].append({"options": options, "index": index.tolist(), "distance": distance.tolist()})
xy = np.column_stack((rng.uniform(-10, 10, 400), rng.uniform(-10, 10, 400)))
xy[::4] = xy[::4].round()
tree_cases["contains_xy"]["xy"] = xy.reshape(-1).tolist()
tree_cases["contains_xy"]["hits"] = {
    name: np.flatnonzero(shapely.contains_xy(inputs[name], xy[:, 0], xy[:, 1])).tolist()
    for name in ("holed0", "island", "pinched", "holes_touch", "strip", "collection", "point")
}
save_npz(OUT / "strtree.npz", **tree_pool.arrays("tree"))
save_json(OUT / "strtree.json", tree_cases)

# ---------------------------------------------------------------------- earcut
vertices, ends, triangles = [], [], []
meta = []


def earcut_case(name: str, rings: list[np.ndarray]) -> None:
    flat = np.concatenate(rings).astype(np.float64)
    ring_ends = np.cumsum([len(r) for r in rings], dtype=np.uint32)
    faces = mapbox_earcut.triangulate_float64(flat, ring_ends)
    meta.append({"name": name, "vertices": len(flat), "rings": len(ring_ends), "indices": len(faces)})
    vertices.append(flat.reshape(-1))
    ends.append(ring_ends)
    triangles.append(np.asarray(faces, dtype=np.uint32))


for n in (3, 4, 10, 60, 79, 81, 200, 1500):  # earcut switches to z-order hashing above 80 vertices
    earcut_case(f"integer{n}", [np.unique((star(0, 0, 1 << 20, n, 0.7)).round(), axis=0)[:n] if n <= 4
                                else (star(0, 0, 1 << 20, n, 0.7)).round()])
    earcut_case(f"float{n}", [star(3.3, -1.7, 40.0, n, 0.7)])
for n in (12, 100, 600):
    earcut_case(f"holes{n}", [(star(0, 0, 1 << 20, n, 0.1)).round(),
                              *[(star(cx, cy, 1 << 16, 14, 0.3)).round()
                                for cx in (-300000, 0, 300000) for cy in (-300000, 0, 300000)]])
grid = [(x, 0) for x in range(50)] + [(50, y) for y in range(50)] + [(x, 50) for x in range(50, 0, -1)]
earcut_case("collinear", [np.array([*grid, *[(0, y) for y in range(50, 0, -1)]], dtype=float)])
earcut_case("degenerate", [np.array([(0, 0), (1, 1), (2, 2)], dtype=float)])
earcut_case("comb", [np.array([p for i in range(60) for p in ((2 * i, 0), (2 * i + 1, 1000))]
                              + [(120, 2000), (0, 2000)], dtype=float)])
for i in range(12):  # rectilinear integer rings with many coordinate ties
    walk = np.cumsum(rng.integers(1, 5, 60))
    top = np.repeat(rng.integers(10, 30, 59), 2)
    xs = np.repeat(walk, 2)[1:-1]
    earcut_case(f"steps{i}", [np.array([(xs[0], 0), (xs[-1], 0), *zip(xs[::-1], top[::-1])], dtype=float)])
save_npz(OUT / "earcut.npz", vertices=np.concatenate(vertices), ends=np.concatenate(ends),
         triangles=np.concatenate(triangles))
save_json(OUT / "earcut.json", meta)

write_manifest(OUT, source="generated by tools/oracle/gen_geos.py", license="AGPL-3.0-only",
               extra={"shapely": shapely.__version__, "geos": shapely.geos_version_string,
                      "mapbox_earcut": mapbox_earcut.__version__})
print(len(cases), "cases", sum("error" in c for c in cases), "errors")
