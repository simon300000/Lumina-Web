# SPDX-License-Identifier: AGPL-3.0-only
"""manifold3d 3.5.5 references for web/src/wasm/manifold.ts.

Covers the calls of upstream core/model_surface/{assembly,validation}.py: Manifold(Mesh64),
CrossSection(contours, EvenOdd).extrude(height), base - cutter.transform(mat3x4), status(),
is_empty(), to_mesh64(), and trimesh 5.2.2 boolean.union(parts, engine="manifold"), which
builds float32 Mesh objects and joins them with reduce_cascade(a + b) before to_mesh().
volume(), genus() and len(decompose()) are recorded for the tests.

All inputs are generated here. Vertex and face orders of generated models are shuffled with a
fixed seed so that the mesh constructor has real work to do.
"""
from __future__ import annotations

import math

import manifold3d as m3d
import numpy as np
import trimesh
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
from trimesh.iteration import reduce_cascade

deterministic()
OUT = FIXTURES / "manifold"
rng = np.random.default_rng(20261202)
ORIGIN = np.array([100.123456789, 20.987654321, 3.000000123])

cases: list[dict] = []
arrays: dict[str, np.ndarray] = {}


def summary(solid: m3d.Manifold) -> dict:
    return {
        "status": solid.status().name,
        "is_empty": bool(solid.is_empty()),
        "genus": int(solid.genus()),
        "components": len(solid.decompose()),
        "volume": float(solid.volume()),
    }


def record64(name: str, solid: m3d.Manifold, case: dict) -> None:
    case["expected"] = summary(solid)
    mesh = solid.to_mesh64()
    vertices = np.asarray(mesh.vert_properties)
    assert vertices.dtype == np.float64 and (vertices.size == 0 or vertices.shape[1] == 3)
    faces = np.asarray(mesh.tri_verts)
    assert faces.size == 0 or int(faces.max()) < 2**32
    arrays[f"{name}_verts"] = vertices.reshape(-1, 3)
    arrays[f"{name}_tris"] = faces.reshape(-1, 3).astype(np.uint32)
    cases.append(case)


def mesh64_input(name: str, vertices: np.ndarray, faces: np.ndarray) -> m3d.Manifold:
    arrays[f"{name}_in_verts"] = np.asarray(vertices, dtype=np.float64)
    arrays[f"{name}_in_tris"] = np.asarray(faces, dtype=np.uint32)
    return m3d.Manifold(m3d.Mesh64(
        np.asarray(vertices, dtype=np.float64),
        np.asarray(faces, dtype=np.uint64),
    ))


def contours_input(name: str, contours: list[np.ndarray]) -> m3d.Manifold:
    arrays[f"{name}_contour_points"] = np.concatenate(contours).astype(np.float64)
    arrays[f"{name}_contour_ends"] = np.cumsum([len(c) for c in contours]).astype(np.uint32)
    return m3d.CrossSection(contours, m3d.FillRule.EvenOdd)


def shuffled(vertices: np.ndarray, faces: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    order = rng.permutation(len(vertices))
    inverse = np.empty_like(order)
    inverse[order] = np.arange(len(order))
    faces = inverse[faces][rng.permutation(len(faces))]
    # Rotate the corners of each face without changing its orientation.
    shift = rng.integers(0, 3, len(faces))
    faces = np.stack([np.roll(face, s) for face, s in zip(faces, shift)])
    return vertices[order], faces


def as_arrays(solid: m3d.Manifold) -> tuple[np.ndarray, np.ndarray]:
    mesh = solid.to_mesh64()
    return np.asarray(mesh.vert_properties)[:, :3].copy(), np.asarray(mesh.tri_verts).astype(np.int64)


def ring(points) -> np.ndarray:
    return np.asarray(points, dtype=np.float64)


def star(cx: float, cy: float, outer: float, inner: float, n: int, phase: float = 0.1) -> np.ndarray:
    angles = phase + np.arange(2 * n) * math.pi / n
    radii = np.where(np.arange(2 * n) % 2 == 0, outer, inner)
    return np.column_stack((cx + radii * np.cos(angles), cy + radii * np.sin(angles)))


def transform(angle_deg: float, translate) -> np.ndarray:
    """A 4x4 rotation about z plus translation; assembly.py passes transform[:3, :]."""
    a = math.radians(angle_deg)
    matrix = np.eye(4)
    matrix[:2, :2] = [[math.cos(a), -math.sin(a)], [math.sin(a), math.cos(a)]]
    matrix[:3, 3] = translate
    return matrix


# 1. Cube with a near-coincident vertex (Mesh64 keeps it; float32 would merge it).
corners = np.array([[x, y, z] for x, y, z in [
    (0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)]], dtype=float)
cube_vertices = np.vstack([ORIGIN + corners * 50.0, ORIGIN + [1e-6, 0, 0]])
cube_faces = np.array([[0, 2, 8], [8, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 8, 4], [8, 5, 4], [8, 1, 5],
                       [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]])
record64("near_vertex_cube", mesh64_input("near_vertex_cube", cube_vertices, cube_faces),
         {"name": "near_vertex_cube", "op": "mesh64"})

# 2. Plate with a tiny through hole (genus 1) and an inner cavity (second shell).
plate = m3d.Manifold.cube([30.0, 20.0, 10.0])
tiny_hole = m3d.Manifold.cylinder(14.0, 0.05, 0.05, 12).translate([15.0, 10.0, -2.0])
cavity = m3d.Manifold.cube([5.0, 4.0, 3.0]).translate([4.0, 4.0, 3.0])
model = (plate - tiny_hole - cavity).translate(list(ORIGIN))
model_vertices, model_faces = shuffled(*as_arrays(model))
record64("hole_cavity", mesh64_input("hole_cavity", model_vertices, model_faces),
         {"name": "hole_cavity", "op": "mesh64"})

# 3. EvenOdd extrusion: star outline, square hole, island inside the hole, degenerate ring.
extrude_contours = [
    star(0.0, 0.0, 12.5, 7.25, 7),
    ring([[-3.1, -2.9], [3.3, -2.9], [3.3, 3.05], [-3.1, 3.05]]),
    ring([[-1.0, -0.75], [1.25, -0.75], [0.1, 1.6]]),
    ring([[20.0, 0.0], [21.0, 0.0], [22.0, 0.0]]),
]
record64("extrude_even_odd",
         contours_input("extrude_even_odd", extrude_contours).extrude(2.375),
         {"name": "extrude_even_odd", "op": "extrude", "height": 2.375})

# 4. Pocket like assembly.py: base - prism.transform(T[:3, :]) on the hole/cavity model.
depth = 1.2
epsilon = min(0.02, max(0.002, depth * 0.05))
pocket_contours = [
    ring([[-6.0, -3.5], [6.5, -3.5], [6.5, 4.0], [-6.0, 4.0]]),
    ring([[-1.5, -1.0], [1.75, -1.0], [1.75, 1.25], [-1.5, 1.25]]),
]
pocket_transform = transform(23.5, ORIGIN + [16.25, 9.5, 10.0 - (depth + epsilon)])
arrays["pocket_transform"] = pocket_transform[:3, :]
base = mesh64_input("pocket", model_vertices, model_faces)
cutter = contours_input("pocket", pocket_contours).extrude(depth + epsilon * 2.0)
record64("pocket", base - cutter.transform(pocket_transform[:3, :]),
         {"name": "pocket", "op": "difference", "height": depth + epsilon * 2.0})

# 5. A pocket that removes everything: empty result, NoError.
small = ORIGIN + corners * 2.0
box_faces = np.array([[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
                      [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]])
arrays["empty_transform"] = transform(0.0, ORIGIN + [-1.0, -1.0, -1.0])[:3, :]
base = mesh64_input("empty", small, box_faces)
cutter = contours_input("empty", [ring([[0.0, 0.0], [5.0, 0.0], [5.0, 5.0], [0.0, 5.0]])]).extrude(5.0)
record64("empty", base - cutter.transform(arrays["empty_transform"]),
         {"name": "empty", "op": "difference", "height": 5.0})

# 6. Invalid inputs: open box, index out of range, non-finite vertex.
record64("open_box", mesh64_input("open_box", small, box_faces[:-1]), {"name": "open_box", "op": "mesh64"})
bad_index = box_faces.copy()
bad_index[5, 1] = 8
record64("index_out_of_range", mesh64_input("index_out_of_range", small, bad_index),
         {"name": "index_out_of_range", "op": "mesh64"})
nan_vertices = small.copy()
nan_vertices[3, 2] = np.nan
record64("nan_vertex", mesh64_input("nan_vertex", nan_vertices, box_faces), {"name": "nan_vertex", "op": "mesh64"})

# 7. trimesh.boolean.union(parts, engine="manifold") as in validation.py.
parts = [
    trimesh.creation.box(extents=[10.0, 10.0, 10.0]),
    trimesh.creation.box(extents=[6.0, 7.0, 8.0], transform=trimesh.transformations.translation_matrix([5, 3, 2])),
    trimesh.creation.icosphere(subdivisions=2, radius=3.0),
    trimesh.creation.cylinder(radius=1.5, height=9.0, sections=16),
    trimesh.creation.box(extents=[2.5, 3.5, 4.5]),
]
parts[2].apply_translation([20.25, 0.5, 0.0])
parts[3].apply_translation([22.0, 0.75, 2.0])
parts[4].apply_translation([-30.0, 1.0, 0.0])
for part in parts:
    part.vertices = part.vertices.astype(np.float32).astype(np.float64)
    assert part.is_volume
result = trimesh.boolean.union(parts, engine="manifold")
# The same steps with the solid kept, for status/genus/volume.
solids = [m3d.Manifold(mesh=m3d.Mesh(vert_properties=np.array(p.vertices, dtype=np.float32),
                                     tri_verts=np.array(p.faces, dtype=np.uint32))) for p in parts]
union = reduce_cascade(lambda a, b: a + b, solids)
union_mesh = union.to_mesh()
assert np.array_equal(np.asarray(union_mesh.vert_properties, dtype=np.float64), result.vertices)
assert np.array_equal(np.asarray(union_mesh.tri_verts), result.faces)
for i, part in enumerate(parts):
    arrays[f"union_part{i}_verts"] = np.array(part.vertices, dtype=np.float32)
    arrays[f"union_part{i}_tris"] = np.array(part.faces, dtype=np.uint32)
arrays["union_verts"] = np.asarray(union_mesh.vert_properties, dtype=np.float32).reshape(-1, 3)
arrays["union_tris"] = np.asarray(union_mesh.tri_verts, dtype=np.uint32).reshape(-1, 3)
cases.append({"name": "union", "op": "union", "parts": len(parts), "expected": summary(union)})

save_npz(OUT / "manifold.npz", **arrays)
save_json(OUT / "manifold.json", cases)
write_manifest(OUT, source="generated by tools/oracle/gen_manifold.py", license="AGPL-3.0-only",
               extra={"manifold3d": m3d.__version__ if hasattr(m3d, "__version__") else "3.5.5",
                      "trimesh": trimesh.__version__})
for case in cases:
    print(case["name"], case["expected"])
