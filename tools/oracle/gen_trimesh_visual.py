# SPDX-License-Identifier: AGPL-3.0-only
"""Prints the face colours, main colours and scene names that web/test/trimesh_visual.test.ts expects."""
import json

import numpy as np
import trimesh


def mesh(faces=3, **metadata):
    vertices = np.zeros((3, 3))
    result = trimesh.Trimesh(vertices, np.zeros((faces, 3), dtype=np.int64), process=False)
    result.metadata.update(metadata)
    return result


colors = {}
for name, value in [
    ("default", None),
    ("rgb", [10, 20, 30]),
    ("rgba", [10, 20, 30, 40]),
    ("float", [0.5, 0.25, 1.0]),
    ("float clip", [1.5, -0.5, 0.0019607843, 0.0058823529]),
    ("wrap", [256, -1, 300]),
    ("rows", [[1, 2, 3], [4, 5, 6], [1, 2, 3]]),
    ("tie", [[9, 0, 0, 255], [0, 9, 0, 255], [0, 0, 9, 1]]),
]:
    item = mesh()
    if value is not None:
        item.visual.face_colors = value
    colors[name] = {
        "faces": item.visual.face_colors.tolist(),
        "main": item.visual.main_color.tolist(),
        "kind": item.visual.kind,
    }

scene = trimesh.Scene()
nodes = [
    scene.add_geometry(mesh(), geom_name="a"),
    scene.add_geometry(mesh(), geom_name="a"),
    scene.add_geometry(mesh(), geom_name="a_1"),
    scene.add_geometry(mesh(), geom_name="b_7"),
    scene.add_geometry(mesh(), geom_name="b_7"),
    scene.add_geometry(mesh(name="named")),
    scene.add_geometry(mesh()),
    scene.add_geometry(mesh(), geom_name="world"),
    scene.add_geometry(mesh(), node_name="x", geom_name="y"),
]
print(json.dumps({"colors": colors, "geometry": list(scene.geometry), "nodes": nodes}))
