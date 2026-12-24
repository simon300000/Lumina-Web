# SPDX-License-Identifier: AGPL-3.0-only
"""References for the optional parts of web/src/core/vector_engine/mesh.ts (build_mesh):
relief (colour and heightmap heights), coating, fridge-magnet cavities, the outline frame with a
shared or separate backing, face-up printing, recipes with fewer layers than the LUT, and one
5-Color Extended case. Settings follow what _run_vector_branch passes for /generate
(vector_branch.py:1735-1765, 2085-2121): the processor fields enable_coating,
coating_height_mm (resolve_coating_height_mm), coating_material (the resolved
ExportMaterial "Coating"), enable_outline, outline_width_mm, enable_fridge_magnet and
fridge_magnets (FridgeMagnetItem dicts), and the build_mesh arguments enable_relief,
height_mode, color_height_map, heightmap_path and heightmap_max_height. Fridge magnets
fit the backing as the request validator requires.

The records and the acceptance rules are those of gen_vector_build_mesh.py (same
helpers). The heightmap is read by the original HeightmapLoader; the web side reads the
same file with its own loader."""
from __future__ import annotations

import sys

import numpy as np
import shapely
import trimesh
from oracle_common import FIXTURES, ROOT, deterministic, save_json, save_npz, write_manifest

import gen_vector_build_mesh as base
from core.export_materials import ExportMaterial
from core.heightmap_loader import HeightmapLoader
from core.layered_coordinate_domain import LAYERED_COORDINATE_DOMAIN_KEY
from core.print_layers import resolve_coating_height_mm
from core.vector_engine import VectorProcessor, relief_frame_bands
from geos_common import Pool

OUT = FIXTURES / "vector_build_mesh_options"
SVG = ROOT / "tests/fixtures/common/svg"
LUTS = ROOT / "tests/fixtures/common/luts"
HEIGHTMAP = "tests/fixtures/common/images/heightmap.png"
RYBW = ("rybw4.npy", "4-Color (RYBW)")
OUTLINE = {"enable_outline": True, "outline_width_mm": 2.0}
SEPARATE = {"separate_backing": True}
EXT5 = ("ext5.npy", "5-Color Extended")
COATING = ExportMaterial("Coating", "PLA", (200, 200, 200))
ROUND = {"id": "m1", "shape": "round", "preset_key": "round_10x2", "diameter_mm": 10.0,
         "thickness_mm": 2.0, "center_x_mm": -12.0, "center_y_mm": 4.0}
RECT = {"id": "m2", "shape": "rect", "preset_key": "rect_8x5x1.5", "width_mm": 8.0, "height_mm": 5.0,
        "thickness_mm": 1.5, "center_x_mm": 14.0, "center_y_mm": -6.0}
EDGE = {"id": "m3", "shape": "round", "preset_key": "round_12x1", "diameter_mm": 12.0,
        "thickness_mm": 1.0, "center_x_mm": 27.0, "center_y_mm": 0.0}  # partly outside the artwork


def heights(analysis) -> dict[str, float]:
    """Colour heights for the first three distinct height colours, keys in three spellings."""
    keys: list[str] = []
    for item in analysis.matched_shapes:
        rgb = item.get("height_identity_rgb") or item.get("matched_rgb") or item.get("color")
        key = f"#{int(rgb[0]):02x}{int(rgb[1]):02x}{int(rgb[2]):02x}"
        if key not in keys:
            keys.append(key)
    spelled = [keys[0], keys[1][1:].upper(), f"  {keys[2]}  "] if len(keys) >= 3 else keys
    return dict(zip(spelled, [2.0, 3.04, 1.0]))


CASES = {
    "relief_color": dict(svg="basic_shapes", lut=RYBW, structure="Single-sided", thickness=1.2,
                         build={"enable_relief": True, "height_mode": "color", "color_height_map": heights}),
    "relief_heightmap": dict(svg="occlusion", lut=RYBW, structure="Single-sided", thickness=1.2,
                             build={"enable_relief": True, "height_mode": "heightmap",
                                    "heightmap_path": HEIGHTMAP, "heightmap_max_height": 4.0}),
    "relief_coating_magnets": dict(svg="basic_shapes", lut=RYBW, structure="Single-sided", thickness=3.2,
                                   processor={"enable_coating": True, "enable_fridge_magnet": True,
                                              "fridge_magnets": [ROUND, RECT]},
                                   build={"enable_relief": True, "height_mode": "color", "color_height_map": heights}),
    "coating_double": dict(svg="basic_shapes", lut=RYBW, structure="Double-sided", thickness=1.2,
                           processor={"enable_coating": True}),
    "coating_outline_single": dict(svg="holes", lut=RYBW, structure="Single-sided", thickness=1.2,
                                   processor={"enable_coating": True, "enable_outline": True, "outline_width_mm": 2.0}),
    "magnets_single": dict(svg="touching", lut=RYBW, structure="Single-sided", thickness=2.8,
                           processor={"enable_fridge_magnet": True, "fridge_magnets": [ROUND, RECT, EDGE]}),
    "five_color_coating": dict(svg="basic_shapes", lut=EXT5, structure="Double-sided", thickness=1.2,
                               processor={"enable_coating": True}),
    "outline_double": dict(svg="holes", lut=RYBW, structure="Double-sided", thickness=1.2, processor=OUTLINE),
    "outline_separate_down": dict(svg="basic_shapes", lut=RYBW, structure="Single-sided", thickness=1.2, merge=False,
                                  processor=OUTLINE, build=SEPARATE),
    "outline_separate_through": dict(svg="basic_shapes", lut=RYBW, structure="Single-sided", thickness=1.2, merge=False,
                                     processor=OUTLINE, build={**SEPARATE, "outline_through_backing": True}),
    "outline_separate_up_magnet": dict(svg="touching", lut=RYBW, structure="Single-sided", thickness=2.8, merge=False,
                                       processor={**OUTLINE, "face_orientation": "up", "enable_fridge_magnet": True,
                                                  "fridge_magnets": [ROUND, RECT]}, build=SEPARATE),
    "outline_separate_double": dict(svg="holes", lut=RYBW, structure="Double-sided", thickness=1.2, merge=False,
                                    processor={**OUTLINE, "enable_coating": True}, build=SEPARATE),
    "outline_inner_only": dict(svg="holes", lut=RYBW, structure="Single-sided", thickness=1.2,
                               processor={**OUTLINE, "outline_width_mm": 0.0, "inner_outline_width_mm": 1.0}),
    "face_up_coating_outline": dict(svg="basic_shapes", lut=RYBW, structure="Single-sided", thickness=1.2,
                                    processor={**OUTLINE, "face_orientation": "up", "enable_coating": True}),
    "short_down_split": dict(svg="basic_shapes", lut=RYBW, structure="Single-sided", thickness=1.2, merge=False, short=True,
                             build={**SEPARATE, "split_backing": True}),
    "short_up": dict(svg="basic_shapes", lut=RYBW, structure="Single-sided", thickness=1.2, short=True,
                     processor={"face_orientation": "up"}),
    "short_double": dict(svg="basic_shapes", lut=RYBW, structure="Double-sided", thickness=1.2, short=True),
    "short_everywhere": dict(svg="holes", lut=RYBW, structure="Single-sided", thickness=1.2, short="all"),
    "short_relief": dict(svg="basic_shapes", lut=RYBW, structure="Single-sided", thickness=1.2, short=True,
                         build={"enable_relief": True, "height_mode": "color", "color_height_map": heights}),
    "relief_outline_separate": dict(svg="basic_shapes", lut=RYBW, structure="Single-sided", thickness=1.2, merge=False,
                                    processor={**OUTLINE, "enable_coating": True},
                                    build={**SEPARATE, "enable_relief": True, "height_mode": "color",
                                           "color_height_map": heights}),
    "relief_outline_through": dict(svg="holes", lut=RYBW, structure="Single-sided", thickness=1.2, processor=OUTLINE,
                                   build={"enable_relief": True, "height_mode": "color", "color_height_map": heights}),
    # As the large-format path does: the runs are prepared first, with the decoded heightmap.
    "relief_prepared": dict(svg="occlusion", lut=RYBW, structure="Single-sided", thickness=1.2, merge=False, prepared=True,
                            processor=OUTLINE,
                            build={**SEPARATE, "enable_relief": True, "height_mode": "heightmap",
                                   "heightmap_max_height": 4.0}),
}
ONLY = sys.argv[1:]


def plain_settings(spec: dict, build: dict) -> dict:
    return {"svg": spec["svg"], "lut": spec["lut"][0], "color_mode": spec["lut"][1], "structure": spec["structure"],
            "thickness_mm": spec["thickness"], "processor": spec.get("processor", {}), "build": build,
            "merge": spec.get("merge", True)}


def run_case(name: str, spec: dict) -> dict:
    pool = Pool()
    lut, color_mode = spec["lut"]
    processor = VectorProcessor(str(LUTS / lut), color_mode)
    extra = spec.get("processor", {})
    processor.enable_fridge_magnet = bool(extra.get("enable_fridge_magnet", False))
    processor.fridge_magnets = list(extra.get("fridge_magnets", []))
    enable_coating = bool(extra.get("enable_coating", False))
    processor.coating_height_mm = resolve_coating_height_mm(0.08) if enable_coating else 0.0
    processor.enable_coating = processor.coating_height_mm > 0
    processor.coating_material = COATING if enable_coating else None
    processor.enable_outline = bool(extra.get("enable_outline", False))
    processor.outline_width_mm = float(extra.get("outline_width_mm", 2.0))
    processor.auto_dynamic_range = False
    processor.inner_outline_width_mm = extra.get("inner_outline_width_mm")
    processor.face_orientation = extra.get("face_orientation")
    processor._merge_backing_into_material = spec.get("merge", True)
    analysis = processor.analyze_svg(svg_path=str(SVG / f"{spec['svg']}.svg"), target_width_mm=base.WIDTH_MM,
                                     color_replacements=None)
    if spec.get("short"):
        for index, item in enumerate(analysis.matched_shapes):
            if spec["short"] == "all" or index % 2 == 0:
                item["recipe"] = [*item["recipe"][:3 + index % 3 // 2], *([-1] * (2 - index % 3 // 2))]
    build = {key: (value(analysis) if callable(value) else value) for key, value in spec.get("build", {}).items()}
    case = {"name": name, "settings": plain_settings(spec, build), "analysis": base.record_analysis(pool, analysis)}
    case["analysis"]["shape_colors"] = [
        [int(c) for c in (item.get("height_identity_rgb") or item.get("matched_rgb") or item.get("color"))]
        for item in analysis.matched_shapes]
    kwargs = {"enable_relief": None, "height_mode": None, "color_height_map": None, "heightmap_path": None,
              "heightmap_max_height": None, **build}
    if kwargs["heightmap_path"]:
        kwargs["heightmap_path"] = str(ROOT / kwargs["heightmap_path"])
    if spec.get("prepared"):
        gray = HeightmapLoader.load_and_validate(str(ROOT / HEIGHTMAP))["grayscale"]
        analysis.matched_shapes = VectorProcessor.prepare_relief_runs(
            analysis.matched_shapes, num_layers=analysis.num_layers, layer_h=0.08, num_channels=analysis.num_channels,
            scale_factor=analysis.scale_factor, default_height_mm=spec["thickness"], height_mode=build["height_mode"],
            color_height_map=None, heightmap_path=None, heightmap_max_height=build["heightmap_max_height"],
            bbox=analysis.bbox, heightmap_gray=gray)
        kwargs["frame_bands"] = relief_frame_bands(analysis.matched_shapes, len(analysis.slot_names), through=False)
        case["prepared"] = {
            "shapes": [[item["relief_layers"], item["relief_backing_layers"],
                        [[ch, [list(run) for run in runs]] for ch, runs in item["relief_runs"].items()]]
                       for item in analysis.matched_shapes],
            "frame_bands": [[band.start, band.stop, band.owner] for band in kwargs["frame_bands"]]}
    base.calls.clear()
    base.structures.clear()
    base.recording = True
    try:
        scene = processor.build_mesh(analysis=analysis, thickness_mm=spec["thickness"], structure_mode=spec["structure"],
                                     backing_color_id=0, **kwargs)
        case["materials"] = [base.describe(key, mesh) for key, mesh in scene.geometry.items()]
        case["scene_domain"] = scene.metadata.get(LAYERED_COORDINATE_DOMAIN_KEY)
        case["preview_colors_after"] = {str(k): [int(c) for c in v] for k, v in analysis.preview_colors.items()}
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        case["error"] = [type(error).__name__, str(error)]
    finally:
        base.recording = False
    case["calls"] = list(base.calls)
    case["structure_plans"] = [{
        "outline_width_mm": item["outline_width_mm"], "inner_outline_width_mm": item["inner_outline_width_mm"],
        "body": pool.add(item["plan"].body), "envelope": pool.add(item["plan"].envelope),
        "outline": pool.add(item["plan"].outline), "mm_per_unit": float(item["plan"].mm_per_unit),
        "precision_grid": float(item["plan"].precision_grid),
    } for item in base.structures]
    save_npz(OUT / f"{name}.npz", **pool.arrays("pool"))
    return case


def main() -> None:
    deterministic()
    cases = [run_case(name, spec) for name, spec in CASES.items() if not ONLY or name in ONLY]
    for case in cases:
        print(case["name"], case.get("error"), [(m["name"], m["vertex_count"], m["face_count"], round(m["volume"], 6))
                                                for m in case.get("materials", [])],
              "calls:", len(case["calls"]), "plans:", len(case["structure_plans"]))
    if not ONLY:
        save_json(OUT / "cases.json", {"cases": cases})
        write_manifest(OUT, source="generated by tools/oracle/gen_vector_build_mesh_options.py from SVGs in "
                       "tests/fixtures/common/svg, with tests/fixtures/common/luts/{rybw4,ext5}.npy and "
                       "tests/fixtures/common/images/heightmap.png", license="AGPL-3.0-only",
                       extra={"shapely": shapely.__version__, "trimesh": trimesh.__version__, "numpy": np.__version__})


if __name__ == "__main__":  # material meshes are built in spawned processes
    main()
