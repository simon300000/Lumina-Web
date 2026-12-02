# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/rasterio_features.ts, from rasterio 1.5.2 (GDAL 3.12.2, macOS arm64), made once.

    tools/oracle/run.sh python tools/oracle/gen_numerics_rasterio.py

Product calls (upstream @ ec3df716):
  rasterio.features.shapes(mask.astype(np.uint8), mask=mask_bool, connectivity=4)
      s11_glb_preview.py:691 (the v2 GLB kernel: rings in the order and with the start point that rasterio gives are
      handed to manifold3d) and vector_glb_preview.py:1495 (`_polygonize_preview_classification`: the polygons are united
      with shapely afterwards). Source and mask are the same 0/1 image; the identity transform; only `value == 1` is used.
  rasterio.features.rasterize([(footprint, 1), ...], out_shape=(height, width), transform=from_origin(minx, maxy, s, s),
      fill=0, all_touched=True, dtype=np.uint8)      vector_glb_preview.py:2162, footprints are shapely polygons.
The port also takes other integer values and an affine transform for `shapes` (GDAL's polygon writer applies it); no
product call needs them, and a few cases check them.

Writes tests/fixtures/numerics/rasterio/cases.json (one run). Results of `shapes`: a list of {"v": value, "rings":
[[x0, y0, x1, y1, ...], ...]} (the exterior ring first, rings closed), or {"len", "sha256"} of the JSON text of that list
when it has more than 40 polygons. Results of `rasterize`: {"ones": count, "sha256" of the bytes, "rows": [text rows of 0/1]
for small images}. A case with "fma" is made so that the transform of vertices to pixels is sensitive to a fused
multiply-add. All input is synthetic.
"""
from __future__ import annotations

import hashlib
import json
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic
from rasterio.features import rasterize, shapes
from rasterio.transform import from_origin
from affine import Affine
from shapely.geometry import MultiPolygon, Polygon

OUT = FIXTURES / "numerics" / "rasterio"
rng = np.random.default_rng(20261207)
cases: list[dict[str, Any]] = []


def digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:24]


def flat(ring: Any) -> list[float]:
    return [float(v) for point in ring for v in point[:2]]


def shapes_result(source: np.ndarray, mask: np.ndarray | None, connectivity: int, transform: Affine | None) -> Any:
    kwargs: dict[str, Any] = {"connectivity": connectivity}
    if mask is not None:
        kwargs["mask"] = mask
    if transform is not None:
        kwargs["transform"] = transform
    result = []
    for geometry, value in shapes(source, **kwargs):
        assert geometry["type"] == "Polygon"
        result.append({"v": value, "rings": [flat(ring) for ring in geometry["coordinates"]]})
    text = json.dumps(result, separators=(",", ":"))
    return result if len(result) <= 40 else {"len": len(result), "sha256": digest(text)}


def add_shapes(label: str, source: np.ndarray, mask: np.ndarray | None = None, connectivity: int = 4,
               transform: Affine | None = None, product: bool = False) -> None:
    case: dict[str, Any] = {
        "kind": "shapes", "label": label, "connectivity": connectivity, "product": product,
        "h": int(source.shape[0]), "w": int(source.shape[1]), "dtype": str(source.dtype),
        "source": source.ravel().tolist(), "mask": None if mask is None else mask.astype(np.uint8).ravel().tolist(),
        "transform": None if transform is None else list(transform)[:6],
        "out": shapes_result(source, mask, connectivity, transform),
    }
    cases.append(case)


def add_binary(label: str, grid: np.ndarray, connectivity: int = 4) -> None:
    """The product call: source = grid.astype(uint8), mask = grid (bool)."""
    add_shapes(label, grid.astype(np.uint8), grid.astype(bool), connectivity, None, True)


def polygon_of(rings: list[list[float]]) -> Polygon:
    pts = [list(zip(r[0::2], r[1::2])) for r in rings]
    return Polygon(pts[0], pts[1:])


def add_rasterize(label: str, width: int, height: int, transform: Affine, polygons: list[list[list[float]]], fma: bool = False,
                  multi: bool = False) -> np.ndarray:
    geoms = [polygon_of(p) for p in polygons]
    items = [(MultiPolygon(geoms) if multi else g, 1) for g in geoms] if not multi else [(MultiPolygon(geoms), 1)]
    mask = rasterize(items, out_shape=(height, width), transform=transform, fill=0, all_touched=True, dtype=np.uint8)
    data = np.ascontiguousarray(mask, dtype=np.uint8)
    out: dict[str, Any] = {"ones": int(data.sum()), "sha256": hashlib.sha256(data.tobytes()).hexdigest()[:24]}
    if width * height <= 800:
        out["rows"] = ["".join(map(str, row)) for row in data.tolist()]
    cases.append({"kind": "rasterize", "label": label, "w": width, "h": height, "transform": list(transform)[:6],
                  "polygons": polygons, "multi": multi, "fma": fma, "out": out})
    return data


def blob(h: int, w: int, density: float) -> np.ndarray:
    grid = rng.random((h, w)) < density
    return grid


def make_shapes() -> None:
    g = np.zeros((6, 8), dtype=np.uint8)
    g[1:4, 1:3] = 1
    g[2, 5] = 1
    g[3, 4] = 1  # touches (2, 5) on a diagonal
    g[4:6, 6:8] = 1
    add_binary("rectangles and a diagonal contact, connectivity 4", g)
    add_binary("the same with connectivity 8", g, 8)
    h = np.zeros((7, 7), dtype=np.uint8)
    h[1:6, 1:6] = 1
    h[2:5, 2:5] = 0
    add_binary("a ring (one hole)", h)
    h2 = h.copy()
    h2[3, 3] = 1
    add_binary("a ring with an island in the hole", h2)
    h3 = np.ones((5, 9), dtype=np.uint8)
    h3[2, 2] = 0
    h3[2, 6] = 0
    add_binary("two holes", h3)
    d = np.zeros((6, 6), dtype=np.uint8)
    d[1, 1] = d[2, 2] = d[3, 3] = d[4, 4] = 1
    add_binary("a diagonal line, connectivity 4", d)
    add_binary("a diagonal line, connectivity 8", d, 8)
    c = np.zeros((6, 6), dtype=np.uint8)
    c[1:5, 1:5] = 1
    c[2, 2] = c[3, 3] = 0  # a hole that touches itself on a diagonal
    add_binary("holes touching on a diagonal", c)
    u = np.zeros((6, 7), dtype=np.uint8)
    u[0:5, 0:2] = 1
    u[0:5, 4:6] = 1
    u[4, 0:6] = 1
    add_binary("a U shape touching the border", u)
    add_binary("one pixel in the corner", np.pad(np.ones((1, 1), dtype=np.uint8), ((0, 4), (0, 4))))
    add_binary("all ones", np.ones((3, 5), dtype=np.uint8))
    add_binary("all zeros", np.zeros((3, 5), dtype=np.uint8))
    add_binary("one row", np.array([[0, 1, 1, 0, 1]], dtype=np.uint8))
    add_binary("one column", np.array([[0], [1], [1], [0], [1]], dtype=np.uint8))
    checker = (np.indices((6, 6)).sum(axis=0) % 2).astype(np.uint8)
    add_binary("checkerboard, connectivity 4", checker)
    add_binary("checkerboard, connectivity 8", checker, 8)
    stair = np.tril(np.ones((7, 7), dtype=np.uint8))
    add_binary("a staircase", stair)
    for n, (hh, ww, density) in enumerate(((12, 17, 0.5), (20, 25, 0.62), (30, 40, 0.55), (9, 9, 0.3))):
        add_binary(f"random blob {n} ({hh}x{ww}, {density})", blob(hh, ww, density).astype(np.uint8))
    add_binary("random blob, connectivity 8", blob(15, 20, 0.5).astype(np.uint8), 8)
    # values other than 1, a mask that differs from the source, other dtypes, an affine transform
    classes = np.array([[1, 1, 2, 2, 0], [1, 3, 3, 2, 0], [4, 3, 3, 4, 4], [4, 4, 0, 0, 4]], dtype=np.uint8)
    add_shapes("several classes, no mask", classes)
    add_shapes("several classes with a mask", classes, classes > 0)
    add_shapes("several classes, connectivity 8", classes, classes > 0, 8)
    ids = rng.integers(0, 4, (10, 12)).astype(np.int32) * 1000 - 1500
    add_shapes("int32 values, no mask", ids)
    mask = rng.random((10, 12)) > 0.3
    add_shapes("int32 values with a mask", ids, mask)
    add_shapes("negative and large values", np.array([[-51502112, 5, 5], [2**31 - 1, 5, -2**31]], dtype=np.int32))
    affine = Affine(0.25, 0.0, 10.5, 0.0, -0.25, 40.125)
    add_shapes("affine transform (from_origin-like)", classes, classes > 0, 4, affine)
    add_shapes("affine transform with rotation", classes, classes > 0, 4, Affine(0.3, 0.1, 5.1, -0.2, -0.7, 9.9))
    add_binary("an image of one pixel", np.ones((1, 1), dtype=np.uint8))


def rect(x0: float, y0: float, x1: float, y1: float) -> list[float]:
    return [x0, y0, x1, y0, x1, y1, x0, y1, x0, y0]


def make_rasterize() -> None:
    t = from_origin(0.0, 10.0, 1.0, 1.0)
    add_rasterize("rectangle on pixel edges", 10, 10, t, [[rect(2, 3, 6, 7)]])
    add_rasterize("rectangle between pixel edges", 10, 10, t, [[rect(2.3, 3.6, 6.2, 7.9)]])
    add_rasterize("rectangle with a hole", 12, 12, from_origin(0.0, 12.0, 1.0, 1.0), [[rect(1.2, 1.2, 10.8, 10.8), rect(4.1, 4.1, 7.7, 7.7)]])
    add_rasterize("clockwise exterior", 10, 10, t, [[rect(2.5, 3.5, 6.5, 7.5)[::-1]]])
    add_rasterize("triangle", 12, 12, t, [[[1.5, 1.5, 10.5, 2.5, 4.5, 9.5, 1.5, 1.5]]])
    add_rasterize("thin sliver", 12, 12, t, [[[1.0, 1.0, 11.0, 1.3, 11.0, 1.35, 1.0, 1.05, 1.0, 1.0]]])
    add_rasterize("a segment of width zero", 12, 12, t, [[[2.0, 3.0, 9.0, 3.0, 9.0, 3.0, 2.0, 3.0]]])
    add_rasterize("a vertical sliver", 10, 10, t, [[[3.2, 1.0, 3.25, 1.0, 3.25, 8.0, 3.2, 8.0, 3.2, 1.0]]])
    add_rasterize("horizontal edges at pixel centres", 10, 10, t, [[rect(1.0, 2.5, 8.0, 6.5)]])
    add_rasterize("horizontal edges at pixel centres, clockwise", 10, 10, t, [[rect(1.0, 2.5, 8.0, 6.5)[::-1]]])
    add_rasterize("vertical edges at pixel centres", 10, 10, t, [[rect(1.5, 2.0, 7.5, 6.0)]])
    add_rasterize("partly outside the image", 10, 10, t, [[rect(-3.2, 5.5, 4.3, 13.4)]])
    add_rasterize("entirely outside the image", 10, 10, t, [[rect(20, 20, 25, 25)]])
    add_rasterize("covering the whole image", 10, 10, t, [[rect(-2, -2, 14, 14)]])
    add_rasterize("two polygons", 14, 10, from_origin(0.0, 10.0, 1.0, 1.0), [[rect(1.1, 1.1, 4.9, 4.9)], [rect(6.5, 3.5, 12.9, 8.2)]])
    add_rasterize("a multipolygon", 14, 10, from_origin(0.0, 10.0, 1.0, 1.0), [[rect(1.1, 1.1, 4.9, 4.9)], [rect(6.5, 3.5, 12.9, 8.2)]], multi=True)
    add_rasterize("overlapping polygons", 10, 10, t, [[rect(1, 1, 6, 6)], [rect(4, 4, 9, 9)]])
    add_rasterize("a point-sized polygon", 10, 10, t, [[rect(4.4, 4.4, 4.45, 4.45)]])
    add_rasterize("a polygon inside one pixel", 10, 10, t, [[rect(4.1, 4.2, 4.8, 4.9)]])
    ps = 1 / 12.5
    for name, (minx, maxy, pixel) in {"a fractional origin": (13.37, 77.123, 0.1), "from_origin(minx, maxy, 1/ppm, 1/ppm)": (3.3, 45.7, ps)}.items():
        tr = from_origin(minx, maxy, pixel, pixel)
        add_rasterize(name, 40, 30, tr, [[rect(minx + 2.3 * pixel * 10, maxy - 20 * pixel, minx + 35 * pixel, maxy - 4.4 * pixel * 10)]])
    # footprints at integer multiples of the pixel size: the vertex arithmetic decides which edge pixels are burnt
    sensitive = 0
    for k in range(160):
        ppm = float(rng.choice([4.0, 5.0, 8.0, 10.0, 12.5, 7.3, 3.7, 16.0]))
        minx = float(np.round(rng.uniform(-50, 50), int(rng.integers(0, 4))))
        maxy = float(np.round(rng.uniform(-50, 50), int(rng.integers(0, 4))))
        pixel = 1.0 / ppm
        w, h = int(rng.integers(8, 28)), int(rng.integers(8, 28))
        tr = from_origin(minx, maxy, pixel, pixel)
        polygons = []
        for _ in range(int(rng.integers(1, 3))):
            cx = sorted(int(v) for v in rng.integers(0, w + 1, 2))
            cy = sorted(int(v) for v in rng.integers(0, h + 1, 2))
            if cx[0] == cx[1] or cy[0] == cy[1]:
                continue
            x0, x1 = (minx + c * pixel for c in cx)
            y0, y1 = (maxy - c * pixel for c in cy)
            ring = rect(x0, y1, x1, y0)
            if k % 3 == 0:  # a triangle with vertices on pixel corners
                ring = [x0, y1, x1, y1, x0, y0, x0, y1]
            polygons.append([ring])
        if polygons:
            data = add_rasterize(f"grid-aligned footprint {k}", w, h, tr, polygons, fma=True)
            sensitive += int(data.sum() > 0)
    print("grid-aligned cases with burnt pixels:", sensitive)


def main() -> None:
    deterministic()
    make_shapes()
    make_rasterize()
    OUT.mkdir(parents=True, exist_ok=True)
    text = json.dumps({"rasterio": "1.5.2", "gdal": "3.12.2", "cases": cases}, separators=(",", ":"))
    # no path of this machine may reach Git
    assert not any(prefix + word in text for prefix, word in (("/Us", "ers/"), ("/priv", "ate/"), ("/var/fol", "ders/")))
    (OUT / "cases.json").write_text(text + "\n", encoding="utf-8")
    print(len(cases), "cases", len(text), "bytes")


if __name__ == "__main__":
    main()
