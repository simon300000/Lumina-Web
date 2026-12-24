# SPDX-License-Identifier: AGPL-3.0-only
"""Shapely 2.2.0 and OpenCV 5.1.0 references for the calls that upstream added with cloisonne.

Upstream code (core/cloisonne*.py) runs on small pictures with stand-ins for the shapely and cv2
modules, which pass every call on and write down the new ones with arguments and result; further
direct calls cover other inputs. web/test/wasm/cloisonne_natives.test.ts repeats them.
"""
from __future__ import annotations

import math

import cv2
import numpy as np
import shapely
from geos_common import Pool
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
from shapely.geometry import GeometryCollection, LineString, MultiLineString, MultiPolygon, Point, Polygon, box

deterministic()
OUT = FIXTURES / "cloisonne_natives"
rng = np.random.default_rng(20261224)
pool = Pool()
arrays: dict[str, np.ndarray] = {}
cases: list[dict] = []


def store(array) -> str:
    array = np.ascontiguousarray(array)
    for key, known in arrays.items():
        if known.dtype == array.dtype and known.shape == array.shape and np.array_equal(known, array):
            return key
    arrays[f"a{len(arrays)}"] = array.copy()
    return f"a{len(arrays) - 1}"


class Shapely:
    """The shapely module, with the new functions recorded."""

    def __getattr__(self, name):
        return getattr(shapely, name)

    @staticmethod
    def record(case: dict, call):
        try:
            result = call()
        except Exception as error:  # noqa: BLE001 - errors are part of the reference
            cases.append({**case, "error": [type(error).__name__, str(error)]})
            return None
        case["result"] = pool.add(result)
        cases.append(case)
        return result

    def line_merge(self, g):
        return self.record({"op": "line_merge", "a": pool.add(g)}, lambda: shapely.line_merge(g))

    def node(self, g):
        return self.record({"op": "node", "a": pool.add(g)}, lambda: shapely.node(g))

    def clip_by_rect(self, g, *rect):
        return self.record({"op": "clip_by_rect", "a": pool.add(g), "rect": [float(v) for v in rect]},
                           lambda: shapely.clip_by_rect(g, *rect))

    def maximum_inscribed_circle(self, g, tolerance):
        return self.record({"op": "maximum_inscribed_circle", "a": pool.add(g), "tolerance": tolerance},
                           lambda: shapely.maximum_inscribed_circle(g, tolerance=tolerance))

    def line_interpolate_point(self, g, distances, normalized=False):
        result = shapely.line_interpolate_point(g, distances, normalized=normalized)
        cases.append({"op": "line_interpolate_point", "a": pool.add(g), "distances": store(np.float64(distances)),
                      "normalized": normalized, "coords": store(shapely.get_coordinates(result))})
        return result

    def intersects_xy(self, g, x, y):
        result = shapely.intersects_xy(g, x, y)
        xs, ys = np.broadcast_arrays(x, y)
        cases.append({"op": "intersects_xy", "a": pool.add(g), "x": store(np.float64(xs).ravel()),
                      "y": store(np.float64(ys).ravel()), "inside": store(np.uint8(result).ravel()),
                      "contains": store(np.uint8(shapely.contains_xy(g, xs, ys)).ravel())})
        return result


class Cv2:
    """The cv2 module, with the new functions recorded."""

    def __getattr__(self, name):
        return getattr(cv2, name)

    def Sobel(self, src, ddepth, dx, dy):
        out = cv2.Sobel(src, ddepth, dx, dy)
        cases.append({"op": "Sobel", "src": store(src), "ddepth": ddepth, "dx": dx, "dy": dy, "out": store(out)})
        return out

    def watershed(self, image, markers):
        case = {"op": "watershed", "src": store(image), "markers": store(markers)}
        out = cv2.watershed(image, markers)
        cases.append({**case, "out": store(out)})
        return out

    def distanceTransform(self, src, kind, mask):
        out = cv2.distanceTransform(src, kind, mask)
        cases.append({"op": "distanceTransform", "src": store(src), "kind": kind, "mask": mask, "out": store(out)})
        return out

    def fillPoly(self, img, pts, color, shift=0, offset=(0, 0)):
        case = {"op": "fillPoly", "src": store(img), "pts": [store(p) for p in pts], "color": color, "shift": shift,
                "offset": [int(v) for v in offset]}
        out = cv2.fillPoly(img, pts, color, shift=shift, offset=offset)
        cases.append({**case, "out": store(img)})
        return out

    def erode(self, src, kernel):
        out = cv2.erode(src, kernel)
        cases.append({"op": "erode", "src": store(src), "kernel": store(kernel), "out": store(out)})
        return out


geos, cv = Shapely(), Cv2()

# 1. Upstream code.
import core.cloisonne as cloisonne  # noqa: E402
import core.cloisonne_geometry as geometry  # noqa: E402
import core.cloisonne_structure as structure  # noqa: E402

for module in (cloisonne, geometry, structure):
    module.shapely = geos
    module.cv2 = cv

height, width = 90, 120
y, x = np.indices((height, width))
artwork = np.zeros((height, width, 3), np.uint8)
artwork[...] = np.stack((200 + x // 6, 180 - y // 3, 90 + (x + y) // 8), axis=-1)
artwork[(x - 40) ** 2 + (y - 45) ** 2 < 24**2] = [40, 90, 170]
artwork[(x - 85) ** 2 / 2 + (y - 40) ** 2 < 20**2] = [225, 60, 50]
artwork[60:75, 60:110] = [30, 160, 80]
artwork = np.clip(artwork.astype(int) + rng.integers(-6, 7, artwork.shape), 0, 255).astype(np.uint8)
solid = (x - 60) ** 2 / 1.9 + (y - 45) ** 2 < 43**2
ink = np.full((height, width, 3), 235, np.uint8)
cv2.ellipse(ink, (60, 45), (40, 28), 12, 0, 300, (20, 20, 30), 4)
cv2.line(ink, (25, 70), (95, 20), (25, 25, 25), 3)
recipes = (x // 40).astype(np.int16)[..., None]
for source, picture in (("structural", artwork), ("lineart", ink)):
    design = cloisonne.build_design(picture, solid, recipes, .2, .64, .4, wire_source=source, source_rgb=picture)
    print(source, len(design.cells), "cells", round(design.wire.area, 3), "mm2")
flat = np.uint8([[230, 40, 40], [40, 160, 70], [40, 60, 210]])[np.int64((x > 60) + (y > 45) * (x < 80))]
design = cloisonne.build_design(flat, solid, recipes, .2, .64, .4)
print("palette", len(design.cells), "cells", design.max_wire_thickness_mm)
design.wire_mask(solid.shape, .2) if callable(getattr(design, "wire_mask", None)) else None
upstream = len(cases)


# 2. Direct calls.
def star(cx, cy, radius, n, jitter=0.5):
    a = np.sort(rng.uniform(0, 2 * math.pi, n))
    r = radius * (1 - jitter * rng.random(n))
    return np.column_stack((cx + r * np.cos(a), cy + r * np.sin(a)))


hole = Polygon(star(0, 0, 12, 31, .3), [star(1, 0, 4, 9, .2)])
lines = MultiLineString([rng.uniform(-10, 10, (5, 2)) for _ in range(6)])
shapes = [hole, lines, MultiPolygon([box(0, 0, 4, 4), box(4, 4, 9, 7)]), LineString([(0, 0), (6, 6), (6, 0), (0, 6)]),
          MultiLineString([[(0, 0), (1, 0)], [(1, 0), (2, 1)], [(2, 1), (3, 0)], [(2, 1), (2, 5)], [(9, 9), (8, 9)]]),
          shapely.set_precision(hole, 0.0001), Polygon(), LineString(), GeometryCollection([hole, lines]), Point(1, 2)]
for shape in shapes:
    geos.line_merge(shape)
    geos.node(shape)
    for rect in ((-5, -5, 5, 5), (0, 0, 4, 4), (20, 20, 30, 30), (-50, -50, 50, 50)):
        geos.clip_by_rect(shape, *rect)
    for tolerance in (0.5, 0.01):
        geos.maximum_inscribed_circle(shape, tolerance)
geos.clip_by_rect(hole, 5, 5, -5, -5)
track = LineString(star(0, 0, 9, 12))
ring = shapely.LinearRing(star(0, 0, 9, 12))
for line in (track, ring, LineString([(0, 0), (0, 0), (3, 4)]), LineString()):
    for normalized in (False, True):
        geos.line_interpolate_point(line, np.array([0, .25, .5, 1, 3.75, 200, -1, -.3]), normalized)
grid = np.arange(-12, 12.5, 1.0)
for shape in (hole, box(-3, -3, 4, 5), MultiPolygon([box(0, 0, 4, 4), box(4, 4, 9, 7)]), track, Point(1, 2)):
    geos.intersects_xy(shape, grid[None, :], grid[:, None])
rings = [LineString(star(*rng.uniform(-20, 20, 2), 4, 8)) for _ in range(40)] + [None, LineString()]
tree = shapely.STRtree(rings)
for distance in (0.0, 0.5, 3.0, 100.0):
    pairs = tree.query(rings, predicate="dwithin", distance=distance)
    single = tree.query(rings[3], predicate="dwithin", distance=distance)
    cases.append({"op": "dwithin", "group": [pool.add(r) for r in rings], "distance": distance,
                  "pairs": store(pairs.astype(np.int32)), "single": store(single.astype(np.int32))})

noise = rng.integers(0, 256, (37, 41, 3), dtype=np.uint8)
for src in (noise, noise[:, :, 0], noise.astype(np.float32) * np.float32(0.37), noise[:1].astype(np.float32),
            noise[:, :1, 1].astype(np.float32)):
    cv.Sobel(src, -1, 1, 0)
    cv.Sobel(src, -1, 0, 1)
for size in ((1, 1), (3, 200), (200, 5), (97, 131)):
    bits = (rng.random(size) < 0.93).astype(np.uint8)
    cv.distanceTransform(bits, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    cv.distanceTransform(np.ones(size, np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)  # no zero pixel
    cv.erode(bits, np.ones((3, 3), np.uint8))
disc = ((np.indices((150, 170)) - np.array([70, 90])[:, None, None]) ** 2).sum(axis=0) < 61**2
cv.distanceTransform(disc.astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
cv.erode(disc.astype(np.uint8), np.ones((3, 3), np.uint8))
for seed in range(3):
    markers = np.zeros((37, 41), np.int32)
    for label in range(1, 6):
        r, c = rng.integers(0, 34), rng.integers(0, 38)
        markers[r:r + 3, c:c + 3] = label
    cv.watershed(cv2.GaussianBlur(noise, (0, 0), 1 + seed), markers)
for shift in (0, 4, 8):
    for offset in ((0, 0), (-7, 13), (300, -250)):
        polys = [np.rint((star(30, 25, 28, 14) if i == 0 else star(30, 25, 9, 7)) * 2**shift).astype(np.int32) for i in range(2)]
        cv.fillPoly(np.zeros((52, 63), np.uint8), polys, 1, shift=shift, offset=offset)

counts: dict[str, list[int]] = {}
for index, case in enumerate(cases):
    counts.setdefault(case["op"], [0, 0])[index >= upstream] += 1
print("calls [upstream, direct]:", counts)
save_npz(OUT / "arrays.npz", **arrays, **pool.arrays("pool"))
save_json(OUT / "cases.json", cases)
write_manifest(OUT, source="generated by tools/oracle/gen_cloisonne_natives.py", license="AGPL-3.0-only",
               extra={"shapely": shapely.__version__, "geos": shapely.geos_version_string, "cv2": cv2.__version__})
