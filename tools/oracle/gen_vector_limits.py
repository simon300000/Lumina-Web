# SPDX-License-Identifier: AGPL-3.0-only
"""More references for the planned vector mesh changes: trimesh's three identity checks, and
which coordinates can reach the int64 conversions. They add to gen_vector_edges.py, whose
references stay as they are. They were committed before the web code was changed, and before
any of these inputs was given to it. f64 values use the format of gen_vector_edges.py.
"""
from __future__ import annotations

import math
import struct
import warnings

import lumina_svg_core
import numpy as np
import shapely
import trimesh
from oracle_common import FIXTURES, array_digest, deterministic, save_json, write_manifest
from shapely.geometry import Polygon, box
from trimesh import transformations
from trimesh import util as trimesh_util

import core.vector_layer_geometry as vlg
from core.svg_coordinate_domain import PRINT_GRID_KEY, project_print_regions
from core.vector_large_format import TileGeometrySlicer

deterministic()
OUT = FIXTURES / "vector_limits"
rng = np.random.default_rng(20261207)

RULES = {
    "identity_order": [
        "1. apply_transform returns early, changing nothing, when max(matrix - I4) - min(matrix - I4) < 1e-8.",
        "2. Otherwise transform_points copies the points when max(abs(matrix - I4)) < 1e-8, else it uses np.dot.",
        "3. has_rotation is: not (max(M3 - I3) - min(M3 - I3) < 1e-6). Faces flip only if has_rotation and det(M3) < 0.",
    ],
    "identity_exact": "E: early return, copy or np.dot, has_rotation, flip, faces and errors. All limits are strict "
                      "(<) and absolute; there is no relative part. A NaN makes a check false, and so does inf - inf.",
    "identity_coordinates": "When nothing changes or points are copied, every bit is E, including -0. After np.dot, "
                            "finite coordinates use tolerances.json float64_math_functions (1e-12), NaN and each "
                            "infinity must be in the same place, and if both values are zero their signs must match. "
                            "None of these limits may decide a check or a flip.",
    "reach": "Without svg_print_grid_mm, coordinates are at most 2**22 grid units. With it, every product path starts "
             "from lumina-svg-core, which rejects NaN, infinity and anything above 2**52. Later steps only clip, "
             "combine on the same grid, or move a clipped tile to its origin. So rint().astype(int64) cannot leave "
             "int64 on these paths, but products of these coordinates can wrap, which changes results and errors. "
             "The errors in this group are E.",
    "outside_int64": "Not a requirement. A direct call with svg_print_grid_mm and coordinates of 2**63 or more does "
                     "reach the conversion, and the result depends on the platform. The stored values are from macOS "
                     "arm64, for information only. No product path makes this call. A damaged or edited desktop cache "
                     "is not covered: restore_records checks that cached coordinates are integers, not how large they "
                     "are. The web version does not read those caches.",
}


def f64(value) -> str:
    return "f64:" + struct.pack(">d", float(value)).hex()


def outcome(function):
    with warnings.catch_warnings(), np.errstate(all="ignore"):
        warnings.simplefilter("ignore")
        try:
            return {"value": function()}
        except Exception as error:  # noqa: BLE001 - errors are part of the reference
            return {"error": [type(error).__name__, str(error)]}


# ------------------------------------------------------------------- identity
EYE = np.eye(4)
POINTS = np.array([(1.5, -2.25, 3.0), (-0.0, 0.0, -0.0), (0.0, -0.0, 0.0), (1e6, -1e-6, 7.0), (0.1, 0.2, 0.3)])
FACES = np.array([(0, 1, 3), (2, 3, 4)])

matrices: dict[str, np.ndarray] = {
    "identity": EYE.copy(),
    "identity_negative_zeros": np.where(EYE == 0, -0.0, EYE),
    "minus_identity": -EYE,
    "all_plus_0.25": EYE + 0.25,
    "all_plus_1e3": EYE + 1e3,
    "zero": np.zeros((4, 4)),
    "negative_zero": np.full((4, 4), -0.0),
}


def put(name: str, entries: dict) -> None:
    m = EYE.copy()
    for (row, column), value in entries.items():
        m[row, column] = value
    matrices[name] = m


for limit in (1e-8, 1e-6):
    for step_name, step in (("half", limit / 2), ("0.6", limit * 0.6), ("below", np.nextafter(limit, 0)),
                            ("equal", limit), ("above", np.nextafter(limit, 1)), ("1.5", limit * 1.5),
                            ("2", limit * 2)):
        name = f"{limit:g}_{step_name}"
        for sign_name, s in (("plus", step), ("minus", -step)):
            # The step is exact, because these entries of I are zero.
            put(f"{name}_{sign_name}_rotation", {(0, 1): s})
            put(f"{name}_{sign_name}_translation", {(2, 3): s})
            put(f"{name}_{sign_name}_last_row", {(3, 0): s})
            put(f"{name}_{sign_name}_diagonal", {(1, 1): 1.0 + s})
        put(f"{name}_opposite", {(0, 1): step, (1, 0): -step})  # max - min is twice the largest difference
        put(f"{name}_rotation_and_translation", {(0, 1): step, (0, 3): -step})
        matrices[f"{name}_all_plus"] = EYE + step
        matrices[f"{name}_all_minus"] = EYE - step
        shifted = EYE.copy(); shifted[:3, :3] += step
        matrices[f"{name}_3x3_plus"] = shifted
        mirrored = np.diag([-1.0, 1.0, 1.0, 1.0]); mirrored[0, 1] = step
        matrices[f"{name}_mirror"] = mirrored
put("relative_1e-5", {(0, 0): 1 + 9e-6})  # np.allclose would accept these
put("relative_1e-6", {(0, 0): 1 + 9e-7, (1, 1): 1 - 9e-7})
for bad_name, bad in (("nan", math.nan), ("inf", math.inf), ("-inf", -math.inf)):
    for place, where in (("diagonal", (0, 0)), ("rotation", (0, 1)), ("translation", (0, 3)), ("last_row", (3, 1)),
                         ("corner", (3, 3))):
        put(f"{bad_name}_{place}", {where: bad})
    matrices[f"{bad_name}_all"] = np.full((4, 4), bad)
    put(f"{bad_name}_mirror", {(0, 0): -1.0, (0, 3): bad})
put("inf_and_minus_inf", {(0, 1): math.inf, (1, 0): -math.inf})
put("inf_twice", {(0, 1): math.inf, (1, 0): math.inf})
for name, diagonal in (("mirror_x", (-1, 1, 1, 1)), ("mirror_negative_zero", (-1, -0.0, 1, 1)),
                       ("flat_zero", (1, 0.0, 1, 1)), ("flat_negative_zero", (1, -0.0, 1, 1)),
                       ("half_turn", (-1, -1, 1, 1)), ("point_mirror", (-1, -1, -1, 1)),
                       ("subnormal", (5e-324, 1, 1, 1)), ("largest", (1.7976931348623157e308, 1, 1, 1))):
    matrices[name] = np.diag(np.array(diagonal, dtype=np.float64))

used: list[str] = []
real_transform_points = transformations.transform_points


def seen_transform_points(points, matrix, translate=True):
    used.append("transform_points")
    return real_transform_points(points, matrix, translate)


real_flips = transformations.flips_winding


def seen_flips(matrix):
    result = real_flips(matrix)
    used.append("flips" if result else "keeps")
    return result


identity_cases = []
wrong = dict.fromkeys(("early_return_by_largest_difference", "copy_by_max_minus_min", "rotation_by_largest_difference",
                       "rotation_by_1e-8", "less_or_equal", "relative_tolerance", "nan_counts_as_identity"), 0)
transformations.transform_points = seen_transform_points
transformations.flips_winding = seen_flips
for name, matrix in matrices.items():
    with np.errstate(all="ignore"):
        d4, d3 = matrix - EYE, (matrix - EYE)[:3, :3]
        early = bool(trimesh_util.allclose(matrix, EYE, 1e-8))
        copied = bool(np.abs(d4).max() < 1e-8)
        has_rotation = not trimesh_util.allclose(matrix[:3, :3], np.eye(3), atol=1e-6)
        span4, span3, largest4, largest3 = np.ptp(d4), np.ptp(d3), np.abs(d4).max(), np.abs(d3).max()

    def run():
        used.clear()
        mesh = trimesh.Trimesh(POINTS.copy(), FACES.copy(), process=False)
        mesh.apply_transform(matrix)
        return {"vertices": [f64(v) for v in np.asarray(mesh.vertices).reshape(-1)],
                "faces": [int(v) for v in np.asarray(mesh.faces).reshape(-1)]}

    result = outcome(run)
    # The recorded calls must agree with the rules above.
    assert ("transform_points" in used) == (not early), name
    assert ("flips" in used or "keeps" in used) == (not early and has_rotation), name
    flipped = "flips" in used
    if "value" in result:
        assert (result["value"]["faces"] == np.fliplr(FACES).reshape(-1).tolist()) == flipped, name
        unchanged = result["value"]["vertices"] == [f64(v) for v in POINTS.reshape(-1)]
        assert unchanged or not (early or copied), name

    wrong["early_return_by_largest_difference"] += bool(largest4 < 1e-8) != early
    wrong["copy_by_max_minus_min"] += not early and bool(span4 < 1e-8) != copied
    wrong["rotation_by_largest_difference"] += (not bool(largest3 < 1e-6)) != has_rotation
    wrong["rotation_by_1e-8"] += (not bool(span3 < 1e-8)) != has_rotation
    wrong["less_or_equal"] += (bool(span4 <= 1e-8) != early or bool(largest4 <= 1e-8) != copied
                               or (not bool(span3 <= 1e-6)) != has_rotation)
    with np.errstate(all="ignore"):
        wrong["relative_tolerance"] += (bool(np.allclose(matrix, EYE, atol=1e-8)) != early
                                        or (not np.allclose(matrix[:3, :3], np.eye(3), atol=1e-6)) != has_rotation)
    wrong["nan_counts_as_identity"] += (not bool(span4 >= 1e-8)) != early
    identity_cases.append({"name": name, "matrix": [f64(v) for v in matrix.reshape(-1)], "early_return": early,
                           "points_copied": copied, "has_rotation": has_rotation, "flipped": flipped, **result})
transformations.transform_points = real_transform_points
transformations.flips_winding = real_flips
shapes = [{"shape": list(np.shape(m)), **outcome(lambda: trimesh.Trimesh(
    POINTS, FACES, process=False).apply_transform(m) and None)} for m in (np.eye(3), np.ones(16), np.ones((4, 5)))]
identity_empty = {str(len(p)): outcome(lambda: np.asarray(real_transform_points(p, EYE * 2)).shape[0])
                  for p in (np.empty((0, 3)), POINTS[:1])}

# ---------------------------------------------------------------------- reach
rint_peak: list[float] = []
real_rint = np.rint


def seen_rint(values, *args, **kwargs):
    result = real_rint(values, *args, **kwargs)
    if np.size(result):
        rint_peak.append(float(np.max(np.abs(result))))
    return result


def describe(mesh):
    """All vertex bits (float64) and all faces (as uint32), like tests/fixtures/vector_mesh."""
    if mesh is None:
        return None
    vertices, faces = np.asarray(mesh.vertices, dtype=np.float64), np.asarray(mesh.faces)
    return {"vertex_count": len(vertices), "face_count": len(faces), "vertices": array_digest(vertices),
            "faces": array_digest(faces.astype(np.uint32)), "metadata": mesh.metadata["vector_layer_geometry"]}


def build(geometry, grid=None, scale=1.0):
    slab = {"geometry": geometry, "height": 0.2, "z_offset": 0.0, **({PRINT_GRID_KEY: grid} if grid else {})}
    policy = vlg.VectorLayerGeometryPolicy(grid_mm=grid) if grid else None
    rint_peak.clear()
    with np.errstate(all="ignore"):
        result = outcome(lambda: describe(
            vlg.build_vector_layered_volume([slab], scale_mm_per_svg_unit=scale, policy=policy)))
    return {**result, "largest_rint": f64(max(rint_peak)) if rint_peak else None}


reach: dict = {}
vlg.np.rint = seen_rint

# Grid: largest coordinate / resolved grid, next to every power of two in the float32 range.
ratios = []
for exponent in range(-30, 128):
    for value in (2.0**exponent, np.nextafter(2.0**exponent, 0), np.nextafter(2.0**exponent, np.inf),
                  2.0**exponent * (1 - 2.0**-25), 2.0**exponent * 1.999):
        grid = vlg.resolve_vector_writer_grid_mm(float(value))
        ratios.append(float(value) / grid)
        assert math.frexp(grid)[0] == 0.5
reach["largest_coordinate_over_grid"] = f64(max(ratios))
assert max(ratios) <= 2**22

reach["without_key"] = [
    {"size": f64(size), "scale": f64(scale), **build(box(0, 0, size, size), scale=scale)}
    for size, scale in [(float(2**k), 1.0) for k in (0, 10, 22, 31, 52, 53, 62, 63, 64, 70, 100)]
    + [(1e38, 1.0), (1e39, 1.0), (1e200, 1e200), (1e200, 1e-190), (1e-30, 1.0)]]
for case in reach["without_key"]:
    if case["largest_rint"]:
        assert struct.unpack(">d", bytes.fromhex(case["largest_rint"][4:]))[0] <= 2**22

reach["with_key"] = []
for exponent in (20, 26, 30, 31, 32, 33, 40, 52):
    size = float(2**exponent)
    for name, shape in {
        "square": box(0, 0, size, size), "centred": box(-size, -size, size, size),
        "strip": box(0, 0, size, 1), "triangle": Polygon([(0, 0), (size, 1), (1, size)]),
        "hole": Polygon([(0, 0), (size, 0), (size, size), (0, size)],
                        [[(size / 4, size / 4), (size / 2, size / 4), (size / 4, size / 2)]]),
    }.items():
        reach["with_key"].append({"exponent": exponent, "shape": name,
                                  "rings": [[f64(v) for v in np.asarray(r.coords).reshape(-1)]
                                            for r in (shape.exterior, *shape.interiors)], **build(shape, 1.0)})

reach["not_finite"] = []
for name, bad in (("nan", math.nan), ("inf", math.inf), ("-inf", -math.inf)):
    for place in ("x", "y"):
        point = (bad, 4.0) if place == "x" else (4.0, bad)
        shape = Polygon([(0, 0), (4, 0), point, (0, 4)])
        with np.errstate(all="ignore"):
            projection = outcome(lambda: len(project_print_regions([shape], mm_per_unit=1.0, grid_mm=1.0)))
        item = {"value": name, "place": place, "without_key": build(shape), "with_key": build(shape, 1.0),
                "projection": projection}
        assert item["without_key"]["largest_rint"] is None and item["with_key"]["largest_rint"] is None
        assert all("error" in item[k] for k in ("without_key", "with_key", "projection"))
        reach["not_finite"].append(item)

limit = 2.0**52
reach["kernel_limit"] = []
for value in (limit, float(np.nextafter(limit, np.inf)), -limit, float(-np.nextafter(limit, np.inf)),
              2.0**62, 2.0**63, 1e300):
    shape = box(min(value, 0.0), 0, max(value, 0.0), 5)
    for owned in (True, False):
        result = outcome(lambda: [f64(v) for v in project_print_regions(
            [shape], mm_per_unit=1.0, grid_mm=1.0, resolve_ownership=owned)[0].bounds])
        assert ("value" in result) == (abs(value) <= limit)
        reach["kernel_limit"].append({"coordinate": f64(value), "resolve_ownership": owned, **result})

# Overlay on the integer grid must stay inside the input bounds, also at the limit.
reach["overlay"] = {"checked": 0}
for index in range(160):
    size = [2**22, 2**31, 2**40, 2**52][index % 4]
    shapes_in = []
    for _ in range(2):
        ring = rng.integers(-size, size + 1, (3, 2)).astype(np.float64)
        shape = shapely.set_precision(Polygon(ring), 1.0)
        if shape.is_valid and not shape.is_empty:
            shapes_in.append(shape)
    if len(shapes_in) != 2:
        continue
    low = np.min([s.bounds[:2] for s in shapes_in], axis=0)
    high = np.max([s.bounds[2:] for s in shapes_in], axis=0)
    for operation in (shapely.intersection, shapely.difference, shapely.union):
        result = operation(*shapes_in, grid_size=1.0)
        xy = shapely.get_coordinates(result)
        if len(xy):
            assert np.all(xy >= low) and np.all(xy <= high) and np.array_equal(xy, np.rint(xy))
            reach["overlay"]["checked"] += 1

# Tiles are clipped before they are moved, so they cannot become larger than the tile.
reach["tiles"] = []
for x0, y0, width, height in [(0, 0, 2**20, 2**20), (2**50, 2**49, 2**21, 2**20), (2**52 - 2**20, 0, 2**20, 2**20),
                              (-2**52, -2**52, 2**20, 2**19)]:
    source = shapely.set_precision(box(max(x0 - 5, -2**52), max(y0 - 5, -2**52),
                                       min(x0 + width + 5, 2**52), min(y0 + height + 5, 2**52)), 1.0)
    tile = TileGeometrySlicer(box(x0, y0, x0 + width, y0 + height), xoff=-x0, yoff=-y0).slice_geometry(source)
    assert tile.bounds[0] >= 0 and tile.bounds[1] >= 0 and tile.bounds[2] <= width and tile.bounds[3] <= height
    reach["tiles"].append({"tile": [x0, y0, width, height], "bounds": [f64(v) for v in tile.bounds]})

with np.errstate(all="ignore"):
    reach["outside_int64_macos_arm64_only"] = {
        "with_key": [{"size": f64(2.0**k), **build(box(0, 0, 2.0**k, 2.0**k), 1.0)} for k in (62, 63, 64, 70)],
        "cast": [[f64(v), str(int(np.array([v]).astype(np.int64)[0]))]
                 for v in (2.0**63, -2.0**63, 1e30, -1e30, math.nan, math.inf, -math.inf)]}
vlg.np.rint = real_rint

save_json(OUT / "cases.json", {
    "rules": RULES,
    "identity": {"points": [f64(v) for v in POINTS.reshape(-1)], "faces": FACES.reshape(-1).tolist(),
                 "cases": identity_cases, "wrong_shapes": shapes, "transform_points_counts": identity_empty,
                 "told_apart_from": {k: int(v) for k, v in wrong.items()}},
    "reach": reach})
write_manifest(OUT, source="generated by tools/oracle/gen_vector_limits.py", license="AGPL-3.0-only",
               extra={"numpy": np.__version__, "trimesh": trimesh.__version__, "shapely": shapely.__version__,
                      "lumina_svg_core": lumina_svg_core.__version__, "platform": "macOS arm64 (Accelerate)"})
print("identity:", len(identity_cases), "cases, errors:", sum("error" in c for c in identity_cases),
      "early:", sum(c["early_return"] for c in identity_cases),
      "copied only:", sum(c["points_copied"] and not c["early_return"] for c in identity_cases),
      "flipped:", sum(c["flipped"] for c in identity_cases))
print("told apart from", wrong)
print("wrong shapes", shapes, identity_empty)
print("largest coordinate / grid", max(ratios), "of", 2**22, "| overlay results checked", reach["overlay"]["checked"])
for case in reach["with_key"]:
    if "error" in case:
        print("with key 2**%d %s: %s" % (case["exponent"], case["shape"], case["error"][1]))
print("with key meshes:", sum("value" in c for c in reach["with_key"]), "of", len(reach["with_key"]))
