# SPDX-License-Identifier: AGPL-3.0-only
"""References for the floating-point sums in native_svg_adapter.py and svg_hole_compensation.py.

    tools/oracle/run.sh python tools/oracle/gen_svg_adapter_sums.py

Rules, fixed and committed before the port was changed to use the shared NumPy code (the earlier
port added values one after another):
  - reduceat: every bit of every result (E), for the arrays that native_svg_adapter.py:641-648
    really creates. Their shape, strides and dtype are stored. NaN only needs to be NaN.
  - decisions: the final result of the original analyze_native_svg() is E: success, or the same error
    type, message and reason code. This covers the neighbours of both 1e-12 * n limits, exact
    equality, different lengths, and -0, NaN, infinity and tiny values. The sums are not outputs.
  - rings: every bit and the order of the points that _ring_mm() gives to find_holes_mm() (E). The
    sign of an almost zero sum decides the order.
Limits, inputs and outputs must not be changed to make a test pass.
"""
import gzip
import json
import math
import random
import struct
from types import SimpleNamespace

import numpy as np
from shapely.geometry import Polygon
from oracle_common import FIXTURES, deterministic

import core.svg_hole_compensation as compensation
from core import native_svg_adapter as adapter

LENGTHS = [1, 2, 3, 4, 7, 8, 9, 10, 15, 16, 17, 18, 24, 33, 64, 127, 128, 129, 130, 137, 200, 256,
           257, 258, 513]
hex_of = lambda v: struct.pack(">d", float(v)).hex()


# ------------------------------------------------------------------- reduceat

def reduceat_cases():
    rng = np.random.default_rng(641)
    cases = []

    def add(name, lengths, change=None):
        paints = int(rng.integers(1, 40))
        raw = rng.random((paints, 4))
        offsets = np.concatenate([[0], np.cumsum(lengths)]).astype(np.uint64)
        n = int(offsets[-1])
        positions = np.searchsorted(np.arange(paints, dtype=np.int32),
                                    rng.integers(0, paints, n).astype(np.int32))
        weights = rng.random(n)
        if change:
            change(raw, weights)
        raw.setflags(write=False)
        weights.setflags(write=False)
        # The same expressions as native_svg_adapter.py:641-648.
        weighted_rgb = raw[positions, :3] * weights[:, np.newaxis]
        starts = offsets[:-1].astype(np.intp, copy=False)
        result = np.add.reduceat(weighted_rgb, starts, axis=0)
        cases.append({
            "name": name, "shape": list(weighted_rgb.shape), "strides": list(weighted_rgb.strides),
            "dtype": weighted_rgb.dtype.str, "c_contiguous": bool(weighted_rgb.flags.c_contiguous),
            "f_contiguous": bool(weighted_rgb.flags.f_contiguous), "starts": starts.tolist(),
            "values": [hex_of(v) for v in weighted_rgb.ravel(order="C")],
            "result_shape": list(result.shape), "result": [hex_of(v) for v in result.ravel(order="C")]})

    for n in LENGTHS:
        add(f"one/{n}", [n])
    for i in range(12):
        add(f"mixed/{i}", rng.choice(LENGTHS[:18], size=int(rng.integers(2, 8))))
    add("many-short", rng.integers(1, 5, 60))

    def extremes(raw, weights):
        raw[:] = rng.choice([0.0, -0.0, 1.0, 5e-324, 2.0**-1022, 2.0**-53, 1 - 2.0**-53], raw.shape)
        weights[:] = rng.choice([1.0, 5e-324, 2.0**-1022, 2.0**-53, 0.1], weights.shape)

    def negative_zero(raw, weights):
        raw[:] = -0.0

    def not_finite(raw, weights):  # rejected by the adapter, but defined by NumPy
        raw[0] = (np.nan, np.inf, 1e308)
        weights[::2] = 1e10

    for n in (1, 2, 3, 8, 9, 130):
        add(f"extremes/{n}", [n, 3], extremes)
        add(f"negative-zero/{n}", [n], negative_zero)
    with np.errstate(all="ignore"):
        add("not-finite/9", [9, 130], lambda raw, weights: not_finite(np.resize(raw, raw.shape), weights)
            if raw.shape[1] < 3 else (raw.__setitem__((0, slice(0, 3)), (np.nan, np.inf, 1e308)),
                                      weights.__setitem__(slice(None, None, 2), 1e10)))
    return cases


# ------------------------------------------------------------------ decisions

def collection(colors, contributors, kinds, draws, sources):
    """One separate square per geometry. contributors: (draw, source, kind, weight) lists."""
    n = len(colors)
    coordinates = []
    for i in range(n):
        x = 10 * i
        coordinates += [x, 0, x + 5, 0, x + 5, 5, x, 5, x, 0]
    flat = [c for group in contributors for c in group]
    offsets = np.concatenate([[0], np.cumsum([len(g) for g in contributors])])
    rgba_f64 = [float(v) for c in colors for v in c]
    with np.errstate(all="ignore"):
        rgba = [int(math.floor(v * 255.0 + 0.5)) % 256 if math.isfinite(v) else 0 for v in rgba_f64]
    return {
        "coordinates": coordinates, "ring_offsets": [5 * i for i in range(n + 1)],
        "polygon_offsets": list(range(n + 1)), "geometry_offsets": list(range(n + 1)),
        "hole_parent": [-1] * n, "rgba": rgba, "rgba_f64": rgba_f64, "draw_indices": draws,
        "source_indices": sources, "source_kinds": kinds, "contributor_offsets": offsets.tolist(),
        "contributor_draw_indices": [c[0] for c in flat],
        "contributor_source_indices": [c[1] for c in flat],
        "contributor_source_kinds": [c[2] for c in flat],
        "contributor_weights": [float(c[3]) for c in flat], "counts": [n, n, 0]}


DTYPES = {"coordinates": np.int64, "hole_parent": np.int64, "rgba": np.uint8, "rgba_f64": np.float64,
          "contributor_weights": np.float64,
          **{k: np.uint64 for k in ("ring_offsets", "polygon_offsets", "geometry_offsets", "contributor_offsets")}}


def as_native(c):
    out = {}
    for key, value in c.items():
        if key == "counts":
            continue
        array = np.array(value, dtype=DTYPES.get(key, np.int32))
        if key == "coordinates":
            array = array.reshape(-1, 2)
        elif key.startswith("rgba"):
            array = array.reshape(-1, 4)
        array = np.ascontiguousarray(array)
        array.setflags(write=False)
        out[key] = array
    count, components, holes = c["counts"]
    return SimpleNamespace(**out, geometry_count=count, component_count=components, hole_count=holes)


def decide(raw, visible):
    empty = SimpleNamespace(
        count=0, reason_codes=(), **{k: np.zeros(s, dtype=t) for k, s, t in (
            ("reason_ids", 0, np.int32), ("rgba", (0, 4), np.uint8), ("rgba_f64", (0, 4), np.float64),
            ("draw_indices", 0, np.int32), ("source_indices", 0, np.int32),
            ("source_kinds", 0, np.int32), ("subpath_indices", 0, np.int32))})
    for value in vars(empty).values():
        if isinstance(value, np.ndarray):
            value.setflags(write=False)
    outline = collection([(0, 0, 0, 1)], [[(0, 0, 0, 1.0)]], [0], [0], [0])
    result = SimpleNamespace(
        status="supported", reason_code="", schema_version=4, grid_to_source_unit=0.5, scale_factor=1.0,
        bbox=(0.0, 0.0, 99.0, 9.0), viewport_bounds=(0.0, 0.0, 99.0, 9.0), raw=as_native(raw),
        visible=as_native(visible), silhouette=as_native(outline), unprintable_fragments=empty,
        input_paint_count=raw["counts"][0])
    load = adapter._load_native_module
    adapter._load_native_module = lambda: SimpleNamespace(
        __version__="0.3.5", RESULT_SCHEMA_VERSION=4, analyze_svg=lambda *args: result)
    try:
        adapter.analyze_native_svg("x.svg", 100.0, 0.02, expand_stroke_to_fill=True)
        return None
    except Exception as error:
        return [type(error).__name__, str(error), getattr(error, "reason_code", None)]
    finally:
        adapter._load_native_module = load


def step(value, count):
    for _ in range(abs(count)):
        value = math.nextafter(value, math.inf if count > 0 else -math.inf)
    return value


def boundary(accepts, inside, outside):
    """Last accepted value between an accepted and a rejected one."""
    assert accepts(inside) and not accepts(outside)
    while True:
        middle = (inside + outside) / 2
        if middle in (inside, outside):
            return inside
        if accepts(middle):
            inside = middle
        else:
            outside = middle


def decision_cases():
    rng = random.Random(509)
    cases = []

    def add(name, raw, visible):
        outcome = decide(raw, visible)
        # Hexadecimal text keeps every bit of the two float arrays, including NaN and infinity.
        stored = [{**c, "rgba_f64": [hex_of(v) for v in c["rgba_f64"]],
                   "contributor_weights": [hex_of(v) for v in c["contributor_weights"]]}
                  for c in (raw, visible)]
        cases.append({"name": name, "raw": stored[0], "visible": stored[1], "error": outcome})
        return outcome

    def paints(colors):
        n = len(colors)
        return collection(colors, [[(i, i, 0, c[3])] for i, c in enumerate(colors)], [0] * n,
                          list(range(n)), list(range(n)))

    def composite(weights, color):
        return collection([color], [[(i, i, 0, w) for i, w in enumerate(weights)]], [3], [-1], [-1])

    for n in (2, 3, 4, 7, 8, 9, 10, 16, 17, 33, 128, 129, 130, 137, 257):
        for repeat in range(3):
            if repeat == 0:
                weights = [0.1 if n <= 9 else 1.0 / (n + 1)] * n
            else:
                weights = [rng.random() ** rng.choice((1, 6)) + 1e-9 for _ in range(n)]
                total = math.fsum(weights) * rng.uniform(1.05, 3)
                weights = [w / total for w in weights]
            total = float(np.sum(np.array(weights)))
            limit = 1e-12 * max(1, n)

            # Limit 1 (:509-516). Equal colors everywhere keep the second check far from its limit only
            # for black, so use black paints.
            black = paints([(0.0, 0.0, 0.0, 1.0)] * n)
            accepts = lambda alpha: bool(np.isclose(total, alpha, rtol=0.0, atol=limit))
            edges = {"equal": total, "low": boundary(accepts, total, total - 2 * limit),
                     "high": boundary(accepts, total, total + 2 * limit)}
            for side, edge in edges.items():
                for offset in (-3, -2, -1, 0, 1, 2, 3):
                    alpha = step(edge, offset)
                    add(f"weights/{n}/{repeat}/{side}/{offset}", black,
                        composite(weights, (0.0, 0.0, 0.0, alpha)))

            # Limit 2 (:634-655), in one channel, with the alpha exactly equal to the sum.
            colors = [(rng.random(), rng.random(), rng.random(), 1.0) for _ in range(n)]
            channel = repeat
            raw = paints(colors)
            products = np.array([c[:3] for c in colors]) * np.array(weights)[:, np.newaxis]
            sums = np.add.reduceat(products, np.array([0]), axis=0)[0]
            base = [float(s / total) for s in sums]
            near = lambda value: bool(np.isclose(sums[channel], value * total, rtol=0.0, atol=limit))
            span = 4 * limit / total
            for side, edge in {
                "equal": base[channel], "low": boundary(near, base[channel], base[channel] - span),
                "high": boundary(near, base[channel], base[channel] + span),
            }.items():
                for offset in (-2, -1, 0, 1, 2):
                    color = list(base)
                    color[channel] = step(edge, offset)
                    if 0.0 <= color[channel] <= 1.0:
                        add(f"rgb/{n}/{repeat}/{side}/{offset}", raw, composite(weights, (*color, total)))

    # Special values, in one weight, one raw color or the visible color.
    special = {"nan": math.nan, "inf": math.inf, "-inf": -math.inf, "-0": -0.0, "0": 0.0, "tiny": 5e-324,
               "below-1": step(1.0, -1), "1": 1.0, "above-1": step(1.0, 1), "negative": -5e-324}
    for name, value in special.items():
        for n in (2, 9):
            weights = [0.5 / n] * n
            total = float(np.sum(np.array(weights)))
            black = paints([(0.0, 0.0, 0.0, 1.0)] * n)
            changed = list(weights)
            changed[n // 2] = value
            new_total = float(np.sum(np.array(changed)))
            alpha = new_total if 0 <= new_total <= 1 else total
            add(f"special/weight/{name}/{n}", black, composite(changed, (0.0, 0.0, 0.0, alpha)))
            colors = [[0.0, 0.0, 0.0, 1.0] for _ in range(n)]
            colors[n // 2][1] = value
            add(f"special/raw/{name}/{n}", paints([tuple(c) for c in colors]),
                composite(weights, (0.0, 0.0, 0.0, total)))
            add(f"special/visible/{name}/{n}", black, composite(weights, (0.0, value, 0.0, total)))
            add(f"special/alpha/{name}/{n}", black, composite(weights, (0.0, 0.0, 0.0, value)))

    # Several geometries of different lengths; only one is just outside its limit.
    for wrong in range(-1, 4):
        groups, colors = [], []
        raw = paints([(rng.random(), 0.25, rng.random(), 1.0) for _ in range(130)])
        source = np.array(raw["rgba_f64"]).reshape(-1, 4)[:, :3]
        for i, n in enumerate((2, 9, 130, 3)):
            w = [0.9 / n] * n
            s = float(np.sum(np.array(w)))
            rgb = np.add.reduceat(source[:n] * np.array(w)[:, np.newaxis], np.array([0]), axis=0)[0] / s
            if i == wrong:
                rgb[2] += 1.001e-12 * n / s
            groups.append([(k, k, 0, v) for k, v in enumerate(w)])
            colors.append((*map(float, rgb), s))
        add(f"several/{wrong}", raw, collection(colors, groups, [3] * 4, [-1] * 4, [-1] * 4))
    return cases


# ---------------------------------------------------------------------- rings

def ring_cases():
    """Rings that cross themselves, so that large positive and negative terms almost cancel.

    Upstream does not check whether these polygons are valid. GEOS reports a small positive area,
    but the sign of the sum, and so the order of the points, can depend on how it is added.
    """
    rng = random.Random(157)
    cases = []
    for n in (4, 5, 6, 7, 8, 9, 10, 11, 12, 18, 34, 130, 131, 132, 140, 260):
        kept = 0
        for _ in range(4000):
            points = [(rng.uniform(-9, 9), rng.uniform(-9, 9)) for _ in range(n - 1)]
            # Move one point so that the signed area is close to zero.
            (ax, ay), (cx, cy) = points[-2], points[0]
            rest = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(points[:-1], points[1:-1]))
            bx = points[-1][0]
            if abs(ax - cx) < 1e-3:
                continue
            points[-1] = (bx, step((-rest - bx * (cy - ay)) / (ax - cx), rng.randint(-3, 3)))
            polygon = Polygon(points)
            if not polygon.area > 0:
                continue
            scale = rng.choice((1.0, 0.37, 2.9))
            captured = []

            class Native:
                @staticmethod
                def find_holes_mm(rings, area, width):
                    captured.extend(rings)
                    return [], []

            load = compensation.import_module
            compensation.import_module = lambda name: Native
            try:
                compensation.compensate_svg_regions(
                    [{"geometry": polygon}], silhouette=polygon, scale_factor=scale)
            finally:
                compensation.import_module = load
            source = np.asarray(polygon.exterior.coords, dtype=np.float64)
            scaled = source * scale
            edges = scaled[1:] - scaled[0]
            products = edges[:-1, 0] * edges[1:, 1] - edges[:-1, 1] * edges[1:, 0]
            assert products.flags.c_contiguous and products.ndim == 1
            forward = 0.0
            for v in products:
                forward += float(v)
            differs = (forward > 0) != (float(np.sum(products)) > 0)
            # Keep every ring whose order depends on how the values are added, and a few others.
            if not differs and kept >= 6:
                continue
            kept += 0 if differs else 1
            cases.append({
                "points": len(source), "scale": scale, "products": len(products),
                "order_depends_on_sum": differs,
                "ring": [hex_of(v) for v in source.ravel()],
                "output": [hex_of(v) for v in np.asarray(captured[0]).ravel()]})
            if sum(c["points"] == len(source) for c in cases) >= 12:
                break
    return cases


def main():
    deterministic()
    data = {"numpy": np.__version__, "reduceat": reduceat_cases(), "decisions": decision_cases(),
            "rings": ring_cases()}
    target = FIXTURES / "svg_core" / "sums.json.gz"
    raw = json.dumps(data, separators=(",", ":"), allow_nan=False).encode()
    target.write_bytes(gzip.compress(raw, 9, mtime=0))
    print(target, len(raw), target.stat().st_size)
    print("reduceat layouts:", sorted({(c["dtype"], c["c_contiguous"], c["f_contiguous"]) for c in data["reduceat"]}))
    for prefix in ("weights", "rgb", "special", "several"):
        group = [c for c in data["decisions"] if c["name"].startswith(prefix)]
        print(prefix, len(group), "accepted:", sum(c["error"] is None for c in group),
              sorted({c["error"][1][:60] for c in group if c["error"]}))
    print("rings", len(data["rings"]), "order depends on sum:", sum(c["order_depends_on_sum"] for c in data["rings"]))


if __name__ == "__main__":
    main()
