# SPDX-License-Identifier: AGPL-3.0-only
"""References for how upstream gets grid units back from physical coordinates.

The cap checks in core/vector_layer_geometry.py do not use the integer units directly. They
use rint((units * grid) / grid), which can differ from the units at 2**51 and above. This
file, RULES and the references were committed before the web code was changed, and before any
of these inputs was given to it. There are no random cases. They add to gen_vector_edges.py
and gen_vector_limits.py, whose references stay as they are.
"""
from __future__ import annotations

import math
import struct
import warnings

import lumina_svg_core
import numpy as np
import shapely
from oracle_common import FIXTURES, array_digest, deterministic, save_json, write_manifest
from shapely.geometry import Polygon, box

import core.vector_layer_geometry as vlg
from core.svg_coordinate_domain import PRINT_GRID_KEY, project_print_regions

deterministic()
OUT = FIXTURES / "vector_grid"

RULES = {
    "exact": "Everything is E: units, areas, chains, faces, boundary edges, errors, vertex and face bytes and metadata.",
    "order": "units (exact float64) * grid, then / grid, then rint (half to even), then int64. Each float64 "
             "operation is rounded on its own, in that order. Shortening it to the units gives wrong results.",
    "where": "Triangulation, ring areas, the order of ring vertices and the output coordinates use the units "
             "(or units * grid). The ear repair, ring chains, boundary edges, coordinate aliases and cap areas use "
             "the units that were calculated back.",
    "grids": "The product gets every print grid from resolve_vector_writer_grid_mm, which returns a power of two. "
             "For these grids the calculation gives the same units in every case here. 0.0001 is the default policy "
             "and the smallest allowed grid, before rounding up to a power of two. 0.04 and 0.08 were requested. "
             "These three are only used when a caller passes them.",
    "kernel": "lumina-svg-core rejects coordinates above 2**52. That error is the expected result of those cases; "
              "they say nothing about the mesh code.",
    "told_apart_from": "How many cases have another result when the units are used directly (the same upstream "
                       "function with grid 1, where the grid does not change the result itself). 0 proves nothing.",
}

PRODUCT_GRIDS = sorted({vlg.resolve_vector_writer_grid_mm(float(size)) for size in (10, 60, 115.6, 256, 400, 1000)})
GRIDS = [*PRODUCT_GRIDS, 0.0001, 0.04, 0.08]
assert all(math.frexp(grid)[0] == 0.5 for grid in PRODUCT_GRIDS)


def f64(value) -> str:
    return "f64:" + struct.pack(">d", float(value)).hex()


def outcome(function):
    with warnings.catch_warnings(), np.errstate(all="ignore"):
        warnings.simplefilter("ignore")
        try:
            return {"value": function()}
        except Exception as error:  # noqa: BLE001 - errors are part of the reference
            return {"error": [type(error).__name__, str(error)]}


def flat(values) -> list[int]:
    return [int(v) for v in np.asarray(values).reshape(-1)]


groups: dict[str, dict] = {}


def add_group(name: str, items: list[dict], call, raw=None) -> None:
    """call(item, grid) is upstream's result. raw(item) is the result for the units themselves."""
    cases, wrong = [], 0
    for grid in GRIDS:
        for item in items:
            result = outcome(lambda: call(item, grid))
            if raw is not None:
                wrong += outcome(lambda: raw(item)) != result
            cases.append({"grid": f64(grid), **item, **result})
    groups[name] = {"cases": cases, "told_apart_from": {"units": wrong} if raw else {}}


# ---------------------------------------------------------------- units and dtypes
dtypes: set[tuple[str, str, str]] = set()
real_rint = np.rint


def seen_rint(values, *args, **kwargs):
    result = real_rint(values, *args, **kwargs)
    dtypes.add((np.asarray(values).dtype.str, result.dtype.str, result.astype(np.int64).dtype.str))
    return result


vlg.np.rint = seen_rint
LIMITS = [0, 1, 2, 3, 10, 999, 1000, 2**22 - 1, 2**22, 2**31 + 1, 2**50 + 1]
LIMITS += [2**51 + step for step in range(-9, 10)] + [2**51 + 2**50 + step for step in range(-4, 5)]
LIMITS += [2**52 + step for step in range(-9, 1)]
values = [*LIMITS, *(-v for v in LIMITS if v)]


def scaled(units, grid: float) -> np.ndarray:
    """vertices_2d as _extrude_indexed_run_group makes it."""
    vertices = np.asarray(units, dtype=np.int64).reshape(-1, 2).astype(np.float64)
    vertices *= float(grid)
    return vertices


def same_units(item, grid):
    """The units that upstream calculates back, through one of its own functions."""
    vertices = scaled([(v, -v) for v in item["units"]], grid)
    edges = np.repeat(np.arange(len(vertices)), 2).reshape(-1, 2)
    result = vlg._canonical_coordinate_edges(vertices, edges, grid_mm=grid).reshape(-1, 2, 2)[:, 0]
    assert np.array_equal(result[:, 0], -result[:, 1])
    if grid in PRODUCT_GRIDS:
        assert flat(result[:, 0]) == item["units"]
    changed = [v for v, r in zip(item["units"], flat(result[:, 0])) if v != r]
    assert all(abs(v) >= 2**51 for v in changed)
    return flat(result[:, 0])


add_group("units", [{"units": [v]} for v in values], same_units, lambda item: item["units"])

# -------------------------------------------------------------------- one function
# The units group above showed that 2**52 - 9, - 7 and - 5 change with some grids.
SIZES = [1000, 2**22, 2**51 - 1, 2**51 + 1, 2**52 - 9, 2**52 - 7, 2**52 - 5, 2**52 - 1, 2**52]
diagonals, triangles, neighbours = [], [], []
for size in SIZES:
    for sign in (1, -1):
        # Vertex 1 lies on the edge from vertex 0 to vertex 2. The edge is short, so nothing wraps.
        if size < 2**52:
            diagonals.append({"units": [sign * v for v in (size - 1, 0, size, 256, size + 1, 512, 0, 512)]})
        for last in (size, size - 1):
            triangles.append({"units": [sign * v for v in (0, 0, last, 1, last - 1, 3)]})
            # Vertices 0 and 1 are different units, but can become equal.
            neighbours.append({"units": [sign * v for v in (last, 0, last - 1, 0, 0, 0, 0, 512)]})

ENDS = np.array([4], dtype=np.uint32)
FAN = np.array([(0, 1, 3), (1, 2, 3)], dtype=np.int64)

add_group("triangle_area", triangles,
          lambda item, grid: str(int(vlg._integer_triangle_signed_twice_area(
              scaled(item["units"], grid), np.array([[0, 1, 2]]), grid_mm=grid)[0])),
          lambda item: str(int(vlg._integer_triangle_signed_twice_area(
              scaled(item["units"], 1.0), np.array([[0, 1, 2]]), grid_mm=1.0)[0])))


def chain(item, grid):
    result = vlg._straight_ring_chain(scaled(item["units"], grid), ENDS, 0, 2, grid_mm=grid)
    return None if result is None else flat(result)


add_group("straight_chain", diagonals, chain, lambda item: chain(item, 1.0))


def ears(item, grid):
    faces = np.array([(0, 1, 2), (0, 2, 3)], dtype=np.int64)
    return flat(vlg._expand_writer_degenerate_cap_faces(scaled(item["units"], grid), faces, grid_mm=grid))


add_group("cap_ears", diagonals, ears, lambda item: ears(item, 1.0))


def restored(item, grid):
    faces = np.array([(0, 2, 3)], dtype=np.int64)
    return flat(vlg._restore_noded_cap_boundary(scaled(item["units"], grid), faces, ENDS, grid_mm=grid))


add_group("restored_boundary", diagonals, restored, lambda item: restored(item, 1.0))


def cap(item, grid):
    """The check of a cap with its real expected area, as in _extrude_indexed_run_group."""
    units = np.array(item["units"], dtype=np.int64).reshape(-1, 2)
    area = vlg._indexed_polygon_area_mm2(vlg._IndexedPolygon(units, ()), grid_mm=grid)
    result = vlg._validate_cap_indices(scaled(units, grid), FAN.copy(), ENDS, expected_area_mm2=area, grid_mm=grid)
    return {"area": f64(area), "faces": flat(result.faces), "edges": flat(result.boundary_edges)}


# No raw comparison: the grid itself changes the area.
add_group("cap_check", [*diagonals, *neighbours], cap)


def fans(expected: int):
    def call(item, grid):
        faces = np.array([(0, 2, 3), (1, 2, 3)], dtype=np.int64)
        return flat(vlg._split_coincident_cap_fans(scaled(item["units"], grid), faces, grid_mm=grid,
                                                   expected_coordinate_alias_count=expected))
    return call


for count in (0, 1):
    add_group(f"cap_fans_{count}", neighbours, fans(count), lambda item, c=count: fans(c)(item, 1.0))

# ------------------------------------------------------------------- whole meshes
def describe(mesh):
    """All vertex bits (float64) and all faces (as uint32), like tests/fixtures/vector_mesh."""
    if mesh is None:
        return None
    vertices, faces = np.asarray(mesh.vertices, dtype=np.float64), np.asarray(mesh.faces)
    return {"vertex_count": len(vertices), "face_count": len(faces), "vertices": array_digest(vertices),
            "faces": array_digest(faces.astype(np.uint32)), "metadata": mesh.metadata["vector_layer_geometry"]}


def mesh(item, grid):
    shell, *holes = [np.array(ring, dtype=np.float64).reshape(-1, 2) for ring in item["rings"]]
    slab = {"geometry": Polygon(shell, holes), "height": 0.2, "z_offset": 0.0, PRINT_GRID_KEY: grid}
    return describe(vlg.build_vector_layered_volume(
        [slab], scale_mm_per_svg_unit=1.0, policy=vlg.VectorLayerGeometryPolicy(grid_mm=grid)))


shapes = []
for size in SIZES:
    half, quarter = size // 2, size // 4
    for sign in (1, -1):
        for name, rings in {
            "strip": [(0, 0, size - 1, 0, size - 1, 64, 0, 64)],
            "wedge": [(0, 0, size, 1, size - 1, 513)],
            "square": [(0, 0, size, 0, size, size, 0, size)],
            # The hole touches the middle of the sloping edge, which gets a collinear node there.
            "contact": [(0, 0, size - 1, 0, size + 1, 512, 0, 512), (size, 256, half, 300, quarter, 200)],
        }.items():
            if max(rings[0]) > 2**52:
                continue
            shapes.append({"shape": name, "size": size, "rings": [[sign * v for v in ring] for ring in rings]})
add_group("meshes", shapes, mesh)

# ---------------------------------------------------- projection, then the mesh
def projected(item, grid):
    value = float(item["coordinate"])
    shape = box(min(value, 0.0), 0.0, max(value, 0.0), 64.0)
    region = project_print_regions([shape], mm_per_unit=grid, grid_mm=grid)[0]
    rings = [flat(shapely.get_coordinates(ring)) for part in shapely.get_parts(region)
             for ring in (part.exterior, *part.interiors)]
    return {"rings": rings, "mesh": outcome(lambda: mesh({"rings": rings}, grid))}


add_group("projected", [{"coordinate": sign * v} for v in (1000, 2**51 - 1, 2**51 + 1, 2**52 - 9, 2**52 - 7, 2**52 - 5,
                                                           2**52 - 1, 2**52, 2**52 + 1, 2**53) for sign in (1, -1)], projected)
vlg.np.rint = real_rint
assert dtypes == {("<f8", "<f8", "<i8")}

save_json(OUT / "cases.json", {
    "rules": RULES, "product_grids": [f64(g) for g in PRODUCT_GRIDS],
    "dtypes": dict(zip(("rint_input", "rint_result", "units"), next(iter(dtypes)))), "groups": groups})
write_manifest(OUT, source="generated by tools/oracle/gen_vector_grid.py", license="AGPL-3.0-only",
               extra={"numpy": np.__version__, "shapely": shapely.__version__,
                      "lumina_svg_core": lumina_svg_core.__version__, "platform": "macOS arm64"})
print("product grids", PRODUCT_GRIDS, "dtypes", dtypes)
for name, group in groups.items():
    errors: dict[str, int] = {}
    for case in group["cases"]:
        key = case["error"][1] if "error" in case else "value"
        errors[key] = errors.get(key, 0) + 1
    print(name, len(group["cases"]), group["told_apart_from"], errors)
