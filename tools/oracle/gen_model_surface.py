# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/model_surface/{loader,cleanup,validation,selection,footprint,serialization}.py
from upstream at e31d78c8 (trimesh 5.2.2, shapely 2.2.0, manifold3d 3.5.5).

Run: tools/oracle/run.sh python tools/oracle/gen_model_surface.py
Writes tests/fixtures/model_surface/core/:
- models/: synthetic STL (binary, ASCII) and OBJ files, written here from generated solids;
- core.json: loader summaries, selections, candidates (with footprints), validation and export
  preparation results, serialization cases and errors;
- core.npz: the loaded vertices, faces, face normals and face map of every model, and the points and pairs
  of cKDTree.query_pairs.

Solids from booleans are summarised for level N: volume, watertight, is_volume, bounds, face
components, cavities (face components with negative volume) and the Manifold genus.
Error texts that contain the scratch path use "{path}" instead.
"""
from __future__ import annotations

import dataclasses
import math
import struct

import manifold3d as m3d
import numpy as np
import trimesh
from scipy.spatial import cKDTree

from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()
OUT = FIXTURES / "model_surface" / "core"
MODELS = OUT / "models"
WORK = DATA / "tmp" / "model_surface_core"

from core.model_surface.cleanup import analyze_closed_shells  # noqa: E402
from core.model_surface.footprint import build_surface_footprint, grouped_surface_candidate  # noqa: E402
from core.model_surface.loader import load_model_surface_mesh  # noqa: E402
from core.model_surface.selection import (  # noqa: E402
    face_index_from_surface_candidate_id,
    list_planar_surface_candidates,
    select_planar_component,
    surface_candidate_id,
)
from core.model_surface.serialization import (  # noqa: E402
    surface_footprint_from_payload,
    surface_placement_from_payload,
)
from core.model_surface.validation import (  # noqa: E402
    _retriangulate_collinear_faces,
    prepare_model_surface_mesh_for_boolean,
    prepare_surface_base_for_export,
    validate_model_surface_mesh_for_boolean,
)

rng = np.random.default_rng(20261202)
arrays: dict[str, np.ndarray] = {}


def outcome(function):
    try:
        return {"value": function()}
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        return {"error": [type(error).__name__, str(error).replace(str(WORK), "{path}")]}


# ---------------------------------------------------------------------------------------------
# Solids (vertices float64, faces int, outward winding)

def box(lo, hi):
    x0, y0, z0 = lo
    x1, y1, z1 = hi
    vertices = np.array([
        [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
        [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ], dtype=np.float64)
    faces = np.array([
        [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
        [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
        [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
    ], dtype=np.int64)
    return vertices, faces


def from_manifold(solid):
    mesh = solid.to_mesh64()
    return np.asarray(mesh.vert_properties)[:, :3].copy(), np.asarray(mesh.tri_verts).astype(np.int64)


def manifold_of(vertices, faces):
    # Writable copies: read-only TrackedArray views are rejected by the binding.
    return m3d.Manifold(m3d.Mesh64(np.array(vertices, np.float64), np.array(faces, np.uint64)))


def frame_with_hole():
    outer = np.array([[0.1, 0.2], [40.3, 0.2], [40.3, 30.7], [0.1, 30.7]])
    hole = np.array([[10.0, 10.0], [10.0, 20.0], [25.0, 20.0], [25.0, 10.0]])
    solid = m3d.CrossSection([outer, hole], m3d.FillRule.EvenOdd).extrude(5.25)
    return from_manifold(solid.translate((1.000000123, -2.5, 0.3)))


def stepped_block():
    a = manifold_of(*box((0, 0, 0), (30, 20, 4)))
    b = manifold_of(*box((0, 0, 0), (12, 20, 9.5)))
    return from_manifold(a + b)


def cylinder():
    solid = m3d.Manifold.cylinder(6.0, 11.0, 11.0, 24).translate((3.3, 4.4, 0.0))
    return from_manifold(solid)


def shuffled(vertices, faces):
    order = rng.permutation(len(vertices))
    inverse = np.empty_like(order)
    inverse[order] = np.arange(len(order))
    faces = inverse[faces][rng.permutation(len(faces))]
    shift = rng.integers(0, 3, len(faces))
    faces = np.stack([np.roll(face, s) for face, s in zip(faces, shift)])
    return vertices[order], faces


def face_normals(vertices, faces):
    tri = vertices[faces]
    cross = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    norm = np.linalg.norm(cross, axis=1)
    norm[norm == 0] = 1
    return cross / norm[:, None]


# ---------------------------------------------------------------------------------------------
# Writers

def stl_binary(vertices, faces, normals=None, header=b"lumina web test"):
    tri = np.asarray(vertices, np.float32)[faces]
    if normals is None:
        normals = face_normals(np.asarray(vertices, np.float64), faces)
    out = bytearray(header.ljust(80, b" ")[:80])
    out += struct.pack("<I", len(faces))
    for index in range(len(faces)):
        out += np.asarray(normals[index], "<f4").tobytes()
        out += np.asarray(tri[index], "<f4").tobytes()
        out += struct.pack("<H", 0)
    return bytes(out)


def stl_ascii_solid(name, vertices, faces):
    lines = [f"solid {name}"]
    normals = face_normals(vertices, faces)
    for face, normal in zip(faces, normals):
        lines.append("  facet normal {!r} {!r} {!r}".format(*map(float, normal)))
        lines.append("    outer loop")
        for vertex in vertices[face]:
            lines.append("      vertex {!r} {!r} {!r}".format(*map(float, vertex)))
        lines.append("    endloop")
        lines.append("  endfacet")
    lines.append(f"endsolid {name}")
    return "\n".join(lines) + "\n"


def obj_text(vertices, faces, *, extra_head="", face_format=None):
    lines = [extra_head] if extra_head else []
    lines += ["v {!r} {!r} {!r}".format(*map(float, v)) for v in vertices]
    for face in faces:
        if face_format is None:
            lines.append("f " + " ".join(str(int(i) + 1) for i in face))
        else:
            lines.append(face_format(face))
    return "\n".join(lines) + "\n"


def box_quads_obj():
    v, _ = box((-5.5, -2.25, 1.0), (7.75, 3.5, 4.125))
    quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]
    lines = ["# quads", "o boxy"]
    lines += ["v {!r} {!r} {!r}".format(*map(float, p)) for p in v]
    lines += ["f " + " ".join(str(i + 1) for i in q) for q in quads]
    return "\n".join(lines) + "\n"


def box_uv_normals_obj():
    v, f = box((0.0, 0.0, 0.0), (10.0, 8.0, 6.0))
    lines = ["mtllib missing.mtl", "o textured"]
    lines += ["v {!r} {!r} {!r}".format(*map(float, p)) for p in v]
    lines += ["vt 0 0", "vt 1 0", "vt 1 1", "vt 0 1"]
    normals = face_normals(v, f)
    unique_normals = []
    for n in normals:
        key = tuple(np.round(n, 6))
        if key not in unique_normals:
            unique_normals.append(key)
    lines += ["vn {!r} {!r} {!r}".format(*map(float, n)) for n in unique_normals]
    lines.append("usemtl paint")
    for index, face in enumerate(f):
        n = unique_normals.index(tuple(np.round(normals[index], 6))) + 1
        uv = [1, 2, 3] if index % 2 == 0 else [1, 3, 4]
        lines.append("f " + " ".join(f"{vi + 1}/{t}/{n}" for vi, t in zip(face, uv)))
    return "\n".join(lines) + "\n"


def two_material_obj():
    v1, f1 = box((0, 0, 0), (10, 10, 3))
    v2, f2 = box((20, 0, 0), (26, 4, 2.5))
    v = np.vstack([v1, v2])
    f2 = f2 + len(v1)
    lines = ["v {!r} {!r} {!r}".format(*map(float, p)) for p in v]
    lines.append("usemtl red")
    lines += ["f " + " ".join(str(i + 1) for i in face) for face in f1[:6]]
    lines.append("usemtl blue")
    lines += ["f " + " ".join(str(i + 1) for i in face) for face in f2]
    lines.append("usemtl red")
    lines += ["f " + " ".join(str(i + 1) for i in face) for face in f1[6:]]
    return "\n".join(lines) + "\n"


def negative_index_obj():
    v, f = box((1.5, 1.5, 1.5), (4.0, 9.0, 2.0))
    lines = ["v {!r} {!r} {!r}".format(*map(float, p)) for p in v]
    lines += ["f " + " ".join(str(int(i) - len(v)) for i in face) for face in f]
    return "\n".join(lines) + "\n"


def mixed_polygon_obj():
    # A hexagonal prism: hexagon caps (fallback fan triangulation), quad sides and one triangle.
    angles = [math.radians(30 + 60 * i) for i in range(6)]
    bottom = [(10 * math.cos(a), 10 * math.sin(a), 0.0) for a in angles]
    top = [(x, y, 4.0) for x, y, _ in bottom]
    lines = ["v {!r} {!r} {!r}".format(*p) for p in [*bottom, *top]]
    lines.append("f " + " ".join(str(i) for i in [6, 5, 4, 3, 2, 1]))
    lines.append("f " + " ".join(str(i) for i in [7, 8, 9, 10, 11, 12]))
    for i in range(6):
        j = (i + 1) % 6
        if i == 0:
            lines.append(f"f {i + 1} {j + 1} {j + 7}")
            lines.append(f"f {i + 1} {j + 7} {i + 7}")
        else:
            lines.append(f"f {i + 1} {j + 1} {j + 7} {i + 7}")
    return "\n".join(lines) + "\n"


def degenerate_seam():
    """A watertight cube whose top edge carries a midpoint and a zero-area triangle."""
    v, _ = box((0.0, 0.0, 0.0), (10.0, 10.0, 10.0))
    m = np.array([[5.0, 0.0, 10.0]])
    v = np.vstack([v, m])  # index 8 = midpoint of edge 4-5
    faces = np.array([
        [0, 2, 1], [0, 3, 2],
        [4, 8, 6], [8, 5, 6], [4, 6, 7],      # top, edge 4-5 split at 8
        [0, 1, 5], [0, 5, 4],                  # front keeps edge 5-4
        [8, 4, 5],                             # zero-area triangle on the edge
        [1, 2, 6], [1, 6, 5],
        [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
    ], dtype=np.int64)
    return v, faces


def cracked_box(offset, *, spread=False):
    """A box whose top has its own corners, moved by `offset`; with `spread`, every top face has."""
    v, f = box((0.0, 0.0, 0.0), (20.0, 14.0, 6.0))
    top = f[2:4]
    if not spread:
        moved = v[4:] + np.array([offset, 0.0, 0.0])
        faces = f.copy()
        faces[2:4] += 4
        return np.vstack([v, moved]), faces
    vertices, faces = [*v], [*f[:2]]
    for number, face in enumerate(top):
        base = len(vertices)
        shift = np.array([[offset, 0, 0], [0, -offset, 0]])[number]
        vertices += [p + shift for p in v[face]]
        faces.append(np.array([base, base + 1, base + 2]))
    return np.array(vertices), np.vstack([faces, f[4:]])


def open_sheets(gap):
    """Two opposite squares closer than the weld tolerance: welding would make a flat closed shell."""
    a = np.array([[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]], dtype=np.float64)
    v = np.vstack([a, a + [0, 0, gap]])
    return v, np.array([[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7]], dtype=np.int64)


def with_degenerate_faces():
    v, f = box((0.0, 0.0, 0.0), (12.0, 9.0, 5.0))
    v = np.vstack([v, [[6.0, 4.5, 5.0]]])
    return v, np.vstack([[[0, 0, 1]], f[:3], [[8, 8, 8]], f[3:9], [[1, 2, 2]], f[9:]]).astype(np.int64)


def joined(*parts):
    vertices, faces, offset = [], [], 0
    for v, f in parts:
        vertices.append(v)
        faces.append(f + offset)
        offset += len(v)
    return np.vstack(vertices), np.vstack(faces)


def flipped(vertices, faces, which):
    faces = faces.copy()
    faces[which] = faces[which][:, ::-1]
    return vertices, faces


def wavy_plate(count, amplitude, size=30.0):
    """A closed plate with a curved top."""
    grid = np.linspace(0.0, size, count)
    xx, yy = np.meshgrid(grid, grid, indexing="ij")
    top = np.stack([xx, yy, 5.0 + amplitude * np.sin(xx * 0.31) * np.cos(yy * 0.23)], axis=-1).reshape(-1, 3)
    bottom = np.stack([xx, yy, np.zeros_like(xx)], axis=-1).reshape(-1, 3)
    n = count * count
    at = lambda i, j: i * count + j  # noqa: E731
    faces = []
    for i in range(count - 1):
        for j in range(count - 1):
            a, b, c, d = at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)
            faces += [[a, b, c], [a, c, d], [a + n, c + n, b + n], [a + n, d + n, c + n]]
    last = count - 1
    ring = [at(i, 0) for i in range(last)] + [at(last, j) for j in range(last)]
    ring += [at(i, last) for i in range(last, 0, -1)] + [at(0, j) for j in range(last, 0, -1)]
    for a, b in zip(ring, ring[1:] + ring[:1]):
        faces += [[a + n, b + n, b], [a + n, b, a]]
    return np.vstack([top, bottom]), np.array(faces, dtype=np.int64)


def plate_with_small_hole():
    outer = np.array([[0.0, 0.0], [20.0, 0.0], [20.0, 12.0], [0.0, 12.0]])
    hole = np.array([[10.0, 6.0], [10.0, 6.07], [10.07, 6.07], [10.07, 6.0]])
    return from_manifold(m3d.CrossSection([outer, hole], m3d.FillRule.EvenOdd).extrude(3.0))


def syntax_obj():
    v, f = box((0.0, 0.0, 0.0), (8.0, 7.0, 6.0))
    lines = ["\ufeff# comment \u00e9", "o part", "s off"]
    lines += [f"v\t{float(p[0])!r}  {float(p[1])!r} {float(p[2])!r} 0.5 0.5 0.5 # colour" for p in v[:7]]
    lines += ["v 0.0 \\", "7.0 6.0", "vn 0 0 1", "vt 0 0", "f 1 2", "x"]
    lines += [f"f {a + 1}/1 {b + 1}//1 {c + 1}/1/1" for a, b, c in f[:6]]
    lines += ["g second", "usemtl other"]
    lines += [" f " + " ".join(str(int(i) - 8) for i in face) for face in f[6:]]
    return "\r\n".join(lines)


# ---------------------------------------------------------------------------------------------
# Metrics for level N

def solid_metrics(mesh):
    parts = mesh.split(only_watertight=False)
    try:
        solid = manifold_of(mesh.vertices, mesh.faces)
        genus = int(solid.genus()) if solid.status() == m3d.Error.NoError else None
        status = solid.status().name
    except Exception:  # noqa: BLE001
        genus, status = None, "error"
    return {
        "volume": float(mesh.volume),
        "is_watertight": bool(mesh.is_watertight),
        "is_volume": bool(mesh.is_volume),
        "bounds": np.asarray(mesh.bounds, dtype=np.float64).reshape(-1).tolist(),
        "components": len(parts),
        "cavities": int(sum(1 for part in parts if part.volume < 0)),
        "genus": genus,
        "manifold_status": status,
        "metadata": {k: v for k, v in mesh.metadata.items() if isinstance(v, (str, int, float, bool))},
    }


def footprint_dict(footprint):
    return dataclasses.asdict(footprint)


# ---------------------------------------------------------------------------------------------

def write_models():
    WORK.mkdir(parents=True, exist_ok=True)
    MODELS.mkdir(parents=True, exist_ok=True)
    files: dict[str, bytes] = {}

    cube_v, cube_f = box((-3.1, 2.2, 0.7), (21.9, 17.2, 8.45))
    v, f = shuffled(cube_v, cube_f)
    files["cube_binary.stl"] = stl_binary(v, f)
    files["cube_zero_normals.stl"] = stl_binary(v, f, normals=np.zeros((len(f), 3)))
    files["cube_wrong_normals.stl"] = stl_binary(v, f, normals=np.tile([0.0, 0.6, 0.8], (len(f), 1)))
    files["cube_ascii.stl"] = stl_ascii_solid("Cube Part", cube_v, cube_f).encode()

    frame_v, frame_f = frame_with_hole()
    files["frame_hole.stl"] = stl_binary(*shuffled(frame_v, frame_f))
    step_v, step_f = stepped_block()
    files["stepped.stl"] = stl_binary(step_v, step_f)
    cyl_v, cyl_f = cylinder()
    files["cylinder.stl"] = stl_ascii_solid("cyl", cyl_v, cyl_f).encode()

    a_v, a_f = box((0, 0, 0), (10, 10, 10))
    b_v, b_f = box((30, 0, 0), (40, 12, 6))
    files["two_solids_ascii.stl"] = (
        stl_ascii_solid("first", a_v, a_f) + stl_ascii_solid("second", b_v, b_f)
    ).encode()
    c_v, c_f = box((5, 5, 5), (15, 15, 15))
    overlap_v = np.vstack([a_v, c_v])
    overlap_f = np.vstack([a_f, c_f + len(a_v)])
    files["overlap.stl"] = stl_binary(overlap_v, overlap_f)
    inner_v, inner_f = box((3, 3, 3), (7, 7, 7))
    cavity_v = np.vstack([a_v, inner_v])
    cavity_f = np.vstack([a_f, inner_f[:, ::-1] + len(a_v)])
    files["cavity.stl"] = stl_binary(cavity_v, cavity_f)
    files["open_box.stl"] = stl_binary(a_v, a_f[:-1])
    files["inverted.stl"] = stl_binary(a_v, a_f[:, ::-1])
    inch_v, inch_f = box((0, 0, 0), (2.0, 3.0, 1.0))
    files["inch.stl"] = stl_binary(inch_v, inch_f)
    big_v, big_f = box((0, 0, 0), (1500.0, 200.0, 50.0))
    files["large.stl"] = stl_binary(big_v, big_f)
    files["empty_binary.stl"] = b"x" * 80 + struct.pack("<I", 0)
    files["garbage.stl"] = b"this is not a mesh\n"
    files["box_quads.obj"] = box_quads_obj().encode()
    files["box_uv_normals.obj"] = box_uv_normals_obj().encode()
    files["two_materials.obj"] = two_material_obj().encode()
    files["negative_index.obj"] = negative_index_obj().encode()
    files["mixed_polygons.obj"] = mixed_polygon_obj().encode()
    files["degenerate_seam.obj"] = obj_text(*degenerate_seam()).encode()
    files["cube_upper.STL"] = files["cube_binary.stl"]

    # Cases of the cleanup, the shell analysis and the tolerant selection (e31d78c8)
    cube = box((0.0, 0.0, 0.0), (20.0, 20.0, 20.0))
    inner = box((5.0, 5.0, 5.0), (15.0, 15.0, 15.0))
    core = box((8.0, 8.0, 8.0), (12.0, 12.0, 12.0))
    far = box((40.0, 0.0, 0.0), (52.0, 12.0, 7.0))
    reverse = lambda part: (part[0], part[1][:, ::-1])  # noqa: E731
    files["crack.obj"] = obj_text(*cracked_box(5e-5)).encode()
    files["crack_spread.obj"] = obj_text(*cracked_box(4e-5, spread=True)).encode()
    files["crack_wide.obj"] = obj_text(*cracked_box(3e-4)).encode()
    files["sheets.obj"] = obj_text(*open_sheets(5e-5)).encode()
    files["degenerate_faces.obj"] = obj_text(*with_degenerate_faces()).encode()
    files["flipped_faces.obj"] = obj_text(*flipped(*cube, [1, 4, 9])).encode()
    files["flipped_first.obj"] = obj_text(*flipped(*joined(cube, far), [0, 1, 2, 3, 4, 14, 15])).encode()
    files["cavity_outward.obj"] = obj_text(*joined(cube, inner)).encode()
    files["nested_three.obj"] = obj_text(*joined(core, reverse(inner), cube)).encode()
    files["nested_flipped.obj"] = obj_text(*joined(reverse(core), inner, reverse(cube))).encode()
    files["touching.obj"] = obj_text(*joined(cube, box((20.0, 2.0, 3.0), (30.0, 12.0, 13.0)))).encode()
    files["edge_contact.stl"] = stl_binary(*joined(cube, box((20.0, 20.0, 0.0), (30.0, 30.0, 20.0))))
    files["overlap_flush.obj"] = obj_text(*joined(cube, box((12.0, 4.0, 6.0), (34.0, 13.0, 20.0)), far)).encode()
    files["overlap_hollow.obj"] = obj_text(*joined(
        box((60.0, 0.0, 0.0), (72.0, 12.0, 9.0)), box((66.0, 6.0, 3.0), (80.0, 18.0, 14.0)),
        cube, reverse(inner))).encode()
    files["overlap_cross.obj"] = obj_text(*joined(
        box((0.0, 10.0, 0.0), (40.0, 18.0, 6.0)), box((14.0, 0.0, 0.0), (23.0, 30.0, 11.0)))).encode()
    files["overlap_bad_cavity.obj"] = obj_text(*joined(
        cube, box((12.0, 4.0, 6.0), (34.0, 13.0, 18.0)), reverse(core))).encode()
    files["overlap_flipped.obj"] = obj_text(*flipped(*joined(
        cube, box((12.0, 4.0, 6.0), (34.0, 13.0, 18.0))), [3])).encode()
    files["duplicate_shell.obj"] = obj_text(*joined(cube, cube)).encode()
    files["small_hole.stl"] = stl_binary(*plate_with_small_hole())
    files["wavy_small.obj"] = obj_text(*wavy_plate(12, 0.3)).encode()
    files["wavy_large.obj"] = obj_text(*wavy_plate(13, 2.5)).encode()
    sphere = m3d.Manifold.sphere(14.0, 20).translate((1.0, 2.0, 3.0))
    files["sphere.obj"] = obj_text(*from_manifold(sphere)).encode()
    files["syntax.obj"] = syntax_obj().encode()
    files["latin1.obj"] = b"# caf\xe9\n" + obj_text(*far).encode()
    files["index_zero.obj"] = b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 0 1 2\n"
    files["index_range.obj"] = b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 4\n"
    files["bad_number.obj"] = b"v 0 0 zero\n"
    files["bad_index.obj"] = b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 x/1\n"
    files["no_faces.obj"] = b"v 0 0 0\n"
    files["not_finite.stl"] = stl_binary(np.vstack([a_v[:-1], [[np.nan, 0, 0]]]), a_f)
    for name, data in files.items():
        (WORK / name).write_bytes(data)
        (MODELS / name).write_bytes(data)
    return sorted(files)


def selection_dict(selection):
    return dataclasses.asdict(selection)


def candidate_dict(candidate):
    return dataclasses.asdict(candidate)


TOLERANCES = {
    "strict": {"angle_tolerance_deg": 1.0, "plane_tolerance_mm": 0.05},
    "wide": {"angle_tolerance_deg": 15.0, "plane_tolerance_mm": 1.0},
    "clamped": {"angle_tolerance_deg": 90.0, "plane_tolerance_mm": 50.0},
}


def analysis_dict(mesh):
    result = dataclasses.asdict(analyze_closed_shells(mesh))
    result["components"] = [len(component) for component in result["components"]]
    return result


def run_model(name):
    case = {"name": name}
    loaded = outcome(lambda: load_model_surface_mesh(WORK / name))
    if "error" in loaded:
        case["load"] = loaded
        return case
    loaded = loaded["value"]
    mesh = loaded.mesh
    key = name.replace(".", "_")
    arrays[f"{key}_vertices"] = np.asarray(mesh.vertices, dtype=np.float64)
    arrays[f"{key}_faces"] = np.asarray(mesh.faces, dtype=np.int64)
    arrays[f"{key}_face_normals"] = np.asarray(mesh.face_normals, dtype=np.float64)
    arrays[f"{key}_area_faces"] = np.asarray(mesh.area_faces, dtype=np.float64)
    arrays[f"{key}_face_map"] = np.asarray(loaded.original_to_cleaned_face_map, dtype=np.int64)
    case["load"] = {"value": loaded.summary.to_public_dict()}
    case["shells"] = outcome(lambda: analysis_dict(mesh))
    face_count = len(mesh.faces)
    seeds = sorted({0, face_count // 3, face_count // 2, face_count - 1})
    case["select"] = {
        str(seed): outcome(lambda seed=seed: selection_dict(select_planar_component(mesh, seed)))
        for seed in [*seeds, -1, face_count]
    }
    case["select_tight"] = outcome(lambda: selection_dict(select_planar_component(
        mesh, seeds[-1], angle_tolerance_deg=0.0, plane_tolerance_mm=0.0)))
    case["select_minimum"] = outcome(lambda: selection_dict(select_planar_component(mesh, 0, min_area_mm2=150.0)))
    to_original = loaded.cleaned_to_original_face_map
    listed = outcome(lambda: list_planar_surface_candidates(mesh, cleaned_to_original_face_map=to_original))
    case["candidates"] = listed if "error" in listed else {"value": [candidate_dict(c) for c in listed["value"]]}
    if any(c.union_group is not None for c in listed.get("value", ())):
        case["grouped"] = [outcome(lambda c=c: candidate_dict(grouped_surface_candidate(c, listed["value"])))
                           for c in listed["value"]]
    if name in {"wavy_small.obj", "wavy_large.obj", "sphere.obj", "cylinder.stl"}:
        case["tolerances"] = {
            label: {
                "options": options,
                "select": {str(seed): outcome(lambda: selection_dict(select_planar_component(mesh, seed, **options)))
                           for seed in seeds},
                "candidates": outcome(lambda: [
                    {"id": c.id, "face_indices": c.face_indices, "normal": c.normal,
                     "plane_origin": c.plane_origin, "area_mm2": c.area_mm2, "hole_count": c.footprint.hole_count}
                    for c in list_planar_surface_candidates(mesh, max_candidates=20, **options)]),
            } for label, options in TOLERANCES.items()}
    case["candidates_small"] = outcome(lambda: [
        candidate_dict(c)
        for c in list_planar_surface_candidates(mesh, min_area_mm2=0.0, max_candidates=3)
    ])
    case["validate"] = outcome(lambda: validate_model_surface_mesh_for_boolean(mesh))
    case["prepare"] = outcome(lambda: solid_metrics(prepare_model_surface_mesh_for_boolean(mesh)))
    case["prepare_owned"] = outcome(lambda: solid_metrics(
        prepare_model_surface_mesh_for_boolean(mesh.copy(), _take_ownership=True)))

    def export():
        source = mesh.copy()
        source.metadata["name"] = "surface_base"
        source.metadata["bambu_material_name"] = "PLA Basic"
        source.visual.face_colors = np.array([12, 34, 56, 255], dtype=np.uint8)
        result = prepare_surface_base_for_export(source)
        metrics = solid_metrics(result)
        vertices = np.asarray(result.vertices)
        metrics["float32_exact"] = bool(np.array_equal(vertices, vertices.astype(np.float32).astype(np.float64)))
        metrics["zero_area_faces"] = int(np.sum(result.area_faces == 0.0))
        metrics["face_colors"] = np.unique(result.visual.face_colors, axis=0).tolist()
        return metrics

    case["export"] = outcome(export)
    case["footprint_empty"] = outcome(lambda: footprint_dict(build_surface_footprint(mesh, ())))
    return case


def serialization_cases(footprints):
    cases = []
    for name, payload in footprints:
        cases.append({"name": name, "payload": payload,
                      "result": outcome(lambda p=payload: footprint_dict(surface_footprint_from_payload(p)))})
    base = footprints[0][1]
    minimal = {"frame": base["frame"], "outer": base["outer"]}
    with_holes = {"frame": base["frame"], "outer": [[0, 0], [10, 0], [10, 8], [0, 8]],
                  "holes": [[[2, 2], [2, 4], [4, 4], [4, 2]]], "face_indices": [3, 1, 2]}
    bowtie = {"frame": base["frame"], "outer": [[0, 0], [10, 10], [10, 0], [0, 10]],
              "bounds_width_mm": 0, "area_mm2": 0}
    variants = {
        "minimal": minimal,
        "with_holes": with_holes,
        "bowtie": bowtie,
        "frame_not_object": {**minimal, "frame": [1, 2]},
        "outer_not_list": {**minimal, "outer": "abc"},
        "outer_two_points": {**minimal, "outer": [[0, 0], [1, 1]]},
        "point_three_values": {**minimal, "outer": [[0, 0, 0], [1, 1, 1], [2, 2, 2]]},
        "frame_short": {**minimal, "frame": {**base["frame"], "normal": [0, 1]}},
        "missing_frame_key": {**minimal, "frame": {"origin": [0, 0, 0]}},
        "bounds_given": {**minimal, "bounds_min": [-1, -2], "bounds_max": [3, 4], "hole_count": 7},
        "string_numbers": {**minimal, "bounds_min": ["1.5", "2"], "bounds_max": [3, "4e1"]},
    }
    for name, payload in variants.items():
        cases.append({"name": name, "payload": payload,
                      "result": outcome(lambda p=payload: footprint_dict(surface_footprint_from_payload(p)))})
    placements = {
        "empty": {},
        "inset": {"mode": "inset", "offset_x_mm": 1.5, "offset_y_mm": "-2", "scale": 2,
                  "rotation_deg": 33.25, "inset_mm": 0.75},
        "bad_mode": {"mode": "sideways"},
        "bad_number": {"scale": "big"},
        "null_number": {"scale": None},
        "bool_number": {"scale": True},
    }
    placement_cases = []
    for name, payload in placements.items():
        def run(p=payload):
            placement = surface_placement_from_payload(p)
            result = dataclasses.asdict(placement)
            result["mode"] = placement.mode.value
            return result
        placement_cases.append({"name": name, "payload": payload, "result": outcome(run)})
    return cases, placement_cases


def pair_cases():
    """cKDTree.query_pairs, as the cleanup calls it, with ties and nodes smaller than the radius."""
    grid = np.stack(np.meshgrid(*[np.arange(6.0)] * 3, indexing="ij"), axis=-1).reshape(-1, 3)
    clusters = np.repeat(rng.integers(0, 4, (12, 3)).astype(np.float64), 25, axis=0)
    cases = {
        "random": (rng.random((400, 3)), 0.12),
        "grid": (grid[rng.permutation(len(grid))], 1.0),
        "clusters": (clusters + rng.integers(0, 3, clusters.shape) * 2.0 ** -16, 1e-4),
        "corners": (np.vstack([grid[:40] * 10, grid[:40] * 10 + [5e-5, 0, 0], grid[:40] * 10 + [0, 5e-5, 0]]), 1e-4),
        "single": (np.array([[1.0, 2.0, 3.0]]), 1.0),
    }
    radii = {}
    for name, (points, radius) in cases.items():
        arrays[f"pairs_{name}_points"] = points
        arrays[f"pairs_{name}"] = cKDTree(points).query_pairs(r=radius, output_type="ndarray").astype(np.int64)
        radii[name] = radius
    return radii


def main():
    names = write_models()
    models = [run_model(name) for name in names]
    missing = {"name": "missing.stl", "load": outcome(lambda: load_model_surface_mesh(WORK / "missing.stl"))}
    unsupported = {"name": "model.ply", "load": outcome(lambda: load_model_surface_mesh(WORK / "model.ply"))}

    footprints = []
    for model in models:
        candidates = model.get("candidates", {}).get("value") or []
        for candidate in candidates[:2]:
            footprints.append((f"{model['name']}:{candidate['id']}", candidate["footprint"]))
    serialization, placements = serialization_cases(footprints)

    degenerate_v, degenerate_f = degenerate_seam()
    retriangulate = outcome(lambda: solid_metrics(_retriangulate_collinear_faces(
        trimesh.Trimesh(degenerate_v, degenerate_f, process=False))))
    retriangulate_faces = None
    try:
        retriangulate_faces = np.asarray(_retriangulate_collinear_faces(
            trimesh.Trimesh(degenerate_v, degenerate_f, process=False)).faces).tolist()
    except Exception:  # noqa: BLE001
        pass

    ids = {
        candidate_id: outcome(lambda c=candidate_id: face_index_from_surface_candidate_id(c))
        for candidate_id in ["surface-12", "surface-0", "surface--3", "surface-x", "face-1", "surface-",
                             "surface- 7", "surface-1_000", "surface-+4", "surface-٣"]
    }
    save_json(OUT / "core.json", {
        "models": [*models, missing, unsupported],
        "serialization": serialization,
        "placements": placements,
        "retriangulate": {"input_vertices": degenerate_v.tolist(), "input_faces": degenerate_f.tolist(),
                          "metrics": retriangulate, "faces": retriangulate_faces},
        "candidate_ids": ids,
        "pairs": pair_cases(),
        "surface_candidate_id": [surface_candidate_id(i) for i in (0, 7, 254)],
    })
    save_npz(OUT / "core.npz", **arrays)
    write_manifest(OUT, source="generated by tools/oracle/gen_model_surface.py from upstream e31d78c8",
                   license="AGPL-3.0-only (generated test data)")


main()
