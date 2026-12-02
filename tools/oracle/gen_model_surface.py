# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/model_surface/{loader,validation,selection,footprint,serialization}.py
from upstream at ec3df716 (trimesh 5.2.2, shapely 2.2.0, manifold3d 3.5.5).

Run: tools/oracle/run.sh python tools/oracle/gen_model_surface.py
Writes tests/fixtures/model_surface/core/:
- models/: synthetic STL (binary, ASCII) and OBJ files, written here from generated solids;
- core.json: loader summaries, selections, candidates (with footprints), validation and export
  preparation results, serialization cases and errors;
- core.npz: the loaded vertices, faces and face normals of every model.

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

from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()
OUT = FIXTURES / "model_surface" / "core"
MODELS = OUT / "models"
WORK = DATA / "tmp" / "model_surface_core"

from core.model_surface.footprint import build_surface_footprint  # noqa: E402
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
    for name, data in files.items():
        (WORK / name).write_bytes(data)
        (MODELS / name).write_bytes(data)
    return sorted(files)


def selection_dict(selection):
    return dataclasses.asdict(selection)


def candidate_dict(candidate):
    return dataclasses.asdict(candidate)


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
    case["load"] = {"value": loaded.summary.to_public_dict()}
    face_count = len(mesh.faces)
    seeds = sorted({0, face_count // 3, face_count // 2, face_count - 1})
    case["select"] = {
        str(seed): outcome(lambda seed=seed: selection_dict(select_planar_component(mesh, seed)))
        for seed in [*seeds, -1, face_count]
    }
    case["select_tight"] = outcome(lambda: selection_dict(select_planar_component(
        mesh, seeds[-1], angle_tolerance_deg=0.0, plane_tolerance_mm=0.0)))
    case["candidates"] = outcome(lambda: [candidate_dict(c) for c in list_planar_surface_candidates(mesh)])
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
        "surface_candidate_id": [surface_candidate_id(i) for i in (0, 7, 254)],
    })
    save_npz(OUT / "core.npz", **arrays)
    write_manifest(OUT, source="generated by tools/oracle/gen_model_surface.py from upstream ec3df716",
                   license="AGPL-3.0-only (generated test data)")


main()
