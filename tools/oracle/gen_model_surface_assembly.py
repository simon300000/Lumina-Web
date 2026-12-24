# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/model_surface/{assembly,pipeline}.py from upstream at e31d78c8
(trimesh 5.2.2, shapely 2.2.0, manifold3d 3.5.5).

Run: tools/oracle/run.sh python tools/oracle/gen_model_surface_assembly.py
Needs tests/fixtures/model_surface/core (gen_model_surface.py) and tests/fixtures/common.
Writes tests/fixtures/model_surface/assembly/:
- models/: extra synthetic models written here (thin, sloped, hollow and overhanging parts);
- assembly.json: summaries of overlay scenes (level N per part, exact names, colours,
  materials and metadata), available depths, cutter reaches and errors.

Paths given to upstream are relative to tests/fixtures (the working directory), as in
gen_raster.py, so colour-mode names never come from the checkout path.
"""
from __future__ import annotations

import dataclasses
import os

import manifold3d as m3d
import numpy as np
import shapely.geometry as sg
import trimesh

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

from config import ModelingMode

deterministic()
OUT = FIXTURES / "model_surface" / "assembly"
MODELS = OUT / "models"
CORE_MODELS = "model_surface/core/models"

from core.model_surface.assembly import (  # noqa: E402
    _available_surface_depth_mm,
    _cutter_outward_reach_mm,
    _validate_pattern_component_embedment,
    apply_model_transform_to_overlay_scene,
    build_embedded_overlay_scene,
    cut_surface_pocket,
    orient_overlay_scene_for_print,
)
from core.model_surface.loader import load_model_surface_mesh  # noqa: E402
from core.model_surface.pipeline import build_surface_overlay_scene  # noqa: E402
from core.model_surface.selection import list_planar_surface_candidates  # noqa: E402


def outcome(function):
    try:
        return {"value": function()}
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        return {"error": [type(error).__name__, str(error)]}


def manifold_of(vertices, faces):
    return m3d.Manifold(m3d.Mesh64(np.array(vertices, np.float64), np.array(faces, np.uint64)))


def scalar_metadata(metadata):
    return {
        k: (list(v) if isinstance(v, tuple) else v)
        for k, v in metadata.items()
        if isinstance(v, (str, int, float, bool)) or (
            isinstance(v, (tuple, list)) and all(isinstance(i, (str, int, float)) for i in v))
    }


def part_metrics(mesh):
    parts = mesh.split(only_watertight=False)
    solid = manifold_of(mesh.vertices, mesh.faces)
    status = solid.status().name
    return {
        "volume": float(mesh.volume),
        "is_watertight": bool(mesh.is_watertight),
        "is_volume": bool(mesh.is_volume),
        "bounds": np.asarray(mesh.bounds, dtype=np.float64).reshape(-1).tolist(),
        "components": len(parts),
        "cavities": int(sum(1 for part in parts if part.volume < 0)),
        "genus": int(solid.genus()) if status == "NoError" else None,
        "manifold_status": status,
        "face_colors": np.unique(np.asarray(mesh.visual.face_colors), axis=0).tolist(),
        "metadata": scalar_metadata(mesh.metadata),
    }


def overlay_summary(result):
    return {
        "slot_names": list(result.slot_names),
        "preview_colors": [[k, list(v)] for k, v in result.preview_colors.items()],
        "project_slot_names": list(result.project_slot_names),
        "geometry_names": list(result.scene.geometry.keys()),
        "metadata": scalar_metadata(result.scene.metadata),
        "material_types": dict(result.scene.metadata.get("material_types") or {}),
        "parts": {name: part_metrics(mesh) for name, mesh in result.scene.geometry.items()},
    }


def load(name, directory=CORE_MODELS):
    return load_model_surface_mesh(f"{directory}/{name}").mesh


def top_footprint(mesh):
    """Footprint of the largest candidate facing +Z."""
    for candidate in list_planar_surface_candidates(mesh):
        if candidate.normal[2] > 0.99:
            return candidate.footprint
    raise RuntimeError("no upward candidate")


def side_footprint(mesh):
    for candidate in list_planar_surface_candidates(mesh):
        if abs(candidate.normal[2]) < 0.01:
            return candidate.footprint
    raise RuntimeError("no side candidate")


def box_mesh(lo, hi, color, name):
    mesh = trimesh.creation.box(bounds=[lo, hi])
    mesh.visual.face_colors = np.array(color, dtype=np.uint8)
    mesh.metadata["name"] = name
    return mesh


def pattern_scene(with_metadata=True):
    scene = trimesh.Scene()
    scene.add_geometry(box_mesh((0, 0, 0), (6.0, 4.0, 0.24), (200, 30, 40, 255), "Red"),
                       node_name="Red", geom_name="Red")
    scene.add_geometry(box_mesh((6.0, 0, 0), (10.0, 5.0, 0.4), (20, 40, 210, 255), "Blue"),
                       node_name="Blue", geom_name="Blue")
    if with_metadata:
        scene.metadata["model_surface_display_z_bounds_mm"] = (0.0, 0.4)
        scene.metadata["model_surface_display_layer_heights_mm"] = (0.08,) * 5
        scene.metadata["model_surface_logical_xy_bounds_mm"] = (0.0, 0.0, 10.0, 5.0)
    return scene


def footprint_dict(footprint):
    return dataclasses.asdict(footprint)


def assembly_cases():
    cases = []
    specs = [
        ("cube_top", "cube_binary.stl", top_footprint, {}),
        ("cube_side", "cube_binary.stl", side_footprint, {}),
        ("frame_hole_top", "frame_hole.stl", top_footprint, {}),
        ("cavity_top", "cavity.stl", top_footprint, {}),
        ("cube_uncut", "cube_binary.stl", top_footprint, {"allow_uncut_base": True}),
        ("cube_plain_scene", "cube_binary.stl", top_footprint, {"plain": True}),
        ("cube_zero_depth", "cube_binary.stl", top_footprint, {"pocket": 0.0}),
    ]
    for name, model, pick, options in specs:
        def run(model=model, pick=pick, options=options):
            mesh = load(model)
            footprint = pick(mesh)
            result = build_embedded_overlay_scene(
                base_mesh=mesh,
                pattern_scene=pattern_scene(with_metadata=not options.get("plain")),
                footprint=footprint,
                pocket_depth_mm=options.get("pocket", 0.4),
                base_slot_name="surface_base",
                base_color=(245, 245, 245),
                allow_uncut_base=options.get("allow_uncut_base", False),
            )
            summary = {"footprint": footprint_dict(footprint), "embedded": overlay_summary(result)}
            rotated = apply_model_transform_to_overlay_scene(
                result, {"rotation_deg": {"x": 15.0, "y": "-20", "z": 33.5}})
            summary["rotated"] = overlay_summary(rotated)
            summary["oriented_down"] = overlay_summary(orient_overlay_scene_for_print(rotated, "Down"))
            summary["oriented_up_same"] = orient_overlay_scene_for_print(rotated, "up") is rotated
            summary["identity_same"] = apply_model_transform_to_overlay_scene(
                result, {"rotation_deg": {"x": 0, "y": 1e-10}}) is result
            return summary
        cases.append({"name": name, "model": model, "result": outcome(run)})

    def transform_errors():
        mesh = load("cube_binary.stl")
        result = build_embedded_overlay_scene(
            base_mesh=mesh, pattern_scene=pattern_scene(), footprint=top_footprint(mesh),
            pocket_depth_mm=0.4, base_slot_name="surface_base", base_color=(1, 2, 3))
        return {
            "not_object": outcome(lambda: apply_model_transform_to_overlay_scene(result, {"rotation_deg": [1]})),
            "not_number": outcome(lambda: apply_model_transform_to_overlay_scene(
                result, {"rotation_deg": {"x": "abc"}})),
            "none_value": outcome(lambda: apply_model_transform_to_overlay_scene(
                result, {"rotation_deg": {"x": None}})),
            "bad_face": outcome(lambda: orient_overlay_scene_for_print(result, "sideways")),
        }

    cases.append({"name": "transform_errors", "result": outcome(transform_errors)})

    def thin():
        mesh = load("thin_plate.stl", "model_surface/assembly/models")
        return overlay_summary(build_embedded_overlay_scene(
            base_mesh=mesh, pattern_scene=pattern_scene(), footprint=top_footprint(mesh),
            pocket_depth_mm=0.4, base_slot_name="surface_base", base_color=(1, 2, 3)))

    cases.append({"name": "thin_plate", "result": outcome(thin)})

    def pocket():
        mesh = load("frame_hole.stl")
        cut = cut_surface_pocket(mesh, top_footprint(mesh), pocket_depth_mm=0.6)
        return part_metrics(cut)

    cases.append({"name": "cut_surface_pocket", "result": outcome(pocket)})
    return cases


def write_solid(name, solid):
    data = solid.to_mesh64()
    lines = [f"v {x!r} {y!r} {z!r}" for x, y, z in np.asarray(data.vert_properties)[:, :3].tolist()]
    lines += [f"f {a + 1} {b + 1} {c + 1}" for a, b, c in np.asarray(data.tri_verts).tolist()]
    (MODELS / name).write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_depth_models():
    def block(lo, hi):
        size = np.subtract(hi, lo).tolist()
        return m3d.Manifold.cube(size).translate(lo)

    base = block((0, 0, 0), (24, 16, 5))
    for name, gap in (("overhang_near", 0.01), ("overhang_far", 2.0)):
        roof = block((0, 0, 5 + gap), (10, 16, 8 + gap))
        write_solid(f"{name}.obj", base + block((0, 0, 4), (2, 16, 7 + gap)) + roof)
    write_solid("slit.obj", base - block((11.99, 2, -1), (12.01, 14, 4.8)))
    write_solid("cave.obj", base - m3d.Manifold.cylinder(18, 2.0, 2.0, 24).rotate((90, 0, 0)).translate((12, 17, 2.7)))
    section = m3d.CrossSection([np.array([[0.0, 0.0], [24.0, 4.7], [24.0, 5.0], [0.0, 5.0]])])
    write_solid("wedge.obj", section.extrude(16).rotate((90, 0, 0)).translate((0, 16, 0)))
    for name, depth in (("trough", 0.2), ("trough_deep", 1.5)):
        x = np.linspace(0, 24, 25)
        top = np.stack([x, 5 - depth * np.sin(np.pi * x / 24)], axis=1)
        outline = np.vstack([[[0, 0], [24, 0]], top[::-1]])
        write_solid(f"{name}.obj", m3d.CrossSection([outline]).extrude(16).rotate((90, 0, 0)).translate((0, 16, 0)))
        ridge = np.stack([x, 5 + depth * np.sin(np.pi * x / 24)], axis=1)
        outline = np.vstack([[[0, 0], [24, 0]], ridge[::-1]])
        write_solid(f"{name.replace('trough', 'ridge')}.obj",
                    m3d.CrossSection([outline]).extrude(16).rotate((90, 0, 0)).translate((0, 16, 0)))


def pocket_polygons(footprint):
    """The whole surface, a smaller rectangle, and two separate parts."""
    polygon = sg.Polygon(footprint.outer, footprint.holes)
    x0, y0, x1, y1 = polygon.bounds
    at = lambda a, b, c, d: sg.box(x0 + a * (x1 - x0), y0 + b * (y1 - y0), x0 + c * (x1 - x0), y0 + d * (y1 - y0))  # noqa: E731
    parts = [at(0.31, 0.22, 0.83, 0.71),
             sg.MultiPolygon([at(0.05, 0.1, 0.2, 0.9), at(0.61, 0.35, 0.93, 0.6)])]
    return [None, *(part.intersection(polygon) for part in parts)]


def depth_cases():
    write_depth_models()
    models = [(CORE_MODELS, name) for name in (
        "cube_binary.stl", "cavity.stl", "frame_hole.stl", "stepped.stl", "cylinder.stl", "cube_ascii.stl",
        "overlap_flush.obj", "overlap_hollow.obj", "overlap_cross.obj", "touching.obj", "small_hole.stl",
        "wavy_small.obj", "wavy_large.obj", "sphere.obj", "nested_three.obj", "cavity_outward.obj")]
    models += [("model_surface/assembly/models", name) for name in (
        "thin_plate.stl", "overhang_near.obj", "overhang_far.obj", "slit.obj", "cave.obj", "wedge.obj",
        "trough.obj", "trough_deep.obj", "ridge.obj", "ridge_deep.obj")]
    cases = []
    for directory, name in models:
        mesh = load(name, directory)
        # A deep trough is one surface only with wide tolerances.
        tolerances = {"angle_tolerance_deg": 15.0, "plane_tolerance_mm": 1.0} if "deep" in name else {}
        candidates = list_planar_surface_candidates(mesh, **tolerances)
        results = []
        for candidate in candidates[:10]:
            footprint = candidate.footprint
            for polygon in pocket_polygons(footprint):
                target = sg.Polygon(footprint.outer, footprint.holes) if polygon is None else polygon
                results.append({
                    "id": candidate.id,
                    "polygon": None if polygon is None else polygon.wkb_hex,
                    "reach": outcome(lambda: _cutter_outward_reach_mm(mesh, footprint, target, pocket_depth_mm=0.4)),
                    "embedment": outcome(lambda: _validate_pattern_component_embedment(
                        mesh, footprint, target, embed_depth_mm=0.4)),
                    "depth": outcome(lambda: _available_surface_depth_mm(
                        mesh, footprint, pocket_depth_mm=0.4, polygon=polygon)),
                })

        def embedded(candidates=candidates, name=name, directory=directory):
            return overlay_summary(build_embedded_overlay_scene(
                base_mesh=load(name, directory), pattern_scene=pattern_scene(),
                footprint=candidates[0].footprint, pocket_depth_mm=0.4,
                base_slot_name="surface_base", base_color=(1, 2, 3)))

        cases.append({"name": name, "model": f"{directory}/{name}", "tolerances": tolerances, "results": results, "result": outcome(embedded)})
    return cases


CONVERTER = dict(
    spacer_thick=1.2, structure_mode="双面", add_loop=False, loop_width=4.0, loop_length=8.0,
    loop_hole=2.5, loop_pos=None, quantize_colors=48,
)


def pipeline_cases():
    specs = [
        ("pixel_cube_top", "cube_binary.stl", top_footprint, "common/images/pixel_art.png", "rybw4.npy",
         "4-Color (RYBW)", "pixel", 13.6, None),
        ("hifi_frame_rotated", "frame_hole.stl", top_footprint, "common/images/alpha.png", "cmyw4.npy",
         "4-Color (CMYW)", "high-fidelity", 9.6, {"rotation_deg": {"x": 10.0, "y": 0.0, "z": 45.0}}),
        ("vector_stepped", "stepped.stl", top_footprint, "common/svg/basic_shapes.svg", "rybw4.npy",
         "4-Color (RYBW)", "vector", 12.0, None),
        ("pixel_thin_plate", "thin_plate.stl", top_footprint, "common/images/pixel_art.png", "rybw4.npy",
         "4-Color (RYBW)", "pixel", 13.6, None),
        ("pixel_coating", "cube_binary.stl", top_footprint, "common/images/pixel_art.png", "rybw4.npy",
         "4-Color (RYBW)", "pixel", 13.6, None, {"enable_coating": True, "coating_height_mm": 0.16}),
        ("hifi_coating_holes", "frame_hole.stl", top_footprint, "common/images/alpha.png", "cmyw4.npy",
         "4-Color (CMYW)", "high-fidelity", 9.6, None, {"enable_coating": True}),
        ("vector_coating", "stepped.stl", top_footprint, "common/svg/basic_shapes.svg", "rybw4.npy",
         "4-Color (RYBW)", "vector", 12.0, None, {"enable_coating": True, "coating_height_mm": 0.08}),
    ]
    cases = []
    for name, model, pick, image, lut, color_mode, mode, width, transform, *extra in specs:
        directory = "model_surface/assembly/models" if model == "thin_plate.stl" else CORE_MODELS
        params = {**CONVERTER, "target_width_mm": width, "color_mode": color_mode, "modeling_mode": mode,
                  **(extra[0] if extra else {})}

        def run(model=model, directory=directory, pick=pick, image=image, lut=lut, params=params,
                transform=transform):
            footprint = pick(load(model, directory))
            # The API passes the ModelingMode member (str Enum); the reference records its value.
            result = build_surface_overlay_scene(
                model_path=f"{directory}/{model}",
                artwork_image_path=image,
                lut_path=f"common/luts/{lut}",
                converter_params={**params, "modeling_mode": ModelingMode(params["modeling_mode"])},
                footprint=footprint,
                pocket_depth_mm=0.4,
                model_transform=transform,
            )
            return overlay_summary(result)

        cases.append({
            "name": name, "model": f"{directory}/{model}", "image": image, "lut": f"common/luts/{lut}",
            "converter_params": params, "model_transform": transform, "result": outcome(run),
        })
    return cases


def main():
    os.chdir(FIXTURES)
    MODELS.mkdir(parents=True, exist_ok=True)
    plate = trimesh.creation.box(bounds=[(0.0, 0.0, 0.0), (30.0, 20.0, 0.25)])
    plate.export(MODELS / "thin_plate.stl")
    data = {"assembly": assembly_cases(), "depth": depth_cases(), "pipeline": pipeline_cases()}
    save_json(OUT / "assembly.json", data)
    write_manifest(OUT, source="generated by tools/oracle/gen_model_surface_assembly.py from upstream e31d78c8",
                   license="AGPL-3.0-only (generated test data)")
    for group in data.values():
        for case in group:
            print(case["name"], "error" in case["result"] and case["result"]["error"], flush=True)


main()
