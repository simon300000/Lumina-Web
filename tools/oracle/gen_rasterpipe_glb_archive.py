# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the material-archive branch of generate_segmented_glb (core/pipeline/s11_glb_preview.py).

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_glb_archive.py

Runs upstream ec3df716 generate_segmented_glb as a standard installation without rasterio does (the Shapely v1
kernel; the set-up is the one of gen_rasterpipe_glb_scene.py). The preview caches are made of P03 results of
tests/fixtures/rasterpipe/archive (written by gen_rasterpipe_archive.py; read only here) and of synthetic arrays,
with several forms of preview colours. The export records the scene and the bytes of trimesh's export with the
same arguments. Writes tests/fixtures/rasterpipe/glb_archive/{cases.json,arrays.npz}; the comparison rules are in
web/test/pipeline/glb_archive.test.ts.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from typing import Any
from unittest import mock

import numpy as np
from oracle_common import FIXTURES, save_json, save_npz, write_manifest

import gen_rasterpipe_glb_scene as base  # noqa: E402  (deterministic() and the helpers)

import trimesh

from core.pipeline import s11_glb_preview as glb

OUT = FIXTURES / "rasterpipe" / "glb_archive"
ARCHIVE = FIXTURES / "rasterpipe" / "archive"
archive_cases = {c["name"]: c for c in json.loads((ARCHIVE / "cases.json").read_text(encoding="utf-8"))["p03"]}
archive_arrays = np.load(ARCHIVE / "arrays.npz")


def p03(name: str, key: str) -> np.ndarray:
    return np.array(archive_arrays[archive_cases[name]["changed"][key]["array"]])


def p03_cache(name: str, **extra: Any) -> dict[str, Any]:
    changed = archive_cases[name]["changed"]
    return {
        "material_source": "material_archive",
        "matched_rgb": p03(name, "matched_rgb"), "mask_solid": p03(name, "mask_solid"),
        "material_matrix": p03(name, "material_matrix"),
        "target_w": changed["target_w"], "target_h": changed["target_h"],
        "target_width_mm": archive_cases[name]["input"]["target_width_mm"], **extra,
    }


def caches() -> list[tuple[str, dict[str, Any]]]:
    replay = "hifi_photo_cache_m4n5_replay"
    y, x = np.mgrid[0:520, 0:1001]  # 520,520 pixels: reduced by 2, with an odd width
    big_rgb = np.stack([(x // 300) * 70, (y // 200) * 90, x * 0 + 40], axis=2).astype(np.uint8)
    big_mask = (x - 500) ** 2 + (y - 260) ** 2 < 250**2
    big_matrix = np.stack([(x // 300) % 3, (y // 200) % 2, (x // 250) % 4], axis=2).astype(np.int32)
    big_matrix[~big_mask] = -1
    identity = big_rgb.copy()
    identity[y < 100] = [1, 2, 3]
    return [
        # Display colours differ from the height identity (replayed replacements); int keys, an RGB triple, a
        # value that is not a colour and a missing one (grey).
        ("replay identity, int keys", p03_cache(
            replay, height_identity_rgb=p03(replay, "height_identity_rgb"), layer_height_mm=0.08,
            preview_colors={0: [240, 240, 240, 255], 1: [200, 30, 30], 2: "bad", 3: None})),
        # Air pixels (-1), 11 layers; original_matched_rgb as the identity; str keys and slot names; the layer
        # height of the archive.
        ("alpha 11 layers, slot names", p03_cache(
            "pixel_alpha_m2n11", original_matched_rgb=p03("pixel_alpha_m2n11", "original_matched_rgb"),
            material_layer_height_mm=0.04, slot_names=["PLA White", "PLA Black"],
            preview_colors={"0": [250, 251, 252, 255, 9], "PLA Black": [10, 11, 12, 200]})),
        # No identity (the display colours are used); colour configuration only.
        ("svg, color_conf", p03_cache(
            "svg_shapes_m3n5", color_conf={"preview": {0: [255, 255, 250, 255], "2": [20, 40, 200]},
                                           "slots": ["W", "Red", "Blue"]},
            layer_height_mm=0.1)),
        ("identity shape mismatch", p03_cache(
            "pixel_alpha_m2n11", height_identity_rgb=np.zeros((3, 3, 3), np.uint8),
            preview_colors={0: [1, 2, 3, 4]})),
        ("matrix shape mismatch", p03_cache(
            "svg_shapes_m3n5", material_matrix=np.zeros((2, 2, 5), np.int32))),
        ("not an archive", {**p03_cache("svg_shapes_m3n5"), "material_source": "lut"}),
        ("reduced", {"material_source": "material_archive", "matched_rgb": big_rgb, "mask_solid": big_mask,
                     "material_matrix": big_matrix, "height_identity_rgb": identity, "target_w": 1001,
                     "target_h": 520, "target_width_mm": 100.1,
                     "preview_colors": {0: [230, 230, 230, 255], 1: [180, 20, 20, 255], 2: [20, 20, 180, 255],
                                        3: [200, 200, 20, 255]}}),
    ]


def describe_cache(cache: dict[str, Any]) -> dict[str, Any]:
    return {k: (base.ref(v) if isinstance(v, np.ndarray) else v) for k, v in cache.items()}


def main() -> None:
    glb._V2_IMPORT_OK = glb._V2_IMPORT_ERROR = None
    glb._V2_REQUESTED_UNAVAILABLE_LOGGED = False
    glb._get_v2_mesh_kernel_modules.cache_clear()
    modules = {k: v for k, v in sys.modules.items() if k.split(".")[0] != "rasterio"}
    finders = [base.WithoutRasterio(finder) for finder in sys.meta_path]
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
        for name, cache in caches():
            warnings.clear()
            exported.clear()
            exported_bytes.clear()
            export_calls.clear()
            record: dict[str, Any] = {"name": name, "cache": describe_cache(cache)}
            work = dict(cache)
            path = glb.generate_segmented_glb(work, output_path="preview.glb")
            record["exported"] = path is not None
            record["warnings"] = list(warnings)
            record["contour_keys"] = list((work.get("color_contours") or {}).keys())
            record["color_contours"] = work.get("color_contours") or {}
            if exported:
                scene = exported[0]
                record["geometry"] = [
                    {"name": geometry, "vertices": base.ref(np.asarray(mesh.vertices)),
                     "faces": base.ref(np.asarray(mesh.faces)), "metadata": dict(mesh.metadata),
                     "visual": base.visual(mesh)}
                    for geometry, mesh in scene.geometry.items()]
                record["nodes"] = sorted([node, scene.graph[node][1]] for node in scene.graph.nodes_geometry)
                data = exported_bytes[0]
                record["glb"] = {"bytes": base.ref(np.frombuffer(data, dtype=np.uint8)),
                                 "sha256": hashlib.sha256(data).hexdigest(), "export": export_calls[0]}
            cases.append(record)

    text = json.dumps(cases, default=str)
    for bad in ("/Users/", "/private/", "/var/folders/"):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    save_npz(OUT / "arrays.npz", **base.arrays)
    save_json(OUT / "cases.json", {"cases": cases})
    write_manifest(OUT, source="Upstream ec3df716 results for P03 archive results and synthetic input",
                   license="AGPL-3.0-only")
    for case in cases:
        print(case["name"], "exported:", case["exported"], "geometry:",
              [g["name"] for g in case.get("geometry", [])],
              "warnings:", [w["extra"].get("event") for w in case["warnings"]])
    print(len(base.arrays), "arrays,", (OUT / "arrays.npz").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
