# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the parts of core/pipeline/s11_glb_preview.py that choose colours and a mesh kernel.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_glb.py

Runs upstream e31d78c8 with synthetic input. Writes tests/fixtures/rasterpipe/glb/:
  helpers.json  pixel scale, downsampling, contours and the merge of rare colours
  kernels.json  the same masks with three settings:
    v1        LUMINA_GLB_KERNEL=v1
    fallback  no setting, and lumina_kernels cannot be imported
    default   no setting: the v2 kernel (lumina_kernels.trace_mask and manifold3d)
                For each: the requested kernel, the kernel that was used, all warnings and the meshes.
  arrays.npz    inputs and meshes of both files
The import failure only exists in this process: no import finder finds lumina_kernels, so Python itself raises
the error that it raises when the package is not installed.
"""
from __future__ import annotations

import os
import sys
from typing import Any
from unittest import mock

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

# Loaded before sys.modules is replaced below: manifold3d can be loaded only once.
import lumina_kernels  # noqa: E402, F401
import manifold3d  # noqa: E402, F401
from core.pipeline import s11_glb_preview as glb

OUT = FIXTURES / "rasterpipe" / "glb"
arrays: dict[str, np.ndarray] = {}


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.asarray(a)
    stored = a.astype(np.uint8) if a.dtype == np.bool_ else a
    key = array_digest(stored)[:16]
    arrays.setdefault(key, np.array(stored))
    return {"array": key, "dtype": a.dtype.str}


def helpers() -> dict[str, Any]:
    scales = []
    for width_mm in (60.0, 60, 0.0, -5.0, None, "12.5", "x", "nan", "inf", [], True):
        for pixels in (600, 0, -1, 7):
            scales.append({"args": [width_mm, pixels], "result": glb._resolve_glb_pixel_scale(width_mm, pixels)})
    factors = [{"pixels": n, "result": glb._resolve_glb_downsample_factor(n)} for n in (
        0, 1, 300_000, 499_999, 500_000, 500_001, 1_199_999, 1_200_000, 2_699_999, 2_700_000, 4_799_999,
        4_800_000, 64_000_000, 76_799_999, 76_800_000, 89_478_485)]

    contours = []
    y, x = np.mgrid[0:24, 0:30]
    rgb = np.stack([(x // 8) * 60, (y // 6) * 50, ((x + y) // 20) * 90], axis=2).astype(np.uint8)
    ring = np.hypot(x - 15, y - 12) < 10
    ring &= ~(np.hypot(x - 15, y - 12) < 4)
    thin = (x == 3) | (y == 20) | (x == y)
    big_y, big_x = np.mgrid[0:705, 0:711]  # 501,255 pixels: reduced by 2, with an odd size
    big = np.stack([(big_x // 240) * 80, (big_y // 360) * 100, big_x * 0], axis=2).astype(np.uint8)
    big_mask = (big_x - 350) ** 2 + (big_y - 350) ** 2 < 330**2
    for name, image, mask, width in [
        ("blocks", rgb, np.ones((24, 30), bool), 60.0), ("ring", rgb * 0 + 7, ring, 12.5),
        ("thin", rgb * 0, thin, None), ("empty mask", rgb, np.zeros((24, 30), bool), 60.0),
        ("other shape", rgb, np.ones((24, 29), bool), 60.0), ("reduced", big, big_mask, 71.1),
    ]:
        contours.append({"name": name, "rgb": ref(image), "mask": ref(mask), "width_mm": width,
                         "result": glb.extract_color_contours(image, mask, width)})
    assert glb.extract_color_contours(None, thin, 1.0) == {} == glb.extract_color_contours(rgb, None, 1.0)

    # Colours with equal counts: the unstable argsort decides which ones are kept. NumPy uses insertion
    # sort for up to 16 values, so the sizes are on both sides of that.
    merges = []
    rng = np.random.default_rng(11)
    for count in (3, 16, 17, 40, 200, 700):
        colors = np.unique(rng.integers(0, 256, (count * 2, 3), dtype=np.uint8), axis=0)[:count]
        for kind, counts in [
            ("equal", np.full(len(colors), 5)), ("two values", rng.integers(1, 3, len(colors))),
            ("different", rng.permutation(len(colors)) + 1),
        ]:
            for limit in sorted({1, 2, len(colors) // 2, min(128, len(colors) - 1), len(colors)}):
                counts = counts.astype(np.int64)
                merges.append({"name": f"{len(colors)} {kind}, keep {limit}", "colors": ref(colors),
                               "counts": ref(counts), "limit": limit,
                               "result": ref(glb._merge_low_frequency_colors(colors, counts, limit))})
    # A rare colour exactly between kept ones: argmin takes the first in the order of the kept colours.
    colors = np.array([[10, 0, 0], [20, 0, 0], [30, 0, 0], [20, 10, 0], [20, 0, 10]], dtype=np.uint8)
    for counts in ([9, 1, 8, 7, 6], [6, 1, 7, 8, 9], [5, 1, 5, 5, 5]):
        counts = np.array(counts, dtype=np.int64)
        merges.append({"name": f"equal distances {counts.tolist()}", "colors": ref(colors), "counts": ref(counts),
                       "limit": 4, "result": ref(glb._merge_low_frequency_colors(colors, counts, 4))})
    return {"pixel_scale": scales, "downsample_factor": factors, "contours": contours, "merge": merges}


class WithoutKernels:
    """An import finder that hides lumina_kernels from another finder."""

    def __init__(self, finder: Any) -> None:
        self.finder = finder

    def find_spec(self, name: str, path: Any = None, target: Any = None) -> Any:
        return None if name.split(".")[0] == "lumina_kernels" else self.finder.find_spec(name, path, target)


def kernels() -> list[dict[str, Any]]:
    y, x = np.mgrid[0:12, 0:14]
    masks = {
        "one pixel": (y == 3) & (x == 4),
        "block": (y > 1) & (y < 9) & (x > 2) & (x < 11),
        "hole": (y > 1) & (y < 9) & (x > 2) & (x < 11) & ~((y > 3) & (y < 6) & (x > 5) & (x < 8)),
        "diagonal contact": ((y < 4) & (x < 4)) | ((y >= 4) & (y < 8) & (x >= 4) & (x < 8)),
        "two parts": (x < 3) | (x > 9),
        "empty": x < 0,
    }
    # Many regions with holes, some of which touch at corners: the order of regions, rings and points matters to Manifold.
    noise = np.random.default_rng(1225)
    masks["noise 0.45"] = noise.random((70, 90)) < 0.45
    masks["noise 0.7"] = noise.random((70, 90)) < 0.7
    masks["checkerboard"] = np.indices((20, 21)).sum(axis=0) % 2 == 0
    rgba = np.array([10, 20, 30, 255], dtype=np.uint8)
    results = []
    for setting in ("v1", "fallback", "default"):
        glb._V2_IMPORT_OK = glb._V2_IMPORT_ERROR = None
        glb._V2_REQUESTED_UNAVAILABLE_LOGGED = False
        glb._get_v2_mesh_kernel_modules.cache_clear()
        used: list[str] = []
        warnings: list[dict[str, Any]] = []

        def record(name: str, function):
            def wrapper(*args, **kwargs):
                used.append(name)
                return function(*args, **kwargs)
            return wrapper

        def warning(message, *args, extra=None, **_):
            warnings.append({"message": message % args if args else message, "extra": extra or {}})

        modules, finders = dict(sys.modules), list(sys.meta_path)
        if setting == "fallback":
            modules = {k: v for k, v in modules.items() if k.split(".")[0] != "lumina_kernels"}
            finders = [WithoutKernels(finder) for finder in finders]
        environment = {k: v for k, v in os.environ.items() if k != "LUMINA_GLB_KERNEL"}
        if setting == "v1":
            environment["LUMINA_GLB_KERNEL"] = "v1"
        meshes = []
        with mock.patch.dict(os.environ, environment, clear=True), \
             mock.patch.dict(sys.modules, modules, clear=True), mock.patch.object(sys, "meta_path", finders), \
             mock.patch.object(glb, "_build_color_extruded_mesh_shapely_v1",
                               record("shapely_v1", glb._build_color_extruded_mesh_shapely_v1)), \
             mock.patch.object(glb, "_build_color_extruded_mesh_v2",
                               record("native_v2", glb._build_color_extruded_mesh_v2)), \
             mock.patch.object(glb._log, "warning", warning):
            requested = glb._resolve_kernel_choice()
            for name, mask in masks.items():
                used.clear()
                mesh = glb._build_color_extruded_mesh(mask, len(mask), 5, rgba)
                meshes.append({
                    "name": name, "mask": ref(mask), "used": list(used),
                    "mesh": None if mesh is None else {
                        "vertices": ref(mesh.vertices), "faces": ref(mesh.faces),
                        "face_colors": ref(mesh.visual.face_colors), "volume": float(mesh.volume),
                        "watertight": bool(mesh.is_watertight)},
                })
        results.append({"setting": setting, "requested": requested, "v2_import_ok": glb._V2_IMPORT_OK,
                        "warnings": warnings, "meshes": meshes})
    return results


def main() -> None:
    save_json(OUT / "helpers.json", helpers())
    results = kernels()
    save_json(OUT / "kernels.json", {"total_layers": 5, "rgba": [10, 20, 30, 255], "runs": results})
    save_npz(OUT / "arrays.npz", **arrays)
    write_manifest(OUT, source="Upstream e31d78c8 results for synthetic input (formulas and a fixed seed)",
                   license="AGPL-3.0-only")
    for run in results:
        print(run["setting"], "requested:", run["requested"], "v2 import:", run["v2_import_ok"],
              "used:", [m["used"] for m in run["meshes"]])
        for item in run["warnings"]:
            print("  warning:", item)
    v1, fallback = results[0]["meshes"], results[1]["meshes"]
    print("v1 and fallback have the same meshes:", v1 == fallback)
    print(len(arrays), "arrays,", (OUT / "arrays.npz").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
