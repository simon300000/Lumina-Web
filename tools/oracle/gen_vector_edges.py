# SPDX-License-Identifier: AGPL-3.0-only
"""Edge rules and upstream references for the vector mesh code: summation, fsum, int64 and
Python integers, and the decisions in trimesh_ops.ts.

This file, RULES and the references were committed before the web code was changed, and
before any of these inputs was given to it. Every result comes from upstream, trimesh 5.2.2
or NumPy itself. Each group also counts the cases in which a wrong algorithm (written here in
Python) gives another result. A count of 0 means that the group does NOT prove that the
algorithm is wrong.

Integers are strings, because JSON numbers are rounded above 2**53. Floats that decide
something are stored as their 64 bits ("f64:<hex>"), so that -0, inf and NaN are kept.
Excluded: coordinates whose rint() does not fit in int64, because NumPy's result for them
depends on the platform.
"""
from __future__ import annotations

import math
import struct
from fractions import Fraction

import lumina_svg_core
import numpy as np
import shapely
import trimesh
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
from shapely.geometry import box
from trimesh import creation, transformations
from trimesh import util as trimesh_util

import core.vector_layer_geometry as vlg
from core.svg_coordinate_domain import project_print_regions
from geos_common import Pool

deterministic()
OUT = FIXTURES / "vector_edges"
rng = np.random.default_rng(20261206)
I64_MIN, I64_MAX = -(2**63), 2**63 - 1

RULES = {
    "exact": "Every group is E unless it says otherwise: the same bits (f64), integers, order, "
             "booleans, error type and error text. 0.0 and -0.0 are different in f64 values.",
    "sums": "ring_area and overlap_sum use NumPy's pairwise sum. polygon_area and cap_area use "
            "math.fsum: exact, rounded once. Pairwise and sequential sums are wrong for fsum. "
            "Slabs with svg_print_grid_mm have no coordinate limit.",
    "int64": "int64, straight_chain, cap_ears, triangle_area and redundant_nodes use wrapping int64, "
             "including abs(-2**63) == -2**63. Values stay exact (BigInt or proven equivalent) until after "
             "every comparison; they are not converted to Number first. In cap_ears, the replacement areas "
             "are summed as wrapping int64, but the expected area is abs(int) + abs(int) in Python integers, "
             "which do not wrap. For fsum, each int64 area is rounded to a double on its own first.",
    "python_int": "contact_nodes uses Python integers without any limit: differences, squared length, dot and "
                  "cross products never wrap and are never rounded.",
    "mean": "extrude_direction: the sign of NumPy's mean of the first 10 cross products is E, including a "
            "mean of zero, whose sign never equals that of the height. The faces are E.",
    "decisions": "identity_checks and flips_winding are E, also next to zero, for singular matrices and for "
                 "signed zeros. A tolerance on the determinant or the matrix must never decide them. "
                 "trimesh's util.allclose compares max - min of the differences; transform_points compares "
                 "the largest absolute difference.",
    "coordinates": "Only the coordinates in transform_points are N: tolerances.json "
                   "float64_math_functions (1e-12, absolute or relative, for each coordinate). This is not "
                   "relaxed when large terms cancel. Returning the input unchanged, -0 handling in that case, "
                   "face order and winding are E. If numerics-reduce makes np.dot exact, this becomes E.",
    "after_the_change": "Rerun these references and all projection, mesh, full-chain and large cases, and compare "
                        "faces, vertices, ownership, closure and area with the saved references. No saved "
                        "reference may be replaced. If one changes, keep the old output and find the cause first.",
}


def f64(value) -> str:
    return "f64:" + struct.pack(">d", float(value)).hex()


def ints(values) -> list[str]:
    return [str(int(v)) for v in np.asarray(values, dtype=object).reshape(-1)]


def outcome(function):
    try:
        return {"value": function()}
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        return {"error": [type(error).__name__, str(error)]}


def wrap(value: int) -> int:
    return (value + 2**63) % 2**64 - 2**63


def sequential(values) -> float:
    total = 0.0
    for value in values:
        total += float(value)
    return total


groups: dict[str, dict] = {}
arrays: dict[str, np.ndarray] = {}


def add_group(name: str, cases: list[dict], wrong: dict[str, int]) -> None:
    groups[name] = {"cases": cases, "told_apart_from": wrong}


# ------------------------------------------------------------------ ring_area
def ring_terms(ring):
    values = np.asarray(ring, dtype=np.float64)
    return (values[:, 0] * np.roll(values[:, 1], -1) - values[:, 1] * np.roll(values[:, 0], -1))


rings: list[tuple[str, np.ndarray]] = []
# Around 8 (unrolled loop) and 128 (block size), and their multiples.
for n in (3, 4, 7, 8, 9, 15, 16, 17, 23, 24, 25, 127, 128, 129, 130, 135, 136, 137, 255, 256, 257, 258,
          264, 511, 512, 513, 1000, 1024, 1025, 4097):
    rings.append((f"print_grid_{n}", rng.integers(-2**22, 2**22 + 1, (n, 2))))
    rings.append((f"large_{n}", rng.integers(-2**40, 2**40, (n, 2))))
    rings.append((f"limit_{n}", rng.integers(-2**52, 2**52 + 1, (n, 2))))
    sizes = 2 ** rng.integers(1, 50, (n, 1))
    rings.append((f"mixed_{n}", (rng.uniform(-1, 1, (n, 2)) * sizes).round().astype(np.int64)))
for turns in (100, 200, 600):  # |coordinate| <= 2**22 and exact terms; with 600 turns, sequential partial sums reach 2.39 * 2**53
    t = np.linspace(0.02, 1, turns * 16)
    outward = np.column_stack((t * np.cos(t * turns * 2 * np.pi), t * np.sin(t * turns * 2 * np.pi))) * 2**22
    inward = (outward * (1 - 0.3 / turns))[::-1]
    rings.append((f"spiral_{turns}", np.concatenate((outward, inward)).round().astype(np.int64)))
found = 0
while found < 12:  # the two orders choose different ring directions
    n = int(rng.choice([8, 9, 12, 16, 40, 129, 300]))
    half = rng.integers(-2**45, 2**45, (n, 2))
    candidate = np.concatenate((half, half[::-1] + rng.integers(-1, 2, (n, 2))))
    terms = ring_terms(candidate)
    if np.sign(np.sum(terms)) != np.sign(sequential(terms)):
        rings.append((f"direction_{found}", candidate))
        found += 1

cases, wrong = [], {"sequential": 0, "fsum": 0, "sequential_direction": 0}
for name, ring in rings:
    arrays[f"ring_{name}"] = np.asarray(ring, dtype=np.float64).reshape(-1)
    area = vlg._signed_twice_ring_area(ring)
    terms = ring_terms(ring)
    wrong["sequential"] += sequential(terms) != area
    wrong["fsum"] += math.fsum(terms) != area
    wrong["sequential_direction"] += bool(np.sign(sequential(terms)) != np.sign(area))
    polygon = vlg._IndexedPolygon(np.asarray(ring, dtype=np.int64), ())
    cases.append({"ring": f"ring_{name}", "area": f64(area), "oriented": outcome(
        lambda: ints(vlg._oriented_polygon_rings(polygon)[0]))} if len(ring) <= 40 else {
        "ring": f"ring_{name}", "area": f64(area)})
add_group("ring_area", cases, wrong)

# --------------------------------------------------------------- polygon_area
cases, wrong = [], {"sequential": 0, "pairwise": 0}
for index in range(60):
    count = int(rng.choice([2, 3, 7, 8, 9, 20, 130, 300]))
    limit = [2**22, 2**31, 2**45, 2**52][index % 4]
    holes = [rng.integers(-limit, limit, (3, 2)) // int(2 ** rng.integers(0, 12)) for _ in range(count)]
    areas = [abs(vlg._signed_twice_ring_area(h)) for h in holes]
    side = int(math.sqrt(sum(areas))) + int(rng.integers(1, 9))
    shell = np.array([(0, 0), (side, 0), (side, side), (0, side)], dtype=np.int64)
    if index % 5 == 0:
        shell = shell // 2 + np.array([(0, 0), (0, 0), (1, 1), (0, 1)])  # usually not positive
    grid = [1.0, 2.0**-13, 0.0001][index % 3]
    polygon = vlg._IndexedPolygon(shell, tuple(np.asarray(h, dtype=np.int64) for h in holes))
    exact = math.fsum(areas)
    wrong["sequential"] += sequential(areas) != exact
    wrong["pairwise"] += float(np.sum(np.array(areas))) != exact
    cases.append({"shell": ints(shell), "holes": [ints(h) for h in holes], "grid": grid,
                  "result": outcome(lambda: f64(vlg._indexed_polygon_area_mm2(polygon, grid_mm=grid)))})
add_group("polygon_area", cases, wrong)

# ------------------------------------------------------------------- cap_area
# A convex polygon on y = x**2. The largest accepted expected area and the next double
# are both stored, so that another sum fails one of them.
cases, wrong = [], {"sequential": 0, "pairwise": 0}
for index in range(24):
    count = int(rng.choice([9, 17, 40, 140]))
    xs = np.sort(rng.choice(2 ** [12, 19, 20][index % 3], count, replace=False)).astype(np.int64)
    units = np.column_stack((xs, xs * xs))
    faces = np.array([(0, i, i + 1) for i in range(1, count - 1)], dtype=np.int64)
    vertices = units.astype(np.float64)
    areas = [float(v) for v in vlg._integer_triangle_signed_twice_area(vertices, faces, grid_mm=1.0)]
    cap = math.fsum(areas) * 0.5

    def accepts(expected: float) -> bool:
        try:
            vlg._validate_cap_indices(vertices, faces.copy(), np.array([count], dtype=np.uint32),
                                      expected_area_mm2=expected, grid_mm=1.0)
            return True
        except ValueError as error:
            assert str(error) == "Vector canonical cap triangulation changed coverage", error
            return False

    low, high = cap, cap * (1 + 4e-9) + 1e-8
    assert accepts(low) and not accepts(high)
    while np.nextafter(low, np.inf) < high:
        middle = low + (high - low) / 2
        low, high = (middle, high) if accepts(middle) else (low, middle)

    def wrong_accepts(total: float, expected: float) -> bool:
        return not abs(total * 0.5 - expected) > max(1e-9, expected * 1e-9)

    for label, total in (("sequential", sequential(areas)), ("pairwise", float(np.sum(np.array(areas))))):
        wrong[label] += [wrong_accepts(total, low), wrong_accepts(total, high)] != [True, False]
    cases.append({"units": ints(units), "faces": ints(faces), "largest_accepted": f64(low), "rejected": f64(high)})
add_group("cap_area", cases, wrong)

# ---------------------------------------------------------------- overlap_sum
kernel_calls: list[dict] = []


def recorded(name, function):
    def call(regions, *args):
        result = function(regions, *args)
        kernel_calls.append({
            "name": name, "units": float(args[0]) if args else None,
            "input": [[np.asarray(ring, dtype=np.float64).reshape(-1).tolist() for ring in region] for region in regions],
            "output": [[[np.asarray(s).reshape(-1).tolist(), [np.asarray(h).reshape(-1).tolist() for h in hs]]
                        for s, hs in region] for region in result]})
        return result
    return call


lumina_svg_core.project_regions_to_grid = recorded("project", lumina_svg_core.project_regions_to_grid)
lumina_svg_core.canonicalize_grid_regions = recorded("canonicalize", lumina_svg_core.canonicalize_grid_regions)
seen: list[np.ndarray] = []
real_area = shapely.area


def keep_area(geometry, **kwargs):
    result = real_area(geometry, **kwargs)
    seen.append(np.array(result, copy=True))
    return result


pool = Pool()
cases, wrong = [], {"sequential": 0}
shapely.area = keep_area
for index in range(12):
    count = [4, 5, 9, 12][index % 4]
    limit = [2**20, 2**31, 2**40][index % 3]
    regions = []
    for _ in range(count):
        x, y = (int(v) for v in rng.integers(0, limit // 4, 2))
        w, h = (int(v) for v in rng.integers(limit // 3, limit, 2))
        regions.append(box(x, y, x + w, y + h))
    kernel_calls.clear(); seen.clear()
    metrics: dict = {}
    grid = [1.0, 0.0001][index % 2]
    project_print_regions(regions, mm_per_unit=grid, grid_mm=grid, metrics=metrics)
    overlaps = seen[0]
    assert float(overlaps.sum() * grid**2) == metrics["print_projection_overlap_area_mm2"]
    wrong["sequential"] += sequential(overlaps) != float(overlaps.sum())
    cases.append({"input": [pool.add(g) for g in regions], "grid": grid, "overlaps": [f64(v) for v in overlaps],
                  "area_mm2": f64(metrics["print_projection_overlap_area_mm2"]), "calls": list(kernel_calls)})
shapely.area = real_area
add_group("overlap_sum", cases, wrong)

# ---------------------------------------------------------------------- int64
edge = [0, 1, -1, 2, 3, -3, 2**31, -(2**31), 2**32, 2**32 + 1, 3037000499, 3037000500, -3037000500,
        2**52 - 1, 2**52, 2**52 + 1, 2**53 - 1, 2**53, 2**53 + 1, -(2**53) - 1, 2**62, I64_MAX, I64_MAX - 1,
        I64_MIN, I64_MIN + 1]
quads = [tuple(int(v) for v in rng.choice(np.array(edge, dtype=object), 4)) for _ in range(260)]
quads += [(2**32, 2**32, 1, 1), (3037000500, 3037000500, 0, 0), (3037000499, 3037000499, 0, 0),
          (I64_MIN, -1, 0, 0), (I64_MIN, 1, 0, 0), (2**53, 1, 1, 1), (2**53 + 1, 1, 0, 0),
          (2**31, 2**32, 0, 1), (2**31, 2**32, -1, 1)]
cases, wrong = [], {"python_integers": 0, "wrapped_then_number": 0, "double": 0}
previous = np.int64(0)
with np.errstate(over="ignore"):
    for a, b, c, d in quads:
        q = np.array([a, b, c, d], dtype=np.int64)
        dot = np.dot(q[[0, 2]], q[[1, 3]])
        matmul = (q[[0, 2]].reshape(1, 2) @ q[[1, 3]])[0]
        row_sum = np.sum((q[[0, 2]] * q[[1, 3]]).reshape(1, 2), axis=1, dtype=np.int64)[0]
        cross = q[:1] * q[1:2] - q[2:3] * q[3:4]
        assert dot == matmul == row_sum == wrap(a * b + c * d) and cross[0] == wrap(a * b - c * d)
        truth = [bool(dot > 0), bool(dot <= 0), bool(cross[0] == 0), bool(dot > previous), bool(dot <= previous),
                 bool(dot == previous)]

        def decide(v, w, p):
            return [v > 0, v <= 0, w == 0, v > p, v <= p, v == p]

        before = int(previous)
        wrong["python_integers"] += decide(a * b + c * d, a * b - c * d, before) != truth
        wrong["wrapped_then_number"] += decide(float(int(dot)), float(int(cross[0])), float(before)) != truth
        wrong["double"] += decide(float(a) * float(b) + float(c) * float(d),
                                  float(a) * float(b) - float(c) * float(d), float(before)) != truth
        cases.append({"abcd": ints([a, b, c, d]), "previous": str(before), "dot": str(int(dot)),
                      "cross": str(int(cross[0])), "abs_dot": str(int(np.abs(dot))), "decisions": truth})
        # Every third case is compared with a neighbour, where a double can no longer tell them apart.
        step = 1 if int(dot) < I64_MAX else -1
        previous = np.int64(int(dot) + step) if len(cases) % 3 else np.int64(int(dot))
        if len(cases) % 3 == 1:
            quads.append((int(previous) - step, 1, 0, 0)) if len(quads) < 420 else None
    pairs = []
    for value in (2**53, 2**53 + 1, 2**60 + 1, I64_MAX - 1, I64_MIN + 1, -(2**53) - 1):
        for other in (value - 1, value, value + 1):
            x, y = np.int64(value), np.int64(other)
            pairs.append({"a": str(value), "b": str(other), "eq": bool(x == y), "gt": bool(x > y), "le": bool(x <= y)})
            wrong["wrapped_then_number"] += [float(value) == float(other), float(value) > float(other),
                                             float(value) <= float(other)] != [bool(x == y), bool(x > y), bool(x <= y)]
add_group("int64", cases, wrong)
groups["int64"]["comparisons"] = pairs

# -------------------------------------------------------------- triangle_area
cases, wrong = [], {"python_integers": 0, "double": 0}
with np.errstate(over="ignore"):
    for bits in (10, 22, 26, 27, 31, 32, 40, 52, 61):
        for _ in range(8):
            units = rng.integers(-(2**bits), 2**bits, (3, 2)).astype(np.float64)
            exact = [[int(v) for v in row] for row in units]
            area = int(vlg._integer_triangle_signed_twice_area(units, np.array([[0, 1, 2]]), grid_mm=1.0)[0])
            (ax, ay), (bx, by), (cx, cy) = exact
            unlimited = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
            assert area == wrap(unlimited)
            u = units
            number = (u[1, 0] - u[0, 0]) * (u[2, 1] - u[0, 1]) - (u[1, 1] - u[0, 1]) * (u[2, 0] - u[0, 0])
            wrong["python_integers"] += unlimited != area
            wrong["double"] += Fraction(float(number)) != area
            cases.append({"units": ints(sum(exact, [])), "area": str(area)})
add_group("triangle_area", cases, wrong)

# ------------------------------------------------- straight_chain (:432, :439)
def chain_variant(units, start, end, convert):
    """_straight_ring_chain on one ring, with another kind of arithmetic."""
    n = len(units)
    sx, sy = units[start]
    dx, dy = convert(units[end][0] - sx), convert(units[end][1] - sy)
    squared = convert(convert(dx * dx) + convert(dy * dy))
    for step in (1, -1):
        length = ((end - start) * step) % n + 1
        if length <= 2:
            continue
        chain = [(start + i * step) % n for i in range(length)]
        rel = [(convert(units[i][0] - sx), convert(units[i][1] - sy)) for i in chain]
        crosses = [convert(convert(x * dy) - convert(y * dx)) for x, y in rel]
        dots = [convert(convert(x * dx) + convert(y * dy)) for x, y in rel]
        if (all(c == 0 for c in crosses) and all(0 <= p <= squared for p in dots)
                and all(b > a for a, b in zip(dots, dots[1:]))):
            return chain
    return None


chain_inputs = []
for scale in (1, 2**20, 2**26, 2**29, 2**30, 2**31, 2**32, 2**40, 2**52):
    for dx, dy in ((4, 0), (0, 4), (4, 4), (3, 1), (-4, 8)):
        base = [(0, 0), (dx, dy), (2 * dx, 2 * dy), (3 * dx, 3 * dy), (3 * dx - dy, 3 * dy + dx)]
        chain_inputs += [([(x * scale, y * scale) for x, y in base], 0, 3),
                         ([(x * scale + 1, y * scale - 1) for x, y in base], 0, 3)]
values = [0, 1, -1, 2, 4, 8, 2**31, 2**32, -(2**32), 2**33, 2**53, 2**53 + 2, 2**61, -(2**61), 2**62]
attempts = 0
special = 0
while attempts < 60_000 and special < 24:
    attempts += 1
    ring = [tuple(int(v) for v in rng.choice(np.array(values, dtype=object), 2)) for _ in range(5)]
    if len(set(ring)) < 5:
        continue
    results = [chain_variant(ring, 0, 3, c) for c in (wrap, int)]
    if results[0] != results[1]:
        chain_inputs.append((ring, 0, 3))
        special += 1
cases, wrong = [], {"python_integers": 0, "wrapped_then_number": 0, "double": 0}
with np.errstate(over="ignore"):
    for ring, start, end in chain_inputs:
        array = np.array([[float(x), float(y)] for x, y in ring])
        ring = [tuple(int(v) for v in row) for row in array]  # what rint().astype(int64) sees
        if max(abs(v) for point in ring for v in point) >= 2**63:
            continue
        result = vlg._straight_ring_chain(array, np.array([len(ring)], dtype=np.uint32), start, end, grid_mm=1.0)
        value = None if result is None else [int(v) for v in result]
        assert chain_variant(ring, start, end, wrap) == value
        wrong["python_integers"] += chain_variant(ring, start, end, int) != value
        wrong["double"] += chain_variant([(float(x), float(y)) for x, y in ring], start, end, float) != value

        def wrapped_number(v):
            return float(wrap(int(v)))
        wrong["wrapped_then_number"] += chain_variant(ring, start, end, wrapped_number) != value
        cases.append({"units": ints(sum((list(p) for p in ring), [])), "start": start, "end": end, "chain": value})
add_group("straight_chain", cases, wrong)

# ------------------------------------------------------------- cap_ears (:848)
def ear_case(units, faces, grid=1.0):
    array = np.array([[float(x), float(y)] for x, y in units]) * grid
    with np.errstate(over="ignore"):
        result = outcome(lambda: ints(vlg._expand_writer_degenerate_cap_faces(
            array, np.array(faces, dtype=np.int64), grid_mm=grid)))
    return {"units": ints(sum((list(p) for p in units), [])), "faces": ints(faces), "grid": grid, "result": result}


cases, wrong = [], {"number_comparison": 0, "wrapped_expected_area": 0, "no_wrap": 0}
ear_inputs = []
for bits in (10, 20, 26, 27, 28, 29, 30, 31):
    w = 2**bits
    ear_inputs.append([(0, 0), (1, 0), (w, 0), (1, w)])  # zero-area ear
    for offset in (2**36, 2**40):
        # The ear has a twice-area of 1 but is flat in float32. The middle point lies on the
        # inner or outer side, so the flip changes the total by 2 or by 0.
        for side in (-1, 1):
            ear_inputs.append([(0, offset), (1, offset), (w, offset + 1), (1, offset + side * w)])
for w, h in ((2**31, 2**31), (2**31 + 2**20, 2**31), (2**32, 2**31), (2**32, 2**30), (3 * 2**30, 2**32),
             (2**32, 2**32), (2**33, 2**31 + 1), (2**31, 2**32 - 2**10)):
    for middle in (1, 2**20, w // 2):
        ear_inputs.append([(0, 0), (middle, 0), (w, 0), (w // 4, h)])
for units in ear_inputs:
    faces = [(0, 1, 2), (0, 2, 3)]
    first, middle, second, opposite = units

    def twice(p, q, r):
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    def wrapped_abs(v):
        v = wrap(v)
        return v if v == I64_MIN else abs(v)

    old = [twice(first, second, opposite), twice(first, middle, second)]
    new = [twice(first, middle, opposite), twice(middle, second, opposite)]
    expected = sum(abs(wrap(v)) for v in old)  # Python integers
    total = wrap(sum(wrapped_abs(v) for v in new))  # int64
    truth = total == expected
    wrong["number_comparison"] += (sum(abs(float(wrap(v))) for v in new) == sum(abs(float(wrap(v))) for v in old)) != truth
    wrong["wrapped_expected_area"] += (total == wrap(expected)) != truth
    wrong["no_wrap"] += (sum(abs(v) for v in new) == sum(abs(v) for v in old)) != truth
    cases.append(ear_case(units, faces))
cases.append(ear_case([(0, 0), (1, 0), (2, 0)], [(0, 1, 1)]))
add_group("cap_ears", cases, wrong)

# ----------------------------------------------------- redundant_nodes (:1108)
def redundant_variant(ring, convert):
    output = list(ring)
    while len(output) > 3:
        keep = []
        for i, (x, y) in enumerate(output):
            px, py = output[i - 1]
            fx, fy = output[(i + 1) % len(output)]
            ix, iy, ox, oy = convert(x - px), convert(y - py), convert(fx - x), convert(fy - y)
            cross = convert(convert(ix * oy) - convert(iy * ox))
            between = convert(convert(ix * convert(x - fx)) + convert(iy * convert(y - fy))) <= 0
            if not (cross == 0 and between):
                keep.append((x, y))
        if len(keep) == len(output) or len(keep) < 3:
            break
        output = keep
    return output


ring_inputs = []
for scale in (1, 2**26, 2**30, 2**31, 2**32, 2**40, 2**52, 2**60):
    ring_inputs.append([(0, 0), (scale, 0), (2 * scale, 0), (2 * scale, scale), (2 * scale, 2 * scale), (0, 2 * scale)])
    ring_inputs.append([(0, 0), (scale, 1), (2 * scale, 2), (2 * scale + 1, scale), (1, scale)])
    ring_inputs.append([(-scale, -scale), (0, 0), (scale, scale), (0, scale), (-scale, scale)])
attempts = special = 0
while attempts < 60_000 and special < 24:
    attempts += 1
    ring = [tuple(int(v) for v in rng.choice(np.array(values, dtype=object), 2)) for _ in range(6)]
    if redundant_variant(ring, wrap) != redundant_variant(ring, int):
        ring_inputs.append(ring)
        special += 1
cases, wrong = [], {"python_integers": 0, "wrapped_then_number": 0, "double": 0}
with np.errstate(over="ignore"):
    for ring in ring_inputs:
        result = vlg._remove_redundant_ring_units(np.array(ring, dtype=np.int64))
        value = [tuple(int(v) for v in row) for row in result]
        assert redundant_variant(ring, wrap) == value
        wrong["python_integers"] += redundant_variant(ring, int) != value
        wrong["double"] += redundant_variant([(float(x), float(y)) for x, y in ring], float) != value
        wrong["wrapped_then_number"] += redundant_variant(ring, lambda v: float(wrap(int(v)))) != value
        cases.append({"units": ints(ring), "result": ints(value)})
add_group("redundant_nodes", cases, wrong)

# -------------------------------------- contact_nodes: Python integers, no wrap
def contact_variant(ring, contacts, convert):
    output = []
    for i, (sx, sy) in enumerate(ring):
        ex, ey = ring[(i + 1) % len(ring)]
        output.append((sx, sy))
        dx, dy = convert(ex - sx), convert(ey - sy)
        squared = convert(convert(dx * dx) + convert(dy * dy))
        inside = []
        for x, y in contacts:
            rx, ry = convert(x - sx), convert(y - sy)
            projection = convert(convert(rx * dx) + convert(ry * dy))
            if convert(convert(rx * dy) - convert(ry * dx)) == 0 and 0 < projection < squared:
                inside.append((projection, (x, y)))
        output.extend(point for _, point in sorted(inside))
    return output


contact_inputs = []
for k in (2**10, 2**26, 2**31, 2**32, 2**40, 2**53, 2**60):
    square = [(0, 0), (2 * k, 0), (2 * k, 2 * k), (0, 2 * k)]
    contact_inputs += [(square, [(k, 0), (2 * k, k), (k, k)]), (square, [(k, 1), (1, 0), (2 * k - 1, 0), (3 * k, 0)]),
                       ([(-k, -k), (k, k), (-k, k)], [(0, 0), (1, 1), (-1, -1), (1, 0), (k - 1, k - 1)]),
                       (square, [(0, 0), (2 * k, 0)])]
contact_inputs += [([(0, 0), (2**33, 0), (0, 2**33)], [(1, 2**31), (2**31, 2**32), (2**32, 0)]),
                   ([(I64_MIN, 0), (I64_MAX, 0), (0, I64_MAX)], [(0, 0), (1, 0), (-1, 0), (0, 1)]),
                   ([(I64_MIN, I64_MIN), (I64_MAX, I64_MAX), (I64_MIN, I64_MAX)], [(0, 0), (1, 1), (2**53 + 1, 2**53 + 1), (2**53, 2**53 + 1)]),
                   ([(0, 0), (2**53 + 1, 0), (0, 5)], [(2**53, 0), (2**53 - 1, 0)]),
                   ([(0, 0), (4, 4), (0, 4)], [])]
cases, wrong = [], {"wrapping_int64": 0, "wrapped_then_number": 0, "double": 0}
for ring, contacts in contact_inputs:
    result = vlg._ring_with_contact_nodes(np.array(ring, dtype=np.int64), set(contacts))
    value = [tuple(int(v) for v in row) for row in result]
    assert contact_variant(ring, contacts, int) == value
    wrong["wrapping_int64"] += contact_variant(ring, contacts, wrap) != value
    wrong["wrapped_then_number"] += contact_variant(ring, contacts, lambda v: float(wrap(int(v)))) != value
    wrong["double"] += contact_variant([(float(x), float(y)) for x, y in ring],
                                       [(float(x), float(y)) for x, y in contacts], float) != value
    cases.append({"ring": ints(ring), "contacts": ints(contacts) if contacts else [], "result": ints(value)})
add_group("contact_nodes", cases, wrong)

# ---------------------------------------------------------- extrude_direction
def direction_terms(vertices, faces):
    return creation._cross_2d(np.subtract(*vertices[faces[:10, :2].T]), np.subtract(*vertices[faces[:10, 1:].T]))


direction_inputs = []
for count in range(1, 13):
    direction_inputs.append(rng.uniform(-10, 10, (3 * count, 2)))
attempts = 0
while attempts < 400_000 and len(direction_inputs) < 44:  # 8-10 terms that nearly cancel
    attempts += 1
    count = int(rng.integers(8, 13))
    vertices = rng.uniform(-1, 1, (3 * count, 2)) * 2.0 ** rng.integers(-3, 4, (3 * count, 1))
    faces = np.arange(3 * count).reshape(-1, 3)
    terms = direction_terms(vertices, faces)
    # Move one point of the last counted triangle so that the sum is close to zero.
    last = 3 * (min(count, 10) - 1)
    a, b, c = vertices[last:last + 3]
    others = math.fsum(terms[:-1])
    base = a - b
    if abs(base[0]) < 1e-3:
        continue
    vertices[last + 2, 1] = b[1] - (-others + base[1] * (b[0] - c[0])) / base[0]
    terms = direction_terms(vertices, faces)
    if np.sign(terms.mean()) != np.sign(sequential(terms)):
        direction_inputs.append(vertices)
flat = np.array([(0, 0), (1, 0), (2, 0)], dtype=np.float64)
direction_inputs += [flat, np.concatenate((flat, np.array([(0, 0), (1, 0), (0, 1)]))),
                     np.array([(0, 0), (1, 0), (0, 1), (0, 0), (0, 1), (1, 0)], dtype=np.float64)]
cases, wrong = [], {"sequential": 0, "fsum": 0, "zero_mean_counts_as_positive": 0}
for index, vertices in enumerate(direction_inputs):
    faces = np.arange(len(vertices)).reshape(-1, 3)
    terms = direction_terms(vertices, faces)
    mean = terms.mean()
    for height in (1.0, -1.0):
        mesh = creation.extrude_triangulation(vertices, faces, height, process=False)
        flipped = bool(np.sign(mean) != np.sign(height))
        top = np.asarray(mesh.faces)[len(faces):2 * len(faces)] - len(vertices)
        assert np.array_equal(top, np.fliplr(faces) if flipped else faces)
        wrong["sequential"] += bool(np.sign(sequential(terms)) != np.sign(height)) != flipped
        wrong["fsum"] += bool(np.sign(math.fsum(terms)) != np.sign(height)) != flipped
        wrong["zero_mean_counts_as_positive"] += (mean == 0 and height > 0) and flipped
        cases.append({"vertices": [f64(v) for v in vertices.reshape(-1)], "height": height,
                      "terms": [f64(v) for v in terms], "mean": f64(mean), "flipped": flipped,
                      "faces": ints(mesh.faces)})
add_group("extrude_direction", cases, wrong)

# ------------------------------------------------------------- identity_checks
eye = np.eye(4)
identity_inputs = []
for limit in (1e-8, 1e-6):
    steps = [0.0, limit * 0.4, limit * 0.8, np.nextafter(limit, 0), limit, np.nextafter(limit, 1), limit * 1.5]
    for step in steps:
        for other in (0.0, -step, step):
            m = eye.copy(); m[0, 1] += step; m[1, 0] += other
            identity_inputs.append(m)
        identity_inputs += [eye + step, eye - step]
        m = eye.copy(); m[0, 3] = step
        identity_inputs.append(m)
        m = eye.copy(); m[:3, :3] += step
        identity_inputs.append(m)
identity_inputs += [eye + 0.25, eye - 1.0, eye + 1e3, eye * 1.0 - 0.0, np.where(eye == 0, -0.0, eye)]
points = np.array([(1.5, -2.25, 3.0), (-0.0, 0.0, -0.0), (1e6, -1e-6, 7.0)])
cases, wrong = [], {"largest_difference_for_allclose": 0, "max_minus_min_for_transform_points": 0}
for matrix in identity_inputs:
    difference = matrix - eye
    unchanged = trimesh_util.allclose(matrix, eye, 1e-8)
    rotation = not trimesh_util.allclose(matrix[:3, :3], np.eye(3), atol=1e-6)
    copied = bool(np.abs(difference).max() < 1e-8)
    wrong["largest_difference_for_allclose"] += copied != unchanged
    wrong["max_minus_min_for_transform_points"] += bool(np.ptp(difference) < 1e-8) != copied
    mesh = trimesh.Trimesh(points, [[0, 1, 2]], process=False)
    mesh.apply_transform(matrix)
    result = np.asarray(mesh.vertices)
    if unchanged or copied:
        assert result.tobytes() == points.tobytes()
    cases.append({"matrix": [f64(v) for v in matrix.reshape(-1)], "unchanged": bool(unchanged),
                  "has_rotation": bool(rotation), "points_copied": copied,
                  "faces": ints(mesh.faces)})
groups["identity_points"] = {"points": [f64(v) for v in points.reshape(-1)]}
add_group("identity_checks", cases, wrong)

# --------------------------------------------------------------- flips_winding
def cofactor(m) -> float:
    m = [[float(v) for v in row] for row in m]
    return (m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]))


def exact_det(m) -> Fraction:
    m = [[Fraction(float(v)) for v in row] for row in m]
    return (m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]))


det_inputs = []
for signs in ((1, 1, 1), (-1, 1, 1), (1, -1, 1), (-1, -1, -1), (0.0, 1, 1), (-0.0, 1, 1), (-0.0, -1, 1), (0.0, -1, 1)):
    det_inputs.append(np.diag(np.array(signs, dtype=np.float64)))
for permutation in ((0, 1, 2), (1, 0, 2), (2, 1, 0), (0, 2, 1), (1, 2, 0), (2, 0, 1)):
    det_inputs += [np.eye(3)[list(permutation)], -np.eye(3)[list(permutation)]]
det_inputs += [np.zeros((3, 3)), np.full((3, 3), -0.0), np.ones((3, 3)), -np.ones((3, 3)),
               np.arange(1.0, 10.0).reshape(3, 3), np.arange(1.0, 10.0).reshape(3, 3)[[1, 0, 2]],
               np.arange(0.1, 1.0, 0.1).reshape(3, 3), np.array([[1, 2, 3], [2, 4, 6], [1, 1, 1.0]]),
               np.array([[1e-20, 1, 0], [1, 1, 0], [0, 0, 1.0]])]
for scale in (5e-324, 1e-200, 1e-120, 1e-108, 1e-100, 1e-8, 1e8, 1e100, 1e102, 1e103, 1e150):
    det_inputs += [np.eye(3) * scale, np.diag([scale, scale, -scale]),
                   np.diag([scale, -1.0, 1 / scale if 1 / scale < 1e300 else 1e300])]
base = np.arange(1.0, 10.0).reshape(3, 3)
for row in range(3):
    for column in range(3):
        for direction in (-np.inf, np.inf):
            m = base.copy(); m[row, column] = np.nextafter(m[row, column], direction)
            det_inputs.append(m)
attempts = special = 0
while attempts < 200_000 and special < 40:  # nearly singular: LAPACK and the cofactor formula disagree
    attempts += 1
    m = rng.uniform(-1, 1, (3, 3))
    m[2] = m[0] * rng.uniform(-1, 1) + m[1] * rng.uniform(-1, 1)
    if bool(np.linalg.det(m) < 0.0) != (cofactor(m) < 0.0):
        det_inputs.append(m)
        special += 1
cases, wrong = [], {"cofactor": 0, "exact_determinant": 0, "tolerance_1e-12": 0}
for m in det_inputs:
    with np.errstate(all="ignore"):
        det = float(np.linalg.det(m))
        matrix = np.eye(4); matrix[:3, :3] = m
        flips = transformations.flips_winding(matrix)
        assert flips == bool(det < 0.0) == transformations.flips_winding(m)
    wrong["cofactor"] += (cofactor(m) < 0.0) != flips
    wrong["exact_determinant"] += (exact_det(m) < 0) != flips
    wrong["tolerance_1e-12"] += (det < -1e-12) != flips
    cases.append({"matrix": [f64(v) for v in m.reshape(-1)], "det": f64(det), "flips": flips,
                  "has_rotation": not trimesh_util.allclose(m, np.eye(3), atol=1e-6)})
add_group("flips_winding", cases, wrong)

# ------------------------------------------------ transform_points: np.dot (N)
def rotation(angle, axis):
    return transformations.rotation_matrix(angle, axis)


matrices = {
    "mirror_x": np.diag([-1.0, 1.0, 1.0, 1.0]), "mirror_y": np.diag([1.0, -1.0, 1.0, 1.0]),
    "translate": transformations.translation_matrix([0.1, -0.2, 0.3]),
    "scale": np.diag([0.1, 0.3, 0.7, 1.0]), "rotate_z": rotation(0.1, [0, 0, 1]),
    "rotate": rotation(1.234, [1, 2, 3]), "half_turn": rotation(math.pi, [0, 1, 0]),
    "cancel": transformations.translation_matrix([-1e6, 1e6, -1e6]) @ np.diag([1.1, 0.9, 1.3, 1.0]),
    "general": rng.uniform(-3, 3, (4, 4)), "tiny": np.diag([1e-150, 1e-150, 1e-150, 1.0]),
    "huge": np.diag([1e150, -1e150, 1e150, 1.0]), "singular": np.diag([1.0, 0.0, -0.0, 1.0]),
}
cases, wrong = [], {"plain_loop_bits": 0}
for name, matrix in matrices.items():
    for count in (1, 2, 3, 4, 5, 7, 8, 9, 16, 17, 33, 100):  # Accelerate can depend on the shape
        source = rng.uniform(-250, 250, (count, 3))
        if name == "cancel":
            source = np.array([1e6, 1e6, 1e6]) / np.array([1.1, -0.9, 1.3]) + rng.uniform(-1e-3, 1e-3, (count, 3))
        if count >= 3:
            source[0] = (0.0, -0.0, 0.0)
            source[1] = (-0.0, 0.0, -0.0)
        key = f"points_{name}_{count}"
        arrays[f"{key}_in"] = source.reshape(-1)
        result = transformations.transform_points(source, matrix)
        arrays[f"{key}_out"] = np.ascontiguousarray(result).reshape(-1)
        m = matrix
        plain = np.column_stack([source[:, 0] * m[r, 0] + source[:, 1] * m[r, 1] + source[:, 2] * m[r, 2] + m[r, 3]
                                 for r in range(3)])
        wrong["plain_loop_bits"] += plain.tobytes() != np.ascontiguousarray(result).tobytes()
        cases.append({"matrix": [f64(v) for v in matrix.reshape(-1)], "points": key})
add_group("transform_points", cases, wrong)

save_npz(OUT / "arrays.npz", **arrays, **pool.arrays("pool"))
save_json(OUT / "cases.json", {"rules": RULES, "groups": groups})
write_manifest(OUT, source="generated by tools/oracle/gen_vector_edges.py", license="AGPL-3.0-only",
               extra={"numpy": np.__version__, "trimesh": trimesh.__version__, "shapely": shapely.__version__,
                      "lumina_svg_core": lumina_svg_core.__version__, "platform": "macOS arm64 (Accelerate)"})
for name, group in groups.items():
    if "cases" in group:
        print(f"{name}: {len(group['cases'])} cases, told apart from {group['told_apart_from']}")
