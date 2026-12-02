# SPDX-License-Identifier: AGPL-3.0-only
"""References for contour normalization: core/vector_structure.py (_finish_normalized_contour,
_normalize_contours), core/vector_engine.py (_normalize_contours_many) and core/geos_buffer_fast.py.

All inputs are generated here. No dense GEOS backend is configured, as in a standard installation.
Each step gets saved inputs. `--check` compares with the committed files and writes nothing.
"""
from __future__ import annotations

import gzip
import json
import logging
import sys

import numpy as np
import shapely
from oracle_common import FIXTURES, deterministic, save_npz, write_manifest
from shapely.geometry import GeometryCollection, LineString, MultiPolygon, Point, Polygon, box

from core import geos_buffer_fast as fast
from core import vector_engine as ve
from core import vector_structure as vs
from geos_common import Pool

deterministic()
OUT = FIXTURES / "vector_structure"
BUFFER = dict(quad_segs=1, join_style="mitre", mitre_limit=2.0)
FINISH = vs._finish_normalized_contour.__code__
rng = np.random.default_rng(20261203)
assert fast.resolve_runtime_backend() is None

pool = Pool()
stored: dict[tuple, int] = {}
geometries = []


def ref(geometry) -> int | None:
    """Store a geometry. The same bytes are stored once; object identity is recorded separately."""
    if geometry is None:
        return None
    key = (shapely.to_wkb(geometry, include_srid=True), float(shapely.get_precision(geometry)))
    if key not in stored:
        geometries.append(geometry)
        stored[key] = pool.add(geometry)
    return stored[key]


def parts(geometry) -> int | None:
    return len(geometry.geoms) if hasattr(geometry, "geoms") else None


# ---------------------------------------------------------------- inputs
def grid(n, make, step=3):
    side = int(np.ceil(n ** 0.5))
    return [make(step * (i % side), step * (i // side)) for i in range(n)]


def square(size):
    return lambda x, y: box(x, y, x + size, y + size)


def star(x, y, radius, n):
    angles = np.sort(rng.uniform(0, 2 * np.pi, n))
    radii = radius * rng.uniform(0.5, 1, n)
    return Polygon(np.column_stack((x + radii * np.cos(angles), y + radii * np.sin(angles))))


def holed(x, y):
    return Polygon([(x, y), (x + 2, y), (x + 2, y + 2), (x, y + 2)], [[(x + .5, y + .5), (x + .5, y + 1), (x + 1, y + 1)]])


def stars(n):
    # The same stars as the first measurement of the two paths: 2092 of 2100 are valid.
    global rng
    saved, rng = rng, np.random.default_rng(7)
    try:
        return [p for p in grid(n, lambda x, y: star(x, y, 1.2, 9)) if p.is_valid]
    finally:
        rng = saved


small: dict[str, object] = {
    "none": None,
    "empty_polygon": Polygon(),
    "empty_multi": MultiPolygon(),
    "empty_collection": GeometryCollection(),
    "point": Point(1, 2),
    "line": LineString([(0, 0), (5, 1), (6, 6)]),
    "box": box(0, 0, 10, 10),
    "hole": holed(0, 0),
    "tiny_hole": Polygon([(0, 0), (9, 0), (9, 9), (0, 9)], [[(4, 4), (4, 4.02), (4.02, 4.02), (4.02, 4)]]),
    "slit": Polygon([(0, 0), (10, 0), (10, 10), (5.01, 10), (5.01, 1), (5, 1), (5, 10), (0, 10)]),
    "gap_closes": MultiPolygon([box(0, 0, 5, 5), box(5.05, 0, 10, 5)]),
    "gap_at_limit": MultiPolygon([box(0, 0, 5, 5), box(5.06, 0, 10, 5)]),
    "gap_stays": MultiPolygon([box(0, 0, 5, 5), box(5.07, 0, 10, 5)]),
    "touch_point": MultiPolygon([box(0, 0, 5, 5), box(5, 5, 10, 10)]),
    "shared_edge": MultiPolygon([box(0, 0, 5, 5), box(5, 0, 10, 5)]),  # invalid
    "overlap": MultiPolygon([box(0, 0, 6, 6), box(4, 4, 10, 10)]),  # invalid
    "bowtie": Polygon([(0, 0), (10, 10), (10, 0), (0, 10)]),  # invalid
    "collection": GeometryCollection([box(0, 0, 2, 2), LineString([(5, 5), (9, 9)])]),
    "sliver": Polygon([(0, 0), (100, 0), (100, 1e-9)]),
    "zero_area": Polygon([(0, 0), (1, 1), (2, 2)]),
    "needle": Polygon([(0, 0), (50, 0.001), (0, 0.002)]),
    "spike": Polygon([(0, 0), (10, 0), (10, 5), (60, 5.001), (10, 5.002), (10, 10), (0, 10)]),
    "large_offset": box(1e7, 1e7, 1e7 + 10, 1e7 + 10),
    "precision": shapely.set_precision(Polygon([(0.04, 0), (9.96, 0.02), (10, 10)]), 0.125),
    "nan": Polygon([(0, 0), (10, 0), (float("nan"), 10), (0, 10), (0, 0)]),
    "inf": Polygon([(0, 0), (10, 0), (float("inf"), 10), (0, 10), (0, 0)]),
}
for i in range(40):
    small[f"star{i}"] = star(0, 0, float(rng.uniform(0.05, 9)), int(rng.integers(3, 30)))
for i in range(40):
    # Nearly touching components, the case that the recovery branch is for.
    count = int(rng.integers(2, 7))
    small[f"cluster{i}"] = MultiPolygon([
        p for p in (star(float(rng.uniform(0, 3)) + 2.2 * k, 0, 1.1, int(rng.integers(5, 16))) for k in range(count))
        if p.is_valid
    ])

dense: dict[str, object] = {
    "boxes2047": MultiPolygon(grid(2047, square(1))),
    "boxes2048": MultiPolygon(grid(2048, square(1))),
    "boxes2049": MultiPolygon(grid(2049, square(1))),
    "holes2048": MultiPolygon(grid(2048, holed)),
    "stars": MultiPolygon(stars(2100)),
    "stars_reversed": MultiPolygon(stars(2100)[::-1]),
    # 2049 source parts, two of which merge when inflated: the inflated geometry has 2048 parts.
    "merge_to_2048": MultiPolygon(grid(2048, square(1)) + [box(-1.05, 0, -0.05, 1)]),
    # 2048 source parts, 2047 when inflated: only the first check is true.
    "merge_to_2047": MultiPolygon(grid(2047, square(1)) + [box(-1.05, 0, -0.05, 1)]),
    "close_pairs": MultiPolygon(grid(1100, square(1)) + [box(x + 1.061, y, x + 2, y + 1) for x, y in
                                                          ((3 * (i % 34), 3 * (i // 34)) for i in range(1100))]),
    "close_grid": MultiPolygon(grid(2100, square(2.93))),
    "tiny_parts": MultiPolygon(grid(2060, square(1e-6))),
    "invalid_overlap": MultiPolygon(grid(2060, square(3.5))),
}


# ---------------------------------------------------------------- recording
class Records(logging.Handler):
    def emit(self, record):
        records.append([record.levelname, getattr(record, "event", None), getattr(record, "error_type", None),
                        getattr(record, "component_count", None)])


records: list = []
handler = Records(logging.DEBUG)
fast.log.addHandler(handler)
fast.log.setLevel(logging.DEBUG)
trace: list = []
finishes: list = []
original = {name: getattr(fast, name) for name in ("try_dense_positive_buffer", "try_disconnected_inward_buffer")}
original_finish = vs._finish_normalized_contour


def recorded(name):
    def call(geometry, settings=None, **kwargs):
        out = original[name](geometry, settings, **kwargs)
        trace.append([name, geometry.geom_type, parts(geometry), None if out is None else [out.geom_type, parts(out)]])
        return out
    return call


def finish(geom, inflated, deflated):
    """Run the real function and record which return statement it used."""
    line = [None]

    def local(frame, event, _arg):
        if event == "return":
            line[0] = frame.f_lineno
        return local

    previous = sys.gettrace()
    sys.settrace(lambda frame, event, _arg: local if frame.f_code is FINISH else None)
    try:
        out = original_finish(geom, inflated, deflated)
    finally:
        sys.settrace(previous)
    source = "none" if out is None else "source" if out is geom else "deflated" if out is deflated else "new"
    finishes.append({"source": source, "line": line[0],
                     "prepared": bool(geom is not None and shapely.is_prepared(geom))})
    return out


for name in original:
    setattr(fast, name, recorded(name))
vs._finish_normalized_contour = finish
ve._finish_normalized_contour = finish


def attempt(function, *args, **kwargs) -> dict:
    trace.clear(), records.clear(), finishes.clear()
    try:
        out = function(*args, **kwargs)
        result = {"result": [ref(g) for g in out] if isinstance(out, list) else ref(out)}
    except Exception as error:  # the type and the text are part of the reference
        result = {"error": type(error).__name__, "message": str(error)}
    return {**result, "trace": list(trace), "log": list(records), "finish": list(finishes)}


# ---------------------------------------------------------------- cases
everything = {**small, **dense}
inward, finishing, single, many = [], [], [], []
for name, geom in everything.items():
    if geom is None:
        continue
    try:
        inflated = geom.buffer(0.03, **BUFFER)
        whole = inflated.buffer(-0.03, **BUFFER)
    except shapely.errors.ShapelyError:
        continue
    dense_input = name in dense
    item = {"name": name, "geometry": ref(inflated), "parts": parts(inflated), "inflated_dense":
            vs._is_dense_normalization_geometry(inflated, 0.03)}
    item.update(attempt(original["try_disconnected_inward_buffer"], inflated, fast.BufferSettings(distance=-0.03)))
    if name in ("stars", "stars_reversed"):
        item["whole"] = ref(whole)
    inward.append(item)
    alone = None if item.get("result") is None else geometries[item["result"]]
    for kind, deflated in (("whole", whole), ("alone", alone)):
        if deflated is not None and (kind == "whole" or dense_input):
            finishing.append({"name": f"{name}/{kind}", "geom": ref(geom), "inflated": ref(inflated), "deflated": ref(deflated),
                              **attempt(finish, geom, inflated, deflated)})
# Direct calls: (name, function, geometry, distance or None for the default settings, already validated)
direct = []
two = MultiPolygon([box(0, 0, 0.05, 0.05), box(5, 5, 9, 9)])
dumbbell = Polygon([(0, 0), (4, 0), (4, 1.98), (6, 1.98), (6, 0), (10, 0), (10, 4), (6, 4), (6, 2.02), (4, 2.02), (4, 4), (0, 4)])
for label, name, geometry, distance, validated in [
    ("default", "try_disconnected_inward_buffer", small["box"], None, False),
    ("to_nothing", "try_disconnected_inward_buffer", box(0, 0, 0.05, 0.05), -0.03, False),
    ("all_parts_to_nothing", "try_disconnected_inward_buffer", MultiPolygon(grid(5, square(0.05))), -0.03, False),
    ("one_part_left", "try_disconnected_inward_buffer", two, -0.03, False),
    ("several_parts_left", "try_disconnected_inward_buffer", MultiPolygon(grid(5, square(1))), -0.03, False),
    ("one_part_splits", "try_disconnected_inward_buffer", dumbbell, -0.03, False),
    ("distance_just_below", "try_disconnected_inward_buffer", small["box"], -0.030000000000000002, False),
    ("distance_just_above", "try_disconnected_inward_buffer", small["box"], -0.029999999999999995, False),
    ("distance_positive", "try_disconnected_inward_buffer", small["box"], 0.03, False),
    ("invalid", "try_disconnected_inward_buffer", small["bowtie"], -0.03, False),
    ("invalid_already_validated", "try_disconnected_inward_buffer", small["bowtie"], -0.03, True),
    ("overlap_already_validated", "try_disconnected_inward_buffer", small["overlap"], -0.03, True),
    ("empty", "try_disconnected_inward_buffer", Polygon(), -0.03, False),
    ("line", "try_disconnected_inward_buffer", small["line"], -0.03, False),
    ("collection", "try_disconnected_inward_buffer", small["collection"], -0.03, False),
    ("nan", "try_disconnected_inward_buffer", small["nan"], -0.03, False),
    ("nan_already_validated", "try_disconnected_inward_buffer", small["nan"], -0.03, True),
    ("default", "try_dense_positive_buffer", dense["boxes2048"], None, False),
    ("other_distance", "try_dense_positive_buffer", dense["boxes2048"], 0.4, False),
    ("invalid", "try_dense_positive_buffer", dense["invalid_overlap"], 0.03, False),
    ("polygon", "try_dense_positive_buffer", small["box"], 0.03, False),
]:
    settings = None if distance is None else fast.BufferSettings(distance=distance)
    extra = {"_input_already_validated": True} if validated else {}
    direct.append({"name": label, "function": name, "geometry": ref(geometry), "distance": distance, "validated": validated,
                   **attempt(original[name], geometry, settings, **extra)})

for label, (geom, inflated, deflated) in {
    "none": (small["box"], None, None),
    "empty_inflated": (small["box"], Polygon(), small["box"]),
    "deflated_none": (small["box"], small["box"], None),
    "deflated_empty": (small["box"], small["box"], Polygon()),
    "deflated_invalid": (small["box"], small["box"], small["bowtie"]),
    "deflated_line": (small["box"], small["box"], small["line"]),
    "deflated_collection": (small["box"], small["box"], small["collection"]),
    "lost_part": (small["gap_stays"], small["gap_stays"], box(0, 0, 5, 5)),
    "lost_whole": (small["box"], small["box"], box(40, 40, 50, 50)),
    "lost_corner": (small["box"], small["box"], box(0, 0, 9, 10)),
    "source_invalid": (small["bowtie"], small["box"], box(0, 0, 1, 1)),
}.items():
    finishing.append({"name": label, "geom": ref(geom), "inflated": ref(inflated), "deflated": ref(deflated),
                      **attempt(finish, geom, inflated, deflated)})

for name, geom in everything.items():
    for delta in [0.03] if name in dense else [0.03, 0.029999999999999995, 0.030000000000000002, 0.4, 0.0, -0.03]:
        single.append({"name": name, "delta": delta, "geom": ref(geom), **attempt(vs._normalize_contours, geom, delta)})
for name in ("boxes2048", "stars"):  # just off 0.03: the dense path is not used
    for delta in (0.029999999999999995, 0.030000000000000002):
        single.append({"name": name, "delta": delta, "geom": ref(dense[name]),
                       **attempt(vs._normalize_contours, dense[name], delta)})
good = [g for n, g in small.items() if n not in ("nan", "inf")]
for name, batch in {
    "empty": [], "only_none": [None, Polygon()], "small": good, "small_reversed": good[::-1],
    "with_nan": [small["box"], small["nan"], small["hole"]],
    "mixed_dense": [small["box"], dense["boxes2048"], small["none"], dense["stars"], small["hole"], dense["boxes2047"]],
    "merge": [dense["merge_to_2048"], dense["merge_to_2047"]],
}.items():
    many.append({"name": name, "delta": 0.03, "geoms": [ref(g) for g in batch], **attempt(ve._normalize_contours_many, batch)})

# The part-by-part path fails, so upstream logs a warning and shrinks everything together.
stock_buffer = fast.shapely_buffer
for reason, replacement in {
    "geos_error": lambda *a, **k: (_ for _ in ()).throw(shapely.errors.GEOSException("forced")),
    "not_polygonal": lambda parts_, *a, **k: np.array([Point(0, 0)] * len(parts_), dtype=object),
    "invalid_result": lambda parts_, *a, **k: np.array([box(0, 0, 2, 2)] * len(parts_), dtype=object),
}.items():
    fast.shapely_buffer = replacement
    try:
        single.append({"name": "boxes2048", "delta": 0.03, "forced": reason, "geom": ref(dense["boxes2048"]),
                       **attempt(vs._normalize_contours, dense["boxes2048"], 0.03)})
        many.append({"name": "boxes2048", "delta": 0.03, "forced": reason, "geoms": [ref(dense["boxes2048"])],
                     **attempt(ve._normalize_contours_many, [dense["boxes2048"]])})
    finally:
        fast.shapely_buffer = stock_buffer

result = {"shapely": shapely.__version__, "geos": shapely.geos_version_string,
          "backend": None, "direct": direct, "inward": inward, "finish": finishing, "single": single, "many": many}
arrays = pool.arrays("g")
text = json.dumps(result, allow_nan=False)
if "--check" in sys.argv:
    saved = json.loads(gzip.decompress((OUT / "cases.json.gz").read_bytes()))
    with np.load(OUT / "geometry.npz") as npz:
        same = saved == json.loads(text) and set(npz.files) == set(arrays) and all(
            npz[key].shape == arrays[key].shape and bool(np.array_equal(npz[key], arrays[key], equal_nan=True))
            for key in arrays)
    print("same" if same else "DIFFERENT")
    sys.exit(0 if same else 1)
OUT.mkdir(parents=True, exist_ok=True)
(OUT / "cases.json.gz").write_bytes(gzip.compress(text.encode(), mtime=0))
save_npz(OUT / "geometry.npz", **arrays)
write_manifest(OUT, source="generated by this script", license="AGPL-3.0-only")

print("counts:", {k: len(result[k]) for k in ("direct", "inward", "finish", "single", "many")}, "geometries", pool.count)
print("any geometry prepared before relate_pattern:", any(f["prepared"] for c in finishing + single + many for f in c["finish"]))
for case in direct:
    out = None if case.get("result") is None else geometries[case["result"]]
    print("direct", case["name"], case["function"].split("_")[1], "->", case.get("error") or (out and (out.geom_type, parts(out), out.is_empty)),
          [r[1] for r in case["log"]])
summary: dict = {}
for case in finishing + single + many:
    for f in case["finish"]:
        key = (f["line"], f["source"]); summary[key] = summary.get(key, 0) + 1
print("finish returns (line, source): count", dict(sorted(summary.items(), key=str)))
for case in single:
    if case["name"] in dense:
        print(case["name"], case["delta"], case.get("forced", ""), [t[0].split("_")[1] + str(t[2]) + ("" if t[3] else "=None") for t in case["trace"]],
              case["log"] and [r[1] for r in case["log"]], [(f["line"], f["source"]) for f in case["finish"]], case.get("error", ""))
