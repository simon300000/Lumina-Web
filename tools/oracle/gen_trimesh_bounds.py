# SPDX-License-Identifier: AGPL-3.0-only
"""Reference values of trimesh's Trimesh.bounds and Scene.bounds (identity transforms).

Run: tools/oracle/run.sh python tools/oracle/gen_trimesh_bounds.py
Writes tests/fixtures/trimesh_bounds/cases.json. Numbers are written as float.hex(), so
-0.0, NaN and infinities are kept.
"""
from __future__ import annotations

import json

import numpy as np
import trimesh

from oracle_common import FIXTURES, deterministic

deterministic()

TRIANGLE = [[0.0, 0.0, 0.0], [10.0, 0.0, 0.0], [0.0, 10.0, 1.0]]
NEGATIVE = [[-3.5, -2.0, -1.25], [-0.5, -7.0, -9.0], [-1.0, -1.0, -0.1]]
FACE = [[0, 1, 2]]
INF, NAN = float("inf"), float("nan")

# name: [(vertices, faces), ...]
CASES: dict[str, list[tuple[list, list]]] = {
    "no meshes": [],
    "one": [(TRIANGLE, FACE)],
    "negative": [(NEGATIVE, FACE)],
    "negative and positive": [(NEGATIVE, FACE), (TRIANGLE, FACE)],
    "unused above": [([*TRIANGLE, [1.0, 1.0, 50.0]], FACE)],
    "unused below": [([*TRIANGLE, [-1.0, -2.0, -50.0]], FACE)],
    "unused first": [([[-9.0, 99.0, 1.0], *TRIANGLE], [[1, 2, 3]])],
    "unused in one of two": [(TRIANGLE, FACE), ([*NEGATIVE, [100.0, -100.0, 3.0]], FACE)],
    "vertices without faces": [(NEGATIVE, [])],
    "no vertices": [([], [])],
    "no vertices and one mesh": [([], []), (TRIANGLE, FACE)],
    "no faces and one mesh": [(NEGATIVE, []), (TRIANGLE, FACE)],
    "negative zero": [([[-0.0, -0.0, -0.0], [-0.0, -0.0, -0.0], [-0.0, -0.0, -0.0]], FACE)],
    "unused negative zero": [([[-1.0, -1.0, -1.0], [-2.0, -2.0, -2.0], [-3.0, -3.0, -3.0], [-0.0, -0.0, -0.0]], FACE)],
    **{
        f"{'unused ' if unused else ''}{value} on axis {axis}": [(
            [*TRIANGLE, [value if i == axis else 5.0 for i in range(3)]] if unused
            else [*TRIANGLE[:2], [value if i == axis else 5.0 for i in range(3)]], FACE)]
        for unused in (False, True) for value in (INF, -INF, NAN) for axis in range(3)
    },
}


def encode(bounds):
    return None if bounds is None else [float(value).hex() for value in np.asarray(bounds).ravel()]


result = []
for name, meshes in CASES.items():
    scene = trimesh.Scene()
    mesh_bounds = []
    for index, (vertices, faces) in enumerate(meshes):
        mesh = trimesh.Trimesh(
            np.array(vertices, dtype=np.float64).reshape(-1, 3), np.array(faces, dtype=np.int64).reshape(-1, 3),
            process=False)
        mesh_bounds.append(encode(mesh.bounds))
        scene.geometry[f"m{index}"] = mesh
        scene.graph.update(f"m{index}", geometry=f"m{index}")
    result.append({
        "name": name,
        "meshes": [{"vertices": [float(v).hex() for row in vertices for v in row],
                    "faces": [i for row in faces for i in row]} for vertices, faces in meshes],
        "mesh_bounds": mesh_bounds,
        "scene_bounds": encode(scene.bounds),
    })

out = FIXTURES / "trimesh_bounds"
out.mkdir(parents=True, exist_ok=True)
(out / "cases.json").write_text(json.dumps(result, indent=1) + "\n", encoding="utf-8")
print(len(result), "cases")
for case in result:
    print(case["name"], case["mesh_bounds"], case["scene_bounds"])
