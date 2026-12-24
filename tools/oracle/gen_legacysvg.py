# SPDX-License-Identifier: AGPL-3.0-only
"""References for the legacy SVG parser (core/vector_engine.py). See web/test/core/legacy_svg.test.ts for the rules.

    tools/oracle/run.sh python tools/oracle/gen_legacysvg.py           writes tests/fixtures/legacysvg
    tools/oracle/run.sh python tools/oracle/gen_legacysvg.py --check   compares with the files and writes nothing
    ... gen_legacysvg.py --bench                                       times and memory, printed only

Complete flows run the real VectorProcessor.analyze_svg with a native adapter that always asks for the legacy
parser. The result is read from the cache entry it stores; color matching, which follows, is not needed.
A profile function records the arguments, local variables and results of the nested functions. It changes nothing.

Encoding: geometries are indices into geometry.npz (the same bytes are stored once). NaN and infinity are the
strings "nan", "inf" and "-inf". Bytes are base64. An exception is {"error": [type, text]}.
"""
from __future__ import annotations

import base64
import dis
import gzip
import hashlib
import json
import logging
import math
import resource
import signal
import sys
import time
import warnings
import xml.etree.ElementTree as ET
from pathlib import Path as FilePath

import cv2
import numpy as np
import shapely
from oracle_common import DATA, FIXTURES, UPSTREAM, deterministic, save_npz, write_manifest
from shapely.geometry import GeometryCollection, LineString, MultiPolygon, Point, Polygon, box
from svgelements import Arc, Color, Path, Shape

import legacysvg_cases as cases
from core import geos_buffer_fast as fast
from core import vector_engine as ve
from core import vector_structure as vs
from core.native_svg_adapter import NativeSvgFallback
from geos_common import Pool

warnings.simplefilter("ignore")
deterministic()
OUT = FIXTURES / "legacysvg"
VP = ve.VectorProcessor
TIMEOUT = 60
source = DATA / "legacysvg.svg"
assert fast.resolve_runtime_backend() is None
# svgelements has none of these, so the parser never sees a cap, a join, or a value outside `values`.
for shape_type in (Path, *Shape.__subclasses__()):
    for attribute in ("stroke_linecap", "stroke_linejoin", "fill_rule", "display", "visibility", "style", "opacity"):
        assert not hasattr(shape_type(), attribute), (shape_type, attribute)

pool = Pool()
stored: dict[tuple, int] = {}


def ref(geometry) -> int | None:
    if geometry is None:
        return None
    key = (shapely.to_wkb(geometry, include_srid=True), float(shapely.get_precision(geometry)))
    if key not in stored:
        stored[key] = pool.add(geometry)
    return stored[key]


def enc(value):
    if isinstance(value, shapely.geometry.base.BaseGeometry):
        return {"g": ref(value)}
    if isinstance(value, (bool, np.bool_)):
        return bool(value)
    if isinstance(value, (float, np.floating)):
        value = float(value)
        return value if math.isfinite(value) else "nan" if math.isnan(value) else "inf" if value > 0 else "-inf"
    if isinstance(value, (int, np.integer)):
        return int(value)
    if isinstance(value, bytes):
        return {"b": base64.b64encode(value).decode()}
    if isinstance(value, np.ndarray):
        return [enc(v) for v in value]
    if isinstance(value, (list, tuple)):
        return [enc(v) for v in value]
    if isinstance(value, dict):
        return [[str(k), enc(v)] for k, v in value.items()]
    return value if value is None or isinstance(value, str) else str(value)


def digest(array: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(array).tobytes()).hexdigest()


class CaseTimeout(BaseException):
    pass


def on_alarm(*_args):
    raise CaseTimeout()


signal.signal(signal.SIGALRM, on_alarm)


class Records(logging.Handler):
    def emit(self, record):
        records.append([record.levelname, getattr(record, "event", None)])


records: list = []
for logger in (ve._log, vs._log, fast.log):
    logger = getattr(logger, "logger", logger)
    logger.addHandler(Records(logging.WARNING))


def attempt(function, *args, **kwargs) -> dict:
    """The result or the exception, with the log records."""
    records.clear()
    signal.setitimer(signal.ITIMER_REAL, TIMEOUT)
    try:
        out = {"value": function(*args, **kwargs)}
    except CaseTimeout:
        out = {"timeout": TIMEOUT}
    except Exception as error:  # the type and the text are part of the reference
        out = {"error": [type(error).__name__, str(error)]}
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
    if records:
        out["log"] = list(records)
    return out


def simple(function, *args, **kwargs) -> dict:
    out = attempt(function, *args, **kwargs)
    return {**out, "value": enc(out["value"])} if "value" in out else out


# ---------------------------------------------------------------- recording
steps: dict[str, list] = {}
known_steps: set[str] = set()
scale_hint = 1.0


def step(kind: str, value: dict) -> None:
    value = {"mm": scale_hint, **value}
    key = hashlib.sha256(json.dumps([kind, {k: v for k, v in value.items() if k != "mm"}]).encode()).hexdigest()
    if key not in known_steps:
        known_steps.add(key)
        steps.setdefault(kind, []).append(value)


def matrix(value):
    return None if value is None else enc(np.asarray(value).reshape(-1))


info = {"prepared_before_relate": 0, "relate_calls": 0, "inward_buffers": 0, "inward_buffers_used": 0}
original_finish = vs._finish_normalized_contour
original_inward = fast.try_disconnected_inward_buffer


def finish(geom, inflated, deflated):
    info["relate_calls"] += 1
    info["prepared_before_relate"] += bool(geom is not None and shapely.is_prepared(geom))
    return original_finish(geom, inflated, deflated)


def inward(*args, **kwargs):
    out = original_inward(*args, **kwargs)
    info["inward_buffers"] += 1
    info["inward_buffers_used"] += out is not None
    return out


vs._finish_normalized_contour = ve._finish_normalized_contour = finish
fast.try_disconnected_inward_buffer = inward

run_state: dict = {}
calls: list = []  # arguments of the active calls that assign to their parameters
contour_calls: list = []
cv_functions = {name: getattr(cv2, name) for name in ("findContours", "contourArea", "approxPolyDP")}


def recorded_cv(name):
    def call(*args):
        out = cv_functions[name](*args)
        if name == "findContours":
            contour_calls.append([digest(args[0]), []])
            contour_calls[-1][1] = [[c.reshape(-1).tolist(), None, None] for c in out[0]]
            run_state["contour"] = -1
        elif name == "contourArea":
            run_state["contour"] += 1
            contour_calls[-1][1][run_state["contour"]][1] = out
        else:
            contour_calls[-1][1][run_state["contour"]][2] = out.reshape(-1).tolist()
        return out
    return call


def items_of(items):
    return [[ref(item["poly"]), enc(item["signed_area"])] for item in items]


def shapes_of(items):
    return [enc(item) for item in items]


def record_contexts(frame) -> None:
    parent = frame.f_back.f_locals
    svg = parent["svg"]
    elements = list(svg.elements())
    index = {id(element): i for i, element in enumerate(elements)}
    out = []
    for element in elements:
        key = id(element)
        out.append({
            "type": type(element).__name__,
            "clips": [[clip_id, index.get(id(target))] for clip_id, target in parent["group_clip_contexts_by_element"].get(key, ())],
            "correction": matrix(parent["element_geometry_corrections"].get(key)),
            "viewport": ref(parent["element_geometry_viewport_clips"].get(key)),
            "reference": enc(parent["element_clip_reference_viewports"].get(key)),
            "transform": matrix(parent["clip_target_transform_overrides"].get(key)),
        })
    if not run_state["detailed"]:
        return
    plain = {"type": "", "clips": [], "correction": None, "viewport": None, "transform": None}
    if len(out) < 200 and any(any(item[key] for key in ("clips", "correction", "transform")) or item["viewport"] is not None for item in out):
        step("contexts", {"svg": run_state["svg"], "width": run_state["width"], "expand": run_state["expand"],
                          "root": ref(parent["root_output_viewport"]), "elements": out})


def profile(frame, event, arg):
    code = frame.f_code
    if event == "c_call" or event == "c_return" or event == "c_exception" or code.co_filename != ve.__file__:
        return
    name = code.co_name
    if event == "call":
        if name == "_apply_element_geometry_correction":
            calls.append(frame.f_locals["geometry"])
        return
    if name not in RECORDED:
        return
    if name == "_apply_element_geometry_correction":
        geometry = calls.pop()
    if dis.opname[code.co_code[frame.f_lasti]] not in ("RETURN_VALUE", "RETURN_CONST"):
        return  # an exception
    local = frame.f_locals
    if name == "_index_group_clip_contexts":
        if frame.f_back.f_code.co_name == "_parse_svg" and arg is None:
            record_contexts(frame)
        return
    if name in ("_parse_svg", "_try_parse_strict_top_level_path_svg"):
        if arg is None or "final_shapes" not in local:
            return
        if run_state["detailed"] or run_state["final"]:
            step("final", {"raw": shapes_of(local["raw_shapes"]), "min": enc([local["gx0"], local["gy0"]]), "width": enc(local["real_w"]),
                           "target": run_state["width"], "precision": enc(run_state["precision"]), "out": shapes_of(local["final_shapes"]),
                           "scale": enc(local["scale_factor"])})
        return
    if not run_state["detailed"]:
        return
    if name in ("_polygon_from_coords", "_direct_polygon_from_coords"):
        if len(local["coords"]) < 600:
            step("polygon", {"coords": enc([c for p in local["coords"] for c in p]), "out": ref(arg)})
    elif name == "_combine_nonzero_subpaths":
        if len(local["subpath_items"]) > 1:
            step("nonzero", {"items": items_of(local["subpath_items"]), "out": ref(arg)})
    elif name == "_combine_evenodd_polygons":
        if len(local["polygons"]) > 1:
            step("evenodd", {"items": [ref(g) for g in local["polygons"]], "out": ref(arg)})
    elif name == "_sample_path_to_stroke_geometry":
        if "coords" in local:
            step("stroke", {"coords": enc([c for p in local["coords"] for c in p]), "width": enc(local["stroke_width_svg"]), "out": ref(arg)})
    elif name == "_clip_path_base_geometry":
        if "clip_polys" in local and arg is not None:
            step("clip_base", {"svg": run_state["svg"], "id": local["clip_id"], "viewport": enc(local["resolved_viewport"]), "expand": run_state["expand"],
                               "width": run_state["width"], "fragment": enc(ET.tostring(local["fragment"], encoding="utf-8")),
                               "polys": [ref(g) for g in local["clip_polys"]], "out": ref(arg)})
    elif name == "_apply_clip_reference":
        if "clip_transform" in local:
            step("clip_apply", {"geometry": ref(local["geometry"]), "clip": ref(local["clip_geometry"]), "transform": matrix(local["clip_transform"]),
                                "out": ref(arg)})
    elif name == "_clip_target_local_bounds":
        if "all_points" in local and arg is not None and len(local["all_points"]) < 400:
            step("bounds", {"transform": matrix(local["transform"]), "points": enc(local["all_points"].reshape(-1)), "out": enc(arg)})
    elif name == "_apply_element_geometry_correction":
        if geometry is not None and (local.get("correction") is not None or local.get("viewport_clip") is not None):
            step("correct", {"geometry": ref(geometry), "correction": matrix(local["correction"]), "viewport": ref(local.get("viewport_clip")), "out": ref(arg)})
    elif name == "_view_box_viewport_matrix":
        step("viewbox", {"args": [enc(local[n]) for n in ("view_box", "viewport_x", "viewport_y", "viewport_width", "viewport_height", "preserve_aspect_ratio")],
                         "out": matrix(arg)})
    elif name == "_parse_gradient_defs":
        if arg:
            step("gradient_defs", {"xml": enc(ET.tostring(local["root"], encoding="utf-8")),
                                   "out": [[gid, [[k, matrix(v) if k == "transform" else enc(v)] for k, v in g.items()]] for gid, g in arg.items()]})
    elif name == "_flatten_gradient_shape":
        if arg is not None and local.get("stops"):
            out = {"gradient": [[k, matrix(v) if k == "transform" else enc(v)] for k, v in local["grad_info"].items()],
                   "polys": [ref(g) for g in local["subpath_polys"]], "bands": enc(local["color_bands"]), "out": shapes_of(arg)}
            if "quantized_idx" in local:
                out.update(size=[local["img_h"], local["img_w"]], t=digest(local["t_map"]), canvas=digest(local["canvas"]),
                           colors=enc(local["stop_colors"]), index=digest(local["quantized_idx"].astype(np.int32)), contours=list(contour_calls))
            step("gradient", out)
        contour_calls.clear()


RECORDED = {
    "_parse_svg", "_try_parse_strict_top_level_path_svg", "_index_group_clip_contexts", "_polygon_from_coords", "_direct_polygon_from_coords",
    "_combine_nonzero_subpaths", "_combine_evenodd_polygons", "_sample_path_to_stroke_geometry", "_clip_path_base_geometry", "_apply_clip_reference",
    "_clip_target_local_bounds", "_apply_element_geometry_correction", "_view_box_viewport_matrix", "_parse_gradient_defs", "_flatten_gradient_shape",
}
original_direct = ve._try_parse_strict_top_level_path_svg
original_many = ve._normalize_contours_many


def recorded_direct(*args):
    out = original_direct(*args)
    if out is not None:
        run_state["route"] = "direct"
    return out


def recorded_many(geometries, close_delta_mm=0.03):
    geometries = list(geometries)
    out = original_many(geometries, close_delta_mm)
    if run_state.get("detailed") or run_state.get("final"):
        step("normalize", {"geoms": [ref(g) for g in geometries], "out": [ref(g) for g in out]})
    return out


ve._try_parse_strict_top_level_path_svg = recorded_direct
ve._normalize_contours_many = recorded_many
for name in cv_functions:
    setattr(cv2, name, recorded_cv(name))
ve.native_svg_adapter.analyze_native_svg = lambda *_args, **_kwargs: NativeSvgFallback(reason_code="test", native_version="test")

original_parse = VP._parse_svg
parsed: list = []


def from_module(function, *args, **kwargs):
    """Call a function with the stack depth it has when a script calls it directly."""
    depth, frame = 0, sys._getframe()
    while frame is not None:
        depth, frame = depth + 1, frame.f_back
    sys.setrecursionlimit(1000 + depth - 1)
    try:
        return function(*args, **kwargs)
    finally:
        sys.setrecursionlimit(1000)


def recorded_parse(self, svg_path, target_width_mm):
    if run_state["profile"]:
        sys.setprofile(profile)
    try:
        # The direct parser is one level deeper here than upstream. It does not call itself.
        out = from_module(original_parse, self, svg_path, target_width_mm)
    finally:
        sys.setprofile(None)
    parsed.append(out)
    return out


class Processor(VP):
    _parse_svg = recorded_parse


def processor_for(options: dict) -> VP:
    processor = Processor.__new__(Processor)
    processor._init_runtime_defaults()
    processor.sampling_precision = options.get("precision", 0.02)
    processor.expand_stroke_to_fill = options["expand"]
    if "bands" in options:
        processor.gradient_color_bands = options["bands"]
    if "single" in options:
        processor._parse_single_subpath_fast_path = options["single"]
    if "direct" in options:
        processor._parse_direct_top_level_paths_fast_path = options["direct"]
    return processor


def flow(data: bytes, options: dict, *, detailed=False, final=False) -> dict:
    """Run one document and return the references of the complete flow."""
    global scale_hint
    assert not cases.has_text(data)
    source.write_bytes(data)
    run_state.clear()
    run_state.update(detailed=detailed, final=final, profile=detailed or final, svg=run_name, width=options["width"], expand=options["expand"],
                     precision=options.get("precision", 0.02))
    calls.clear(), contour_calls.clear(), parsed.clear()
    ve._VECTOR_PARSE_CLIP_CACHE.clear()
    scale_hint = options["width"] / 100
    processor = processor_for(options)
    started = time.perf_counter()

    def analyze():
        try:
            processor.analyze_svg(str(source), options["width"])
        except Exception:
            if not ve._VECTOR_PARSE_CLIP_CACHE:
                raise
        return None

    out = attempt(analyze)
    seconds = time.perf_counter() - started
    sys.setprofile(None)
    result: dict = {"options": options, **{k: v for k, v in out.items() if k != "value"}}
    if seconds > 10:
        print("slow", run_name, options, round(seconds, 1))
    result["route"] = run_state.get("route", "full")
    if options["width"] == 40 and result["route"] == "full":
        # A wrapper around the function would need one more level of the stack, so it is called again.
        def filtered():
            root, filtered_source = ve._filtered_svg_source_for_vector_parse(str(source), options["expand"])
            return [root is not None, filtered_source and filtered_source.getvalue()]

        result["filtered"] = simple(from_module, filtered)
    if parsed:
        result["parsed"] = {"shapes": shapes_of(parsed[0][0]), "scale": enc(parsed[0][1]), "bbox": enc(parsed[0][2])}
        result["bounds"] = ref(processor._last_image_vectorizer_bounds)
    result["warnings"] = list(processor.parse_warnings)
    if "value" in out:
        entry = next(iter(ve._VECTOR_PARSE_CLIP_CACHE.values()))
        assert entry["parse_warnings"] == result["warnings"] and entry["scale_factor"] == parsed[0][1]
        assert entry["svg_coordinate_domain"] is None
        assert [[k for k in s] for s in entry["shape_data"]] == [[k for k in s] for s in parsed[0][0]]
        result["clipped"] = shapes_of(entry["clipped_shapes"])
        result["silhouette"] = ref(entry["silhouette"])
        # The parallel and the serial code must agree, also in order and fields.
        shape_data = parsed[0][0]
        if (detailed or final) and 0 < len(shape_data) < 400:
            scale = float(parsed[0][1])
            occlusion_step(shape_data, scale)
    return result


workers = {"count": None}
original_workers = ve._occlusion_parallel_worker_count
ve._occlusion_parallel_worker_count = lambda n: original_workers(n) if workers["count"] is None else workers["count"]


def clip_with(shape_data, count, silhouette=True):
    workers["count"] = count
    try:
        out = attempt(VP._clip_occlusion, shape_data, return_silhouette=silhouette)
    finally:
        workers["count"] = None
    if "value" in out:
        out["value"] = ([enc(item) for item in out["value"][0]], ref(out["value"][1])) if silhouette else [enc(item) for item in out["value"]]
    return out


def occlusion_step(shape_data, mm: float) -> None:
    global scale_hint
    previous, scale_hint = scale_hint, mm
    serial = clip_with(shape_data, 1)
    for count in (2, 4):
        parallel = clip_with(shape_data, count)
        info.setdefault("parallel_runs", 0)
        info["parallel_runs"] += 1
        if {k: v for k, v in parallel.items() if k != "log"} != {k: v for k, v in serial.items() if k != "log"}:
            info.setdefault("parallel_differences", []).append(run_name)
        if parallel.get("log") != serial.get("log"):
            info.setdefault("parallel_log_differences", []).append([run_name, count, parallel.get("log"), serial.get("log")])
    parallel_log = {"parallel_log": parallel["log"]} if "log" in parallel else {}
    if "value" in serial:
        logs = {**({"log": serial["log"]} if "log" in serial else {}), **parallel_log}
        clipped, silhouette = serial["value"]
        alone = clip_with(shape_data, 1, False)
        assert alone["value"] == clipped
        step("occlusion", {"shapes": shapes_of(shape_data), "out": clipped, "silhouette": silhouette, **logs})
        real = VP._clip_occlusion(shape_data)
        post = VP._postprocess_clipped_shapes(real)
        step("postprocess", {"shapes": shapes_of(real), "out": shapes_of(post)})
        split = [{"poly": item["geometry"], "color": item["color"]} for item in post]
        step("split", {"shapes": shapes_of(split), "out": shapes_of(VP._split_disconnected_shapes(split))})
    else:
        step("occlusion", {"shapes": shapes_of(shape_data), **serial, **parallel_log})
    scale_hint = previous


# ---------------------------------------------------------------- step 1 and 3: values
def small_values() -> dict:
    out: dict = {}
    transforms = [
        "", None, "translate(5)", "translate(1 2)", "translate(1,2,3)", "translate()", "scale(2)", "scale(2 3)", "scale()", "rotate(30)", "rotate(30 5 6)",
        "rotate(30 5)", "rotate()", "matrix(1 2 3 4 5 6)", "matrix(1 2 3)", "matrix()", "skewX(10)", "skewY(10)", "skewX()", "translate(1)scale(2)rotate(90)",
        "rotate(45deg)", "translate(1e999)", "translate(nan) scale(2)", "scale(inf) translate(0)", "foo(1)", "TRANSLATE(1)", "translate (1\n,2)", "translate\u00a0(1\u2003 2)",
        "translate(1 2", "translate(1_0)", "translate(\uff11)", "scale(-1,1) translate(-5)", "matrix(.1 .2 .3 .4 .5 .6) matrix(1.1 1.2 1.3 1.4 1.5 1.6) scale(.7)",
        "translate(0.1 0.2) scale(0.3 0.7) translate(1.1 2.2)", "rotate(1e10) rotate(inf)", "skewX(90)", "xtranslate(3)", "translate(1 -2e-3+5)", "translate(,,1,,2,)",
    ]
    out["transforms"] = [[t, simple(lambda t=t: ve._parse_svg_transform(t).reshape(-1))] for t in transforms]
    rng = np.random.default_rng(20261202)
    special = [0.0, -0.0, 1.0, -1.0, 0.1, 0.2, 0.3, 5.0, 1e160, 1e-160, 1e300, 1e-310, 1e-320, math.nan, math.inf]
    matrices = []
    for index in range(260):
        kind = index % 4
        m = np.eye(3)
        if kind == 0:
            m = rng.normal(size=(3, 3)) * 10.0 ** rng.integers(-3, 4, size=(3, 3))
        elif kind == 1:
            m[:2] = rng.normal(size=(2, 3)) * 10.0 ** rng.integers(-2, 3, size=(2, 3))
        elif kind == 2:
            m[:2] = rng.choice(special, size=(2, 3))
        else:
            m[:2] = rng.choice(special[:8], size=(2, 3))
        matrices.append(m)
    out["matrices"] = [[enc(a.reshape(-1)), enc((a @ b).reshape(-1)), simple(lambda a=a: np.linalg.inv(a).reshape(-1))]
                       for a, b in zip(matrices, matrices[1:] + matrices[:1])]
    points = []
    for n in (1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 40, 43, 203):
        a, c = matrices[1 + 4 * (n % 50)], matrices[5 + 4 * (n % 50)]
        xy = rng.normal(size=(n, 2)) * 100
        h = np.column_stack((xy, np.ones(n)))
        moved = (c @ h.T).T
        points.append({"inverse": matrix(a), "correction": matrix(c), "xy": enc(xy.reshape(-1)), "plain": enc((a @ h.T).T[:, :2].reshape(-1)),
                       "corrected": enc((a @ moved.T).T[:, :2].reshape(-1)), "vector": enc(a @ h[0])})
    out["points"] = points
    texts = [None, "", " ", "5", " 5 ", "5%", " 5 % ", "x", "nan", "inf", "-inf", "1e400", "-3", "0.5", "150%", "nan%", "%", "1_0", "\uff15", "5 %", "5%%", "0x10", "1e", ".5", "5.", "+5"]
    out["lengths"] = [[t, enc(ve._parse_gradient_length(t, -7.0)), enc(ve._parse_svg_opacity_scalar(t))] for t in texts]
    tokens = [None, "", "None", " NONE ", "none!important", "none ! important", "Hidden !IMPORTANT", "!important", "a!important!important", "\u00a0x\u2003", "\u0130"]
    out["tokens"] = [[t, ve._normalize_svg_css_token(t)] for t in tokens]
    fills = [None, "", "none", "None ", "red", " red ", "#f00", "#ff000002", "#ff000003", "rgba(1,2,3,0.009)", "rgba(1,2,3,0.01)", "rgba(1,2,3,.012)", "bogus", "url(#g)", "transparent",
             "123", "rgb(1.5,2,3)", "hsl(9,9%,9%)", "#" + "1" * 9, "-5", "99999999999999999999"]
    out["fills"] = [[t, simple(ve._direct_path_fill_rgb, t)] for t in fills]
    stops = [[(0.0, (0, 0, 0)), (1.0, (255, 255, 255))], [], [(0.5, (1, 2, 3))], [(0.2, (10, 20, 30)), (0.2, (40, 50, 60)), (0.9, (200, 100, 0))],
             [(1.0, (1, 1, 1)), (0.0, (9, 9, 9))], [(-math.inf, (1, 1, 1)), (math.inf, (9, 9, 9))], [(math.nan, (1, 1, 1)), (1.0, (9, 9, 9))], [(0.0, (255, 0, 9)), (math.nan, (9, 9, 9))]]
    out["stops"] = [[enc(s), [[enc(t), simple(ve._sample_gradient_stops, s, t)] for t in (0.0, 0.2, 0.3333333333333333, 0.5, 0.7, 1.0, math.nan, 2.0, -1.0)]] for s in stops]
    out["areas"] = [[enc([c for p in pts for c in p]), enc(ve._direct_signed_ring_area(pts))]
                    for pts in ([], [(0.0, 0.0), (1.0, 1.0)], [(0.0, 0.0), (1.1, 0.1), (0.3, 2.7)], [(0.0, 0.0), (0.0, 3.0), (3.0, 0.0), (1e308, 1e308)],
                                [(math.nan, 0.0), (1.0, 1.0), (2.0, 5.0)], [tuple(p) for p in rng.normal(size=(50, 2))])]
    payloads = [b"", b"<svg><path/></svg>", b"<svg><g/></svg>", b"< \n x : g/>", b"<x:svg><a-b:path/></x:svg>", b"<SVG><PATH/></SVG>", b"<!-- <g> -->", b"<?g?>", b"</g>", b"<svgx/>",
                b"<svg-x/>", b"<path.x/>", b"<\xa0g/>", b"<svg:g/>", b"<_/>", b"<x:/>", b"<1g/>", b"<\x0bg>", b"<\x1cg>", b"<pathdefs/>", b"<DEFS>", b"<defs2>", b"<x:use>", b"<x.y-z:Style >",
                b"<user>", b"<use-r>", b"<\tmask\n>", b"<\xe9:use>", b"<a\xe9:use>", b"<a:b:use>", b"<linearGradient", b"<lineargradientx>", b"<clipPath/>", b"&lt;use>"]
    out["payloads"] = [[enc(p), bool(ve._SVG_DIRECT_UNSUPPORTED_OPEN_TAG_RE.search(p)), bool(ve._SVG_FAST_FILTER_REFERENCE_TAG_RE.search(p))] for p in payloads]
    good, tail = cases.gap().encode(), b"<path fill='none' class='qq3d-gap-filler'/>"
    variants = [good, tail, tail.upper(), tail.replace(b"'/>", b"' id ='x'/>"), tail.replace(b"'/>", b"' grid='x'/>"), tail.replace(b"'/>", b"' a:id='x'/>"), tail.replace(b"'/>", b"'/ \n>"),
                tail.replace(b"'/>", b"'>"), tail.replace(b"path", b"x:path"), tail.replace(b"path", b"pathx"), tail.replace(b"path", b"path-x"), tail.replace(b"'none'", b"' none\n'"),
                tail.replace(b"'none'", b"\"none'"), tail.replace(b"'none'", b"'none' fill='red'"), tail.replace(b"qq3d", b"a qq3d"), tail.replace(b"filler'", b"filler b'"),
                tail.replace(b"filler'", b"filler_b'"), tail.replace(b"filler'", b"filler\xe9'"), tail.replace(b"filler'", b"filler-b'"), tail.replace(b" class", b" xclass"), tail.replace(b" class", b" x-class"),
                good.replace(b"stroke-width=\"2\"", b"stroke-width=\"3\""), good.replace(b"d=\"", b"d='"), good.replace(b'stroke="#abc"', b'stroke="' + b"a" * 300 + b'"'), good.replace(b"/>", b"/>\n"),
                b"x" + good, b"<" + good, good + b"qq3d-gap-filler", b"qq3d-gap-filler>" + good, b"qq3d-gap-filler fill", good + b"data-lumina-origin", good + b"url(#", good + b"<USE>", good * 3 + b"z" + tail]
    out["gap"] = [[enc(p), simple(ve._fast_filtered_gap_filler_svg_payload, p)] for p in variants]
    paths = ["M0 0L5 5L9 0Z", "M0 0C10 40 60 -30 90 9C1 2 3 4 5 6Z", "M0 0Q10 40 60 -30T5 5Z", "M10 50A30 20 10 0 1 60 50A5 5 0 1 0 40 40Z", "M0 0A5 5 0 0 1 0 0L3 3Z", "M1 1A0 4 0 0 1 9 9Z", "M5 5", "M5 5Z",
             "M0 0L10 0", "", "M0 0C1e6 1e6 -1e6 1e6 0 0Z", "M0 0C1e-9 1e-9 0 1e-9 0 0Z", "M0 0c1e999 0 0 0 1 1z", "M0 0Q1e200 1e200 5 5Z", "M0 0A1e8 1e8 0 0 1 1 1", "M0 0A30 60 45 1 1 9 9 30 60 45 0 0 50 50",
             "M0.1 0.2C0.3 0.4 0.5 0.6 0.7 0.8S1 1 0 0", "M5 5M6 6", "M1 1 M5 5 C6 9 9 9 10 5"]
    out["flatten"] = []
    for d in paths:
        for tolerance in (0.05, 1e-4, 10.0):
            def sample(d=d, tolerance=tolerance):
                path_object = Path(d)
                points = [c for p in ve._direct_sample_segments_coords(path_object, list(path_object.segments()), tolerance) for c in p]
                return points if len(points) < 500 else {"numbers": len(points), "sha256": digest(np.array(points, dtype=np.float64))}
            out["flatten"].append([d, tolerance, simple(sample)])
    coordinates = {
        "triangle": [(0, 0), (1, 0), (0, 1)], "closed_triangle": [(0, 0), (1, 0), (0, 0)], "two": [(0, 0), (1, 1)], "none": [], "line": [(0, 0), (1, 1), (2, 2)], "bowtie": [(0, 0), (2, 2), (2, 0), (0, 2)],
        "nan": [(0, 0), (1, 0), (math.nan, 1)], "nan_first": [(math.nan, 0), (1, 0), (1, 1), (0, 1)], "nan_closed": [(0, 0), (math.nan, 0), (1, 1), (0, 0)], "inf": [(0, 0), (math.inf, 0), (1, 1)],
        "same": [(1, 1), (1, 1), (1, 1)], "same4": [(1, 1)] * 4, "spike": [(0, 0), (10, 0), (10, 5), (20, 5), (10, 5), (0, 5)], "huge": [(0, 0), (1e308, 0), (1e308, 1e308), (-1e308, 1e308)],
        "self_touch": [(0, 0), (4, 0), (4, 4), (2, 0), (0, 4)], "tail": [(0, 0), (4, 0), (4, 4), (0, 4), (0, 0), (-5, -5)],
    }
    out["polygons"] = []
    for name, points_ in coordinates.items():
        points_ = [(float(x), float(y)) for x, y in points_]
        result = attempt(ve._direct_polygon_from_coords, points_)
        out["polygons"].append([name, enc([c for p in points_ for c in p]), {**result, "value": ref(result["value"])} if "value" in result else result])
    strange = {
        "none": None, "empty": Polygon(), "empty_collection": GeometryCollection(), "polygon": box(0, 0, 1, 1), "multi": MultiPolygon([box(0, 0, 1, 1), box(2, 2, 3, 3)]), "line": LineString([(0, 0), (1, 1)]),
        "collection_line": GeometryCollection([LineString([(0, 0), (1, 1)])]), "one": GeometryCollection([LineString([(0, 0), (1, 1)]), box(0, 0, 1, 1)]),
        "two": GeometryCollection([box(0, 0, 2, 2), Point(5, 5), box(1, 1, 3, 3)]), "nested": GeometryCollection([GeometryCollection([box(0, 0, 1, 1)]), MultiPolygon([box(5, 5, 6, 6), box(8, 8, 9, 9)])]),
        "empty_parts": GeometryCollection([Polygon(), LineString()]), "bad": GeometryCollection([Polygon([(0, 0), (2, 2), (2, 0), (0, 2)]), box(0, 0, 5, 5)]),
    }
    out["extract"] = [[name, ref(g), ref(VP._extract_polygonal_geometry(g))] for name, g in strange.items()]
    out["split"] = [[name, ref(g), [ref(item["poly"]) for item in VP._split_disconnected_shapes([{"poly": g, "color": (1, 2, 3), "x": 1}])]] for name, g in strange.items()]
    return out


def synthetic_steps() -> None:
    """Combinations and occlusion with geometry that documents rarely give."""
    global scale_hint
    scale_hint = 1.0
    rng = np.random.default_rng(99)

    def star(x, y, radius, n, valid=True):
        while True:
            angles = np.sort(rng.uniform(0, 2 * np.pi, n))
            radii = radius * rng.uniform(0.3, 1, n)
            polygon = Polygon(np.column_stack((x + radii * np.cos(angles), y + radii * np.sin(angles))))
            if polygon.is_valid or not valid:
                return polygon

    bowtie = Polygon([(0, 0), (10, 10), (10, 0), (0, 10)])
    nan = Polygon([(0, 0), (10, 0), (float("nan"), 10), (0, 10), (0, 0)])
    sets = {
        "empty": [], "only_none": [None, Polygon()], "one": [box(0, 0, 5, 5)], "with_none": [box(0, 0, 5, 5), None, Polygon(), box(3, 3, 9, 9)],
        "bowtie": [bowtie, box(2, 2, 8, 8), bowtie, box(0, 0, 3, 3)], "nan": [nan, box(0, 0, 5, 5)], "nan_top": [box(0, 0, 5, 5), nan], "nan_alone": [nan],
        "collections": [GeometryCollection([box(0, 0, 9, 9), LineString([(0, 0), (20, 20)])]), box(3, 3, 5, 5), GeometryCollection([box(4, 4, 7, 7)])],
        "lines": [LineString([(0, 0), (9, 9)]), box(3, 3, 5, 5)], "touching": [box(0, 0, 5, 5), box(5, 0, 9, 5), box(5, 5, 9, 9)],
        "stack": [box(i * 0.1, 0, 10 + i * 0.1, 10) for i in range(40)], "grid": [box(x, y, x + 1.5, y + 1.5) for x in range(12) for y in range(12)],
    }
    for count in (10, 63, 64, 65, 520, 1100):
        sets[f"stars{count}"] = [star(*rng.uniform(0, 8 * math.sqrt(count), 2), 6, 4) for _ in range(count)]
    for count in (30, 520):  # some are invalid, so the union fails
        sets[f"invalid{count}"] = [star(*rng.uniform(0, 8 * math.sqrt(count), 2), 6, 4, False) for _ in range(count)]
    for label, geometries in sets.items():
        global run_name
        run_name = f"synthetic/{label}"
        shapes = [{"poly": g, "color": (i % 256, 2, 3), "source_kind": "fill", **({"geometry_normalized": True} if i % 3 == 0 else {})} for i, g in enumerate(geometries)]
        occlusion_step(shapes, 1.0)
    for label, geometries in sets.items():
        if 1 < len(geometries) <= 40 or label == "stars63":
            valid = [g for g in geometries if g is not None and g.geom_type == "Polygon"]
            for subset in (valid, valid[:2], valid[::-1]):
                result = attempt(ve._combine_evenodd_polygons, subset)
                step("evenodd", {"items": [ref(g) for g in subset], **({"out": ref(result["value"])} if "value" in result else result)})
    for items in (
        [None, Polygon()], [box(0, 0, 9, 9), box(1, 1, 2, 2), box(4, 4, 5, 5)], [box(1, 1, 2, 2), box(0, 0, 9, 9), box(2, 2, 5, 5)], [box(0, 0, 9, 9), box(0, 0, 2, 2)],
        [box(0, 0, 9, 9), box(0, 0, 9, 9)], [box(0, 0, 9, 9), box(0, 0, 9, 9), box(0, 0, 9, 9)], [box(0, 0, 4, 4), box(5, 5, 9, 9), MultiPolygon([box(20, 20, 21, 21), box(30, 30, 31, 31)])],
        [box(0, 0, 4, 4), box(5, 5, 9, 9), GeometryCollection([box(20, 20, 21, 21)])], [nan, nan], [bowtie, box(0, 0, 4, 4), box(5, 5, 9, 9)],
    ):
        result = attempt(ve._combine_evenodd_polygons, items)
        step("evenodd", {"items": [ref(g) for g in items], **({"out": ref(result["value"])} if "value" in result else result)})


def surface_cases(documents: dict[str, bytes]) -> list:
    """parse_svg_geometry: the model texture entry, with the native adapter asking for the legacy parser."""
    out = []
    names = [name for name in documents if name.startswith(("gap/", "fallback/")) or name in (
        "vectorizer/default-output", "stroke/cap_butt", "stroke/same_color", "damaged/empty", "damaged/truncated", "damaged/unknown_encoding",
        "damaged/utf16", "damaged/entity", "deep/group/993", "deep/group/994", "deep/filter/991", "layer/origin")]
    extra = {
        "surface/class_list": cases.svg(cases.SQUARE + '<path class=" a\u2003qq3d-gap-filler\tb" fill=" NONE " d="M0 0L9 9"/><g><path class="qq3d-gap-filler" fill="none" d="M0 0L9 9"/></g>'),
        "surface/kept": cases.svg(cases.SQUARE + '<path class="qq3d-gap-filler" d="M0 0L9 9" stroke="red"/><path class="qq3d-gap-filler" fill="none" id="" d="M0 5L9 5" stroke="red"/>'
                                  '<rect class="qq3d-gap-filler" fill="none" width="5" height="5"/>'),
        "surface/nested": cases.svg(cases.SQUARE + '<path fill="none" class="qq3d-gap-filler" d="M0 0"><path fill="red" d="M1 1h5v5z"/></path>tail'),
        "surface/deep": cases.svg('<path fill="none" class="qq3d-gap-filler" d="M0 0"/>' + "<g>" * 990 + cases.SQUARE + "</g>" * 990),
        "surface/deeper": cases.svg('<path fill="none" class="qq3d-gap-filler" d="M0 0"/>' + "<g>" * 996 + cases.SQUARE + "</g>" * 996),
    }
    runs = [(name, documents[name], 40.0) for name in names] + [(name, text.encode(), 40.0) for name, text in extra.items()]
    runs += [("surface/width", documents["direct/one"], width) for width in (0.0, -1.0, math.nan, math.inf)]
    for name, data, width in runs:
        source.write_bytes(data)
        run_state.clear()
        run_state.update(profile=False, detailed=False, final=False)

        def filtered():
            with ve._surface_svg_source(source) as result:
                return None if result == str(source) else FilePath(result).read_bytes()

        item = {"name": name, "svg": enc(data), "width": enc(width), "filtered": simple(from_module, filtered)}
        result = attempt(from_module, ve.parse_svg_geometry, source, target_width_mm=width)
        if "value" in result:
            shapes, scale, bbox = result["value"]
            result["value"] = {"shapes": shapes_of(shapes), "scale": enc(scale), "bbox": enc(bbox)}
        out.append({**item, "result": result})
    return out


# ---------------------------------------------------------------- main
run_name = ""
STANDARD = [{"expand": False, "width": 40}, {"expand": True, "width": 40}, {"expand": False, "width": 123.4}, {"expand": True, "width": 123.4}]


def build() -> tuple[dict, dict]:
    global run_name
    documents = cases.documents(FIXTURES, UPSTREAM)
    result: dict = {
        "shapely": shapely.__version__, "geos": shapely.geos_version_string, "numpy": np.__version__, "opencv": cv2.__version__,
        "unverified_text": list(cases.UNVERIFIED), "values": small_values(), "documents": [], "upstream": [], "random": [],
    }
    for name, data in documents.items():
        if cases.has_text(data):
            result["unverified_text"].append(name)
            continue
        run_name = name
        group = name.split("/")[0]
        big = group in ("large", "deep")
        options = [dict(o) for o in STANDARD]
        if group == "deep" or name in ("large/shapes5000", "large/shapes1000"):
            options = options[:2]
        if group in ("direct", "rule", "vectorizer"):
            options += [{"expand": False, "width": 40, "direct": False}, {"expand": False, "width": 40, "direct": False, "single": False}]
        if group == "gradient":
            options += [{"expand": False, "width": 40, "bands": b} for b in (2, 5, 16, "x")]
        runs = []
        for o in options:
            detailed = not big and o["width"] == 40
            runs.append(flow(data, o, detailed=detailed, final=name in ("large/shapes100", "large/parts2048_close")))
        result["documents"].append({"name": name, "svg": enc(data), "runs": runs})
        timeouts = [r["options"] for r in runs if "timeout" in r]
        if timeouts:
            print("TIMEOUT", name, timeouts)
    for index, record in enumerate(cases.upstream_inputs(FIXTURES)):
        run_name = f"upstream/{index}"
        data = record.pop("svg")
        if cases.has_text(data):
            result["unverified_text"].append(run_name)
            continue
        test = record.pop("test")
        if record["bands"] is None:
            record.pop("bands")
        own = flow(data, record, detailed=True)
        other = flow(data, {"expand": not record["expand"], "width": 123.4}, detailed=False)
        result["upstream"].append({"name": f"{run_name}/{test}", "svg": enc(data), "runs": [own, other]})
    for index, data in enumerate(cases.random_documents()):
        run_name = f"random/{index}"
        if cases.has_text(data):
            result["unverified_text"].append(run_name)
            continue
        options = [{"expand": index % 2 == 0, "width": 40}, {"expand": index % 2 == 1, "width": 123.4}]
        if index % 5 == 0:
            options[1]["bands"] = 16
        result["random"].append({"name": run_name, "svg": enc(data), "runs": [flow(data, o, detailed=index < 25 and o["width"] == 40) for o in options]})
    synthetic_steps()
    result["surface"] = surface_cases(documents)
    result["steps"] = steps
    result["info"] = info
    return result, pool.arrays("g")


def bench() -> None:
    documents = cases.documents(FIXTURES, UPSTREAM)
    items = {name: documents[name] for name in ("vectorizer/default-output", "large/shapes100", "large/shapes1000", "large/shapes5000")}
    items["path100k"] = cases.long_path(100_000).encode()
    only = sys.argv[sys.argv.index("--bench") + 1:]
    for name, data in items.items():
        if only and name not in only:
            continue
        for expand in (False, True):
            source.write_bytes(data)
            run_state.clear()
            run_state.update(profile=False, detailed=False, final=False)
            times = []
            for _ in range(3):
                parsed.clear()
                ve._VECTOR_PARSE_CLIP_CACHE.clear()
                processor = processor_for({"expand": expand, "width": 40})
                processor._parse_svg = lambda *args, p=processor: original_parse(p, *args)
                processor._parse_expand_stroke_to_fill = expand
                started = time.perf_counter()
                shapes, _scale, _bbox = processor._parse_svg(str(source), 40.0)
                after_parse = time.perf_counter()
                clipped, _silhouette = VP._clip_occlusion(shapes, return_silhouette=True)
                post = original_many([item["geometry"] for item in clipped if item.get("geometry_normalized") is not True])
                VP._split_disconnected_shapes([{"poly": item["geometry"]} for item in clipped])
                done = time.perf_counter()
                times.append((done - started, after_parse - started, done - after_parse))
            best = min(times)
            peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20
            print(f"{name} expand={expand} shapes={len(shapes)}->{len(clipped)} total={best[0]:.3f}s parse={best[1]:.3f}s rest={best[2]:.3f}s peak_rss={peak:.0f}MiB", flush=True)


if "--bench" in sys.argv:
    bench()
    sys.exit(0)
result, arrays = build()
parts = {
    "values": {k: result[k] for k in ("shapely", "geos", "numpy", "opencv", "unverified_text", "values", "info")},
    "steps": result["steps"], "documents": {k: result[k] for k in ("documents", "upstream", "surface")}, "random": result["random"],
}
# The last bits of numpy.linalg.inv changed with Accelerate in a later macOS (with the environments of ec3df716 and
# e31d78c8 alike). The port follows the version in the saved file, so its matrices stay.
if (OUT / "values.json.gz").exists():
    parts["values"]["values"]["matrices"] = json.loads(
        gzip.decompress((OUT / "values.json.gz").read_bytes()))["values"]["matrices"]
texts = {name: json.dumps(value, allow_nan=False) for name, value in parts.items()}
if "--check" in sys.argv:
    same = True
    for name, text in texts.items():
        equal = json.loads(gzip.decompress((OUT / f"{name}.json.gz").read_bytes())) == json.loads(text)
        print(name, "same" if equal else "DIFFERENT")
        same &= equal
    with np.load(OUT / "geometry.npz") as npz:
        for key in arrays:
            values = bool(npz[key].shape == arrays[key].shape and np.array_equal(npz[key], arrays[key], equal_nan=True))
            bits = values and npz[key].tobytes() == arrays[key].tobytes()
            print(key, "same bytes" if bits else "same values" if values else "DIFFERENT")
            same &= values
    sys.exit(0 if same else 1)
OUT.mkdir(parents=True, exist_ok=True)
for name, text in texts.items():
    (OUT / f"{name}.json.gz").write_bytes(gzip.compress(text.encode(), mtime=0))
save_npz(OUT / "geometry.npz", **arrays)
write_manifest(OUT, source="generated by this script", license="AGPL-3.0-only", extra={"inputs": {
    "inputs/default-output.svg": "AGPL-3.0-only; generated by gen_vectorizer.py on the vectorizer branch "
                                 "(tests/fixtures/vectorizer/default-output.svg, SHA-256 792e131a1eb3cec2445998ecf144bc739880b8d024fd62273741a46a809048c2)",
    "inputs/upstream_tests.json.gz": "AGPL-3.0-only; the documents in the tests of Lumina-Layers @ ec3df716, collected by collect_legacysvg_inputs.py",
}})
print("geometries", pool.count, "coordinates", int(arrays["g_coords"].size / 2), "info", info)
print({name: len(text) for name, text in texts.items()}, {kind: len(values) for kind, values in steps.items()})
print({kind: len(result[kind]) for kind in ("documents", "upstream", "random", "surface")}, "unverified text", len(result["unverified_text"]))
everything = [(d["name"], r) for kind in ("documents", "upstream", "random") for d in result[kind] for r in d["runs"]]
summary: dict = {}
for name, run in everything:
    key = (name.split("/")[0], "timeout" if "timeout" in run else run["error"][0] if "error" in run else "ok", run["route"])
    summary[key] = summary.get(key, 0) + 1
for key, count in sorted(summary.items()):
    print(*key, count)
