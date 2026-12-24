# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/pipeline/vector_branch.py (block C of the vector port): the SVG preview and the SVG 3MF.

    tools/oracle/run.sh python tools/oracle/gen_vector_branch.py

Writes tests/fixtures/vector_branch/{cases.json,arrays.npz,manifest.json}. Generated once.

Runs the original core.converter.generate_preview_cached and generate_final_model with the API defaults of
/preview and /generate (api/routers/converter/preview.py:950 and api/schemas/converter.py:556-640): 60 mm,
"4-Color (RYBW)", vector mode, quantize_colors 48, spacer_thick 1.2, Double-sided, no loop, no outline, LUT
tests/fixtures/common/luts/rybw4.npy.

Preview: the status, display_image and every value of the cache. Arrays go to arrays.npz under
"<case>/<key>"; the parse/clip cache blob (a pickle) and every path or provenance (which contain local paths) are
replaced by "<omitted>".

3MF: a summary of the file: the sorted zip entries, every object of every .model part (id, type, name, number of
vertices and triangles, bounding box, volume, and its components), the objects and parts of
Metadata/model_settings.config (their metadata, with the time in generated file names replaced by
<timestamp>), and some values of Metadata/project_settings.config.
"""
from __future__ import annotations

import json
import os
import re
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np

from gen_vector_analysis import enc
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, save_npz, write_manifest

from config import ModelingMode  # noqa: E402
from core.converter import generate_final_model, generate_preview_cached  # noqa: E402

OUT = FIXTURES / "vector_branch"
LUT = FIXTURES / "common" / "luts" / "rybw4.npy"
SVG = FIXTURES / "common" / "svg"
PREVIEW_CASES = ["basic_shapes", "occlusion", "holes", "legacy_shapes"]
GENERATE_CASES = [("basic_shapes", "Double-sided"), ("occlusion", "Double-sided"), ("holes", "Single-sided"),
                  ("legacy_shapes", "Double-sided")]
PROJECT_KEYS = ["layer_height", "initial_layer_print_height", "filament_colour", "filament_type", "nozzle_diameter",
                "printer_model", "printer_settings_id", "print_settings_id", "filament_settings_id", "wall_loops",
                "sparse_infill_density", "different_settings_to_system"]
OMIT = ("path", "provenance", "blob")

arrays: dict[str, np.ndarray] = {}


def svg_path(name: str) -> Path:
    """legacy_shapes is the file that the legacy parser draws; masks and patterns go to the rasterizer."""
    return (FIXTURES / "vector_extra_svg" if name == "legacy_shapes" else SVG) / f"{name}.svg"


def value_of(prefix: str, key: str, value):
    if any(part in key for part in OMIT):
        return "<omitted>"
    if isinstance(value, np.ndarray):
        name = f"{prefix}/{key}"
        arrays[name] = value
        return {"array": name, "dtype": value.dtype.str, "shape": list(value.shape)}
    if isinstance(value, (bytes, bytearray)):
        return {"bytes": len(value)}
    return enc(value)


def preview_case(name: str) -> dict:
    deterministic()
    svg = svg_path(name)
    image, cache, status = generate_preview_cached(
        str(svg), str(LUT), 60.0, "4-Color (RYBW)", modeling_mode=ModelingMode.VECTOR, quantize_colors=48,
    )
    prefix = f"preview/{name}"
    result = {"name": name, "status": status, "display_image": value_of(prefix, "display_image", image)}
    result["cache"] = None if cache is None else [[key, value_of(prefix, key, value)] for key, value in cache.items()]
    return result


def local(tag: str) -> str:
    return tag.split("}")[-1]


def children(element, name: str):
    """Element.iter() has no namespace wildcard: match the local tag name."""
    return [e for e in element.iter() if local(e.tag) == name]


def no_timestamp(value):
    """Generated file names carry the time of the run: _YYYYMMDD_HHMMSS becomes _<timestamp>."""
    return re.sub(r"_\d{8}_\d{6}", "_<timestamp>", value) if isinstance(value, str) else value


def mesh_summary(mesh) -> dict:
    vertices = mesh.find("{*}vertices")
    triangles = mesh.find("{*}triangles")
    xyz = np.array([[float(v.get(a)) for a in "xyz"] for v in vertices], dtype=np.float64) if vertices is not None \
        else np.zeros((0, 3))
    tri = np.array([[int(t.get(a)) for a in ("v1", "v2", "v3")] for t in triangles], dtype=np.int64) \
        if triangles is not None else np.zeros((0, 3), dtype=np.int64)
    volume = 0.0
    if len(tri):
        a, b, c = xyz[tri[:, 0]], xyz[tri[:, 1]], xyz[tri[:, 2]]
        volume = float(np.sum(np.einsum("ij,ij->i", a, np.cross(b, c))) / 6.0)
    paint = sum(1 for t in triangles if t.get("paint_color")) if triangles is not None else 0
    return {"vertices": int(len(xyz)), "triangles": int(len(tri)),
            "bbox": [xyz.min(axis=0).tolist(), xyz.max(axis=0).tolist()] if len(xyz) else None,
            "volume": volume, "painted_triangles": paint}


def summarise_3mf(path: str) -> dict:
    with zipfile.ZipFile(path) as archive:
        names = sorted(archive.namelist())
        models = {}
        for name in names:
            if not name.endswith(".model"):
                continue
            root = ET.fromstring(archive.read(name))
            objects = []
            for obj in children(root, "object"):
                mesh = obj.find("{*}mesh")
                components = [dict(c.attrib) for c in children(obj, "component")]
                objects.append({"id": obj.get("id"), "type": obj.get("type"), "name": obj.get("name"),
                                "mesh": mesh_summary(mesh) if mesh is not None else None,
                                "components": [{k.split("}")[-1]: v for k, v in c.items()} for c in components]})
            build = [{k.split("}")[-1]: v for k, v in item.attrib.items()} for item in children(root, "item")]
            models[name] = {"objects": objects, "build": build}
        settings = None
        if "Metadata/model_settings.config" in names:
            root = ET.fromstring(archive.read("Metadata/model_settings.config"))
            settings = []
            for obj in root.iter("object"):
                settings.append({
                    "id": obj.get("id"),
                    "metadata": [[m.get("key"), no_timestamp(m.get("value"))] for m in obj.findall("metadata")],
                    "parts": [{"id": p.get("id"), "subtype": p.get("subtype"),
                               "metadata": [[m.get("key"), no_timestamp(m.get("value"))] for m in p.findall("metadata")]}
                              for p in obj.findall("part")],
                })
        project = None
        if "Metadata/project_settings.config" in names:
            values = json.loads(archive.read("Metadata/project_settings.config"))
            project = {key: values.get(key) for key in PROJECT_KEYS}
    return {"entries": names, "models": models, "model_settings": settings, "project_settings": project}


def generate_case(name: str, structure: str) -> dict:
    deterministic()
    svg = svg_path(name)
    result = generate_final_model(
        str(svg), str(LUT), 60.0, 1.2, structure, "4-Color (RYBW)", False, 4.0, 8.0, 2.5, None,
        modeling_mode=ModelingMode.VECTOR, quantize_colors=48,
    )
    threemf, glb, preview, status, recipe = result
    case = {"name": name, "structure_mode": structure, "status": status,
            "glb": None if glb is None else "<omitted>", "preview": value_of(f"generate/{name}", "preview", preview),
            "recipe": "<omitted>" if isinstance(recipe, str) else enc(recipe)}
    case["threemf"] = None if threemf is None else {"file": Path(threemf).suffix, **summarise_3mf(threemf)}
    return case


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    data = {"inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": "4-Color (RYBW)", "target_width_mm": 60.0,
                       "quantize_colors": 48, "spacer_thick": 1.2},
            "preview": [], "generate": []}
    for name in PREVIEW_CASES:
        try:
            data["preview"].append(preview_case(name))
        except Exception as exc:  # an error is also a result
            data["preview"].append({"name": name, "error": [type(exc).__name__, str(exc)]})
        print("preview", name, data["preview"][-1].get("status"), data["preview"][-1].get("error"), flush=True)
    for name, structure in GENERATE_CASES:
        try:
            data["generate"].append(generate_case(name, structure))
        except Exception as exc:  # an error is also a result
            data["generate"].append({"name": name, "structure_mode": structure, "error": [type(exc).__name__, str(exc)]})
        case = data["generate"][-1]
        print("generate", name, case.get("status"), case.get("error"), (case.get("threemf") or {}).get("entries"),
              flush=True)
    save_json(OUT / "cases.json", data)
    save_npz(OUT / "arrays.npz", **arrays)
    text = (OUT / "cases.json").read_text()
    for case in data["generate"]:
        models = (case.get("threemf") or {}).get("models") or {}
        assert any(model["objects"] for model in models.values()), f"no 3MF objects recorded: {case['name']}"
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures/common (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
