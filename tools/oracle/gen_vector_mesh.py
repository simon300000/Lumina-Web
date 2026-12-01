# SPDX-License-Identifier: AGPL-3.0-only
"""References for web/src/core/vector_layer_geometry.ts and web/src/lib/trimesh_ops.ts.
Meshes are stored as digests and invariants. Inputs are generated here, apart from the
two WKT files in upstream/tests/fixtures/svg_regression."""
from __future__ import annotations

import math

import numpy as np
import shapely
import trimesh
from oracle_common import FIXTURES, UPSTREAM, array_digest, deterministic, save_json, save_npz, write_manifest
from shapely.geometry import GeometryCollection, LineString, MultiPolygon, Polygon, box

import core.vector_layer_geometry as vlg
from core.svg_coordinate_domain import PRINT_GRID_KEY, project_print_regions
from core.vector_mesh_spill import transform_layered_mesh
from geos_common import Pool

deterministic()
OUT = FIXTURES / "vector_mesh"
rng = np.random.default_rng(20261204)
pool = Pool()


def describe(mesh) -> dict | None:
    if mesh is None:
        return None
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces)
    assert faces.min() >= 0 and faces.max() < 2**32
    return {
        "vertex_count": len(vertices), "face_count": len(faces),
        "vertices": array_digest(vertices + 0.0), "faces": array_digest(faces.astype(np.uint32)),
        "sorted_vertices": array_digest(np.unique(vertices + 0.0, axis=0)),
        "watertight": bool(mesh.is_watertight), "winding": bool(mesh.is_winding_consistent),
        "volume": float(mesh.volume), "area": float(mesh.area),
        "metadata": mesh.metadata.get("vector_layer_geometry"),
    }


def attempt(function) -> dict:
    try:
        return {"mesh": describe(function())}
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        return {"error": [type(error).__name__, str(error)]}


def star(cx, cy, radius, n, jitter=0.5, start=0.0):
    angles = np.sort(rng.uniform(0, 2 * math.pi, n)) + start
    radii = radius * (1 - jitter * rng.random(n))
    return np.column_stack((cx + radii * np.cos(angles), cy + radii * np.sin(angles)))


def slab(geometry, height=0.2, z=0.0, **extra):
    return {"geometry": geometry, "height": height, "z_offset": z, **extra}


square = [(0, 0), (10, 0), (10, 10), (0, 10)]
wkt = UPSTREAM / "tests/fixtures/svg_regression"
touching = shapely.from_wkt((wkt / "touching_holes_cap.wkt").read_text())
contact = shapely.from_wkt((wkt / "lum_20260811_002_ring_contact.wkt").read_text())
tiles = [box(x * 3.3, y * 2.7, (x + 1) * 3.3, (y + 1) * 2.7) for x in range(3) for y in range(3)]

CASES: dict[str, tuple] = {
    "box": ([slab(box(0, 0, 4, 3))], 1.0, None),
    "hole": ([slab(Polygon([(0, 0), (20, 0), (20, 20), (0, 20)], [[(5, 5), (15, 5), (15, 15), (5, 15)]]), 0.2, 0.4)], 1.0, None),
    "scaled": ([slab(box(10, 20, 30, 50))], 0.1, None),
    "folded_runs": ([slab(box(0, 0, 4, 3), 0.08, 0.08), slab(box(0, 0, 4, 3), 0.08, 0.0), slab(box(0, 0, 4, 3), 0.08, 0.4)], 1.0, None),
    "fragments": ([slab(box(0, 0, 2, 2)), slab(box(2, 0, 4, 2))], 1.0, None),
    "remote_island": ([slab(MultiPolygon([box(0, 0, 200, 200), box(210, 0, 215, 5)]))], 1.0, None),
    "corner_contact": ([slab(box(0, 0, 1, 1), 1.0), slab(box(1, 1, 2, 2), 1.8)], 1.0, None),
    "corner_contact_multi": ([slab(MultiPolygon([box(0, 0, 1, 1), box(1, 1, 2, 2)]))], 1.0, None),
    "island_in_hole": ([slab(MultiPolygon([Polygon([(0, 0), (9, 0), (9, 9), (0, 9)], [[(1, 1), (8, 1), (8, 8), (1, 8)]]), box(3, 3, 5, 5)]))], 1.0, None),
    "hole_touches_shell": ([slab(Polygon(square, [[(0, 5), (5, 3), (5, 7)]]))], 1.0, None),
    "holes_touch": ([slab(Polygon(square, [[(2, 2), (5, 5), (2, 8)], [(8, 2), (8, 8), (5, 5)]]))], 1.0, None),
    "hole_two_contacts": ([slab(Polygon(square, [[(0, 5), (5, 0), (6, 6)]]))], 1.0, None),
    "touching_holes_wkt": ([slab(touching, 0.08, 0.4)], 1.0, None),
    "touching_holes_wkt_integer": ([slab(touching, 0.08, 0.4, **{PRINT_GRID_KEY: 1.0})], 1.0, 1.0),
    "ring_contact_wkt": ([slab(contact, 0.08)], 1.0, None),
    "collinear": ([slab(Polygon([(0, 0), (1, 0), (2, 0), (3, 1e-4), (10, 0), (10, 10), (5, 10), (0, 10), (0, 5)]))], 1.0, None),
    "one_grid_strip": ([slab(box(0, 0, 100, 2.0**-13))], 1.0, None),
    "thin_triangle": ([slab(Polygon([(148.0096, 226.9274), (147.9777, 226.8888), (147.9664, 226.8751)]))], 1.0, None),
    "invalid_bowtie": ([slab(Polygon([(0, 0), (4, 4), (4, 0), (0, 4)]))], 1.0, None),
    "collection_residue": ([slab(GeometryCollection([box(0, 0, 5, 5), LineString([(0, 0), (9, 9)]), Polygon([(6, 6), (7, 7), (6, 6)])]))], 1.0, None),
    "subgrid_island": ([slab(MultiPolygon([box(0, 0, 10, 10), Polygon([(11, 5), (11.00001, 5), (11, 5.00001)])]))], 1.0, None),
    "only_subgrid": ([slab(box(0, 0, 1e-6, 1e-6))], 1.0, None),
    "negative_coordinates": ([slab(Polygon(star(-50, -80, 30, 25)))], 1.0, None),
    "large_model": ([slab(Polygon(star(0, 0, 9000, 60)))], 1.0, None),
    "coarse_policy": ([slab(Polygon(star(0, 0, 30, 25)))], 1.0, 0.25),
    "rounded_z": ([slab(box(0, 0, 1, 1), 0.1 + 0.2, 1 / 1024), slab(box(0, 0, 1, 1), 0.08, 0.1 + 0.2 + 1 / 1024)], 1.0, None),
    "collapsed_z": ([slab(box(0, 0, 1, 1), 1e-8, 1000.0)], 1.0, None),
    "integer": ([slab(box(0, 0, 40, 30), 0.2, 0.1, **{PRINT_GRID_KEY: 2.0**-13})], 1.0, 2.0**-13),
    "integer_contact": ([slab(Polygon([(0, 0), (8, 0), (8, 8), (0, 8)], [[(0, 4), (3, 2), (3, 6)]]), **{PRINT_GRID_KEY: 0.5})], 1.0, 0.5),
    "integer_one_wide": ([slab(box(-7, 3, 90000, 4), **{PRINT_GRID_KEY: 2.0**-13})], 1.0, 2.0**-13),
    "integer_huge": ([slab(Polygon([(0, 0), (2**31, 1), (2**31 + 5, 2**30), (3, 2**30 - 7)]), **{PRINT_GRID_KEY: 1.0})], 1.0, 1.0),
    "mixed": ([slab(box(0, 0, 4, 4), **{PRINT_GRID_KEY: 2.0**-13}), slab(box(8, 8, 9, 9), 0.4)], 1.0, 2.0**-13),
    "mixed_grids": ([slab(box(0, 0, 4, 4), **{PRINT_GRID_KEY: 0.3}), slab(box(8, 8, 9, 9))], 1.0, 0.3),
    "wrong_grid": ([slab(box(0, 0, 4, 4), **{PRINT_GRID_KEY: 0.5})], 1.0, 1.0),
    "not_integer": ([slab(box(0, 0, 4.5, 4), **{PRINT_GRID_KEY: 1.0})], 1.0, 1.0),
    "integer_interval": ([slab(box(0, 0, 4, 4), 0.0, **{PRINT_GRID_KEY: 1.0})], 1.0, 1.0),
    "empty": ([slab(Polygon()), slab(box(0, 0, 1, 1), 0.0), slab(None)], 1.0, None),
    "bad_scale": ([slab(box(0, 0, 1, 1))], 0.0, None),
    "bad_height": ([slab(box(0, 0, 1, 1), "bad")], 1.0, None),
    "text_height": ([slab(box(0, 0, 1, 1), "0.25")], 1.0, None),
    "infinite_height": ([slab(box(0, 0, 1, 1), math.inf)], 1.0, None),
    "nan_text_height": ([slab(box(0, 0, 1, 1), "nan")], 1.0, None),
    "line_only": ([slab(LineString([(0, 0), (1, 1)]))], 1.0, None),
    "nothing": ([], 1.0, None),
}
for i in range(30):  # no holes: earcut
    CASES[f"star{i}"] = ([slab(Polygon(star(0, 0, rng.uniform(1, 100), int(rng.integers(3, 120)))))], 1.0, None)
for i in range(30):  # separate holes: constrained Delaunay
    holes = [star(x, y, 2.5, int(rng.integers(4, 12))) for x, y in ((-8, -8), (8, -8), (-8, 8), (8, 8), (0, 0))]
    shell = star(0, 0, 40, 40, 0.1) if i % 2 else np.array([(-20, -20), (20, -20), (20, 20), (-20, 20)])
    CASES[f"holed{i}"] = ([slab(Polygon(shell, holes))], 1.0, None)
made = 0
while made < 60:  # small integer rings with many contacts and collinear points
    cells = rng.integers(0, 2, (7, 7))
    geometry = shapely.union_all([box(x, y, x + 1, y + 1) for x, y in zip(*np.nonzero(cells))])
    diamonds = [Polygon([(x, y - 1), (x + 1, y), (x, y + 1), (x - 1, y)]) for x, y in rng.integers(1, 7, (6, 2))]
    geometry = shapely.difference(box(0, 0, 8, 8), shapely.union_all(diamonds)) if made % 2 else geometry
    geometry = shapely.transform(geometry, lambda xy: xy * 2)  # diamond crossings become integers
    if geometry.is_empty:
        continue
    grid = {PRINT_GRID_KEY: 1.0} if made % 3 else {}
    CASES[f"lattice{made}"] = ([slab(geometry, **grid)], 1.0, 1.0 if grid else None)
    made += 1

cases = []
for name, (slabs, scale, grid) in CASES.items():
    policy = vlg.VectorLayerGeometryPolicy(grid_mm=grid) if grid is not None else None
    case = {"name": name, "scale": scale, "grid": grid, "slabs": [
        {**{k: (str(v) if isinstance(v, float) and not math.isfinite(v) else v) for k, v in s.items()},
         "geometry": pool.add(s["geometry"])} for s in slabs]}
    case |= attempt(lambda: vlg.build_vector_layered_volume(slabs, scale_mm_per_svg_unit=scale, policy=policy))
    cases.append(case)

# The whole chain: source regions -> print projection -> one mesh per material.
CHAIN = {
    "tiles": (tiles, 2.0**-13),
    "tiles_coarse": (tiles, 0.5),
    "overlap": ([box(0, 0, 4, 4), box(2, 0, 6, 4)], 2.0**-13),
    "frame_island": ([Polygon([(0, 0), (20, 0), (20, 20), (0, 20)], [[(4, 4), (16, 4), (16, 16), (4, 16)]]), box(8, 8, 12, 12)], 2.0**-13),
    "contacts": ([MultiPolygon([box(0, 0, 5, 5), box(5, 5, 10, 10)]), box(5, 0, 10, 5)], 1.0),
    "contact_hole": ([Polygon([(0, 0), (8, 0), (8, 8), (0, 8)], [[(0, 4), (3, 2), (3, 6)]]), Polygon([(0, 4), (3, 2), (3, 6)])], 1.0),
    "one_wide": ([box(-12, -7, -11, -4), box(-11, -7, 5, -6)], 1.0),
    "stars": ([Polygon(star(*rng.uniform(-8, 8, 2), rng.uniform(2, 8), int(rng.integers(5, 25)))) for _ in range(8)], 2.0**-10),
}
chain = []
for name, (regions, grid) in CHAIN.items():
    projected = project_print_regions(regions, mm_per_unit=1.0, grid_mm=grid)
    policy = vlg.VectorLayerGeometryPolicy(grid_mm=grid)
    materials = []
    for i, geometry in enumerate(projected):
        slabs = [slab(geometry, 0.08, 0.08 * i, **{PRINT_GRID_KEY: grid})]
        materials.append({
            "area_mm2": float(geometry.area) * grid**2, "holes": sum(len(p.interiors) for p in shapely.get_parts(geometry)),
            **attempt(lambda: vlg.build_vector_layered_volume(slabs, scale_mm_per_svg_unit=1.0, policy=policy)),
        })
    chain.append({"name": name, "grid": grid, "input": [pool.add(g) for g in regions],
                  "projected": [pool.add(g) for g in projected], "materials": materials})

# Ear repair on given triangles (the second set is from the upstream unit tests).
repairs = []
REPAIRS = [
    ([(0, 0), (1, 0), (2, 0), (2, 1), (0, 1)], [(0, 1, 2), (0, 2, 4), (2, 3, 4)], 1.0),
    ([(462519, 209568), (462442, 209645), (462201, 209886), (462153, 209934), (461034, 208843)],
     [(1, 2, 3), (0, 1, 3), (0, 3, 4)], 1.0),
    ([(816468, 368506), (816497, 368531), (819780, 371812), (817579, 369615)], [(0, 1, 2), (0, 2, 3)], 0.0001),
    ([(0, 0), (2000000, 1999999), (1999999, 1999998)], [(0, 1, 2)], 2.0**-13),
    ([(0, 0), (1, 0), (2, 0)], [(0, 1, 2)], 1.0),
    ([(0, 0), (1, 0), (2, 0), (9, 9), (9, 8), (8, 9)], [(0, 1, 2), (3, 4, 5)], 1.0),
    ([(0, 0), (1, 0), (2, 0)], [(0, 1, 1)], 1.0),
]
for units, faces, grid in REPAIRS:
    item = {"units": np.array(units).reshape(-1).tolist(), "faces": np.array(faces).reshape(-1).tolist(), "grid": grid}
    try:
        item["result"] = vlg._expand_writer_degenerate_cap_faces(
            np.array(units, dtype=np.float64) * grid, np.array(faces), grid_mm=grid).reshape(-1).tolist()
    except ValueError as error:
        item["error"] = str(error)
    repairs.append(item)

grids = []
for maximum, minimum in [(0.0, 1e-4), (1.0, 1e-4), (200.0, 1e-4), (230.0, 1e-4), (256.0, 1e-4), (1024.0, 1e-4),
                         (10000.0, 1e-4), (1.0, 0.25), (1.0, 0.3), (0.0, 1e-300), (1e39, 1e-4), (-1.0, 1e-4), (1.0, 0.0)]:
    try:
        value = vlg.resolve_vector_writer_grid_mm(maximum, minimum_mm=minimum)
    except ValueError as error:
        value = str(error)
    grids.append([maximum, minimum, value])
snaps = [[c, g, vlg.snap_vector_writer_coordinate_mm(c, grid_mm=g)]
         for c in (-1.5, -0.5, 0.0, 0.5, 1.5, 1.23456) for g in (1.0, 0.1, 2.0**-13)]

# ------------------------------------------------------------- trimesh helpers
extrusions = []
shapes = [box(0, 0, 3, 2), Polygon(square, [[(2, 2), (4, 2), (4, 4), (2, 4)]]), Polygon(square[::-1]),
          *[Polygon(star(0, 0, 20, n)) for n in (5, 30, 120)], touching, Polygon(square, [[(0, 5), (5, 3), (5, 7)]]), Polygon()]
for geometry in shapes:
    for height in (1.5, -0.5, 1e-9):
        extrusions.append({"geometry": pool.add(geometry), "height": height, **attempt(
            lambda: trimesh.creation.extrude_polygon(geometry, height, engine="earcut"))})

soup_vertices = (rng.integers(0, 4, (60, 3)) + rng.choice([0.0, 4e-9, -4e-9, 1e-7], (60, 3))).astype(np.float64)
soup_faces = rng.integers(0, 55, (80, 3))
soup_faces[40:60] = soup_faces[:20][:, [2, 0, 1]]
soup = trimesh.Trimesh(vertices=soup_vertices, faces=soup_faces, process=False)
merged = soup.copy(); merged.merge_vertices()
unique = soup.copy(); unique.update_faces(unique.unique_faces())
used = soup.copy(); used.update_faces(np.arange(80) % 7 == 0); used.remove_unreferenced_vertices()
matrix = [[0.0, -2.0, 0.0, 1.0], [1.0, 0.0, 0.5, 2.0], [0.0, 0.0, -3.0, 3.0], [0.0, 0.0, 0.0, 1.0]]
moved = soup.copy(); moved.apply_transform(matrix)
shifted = soup.copy(); shifted.apply_translation([1.5, -2.0, 0.25])
joined = trimesh.util.concatenate([soup, merged])
reflected = vlg.build_vector_layered_volume([slab(box(0, 0, 4, 3))], scale_mm_per_svg_unit=1.0)
transform_layered_mesh(reflected, np.diag([1.0, -1.0, 1.0, 1.0]))
helpers = {name: describe(mesh) for name, mesh in {
    "soup": soup, "merged": merged, "unique": unique, "used": used, "moved": moved, "shifted": shifted,
    "joined": joined, "reflected": reflected}.items()}

save_npz(OUT / "geometry.npz", **pool.arrays("pool"), soup_vertices=soup_vertices.reshape(-1),
         soup_faces=soup_faces.astype(np.uint32).reshape(-1))
save_json(OUT / "cases.json", {
    "cases": cases, "chain": chain, "repairs": repairs, "grids": grids, "snaps": snaps,
    "extrusions": extrusions, "helpers": helpers, "matrix": np.array(matrix).reshape(-1).tolist()})
write_manifest(OUT, source="generated by tools/oracle/gen_vector_mesh.py; two WKT inputs are from "
               "upstream/tests/fixtures/svg_regression", license="AGPL-3.0-only",
               extra={"shapely": shapely.__version__, "trimesh": trimesh.__version__})
for group in (cases, extrusions):
    for case in group:
        if "error" in case:
            print(case.get("name", "extrude"), case["error"])
open_meshes = [c["name"] for c in cases if c.get("mesh") and not c["mesh"]["watertight"]]
print(len(cases), "cases;", sum(bool(c.get("mesh")) for c in cases), "meshes; not watertight:", open_meshes)
