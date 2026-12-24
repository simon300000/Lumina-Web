# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/model_surface/artwork.py and core/model_surface/slot_meshing.py
from upstream at e31d78c8.

Run: tools/oracle/run.sh python tools/oracle/gen_model_surface_artwork.py
Writes tests/fixtures/model_surface/artwork/:
- inputs/: the synthetic source bitmaps and SVGs (made here from constants);
- artwork.json: render_surface_artwork cases (footprint, placement, result or error, SVG text);
- artwork_pixels.npz: the decoded RGBA pixels of every PNG result (PNG bytes are not compared);
- slot_meshing.json and slot_meshing.npz: voxel matrices, scene summaries, footprints and errors.
"""
from __future__ import annotations

import math
import shutil

import numpy as np
from PIL import Image

from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()
OUT = FIXTURES / "model_surface" / "artwork"
INPUTS = OUT / "inputs"

from core.model_surface.artwork import SurfacePlacement, render_surface_artwork  # noqa: E402
from core.model_surface.slot_meshing import (  # noqa: E402
    build_printable_footprint_from_voxels,
    build_slot_surface_scene_from_voxels,
)
from core.model_surface.types import EdgeMode, PlaneFrame, SurfaceFootprint  # noqa: E402
from shapely.geometry import Polygon  # noqa: E402

WORK = DATA / "tmp" / "model_surface_artwork"


def outcome(function):
    try:
        return {"value": function()}
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        return {"error": [type(error).__name__, str(error)]}


# ---------------------------------------------------------------------------------------------
# Footprints

FRAME = PlaneFrame(origin=(0.0, 0.0, 0.0), normal=(0.0, 0.0, 1.0), u_axis=(1.0, 0.0, 0.0), v_axis=(0.0, 1.0, 0.0))


def footprint(outer, holes=()):
    outer = tuple((float(x), float(y)) for x, y in outer)
    holes = tuple(tuple((float(x), float(y)) for x, y in hole) for hole in holes)
    xs = [x for x, _ in outer]
    ys = [y for _, y in outer]
    return SurfaceFootprint(
        frame=FRAME,
        outer=outer,
        holes=holes,
        bounds_min=(min(xs), min(ys)),
        bounds_max=(max(xs), max(ys)),
        bounds_width_mm=max(xs) - min(xs),
        bounds_height_mm=max(ys) - min(ys),
        area_mm2=float(Polygon(outer, holes).area),
        hole_count=len(holes),
    )


def closed(points):
    return [*points, points[0]]


def hexagon():
    cx, cy, r = 3.2, -1.7, 9.3
    outer = [(cx + r * math.cos(math.radians(12 + 60 * i)), cy + r * math.sin(math.radians(12 + 60 * i)))
             for i in range(6)]
    hole = [(cx - 1.1, cy - 0.9), (cx + 2.3, cy - 0.4), (cx + 0.2, cy + 2.6)]
    return footprint(closed(outer), [closed(hole)])


FOOTPRINTS = {
    "rect": footprint(closed([(-10, -5), (10, -5), (10, 5), (-10, 5)])),
    "square": footprint(closed([(-10, -10), (10, -10), (10, 10), (-10, 10)])),
    "square_hole": footprint(
        closed([(-10, -10), (10, -10), (10, 10), (-10, 10)]),
        [closed([(-2, -2), (2, -2), (2, 2), (-2, 2)])],
    ),
    "hexagon": hexagon(),
    "lshape": footprint(closed([(0, 0), (15.3, 0), (15.3, 4.45), (6.1, 4.45), (6.1, 11.7), (0, 11.7)])),
    "flat": footprint(closed([(0, 0), (0, 5), (0, 10)])),
}


def footprint_json(value: SurfaceFootprint) -> dict:
    return {
        "outer": [list(point) for point in value.outer],
        "holes": [[list(point) for point in hole] for hole in value.holes],
        "bounds_min": list(value.bounds_min),
        "bounds_max": list(value.bounds_max),
        "bounds_width_mm": value.bounds_width_mm,
        "bounds_height_mm": value.bounds_height_mm,
        "area_mm2": value.area_mm2,
        "hole_count": value.hole_count,
    }


# ---------------------------------------------------------------------------------------------
# Inputs


def gradient_rgba(width, height):
    yy, xx = np.mgrid[0:height, 0:width]
    rgba = np.empty((height, width, 4), dtype=np.uint8)
    rgba[..., 0] = (xx * 7 + 11) % 256
    rgba[..., 1] = (yy * 11 + 3 * xx) % 256
    rgba[..., 2] = (xx * yy + 50) % 256
    rgba[..., 3] = np.where((xx + 2 * yy) % 9 == 0, 0, np.where(xx % 4 == 1, 140, 255))
    return rgba


def write_inputs() -> None:
    INPUTS.mkdir(parents=True, exist_ok=True)
    Image.fromarray(gradient_rgba(37, 23), "RGBA").save(INPUTS / "gradient.png")
    wide = np.zeros((40, 80, 3), dtype=np.uint8)
    wide[:, :] = (0, 192, 0)
    wide[:, :16] = (255, 0, 0)
    wide[:, 64:] = (0, 0, 255)
    wide[18:22, :] = (250, 240, 30)
    Image.fromarray(wide, "RGB").save(INPUTS / "wide.png")
    palette = Image.new("P", (16, 12), 0)
    palette.putpalette([0, 0, 0, 230, 30, 30, 30, 120, 230, 250, 250, 250] + [0] * (256 * 3 - 12))
    for x in range(16):
        for y in range(12):
            palette.putpixel((x, y), (x // 4 + y // 3) % 4)
    palette.save(INPUTS / "palette.png", transparency=0)
    Image.new("RGBA", (20, 20), (100, 50, 10, 9)).save(INPUTS / "faint.png")

    svgs = {
        "basic.svg": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
  <rect width="20" height="20" fill="#0080ff"/>
  <g transform="translate(0 2)" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round">
    <path d="M2 4H18"/>
    <circle cx="10" cy="10" r="3"/>
  </g>
  <rect x="13" y="13" width="5" height="4" fill="#d02020"/>
</svg>
""",
        "crossing.svg": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
  <path d="M2 2L18 18L18 2L2 18Z" fill="#2060c0"/>
  <path d="M4 1L16 1L6 8L10 0L14 8Z" fill="#c02040" fill-rule="nonzero"/>
</svg>""",
        "gap.svg": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
  <rect width="20" height="20" fill="#0080ff"/>
  <path d="M2 6H18" fill="none" stroke="#ffffff" stroke-width="2"/>
  <path class="qq3d-gap-filler" fill="none" stroke="#ff0000"
        stroke-width="2" vector-effect="non-scaling-stroke" d="M2 18H18"/>
</svg>
""",
        "clip.svg": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
  <defs><clipPath id="clip"><rect x="2" y="2" width="16" height="16"/></clipPath></defs>
  <rect width="20" height="20" fill="#0080ff"/>
  <g transform="translate(0 2)" clip-path="url(#clip)" fill="none" stroke="#ffffff" stroke-width="2">
    <path d="M0 4H20"/>
    <circle cx="10" cy="10" r="3"/>
  </g>
</svg>
""",
        "shapes.svg": """<svg xmlns="http://www.w3.org/2000/svg" width="30mm" height="18mm" viewBox="0 0 30 18">
  <rect x="0" y="0" width="30" height="18" fill="#f0e0c0"/>
  <path fill-rule="evenodd" fill="#204080" d="M3 3H14V15H3Z M6 6H11V12H6Z"/>
  <ellipse cx="21" cy="9" rx="6" ry="4.5" fill="#c03030"/>
  <polygon points="16,2 28,3 24,16" fill="#30a050" fill-opacity="1"/>
</svg>
""",
        "translucent.svg": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
  <rect width="20" height="20" fill="#0080ff"/>
  <path d="M2 6H18" fill="none" stroke="#ffffff" stroke-width="2" stroke-opacity="0.5"/>
</svg>
""",
        "invalid.svg": """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20"
""",
    }
    for name, text in svgs.items():
        (INPUTS / name).write_text(text, encoding="utf-8")
    (INPUTS / "utf16.svg").write_text(
        """<?xml version="1.0" encoding="utf-16"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
  <defs><clipPath id="clip"><rect x="2" y="2" width="16" height="16"/></clipPath></defs>
  <rect width="20" height="20" fill="#0080ff"/>
  <g transform="translate(0 2)" clip-path="url(#clip)" fill="none" stroke="#ffffff" stroke-width="2">
    <circle cx="10" cy="10" r="3"/>
  </g>
</svg>
""",
        encoding="utf-16",
    )


# ---------------------------------------------------------------------------------------------
# render_surface_artwork

E, I = EdgeMode.EDGE_TO_EDGE, EdgeMode.INSET
ARTWORK_CASES = [
    # name, source, footprint, placement fields, pixels_per_mm (None: default)
    ("wide_rect_edge", "wide.png", "rect", {}, 4),
    ("gradient_rect_default", "gradient.png", "rect", {}, None),
    ("gradient_hole_inset", "gradient.png", "square_hole", {"mode": I, "inset_mm": 1.5}, 5),
    ("gradient_hexagon_rot17", "gradient.png", "hexagon", {"rotation_deg": 17.0}, 6),
    ("gradient_hexagon_inset_mixed", "gradient.png", "hexagon",
     {"mode": I, "inset_mm": 0.8, "rotation_deg": -30.0, "scale": 0.7, "offset_x_mm": 1.25, "offset_y_mm": -2.5}, 4),
    ("palette_lshape_rot90", "palette.png", "lshape",
     {"rotation_deg": 90.0, "offset_x_mm": 3.0, "offset_y_mm": 2.0, "scale": 1.3}, 3),
    ("wide_hole_inset_rot180", "wide.png", "square_hole", {"mode": I, "rotation_deg": 180.0}, 2),
    ("gradient_lshape_rot45", "gradient.png", "lshape",
     {"scale": 0.4, "rotation_deg": 45.0, "offset_x_mm": -4.0, "offset_y_mm": 3.3}, 6),
    ("wide_rect_inset_huge", "wide.png", "rect", {"mode": I, "inset_mm": 20.0}, 3),
    ("wide_rect_negative_inset", "wide.png", "rect", {"mode": I, "inset_mm": -2.0, "rotation_deg": 400.0}, 3),
    ("wide_rect_nan_rotation", "wide.png", "rect", {"mode": I, "rotation_deg": float("nan")}, 2),
    ("wide_offset_no_overlap", "wide.png", "rect", {"offset_x_mm": 100.0}, 4),
    ("faint_no_overlap", "faint.png", "square", {}, 2),
    ("ppm_zero", "wide.png", "rect", {}, 0),
    ("scale_zero", "wide.png", "rect", {"scale": 0.0}, 4),
    ("flat_footprint", "wide.png", "flat", {}, 4),
    ("svg_basic_square", "basic.svg", "square", {}, None),
    ("svg_basic_hole", "basic.svg", "square_hole", {}, 2),
    ("svg_shapes_hexagon_inset_rot17", "shapes.svg", "hexagon", {"mode": I, "inset_mm": 1.0, "rotation_deg": 17.0}, None),
    ("svg_shapes_lshape_mixed", "shapes.svg", "lshape",
     {"rotation_deg": -40.0, "offset_x_mm": 2.0, "offset_y_mm": -1.0, "scale": 1.2}, None),
    ("svg_gap_rect", "gap.svg", "rect", {}, None),
    ("svg_utf16_legacy", "utf16.svg", "square", {}, None),
    ("svg_clip_rot30", "clip.svg", "square", {"rotation_deg": 30.0}, None),
    ("svg_translucent_inset", "translucent.svg", "rect", {"mode": I, "inset_mm": 0.5}, None),
    ("svg_crossing", "crossing.svg", "square_hole", {"rotation_deg": 12.0, "offset_x_mm": 1.5}, None),
    ("svg_no_overlap", "basic.svg", "square", {"offset_x_mm": 100.0}, None),
    ("svg_invalid", "invalid.svg", "square", {}, None),
    ("svg_scale_zero", "basic.svg", "square", {"scale": 0.0}, None),
]

pixels: dict[str, np.ndarray] = {}


def render_case(name, source, footprint_name, fields, ppm):
    placement = SurfacePlacement(**fields)
    output_dir = WORK / name
    output_dir.mkdir(parents=True, exist_ok=True)
    kwargs = {} if ppm is None else {"pixels_per_mm": ppm}
    result = render_surface_artwork(
        source_path=INPUTS / source,
        footprint=FOOTPRINTS[footprint_name],
        placement=placement,
        output_dir=output_dir,
        **kwargs,
    )
    record = {
        "suffix": result.output_path.suffix,
        "width_px": result.width_px,
        "height_px": result.height_px,
        "target_width_mm": result.target_width_mm,
        "target_height_mm": result.target_height_mm,
        "files_in_output_dir": len(list(output_dir.iterdir())),
    }
    if result.output_path.suffix == ".png":
        with Image.open(result.output_path) as image:
            record["png_mode"] = image.mode
            record["png_size"] = list(image.size)
            pixels[name] = np.asarray(image.convert("RGBA"))
    else:
        record["svg_text"] = result.output_path.read_text(encoding="utf-8")
    return record


def placement_json(fields):
    out = {}
    for key, value in fields.items():
        if isinstance(value, EdgeMode):
            out[key] = value.value
        elif isinstance(value, float) and not math.isfinite(value):
            out[key] = repr(value)
        else:
            out[key] = value
    return out


# ---------------------------------------------------------------------------------------------
# slot_meshing


def components(faces: np.ndarray, vertex_count: int) -> list[np.ndarray]:
    """Vertex-connected groups of faces (union-find over each face's vertices), in first-face order."""
    parent = list(range(vertex_count))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for a, b, c in faces.tolist():
        for u, v in ((a, b), (a, c)):
            ru, rv = find(u), find(v)
            if ru != rv:
                parent[max(ru, rv)] = min(ru, rv)
    groups: dict[int, list[int]] = {}
    for index, face in enumerate(faces.tolist()):
        groups.setdefault(find(face[0]), []).append(index)
    return [np.asarray(group) for group in groups.values()]


def signed_volume(vertices: np.ndarray, faces: np.ndarray) -> float:
    a, b, c = (vertices[faces[:, k]] for k in range(3))
    return float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6.0)


def mesh_record(name, mesh):
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces, dtype=np.int64)
    groups = components(faces, len(vertices))
    edges = np.sort(faces[:, [0, 1, 1, 2, 2, 0]].reshape(-1, 2), axis=1)
    unique_edges = np.unique(edges, axis=0)
    referenced = np.unique(faces)
    colors = np.asarray(mesh.visual.face_colors)
    return {
        "name": name,
        "metadata_name": mesh.metadata.get("name"),
        "physical_z_schedule": mesh.metadata.get("model_surface_physical_z_schedule"),
        "is_watertight": bool(mesh.is_watertight),
        "is_volume": bool(mesh.is_volume),
        "volume": float(mesh.volume),
        "bounds": np.asarray(mesh.bounds).ravel().tolist(),
        "components": [
            {"volume": signed_volume(vertices, faces[group]),
             "bounds": np.concatenate([vertices[np.unique(faces[group])].min(axis=0),
                                       vertices[np.unique(faces[group])].max(axis=0)]).tolist()}
            for group in groups
        ],
        "euler_number": int(len(referenced) - len(unique_edges) + len(faces)),
        "face_colors": np.unique(colors, axis=0).tolist(),
        "z_levels": np.unique(vertices[:, 2]).tolist(),
    }


def scene_record(scene):
    return {
        "nodes": {str(node): str(scene.graph[node][1]) for node in scene.graph.nodes_geometry},
        "geometry": [mesh_record(name, mesh) for name, mesh in scene.geometry.items()],
    }


def geometry_record(geometry):
    polygons = list(getattr(geometry, "geoms", [geometry])) if not geometry.is_empty else []
    return {
        "geom_type": geometry.geom_type,
        "is_empty": bool(geometry.is_empty),
        "area": float(geometry.area),
        "bounds": [float(v) for v in geometry.bounds] if not geometry.is_empty else None,
        "polygon_count": len(polygons),
        "interior_count": sum(len(p.interiors) for p in polygons if p.geom_type == "Polygon"),
    }


def matrices() -> dict[str, np.ndarray]:
    adjacent = np.full((2, 3, 3), -1, dtype=np.int16)
    adjacent[0, :, :2] = 0
    adjacent[1, 1:, 1:] = 1
    adjacent[0, 2, 2] = 1
    half = np.array([[[0, 0], [0, -1]], [[-1, 0], [0, -1]], [[0, 0], [0, -1]]], dtype=np.int16)
    rng = np.random.default_rng(7)
    mixed = rng.choice(np.array([-1, 0, 1, 2, 5], dtype=np.int16), size=(4, 6, 7), p=[0.3, 0.25, 0.2, 0.15, 0.1])
    ring = np.zeros((2, 5, 5), dtype=np.int16)
    ring[:, 2, 2] = -1
    air = np.full((2, 3, 4), -1, dtype=np.int16)
    single = np.full((2, 3, 5), -1, dtype=np.int16)
    single[0, 1, 1:4] = 0
    single[1, 0:3, 2] = 1
    single[1, 2, 4] = 3
    return {"adjacent": adjacent, "half": half, "mixed": mixed, "ring": ring, "air": air, "single": single}


def slot_meshing_reference():
    m = matrices()
    scenes = [
        ("adjacent", dict(slot_names=["Red", "Green"], preview_colors={0: [255, 0, 0, 255], 1: (0, 255, 0)},
                          target_h=3, pixel_scale=0.4, layer_heights_mm=[0.08, 0.08])),
        ("half", dict(slot_names=["Artwork"], preview_colors={0: [255, 0, 0, 255]},
                      target_h=2, pixel_scale=0.1, layer_heights_mm=[0.04, 0.08, 0.10])),
        ("mixed", dict(slot_names=["White", "Cyan", "Magenta"],
                       preview_colors={0: np.array([250, 250, 250, 255], dtype=np.uint8), 1: [10.9, 20, 30]},
                       target_h=6, pixel_scale=0.25, layer_heights_mm=[0.12, 0.04, 0.08, 0.06])),
        ("ring", dict(slot_names=["Only"], preview_colors={0: (1, 2, 3, 4, 5)},
                      target_h=5, pixel_scale=1.0, layer_heights_mm=[0.2, 0.2])),
        ("air", dict(slot_names=["A", "B"], preview_colors={}, target_h=3, pixel_scale=0.5,
                     layer_heights_mm=[0.1, 0.1])),
        ("single", dict(slot_names=["Same", "Same", "X", "Y"], preview_colors={3: [9, 8, 7, 6]},
                        target_h=3, pixel_scale=0.3, layer_heights_mm=[0.1, 0.05])),
    ]
    scene_cases = []
    for matrix_name, kwargs in scenes:
        scene_cases.append({
            "name": matrix_name,
            "matrix": matrix_name,
            "args": {key: (value if key != "preview_colors" else {
                str(k): (np.asarray(v).tolist() if isinstance(v, np.ndarray) else list(v)) for k, v in value.items()
            }) for key, value in kwargs.items()},
            "preview_ndarray_keys": [str(k) for k, v in kwargs["preview_colors"].items() if isinstance(v, np.ndarray)],
            "result": outcome(lambda: scene_record(build_slot_surface_scene_from_voxels(full_matrix=m[matrix_name], **kwargs))),
        })
    scene_errors = {}
    base = dict(slot_names=["A"], preview_colors={}, target_h=3, pixel_scale=0.4, layer_heights_mm=[0.08, 0.08])
    for name, matrix, overrides in [
        ("ndim2", m["adjacent"][0], {}),
        ("target_h_zero", m["adjacent"], {"target_h": 0}),
        ("pixel_scale_negative", m["adjacent"], {"pixel_scale": -1.0}),
        ("heights_length", m["adjacent"], {"layer_heights_mm": [0.08]}),
        ("heights_zero", m["adjacent"], {"layer_heights_mm": [0.08, 0.0]}),
        ("heights_nan", m["adjacent"], {"layer_heights_mm": [0.08, float("nan")]}),
        ("height_mismatch", m["adjacent"], {"target_h": 2}),
    ]:
        scene_errors[name] = outcome(lambda: scene_record(build_slot_surface_scene_from_voxels(
            full_matrix=matrix, **{**base, **overrides})))

    footprint_cases = []
    for matrix_name, material_count, target_h, pixel_scale in [
        ("mixed", 3, 6, 0.25), ("mixed", 1, 6, 0.25), ("mixed", 6, 6, 0.3), ("ring", 1, 5, 1.0),
        ("air", 2, 3, 0.5), ("single", 1, 3, 0.3), ("single", 4, 3, 0.3), ("adjacent", 2, 4, 0.7),
    ]:
        footprint_cases.append({
            "matrix": matrix_name,
            "material_count": material_count,
            "target_h": target_h,
            "pixel_scale": pixel_scale,
            "result": outcome(lambda: geometry_record(build_printable_footprint_from_voxels(
                full_matrix=m[matrix_name], material_count=material_count, target_h=target_h, pixel_scale=pixel_scale,
            ))),
        })
    footprint_errors = {}
    for name, matrix, material_count, target_h, pixel_scale in [
        ("ndim2", m["adjacent"][0], 2, 3, 0.4),
        ("material_count_zero", m["adjacent"], 0, 3, 0.4),
        ("target_h_zero", m["adjacent"], 2, 0, 0.4),
        ("pixel_scale_zero", m["adjacent"], 2, 3, 0.0),
    ]:
        footprint_errors[name] = outcome(lambda: geometry_record(build_printable_footprint_from_voxels(
            full_matrix=matrix, material_count=material_count, target_h=target_h, pixel_scale=pixel_scale,
        )))
    save_npz(OUT / "slot_meshing.npz", **m)
    save_json(OUT / "slot_meshing.json", {
        "scenes": scene_cases,
        "scene_errors": scene_errors,
        "footprints": footprint_cases,
        "footprint_errors": footprint_errors,
    })


def main() -> None:
    if WORK.exists():
        shutil.rmtree(WORK)
    WORK.mkdir(parents=True)
    write_inputs()
    cases = []
    for name, source, footprint_name, fields, ppm in ARTWORK_CASES:
        cases.append({
            "name": name,
            "source": source,
            "footprint": footprint_name,
            "placement": placement_json(fields),
            "pixels_per_mm": ppm,
            "result": outcome(lambda: render_case(name, source, footprint_name, fields, ppm)),
        })
    save_json(OUT / "artwork.json", {
        "footprints": {name: footprint_json(value) for name, value in FOOTPRINTS.items()},
        "cases": cases,
    })
    save_npz(OUT / "artwork_pixels.npz", **pixels)
    slot_meshing_reference()
    write_manifest(OUT, source="generated by upstream e31d78c8 from synthetic inputs", license="AGPL-3.0-only")


main()
