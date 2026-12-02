# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the keychain loop mesh: create_keychain_loop, validate_keychain_export and the loop
part of S08.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_loop_mesh.py

Runs upstream ec3df716 with synthetic input. Writes tests/fixtures/rasterpipe/loop_mesh/:
  cases.json  "create": create_keychain_loop with its arguments, and the mesh or the error
              "validate": validate_keychain_export of synthetic scenes (meshes in arrays.npz), and the error
              "s08": core.pipeline.s08_auxiliary_meshes.run with only a loop, and what it changes
  arrays.npz  vertices (float64), faces (int64) and face colours (uint8) by name
"""
from __future__ import annotations

import copy
from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

import trimesh

from core import geometry_utils, keychain_attachment
from core.pipeline import s08_auxiliary_meshes as s08

OUT = FIXTURES / "rasterpipe" / "loop_mesh"
arrays: dict[str, np.ndarray] = {}


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.ascontiguousarray(a)
    key = array_digest(a)[:16]
    arrays.setdefault(key, np.array(a))
    return {"array": key, "dtype": a.dtype.str}


def error(e: BaseException) -> dict[str, str]:
    return {"type": type(e).__name__, "message": str(e)}


def mesh_record(mesh: trimesh.Trimesh) -> dict[str, Any]:
    record = {"vertices": ref(np.asarray(mesh.vertices)), "faces": ref(np.asarray(mesh.faces)),
              "metadata": dict(mesh.metadata)}
    if mesh.visual.kind == "face":
        record["face_colors"] = ref(np.asarray(mesh.visual.face_colors))
    return record


def create_cases() -> list[dict[str, Any]]:
    cases = []
    args_list = [
        (4.0, 8.0, 2.5, 1.0, 0.0, 0.0, 0.0),  # the default sizes
        (4.0, 8.0, 2.5, 1.6, 12.34, -56.78, 30.0),
        (6.3, 11.7, 3.1, 0.08, 100.5, 3.25, 45.0),
        (6.3, 11.7, 3.1, 2.0, -7.0, 9.0, 90.0),
        (4.0, 8.0, 2.5, 1.0, 0.0, 0.0, 180.0),
        (4.0, 8.0, 2.5, 1.0, 5.0, 5.0, -135.0),
        (4.0, 2.0, 2.5, 1.0, 0.0, 0.0, 0.0),
        (20.0, 50.0, 15.0, 3.0, 1000.5, -2000.25, 33.0),
        (0.01, 0.02, 0.005, 0.5, 0.0, 0.0, 0.0),
        (4.0, 8.0, 0.0, 1.0, 0.0, 0.0, 0.0),
        (4.0, 8.0, 2.5, -1.0, 0.0, 0.0, 0.0),
        (4.0, 8.0, 2.5, 0.0, 0.0, 0.0, 0.0),
        (0.0, 8.0, 2.5, 1.0, 0.0, 0.0, 0.0),
        (-4.0, 8.0, 2.5, 1.0, 0.0, 0.0, 0.0),
        (4.0, 8.0, -2.5, 1.0, 0.0, 0.0, 0.0),
    ]
    for args in args_list:
        case: dict[str, Any] = {"args": list(args)}
        try:
            mesh = geometry_utils.create_keychain_loop(*args)
        except Exception as e:  # noqa: BLE001 - the reference records every error
            case["error"] = error(e)
        else:
            case["mesh"] = mesh_record(mesh)
        cases.append(case)
    return cases


def box_mesh(x0: float, y0: float, z0: float, x1: float, y1: float, z1: float) -> trimesh.Trimesh:
    mesh = trimesh.creation.box(extents=[x1 - x0, y1 - y0, z1 - z0])
    mesh.apply_translation([(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2])
    return mesh


def grid_mesh(x0: float, y0: float, size: float, cells: int, z: float) -> trimesh.Trimesh:
    """A flat square grid of 2 * cells**2 triangles at height z, with a thin top so that it has volume."""
    step = size / cells
    ys, xs = np.mgrid[0:cells + 1, 0:cells + 1]
    vertices = np.column_stack((x0 + xs.ravel() * step, y0 + ys.ravel() * step, np.full(xs.size, z)))
    index = (ys[:-1, :-1] * (cells + 1) + xs[:-1, :-1]).ravel()
    faces = np.concatenate([
        np.column_stack((index, index + 1, index + cells + 2)),
        np.column_stack((index, index + cells + 2, index + cells + 1)),
    ])
    return trimesh.Trimesh(vertices=vertices, faces=faces, process=False)


def validate_cases() -> list[dict[str, Any]]:
    loop = geometry_utils.create_keychain_loop(4.0, 8.0, 2.5, 1.0, 10.0, 20.0, 0.0)
    rotated = geometry_utils.create_keychain_loop(4.0, 8.0, 2.5, 1.0, 10.0, 20.0, 45.0)
    # The loop's foot is at y = 20, its hole is centred at (10, 26) with a radius of 1.25.
    foot = box_mesh(0, 0, 0, 20, 20.4, 1.0)
    under = box_mesh(0, 0, -2.0, 20, 20.4, -1.0)
    covered = box_mesh(0, 0, 0, 20, 40, 1.0)
    plug = box_mesh(9.5, 25.5, 0, 10.5, 26.5, 1.0)
    full_plug = box_mesh(8.0, 24.0, -5.0, 12.0, 28.0, 5.0)
    far = box_mesh(100, 100, 0, 120, 120, 1.0)
    backing = box_mesh(0, 0, 0, 20, 20.4, 1.0)
    backing.metadata["lumina_print_role"] = "backing"
    empty = trimesh.Trimesh()
    grid = grid_mesh(-30.0, -30.0, 60.0, 190, 0.5)  # 72,200 triangles, more than one batch
    meshes = {"loop": loop, "rotated": rotated, "foot": foot, "under": under, "covered": covered, "plug": plug,
              "full plug": full_plug, "far": far, "backing": backing, "empty": empty, "grid": grid}
    scenes = {
        "joined": [("Keychain_Loop", "loop"), ("Body", "foot")],
        "joined, loop added first": [("Keychain_Loop", "loop"), ("Body", "foot"), ("Far", "far")],
        "rotated": [("Body", "foot"), ("Keychain_Loop", "rotated")],
        "detached": [("Body", "far"), ("Keychain_Loop", "loop")],
        "no loop": [("Body", "foot")],
        "only a loop": [("Keychain_Loop", "loop")],
        "below the loop": [("Body", "under"), ("Keychain_Loop", "loop")],
        "hole covered": [("Body", "covered"), ("Keychain_Loop", "loop")],
        "hole partly covered": [("Body", "foot"), ("Plug", "plug"), ("Keychain_Loop", "loop")],
        "hole filled": [("Body", "foot"), ("Plug", "full plug"), ("Keychain_Loop", "loop")],
        "backing only": [("Backing", "backing"), ("Keychain_Loop", "loop")],
        "empty mesh": [("Empty", "empty"), ("Body", "foot"), ("Keychain_Loop", "loop")],
        "grid": [("Grid", "grid"), ("Keychain_Loop", "loop")],
    }
    cases = []
    for name, nodes in scenes.items():
        for separate in (False, True):
            scene = trimesh.Scene()
            for node, geometry in nodes:
                scene.add_geometry(meshes[geometry], node_name=node, geom_name=node)
            case: dict[str, Any] = {"name": name, "separate_backing": separate, "nodes": nodes}
            try:
                keychain_attachment.validate_keychain_export(scene, separate_backing=separate)
            except Exception as e:  # noqa: BLE001
                case["error"] = error(e)
            cases.append(case)
    records = {name: {"vertices": ref(np.asarray(m.vertices, dtype=np.float64)),
                      "faces": ref(np.asarray(m.faces, dtype=np.int64).reshape(-1, 3)),
                      "metadata": dict(m.metadata)} for name, m in meshes.items()}
    return [{"meshes": records, "cases": cases}]


def s08_cases() -> list[dict[str, Any]]:
    slot_names = ["White", "Red", "Blue", "Yellow"]
    preview = {0: [255, 255, 255, 255], 1: [220, 20, 60, 255], 2: [0, 0, 255, 255], 3: [250, 220, 0, 255]}
    base_loop = {"width_mm": 4.0, "length_mm": 8.0, "hole_dia_mm": 2.5, "attach_x_mm": 12.0,
                 "attach_y_mm": 30.0, "angle_deg": 15.0, "color_id": 1}
    cases_in = [
        ("carried colour", {**base_loop, "color_rgba": [1, 2, 3, 255], "material_name": "Red"}, {}),
        ("carried colour, other name", {**base_loop, "color_rgba": [1, 2, 3, 255], "material_name": "Blue"}, {}),
        ("colour from preview colours", dict(base_loop), {}),
        ("colour by name", {**base_loop, "color_id": 3}, {"preview_colors": {"Yellow": [9, 8, 7]}}),
        ("canonical colour", {**base_loop, "color_id": 2}, {"preview_colors": {}}),
        ("unresolved", {**base_loop, "color_id": 7}, {}),
        ("no angle", {k: v for k, v in base_loop.items() if k != "angle_deg"}, {}),
        ("missing hole", {k: v for k, v in base_loop.items() if k != "hole_dia_mm"}, {}),
        ("zero layers", dict(base_loop), {"total_layers": 0}),
        ("zero width", {**base_loop, "width_mm": 0.0}, {}),
        ("negative width", {**base_loop, "width_mm": -4.0}, {}),
        ("own layer height", dict(base_loop), {"layer_height_mm": 0.12, "total_layers": 9}),
        ("colour already set", dict(base_loop), {"preview_colors": {**preview, "Keychain_Loop": [5, 5, 5, 5]}}),
        ("failure keeps a set colour", {**base_loop, "width_mm": 0.0},
         {"preview_colors": {**preview, "Keychain_Loop": [5, 5, 5, 5]}}),
        ("no loop info", None, {}),
        ("loop not requested", dict(base_loop), {"add_loop": False}),
    ]
    results = []
    for name, loop_info, overrides in cases_in:
        ctx: dict[str, Any] = {
            "scene": trimesh.Scene(), "valid_slot_names": ["White", "Red"],
            "full_matrix": np.full((5, 4, 6), -1, dtype=int), "mask_solid": np.zeros((4, 6), bool),
            "matched_rgb": np.zeros((4, 6, 3), np.uint8), "target_h": 4, "pixel_scale": 0.5,
            "total_layers": 5, "preview_colors": dict(preview), "transform": np.eye(4), "mesher": None,
            "backing_metadata": {}, "slot_names": list(slot_names), "add_loop": True,
            "loop_info": copy.deepcopy(loop_info),
        }
        ctx.update(copy.deepcopy(overrides))
        before = copy.deepcopy(ctx["preview_colors"])
        case: dict[str, Any] = {"name": name, "loop_info": loop_info,
                                "preview_colors": [[k, v] for k, v in before.items()],
                                **{k: v for k, v in overrides.items() if k != "preview_colors"}}
        try:
            out = s08.run(ctx)
        except Exception as e:  # noqa: BLE001
            case["error"] = error(e)
            out = ctx
        case["result"] = {
            "loop_added": out.get("loop_added"),
            "valid_slot_names": out["valid_slot_names"],
            "preview_colors": [[k, list(v)] for k, v in out["preview_colors"].items()],
            "loop_info": out["loop_info"],
            "geometry": [[geometry, mesh_record(mesh)] for geometry, mesh in out["scene"].geometry.items()],
            "nodes": sorted(out["scene"].graph.nodes_geometry),
        }
        results.append(case)
    return results


def main() -> None:
    create = create_cases()
    validate = validate_cases()[0]
    s08_results = s08_cases()
    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", {"create": create, "validate": validate, "s08": s08_results})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic input", license="AGPL-3.0-only")
    for case in create:
        print("create", case["args"], case.get("error") or "mesh")
    for case in validate["cases"]:
        print("validate", case["name"], case["separate_backing"], (case.get("error") or {}).get("message", "ok")[:40])
    for case in s08_results:
        print("s08", case["name"], case.get("error"), case["result"]["loop_added"])
    print(len(arrays), "arrays,", (OUT / "arrays.npz").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
