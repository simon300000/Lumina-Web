# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/puzzle.py (puzzle layout, overlay, overview, piece masks, boundaries and outline frames)
from upstream at e31d78c8.

Run: tools/oracle/run.sh python tools/oracle/gen_puzzle.py
Writes tests/fixtures/puzzle/: cases.json (scalars, labels, warnings, errors, ring and pool indices)
and arrays.npz (input masks and images, ring coordinates, geometry pools, overlay pixels, piece masks).
Images are compared on decoded pixels.
"""
from __future__ import annotations

import math
from dataclasses import replace
from fractions import Fraction

import numpy as np
from shapely.geometry import GeometryCollection, LineString, Polygon, box

from geos_common import Pool
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()
OUT = FIXTURES / "puzzle"

import core.puzzle as puzzle  # noqa: E402

arrays: dict[str, np.ndarray] = {}
pool = Pool()


class Rings:
    """Point rings stored as one flat float64 array with int32 offsets."""

    def __init__(self) -> None:
        self.xy: list[float] = []
        self.offsets: list[int] = [0]

    def add(self, ring) -> int:
        for x, y in ring:
            self.xy += [float(x), float(y)]
        self.offsets.append(len(self.xy) // 2)
        return len(self.offsets) - 2


rings = Rings()


def outcome(function):
    try:
        return {"value": function()}
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        return {"error": [type(error).__name__, str(error)]}


def ellipse_mask(width, height, cx, cy, rx, ry):
    yy, xx = np.mgrid[0:height, 0:width]
    return ((xx + 0.5 - cx) / rx) ** 2 + ((yy + 0.5 - cy) / ry) ** 2 <= 1.0


def donut_mask():
    yy, xx = np.mgrid[0:200, 0:240]
    d2 = (xx + 0.5 - 120) ** 2 + (yy + 0.5 - 100) ** 2
    return (d2 <= 90 ** 2) & (d2 >= 30 ** 2)


def blobs_mask():
    mask = ellipse_mask(200, 160, 60, 80, 50, 60) | ellipse_mask(200, 160, 150, 70, 40, 50)
    mask[150:153, 190:193] = True  # an island with no neighbour
    mask[20:22, 100:130] = True  # a thin strip
    return mask


def source_rgba(width, height, seed):
    yy, xx = np.mgrid[0:height, 0:width]
    rgba = np.empty((height, width, 4), dtype=np.uint8)
    rgba[..., 0] = (xx * 3 + seed) % 256
    rgba[..., 1] = (yy * 5 + 2 * seed) % 256
    rgba[..., 2] = (xx + yy + 7 * seed) % 256
    rgba[..., 3] = np.where(((xx // 7) + (yy // 5)) % 4 == 0, 0, np.where(xx % 3 == 0, 128, 255))
    return rgba


wide_mask = ellipse_mask(640, 480, 320, 240, 300, 220)

CASES = [
    # name, config, extra checks
    ("r_piece_size", dict(width_px=200, height_px=150, total_width_mm=100.0, total_height_mm=75.0)),
    ("r_grid_easy", dict(width_px=240, height_px=180, total_width_mm=120.0, total_height_mm=90.0, sizing_mode="grid",
                         rows=3, cols=4, connector_style="easy_cut", seed=5)),
    ("irr_count", dict(width_px=300, height_px=200, total_width_mm=150.0, total_height_mm=100.0, style="irregular",
                       sizing_mode="piece_count", target_piece_count=12, seed=7)),
    ("irr_strong", dict(width_px=360, height_px=300, total_width_mm=90.0, total_height_mm=75.0, style="irregular",
                        sizing_mode="grid", rows=5, cols=6, seed=42, irregularity_strength=1.5, min_neck_width_mm=2.0)),
    ("irr_neg_seed", dict(width_px=150, height_px=150, total_width_mm=60.0, total_height_mm=60.0, style="irregular",
                          sizing_mode="grid", rows=3, cols=3, seed=-7, connector_style="easy_cut")),
    ("irr_big_seed", dict(width_px=170, height_px=130, total_width_mm=85.0, total_height_mm=65.0, style="irregular",
                          piece_width_mm=17.0, piece_height_mm=13.0, seed=2 ** 40 + 3, irregularity_strength=0.8)),
    ("count_wide", dict(width_px=300, height_px=100, total_width_mm=300.0, total_height_mm=100.0,
                        sizing_mode="piece_count", target_piece_count=7)),
    ("count_one", dict(width_px=80, height_px=60, total_width_mm=40.0, total_height_mm=30.0,
                       sizing_mode="piece_count", target_piece_count=0)),
    ("straight_small", dict(width_px=60, height_px=60, total_width_mm=30.0, total_height_mm=30.0, sizing_mode="grid",
                            rows=10, cols=10)),
    ("flat_cells", dict(width_px=100, height_px=40, total_width_mm=100.0, total_height_mm=40.0, sizing_mode="grid",
                        rows=2, cols=1)),
    ("flat_cells_grid", dict(width_px=240, height_px=48, total_width_mm=240.0, total_height_mm=48.0, sizing_mode="grid",
                             rows=3, cols=2, style="irregular", seed=3)),
    ("labels_many", dict(width_px=60, height_px=560, total_width_mm=30.0, total_height_mm=280.0, sizing_mode="grid",
                         rows=28, cols=2)),
    ("mask_donut", dict(width_px=240, height_px=200, total_width_mm=120.0, total_height_mm=100.0, sizing_mode="grid",
                        rows=4, cols=4, style="irregular", seed=3), "donut"),
    ("mask_blobs", dict(width_px=200, height_px=160, total_width_mm=100.0, total_height_mm=80.0, sizing_mode="grid",
                        rows=3, cols=4, style="irregular", seed=11), "blobs"),
    ("mask_full", dict(width_px=40, height_px=30, total_width_mm=40.0, total_height_mm=30.0, sizing_mode="grid",
                       rows=2, cols=2), "full"),
    ("mask_none", dict(width_px=40, height_px=30, total_width_mm=40.0, total_height_mm=30.0, sizing_mode="grid",
                       rows=2, cols=2), "empty"),
    ("geom_hole", dict(width_px=200, height_px=160, total_width_mm=100.0, total_height_mm=80.0, sizing_mode="grid",
                       rows=3, cols=3), "geom_hole"),
    ("geom_bowtie", dict(width_px=100, height_px=100, total_width_mm=50.0, total_height_mm=50.0, sizing_mode="grid",
                         rows=2, cols=2), "geom_bowtie"),
    ("geom_tiny", dict(width_px=50, height_px=50, total_width_mm=50.0, total_height_mm=50.0, sizing_mode="grid",
                       rows=2, cols=2), "geom_tiny"),
    ("geom_collection", dict(width_px=80, height_px=80, total_width_mm=40.0, total_height_mm=40.0, sizing_mode="grid",
                             rows=2, cols=2), "geom_collection"),
    ("geom_empty", dict(width_px=80, height_px=80, total_width_mm=40.0, total_height_mm=40.0, sizing_mode="grid",
                        rows=2, cols=2), "geom_empty"),
    ("wide_mask", dict(width_px=640, height_px=480, total_width_mm=160.0, total_height_mm=120.0, sizing_mode="grid",
                       rows=3, cols=3, style="irregular", seed=1), "wide"),
    ("wide_rect", dict(width_px=640, height_px=480, total_width_mm=160.0, total_height_mm=120.0, sizing_mode="grid",
                       rows=3, cols=4, style="irregular", seed=9)),
]

MASKS = {
    "donut": ("solid_mask", donut_mask),
    "blobs": ("solid_mask", blobs_mask),
    "full": ("solid_mask", lambda: np.ones((30, 40), dtype=bool)),
    "empty": ("solid_mask", lambda: np.zeros((30, 40), dtype=bool)),
    "wide": ("solid_mask", lambda: wide_mask),
    "geom_hole": ("mask_geometry", lambda: Polygon([(10, 10), (190, 20), (180, 140), (20, 150)],
                                                   [[(80, 60), (120, 60), (120, 100), (80, 100)]])),
    "geom_bowtie": ("mask_geometry", lambda: Polygon([(0, 0), (100, 100), (100, 0), (0, 100)])),
    "geom_tiny": ("mask_geometry", lambda: box(10, 10, 10.5, 11)),
    "geom_collection": ("mask_geometry", lambda: GeometryCollection([box(5, 5, 60, 60), LineString([(0, 0), (80, 80)])])),
    "geom_empty": ("mask_geometry", lambda: Polygon()),
}

# Cases whose overlays, overview, piece masks and boundaries are stored.
RENDERED = {"r_piece_size", "irr_count", "flat_cells", "labels_many", "mask_donut", "mask_blobs", "geom_hole",
            "geom_tiny", "wide_mask", "wide_rect"}
FRAMES = {"r_piece_size", "irr_count", "flat_cells", "mask_donut", "mask_blobs", "geom_hole", "geom_tiny"}
BOUNDARY = {"r_piece_size", "irr_count", "mask_donut", "mask_blobs", "geom_hole", "flat_cells"}


def boundary_record(payload):
    return {
        "bbox_px": payload["bbox_px"],
        "polygon": rings.add(payload["polygon_px"]),
        "holes": [rings.add(h) for h in payload["holes_px"]],
    }


cases = []
for entry in CASES:
    name, config_kwargs = entry[0], entry[1]
    mask_name = entry[2] if len(entry) > 2 else None
    deterministic()
    record = {"name": name, "config": dict(config_kwargs)}
    kwargs = dict(config_kwargs)
    if mask_name is not None:
        field, make = MASKS[mask_name]
        value = make()
        record["mask"] = {"field": field}
        if field == "solid_mask":
            arrays[f"{name}_solid_mask"] = value.astype(np.uint8)
        else:
            record["mask"]["pool"] = pool.add(value)
        kwargs[field] = value
    config = puzzle.PuzzleLayoutConfig(**kwargs)
    record["mask_geometry"] = outcome(lambda: None if (g := puzzle.resolve_puzzle_mask_geometry(config)) is None
                                      else pool.add(g))
    layout = puzzle.build_puzzle_layout(config)
    record["layout"] = {
        "width_px": layout.width_px, "height_px": layout.height_px,
        "total_width_mm": layout.total_width_mm, "total_height_mm": layout.total_height_mm,
        "rows": layout.rows, "cols": layout.cols,
        "derived_piece_width_mm": layout.derived_piece_width_mm,
        "derived_piece_height_mm": layout.derived_piece_height_mm,
        "actual_piece_count": layout.actual_piece_count, "layout_mode": layout.layout_mode,
        "warnings": list(layout.warnings),
        "pieces": [
            {
                "row": p.row, "col": p.col, "label": p.label,
                "polygon": rings.add(p.polygon_px), "holes": [rings.add(h) for h in p.holes_px],
                "bbox_px": list(p.bbox_px), "bbox_mm": list(p.bbox_mm), "centroid_mm": list(p.centroid_mm),
                "cut_edges": pool.add(p.cut_edges_px),
            }
            for p in layout.pieces
        ],
    }
    if name in RENDERED:
        solid = kwargs.get("solid_mask")
        arrays[f"{name}_overlay"] = np.asarray(puzzle.render_puzzle_overlay(layout))
        arrays[f"{name}_overlay_labels"] = np.asarray(puzzle.render_puzzle_overlay(layout, labels_enabled=True))
        visibility = solid if solid is not None else ellipse_mask(layout.width_px, layout.height_px,
                                                                  layout.width_px / 2, layout.height_px / 2,
                                                                  layout.width_px / 2.2, layout.height_px / 2.5)
        arrays[f"{name}_visibility"] = visibility.astype(np.uint8)
        arrays[f"{name}_overlay_visible"] = np.asarray(
            puzzle.render_puzzle_overlay(layout, labels_enabled=True, visibility_mask=visibility))
        if layout.width_px <= 300:
            # The test rebuilds the source with the same integer formula and checks this digest.
            rgba = source_rgba(layout.width_px, layout.height_px, len(name))
            record["source_digest"] = array_digest(rgba)
            overview = puzzle.render_assembly_overview(rgba, layout, labels_enabled=True)
            record["overview_mode"] = overview.mode
            arrays[f"{name}_overview"] = np.asarray(overview)
            arrays[f"{name}_overview_mask"] = np.asarray(
                puzzle.render_assembly_overview(rgba, layout, visibility_mask=visibility))
        masks = []
        record["piece_masks"] = []
        for p in layout.pieces:
            bbox, local = puzzle.rasterize_piece_mask(p)
            record["piece_masks"].append({"bbox_px": list(bbox), "shape": list(local.shape), "dtype": str(local.dtype)})
            masks.append(local.reshape(-1))
        arrays[f"{name}_piece_masks"] = np.concatenate(masks)
    record["layout"]["footprint"] = pool.add(layout.outline_footprint_px)
    record["raster_grids"] = [
        [index, mode, source, list(puzzle.resolve_puzzle_piece_raster_grid(p, mode, material_source=source))]
        for index, p in enumerate(layout.pieces)
        for mode, source in (("high-fidelity", None), ("pixel", None), ("pixel", "material_archive"), ("vector", "x"))
    ]
    if name in FRAMES:
        record["outlines"], record["frames"], masks = [], [], []
        for outer, inner in ((2.0, 0.0), (2.0, 2.0), (1.5, 0.8), (0.0, 1.0)):
            source = puzzle.puzzle_source_outline(layout, outer, inner)
            record["outlines"].append([outer, inner, pool.add(source)])
        outlines = [None, *(pool_index for _, _, pool_index in record["outlines"])]
        for index, p in enumerate(layout.pieces):
            for mode in ("pixel", "high-fidelity") if index == 1 else ("pixel",):
                width, height, scale = puzzle.resolve_puzzle_piece_raster_grid(p, mode)
                radius = math.ceil(2.0 / scale)
                for number, outline in enumerate(outlines):
                    source = None if outline is None else puzzle.puzzle_source_outline(layout, *record["outlines"][number - 1][:2])
                    mask = puzzle.puzzle_frame_mask(layout, p, (width, height), radius, source_outline=source)
                    record["frames"].append({"piece": index, "size": [width, height], "radius": radius,
                                             "outline": outline, "shape": list(mask.shape)})
                    masks.append(mask.reshape(-1))
        arrays[f"{name}_frames"] = np.packbits(np.concatenate(masks))
    if name in BOUNDARY:
        exports = []
        for index, p in enumerate(layout.pieces):
            x0, y0, x1, y1 = p.bbox_px
            raster = ((x1 - x0) * 3 + index, (y1 - y0) * 2 + 1)
            variants = [
                {"raster_size": None, "inset_px": 0.0},
                {"raster_size": list(raster), "inset_px": 0.0},
                {"raster_size": None, "inset_px": 0.8},
                {"raster_size": list(raster), "inset_px": 1.5},
                {"raster_size": None, "inset_px": 60.0},
            ]
            for variant in variants:
                size = None if variant["raster_size"] is None else tuple(variant["raster_size"])
                payload = puzzle.export_piece_boundary_geometry(p, raster_size=size, inset_px=variant["inset_px"])
                exports.append({"piece": index, "standalone": False, **variant, "result": boundary_record(payload)})
            alone = replace(p, cut_edges_px=None)
            for inset in (1.0, 0.0):
                payload = puzzle.export_piece_boundary_geometry(alone, inset_px=inset)
                exports.append({"piece": index, "standalone": True, "raster_size": None, "inset_px": inset,
                                "result": boundary_record(payload)})
            base = puzzle.export_piece_boundary_geometry(p)
            for inset in (0.0, 0.5, 2.0, 100.0):
                payload = puzzle.inset_boundary_geometry_payload(base, inset)
                exports.append({"piece": index, "payload_inset": inset, "result": boundary_record(payload)})
        record["boundaries"] = exports
    cases.append(record)

# inset_boundary_geometry_payload with loose payloads (the shape checks of _clone_boundary_payload).
payloads = [
    {"bbox_px": [1, 2.7, "3", True], "polygon_px": [[0, 0], [10, 0], "x", [10, 10, 5], [0], [0, 10]],
     "holes_px": [[[2, 2], [4, 2], [4, 4], [2, 4]], [[1, 1], [2, 2]]]},
    # A hole that is not a list becomes an empty ring, and GEOS then crashes the upstream process in buffer();
    # such payloads are never produced by export_piece_boundary_geometry, so they are not generated here.
    {"bbox_px": [0, 0, 9, 9], "polygon_px": [[0, 0], [10, 0], [10, 10], [0, 10]], "holes_px": [[[2, 2], [4, 2], [4, 4], [2, 4]]]},
    {"bbox_px": None, "polygon_px": [[0, 0], [5, 0]], "holes_px": None},
    {"polygon_px": [[0, 0], [10, 0], [10, 10], [0, 10]]},
    {"bbox_px": [0, 0, 9, 9], "polygon_px": [[0, 0], [10, 10], [10, 0], [0, 10]], "holes_px": []},
    {"bbox_px": [0, 0, 9, 9], "polygon_px": [[0, 0], [8, 0], [8, 8], [0, 8]], "holes_px": [[[1, 1], [7, 1], [7, 7]]]},
]
payload_cases = []
for payload in payloads:
    for inset in (0.0, 1.0, -1.0):
        payload_cases.append({"payload": payload, "inset_px": inset,
                              "result": outcome(lambda: puzzle.inset_boundary_geometry_payload(payload, inset))})

errors = {
    "zero_width": outcome(lambda: puzzle.build_puzzle_layout(puzzle.PuzzleLayoutConfig(0, 10, 10.0, 10.0))),
    "zero_height_mm": outcome(lambda: puzzle.build_puzzle_layout(puzzle.PuzzleLayoutConfig(10, 10, 10.0, 0.0))),
    "mask_shape": outcome(lambda: puzzle.build_puzzle_layout(
        puzzle.PuzzleLayoutConfig(10, 8, 10.0, 8.0, solid_mask=np.ones((10, 8), dtype=bool)))),
}
small = puzzle.build_puzzle_layout(puzzle.PuzzleLayoutConfig(20, 10, 20.0, 10.0, sizing_mode="grid", rows=1, cols=2))
errors["visibility_shape"] = outcome(lambda: puzzle.render_puzzle_overlay(small, visibility_mask=np.ones((20, 10))))

# Python's float pow for cubes, as used by _sample_cubic_bezier: is it correctly rounded for every t used?
cube_inputs = sorted({i / 11 for i in range(12)} | {i / 12 for i in range(12)})
cube_inputs = sorted(set(cube_inputs) | {1.0 - t for t in cube_inputs})
cube_exact = all(float(Fraction(v) ** 3) == v ** 3 for v in cube_inputs)

arrays["ring_xy"] = np.array(rings.xy, dtype=np.float64)
arrays["ring_offsets"] = np.array(rings.offsets, dtype=np.int32)
arrays.update(pool.arrays("pool"))

save_npz(OUT / "arrays.npz", **arrays)
save_json(OUT / "cases.json", {
    "notes": "Generated from upstream core/puzzle.py @ e31d78c8 with Pillow 13.0.0, Shapely 2.2.0 / GEOS 3.14.1 and "
             "OpenCV in the pinned oracle. Rings index arrays.npz ring_xy/ring_offsets; pool indices index the "
             "geometry pool (geos_common.Pool, prefix 'pool'). Image arrays are decoded RGBA (H, W, 4) uint8.",
    "cube_pow_correctly_rounded": cube_exact,
    "cases": cases,
    "payloads": payload_cases,
    "errors": errors,
})
write_manifest(OUT, source="upstream core/puzzle.py @ e31d78c8; inputs generated by tools/oracle/gen_puzzle.py",
               license="generated test data (AGPL-3.0-only repository)")
total = sum(p.stat().st_size for p in OUT.rglob("*") if p.is_file())
print("ok", total, "bytes", "cube_exact", cube_exact)
