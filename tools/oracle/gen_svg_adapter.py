# SPDX-License-Identifier: AGPL-3.0-only
"""References for core/native_svg_adapter.py and core/svg_hole_compensation.py.

    tools/oracle/run.sh python tools/oracle/gen_svg_adapter.py

Run it on the platform of tests/fixtures/svg_core/darwin-arm64.json.gz (macOS arm64). The
adapter test feeds those native results to the port, so only the adapters are compared. The
compensation test replays the native calls recorded here. Adapter results are stored as
SHA-256 hashes of an encoding that keeps every bit of every number.
"""
import copy
import gzip
import hashlib
import json
import random
import struct
from dataclasses import asdict, is_dataclass
from types import SimpleNamespace

import numpy as np
import shapely
from shapely.geometry import GeometryCollection, LineString, MultiPolygon, Point, Polygon, box
from oracle_common import DATA, FIXTURES, deterministic

import lumina_svg_core
from lumina_svg_core import _lumina_svg_compensation
from core import native_svg_adapter as adapter
from core.svg_coordinate_domain import SvgCoordinateDomain
from core import svg_hole_compensation as compensation

ARRAYS = ("coordinates", "ring_offsets", "polygon_offsets", "geometry_offsets", "hole_parent",
          "rgba", "rgba_f64", "draw_indices", "source_indices", "source_kinds",
          "contributor_offsets", "contributor_draw_indices", "contributor_source_indices",
          "contributor_source_kinds", "contributor_weights")
FRAGMENTS = ("reason_ids", "rgba", "rgba_f64", "draw_indices", "source_indices", "source_kinds",
             "subpath_indices")


def encode_geometry(g):
    """Type, precision grid, then the bytes of every ring. Polygon parts are nested."""
    if g is None:
        return None
    if isinstance(g, Polygon):
        rings = [] if g.is_empty else [g.exterior, *g.interiors]
        parts = [np.asarray(r.coords, "<f8")[:, :2].tobytes().hex() for r in rings]
    elif hasattr(g, "geoms"):
        parts = [encode_geometry(p) for p in g.geoms]
    else:
        parts = [np.asarray(g.coords, "<f8").tobytes().hex()] if not g.is_empty else []
    return ["geometry", g.geom_type, encode(float(shapely.get_precision(g))), parts]


def encode(value):
    """JSON-compatible value in which every number is the hex of its float64."""
    if isinstance(value, shapely.Geometry):
        return encode_geometry(value)
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, (int, float, np.number)):
        return "#" + struct.pack(">d", float(value)).hex()
    if is_dataclass(value):
        return {k: encode(v) for k, v in sorted(asdict(value).items())}
    if isinstance(value, dict):
        return {str(k): encode(v) for k, v in sorted(value.items())}
    return [encode(v) for v in value]


def digest(value):
    text = json.dumps(encode(value), ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(text.encode()).hexdigest()


def outcome(call):
    try:
        result = call()
    except Exception as error:
        return {"error": type(error).__name__, "message": str(error),
                "reason_code": getattr(error, "reason_code", None)}
    if isinstance(result, adapter.NativeSvgFallback):
        return {"fallback": result.reason_code, "native_version": result.native_version}
    timings = {k: v for k, v in result.stage_timings.items()
               if not k.endswith("_s") and k not in ("native_build_identity", "native_extension_path",
                                                     "native_replay_worker_count")}
    return {"digest": {
        "shape_data": digest(result.shape_data), "clipped_shapes": digest(result.clipped_shapes),
        "silhouette": digest(result.silhouette), "scale_factor": digest(result.scale_factor),
        "bbox": digest(result.bbox), "fragments": digest(result.unprintable_fragments),
        "image_vectorizer_bounds": digest(result.image_vectorizer_bounds),
        "domain": digest(result.svg_coordinate_domain), "stage_timings": digest(timings),
    }, "timing_keys": list(result.stage_timings), "shapes": len(result.shape_data),
       "visible": len(result.clipped_shapes)}


def plain(result):
    """Copies a native result into ordinary Python objects that can be changed."""
    def array(value):
        value = np.array(value)
        value.setflags(write=False)
        return value

    out = SimpleNamespace(**{k: getattr(result, k) for k in dir(result)
                             if not k.startswith("_") and k not in ("raw", "visible", "silhouette", "unprintable_fragments")})
    for name in ("raw", "visible", "silhouette"):
        c = getattr(result, name)
        setattr(out, name, SimpleNamespace(**{k: array(getattr(c, k)) for k in ARRAYS},
                geometry_count=c.geometry_count, component_count=c.component_count, hole_count=c.hole_count))
    f = result.unprintable_fragments
    out.unprintable_fragments = SimpleNamespace(
        **{k: array(getattr(f, k)) for k in FRAGMENTS}, count=f.count, reason_codes=f.reason_codes)
    return out


def mutations():
    """Changes to one valid result: [target, field, operation, argument...]."""
    out = []
    for name in ("raw", "visible", "silhouette"):
        arrays = ARRAYS if name != "silhouette" else ARRAYS[:5]
        for field in arrays:
            out += [[name, field, "resize", -1], [name, field, "empty"], [name, field, "dtype"]]
        for field in ("ring_offsets", "polygon_offsets", "geometry_offsets"):
            out += [[name, field, "set", 0, 1], [name, field, "set", 1, 10**6], [name, field, "set", -1, 10**6]]
        for value in (-2, 0, 5, 10**6):
            out += [[name, "hole_parent", "set", 0, value], [name, "hole_parent", "set", 1, value]]
        for value in (2**53, 2**53 + 1, -(2**53), -(2**53) - 1, 2**62):
            # JSON numbers lose the last bit of such integers in JavaScript.
            out.append([name, "coordinates", "set", 2, str(value)])
        out += [[name, "coordinates", "set", 0, 12345], [name, "geometry_count", "value", 0],
                [name, "geometry_count", "value", 99]]
    for name in ("raw", "visible"):
        for field in ("draw_indices", "source_indices", "source_kinds", "contributor_draw_indices",
                      "contributor_source_indices", "contributor_source_kinds"):
            out += [[name, field, "set", 0, v] for v in (-1, 0, 1, 2, 3, 50)]
            out.append([name, field, "set", -1, 3])
        out += [[name, "rgba", "set", 0, 7], *[[name, "rgba_f64", "set", i, v]
                for i in (0, 3, -1) for v in (-0.001, 1.001, 0.5, "nan", "inf")]]
        out += [[name, "contributor_weights", "set", i, v] for i in (0, -1)
                for v in (0.0, -1.0, 1.0, 1.5, "nan", 0.3)]
        out += [[name, "contributor_offsets", "set", i, v] for i, v in ((0, 1), (1, 0), (1, 3), (-1, 1))]
        out += [[name, "contributor_weights", "add", 0, v] for v in (5e-13, 3e-12)]
        out += [[name, "rgba_f64", "add", 3, v] for v in (-5e-13, -3e-12)]
    for field in FRAGMENTS:
        out += [["fragments", field, "resize", -1], ["fragments", field, "dtype"]]
    out += [["fragments", "count", "value", v] for v in (-1, 0, 9)]
    out += [["fragments", "reason_codes", "value", v] for v in ([], ["unknown"], ["point_only"])]
    out += [["fragments", "source_kinds", "set", 0, v] for v in (2, 3, 4)]
    out += [["fragments", "rgba", "set", 0, 99], ["fragments", "rgba_f64", "set", 0, "nan"]]
    for field, values in {
        "status": ["supported", "unsupported", "invalid", "other", ""],
        "schema_version": [3, 5], "scale_factor": [0, -1, "nan", "inf"],
        "grid_to_source_unit": [0, -1, "nan", "inf", 3.7e-11, 2.0**-40], "input_paint_count": [0, -1, 99],
        "bbox": [[0, 0, 0, 1], [0, 0, 1, -1], [0, "nan", 1, 1], [0, 0, 1]],
        "viewport_bounds": [[0, 0, 0, 0], [0, 0, "nan", 1], [1, 2, 3, 4]],
    }.items():
        out += [["result", field, "value", v] for v in values]
    for status in ("unsupported", "invalid"):
        for reason in ("", "invalid_svg", "empty_geometry", "invalid_physical_parameters",
                       "numeric_range_error", "allocation_failed", "native_geometry_error", "future_reason"):
            out.append(["result", "status", "reason", status, reason])
    out += [["result", "image_vectorizer_origin", "viewport", v]
            for v in ([1, 2, 30, 40], [0, 0, 0, 5], [0, 0, "nan", 5])]
    return out


def to_number(value):
    if isinstance(value, list):
        return tuple(to_number(v) for v in value)
    return float(value) if value in ("nan", "inf") else value


def mutate(result, change):
    target, field, op, *args = change
    owner = {"result": result, "fragments": result.unprintable_fragments}.get(target)
    owner = owner if owner is not None else getattr(result, target)
    if op == "value":
        setattr(owner, field, args[0] if field == "reason_codes" else to_number(args[0]))
    elif op == "reason":
        result.status, result.reason_code = args
    elif op == "viewport":
        result.image_vectorizer_origin, result.viewport_bounds = True, to_number(args[0])
    else:
        array = np.array(getattr(owner, field))
        if op == "resize":
            array = array[:args[0]]
        elif op == "empty":
            array = array[:0]
        elif op == "dtype":
            array = array.astype(np.float32 if array.dtype != np.float32 else np.float64)
        else:
            flat = array.reshape(-1)
            if flat.size == 0:
                return False
            value = int(args[1]) if field == "coordinates" else to_number(args[1])
            try:
                flat[args[0]] = flat[args[0]] + value if op == "add" else value
            except (OverflowError, IndexError):
                return False
        array.setflags(write=False)
        setattr(owner, field, array)
    return True


MUTATION_SVG = (
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'>"
    "<path d='M2 2H38V38H2ZM8 8V30H30V8Z' fill='#204060'/>"
    "<path d='M20 20H36V36H20ZM24 24V28H28V24Z' fill='#f08040' fill-opacity='.4'/>"
    "<path d='M1 1H9' fill='#abc'/></svg>")


def adapter_cases():
    cases = json.loads(gzip.decompress((FIXTURES / "svg_core/cases.json.gz").read_bytes()))["analyze"]
    results = {}
    path = DATA / "case.svg"
    for case in cases:
        if "svg" not in case or case.get("isolate"):
            continue
        path.write_bytes(case["svg"].encode())
        results[case["id"]] = outcome(lambda: adapter.analyze_native_svg(
            str(path), float(case["width"]), float(case["tolerance"]), expand_stroke_to_fill=case["strokes"]))
    base = plain(lumina_svg_core.analyze_svg_svg(MUTATION_SVG, 40.0, 0.02, True))
    assert base.unprintable_fragments.count == 1 and len(base.visible.contributor_weights) > base.visible.geometry_count
    changed = []
    load = adapter._load_native_module
    for change in mutations():
        result = copy.deepcopy(base)
        for owner in (result.raw, result.visible, result.silhouette, result.unprintable_fragments):
            for value in vars(owner).values():
                if isinstance(value, np.ndarray):
                    value.setflags(write=False)
        if not mutate(result, change):
            continue
        adapter._load_native_module = lambda: SimpleNamespace(
            __version__="0.3.5", RESULT_SCHEMA_VERSION=4, analyze_svg=lambda *args: result)
        changed.append({"change": change, "outcome": outcome(
            lambda: adapter.analyze_native_svg("x.svg", 40.0, 0.02, expand_stroke_to_fill=True))})

    def missing():
        raise ImportError("missing")
    adapter._load_native_module = missing
    unavailable = outcome(lambda: adapter.analyze_native_svg("x.svg", 40.0, 0.02))
    identity = [list(adapter.native_runtime_identity()), adapter.native_build_identity()]
    adapter._load_native_module = load

    def native(r):
        def arrays(owner, names):
            return {k: np.asarray(getattr(owner, k)).ravel().tolist() for k in names}
        out = {k: getattr(r, k) for k in (
            "status", "reason_code", "schema_version", "image_vectorizer_origin", "scale_factor",
            "grid_to_source_unit", "max_flattening_error_mm", "max_quantization_error_mm", "input_paint_count")}
        out["bbox"], out["viewport_bounds"] = list(r.bbox), list(r.viewport_bounds)
        for name in ("raw", "visible", "silhouette"):
            c = getattr(r, name)
            out[name] = {**arrays(c, ARRAYS), "counts": [c.geometry_count, c.component_count, c.hole_count]}
        f = r.unprintable_fragments
        out["fragments"] = {**arrays(f, FRAGMENTS), "count": f.count, "reason_codes": list(f.reason_codes)}
        return out

    return {"cases": results, "mutation_base": native(base), "mutations": changed,
            "unavailable": unavailable, "unavailable_identity": identity}


# ---------------------------------------------------------------- compensation


def geometry_json(g):
    if isinstance(g, Polygon):
        return {"type": "Polygon", "rings": [] if g.is_empty else
                [np.asarray(r.coords).ravel().tolist() for r in (g.exterior, *g.interiors)]}
    if hasattr(g, "geoms"):
        return {"type": g.geom_type, "parts": [geometry_json(p) for p in g.geoms]}
    return {"type": g.geom_type, "xy": np.asarray(g.coords).ravel().tolist() if not g.is_empty else []}


def compensation_cases():
    rng = random.Random(5)
    cases = []

    def add(name, geometries, scale=1.0, area=0.5, width=0.1, grid=None, extra=None):
        regions = []
        for i, g in enumerate(geometries):
            region = {"geometry": geometry_json(g), "color": [i * 20 % 256, 40, 200 - i % 200]}
            region.update((extra or {}).get(i, {}))
            regions.append(region)
        cases.append({"name": name, "regions": regions, "scale": scale, "area": area, "width": width, "grid": grid})

    frame = [box(0, 0, 10, 4), box(0, 6, 10, 10), box(0, 4, 4.8, 6), box(5.2, 4, 10, 6)]
    for grid in (None, 2.0**-20, 3e-7):
        for scale in (1.0, 0.1, 3.7):
            add(f"frame/{grid}/{scale}", frame, scale, 2.0, 0.1, grid)
        ring = Polygon([(0, 0), (9, 0), (9, 9), (0, 9)], [[(3, 3), (3, 4), (4, 4), (4, 3)], [(6, 6), (6, 6.5), (6.5, 6.5), (6.5, 6)]])
        add(f"holes/{grid}", [ring], 1.0, 0.5, 0.0, grid)
        add(f"holes-all/{grid}", [ring, box(20, 0, 30, 5)], 1.0, 5.0, 0.0, grid)
        add(f"island/{grid}", [Polygon([(0, 0), (9, 0), (9, 9), (0, 9)], [[(2, 2), (2, 6), (6, 6), (6, 2)]]), box(3, 3, 5, 5)],
            1.0, 20.0, 0.0, grid)
    ties = [box(0, 0, 4, 10), box(6, 0, 10, 10), box(4, 0, 6, 4), box(4, 6, 6, 10)]
    for k, extra in enumerate((
        {}, {0: {"draw_order": 9}, 1: {"draw_order": 1}, 2: {"draw_order": 1}, 3: {"draw_order": 5}},
        {0: {"native_paint_index": 7}, 2: {"draw_order": 3, "native_paint_index": 0}, 3: {"native_paint_index": 3}},
    )):
        for i in range(4):
            extra.setdefault(i, {}).update({"rgba": [1, 2, 3, i], "source_kind": "fill", "native_paint_id": [i, 0], "ignored": True})
        add(f"ties/{k}", ties, 1.0, 10.0, 0.0, None, extra)
    mixed = [
        GeometryCollection([box(0, 0, 5, 5), Point(1, 1), LineString([(0, 0), (9, 9)])]),
        GeometryCollection([Point(3, 3)]), Polygon(), MultiPolygon(), GeometryCollection(),
        Polygon([(0, 0), (5, 5), (9, 9)]), MultiPolygon([box(20, 0, 30, 9), Polygon([(40, 0), (41, 1), (42, 2)])]),
        GeometryCollection([MultiPolygon([box(50, 0, 60, 5), box(70, 0, 80, 5)]), GeometryCollection([box(90, 0, 99, 9)])]),
        Polygon([(100, 0), (110, 0), (110, 10), (100, 10)], [[(104, 4), (104, 4.4), (104.4, 4.4), (104.4, 4)]]),
    ]
    add("mixed", mixed)
    add("mixed/off", mixed, 1.0, 0.0, 0.0)
    add("off", frame, 1.0, 0.0, 0.0)
    add("none", [box(0, 0, 5, 5)])
    add("empty", [])
    for scale, area, width in ((0, 1, 1), (-1, 1, 1), ("nan", 1, 1), ("inf", 1, 1), (1, -1, 1), (1, 1, -1),
                               (1, "nan", 1), (1, 1, "inf"), (1e15, 1, 1)):
        add(f"settings/{scale}/{area}/{width}", frame, scale, area, width)
    for i in range(40):
        geometries = []
        for _ in range(rng.randint(3, 14)):
            x, y = rng.uniform(0, 30), rng.uniform(0, 30)
            g = Point(x, y).buffer(rng.uniform(2, 8), quad_segs=rng.choice((2, 5, 16)))
            if rng.random() < 0.5:
                g = g.difference(Point(x, y).buffer(rng.uniform(0.2, 2), quad_segs=4))
            geometries.append(g)
        scale = rng.choice((1.0, 0.35, 0.0123))
        add(f"random/{i}", geometries, scale, rng.choice((0.0, 0.5, 3.0)) * scale, rng.choice((0.1, 0.4)),
            rng.choice((None, None, 2.0**-24, 1.3e-8)))

    def build(g):
        if g["type"] == "Polygon":
            return Polygon(*[np.reshape(g["rings"][0], (-1, 2)), [np.reshape(r, (-1, 2)) for r in g["rings"][1:]]]) if g["rings"] else Polygon()
        if "parts" in g:
            return getattr(shapely.geometry, g["type"])([build(p) for p in g["parts"]])
        return getattr(shapely.geometry, g["type"])(np.reshape(g["xy"], (-1, 2)) if g["type"] != "Point" else g["xy"])

    real_find, real_project = _lumina_svg_compensation.find_holes_mm, lumina_svg_core.project_regions_to_grid
    for case in cases:
        calls = []
        rings = lambda values: [np.asarray(v, float).ravel().tolist() for v in values]

        def find(values, area, width):
            call = {"call": "find", "rings": rings(values), "area": area, "width": width}
            calls.append(call)
            try:
                result = real_find(values, area, width)
            except ValueError as error:
                call["error"] = str(error)
                raise
            call.update({"result": [[[rings([shell])[0], rings(holes)] for shell, holes in part] for part in result]})
            return result

        def project(regions, units):
            result = real_project(regions, units)
            calls.append({"call": "project", "regions": [rings(r) for r in regions], "units": units,
                          "result": [[[rings([shell])[0], rings(holes)] for shell, holes in region] for region in result]})
            return result

        _lumina_svg_compensation.find_holes_mm, lumina_svg_core.project_regions_to_grid = find, project
        regions = [{**r, "geometry": build(r["geometry"])} for r in case["regions"]]
        silhouette = box(-5, -5, 5, 5)
        options = {"silhouette": silhouette, "max_hole_area_mm2": to_number(case["area"]),
                   "max_hole_width_mm": to_number(case["width"])}
        try:
            if case["grid"] is None:
                result = compensation.compensate_svg_regions(regions, scale_factor=to_number(case["scale"]), **options)
            else:
                # Put the input on the working grid, as the adapter does.
                domain = SvgCoordinateDomain(case["grid"], case["scale"], (0.0, 0.0, 99.0, 99.0))
                for region, source in zip(regions, case["regions"], strict=True):
                    region["geometry"] = shapely.set_precision(region["geometry"], domain.grid_size, mode="pointwise")
                result = compensation.compensate_svg_regions_in_domain(regions, domain=domain, **options)
            case["outcome"] = {
                "regions": digest(result.regions), "silhouette": digest(result.silhouette),
                "patches": digest(result.patches), "filled_holes": result.filled_holes,
                "added_area_mm2": encode(result.added_area_mm2),
                "fragments": digest(result.unprintable_fragments),
                "owners": [p["compensation_source"]["source_list_index"] for p in result.patches],
                "same_silhouette": result.silhouette is silhouette, "same_regions": result.regions is regions,
            }
        except Exception as error:
            case["outcome"] = {"error": type(error).__name__, "message": str(error)}
        case["calls"] = calls
    _lumina_svg_compensation.find_holes_mm, lumina_svg_core.project_regions_to_grid = real_find, real_project
    scope = []
    for enabled in (True, False):
        for path in ("a.svg", "dir/A.SVG", "a.png", ".svg", "a.svg.png", "svg", "", "a b.sVg", "..svg", "dir.svg/a"):
            for mode in ("vector", "high-fidelity", "pixel"):
                try:
                    compensation.validate_svg_compensation_scope(enabled=enabled, image_path=path, modeling_mode=mode)
                    result = None
                except ValueError as error:
                    result = str(error)
                scope.append([enabled, path, mode, result])
    return {"cases": cases, "scope": scope}


def main():
    deterministic()
    out = {"adapter": adapter_cases(), "compensation": compensation_cases()}
    raw = json.dumps(out, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
    target = FIXTURES / "svg_core" / "adapter.json.gz"
    target.write_bytes(gzip.compress(raw, 9, mtime=0))
    print(target, len(raw), target.stat().st_size)
    a, c = out["adapter"], out["compensation"]
    kinds = {}
    for value in [*a["cases"].values(), *(m["outcome"] for m in a["mutations"])]:
        key = "digest" if "digest" in value else value.get("fallback") and "fallback" or f"{value['error']}:{value['reason_code']}"
        kinds[key] = kinds.get(key, 0) + 1
    print(len(a["cases"]), len(a["mutations"]), kinds)
    print(len(c["cases"]), "patched:", sum(v["outcome"].get("filled_holes", 0) > 0 for v in c["cases"]),
          "errors:", sum("error" in v["outcome"] for v in c["cases"]))


if __name__ == "__main__":
    main()
