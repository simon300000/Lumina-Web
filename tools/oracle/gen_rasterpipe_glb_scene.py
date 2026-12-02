# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the scene of S11 (core/pipeline/s11_glb_preview.py), up to the GLB export.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_glb_scene.py

Runs the unchanged run() of upstream ec3df716 with synthetic input, as a standard installation without
rasterio does (see gen_rasterpipe_glb.py: the import fails as if the package was not installed). The
export is replaced: it records the scene instead of writing a file. Writes
tests/fixtures/rasterpipe/glb_scene/:
  cases.json  for each case: the context, glb_path (or None), the warnings, color_contours and the scene
              (geometry in order, node names, metadata, and the visual: face colours or a PBR material)
  arrays.npz  inputs, vertices (float64), faces (int64) and face colours (uint8) by name
"""
from __future__ import annotations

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


def main() -> None:
    glb._V2_IMPORT_OK = glb._V2_IMPORT_ERROR = None
    glb._V2_REQUESTED_UNAVAILABLE_LOGGED = False
    glb._get_v2_mesh_kernel_modules.cache_clear()
    modules = {k: v for k, v in sys.modules.items() if k.split(".")[0] != "rasterio"}
    finders = [WithoutRasterio(finder) for finder in sys.meta_path]
    environment = {k: v for k, v in os.environ.items() if k != "LUMINA_GLB_KERNEL"}

    warnings: list[dict[str, Any]] = []
    exported: list[trimesh.Scene] = []

    def warning(message, *args, extra=None, **_):
        warnings.append({"message": message % args if args else message, "extra": extra or {}})

    def export(self, *args, **kwargs):
        exported.append(self)

    cases = []
    with mock.patch.dict(os.environ, environment, clear=True), \
         mock.patch.dict(sys.modules, modules, clear=True), mock.patch.object(sys, "meta_path", finders), \
         mock.patch.object(trimesh.Scene, "export", export), mock.patch.object(glb._log, "warning", warning):
        for name, ctx in inputs():
            warnings.clear()
            exported.clear()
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
            cases.append(record)

    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", {"cases": cases})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic input (formulas and a fixed seed)",
                   license="AGPL-3.0-only")
    for case in cases:
        print(case["name"], "exported:", case["exported"], "geometry:", len(case.get("geometry", [])),
              "warnings:", [w["extra"].get("event") for w in case["warnings"]])
    print(len(arrays), "arrays,", (OUT / "arrays.npz").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
