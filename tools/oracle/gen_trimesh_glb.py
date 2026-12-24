# SPDX-License-Identifier: AGPL-3.0-only
"""References for the GLB export of trimesh 5.2.2 as the preview steps call it:
`scene.export(path, file_type="glb")`, with or without a `buffer_postprocessor`.

The meshes use the visuals of core/pipeline/s11_glb_preview.py and vector_glb_preview.py: face
colours (ColorVisuals), a TextureVisuals with only `PBRMaterial(name=..., baseColorFactor=[...])`, and the metal and
textured enamel of cloisonné parts.

Every case is written as its input and the exported bytes (base64). The Web port must give the
same bytes.

Run: tools/oracle/run.sh python tools/oracle/gen_trimesh_glb.py
Writes tests/fixtures/trimesh_glb/cases.json.
"""
from __future__ import annotations

import base64
from typing import Any

import numpy as np
import trimesh
from PIL import Image
from trimesh.visual.material import PBRMaterial

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

BOX_V = [[0, 0, 0], [10, 0, 0], [10, 20, 0], [0, 20, 0], [0, 0, 1.5], [10, 0, 1.5], [10, 20, 1.5], [0, 20, 1.5]]
BOX_F = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
         [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]]
ODD_V = [[0.1, -0.25, 1e-5], [3.3333333, 1e7, -2.5], [123456.789, 0.5, 7.0], [0, 0, 0]]
ODD_F = [[0, 1, 2], [0, 0, 1], [2, 1, 3]]


def mesh(spec: dict[str, Any]) -> trimesh.Trimesh:
    result = trimesh.Trimesh(np.array(spec["vertices"], dtype=np.float64).reshape(-1, 3),
                             np.array(spec["faces"], dtype=np.int64).reshape(-1, 3), process=False,
                             vertex_normals=spec.get("normals"))
    result.metadata.update(spec.get("metadata", {}))
    visual = spec.get("visual")
    if visual is None:
        pass
    elif visual["kind"] == "face":
        result.visual.face_colors = np.array(visual["colors"], dtype=np.uint8)
    elif visual["kind"] == "material":
        result.visual = trimesh.visual.TextureVisuals(
            material=PBRMaterial(name=visual["name"], baseColorFactor=[int(v) for v in visual["rgba"]]))
    elif visual["kind"] == "pbr":
        texture = visual.get("texture")
        result.visual = trimesh.visual.TextureVisuals(uv=visual.get("uv"), material=PBRMaterial(
            name=visual["name"], baseColorFactor=visual.get("rgba"), metallicFactor=visual["metallic"],
            roughnessFactor=visual["roughness"],
            baseColorTexture=None if texture is None else Image.fromarray(np.array(texture, dtype=np.uint8))))
        if "colors" in visual:
            result.visual.vertex_attributes["color"] = np.array(visual["colors"], dtype=np.uint8)
    return result


def sort_postprocessor(buffer_items, tree) -> None:
    """Like the preview postprocessors: looks items up by position and changes them in place."""
    accessors = tree["accessors"]
    keys = list(accessors.keys())
    first = accessors[keys[0]]
    view_key = list(buffer_items.keys())[first["bufferView"]]
    indices = np.frombuffer(buffer_items[view_key], dtype="<u4").reshape(-1, 3)
    buffer_items[view_key] = indices[np.lexsort((indices[:, 1], indices[:, 0]))].tobytes()
    tree["asset"]["extras"] = {"items": len(buffer_items), "accessors": len(keys)}


CASES: list[dict[str, Any]] = [
    {"name": "face colours", "geometry": [
        {"geom": "Red", "node": "Red", "vertices": BOX_V, "faces": BOX_F,
         "visual": {"kind": "face", "colors": [[255, 0, 0, 255]] * 6 + [[0, 0, 255, 255]] * 6}},
        {"geom": "白色 \"Ü\"", "node": "白色 \"Ü\"", "vertices": ODD_V, "faces": ODD_F,
         "metadata": {"lumina_print_role": "backing", "height": 1.0, "count": 3, "nested": {"a": [1, 2.5, None, True]}},
         "visual": {"kind": "face", "colors": [[10, 20, 30, 255], [0, 1, 2, 3], [7, 7, 7, 7]]}},
    ]},
    {"name": "materials", "geometry": [
        {"geom": "a", "node": "a", "vertices": BOX_V, "faces": BOX_F,
         "visual": {"kind": "material", "name": "mat_a", "rgba": [250, 128, 0, 255]}},
        {"geom": "b", "node": "b", "vertices": ODD_V, "faces": ODD_F,
         "visual": {"kind": "material", "name": "mat_a", "rgba": [250, 128, 0, 255]}},
        {"geom": "c", "node": "c", "vertices": ODD_V, "faces": ODD_F,
         "visual": {"kind": "material", "name": "mat_c", "rgba": [250, 128, 0, 255]}},
        {"geom": "d", "node": "d", "vertices": BOX_V, "faces": BOX_F,
         "visual": {"kind": "material", "name": "mat_a", "rgba": [1, 2, 3, 4]}},
    ]},
    {"name": "metal with normals", "geometry": [
        {"geom": "Wire", "node": "Wire", "vertices": BOX_V, "faces": BOX_F,
         "normals": [[x / 5 - 1, y / 10 - 1, z] for x, y, z in BOX_V],
         "metadata": {"name": "Wire", "lumina_print_role": "wire"},
         "visual": {"kind": "pbr", "name": "Gold", "rgba": [0.91, 0.74, 0.35, 1.0], "metallic": 0.88, "roughness": 0.25}},
        {"geom": "Flat", "node": "Flat", "vertices": BOX_V, "faces": BOX_F,
         "normals": [[0, 0, 1], [0, 0, -2], [0.3, 0.4, 0.5], [0, 0, 0]] * 2,
         "visual": {"kind": "pbr", "name": "Gold", "rgba": [0.91, 0.74, 0.35, 1.0], "metallic": 0.0, "roughness": 0.65}},
    ]},
    {"name": "texture with vertex colours", "geometry": [
        {"geom": name, "node": name, "vertices": BOX_V, "faces": BOX_F,
         "visual": {"kind": "pbr", "name": "Enamel", "metallic": 0.0, "roughness": 0.65,
                    "texture": [[[250, 10, 20], [0, 128, 255]], [[1, 2, 3], [4, 5, 6]], [[255] * 3] * 2],
                    "uv": [[x / 10, y / 21 + 0.1] for x, y, _z in BOX_V],
                    "colors": [[i, 255 - i, shade, 255] for i in range(count)]}}
        for name, shade, count in (("a", 0, 8), ("b", 9, 8), ("fewer colours", 0, 7))
    ]},
    {"name": "names, empty meshes and shared data", "geometry": [
        {"geom": "part", "node": None, "vertices": BOX_V, "faces": BOX_F},
        {"geom": "part", "node": None, "vertices": BOX_V, "faces": BOX_F},
        {"geom": None, "node": "backing_plate", "vertices": [], "faces": []},
        {"geom": "x", "node": "node x", "vertices": BOX_V, "faces": [],
         "visual": {"kind": "material", "name": "unused", "rgba": [1, 1, 1, 255]}},
        {"geom": "world", "node": None, "vertices": ODD_V, "faces": ODD_F,
         "visual": {"kind": "face", "colors": [[1, 2, 3, 255]] * 3}},
    ]},
    {"name": "empty scene", "geometry": []},
    {"name": "scene metadata", "metadata": {
        "layered_coordinate_domain": {"origin": [0.0, -2.5], "scale": 1, "unit": "mm"},
        "_private": 1, "certified": True, "gltf_extensions": {"EXT_example": {"a": 1.5}},
    }, "geometry": [
        {"geom": "Red", "node": "Red", "vertices": BOX_V, "faces": BOX_F,
         "metadata": {"gltf_extensions": {"EXT_mesh": {"b": [1, 2]}}}},
    ]},
    {"name": "postprocessor", "postprocessor": "sort", "geometry": [
        {"geom": "Red", "node": "Red", "vertices": BOX_V, "faces": BOX_F[::-1],
         "visual": {"kind": "face", "colors": [[255, 0, 0, 255]] * 12}},
    ]},
]

for case in CASES:
    scene = trimesh.Scene()
    scene.metadata.update(case.get("metadata", {}))
    for spec in case["geometry"]:
        scene.add_geometry(mesh(spec), node_name=spec["node"], geom_name=spec["geom"])
    kwargs = {}
    if case.get("postprocessor") == "sort":
        kwargs["buffer_postprocessor"] = sort_postprocessor
    try:
        data = scene.export(file_type="glb", **kwargs)
    except ValueError as error:
        case["error"] = str(error)
    else:
        case["glb"] = base64.b64encode(data).decode("ascii")

save_json(FIXTURES / "trimesh_glb" / "cases.json", CASES)
print(len(CASES), "cases")
