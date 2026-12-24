# SPDX-License-Identifier: AGPL-3.0-only
"""References for the cloisonné partition and its print parts (core/cloisonne*.py).

    tools/oracle/run.sh python tools/oracle/gen_cloisonne.py

Every image is made here. Writes tests/fixtures/cloisonne/:
  designs.json  the options of build_design(), and the design or the error
  parts.json    the context of make_print_parts() as S06 gives it, and the parts
  steps.json    _shared_faces, _wire_measure, _frame_interior, _printable_panes and printable_silhouette on their own
  arrays.npz    images, meshes, and geometry as WKB. "$name" in the JSON files is an array here.
"""
from __future__ import annotations

import json
import tempfile
from pathlib import Path

import cv2
import numpy as np
import shapely
from oracle_common import FIXTURES, UPSTREAM, array_digest, deterministic, save_json, save_npz, write_manifest
from PIL import Image, ImageDraw
from shapely.geometry import LineString, Point, Polygon, box

deterministic()

from config import ModelingMode
from core import cloisonne, cloisonne_geometry, cloisonne_mesh, cloisonne_structure
from core.errors import CoreValidationError
from core.pipeline import s06_voxel_building, s07_mesh_generation
from core.pipeline.processing_ops.wireframe_extractor import extract_wireframe_mask

OUT = FIXTURES / "cloisonne"
TEMP = Path(tempfile.mkdtemp())
arrays: dict[str, np.ndarray] = {}
known: dict[str, str] = {}


def store(value) -> str | None:
    if value is None:
        return None
    if isinstance(value, shapely.geometry.base.BaseGeometry):
        value = np.frombuffer(shapely.to_wkb(value), np.uint8)
    value = np.asarray(value)
    digest = array_digest(value)
    if digest not in known:
        known[digest] = f"a{len(arrays)}"
        arrays[known[digest]] = value
    return "$" + known[digest]


def cells(items) -> dict:
    return {"footprints": store(shapely.GeometryCollection([c.footprint for c in items])),
            "recipes": store(np.array([c.recipe for c in items], np.int16)),
            "rgb": store(np.array([c.rgb for c in items], np.uint8)),
            "tones": store(np.array([c.source_tone or (-1, -1, -1) for c in items], np.int16))}


def describe(design, shape, pitch) -> dict:
    return {"cells": cells(design.cells), "fills": None if design.fills is design.cells else cells(design.fills),
            "wire": store(design.wire), "width": design.width, "nozzle": design.nozzle,
            "max_wire_thickness_mm": design.max_wire_thickness_mm,
            "max_junction_diameter_mm": design.max_junction_diameter_mm,
            "pixel_recipes": design.pixel_recipes, "vector_backing": store(design.vector_backing),
            "wire_mask": array_digest(design.wire_mask(shape, pitch))}


# The wire sources belong to cloisonne_structure.py. Their lines are inputs here.
lines: list = []
for source_name in ("structural_lines", "lineart_lines", "native_lines"):
    def record(*args, original=getattr(cloisonne_structure, source_name)):
        result = original(*args)
        lines.append(result if isinstance(result, tuple) else (result, None))
        return result
    setattr(cloisonne_structure, source_name, record)

designs = []
build = cloisonne.build_design


def design_case(name, rgb, stacks, *, solid=None, pitch=.2, width=.64, nozzle=.4, **options):
    solid = np.ones(rgb.shape[:2], bool) if solid is None else solid
    entry = {"name": name, "rgb": store(rgb), "stacks": store(stacks), "solid": store(solid), "pitch": pitch,
             "requested_width": width, "nozzle": nozzle,
             **{key: store(value) if isinstance(value, (np.ndarray, shapely.geometry.base.BaseGeometry)) else value
                for key, value in options.items()}}
    lines.clear()
    try:
        design = build(rgb.copy(), solid.copy(), stacks.copy(), pitch, width, nozzle, **options)
        entry["design"] = describe(design, solid.shape, pitch)
    except (ValueError, CoreValidationError) as error:
        entry["error"] = {"type": type(error).__name__, "message": str(error)}
    if lines:
        entry["lines"], entry["body"] = map(store, lines[0])
    if entry.get("svg_path"):
        entry["svg_path"] = Path(entry["svg_path"]).name
    designs.append(entry)
    print(name, entry.get("error") or (len(design.cells), len(design.fills)), flush=True)


def layers(labels, count=3, dtype=np.int16):
    return np.repeat(labels[..., None], count, axis=2).astype(dtype)


y, x = np.indices((60, 80))
quad = (x >= 40).astype(np.int16) + 2 * (y >= 30)
quad_colors = np.uint8([[237, 50, 25], [47, 192, 51], [34, 71, 203], [222, 207, 11]])
three = (x >= 40).astype(np.int16)
three[(y > 30) & (x < 40)] = 2
three[15, 17] = 2
three_colors = np.uint8([[255, 0, 0], [0, 130, 0], [0, 0, 255]])
for width, nozzle in [(.4, .2), (.4, .4), (.64, .4), (.8, .4)]:
    design_case(f"three colours {width} {nozzle}", three_colors[three], layers(three), width=width, nozzle=nozzle)
    design_case(f"four quadrants {width} {nozzle}", quad_colors[quad], layers(quad % 3), width=width, nozzle=nozzle)

spots = np.zeros((60, 80), np.int16)
for cx, cy in ((15, 16), (40, 16), (65, 16), (27, 42), (53, 42)):
    spots[(x - cx) ** 2 + (y - cy) ** 2 < 64] = 1
design_case("islands", np.uint8([[200, 210, 220], [210, 150, 20]])[spots], layers(spots))
stroke = np.zeros((60, 80), np.int16)
stroke[10:50, 10:70] = 1
stroke[10:36, 39:41] = 0
design_case("stroke", np.uint8([[30, 85, 60], [245, 230, 170]])[stroke], layers(stroke))

hy, hx = np.indices((120, 160))
hair = np.zeros((120, 160), np.int16)
hair[:, 88:] = 1
band = (hx > 40) & (hx < 112) & (hy > 12) & (hy < 92)
hair[band] = 2 + ((hx[band] + hy[band] // 3) // 3) % 3
design_case("hairlines", np.uint8([[218, 181, 140], [50, 115, 136], [55, 105, 119], [202, 214, 216], [112, 151, 160]])[hair],
            hair[..., None], pitch=.1)
ey, ex = np.indices((80, 120))
eye = (ex // 40).astype(np.int16)
eye[(ex - 20) ** 2 + (ey - 40) ** 2 <= 100] = 3
for highlight in (125, 93):
    design_case(f"eye {highlight}", np.uint8([[85, 85, 85], [60, 128, 140], [180, 135, 60], [highlight] * 3])[eye],
                eye[..., None], pitch=.1, width=.4, nozzle=.2)

banner = np.zeros((26, 160), bool)
banner[1:-1, 2:126] = True
banner[4:-4, 135:156] = True
by, bx = np.indices(banner.shape)
banner_ids = ((bx // 24 + by // 11) % 3).astype(np.int16)
banner_rgb = np.uint8([[211, 186, 152], [45, 115, 121], [179, 192, 151]])[banner_ids]
banner_rgb[~banner] = np.random.default_rng(17).integers(256, size=(int((~banner).sum()), 3))
design_case("banner", banner_rgb, banner_ids[..., None], solid=banner, width=.4, nozzle=.2)

# Continuous tones, noise and curves with holes, with a recipe for each matched colour.
py, px = np.indices((90, 120))
photo = np.clip(np.stack([130 + 70 * np.sin(px / 13 + c) * np.cos(py / (17 - 3 * c)) for c in range(3)], axis=2)
                + np.random.default_rng(3).normal(0, 6, (90, 120, 3)), 0, 255).astype(np.uint8)
matched = photo // 64 * 64 + 32
ids = (matched[..., 0] // 64 * 16 + matched[..., 1] // 64 * 4 + matched[..., 2] // 64).astype(np.int16)
recipes = np.stack([ids % 4, ids // 4 % 4, ids // 16], axis=2).astype(np.int16)
oval = ((px - 60) / 58) ** 2 + ((py - 45) / 43) ** 2 < 1
oval &= (px - 40) ** 2 + (py - 40) ** 2 > 60
oval &= (px - 53) ** 2 + (py - 40) ** 2 > 12
design_case("photo", photo, recipes)
design_case("photo with source", matched, recipes, source_rgb=photo)
design_case("photo in an oval", matched, recipes, solid=oval, source_rgb=photo, width=.4, nozzle=.2, pitch=.15)
design_case("few colours", matched, recipes, source_rgb=photo, colors=4)
design_case("optical", matched, recipes, source_rgb=photo, enamel_mode="optical")
design_case("flat", matched, recipes, source_rgb=photo, enamel_mode="flat")
design_case("no fill", matched, recipes, source_rgb=photo, printed_fill=False)
design_case("uint8 stacks", matched, recipes.astype(np.uint8), source_rgb=photo)
air = recipes.copy()
air[(px + py) % 5 < 2, 0] = -1
design_case("air", matched, air, source_rgb=photo)
clip = Polygon([(0, 0), (24, 2), (22, 18), (12, 14), (2, 17.5)], [[(9, 5), (12, 5), (12, 8), (9, 8)]])
design_case("clip", matched, recipes, source_rgb=photo, clip=clip)
mask = np.zeros((90, 120), bool)
mask[20:60, 30:70] = True
mask[70:75, 90:110] = True
design_case("manual recipes", matched, recipes, source_rgb=photo, recipe_mask=mask)
design_case("manual recipes without source", photo // 128 * 128 + 60, recipes, recipe_mask=mask, width=.8)
design_case("fine", photo, recipes, pitch=.1, width=.3, nozzle=.2)

shade = np.zeros((70, 90), np.int16)
shade[:, 45:] = 1
shaded = np.uint8([[76, 139, 155], [52, 109, 129]])[shade]
design_case("printed shading", shaded, shade[..., None], pitch=.1, source_rgb=np.full_like(shaded, [88, 140, 151]))
design_case("swapped layers", np.uint8([[32, 109, 211], [201, 120, 52], [180, 57, 95], [56, 146, 120]])[quad],
            np.int16([[0, 1], [1, 0], [1, 0], [0, 1]])[quad], source_rgb=np.full((60, 80, 3), 140, np.uint8))

svg = TEMP / "badge.svg"
svg.write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60"><path d="M4 0H56Q60 0 60 4V60H0V4Q0 0 4 0Z" fill="red"/>'
               '<path fill="blue" fill-rule="evenodd" d="M8 8H40V40H8Z M16 16H32V32H16Z"/>'
               '<path transform="translate(0 6)" d="M8 44Q24 52 40 44" stroke="black" stroke-width="4" fill="none"/></svg>')
flat = np.zeros((60, 60, 3), np.uint8)
flat[:, 30:] = 200
native = dict(pitch=.5, wire_source="svg", svg_path=str(svg))
design_case("svg", flat, layers(flat[..., 0] // 200), **native)
design_case("svg without fill", flat, layers(flat[..., 0] // 200), printed_fill=False, clip=box(3, 3, 27, 30), **native)
design_case("svg with a custom backing", flat, layers(flat[..., 0] // 200), sampled_backing=True, enamel_mode="flat", **native)
brush = np.full((60, 70, 3), [220, 175, 125], np.uint8)
brush[12:18, 9:60] = 12
brush[30:52, 20:23] = 12
design_case("lineart", brush, layers(brush[..., 0] // 220), pitch=.3, wire_source="lineart")
design_case("lineart, thin wire", brush, layers(brush[..., 0] // 220), pitch=.3, width=.4, wire_source="lineart")
design_case("custom", matched[:60, :70] // 128 * 128, recipes[:60, :70] // 2, pitch=.3, source_rgb=brush, wire_source="custom")
design_case("custom without a map", brush, layers(brush[..., 0] // 220), wire_source="custom")
sy, sx = np.indices((90, 90))
disks = np.stack((sx * 2 + 32, sy * 2 + 40, 210 - sx), axis=-1).astype(np.uint8)
for cx, cy in [(22, 27), (67, 27), (60, 67)]:
    disks[(sx - cx) ** 2 + (sy - cy) ** 2 < 64] = [16, 20, 225]
for width in (.4, .64, .8):
    design_case(f"structural {width}", disks // 64 * 64, layers(disks[..., 2] // 90), pitch=.4, width=width, source_rgb=disks,
                wire_source="structural")

# One of 160 random images of this kind in which the last bit of a buffer (sin and cos of the platform) decides between
# two almost equal vertices. The test lists what differs.
r = np.random.default_rng(5076)
height, width = map(int, r.integers(40, 170, 2))
ovals = np.full((height, width, 3), (235, 225, 200), np.uint8)
for _ in range(9):
    cv2.ellipse(ovals, (int(r.integers(0, width)), int(r.integers(0, height))), tuple(map(int, r.integers(4, 40, 2))),
                int(r.integers(0, 180)), 0, 360, tuple(map(int, r.integers(0, 256, 3))), -1)
code = (ovals[..., 0] // 64 * 16 + ovals[..., 1] // 64 * 4 + ovals[..., 2] // 64).astype(np.int16)
design_case("ovals", ovals // 64 * 64 + 32, np.stack([code % 4, code // 4 % 4, code // 16], axis=2), source_rgb=ovals,
            width=.4, nozzle=.2)

small = np.zeros((12, 18, 3), np.uint8)
one = np.zeros((12, 18, 2), np.int16)
detached = np.zeros((60, 80), bool)
detached[:, :50] = detached[20:27, 64:76] = True
design_case("too narrow", np.zeros((60, 80, 3), np.uint8), np.zeros((60, 80, 1), np.int16), solid=detached, pitch=.1)
design_case("narrow lineart", small, one, pitch=.05, wire_source="lineart")
design_case("outside the clip", small, one, clip=box(50, 50, 60, 60))
design_case("transparent", small, one, solid=np.zeros((12, 18), bool))
design_case("no layers", small, one[:, :, :0])
design_case("bad solid", small, one, solid=np.ones((12, 17), bool))
design_case("bad source", small, one, source_rgb=np.zeros((12, 16, 3), np.uint8))
design_case("bad recipe mask", small, one, recipe_mask=np.ones((12, 15), bool))
design_case("bad rgb", np.zeros((12, 18, 4), np.uint8), one)
design_case("bad nozzle", small, one, nozzle=0)
design_case("wide bead", small, one, width=.2, nozzle=.4)
design_case("bad wire source", small, one, wire_source="typo")
design_case("bad enamel mode", small, one, enamel_mode="typo")
design_case("no svg", small, one, wire_source="svg")

# ---------------------------------------------------------------- print parts
parts = []
captured: dict = {}
make = cloisonne_mesh.make_print_parts


def capture(ctx, mesher, transform):
    captured.update(ctx)
    captured["preview_colors"] = dict(ctx["preview_colors"])
    return make(ctx, mesher, transform)


def capture_build(rgb, solid, stacks, pitch, width, nozzle, colors, clip, recipe_mask, **options):
    captured["build"] = {
        "rgb": store(rgb), "solid": store(solid), "stacks": store(stacks), "pitch": pitch, "requested_width": width,
        "nozzle": nozzle, "colors": colors, "clip": store(clip), "recipe_mask": store(recipe_mask),
        **{key: store(value) if isinstance(value, np.ndarray) else value for key, value in options.items()
           if key != "svg_path"}}
    lines.clear()
    design = build(rgb, solid, stacks, pitch, width, nozzle, colors, clip, recipe_mask, **options)
    if lines:
        captured["build"]["lines"], captured["build"]["body"] = map(store, lines[0])
        captured["build"]["svg_path"] = "artwork.svg"
    return design


cloisonne_mesh.make_print_parts = capture
cloisonne.build_design = capture_build
OPTIONS = ("cloisonne_fill_mode", "cloisonne_wire_profile", "cloisonne_wire_source", "cloisonne_tiled_export", "slicer",
           "separate_backing", "outline_through_backing", "enable_outline", "outline_width", "enable_inner_outline",
           "inner_outline_width", "enable_coating", "coating_height_mm", "layer_height_mm", "pixel_scale", "target_h")


def mesh_entry(mesh) -> dict | None:
    if mesh is None:
        return None
    colors = np.unique(mesh.visual.face_colors, axis=0) if mesh.visual.defined else np.empty((0, 4))
    counts = np.bincount(mesh.edges_unique_inverse)
    return {"vertices": store(np.asarray(mesh.vertices)), "faces": store(np.asarray(mesh.faces).astype(np.uint32)),
            "metadata": dict(mesh.metadata), "colors": colors.tolist(), "volume": float(mesh.volume),
            "is_volume": bool(mesh.is_volume), "is_manifold": bool(np.all(counts == 2))}


def part_case(name, rgb, stacks, *, solid=None, artwork=None, **options):
    captured.clear()
    height, width = rgb.shape[:2]
    ctx = dict(material_matrix=stacks, mask_solid=np.ones((height, width), bool) if solid is None else solid,
               matched_rgb=rgb, target_w=width, target_h=height, pixel_scale=.2, spacer_thick=1.2, layer_height_mm=.08,
               structure_mode="Single-sided", color_mode="4-Color", modeling_mode=ModelingMode.HIGH_FIDELITY,
               backing_color_id=-2, separate_backing=True, separate_backing_color_id=2, slot_names=["Red", "Green", "Blue"],
               preview_colors={i: [*map(int, color), 255] for i, color in enumerate(three_colors)},
               enable_cloisonne=True, wire_width_mm=.64, wire_height_mm=.64)
    if artwork is not None:
        ctx["image_path"] = str(TEMP / "artwork.png")
        Image.fromarray(artwork).save(ctx["image_path"])
    ctx.update(options)
    entry = {"name": name}
    try:
        for stage in (s06_voxel_building, s07_mesh_generation):
            ctx = stage.run(ctx)
            assert not ctx.get("error"), ctx["error"]
        scene = ctx["scene"].geometry
    except CoreValidationError as error:
        entry["error"] = {"type": type(error).__name__, "message": str(error)}
    c = captured
    meta = c["backing_metadata"]
    edges = c.get("voxel_z_edges")
    entry.update(
        build=c["build"], design={"cells": len(c["cloisonne_design"].cells), "fills": len(c["cloisonne_design"].fills)},
        ctx={**{key: c[key] for key in OPTIONS if key in c}, "total_layers": int(c["total_layers"]),
             "full_matrix": store(c["full_matrix"].astype(np.int8)),
             "voxel_z_edges": None if edges is None else [int(z) for z in edges], "mask_solid": store(c["mask_solid"]),
             "backing_mask": store(c.get("backing_mask")), "layers": int(c["material_matrix"].shape[2]),
             "slot_names": list(c["slot_names"]), "free_color_set": sorted(c.get("free_color_set") or ()),
             "preview_colors": [[key, list(map(int, value))] for key, value in c["preview_colors"].items()],
             "boundary_geometry": store(c.get("boundary_geometry")),
             "backing_metadata": {"backing_color_id": int(meta["backing_color_id"]), "wire_layers": int(meta["wire_layers"]),
                                  "backing_z_range": list(map(int, meta["backing_z_range"])),
                                  "is_relief": bool(meta.get("is_relief", False))}})
    if "error" not in entry:
        entry["parts"] = [{"name": key, **mesh_entry(mesh)} for key, mesh in scene.items()]
        frame = ctx.get("raster_frame")
        entry["results"] = {
            "ring": None if frame is None else array_digest(frame.ring),
            **{key: mesh_entry(ctx[key]) for key in ("cloisonne_outline_mesh", "cloisonne_vector_backing_mesh",
                                                     "cloisonne_coating_mesh") if key in ctx},
            "preview_colors": [[key, list(map(int, value))] for key, value in ctx["preview_colors"].items()]}
    parts.append(entry)
    print(name, entry.get("error") or {p["name"]: len(arrays[p["vertices"][1:]]) for p in entry["parts"]}, flush=True)


my, mx = np.indices((36, 48))
mini = (mx >= 24).astype(np.int16)
mini[(my > 18) & (mx < 24)] = 2
mini_rgb = three_colors[mini]
holed = np.ones((36, 48), bool)
holed[14:22, 32:40] = False
gray = np.full((36, 48, 3), 140, np.uint8)
swap = (mx >= 24).astype(int) + 2 * (my >= 18)
swap_rgb = np.uint8([[32, 109, 211], [201, 120, 52], [180, 57, 95], [56, 146, 120]])[swap]
swap_stack = np.int16([[0, 1], [1, 0], [1, 0], [0, 1]])[swap]
dither = np.stack((mx // 3 % 2, my // 4 % 3, (mx // 5 + my // 5) % 3), axis=-1).astype(np.int16)
part_case("bevel", mini_rgb, layers(mini))
part_case("flat wire", mini_rgb, layers(mini), cloisonne_wire_profile="flat")
part_case("empty with holes", mini_rgb, layers(mini), solid=holed, cloisonne_fill_mode="empty")
part_case("single backing slot", mini_rgb, layers(mini), solid=holed, separate_backing=False, backing_color_id=2,
          material_source="material_archive", material_base_channel_idx=2)
part_case("outline and coating", mini_rgb, layers(mini), solid=holed, enable_outline=True, outline_width=.6,
          enable_coating=True, coating_height_mm=.08)
part_case("inner outline only", mini_rgb, layers(mini), solid=holed, enable_outline=False, enable_inner_outline=True,
          inner_outline_width=.4, separate_backing=False, backing_color_id=0)
part_case("swapped layers", swap_rgb, swap_stack, artwork=gray)
part_case("optical", mini_rgb, dither, cloisonne_enamel_mode="optical", separate_backing=False, backing_color_id=0)
part_case("free colour", mini_rgb, layers(mini), free_color_set={"#008200"}, enable_coating=True, coating_height_mm=.04)
part_case("names in use", mini_rgb, layers(mini), slot_names=["Wire", "Cloisonne Wire", "Blue"], wire_width_mm=.4)
part_case("air in the stack", mini_rgb, np.where(dither == 2, -1, dither), enable_coating=True)
backing = np.zeros((36, 48), bool)
backing[4:-4, 4:-4] = True
part_case("own backing", mini_rgb, layers(mini), backing_mask=backing)
part_case("piece", mini_rgb, layers(mini), piece_boundary_geometry_path=str(TEMP / "piece.json"), enable_outline=True,
          outline_width=.4) if (TEMP / "piece.json").write_text(json.dumps(
              {"polygon_px": [[1, 1], [46.5, 3], [44, 34], [30, 28], [3, 35]]})) else None
ink = Image.new("L", (48, 36), "white")
ImageDraw.Draw(ink).line((14, 0, 14, 35), fill="black", width=3)
ink.save(TEMP / "guide.png")
custom = dict(cloisonne_wire_source="custom", cloisonne_wire_map_path=str(TEMP / "guide.png"))
part_case("custom", mini_rgb, layers(mini), separate_backing=False, backing_color_id=0, cloisonne_tiled_export=True, **custom)
part_case("custom flat", mini_rgb, layers(mini), separate_backing=False, backing_color_id=0, cloisonne_enamel_mode="flat", **custom)
part_case("custom empty", mini_rgb, layers(mini), cloisonne_fill_mode="empty", **custom)
part_case("lineart empty, flat wire", mini_rgb, layers(mini), cloisonne_wire_source="lineart", cloisonne_fill_mode="empty",
          cloisonne_wire_profile="flat")
for slicer, profile in (("BambuStudio", "bevel"), ("OrcaSlicer", "bevel"), ("BambuStudio", "flat")):
    part_case(f"structural {slicer} {profile}", mini_rgb, layers(mini), cloisonne_wire_source="structural", slicer=slicer,
              cloisonne_wire_profile=profile, wire_width_mm=.74, wire_height_mm=.4)
artwork = TEMP / "artwork.svg"
artwork.write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 72"><rect x="0" y="0" width="96" height="72" rx="8" fill="red"/>'
                   '<path fill="blue" d="M20 16H60V50H20Z"/></svg>')
vector = dict(cloisonne_wire_source="svg", image_path=str(artwork), target_width_mm=9.6,
              modeling_mode=ModelingMode.VECTOR, enable_outline=True, outline_width=.6)
original_guide = cloisonne.source_guide
cloisonne.source_guide = lambda ctx, shape: mini_rgb  # The rasterized SVG is not part of this.
part_case("svg", mini_rgb, layers(mini), enable_coating=True, coating_height_mm=.08, **vector)
part_case("svg, single backing slot", mini_rgb, layers(mini), separate_backing=False, backing_color_id=1,
          cloisonne_enamel_mode="flat", **vector)
part_case("svg, optical floor", mini_rgb, layers(mini), separate_backing=False, backing_color_id=1, enable_inner_outline=False, **vector)
cloisonne.source_guide = original_guide

# ---------------------------------------------------------------- single steps
steps: dict = {"faces": [], "measure": [], "interior": [], "panes": [], "silhouette": [], "wires": [], "masks": []}
rng = np.random.default_rng(8)
blocks = np.kron(rng.integers(0, 4, (9, 12)), np.ones((5, 5), int)).astype(np.int32)
noise = rng.integers(0, 3, (20, 26)).astype(np.int32)
wavy = (1 + (np.sin(px / 9) * 12 + py > 40) + 2 * (np.cos(py / 7) * 9 + px > 70)).astype(np.int32)
wavy[(px - 30) ** 2 + (py - 60) ** 2 < 150] = 9
wavy[5:9, 5:9] = 0
for labels, pitch, width in ((blocks, .2, .64), (noise, .2, .64), (wavy, .1, .45), (wavy, .25, .3)):
    for tolerance in (0., .02):
        steps["faces"].append({"labels": store(labels), "pitch": pitch, "width": width, "tolerance": tolerance,
                               "faces": store(shapely.GeometryCollection(cloisonne_geometry._shared_faces(labels, pitch, width, tolerance)))})
walls = LineString([(0, 0), (7, 0), (7, 5), (2, 9), (0, 0)]).union(LineString([(7, 0), (0, 6)])).buffer(.32)
for shape, width, nodes in ((walls, .64, np.array([[7., 0.], [0., 0.], [3.2, 3.3]])), (walls, .64, np.empty(0)),
                            (box(0, 0, 90, .7).union(box(80, 0, 80.7, 5)), .64, np.array([[80.35, .35]]))):
    steps["measure"].append({"wire": store(shape), "width": width, "nodes": nodes.ravel().tolist(),
                             "result": list(cloisonne_geometry._wire_measure(shape, width, nodes))})
plate = box(0, 0, 20, 15) - Point(5, 5).buffer(2) - Point(9.6, 5).buffer(2) - Point(15, 10).buffer(1)
for shape in (plate, shapely.union_all([plate, box(30, 0, 33, 1)])):
    steps["interior"].append({"footprint": store(shape), "width": .64, "nozzle": .4,
                              "result": store(cloisonne_geometry._frame_interior(shape, .64, .4))})
pinched = Polygon([(0, 0), (2, 0), (3, .94), (4, 0), (6, 0), (6, 2), (4, 2), (3, 1.06), (2, 2), (0, 2)])
for shape, width, nozzle, pitch in ((pinched, .64, .4, .1), (Point(0, 0).buffer(.13).union(Point(3, 0).buffer(.3)), .3, .2, .1),
                                    (Polygon(), .64, .4, .1)):
    steps["panes"].append({"inset": store(shape), "width": width, "nozzle": nozzle, "pitch": pitch,
                           "panes": store(shapely.GeometryCollection(cloisonne._printable_panes(shape, width, nozzle, pitch)))})
dust = rng.random((40, 50)) < .55
for mask in (dust, np.ones((8, 9), bool), np.zeros((8, 9), bool)):
    steps["silhouette"].append({"mask": store(mask), "pitch": .2, "nozzle": .4,
                                "result": store(cloisonne.printable_silhouette(mask, .2, .4))})
puzzle = json.loads((UPSTREAM / "tests/fixtures/cloisonne/puzzle_wire_6x7.json").read_text())
for name, shape, grid, bevel in (*((piece, shapely.geometry.shape(puzzle[piece]), .0001, .06) for piece in ("A2", "D2")),
                                 ("crossed", Polygon([(0, 0), (1, 1), (0, 1), (1, 0)]), 0, .06),
                                 ("thin", box(0, 0, 5, .1), 0, .06)):
    entry = {"name": name, "shape": store(shape), "grid": grid, "height": .8, "bevel": bevel}
    if grid:
        shape = shapely.set_precision(shape, grid)
    try:
        solid = cloisonne_mesh._wire_solid(shape, .8, bevel)
        entry["mesh"] = mesh_entry(cloisonne_mesh._mesh(solid.simplify(.0002)))
    except CoreValidationError as error:
        entry["error"] = {"type": type(error).__name__, "message": str(error)}
    steps["wires"].append(entry)
cloisonne.build_design = build
legacy = np.zeros((36, 40, 3), np.uint8)
legacy[:, 20:] = (235, 27, 91)
for rgb, pitch, width in ((legacy, .2, .6), (photo, .2, .6), (legacy[:5, :5], .1, .6), (three_colors[three], .15, .3)):
    steps["masks"].append({"rgb": store(rgb), "pitch": pitch, "width": width, "mask": store(extract_wireframe_mask(rgb, pitch, width))})

OUT.mkdir(parents=True, exist_ok=True)
save_json(OUT / "designs.json", designs)
save_json(OUT / "parts.json", parts)
save_json(OUT / "steps.json", steps)
save_npz(OUT / "arrays.npz", **arrays)
write_manifest(OUT, source="Generated by the script; the wires A2 and D2 are from upstream's tests/fixtures/cloisonne/puzzle_wire_6x7.json",
               license="AGPL-3.0-only")
