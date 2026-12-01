# SPDX-License-Identifier: AGPL-3.0-only
"""Collects svg-core inputs. Run with ``tools/oracle/run.sh python tools/oracle/gen_svg_core_cases.py``.

Sources: every svg-core call made by the svg-core 0.3.5 and Lumina-Layers tests (AGPL-3.0-only,
recorded while those tests run), SVG files from their fixtures, and generated hard cases.
Outputs are created separately, per platform, by svg_core_reference.py.
"""
import base64
import gzip
import json
import math
import random
import sys
from pathlib import Path

import pytest

from oracle_common import DATA, FIXTURES, LOCAL, ROOT, UPSTREAM, deterministic

import lumina_svg_core
from lumina_svg_core import _lumina_svg_compensation
import numpy as np

# Only small cases are committed. Larger ones go to tests/local-data/svg_core/{medium,large}.
SMALL_INPUT = 60_000  # JSON characters
SMALL_OUTPUT = 6_000  # int64 coordinate values in the result

analyze, regions, holes = {}, {}, {}
current = ["generated"]


def number(value):
    value = float(value)
    return value if math.isfinite(value) else str(value)


def rings_of(rings):
    out = []
    for ring in rings:
        a = np.asarray(ring, dtype=np.float64)
        if a.ndim != 2 or a.shape[1] != 2:
            raise ValueError("shape")
        out.append([number(v) for v in a.ravel().tolist()])
    return out


def add(store, value, origin=None, name=None):
    key = json.dumps(value, sort_keys=True)
    if key not in store:
        store[key] = {"id": name or "", "origin": origin or current[0], **value}


def add_svg(svg, width, tolerance, strokes=True, name=None, origin=None, **extra):
    data = svg if isinstance(svg, bytes) else svg.encode("utf-8", "surrogatepass")
    try:
        body = {"svg": data.decode("utf-8")}
    except UnicodeDecodeError:
        body = {"svg_b64": base64.b64encode(data).decode()}
    add(analyze, {**body, "width": number(width), "tolerance": number(tolerance),
                  "strokes": bool(strokes), **extra}, origin, name)


class Recorder:
    """pytest plugin that records the inputs of the native calls made by each test."""

    def pytest_runtest_setup(self, item):
        current[0] = item.nodeid.split("/")[-1].split("[")[0]


def wrap(module, name, record):
    original = getattr(module, name)

    def call(*args, **kwargs):
        try:
            record(*args, **kwargs)
        except Exception:
            pass  # unusable arguments, e.g. tests of the Python argument conversion
        return original(*args, **kwargs)

    setattr(module, name, call)
    return lambda: setattr(module, name, original)


def collect_tests():
    undo = [
        wrap(lumina_svg_core, "analyze_svg_svg",
             lambda svg, target_width_mm, tolerance_mm, allow_strokes=True:
             add_svg(svg, target_width_mm, tolerance_mm, allow_strokes)),
        wrap(lumina_svg_core, "analyze_svg",
             lambda path, target_width_mm, tolerance_mm, allow_strokes=True:
             add_svg(Path(path).read_bytes(), target_width_mm, tolerance_mm, allow_strokes)),
        wrap(lumina_svg_core, "record_paint_commands_svg", lambda svg: add_svg(svg, 100.0, 0.02)),
        wrap(lumina_svg_core, "record_paint_commands",
             lambda path: add_svg(Path(path).read_bytes(), 100.0, 0.02)),
        wrap(lumina_svg_core, "project_regions_to_grid",
             lambda regions_, units_per_coordinate: add(regions, {
                 "op": "project", "regions": [rings_of(r) for r in regions_],
                 "units": number(units_per_coordinate)})),
        wrap(lumina_svg_core, "canonicalize_grid_regions",
             lambda regions_: add(regions, {
                 "op": "canonicalize", "regions": [rings_of(r) for r in regions_]})),
        wrap(_lumina_svg_compensation, "find_holes_mm",
             lambda rings, max_hole_area_mm2, max_hole_width_mm: add(holes, {
                 "rings": rings_of(rings), "area": number(max_hole_area_mm2),
                 "width": number(max_hole_width_mm)})),
    ]
    core = ROOT / "native" / "lumina-svg-core" / "tests"
    files = [core / f"test_{n}.py" for n in (
        "canonical_boundary", "compositor_scaling", "coordinate_projection",
        "fill_geometry", "golden_corpus", "hole_compensation", "paint_semantics",
        "parallel_replay", "recorder_contract", "resource_policy_removed", "result_schema")]
    lumina = UPSTREAM / "tests"
    files += [lumina / f"test_{n}.py" for n in (
        "native_svg_adapter_unit", "native_svg_differential_unit",
        "native_svg_fallback_properties", "native_svg_workflow_integration",
        "svg_compensation_analysis_unit", "svg_coordinate_domain_unit",
        "svg_hole_compensation_unit", "vector_native_svg_selection_unit")]
    for group in (files[:11], files[11:]):
        code = pytest.main(["-q", "-p", "no:cacheprovider", "--no-header", "-q",
                            f"--basetemp={DATA}/pytest", *map(str, group)], plugins=[Recorder()])
        print("pytest exit code", int(code))
    for restore in undo:
        restore()
    current[0] = "generated"


def collect_files():
    roots = [
        (ROOT / "native/lumina-svg-core/tests/fixtures", "svg-core fixtures"),
        (ROOT / "native/lumina-svg-core/benchmarks", "svg-core benchmarks"),
        *((UPSTREAM / "tests/fixtures" / d, f"Lumina fixtures/{d}")
          for d in ("native_svg", "svg_alignment", "svg_vector")),
    ]
    for root, origin in roots:
        for path in sorted(root.rglob("*.svg")):
            for strokes in (True, False):
                add_svg(path.read_bytes(), 100.0, 0.02, strokes,
                        f"{path.stem}/{'strokes' if strokes else 'fills'}", origin)
                add_svg(path.read_bytes(), 237.3, 0.013, strokes,
                        f"{path.stem}/{'strokes' if strokes else 'fills'}/237.3", origin)


def svg(body, attrs="viewBox='0 0 100 100'"):
    return f"<svg xmlns='http://www.w3.org/2000/svg' {attrs}>{body}</svg>"


def star(rng, cx, cy, n, r1, r2, jitter=0.0):
    points = []
    for i in range(2 * n):
        r = (r1 if i % 2 else r2) * (1 + jitter * rng.uniform(-1, 1))
        a = math.pi * i / n
        points.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return points


def blob(rng, cx, cy, r, curves):
    """A closed path of cubic curves."""
    step = 2 * math.pi / curves
    d = f"M{cx + r:.4f} {cy:.4f}"
    for i in range(curves):
        a0, a1 = i * step, (i + 1) * step
        k = r * rng.uniform(0.6, 1.4)
        d += (f"C{cx + k * math.cos(a0 + step / 3):.4f} {cy + k * math.sin(a0 + step / 3):.4f} "
              f"{cx + k * math.cos(a0 + 2 * step / 3):.4f} {cy + k * math.sin(a0 + 2 * step / 3):.4f} "
              f"{cx + r * math.cos(a1):.4f} {cy + r * math.sin(a1):.4f}")
    return d + "Z"


def generated_svgs():
    rng = random.Random(20261202)
    case = lambda name, text, width=100.0, tol=0.02, strokes=True, **k: add_svg(
        text, width, tol, strokes, name, **k)
    curved = ("<circle cx='30' cy='30' r='20' fill='#c00'/><ellipse cx='60' cy='55' rx='31.7' ry='17.3' "
              "fill='#0c0' transform='rotate(33.3 60 55)'/><path d='M10 80a25 13 41 1 1 40-9.5z' fill='#00c'/>"
              "<path d='M5 5q40 70 80 10t10 60z' fill='#cc0' fill-rule='evenodd'/>")
    for name, attrs in (("viewbox", "viewBox='0 0 100 100'"), ("no-viewbox", ""),
                        ("size-mm", "width='73.1mm' height='41mm' viewBox='-7 3.3 90 110'"),
                        ("slice", "width='200' height='90' viewBox='0 0 100 100' preserveAspectRatio='xMidYMax slice'")):
        for width in (10.0, 100.0, 256.0, 999.5):
            case(f"curves/{name}/{width}", svg(curved, attrs), width)
        case(f"curves/{name}/fine", svg(curved, attrs), 120.0, 0.001)
        case(f"curves/{name}/coarse", svg(curved, attrs), 120.0, 0.5)
    for cap in ("butt", "round", "square"):
        for join in ("miter", "round", "bevel"):
            for dash in ("", " stroke-dasharray='7 3.3 1' stroke-dashoffset='2.7'"):
                case(f"stroke/{cap}/{join}{'/dash' if dash else ''}", svg(
                    f"<path d='M10 20L45 60 50 10 90 80C70 90 60 95 40 88S15 70 12 90' fill='none' "
                    f"stroke='#137' stroke-width='5.3' stroke-linecap='{cap}' stroke-linejoin='{join}'{dash}/>"
                    f"<circle cx='70' cy='30' r='11' fill='#fa0' stroke='#000' stroke-width='1.7'/>"))
    for transform in ("rotate(17.7)", "skewX(21) scale(.8,1.3)", "matrix(.7 .3 -.4 .9 11 -3)", "scale(-1 1) translate(-100 0)",
                      "scale(1e-3) translate(20000 30000)", "scale(1e3) translate(.01 .01)"):
        case(f"transform/{transform}", svg(f"<g transform='{transform}'>{curved}"
             "<path d='M20 20h30v30z' fill='none' stroke='#111' stroke-width='2'/></g>"))
    # Opacity, nested clips and composites.
    layers = "".join(f"<circle cx='{20 + 6 * i}' cy='{50 + 12 * math.sin(i):.3f}' r='{18 - i}' fill='rgb({i * 25},{255 - i * 20},{i * 11})' "
                     f"opacity='{0.35 + 0.06 * i:.2f}'/>" for i in range(10))
    case("alpha/stack", svg(layers))
    case("alpha/group", svg(f"<g opacity='.6'>{layers}</g><rect x='30' y='30' width='40' height='9' fill='#fff' fill-opacity='.3'/>"))
    case("clip/nested", svg(
        "<defs><clipPath id='a'><circle cx='50' cy='50' r='40'/></clipPath>"
        "<clipPath id='b' clip-path='url(#a)' clipPathUnits='objectBoundingBox'><path d='M0 0h1v.6H0z'/></clipPath></defs>"
        f"<g clip-path='url(#a)'>{curved}<g clip-path='url(#b)'>{layers}</g></g>"))
    case("use/css", svg(
        "<style>.k{fill:#246}g .k:first-child,#z{fill:rgb(10%,90%,30%)}path{fill-rule:evenodd}</style>"
        "<defs><symbol id='s' viewBox='0 0 10 10'><rect class='k' width='9' height='9'/><circle cx='5' cy='5' r='2' fill='red'/></symbol></defs>"
        "<use href='#s' x='5' y='5' width='40' height='30'/><g><use href='#s' x='55' y='40' width='33' height='41'/></g>"
        "<path id='z' d='M60 5h30v30h-30zm8 8h14v14h-14z'/>"))
    # Contacts, slivers and many nested islands.
    case("topology/point-contact", svg("<path d='M10 10h30v30h-30zM40 40h30v30h-30z' fill='#111'/><path d='M40 10h30v30h-30z' fill='#a11'/>"))
    case("topology/shared-edges", svg("".join(
        f"<rect x='{i % 9 * 11.1:.4f}' y='{i // 9 * 11.1:.4f}' width='11.1' height='11.1' fill='#{(i * 2654435) % 0xffffff:06x}'/>" for i in range(81))))
    case("topology/slivers", svg("".join(
        f"<path d='M0 {i * 3.3}L100 {i * 3.3 + 1e-4 * 3 ** i}L100 {i * 3.3 + 2e-4 * 3 ** i}z' fill='#{i * 7 + 16:02x}4488'/>" for i in range(12))))
    case("topology/rings", svg("<path fill-rule='evenodd' fill='#333' d='" + "".join(
        f"M{i} {i}H{100 - i}V{100 - i}H{i}Z" for i in np.arange(0.5, 49.5, 0.5)) + "'/>"))
    case("topology/self-intersecting", svg("".join(
        "<path fill-rule='%s' fill='#%06x' d='M%sZ'/>" % (
            rule, rng.randrange(0xffffff), "L".join(f"{rng.uniform(5, 95):.5f} {rng.uniform(5, 95):.5f}" for _ in range(28)))
        for rule in ("evenodd", "nonzero", "evenodd", "nonzero"))))
    for i in range(24):
        body = "".join(
            f"<path d='{blob(rng, rng.uniform(15, 85), rng.uniform(15, 85), rng.uniform(3, 30), rng.randint(3, 9))}' "
            f"fill='#{rng.randrange(0xffffff):06x}' fill-opacity='{rng.choice((1, 1, 1, .5))}' fill-rule='{rng.choice(('evenodd', 'nonzero'))}'"
            + (f" stroke='#{rng.randrange(0xffffff):06x}' stroke-width='{rng.uniform(.1, 4):.3f}' stroke-linejoin='round'" if rng.random() < .4 else "")
            + "/>" for _ in range(rng.randint(2, 14)))
        case(f"random/{i}", svg(body), rng.uniform(20, 300), rng.choice((0.01, 0.02, 0.05)), i % 3 != 0)
    # Numeric ranges.
    for exponent in (-30, -12, -6, 6, 9, 12, 20, 37):
        s = 10.0 ** exponent
        case(f"range/1e{exponent}", svg(f"<path d='M0 0H{s!r}V{s!r}H0Z' fill='red'/><circle cx='{s / 2!r}' cy='{s / 2!r}' r='{s / 5!r}' fill='blue'/>",
                                        f"viewBox='0 0 {s!r} {s!r}'"))
        case(f"range/offset-1e{exponent}", svg(f"<circle cx='{s!r}' cy='{s!r}' r='10' fill='blue'/>", ""))
    for width, tol in ((0, .02), (-1, .02), (float("nan"), .02), (float("inf"), .02), (100, 0), (100, float("nan")),
                       (1e-9, .02), (1e-300, .02), (1e300, .02), (100, 1e-12), (100, 1e6), (1e12, 1e-9)):
        case(f"parameters/{width}/{tol}", svg(curved), width, tol)
    # Valid but unsupported, empty, or broken documents.
    for name, body in {
        "paint-order": "<path paint-order='stroke fill' d='M0 0h9v9z' fill='red' stroke='blue' stroke-width='.5'/>",
        "paint-order-normal": "<path paint-order='normal' d='M0 0h9v9z' fill='red'/>",
        "gradient": "<linearGradient id='g'><stop stop-color='red'/></linearGradient><rect width='9' height='9' fill='url(#g)'/>",
        "pattern": "<pattern id='g' width='2' height='2'><rect width='1' height='1'/></pattern><rect width='9' height='9' fill='url(#g)'/>",
        "mask": "<mask id='g'><rect width='9' height='9'/></mask><rect width='9' height='9' mask='url(#g)'/>",
        "filter": "<filter id='g'><feGaussianBlur stdDeviation='1'/></filter><rect width='9' height='9' filter='url(#g)'/>",
        "text": "<text x='5' y='5'>a</text>", "image": "<image href='data:image/png;base64,AA==' width='9' height='9'/>",
        "script": "<script>1</script><rect width='9' height='9'/>", "style-import": "<style>@import 'x.css';</style><rect width='9' height='9'/>",
        "animate": "<rect width='9' height='9'><animate attributeName='x' to='3'/></rect>",
        "foreign": "<foreignObject width='9' height='9'/><rect width='9' height='9'/>",
        "use-external": "<use href='other.svg#a'/>", "use-cycle": "<g id='a'><use href='#a'/></g><rect width='9' height='9'/>",
        "marker": "<marker id='m'><rect width='1' height='1'/></marker><path d='M0 0h9v9' marker-end='url(#m)'/>",
        "blend": "<rect width='9' height='9' style='mix-blend-mode:multiply'/>",
        "zero-dash": "<path d='M0 5h9' stroke='red' stroke-dasharray='0 2'/>",
        "non-scaling": "<g transform='scale(2 1)'><path d='M0 5h9' stroke='red' vector-effect='non-scaling-stroke'/></g>",
        "empty": "", "only-line": "<path d='M0 5h9' fill='red'/>", "only-stroke": "<path d='M0 5h9' fill='none' stroke='red'/>",
        "hidden": "<rect width='9' height='9' visibility='hidden'/><g display='none'><rect width='9' height='9'/></g>",
        "bad-path": "<path d='M0 0h9v9z L x y' fill='red'/>", "bad-color": "<rect width='9' height='9' fill='#12'/>",
        "bad-transform": "<rect width='9' height='9' transform='rotate('/>", "nan": "<rect width='nan' height='9'/><rect width='5' height='5'/>",
        "locale": "<path d='M1,5 3,5 9,9 1.5e1,2E-1z' fill='red'/>", "unicode": "<title>标题 ✓</title><rect width='9' height='9'/>",
        "origin": "<rect width='9' height='9' fill='#123'/>",
    }.items():
        attrs = "viewBox='0 0 10 10'" + (" data-lumina-origin='image-vectorizer'" if name == "origin" else "")
        for strokes in (True, False):
            case(f"document/{name}/{strokes}", svg(body, attrs), strokes=strokes)
    ok = svg("<rect width='9' height='9'/>").encode()
    for name, data in {
        "zero-bytes": b"", "space": b"  \n", "text": b"hello", "html": b"<html><body/></html>", "truncated": ok[:-9],
        "truncated-attr": ok[:70], "nul": ok[:60] + b"\0" + ok[60:], "latin1": ok.replace(b"<rect", b"<title>\xe9\xff</title><rect"),
        "bom": b"\xef\xbb\xbf" + ok, "utf16": ok.decode().encode("utf-16"), "encoding": b"<?xml version='1.0' encoding='ISO-8859-1'?>" + ok,
        "doctype": b"<!DOCTYPE svg [<!ENTITY a 'b'>]>" + ok, "entity": ok.replace(b"9'/>", b"9' fill='&undefined;'/>"),
        "png": bytes.fromhex("89504e470d0a1a0a0000000d49484452"), "no-namespace": b"<svg viewBox='0 0 9 9'><rect width='9' height='9'/></svg>",
        "mismatch": b"<svg xmlns='http://www.w3.org/2000/svg'><g></svg></g>", "duplicate-attr": ok.replace(b"width='9'", b"width='9' width='8'"),
    }.items():
        case(f"broken/{name}", data)
    # Nesting. A native crash is recorded as such by the reference script.
    for depth in (100, 1000, 4000):
        case(f"deep/group/{depth}", svg("<g>" * depth + "<rect width='50' height='50' fill='red'/>" + "</g>" * depth), isolate=True)
        case(f"deep/group-opacity/{depth}", svg("<g opacity='.999'>" * depth + "<rect width='50' height='50' fill='red'/>" + "</g>" * depth), isolate=True)
    for depth in (100, 1000):
        case(f"deep/use/{depth}", svg("<defs><g id='u0'><rect width='50' height='50' fill='red'/></g>" + "".join(
            f"<g id='u{i}'><use href='#u{i - 1}'/></g>" for i in range(1, depth)) + f"</defs><use href='#u{depth - 1}'/>"), isolate=True)
        case(f"deep/clip/{depth}", svg("<clipPath id='c'><circle cx='50' cy='50' r='45'/></clipPath>" +
             "<g clip-path='url(#c)'>" * depth + "<rect width='80' height='80' fill='red'/>" + "</g>" * depth), isolate=True)
        step = 49.0 / depth
        case(f"deep/islands/{depth}", svg("<path fill-rule='evenodd' fill='#333' d='" + "".join(
            f"M{i * step:.6f} {i * step:.6f}H{100 - i * step:.6f}V{100 - i * step:.6f}H{i * step:.6f}Z" for i in range(depth)) + "'/>"), isolate=True)
    # Large documents (performance and memory).
    for name, paths, curves, spread in (("medium", 400, 24, 10), ("large", 2000, 40, 6), ("huge", 6000, 60, 4)):
        body = "".join(
            f"<path d='{blob(rng, rng.uniform(5, 195), rng.uniform(5, 195), rng.uniform(1, spread), curves)}' fill='#{rng.randrange(0xffffff):06x}'/>"
            for _ in range(paths))
        case(f"size/{name}", svg(body, "viewBox='0 0 200 200'"), 200.0)
    body = "".join(
        f"<path d='{blob(rng, rng.uniform(5, 195), rng.uniform(5, 195), rng.uniform(2, 12), 40)}' fill='none' "
        f"stroke='#{rng.randrange(0xffffff):06x}' stroke-width='0.6' stroke-linejoin='round'/>" for _ in range(400))
    case("size/strokes", svg(body, "viewBox='0 0 200 200'"), 200.0)
    body = "".join(
        f"<path d='{blob(rng, rng.uniform(20, 180), rng.uniform(20, 180), rng.uniform(5, 20), 12)}' "
        f"fill='#{rng.randrange(0xffffff):06x}' fill-opacity='.7'/>" for _ in range(40))
    case("size/alpha", svg(body, "viewBox='0 0 200 200'"), 200.0)


def flat(points):
    return [float(v) for p in (*points, points[0]) for v in p]


def generated_regions():
    rng = random.Random(7)
    project = lambda name, r, units: add(regions, {"op": "project", "regions": r, "units": number(units)}, None, name)
    canonical = lambda name, r: add(regions, {"op": "canonicalize", "regions": r}, None, name)
    box = lambda x0, y0, x1, y1: flat([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
    halves = [0.5, -0.5, 1.5, -1.5, 2.5, 0.49999999999999994, 0.5000000000000001, 4503599627370494.5]
    for i, h in enumerate(halves):
        project(f"half/{i}", [[box(-10.5 + min(h, 10), -7.5, h + 20 if h < 100 else h, 8.5)]], 1.0)
        project(f"half-scaled/{i}", [[box(h / 3, h / 7, h / 3 + 5, h / 7 + 5)]], 3.0)
    limit = 2.0 ** 52
    for i, v in enumerate((limit, math.nextafter(limit, 0), limit + 1, -limit, -limit - 1)):
        project(f"limit/{i}", [[box(0, 0, v, 10)]], 1.0)
        canonical(f"limit/{i}", [[flat([(0, 0), (v, 0), (v, 10)])]])
    for i, units in enumerate((0.0, -1.0, math.inf, math.nan, 1e-300, 1e300, 5e-324)):
        project(f"units/{i}", [[box(0, 0, 10, 10)]], units)
    project("bad/nan", [[[0.0, 0.0, "nan", 1.0, 1.0, 1.0]]], 1.0)
    canonical("bad/fraction", [[flat([(0, 0), (10.5, 0), (10, 10)])]])
    for name, value in {"none": [], "empty-region": [[], [box(0, 0, 4, 4)], []], "empty-ring": [[[]]],
                        "point": [[[1.0, 1.0]]], "segment": [[[0.0, 0.0, 5.0, 5.0]]], "zero-area": [[flat([(0, 0), (9, 0), (4, 0)])]],
                        "clockwise": [[flat([(0, 0), (0, 10), (10, 10), (10, 0)])]],
                        "hole": [[box(0, 0, 20, 20), flat([(5, 5), (5, 15), (15, 15), (15, 5)])]],
                        "contact": [[box(0, 0, 10, 10), box(10, 10, 20, 20)], [box(10, 0, 20, 10)]],
                        "one-cell": [[box(0, 0, 1, 40)], [box(1, 0, 2, 40)], [box(2, 0, 30, 40)]],
                        "repeat-points": [[[0.0, 0.0, 0.0, 0.0, 9.0, 0.0, 9.0, 0.0, 9.0, 9.0, 0.0, 0.0]]]}.items():
        project(f"shape/{name}", value, 1.0)
        project(f"shape/{name}/third", value, 1.0 / 3.0)
        canonical(f"shape/{name}", value)
    island = []
    for i in range(30):
        ring = [(i, i), (100 - i, i), (100 - i, 100 - i), (i, 100 - i)]
        island.append(flat(ring if i % 2 == 0 else ring[::-1]))
    project("shape/nested-islands", [island], 1.7)
    canonical("shape/nested-islands", [island])
    for i in range(40):
        scale = rng.choice((0.7, 3.3, 41.0, 1234.5, 1e6))
        value = []
        for _ in range(rng.randint(1, 9)):
            value.append([flat(star(rng, rng.uniform(0, 60), rng.uniform(0, 60), rng.randint(3, 24),
                                    rng.uniform(1, 12), rng.uniform(8, 30), rng.choice((0, 0.3))))
                          for _ in range(rng.randint(1, 3))])
        project(f"random/{i}", value, scale)
    # Adjacent strips whose shared edges are quantized independently.
    for i, units in enumerate((1.0, 2.3, 17.0)):
        xs = [k * 3.1 + 0.4 * math.sin(k * 1.7) for k in range(30)]
        edge = lambda k: [(xs[k] + 0.9 * math.sin(j * 0.83 + k), j * 2.0) for j in range(30)]
        project(f"strips/{i}", [[flat(edge(k) + edge(k + 1)[::-1])] for k in range(29)], units)
        tris = []
        for _ in range(12):
            a = rng.randrange(0, 50), rng.randrange(0, 50)
            tris.append([box(a[0], a[1], a[0] + rng.randrange(1, 20), a[1] + rng.randrange(1, 20))])
        canonical(f"boxes/{i}", tris)


def generated_holes():
    rng = random.Random(11)
    find = lambda name, rings, area, width: add(holes, {"rings": rings, "area": number(area), "width": number(width)}, None, name)
    box = lambda x0, y0, x1, y1: flat([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
    hole = lambda x0, y0, x1, y1: flat([(x0, y0), (x0, y1), (x1, y1), (x1, y0)])
    for i, side in enumerate((0.70710678, 0.7071, 0.70711, 0.5, 1.0, math.nextafter(0.5, 1), 0.50001, 0.49999)):
        rings = [box(0, 0, 10, 10), hole(3, 3, 3 + side, 3 + side)]
        for area, width in ((0.5, 0.1), (side * side, 0.0), (0.0, side / 2), (0.25, 0.25)):
            find(f"threshold/{i}/{area}/{width}", rings, area, width)
    for i, width in enumerate((0.1, 0.0999, 0.1001, 0.2)):
        find(f"slit/{i}", [box(0, 0, 20, 20), hole(2, 5, 18, 5 + width)], 0.0, 0.1)
    find("island/inside", [box(0, 0, 10, 10), hole(2, 2, 4, 4), box(2.5, 2.5, 3.5, 3.5)], 3.0, 0.0)
    find("island/touching", [box(0, 0, 10, 10), hole(2, 2, 4, 4), flat([(2, 2), (4, 2), (3, 3.3)])], 5.0, 0.0)
    find("island/touching-point", [box(0, 0, 10, 10), hole(2, 2, 4, 4), flat([(3, 2), (3.7, 3.1), (3, 4), (2.3, 3.1)])], 5.0, 0.0)
    find("enclosed-by-colors", [box(0, 0, 10, 1), box(0, 9, 10, 10), box(0, 0, 1, 10), box(9, 0, 10, 10)], 100.0, 0.0)
    find("none", [], 0.5, 0.1)
    find("degenerate", [[0.0, 0.0, 1.0, 1.0]], 0.5, 0.1)
    for i, (area, width) in enumerate(((-1, 0), (0, -1), (math.nan, 0), (0, math.inf), (0, 0))):
        find(f"settings/{i}", [box(0, 0, 10, 10), hole(3, 3, 4, 4)], area, width)
    for i, v in enumerate((1e14, 2e13, 1e10, 5e13)):
        find(f"range/{i}", [box(0, 0, v, 10)], 0.5, 0.1)
    find("range/nan", [[0.0, 0.0, "nan", 1.0, 1.0, 1.0]], 0.5, 0.1)
    for i in range(40):
        rings = [box(0, 0, 60, 60), hole(5, 5, 55, 55)] if i % 2 else []
        for _ in range(rng.randint(4, 30)):
            ring = star(rng, rng.uniform(5, 55), rng.uniform(5, 55), rng.randint(2, 9),
                        rng.uniform(1, 6), rng.uniform(5, 14), 0.4)
            rings.append(flat(ring))
        find(f"random/{i}", rings, rng.choice((0.5, 2.0, 10.0)), rng.choice((0.0, 0.1, 0.6)))


def output_size(kind, case):
    if kind != "analyze":
        return 0
    data = case["svg"].encode() if "svg" in case else base64.b64decode(case["svg_b64"])
    r = lumina_svg_core.analyze_svg_svg(data, float(case["width"]), float(case["tolerance"]), case["strokes"])
    return r.raw.coordinates.size + r.visible.coordinates.size + r.silhouette.coordinates.size


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
    path.write_bytes(gzip.compress(raw, 9, mtime=0))
    print(path, {k: len(v) for k, v in data.items()}, f"{len(raw)} -> {path.stat().st_size}")


def main():
    deterministic()
    collect_files()
    generated_svgs()
    generated_regions()
    generated_holes()
    collect_tests()
    small, medium, large, ids = {}, {}, {}, set()
    for kind, store in (("analyze", analyze), ("regions", regions), ("holes", holes)):
        small[kind], medium[kind], large[kind] = [], [], []
        counts = {}
        for value in store.values():
            origin = value["origin"]
            counts[origin] = counts.get(origin, 0) + 1
            value["id"] = f"{kind}:{origin}:{value['id'] or counts[origin]}"
            if value["id"] in ids:
                value["id"] += f"#{counts[origin]}"
            ids.add(value["id"])
            if len(json.dumps(value)) > SMALL_INPUT:
                large[kind].append(value)
            else:
                (medium if output_size(kind, value) > SMALL_OUTPUT else small)[kind].append(value)
    write(FIXTURES / "svg_core" / "cases.json.gz", small)
    write(LOCAL / "svg_core" / "medium" / "cases.json.gz", medium)
    write(LOCAL / "svg_core" / "large" / "cases.json.gz", large)


if __name__ == "__main__":  # Lumina tests start spawned child processes
    main()
