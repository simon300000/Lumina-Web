# SPDX-License-Identifier: AGPL-3.0-only
"""References for core/outline_preview.py and core/relief_preview_layers.py (upstream e31d78c8).

    tools/oracle/run.sh python tools/oracle/gen_preview_layers.py

Writes tests/fixtures/preview_layers/{cases.json,arrays.npz,manifest.json}. Arrays in cases.json are
{"array": key in arrays.npz}. An error is [type, message].
  outline  build_outline_preview: the arguments, the cache, and the response. `positions` is float32.
  walls    build_relief_wall_layers: the same, with `rgba` and `cell_indices` as decompressed uint8 bytes.
"""
from __future__ import annotations

import base64
import zlib
from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

import shapely
from shapely.geometry import Point, Polygon, box

from config import LUTMetadata
from core.outline_preview import build_outline_preview
from core.relief_preview_layers import build_relief_wall_layers

OUT = FIXTURES / "preview_layers"
arrays: dict[str, np.ndarray] = {}


def enc(value: Any) -> Any:
    if isinstance(value, np.ndarray):
        key = array_digest(value)[:16]
        arrays.setdefault(key, np.array(value))
        return {"array": key}
    if isinstance(value, LUTMetadata):
        return {"lut_metadata": value.to_dict()}
    if isinstance(value, dict):
        return {str(k): enc(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [enc(v) for v in value]
    return value


def run(function, *args, **kwargs) -> dict:
    try:
        return {"result": function(*args, **kwargs)}
    except Exception as error:  # an error is also a result
        return {"error": [type(error).__name__, str(error)]}


# ---------------------------------------------------------------- outline
def ellipse(h: int, w: int) -> np.ndarray:
    y, x = np.mgrid[:h, :w]
    return ((x - w * .55) / (w * .4)) ** 2 + ((y - h * .45) / (h * .38)) ** 2 < 1


def raster_cache(h: int = 40, w: int = 52, layers: int = 5) -> dict:
    solid = ellipse(h, w)
    solid[h // 3:h // 2, w // 2:w // 2 + 8] = False
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    rgb[:, : w // 2] = [0xE8, 0x4C, 0x73]
    rgb[:, w // 2:] = [0x20, 0xA0, 0x40]
    matrix = np.ones((h, w, layers), dtype=np.int16)
    matrix[:, w // 2:] = [2, 2, 0, -1, -1][:layers]
    return {"mask_solid": solid, "matched_rgb": rgb, "material_matrix": matrix, "pixel_scale": .2,
            "target_width_mm": w * .2, "slot_names": ["White", "Pink", "Green"], "material_source": "lut"}


def vector_cache(**extra) -> dict:
    cache = raster_cache()
    body = shapely.union_all([
        Point(5, 4).buffer(3.2, quad_segs=6).difference(box(4, 3, 6, 5)), Polygon([(8, 6), (10, 6.4), (8.8, 7.6)]),
    ])
    unit = .5
    cache["keychain_vector_body"] = np.frombuffer(shapely.to_wkb(shapely.affinity.scale(body, 1 / unit, 1 / unit, origin=(0, 0))), dtype=np.uint8)
    cache["keychain_vector_mm_per_unit"] = unit
    cache["glb_renderer"] = "v2"
    return {**cache, **extra}


BASE = dict(width=1.0, scale_x=1.0, scale_y=1.0, pitch=.08, backing=1.2, optical=.4, face="down")
HEIGHTS = {"#e84c73": 2.0, "#20A040": 1.5}
POINTS = np.array([[.3, .4], [.8, .5], [.55, .4], [.02, .02], [1.0, .5]])


def gradient(h: int, w: int) -> np.ndarray:
    return (np.add.outer(np.arange(h), np.arange(w)) * 255 // (h + w - 2)).astype(np.uint8)


def outline_cases() -> list[tuple]:
    r, v = raster_cache, vector_cache
    backing = np.zeros((40, 52), dtype=bool)
    backing[2:6, 3:20] = True
    points = {"vector_relief_points": POINTS}
    inner_only = dict(enable_outline=False, enable_inner_outline=True, inner_outline_width=.6)
    cases = []
    for kind, cache in (("raster", r), ("vector", v)):
        cases += [
            (f"{kind}_down", cache(), None, {}),
            (f"{kind}_up_magnet_step", cache(), None, dict(face="up", backing=.2, pitch=.08)),
            (f"{kind}_double_off_step", cache(), None, dict(face="double", pitch=.1, backing=.96, optical=.5)),
            (f"{kind}_wire", cache(), None, dict(wire=.6)),
            (f"{kind}_scaled", cache(), None, dict(scale_x=1.7, scale_y=.6)),
            (f"{kind}_inner_only", cache(), None, inner_only),
            (f"{kind}_two_widths", cache(), None, dict(width=1.5, enable_inner_outline=True, inner_outline_width=.5)),
            (f"{kind}_outer_only", cache(), None, dict(enable_inner_outline=False)),
            (f"{kind}_no_outline", cache(), None, dict(enable_outline=False)),
            (f"{kind}_backing_mask", {**cache(), "backing_mask": backing}, None, {}),
            (f"{kind}_relief_colors", cache(), None, dict(heights=HEIGHTS)),
            (f"{kind}_relief_identity", {**cache(), "height_identity_rgb": cache()["matched_rgb"][:, ::-1].copy()},
             None, dict(heights=HEIGHTS)),
            (f"{kind}_relief_heightmap", cache(), gradient(40, 52), dict(heightmap_max=3.0)),
            (f"{kind}_relief_heightmap_resized", cache(), gradient(90, 130), dict(heightmap_max=3.0, scale_x=2.0)),
            (f"{kind}_empty_heights", cache(), None, dict(heights={})),
            (f"{kind}_empty", {**cache(), "mask_solid": np.zeros((40, 52), dtype=bool)}, None, {}),
        ]
    archive = {**r(), "material_source": "material_archive"}
    cases += [
        ("raster_no_pixel_scale", {k: x for k, x in r().items() if k != "pixel_scale"}, None, {}),
        ("raster_relief_archive", archive, None, dict(heights=HEIGHTS, backing=.8)),
        ("raster_too_wide", {**r(), "pixel_scale": .001}, None, dict(width=10.0)),
        ("vector_segmented", v(glb_renderer="segmented"), None, {}),
        ("vector_points_colors", v(**points), None, dict(heights=HEIGHTS)),
        ("vector_points_heightmap", v(**points), gradient(40, 52), dict(heightmap_max=3.0)),
        ("vector_points_heightmap_default", v(**points), gradient(77, 31), {}),
        ("vector_points_scaled", v(**points), gradient(77, 31), dict(heightmap_max=2.5, scale_x=1.5, scale_y=1.5)),
        ("vector_points_unused", v(**points), None, {}),
        ("vector_points_outside", v(vector_relief_points=np.array([[0., 0.]])), None, dict(heights=HEIGHTS)),
    ]
    return cases


def outline(name: str, cache: dict, gray: np.ndarray | None, options: dict) -> dict:
    options = {**BASE, **options}
    out = run(build_outline_preview, cache, gray, **options)
    if "result" in out:
        result = out["result"]
        result["positions"] = np.asarray(result["positions"], dtype=np.float32)
        result["indices"] = np.asarray(result["indices"], dtype=np.int64)
    return {"name": name, "cache": enc(cache), "gray": enc(gray), "options": options, **enc(out)}


# ---------------------------------------------------------------- side walls
def wall_cache(h: int, w: int, colors: int, *, conflict: bool = False, solid: float = 1.0, layers: int = 5) -> dict:
    rng = np.random.default_rng(h * 1000 + w + colors)
    palette = rng.choice(1 << 24, size=colors, replace=False)
    recipes = rng.integers(-1, 4, size=(colors, layers)).astype(np.int16)
    index = rng.integers(0, colors, size=(h, w))
    codes = palette[index]
    matrix = recipes[index]
    mask = rng.random((h, w)) < solid
    if conflict:
        mask[h // 2, w // 2] = True
        matrix[h // 2, w // 2, 0] = (matrix[h // 2, w // 2, 0] + 1) % 4
    return {
        "material_matrix": matrix, "mask_solid": mask,
        "matched_rgb": np.stack([codes >> 16, codes >> 8 & 255, codes & 255], axis=-1).astype(np.uint8),
        "slot_names": ["Blue", "Red", "Lime", "White"], "material_source": "lut", "layer_height_mm": .08,
        "preview_colors": {0: "#245eea", 1: "#fc4521", 2: [165, 204, 33, 255], 3: [250, 250, 250]},
        "backing_color_id": 3,
    }


def wall_cases() -> list[tuple]:
    small = wall_cache(3, 4, 5)
    without = lambda *keys: {k: v for k, v in small.items() if k not in keys}  # noqa: E731
    archive = {**small, "material_source": "material_archive"}
    legacy = LUTMetadata.from_dict({"base_channel_idx": 1, "layer_height_mm": .16})
    native = LUTMetadata.from_dict({"base_channel_idx": 1, "layer_height_mm": .16, "source_kind": "predictive_package"})
    return [
        ("small", small, {}),
        ("conflict", wall_cache(3, 4, 2, conflict=True), {}),
        ("downsampled", wall_cache(237, 411, 40), {}),
        ("downsampled_sparse", wall_cache(237, 411, 200, solid=.02), {}),
        ("downsampled_sparse_conflict", wall_cache(411, 237, 30, solid=.05, conflict=True), {}),
        ("half_edge", wall_cache(1, 320, 3, solid=.3), {}),
        ("colors_255", wall_cache(40, 60, 255), {}),
        ("colors_256", wall_cache(40, 60, 256), {}),
        ("no_solid", {**small, "mask_solid": np.zeros((3, 4), dtype=bool)}, {}),
        ("archive_slot", archive, dict(backing_slot=2, session_layer_height=.12)),
        ("archive_no_slot", archive, {}),
        ("lut_ignores_slot", small, dict(backing_slot=2)),
        ("session_height", without("layer_height_mm"), dict(session_layer_height=.12)),
        ("default_height", without("layer_height_mm"), {}),
        ("legacy_metadata", {**without("layer_height_mm"), "lut_metadata": legacy}, {}),
        ("native_metadata", {**without("layer_height_mm"), "lut_metadata": native}, {}),
        ("color_conf", {**without("slot_names", "preview_colors"), "color_conf": {
            "slots": ["Blue", "Red", "Lime", "White"],
            "preview": {0: [1, 2, 3, 255], 1: [4, 5, 6, 255], 2: [7, 8, 9, 255], 3: [9, 9, 9, 255]}}}, {}),
        ("bad_height", {**small, "layer_height_mm": 0.0}, {}),
        ("no_matrix", without("material_matrix"), {}),
        ("float_matrix", {**small, "material_matrix": small["material_matrix"].astype(np.float32)}, {}),
        ("other_grid", {**small, "mask_solid": np.ones((4, 3), dtype=bool)}, {}),
        ("negative_backing", {**small, "backing_color_id": -2}, {}),
        ("missing_color", {**small, "slot_names": ["Blue", "Red", "Odd name"], "preview_colors": {0: "#245eea"}}, {}),
    ]


def wall(name: str, cache: dict, options: dict) -> dict:
    out = run(build_relief_wall_layers, cache, **options)
    for key in ("rgba", "cell_indices"):
        if key in out.get("result", {}):
            out["result"][key] = np.frombuffer(zlib.decompress(base64.b64decode(out["result"][key])), dtype=np.uint8)
    return {"name": name, "cache": enc(cache), "options": options, **enc(out)}


def main() -> None:
    result = {"outline": [outline(*case) for case in outline_cases()], "walls": [wall(*case) for case in wall_cases()]}
    for kind, cases in result.items():
        for case in cases:
            shown = case.get("error") or {k: v for k, v in case["result"].items() if k not in ("recipe_colors",)}
            print(kind, case["name"], str(shown)[:220], flush=True)
    save_json(OUT / "cases.json", result)
    save_npz(OUT / "arrays.npz", **arrays)
    write_manifest(OUT, source="generated by this script", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
