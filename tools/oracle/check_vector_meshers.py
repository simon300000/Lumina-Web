# SPDX-License-Identifier: AGPL-3.0-only
"""Compares the two ways upstream e31d78c8 builds vector meshes: lumina_svg_core.build_layer_meshes (C++, the default)
and the Python fallback, which web/ ports. Writes no reference; prints one line per part and a summary.

    ORACLE_DATA=vector-meshers tools/oracle/run.sh python tools/oracle/check_vector_meshers.py [name filter]

Runs generate_final_model twice and stops before the 3MF export. For each part of the scene: volume, bounding box,
closed and consistently oriented surface, the Z planes, and the area of the cross-section in the middle of every
interval between the Z planes of the model.
"""
from __future__ import annotations

import sys

import cv2
import numpy as np
import shapely
import trimesh
from oracle_common import DATA, FIXTURES, deterministic

deterministic()

from config import ModelingMode  # noqa: E402
from core import vector_engine as ve  # noqa: E402
from core.converter import generate_final_model, generate_preview_cached  # noqa: E402
from utils import bambu_3mf_writer as writer  # noqa: E402

LUT = str(FIXTURES / "common" / "luts" / "rybw4.npy")
MODE = "4-Color (RYBW)"
native = ve._materialize_native_layer_meshes
used: list[bool] = []


class Captured(BaseException):
    pass


def capture(*_args, scene, **_kwargs):
    raise Captured(scene)


writer.export_scene_with_bambu_metadata = capture


def traced(*args, **kwargs):
    result = native(*args, **kwargs)
    used.append(result is not None)
    return result


def svg_path(name: str) -> str:
    for folder in ("common/svg", "vector_extra_svg", "legacysvg/inputs"):
        path = FIXTURES / folder / f"{name}.svg"
        if path.exists():
            return str(path)
    raise FileNotFoundError(name)


def scene_of(svg: str, use_native: bool, options: dict) -> trimesh.Scene | str:
    deterministic()
    ve._materialize_native_layer_meshes = traced if use_native else lambda *a, **k: None
    args = {"structure_mode": "Double-sided", "spacer_thick": 1.2, **options}
    loop = args.pop("add_loop", False)
    try:
        result = generate_final_model(
            svg_path(svg), LUT, 60.0, args.pop("spacer_thick"), args.pop("structure_mode"), MODE, loop, 4.0, 8.0, 2.5,
            None, modeling_mode=ModelingMode.VECTOR, quantize_colors=48, **args)
        return f"not exported: {result[3]}"
    except Captured as captured:
        return captured.args[0]
    except Exception as error:
        return f"{type(error).__name__}: {error}"


def section_area(mesh: trimesh.Trimesh, z: float) -> float:
    """The signed area enclosed by the oriented segments where the surface crosses the height z."""
    points = mesh.triangles
    above = points[:, :, 2] > z
    count = above.sum(axis=1)
    crossing = (count == 1) | (count == 2)
    points, above, count = points[crossing], above[crossing], count[crossing]
    if not len(points):
        return 0.0
    lone = np.where(count == 1, np.argmax(above, axis=1), np.argmin(above, axis=1))
    rows = np.arange(len(points))
    a, b, c = points[rows, lone], points[rows, (lone + 1) % 3], points[rows, (lone + 2) % 3]
    cut = lambda p, q: p + (q - p) * ((z - p[:, 2]) / (q[:, 2] - p[:, 2]))[:, None]  # noqa: E731
    start, end = cut(a, b), cut(a, c)
    sign = np.where(count == 1, 1.0, -1.0)
    return float(np.sum(sign * (start[:, 0] * end[:, 1] - start[:, 1] * end[:, 0])) / 2)


def z_planes(mesh: trimesh.Trimesh) -> np.ndarray:
    z = np.unique(mesh.vertices[:, 2])
    return z[np.concatenate([[True], np.diff(z) > 1e-7])]


def cases(wanted: str) -> list[tuple[str, str, dict]]:
    ramp = (np.add.outer(np.arange(240), np.arange(320)) * 255 // 558).astype(np.uint8)
    heightmap = str(DATA / "ramp.png")
    cv2.imwrite(heightmap, ramp)
    down, up = {"structure_mode": "Single-sided"}, {"structure_mode": "Single-sided", "face_orientation": "up"}
    apart = {"separate_backing": True, "separate_backing_color_id": 0}
    line = {"enable_outline": True, "outline_width": 2.0}
    both = {**line, "enable_inner_outline": True, "inner_outline_width": .6}
    out = []
    for svg in ("basic_shapes", "occlusion", "holes", "touching", "nested_viewbox", "use_transform", "compound",
                "legacy_shapes", "default-output"):
        if not (svg.startswith(wanted.split("/")[0])):
            continue
        _image, cache, _status = generate_preview_cached(
            svg_path(svg), LUT, 60.0, MODE, modeling_mode=ModelingMode.VECTOR, quantize_colors=48)
        # A magnet in the widest place of the body; positions are from the centre of its bounding box, Y up.
        body = shapely.from_wkb(cache["keychain_vector_body"].tobytes())
        unit = cache["keychain_vector_mm_per_unit"]
        radius = shapely.maximum_inscribed_circle(body, tolerance=.01)
        low_x, low_y, high_x, high_y = body.bounds
        x = (radius.coords[0][0] - (low_x + high_x) / 2) * unit
        y = (radius.coords[0][1] - (low_y + high_y) / 2) * unit
        magnet = {"enable_fridge_magnet": True, "spacer_thick": 3.2, "fridge_magnets": [
            {"id": "m", "shape": "round", "diameter_mm": radius.length * unit, "thickness_mm": 1.0,
             "center_x_mm": x, "center_y_mm": -y}]}
        colors = np.unique(cache["matched_rgb"][cache["mask_solid"]], axis=0)
        heights = {"#%02x%02x%02x" % tuple(c): 1.6 + .37 * (i % 5) for i, c in enumerate(colors)}
        relief = {**down, "enable_relief": True, "color_height_map": heights}
        out += [(f"{svg}/{name}", svg, options) for name, options in {
            "double": {}, "down": down, "up": up, "coating": {**down, "enable_coating": True},
            "outline": {**down, **line}, "outline_two_widths": {**down, **both}, "outline_double": line,
            "apart": {**down, **apart}, "apart_outline": {**down, **apart, **line},
            "apart_outline_through": {**down, **apart, **line, "outline_through_backing": True},
            "split_outline": {**down, **apart, **line, "backing_output": "separate_project"},
            "relief": relief, "relief_outline": {**relief, **line}, "relief_apart_outline": {**relief, **apart, **line},
            "relief_heightmap": {**down, "enable_relief": True, "height_mode": "heightmap", "heightmap_path": heightmap,
                                 "heightmap_max_height": 3.0},
            "magnet": {**down, **magnet}, "loop_outline": {**down, **line, "add_loop": True},
        }.items()]
    return out


def main() -> None:
    wanted = sys.argv[1] if len(sys.argv) > 1 else ""
    worst = {"volume_rel": 0.0, "bounds_mm": 0.0, "area_mm2": 0.0, "z_mm": 0.0}
    odd: list[str] = []
    parts = runs = same_count = same_mesh = fallbacks = 0
    for name, svg, options in cases(wanted):
        if wanted not in name:
            continue
        used.clear()
        fast, slow = scene_of(svg, True, options), scene_of(svg, False, options)
        runs += 1
        if isinstance(fast, str) or isinstance(slow, str):
            print(name, "|", fast, "|", slow, flush=True)
            if str(fast) != str(slow):
                odd.append(f"{name}: different outcome")
            continue
        if not used or not all(used):
            fallbacks += 1
            print(name, "the C++ way was not used", used, flush=True)
        if list(fast.geometry) != list(slow.geometry):
            odd.append(f"{name}: parts {list(fast.geometry)} / {list(slow.geometry)}")
            continue
        edges = np.unique(np.round(np.concatenate([z_planes(m) for m in slow.geometry.values()]), 6))
        for part, a in fast.geometry.items():
            b = slow.geometry[part]
            parts += 1
            volume = abs(a.volume - b.volume) / max(abs(b.volume), 1e-9)
            bounds = float(np.abs(a.bounds - b.bounds).max())
            pa, pb = z_planes(a), z_planes(b)
            z = float(np.abs(pa - pb).max()) if len(pa) == len(pb) else np.inf
            areas = [(section_area(a, m), section_area(b, m)) for m in (edges[1:] + edges[:-1]) / 2]
            area = max(abs(x - y) for x, y in areas)
            tight = [(m.is_watertight, m.is_winding_consistent) for m in (a, b)]
            same_count += len(a.faces) == len(b.faces)
            same_mesh += a.vertices.shape == b.vertices.shape and bool(
                np.array_equal(a.faces, b.faces) and np.allclose(a.vertices, b.vertices, rtol=0, atol=1e-9))
            for key, value in (("volume_rel", volume), ("bounds_mm", bounds), ("area_mm2", area), ("z_mm", z)):
                worst[key] = max(worst[key], value)
            line = (f"{name} {part}: volume {b.volume:.4f} rel {volume:.1e} bounds {bounds:.1e} z {len(pb)} {z:.1e} "
                    f"area {area:.1e} closed {tight[0]}/{tight[1]} triangles {len(a.faces)}/{len(b.faces)}")
            print(line, flush=True)
            if volume > 1e-6 or bounds > 1e-5 or z > 1e-6 or area > 1e-4 or tight[0] != tight[1] or not all(tight[1]):
                odd.append(line)
    print(f"\n{runs} runs, {parts} parts, {same_count} with the same number of triangles ({same_mesh} the same "
          f"mesh), "
          f"{fallbacks} runs without C++; worst {worst}")
    print("outside the limits (volume 1e-6, bounds 1e-5 mm, z 1e-6 mm, area 1e-4 mm2, closed):", len(odd))
    for line in odd:
        print("  ", line)


if __name__ == "__main__":
    main()
