# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the analytic SVG GLB preview (core/pipeline/vector_glb_preview.py, quick path; block D).

    tools/oracle/run.sh python tools/oracle/gen_vector_glb_preview.py

Writes tests/fixtures/vector_glb_preview/{cases.json,manifest.json}. Generated once.

For each SVG, as api/routers/converter/async_glb.py:_try_build_analytic_vector_glb does after a /preview with the
API defaults (60 mm, "4-Color (RYBW)", vector, quantize_colors 48, LUT rybw4.npy): the preview cache of
generate_preview_cached, its parse/clip cache blob written to a file, load_vector_quick_preview_source with the
cache's provenance, build_vector_quick_preview_parts with the render inputs of async_glb, and
export_vector_quick_preview_glb. Every fallback reason that a step reports is recorded.

The GLB is recorded by its structure, not its bytes: asset, extensionsUsed, scene extras, every node (name, mesh,
transform), every mesh and primitive (attributes and indices with count, componentType, type, normalized, min and
max; material), every material, and the parts (source name, export name, role, RGBA, recolourable flag, height key,
number of extrusions and their Z ranges).
"""
from __future__ import annotations

import json
import os
import struct
from pathlib import Path

from gen_vector_branch import svg_path
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, write_manifest

from api.routers.converter.async_glb import _vector_backing_rgba  # noqa: E402
from config import ModelingMode  # noqa: E402
from core.converter import generate_preview_cached  # noqa: E402
from core.pipeline.vector_glb_preview import (  # noqa: E402
    build_vector_quick_preview_parts, export_vector_quick_preview_glb, load_vector_quick_preview_source,
)

OUT = FIXTURES / "vector_glb_preview"
LUT = FIXTURES / "common" / "luts" / "rybw4.npy"
CASES = ["basic_shapes", "occlusion", "holes", "legacy_shapes", "touching"]
WORK = DATA / "work"


def glb_json(path: str) -> dict:
    data = Path(path).read_bytes()
    magic, version, _length = struct.unpack_from("<4sII", data, 0)
    assert magic == b"glTF" and version == 2
    chunk_length, chunk_type = struct.unpack_from("<I4s", data, 12)
    assert chunk_type == b"JSON"
    return json.loads(data[20:20 + chunk_length])


def accessor(tree: dict, index) -> dict | None:
    if index is None:
        return None
    a = tree["accessors"][index]
    return {key: a.get(key) for key in ("count", "componentType", "type", "normalized", "min", "max")}


def summarise(tree: dict) -> dict:
    meshes = []
    for mesh in tree.get("meshes", []):
        primitives = []
        for p in mesh.get("primitives", []):
            primitives.append({
                "mode": p.get("mode"),
                "attributes": {name: accessor(tree, index) for name, index in sorted(p.get("attributes", {}).items())},
                "indices": accessor(tree, p.get("indices")),
                "material": p.get("material"),
                "extras": p.get("extras"),
            })
        meshes.append({"name": mesh.get("name"), "primitives": primitives, "extras": mesh.get("extras")})
    nodes = [{key: node.get(key) for key in ("name", "mesh", "matrix", "translation", "rotation", "scale", "children",
                                             "extras")} for node in tree.get("nodes", [])]
    return {
        "asset": tree.get("asset"),
        "extensionsUsed": tree.get("extensionsUsed"),
        "extensionsRequired": tree.get("extensionsRequired"),
        "scene": tree.get("scene"),
        "scenes": tree.get("scenes"),
        "nodes": nodes,
        "meshes": meshes,
        "materials": tree.get("materials"),
    }


def left_half_recoloured(matched_rgb):
    """One colour in the left half, so that components with two colours are divided along the pixels."""
    changed = matched_rgb.copy()
    changed[:, :changed.shape[1] // 2] = (10, 20, 30)
    return changed


def run_case(name: str, split: bool = False) -> dict:
    deterministic()
    image, cache, status = generate_preview_cached(
        str(svg_path(name)), str(LUT), 60.0, "4-Color (RYBW)", modeling_mode=ModelingMode.VECTOR,
        quantize_colors=48,
    )
    case: dict = {"name": name, "preview_status": status, "fallbacks": []}
    if cache is None or "vector_parse_clip_cache_blob" not in cache:
        case["error"] = "no parse/clip cache blob"
        return case
    artifact = WORK / f"{name}.pkl"
    artifact.write_bytes(cache["vector_parse_clip_cache_blob"])
    source = load_vector_quick_preview_source(
        str(artifact), expected_provenance=cache["vector_parse_clip_cache_provenance"],
        on_fallback=case["fallbacks"].append,
    )
    if source is None:
        case["source"] = None
        return case
    render_inputs = dict(
        matched_rgb=left_half_recoloured(cache["matched_rgb"]) if split else cache.get("matched_rgb"),
        height_identity_rgb=cache.get("height_identity_rgb"),
        mask_solid=cache.get("mask_solid"),
        backing_rgba=_vector_backing_rgba(cache),
        backing_thickness_mm=cache.get("spacer_thick", 1.6),
        max_color_groups=max(128, int(cache.get("glb_max_meshes") or 0)),
    )
    case["render_inputs"] = {"backing_rgba": list(render_inputs["backing_rgba"]),
                             "backing_thickness_mm": render_inputs["backing_thickness_mm"],
                             "max_color_groups": render_inputs["max_color_groups"]}
    parts = build_vector_quick_preview_parts(source=source, on_fallback=case["fallbacks"].append, **render_inputs)
    if not parts:
        case["parts"] = None
        return case
    case["parts"] = [{
        "source_name": p.source_name, "export_name": p.export_name, "role": p.role, "rgba": list(p.rgba),
        "is_recolorable": p.is_recolorable, "height_key": p.height_key,
        "extrusions": [[float(e.z_min), float(e.z_max), len(e.footprints)] for e in p.extrusions],
    } for p in parts]
    output = WORK / f"{name}.glb"
    path = export_vector_quick_preview_glb(parts, output_path=str(output))
    case["glb"] = None if not path else summarise(glb_json(path))
    return case


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    WORK.mkdir(parents=True, exist_ok=True)
    cases = []
    for name in CASES:
        try:
            cases.append(run_case(name))
        except Exception as exc:  # an error is also a result
            cases.append({"name": name, "error": [type(exc).__name__, str(exc)]})
        case = cases[-1]
        print(name, case.get("error"), case.get("fallbacks"), len(case.get("parts") or []),
              len(((case.get("glb") or {}).get("meshes")) or []), flush=True)
    save_json(OUT / "cases.json", {
        "inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": "4-Color (RYBW)", "target_width_mm": 60.0,
                   "quantize_colors": 48},
        "cases": cases,
    })
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    assert any(case.get("glb") for case in cases), "no GLB recorded"
    write_manifest(OUT, source="SVG and LUT files of tests/fixtures/common (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
