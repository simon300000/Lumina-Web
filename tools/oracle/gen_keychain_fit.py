# SPDX-License-Identifier: AGPL-3.0-only
"""References for fit_keychain_loop (core/cloisonne_mesh.py) and validate_keychain_export with fitted loops.

    tools/oracle/run.sh python tools/oracle/gen_keychain_fit.py

Every scene is made here from boxes, prisms and create_keychain_loop(). Writes tests/fixtures/keychain_fit/:
  cases.json  scenes, the fitted loop or the error, and the outcome of validate_keychain_export() for the fitted scene
  arrays.npz  vertices and faces of all meshes
"""
from __future__ import annotations

import numpy as np
import shapely
import trimesh
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
from shapely.affinity import translate
from shapely.geometry import MultiPolygon, Point, box

deterministic()

from core.cloisonne_mesh import _bevel_solid, _mesh, fit_keychain_loop
from core.geometry_utils import create_keychain_loop
from core.keychain_attachment import validate_keychain_export

OUT = FIXTURES / "keychain_fit"
arrays: dict[str, np.ndarray] = {}


def store(value: np.ndarray) -> str:
    key = f"a{len(arrays)}"
    arrays[key] = value
    return key


def prism(shape, bottom: float, top: float) -> trimesh.Trimesh:
    parts = [trimesh.creation.extrude_polygon(p, top - bottom) for p in shapely.get_parts(shape)]
    mesh = trimesh.util.concatenate(parts) if len(parts) > 1 else parts[0]
    mesh.apply_translation((0, 0, bottom))
    return mesh


def loop(x=15.0, y=20.0, bottom=0.0, top=2.0, angle=0.0, width=4.0, length=8.0, hole=2.5) -> trimesh.Trimesh:
    mesh = create_keychain_loop(width_mm=width, length_mm=length, hole_dia_mm=hole, thickness_mm=top - bottom,
                                attach_x_mm=x, attach_y_mm=y, angle_deg=angle)
    mesh.apply_translation((0, 0, bottom))
    return mesh


plate = box(0, 0, 30, 20)
wide = plate.buffer(2, join_style="mitre")
ring = wide - plate
disk = Point(15, 10).buffer(10, quad_segs=24)


def crown(shape, bottom: float, height: float, bevel: float) -> trimesh.Trimesh:
    mesh = _mesh(_bevel_solid(shape, height, bevel))
    mesh.apply_translation((0, 0, bottom))
    return mesh


scenes = {
    "frame through": {"White": prism(plate, 0, 0.4), "Backing": prism(plate, 0.4, 2), "Outline": prism(ring, 0, 2),
                      "Keychain_Loop": loop(y=22)},
    "separate backing": {"White": prism(plate, 0, 0.4), "Backing": prism(wide, 0.4, 2), "Outline": prism(ring, 0, 0.4),
                         "Keychain_Loop": loop(y=22, angle=20.0)},
    "separate plate": {"White": prism(plate, 0, 0.4), "Backing": prism(wide, 0.4, 2), "Outline": prism(ring, 0, 0.4),
                       "Keychain_Loop": loop(y=22, top=0.4)},
    "bed coating": {"White": prism(plate, 0, 2), "Outline": prism(ring, 0, 2), "Coating": prism(wide, -0.08, 0),
                    "Keychain_Loop": loop(y=22, bottom=-0.08)},
    "round frame": {"White": prism(disk, 0, 2), "Outline": prism(disk.buffer(1.5) - disk, 0, 2),
                    "Keychain_Loop": loop(x=22.5, y=18.5, angle=-40.0)},
    "bevelled wall": {"Backing": prism(plate, 0, 1.2), "Wire": crown(plate, 1.2, 0.8, 0.16), "Keychain_Loop": loop()},
    "levels almost equal": {"Backing": prism(plate, 0, 1.2), "Top": prism(plate, 1.20005, 1.99995),
                            "Step": prism(box(0, 0, 30, 19.5), 0.00005, 0.5), "Keychain_Loop": loop()},
    "steps": {**{f"Step {i}": prism(box(0, 0, 30, 19.8 + 0.1 * i), 0.4 * i, 0.4 * i + 0.4) for i in range(5)},
              "Keychain_Loop": loop(angle=10.0)},
    "far model": {"White": prism(translate(plate, 0, -50), 0, 2), "Keychain_Loop": loop()},
    "same face": {"White": prism(box(0, 0, 30, 19.6), 0, 2), "Keychain_Loop": loop()},
    "covered hole": {"White": prism(box(0, 0, 30, 26), 0, 2), "Keychain_Loop": loop()},
    "covered in one layer": {"White": prism(plate, 0, 2), "Lid": prism(box(0, 0, 30, 26), 0.8, 0.9), "Keychain_Loop": loop()},
    "loop inside": {"White": prism(box(0, 0, 30, 40), 0, 2), "Keychain_Loop": loop()},
    "cut apart": {"White": prism(box(0, 21, 30, 21.5), 0, 2), "Keychain_Loop": loop(length=12.0)},
    "hole opened": {"White": prism(plate, 0, 2), "Post": prism(box(12.5, 25, 13.9, 27), 0, 2), "Keychain_Loop": loop()},
    "opened in one layer": {"White": prism(plate, 0, 2), "Post": prism(box(12.5, 25, 13.9, 27), 0.5, 1), "Keychain_Loop": loop()},
    "islands": {"White": prism(MultiPolygon([box(0, 0, 14, 20), box(16, 0, 30, 20)]), 0, 2), "Keychain_Loop": loop()},
}

cases = []
for name, meshes in scenes.items():
    scene = trimesh.Scene()
    entry = {"name": name, "meshes": []}
    for key, mesh in meshes.items():
        mesh = trimesh.Trimesh(np.array(mesh.vertices), np.array(mesh.faces), process=False)
        mesh.metadata["name"] = key
        if key == "Backing":
            mesh.metadata["lumina_print_role"] = "backing"
        if key == "Keychain_Loop":
            mesh.metadata["bambu_material_name"] = "White"
        mesh.visual.face_colors = [10, 20, 30, 255]
        scene.add_geometry(mesh, node_name=key, geom_name=key)
        entry["meshes"].append({"name": key, "metadata": dict(mesh.metadata), "vertices": store(np.array(mesh.vertices)),
                                "faces": store(np.array(mesh.faces, dtype=np.uint32))})
    try:
        fitted = fit_keychain_loop(scene)
    except Exception as error:
        entry["error"] = {"type": type(error).__name__, "message": str(error)}
    else:
        assert fitted.is_volume, name
        entry["result"] = {
            "vertices": store(np.array(fitted.vertices)), "faces": store(np.array(fitted.faces, dtype=np.uint32)),
            "metadata": dict(fitted.metadata), "color": [int(v) for v in fitted.visual.face_colors[0]],
            "volume": float(fitted.volume),
        }
        scene.geometry["Keychain_Loop"] = fitted
        entry["validation"] = {}
        for separate in (False, True):
            try:
                validate_keychain_export(scene, separate_backing=separate)
                outcome = None
            except Exception as error:
                outcome = {"type": type(error).__name__, "message": str(error)}
            entry["validation"][str(separate).lower()] = outcome
    print(name, (entry.get("error") or {}).get("message", "ok")[:12],
          {k: v and v["message"][:9] for k, v in entry.get("validation", {}).items()})
    cases.append(entry)

save_npz(OUT / "arrays.npz", **arrays)
save_json(OUT / "cases.json", cases)
write_manifest(OUT, source="Upstream e31d78c8 results for synthetic boxes and prisms", license="AGPL-3.0-only")
