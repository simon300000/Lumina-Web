# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the 2D part of the Shapely v1 kernel in core/pipeline/s11_glb_preview.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_glb_regions.py

Runs the unchanged _build_color_extruded_mesh_shapely_v1 of upstream ec3df716 with synthetic masks, and
records each polygon that it gives to trimesh.creation.extrude_polygon, with the height. Also runs
_iter_valid_polygons. Writes tests/fixtures/rasterpipe/glb_regions/: cases.json and arrays.npz (masks).
Polygons are lists of rings: the exterior first, then the holes.
"""
from __future__ import annotations

from typing import Any
from unittest import mock

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
from shapely.geometry import GeometryCollection, LineString, MultiPolygon, Point, Polygon, box

deterministic()

from core.pipeline import s11_glb_preview as glb

OUT = FIXTURES / "rasterpipe" / "glb_regions"


def rings(polygon: Polygon) -> list[list[list[float]]]:
    return [[list(point) for point in ring.coords] for ring in (polygon.exterior, *polygon.interiors)]


def masks() -> dict[str, np.ndarray]:
    y, x = np.mgrid[0:40, 0:50]
    radius = np.hypot(x - 25, y - 20)
    noise = np.random.default_rng(606).random((40, 50))
    return {
        "full": np.ones((6, 9), bool),
        "one_pixel": (y == 3) & (x == 4),
        "corner_pixels": ((y == 0) | (y == 39)) & ((x == 0) | (x == 49)),
        "ring": (radius < 18) & (radius > 9),
        "nested": (radius < 18) & ((radius > 12) | (radius < 6)),
        "diagonal": x == y,
        "checkerboard": (x + y) % 2 == 0,
        "hole_touches_outside": (y > 2) & (y < 20) & (x > 2) & (x < 20) & ~((y == 3) & (x == 3)) & ~((y == 4) & (x == 4)),
        "comb": (y > 30) | (x % 3 == 0),
        "dense_noise": noise < 0.8,
        "sparse_noise": noise < 0.2,
        "empty": noise < 0,
    }


def main() -> None:
    all_masks = masks()
    regions: list[dict[str, Any]] = []
    for name, mask in all_masks.items():
        # The image height is another argument; in upstream it is always the height of the mask.
        for height, layers in ((mask.shape[0], 25), (mask.shape[0] + 7, 5)):
            polygons: list[dict[str, Any]] = []

            def extrude(polygon, height):
                polygons.append({"rings": rings(polygon), "height": height})
                raise ValueError("stop before the 3D part")

            with mock.patch.object(glb.trimesh.creation, "extrude_polygon", extrude), \
                 mock.patch.object(glb._log, "warning", lambda *args, **kwargs: None):
                result = glb._build_color_extruded_mesh_shapely_v1(
                    mask, height, layers, np.array([1, 2, 3, 255], dtype=np.uint8))
            assert result is None
            regions.append({"mask": name, "height": height, "layers": layers, "polygons": polygons})

    bow_tie = Polygon([(0, 0), (4, 4), (4, 0), (0, 4)])
    spike = Polygon([(0, 0), (2, 0), (2, 2), (5, 2), (2, 2), (0, 2)])
    sliver = box(0, 0, 0.01, 0.0099)
    shapes = {
        "none": None, "point": Point(1, 2), "line": LineString([(0, 0), (1, 1)]), "empty polygon": Polygon(),
        "square": box(0, 0, 2, 1), "exactly the minimum": box(0, 0, 0.01, 0.01), "below the minimum": sliver,
        "bow tie": bow_tie, "spike": spike, "flat": Polygon([(0, 0), (1, 0), (2, 0)]),
        "several": MultiPolygon([box(0, 0, 1, 1), sliver, box(3, 0, 4, 2)]),
        "several, one invalid": MultiPolygon([box(10, 0, 11, 1), bow_tie]),
        "collection": GeometryCollection([box(0, 0, 1, 1)]),
    }
    filtered = []
    for name, shape in shapes.items():
        source = None if shape is None else {
            "type": shape.geom_type,
            "polygons": [rings(p) for p in (shape.geoms if shape.geom_type == "MultiPolygon" else [shape])]
            if shape.geom_type in ("Polygon", "MultiPolygon") and not shape.is_empty else []}
        filtered.append({"name": name, "source": source, "result": [
            {"rings": rings(p), "area": float(p.area)} for p in glb._iter_valid_polygons(shape)]})

    save_npz(OUT / "arrays.npz", **{name: mask.astype(np.uint8) for name, mask in all_masks.items()})
    save_json(OUT / "cases.json", {"regions": regions, "filtered": filtered})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic masks and shapes", license="AGPL-3.0-only")
    for case in regions[::2]:
        print(case["mask"], len(case["polygons"]), "polygons,",
              sum(len(p["rings"]) - 1 for p in case["polygons"]), "holes")
    print("filtered:", {c["name"]: len(c["result"]) for c in filtered})


if __name__ == "__main__":
    main()
