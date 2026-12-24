# SPDX-License-Identifier: AGPL-3.0-only
"""References for the structure plan of core/vector_structure.py: _filter_backing_holes,
_prepare_footprint, VectorStructurePlan.in_units and resolve_structure_plan.

All inputs are generated here. Run once: tools/oracle/run.sh python tools/oracle/gen_vector_structure_plan.py
"""
from __future__ import annotations

import dataclasses
import json
import math
from types import SimpleNamespace

import numpy as np
import shapely
from oracle_common import FIXTURES, deterministic, save_npz, write_manifest
from shapely.geometry import GeometryCollection, LineString, MultiPolygon, Polygon, box
from shapely.geometry.base import BaseGeometry

from core import vector_structure as vs
from core.svg_coordinate_domain import SvgCoordinateDomain
from geos_common import Pool

deterministic()
OUT = FIXTURES / "vector_structure_plan"
pool = Pool()


def ref(geometry) -> int | None:
    return None if geometry is None else pool.add(geometry)


def number(value):
    if isinstance(value, float) and not math.isfinite(value):
        return {"$float": "nan" if math.isnan(value) else ("inf" if value > 0 else "-inf")}
    return value


def encode(value):
    """Tag values that JSON cannot hold, so the test can rebuild the same objects."""
    if isinstance(value, BaseGeometry):
        return {"$geometry": ref(value)}
    if isinstance(value, SvgCoordinateDomain):
        return {"$domain": {f.name: getattr(value, f.name) for f in dataclasses.fields(value)}}
    if isinstance(value, vs.VectorStructurePlan):
        return {"$plan": {
            "body": ref(value.body), "envelope": ref(value.envelope), "outline": ref(value.outline),
            "outline_width_mm": number(value.outline_width_mm), "mm_per_unit": number(value.mm_per_unit),
            "precision_grid": number(value.precision_grid),
            "inner_outline_width_mm": number(value.inner_outline_width_mm),
        }}
    if isinstance(value, dict):
        return {key: encode(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [encode(item) for item in value]
    return number(value)


def error(exc: Exception) -> dict:
    return {"error": type(exc).__name__, "message": str(exc)}


# ---------------------------------------------------------------- inputs
def ring(cx, cy, w, h):
    return [(cx, cy), (cx + w, cy), (cx + w, cy + h), (cx, cy + h)]


# An acute tip (mitre clipped by the bounding box) and a hole that survives the cleanup.
tip = Polygon([(0, 0), (30, 0), (30, 20), (6, 20), (-12, 34)], [ring(10, 5, 8, 8)])
# Two parts 0.5 apart (the 0.4 close joins them) and a far part with a hole.
multi = MultiPolygon([
    box(0, 0, 10, 10), box(10.5, 0, 20, 10),
    Polygon(ring(40, 0, 15, 15), [ring(44, 4, 6, 5)]),
])
overlapping = [box(0, 0, 12, 8), box(8, 4, 20, 14)]
far = box(30, 0, 36, 6)

domain = SvgCoordinateDomain(source_grid_size=0.001, source_mm_per_unit=0.35, source_bbox=(0.0, 0.0, 120.0, 90.0))
working = shapely.set_precision(
    shapely.affinity.scale(tip, xfact=2.5, yfact=2.5, origin=(0, 0)), domain.grid_size,
)
working_floating = shapely.affinity.scale(multi, xfact=1.7, yfact=1.7, origin=(0, 0))

# ---------------------------------------------------------------- _filter_backing_holes
filter_cases = []
holes = Polygon(ring(0, 0, 10, 10), [ring(1, 1, 0.5, 1), ring(3, 1, 1, 1), ring(5, 1, 2, 2), ring(1, 5, 0.25, 1.2)])
for name, geometry, minimum in [
    ("polygon/default", holes, None),
    ("polygon/0.3", holes, 0.3),
    ("polygon/no_holes", box(0, 0, 2, 2), None),
    ("multipolygon", MultiPolygon([holes, Polygon(ring(20, 0, 5, 5), [ring(21, 1, 0.9, 0.9)])]), None),
    ("none", None, None),
    ("empty", Polygon(), None),
    ("line", LineString([(0, 0), (1, 1)]), None),
    ("collection", GeometryCollection([holes]), None),
]:
    result = vs._filter_backing_holes(geometry) if minimum is None else vs._filter_backing_holes(geometry, minimum)
    filter_cases.append({"name": name, "input": ref(geometry), "min_hole_area": minimum,
                         "result": ref(result), "same": result is geometry})

# ---------------------------------------------------------------- _prepare_footprint
prepare_cases = []
for name, source, scale, units, as_working in [
    ("legacy/scale2", tip, 2.0, 1.0, False),
    ("working/grid", working, 0.3584, domain.source_units_per_unit, True),
    ("working/floating", working_floating, 0.3584, domain.source_units_per_unit, True),
]:
    result = vs._prepare_footprint(source, scale, units, return_working=as_working)
    prepare_cases.append({"name": name, "source": ref(source), "scale": scale, "units": units,
                          "working": as_working, "result": ref(result)})

# ---------------------------------------------------------------- resolve_structure_plan
resolve_cases = []
resolved: dict[str, vs.VectorStructurePlan] = {}
NAN, INF = float("nan"), float("inf")
MISSING = object()


def resolve(name, outline=MISSING, inner=None, **fields):
    analysis = SimpleNamespace(**fields)
    try:
        plan = vs.resolve_structure_plan(analysis) if outline is MISSING else vs.resolve_structure_plan(analysis, outline, inner)
    except ValueError as exc:
        result = error(exc)
    else:
        resolved[name] = plan
        result = {
            "reused": plan is fields.get("structure_plan"),
            "body": ref(plan.body), "envelope": ref(plan.envelope), "outline": ref(plan.outline),
            "outline_width_mm": number(plan.outline_width_mm), "mm_per_unit": number(plan.mm_per_unit),
            "precision_grid": number(plan.precision_grid),
            "inner_outline_width_mm": number(plan.inner_outline_width_mm),
        }
    item = {"name": name, "analysis": encode(fields), "result": result}
    if outline is not MISSING:
        item["outline"] = number(outline)
    if inner is not None:
        item["inner"] = number(inner)
    resolve_cases.append(item)


records = [{"geometry": overlapping[0], "color": "#f00"}, "not a record", {"geometry": "not a geometry"},
           {"geometry": overlapping[1]}, {"color": "#0f0"}]
resolve("silhouette/outline0", 0.0, silhouette=tip, scale_factor=1.0)
resolve("silhouette/outline0.8", 0.8, silhouette=tip, scale_factor=1.0)
resolve("silhouette/scale0.25/outline2.5", 2.5, silhouette=tip, scale_factor=0.25)
resolve("multipolygon/scale1.5/default_outline", silhouette=multi, scale_factor=1.5)
resolve("multipolygon/scale1.5/outline1", 1, silhouette=multi, scale_factor=1.5)
resolve("clipped/empty_silhouette", 0.6, silhouette=Polygon(), clipped_shapes=records, matched_shapes=[{"geometry": far}],
        scale_factor=1.0)
resolve("clipped/silhouette_none", 0.6, silhouette=None, clipped_shapes=tuple(records), scale_factor=1.0)
resolve("matched/empty_clipped", 0.0, clipped_shapes=[], matched_shapes=[{"geometry": far}, {"geometry": overlapping[0]}],
        scale_factor=1.0)
resolve("matched/clipped_none", 0.5, clipped_shapes=None, matched_shapes=[{"geometry": far}], scale_factor=2.0)
resolve("nothing/outline0", 0.0, scale_factor=1.0)
resolve("nothing/outline1", 1.0, scale_factor=1.0)
resolve("default_scale", 0.3, silhouette=multi)
resolve("outline/negative", -1.0, silhouette=tip, scale_factor=1.0)
resolve("outline/nan", NAN, silhouette=tip, scale_factor=1.0)
resolve("scale/zero", 0.0, silhouette=tip, scale_factor=0.0)
resolve("scale/negative", 0.0, silhouette=tip, scale_factor=-2.0)
resolve("scale/nan", 0.5, silhouette=tip, scale_factor=NAN)
resolve("scale_checked_before_outline", NAN, silhouette=tip, scale_factor=INF)
resolve("domain/outline0", 0.0, silhouette=working, scale_factor=domain.mm_per_unit, svg_coordinate_domain=domain)
resolve("domain/outline0.5", 0.5, silhouette=working, scale_factor=domain.mm_per_unit, svg_coordinate_domain=domain)
resolve("domain/floating_silhouette", 0.5, silhouette=working_floating, scale_factor=domain.mm_per_unit,
        svg_coordinate_domain=domain)
resolve("domain/not_a_domain", 0.5, silhouette=tip, scale_factor=1.0, svg_coordinate_domain={"grid_size": 0.5})
existing = resolved["silhouette/outline0.8"]
existing_domain = resolved["domain/outline0.5"]
resolve("existing/same_width", 0.8, structure_plan=existing, silhouette=multi, scale_factor=1.0)
resolve("existing/width0", 0.0, structure_plan=existing, scale_factor=-1.0)
resolve("existing/domain_width0", 0.0, structure_plan=existing_domain)
resolve("existing/other_width", 0.5, structure_plan=existing, silhouette=tip, scale_factor=1.0)
resolve("existing/nan", NAN, structure_plan=existing)
# Separate widths: an island in a hole, four squares that enclose a hole by touching at points, and both grids.
island = box(0, 0, 20, 20).difference(box(3, 3, 17, 17)).union(box(9, 9, 11, 11))
touching = shapely.union_all([box(4, 0, 8, 4), box(0, 4, 4, 8), box(8, 4, 12, 8), box(4, 8, 8, 12)])
for label, geometry in [("tip", tip), ("multi", multi), ("island", island), ("touching", touching)]:
    for outer, inner in [(0.8, 0.0), (0.0, 1.2), (0.8, 1.2), (1.2, 0.8), (0.8, 0.8)]:
        resolve(f"inner/{label}/{outer}/{inner}", outer, inner, silhouette=geometry, scale_factor=1.0)
        scaled = shapely.affinity.scale(geometry, xfact=2.5, yfact=2.5, origin=(0, 0))
        resolve(f"inner/domain/{label}/{outer}/{inner}", outer, inner,
                silhouette=shapely.set_precision(scaled, domain.grid_size),
                scale_factor=domain.mm_per_unit, svg_coordinate_domain=domain)
resolve("inner/negative", 0.5, -0.1, silhouette=tip, scale_factor=1.0)
resolve("inner/nan", 0.5, NAN, silhouette=tip, scale_factor=1.0)
both = resolved["inner/island/0.8/1.2"]
resolve("inner/existing/same", 0.8, 1.2, structure_plan=both)
resolve("inner/existing/other", 0.8, 0.0, structure_plan=both)
resolve("inner/existing/zero", 0.0, 0.0, structure_plan=both)
resolve("inner/existing/legacy_equal", 0.8, 0.8, structure_plan=existing)
# Invalid shapes: the plain union raises a GEOSException. The box covers the points where the repaired parts touch:
# there _normalize_contours depends on the last bits of the buffers (Python and WebAssembly differ by 2e-5 mm2).
bowties = [box(-1, 0.5, 3.5, 1.5), *(Polygon([(x, 0), (x + 2, 2), (x + 2, 0), (x, 2)]) for x in (0.0, 0.5))]
resolve("recovery/bowties", 0.0, clipped_shapes=[{"geometry": item} for item in bowties], scale_factor=1.0)
resolve("existing/not_a_plan", 0.0, structure_plan={"outline_width_mm": 0.0}, silhouette=tip, scale_factor=1.0)

# ---------------------------------------------------------------- in_units
in_units_cases = []
for name, plan_name, field, mm_per_unit in [
    ("legacy/same", "silhouette/outline0.8", "outline", 1.0),
    ("legacy/to_half_mm", "silhouette/outline0.8", "envelope", 0.5),
    ("domain/same", "domain/outline0.5", "body", domain.mm_per_unit),
    ("domain/to_mm", "domain/outline0.5", "outline", 1.0),
]:
    plan = resolved[plan_name]
    geometry = getattr(plan, field)
    result = plan.in_units(geometry, mm_per_unit)
    in_units_cases.append({"name": name, "plan": plan_name, "field": field, "mm_per_unit": mm_per_unit,
                           "result": ref(result), "same": result is geometry})

data = {"filter": filter_cases, "prepare": prepare_cases, "resolve": resolve_cases, "in_units": in_units_cases,
        "empty": ref(GeometryCollection())}
OUT.mkdir(parents=True, exist_ok=True)
(OUT / "cases.json").write_text(json.dumps(data, indent=1, allow_nan=False) + "\n")
save_npz(OUT / "geometry.npz", **pool.arrays("g"))
write_manifest(OUT, source="generated by tools/oracle/gen_vector_structure_plan.py", license="AGPL-3.0-only")
