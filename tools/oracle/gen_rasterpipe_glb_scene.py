# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for S11 (core/pipeline/s11_glb_preview.py): the scene and the GLB.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_glb_scene.py

Runs the unchanged run() of upstream ec3df716 with synthetic input, as a standard installation without
rasterio does (see gen_rasterpipe_glb.py: the import fails as if the package was not installed). The
export records the scene, and the bytes that trimesh's own export gives with the same arguments, instead
of writing a file. Writes tests/fixtures/rasterpipe/glb_scene/:
  cases.json  "cases": for each case the context, whether a GLB is exported, the warnings, color_contours,
              the scene (geometry in order, node names, metadata, and the visual: face colours or a PBR
              material), and the GLB (its bytes in arrays.npz, its SHA-256 and the export arguments)
              "postprocessor": _sort_triangle_index_buffers_for_gzip with synthetic blocks and trees
  arrays.npz  inputs, vertices (float64), faces (int64), face colours (uint8) and GLB bytes by name
"""
from __future__ import annotations

import hashlib
import os
import sys
from typing import Any
from unittest import mock

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

import trimesh

from core.pipeline import s11_glb_preview as glb

OUT = FIXTURES / "rasterpipe" / "glb_scene"
arrays: dict[str, np.ndarray] = {}


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.ascontiguousarray(a)
    stored = a.astype(np.uint8) if a.dtype == np.bool_ else a
    key = array_digest(stored)[:16]
    arrays.setdefault(key, np.array(stored))
    return {"array": key, "dtype": a.dtype.str}


class WithoutRasterio:
    """An import finder that hides rasterio from another finder."""

    def __init__(self, finder: Any) -> None:
        self.finder = finder

    def find_spec(self, name: str, path: Any = None, target: Any = None) -> Any:
        return None if name.split(".")[0] == "rasterio" else self.finder.find_spec(name, path, target)


def visual(mesh: trimesh.Trimesh) -> dict[str, Any]:
    if isinstance(mesh.visual, trimesh.visual.TextureVisuals):
        material = mesh.visual.material
        factor = np.asarray(material.baseColorFactor)
        return {"material": material.name, "base_color_factor": factor.tolist(), "dtype": factor.dtype.str}
    return {"kind": mesh.visual.kind, "face_colors": ref(np.asarray(mesh.visual.face_colors))}


def inputs() -> list[tuple[str, dict[str, Any]]]:
    y, x = np.mgrid[0:24, 0:30]
    blocks = np.stack([(x // 8) * 60, (y // 6) * 50, ((x + y) // 20) * 90], axis=2).astype(np.uint8)
    ring = (np.hypot(x - 15, y - 12) < 10) & ~(np.hypot(x - 15, y - 12) < 4)
    rng = np.random.default_rng(1101)
    # 150 colours with different counts, more than the 128 that are kept.
    many = rng.integers(0, 256, (150, 3), dtype=np.uint8)
    labels = np.minimum((rng.random((40, 40)) ** 2 * 150).astype(int), 149)
    many_rgb = many[labels]
    big_y, big_x = np.mgrid[0:520, 0:1001]  # 520,520 pixels: reduced by 2, with an odd width
    big = np.stack([(big_x // 300) * 70, (big_y // 200) * 90, big_x * 0 + 40], axis=2).astype(np.uint8)
    big_mask = (big_x - 500) ** 2 + (big_y - 260) ** 2 < 250**2
    outline = trimesh.creation.box(extents=[2.0, 3.0, 1.5])
    outline.visual.face_colors = [9, 8, 7, 255]
    outline.metadata["name"] = "Outline"
    base = {"total_layers": 5, "image_path": "photo.png"}
    return [
        ("blocks", {**base, "matched_rgb": blocks, "mask_solid": np.ones((24, 30), bool), "pixel_scale": 0.5}),
        ("ring", {**base, "matched_rgb": blocks, "mask_solid": ring, "pixel_scale": 0.42,
                  "layer_height_mm": 0.12}),
        ("thin lines", {**base, "matched_rgb": blocks * 0 + 3, "mask_solid": (x == 3) | (y == 20) | (x == y),
                        "pixel_scale": 1.0}),
        ("empty mask", {**base, "matched_rgb": blocks, "mask_solid": np.zeros((24, 30), bool),
                        "pixel_scale": 0.5}),
        ("many colours", {**base, "matched_rgb": many_rgb, "mask_solid": labels != 77, "pixel_scale": 0.25}),
        ("many colours, high precision", {**base, "matched_rgb": many_rgb, "mask_solid": labels != 77,
                                          "pixel_scale": 0.25, "high_precision_3d_preview": True,
                                          "quantize_colors": 200}),
        ("many colours, small budget", {**base, "matched_rgb": many_rgb, "mask_solid": labels != 77,
                                        "pixel_scale": 0.25, "high_precision_3d_preview": True,
                                        "quantize_colors": 100}),
        ("batch preview", {**base, "matched_rgb": blocks, "mask_solid": ring, "pixel_scale": 0.5,
                           "batch_preview": True, "total_layers": 7, "preview_outline_mesh": outline}),
        ("batch preview without outline", {**base, "matched_rgb": blocks, "mask_solid": ring, "pixel_scale": 0.5,
                                           "batch_preview": True, "total_layers": 3}),
        ("reduced", {**base, "matched_rgb": big, "mask_solid": big_mask, "pixel_scale": 0.1}),
    ]


def postprocessor_cases() -> list[dict[str, Any]]:
    """_sort_triangle_index_buffers_for_gzip on blocks and trees that trimesh itself would not make."""
    rng = np.random.default_rng(871)
    triangles = rng.integers(0, 6, (7, 3))
    u32 = triangles.astype("<u4").tobytes()
    u16 = triangles.astype("<u2").tobytes()
    positions = np.arange(9, dtype="<f4").tobytes()

    def accessor(component: int, count: int, view: Any, offset: Any = None, kind: str = "SCALAR") -> dict:
        result = {"componentType": component, "type": kind, "count": count, "bufferView": view}
        if offset is not None:
            result["byteOffset"] = offset
        return result

    def mesh(*indices: Any, mode: Any = 4) -> dict:
        primitive = {"attributes": {"POSITION": 0}, "mode": mode}
        primitives = []
        for index in indices:
            item = dict(primitive)
            if index is not None:
                item["indices"] = index
            primitives.append(item)
        return {"primitives": primitives}

    specs: list[tuple[str, list[bytes], Any, list[Any]]] = [
        ("uint32", [positions, u32], {"p": accessor(5126, 3, 0, kind="VEC3"), "i": accessor(5125, 21, 1)},
         [mesh(1)]),
        ("uint16 with padding", [positions, u16 + b"\0\0"], {"p": accessor(5126, 3, 0), "i": accessor(5123, 21, 1)},
         [mesh(1)]),
        ("offset into a block", [u32 + u32], {"i": accessor(5125, 21, 0, 84)}, [mesh(0)]),
        ("one view used twice", [u32], {"i": accessor(5125, 21, 0)}, [mesh(0, 0), mesh(0)]),
        ("two accessors, one block", [u32], {"a": accessor(5125, 21, 0), "b": accessor(5125, 9, 0, 0)},
         [mesh(0), mesh(1)]),
        ("lines", [u32], {"i": accessor(5125, 21, 0)}, [mesh(0, mode=1)]),
        ("mode 0 counts as triangles", [u32], {"i": accessor(5125, 21, 0)}, [mesh(0, mode=0)]),
        ("no indices", [u32], {"i": accessor(5125, 21, 0)}, [mesh(None)]),
        ("not a multiple of three", [u32], {"i": accessor(5125, 20, 0)}, [mesh(0)]),
        ("one triangle", [u32], {"i": accessor(5125, 3, 0)}, [mesh(0)]),
        ("past the end", [u32], {"i": accessor(5125, 21, 0, 4)}, [mesh(0)]),
        ("negative offset", [u32], {"i": accessor(5125, 21, 0, -4)}, [mesh(0)]),
        ("float indices", [u32], {"i": accessor(5126, 21, 0)}, [mesh(0)]),
        ("vector accessor", [u32], {"i": accessor(5125, 21, 0, kind="VEC3")}, [mesh(0)]),
        ("accessor index out of range", [u32], {"i": accessor(5125, 21, 0)}, [mesh(3)]),
        ("negative accessor index", [u32, u32], {"a": accessor(5125, 21, 0), "b": accessor(5125, 21, 1)}, [mesh(-1)]),
        ("view out of range", [u32], {"i": accessor(5125, 21, 4)}, [mesh(0)]),
        ("no view", [u32], {"i": {"componentType": 5125, "type": "SCALAR", "count": 21}}, [mesh(0)]),
        ("count zero", [u32], {"i": accessor(5125, 0, 0)}, [mesh(0)]),
        ("accessors as a list", [u32], [accessor(5125, 21, 0)], [mesh(0)]),
        ("meshes that are not objects", [u32], {"i": accessor(5125, 21, 0)}, ["x", {"primitives": ["y"]}, mesh(0)]),
    ]
    results = []
    for name, blocks, accessors, meshes in specs:
        items = {f"block{index}": block for index, block in enumerate(blocks)}
        tree = {"accessors": accessors, "meshes": meshes}
        glb._sort_triangle_index_buffers_for_gzip(items, tree)
        results.append({"name": name, "blocks": [block.hex() for block in blocks], "accessors": accessors,
                        "meshes": meshes, "result": [items[key].hex() for key in items]})
    return results


def main() -> None:
    glb._V2_IMPORT_OK = glb._V2_IMPORT_ERROR = None
    glb._V2_REQUESTED_UNAVAILABLE_LOGGED = False
    glb._get_v2_mesh_kernel_modules.cache_clear()
    modules = {k: v for k, v in sys.modules.items() if k.split(".")[0] != "rasterio"}
    finders = [WithoutRasterio(finder) for finder in sys.meta_path]
    environment = {k: v for k, v in os.environ.items() if k != "LUMINA_GLB_KERNEL"}

    warnings: list[dict[str, Any]] = []
    exported: list[trimesh.Scene] = []
    exported_bytes: list[bytes] = []
    export_calls: list[dict[str, Any]] = []
    original_export = trimesh.Scene.export

    def warning(message, *args, extra=None, **_):
        warnings.append({"message": message % args if args else message, "extra": extra or {}})

    def export(self, file_obj=None, file_type=None, **kwargs):
        exported.append(self)
        export_calls.append({"file_type": file_type, "suffix": os.path.splitext(str(file_obj))[1],
                             "kwargs": sorted(kwargs)})
        exported_bytes.append(original_export(self, file_obj=None, file_type=file_type, **kwargs))

    cases = []
    with mock.patch.dict(os.environ, environment, clear=True), \
         mock.patch.dict(sys.modules, modules, clear=True), mock.patch.object(sys, "meta_path", finders), \
         mock.patch.object(trimesh.Scene, "export", export), mock.patch.object(glb._log, "warning", warning):
        for name, ctx in inputs():
            warnings.clear()
            exported.clear()
            exported_bytes.clear()
            export_calls.clear()
            record: dict[str, Any] = {"name": name, "ctx": {
                key: (ref(value) if isinstance(value, np.ndarray) else value)
                for key, value in ctx.items() if key != "preview_outline_mesh"}}
            if "preview_outline_mesh" in ctx:
                outline = ctx["preview_outline_mesh"]
                record["outline"] = {"vertices": ref(outline.vertices), "faces": ref(outline.faces),
                                     "face_colors": ref(outline.visual.face_colors), "metadata": outline.metadata}
            contours: dict[str, Any] = {}
            original = glb.generate_segmented_glb

            def segmented(cache, *args, **kwargs):
                result = original(cache, *args, **kwargs)
                contours.update(cache.get("color_contours") or {})
                record["contour_keys"] = list((cache.get("color_contours") or {}).keys())
                return result

            with mock.patch.object(glb, "generate_segmented_glb", segmented):
                out = glb.run(dict(ctx))
            record["exported"] = out["glb_path"] is not None
            record["warnings"] = list(warnings)
            record["color_contours"] = contours
            if exported:
                scene = exported[0]
                record["geometry"] = [
                    {"name": geometry, "vertices": ref(np.asarray(mesh.vertices)), "faces": ref(np.asarray(mesh.faces)),
                     "metadata": dict(mesh.metadata), "visual": visual(mesh)}
                    for geometry, mesh in scene.geometry.items()]
                record["nodes"] = sorted([node, scene.graph[node][1]] for node in scene.graph.nodes_geometry)
                data = exported_bytes[0]
                record["glb"] = {"bytes": ref(np.frombuffer(data, dtype=np.uint8)),
                                 "sha256": hashlib.sha256(data).hexdigest(), "export": export_calls[0]}
            cases.append(record)

    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", {"cases": cases, "postprocessor": postprocessor_cases()})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic input (formulas and a fixed seed)",
                   license="AGPL-3.0-only")
    for case in cases:
        print(case["name"], "exported:", case["exported"], "geometry:", len(case.get("geometry", [])),
              "warnings:", [w["extra"].get("event") for w in case["warnings"]])
    print(len(arrays), "arrays,", (OUT / "arrays.npz").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
