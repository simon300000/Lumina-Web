# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/svgelements and web/src/core/svg_arc_geometry.ts.

    tools/oracle/run.sh python tools/oracle/gen_svgelements.py

This compares new results with the committed files and never changes a committed file. It only writes files that
do not exist. Documents with text elements are no longer run, so their references are unverified: they were made
before the sandbox blocked fonts. The output counts them.

The results of sin, cos and similar functions differ in the last bit between math libraries. Some inputs, such as a
rotated arc whose radii are enlarged, amplify that bit. A case is listed in libm.json.gz if its reference changes by
more than 1e-12 (absolute and relative) when these results change by one unit in the last place. For these cases,
the file also has the results of the functions, so that the port can be tested with the same values.

Use it with another hash seed: ORACLE_ENV="PYTHONHASHSEED=1" tools/oracle/run.sh python ...

Encoding: None is null, a non-finite float is "nan", "inf" or "-inf", a Length is {"amount", "units"}, a point is
[x, y], and an exception is {"error": [type, text]}. A segment is
[type, relative, smooth, start, end, *controls or arc fields]. A cubic that replaces an arc has the type "c",
followed by "<" if it is the first and ">" if it is the last one of its arc.
"""
from __future__ import annotations

import gzip
import io
import json
import math
import random
import re
import sys
import types
import warnings
import zlib
from pathlib import Path as FilePath
from xml.etree.ElementTree import iterparse
from xml.sax.saxutils import quoteattr

import numpy as np
from scipy.special import ellipeinc
from svgelements import svgelements as S
from svgelements import (
    Arc, Circle, ClipPath, Close, Color, CubicBezier, Desc, Ellipse, Group, Image, Length, Line, Matrix, Move, Path,
    Pattern, Point, Polygon, Polyline, QuadraticBezier, Rect, Shape, SimpleLine, Subpath, SVG, SVGElement, Text,
    Title, Use, Viewbox,
)

from core import svg_arc_geometry
from core.svg_arc_geometry import parse_svg_document, parse_svg_path
from oracle_common import FIXTURES

warnings.simplefilter("ignore")
OUT = FIXTURES / "svgelements"
COMMON = FIXTURES / "common" / "svg"
NS = 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"'

# Remember which cubics replace an arc. Keeping them alive keeps their id() unique.
replaced: dict[int, str] = {}
kept: list[CubicBezier] = []
original_cubics = svg_arc_geometry._conditioned_arc_cubics


def recorded_cubics(*args):
    cubics = original_cubics(*args)
    for index, cubic in enumerate(cubics or ()):
        replaced[id(cubic)] = "c" + "<" * (index == 0) + ">" * (index == len(cubics) - 1)
        kept.append(cubic)
    return cubics


svg_arc_geometry._conditioned_arc_cubics = recorded_cubics


# Record or change the results of the functions whose last bit depends on the math library.
calls: dict[tuple, float] | None = None
disturbance = 0
# Every library gets these right.
EXACT = {0.0, 1.0} | {math.pi * k / 4 for k in range(1, 5)}


def library_function(name, function):
    def call(*args):
        result = function(*args)
        if disturbance and math.isfinite(result) and abs(result) not in EXACT:
            choice = zlib.crc32(repr((disturbance, name, *map(float, args))).encode()) % 3
            if choice:
                result = math.nextafter(result, math.inf if choice == 1 else -math.inf)
        if calls is not None:
            calls[(name, *map(float, args))] = float(result)
        return result
    return call


def numpy_function(name, function):
    call = library_function(name, lambda x: float(function(np.array([x]))[0]))

    def apply(values, *args, **kwargs):
        if (calls is None and not disturbance) or args or kwargs or getattr(values, "ndim", 0) != 1:
            return function(values, *args, **kwargs)
        return np.array([call(value) for value in values.tolist()])
    return apply


for function_name in ("sin", "cos", "tan", "acos", "atan", "atan2", "log"):
    setattr(S, function_name, library_function(function_name, getattr(math, function_name)))
svg_arc_geometry.math = types.SimpleNamespace(**{
    **vars(math),
    **{name: library_function(name, getattr(math, name)) for name in ("sin", "cos", "tan", "asin", "atan")},
})
np.sin = numpy_function("numpySin", np.sin)
np.cos = numpy_function("numpyCos", np.cos)


def num(value):
    if isinstance(value, Length):
        return {"amount": num(value.amount), "units": value.units}
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    value = float(value)
    return value if math.isfinite(value) else repr(value)


def attempt(function, *args):
    try:
        return function(*args)
    except Exception as error:  # noqa: BLE001 - every error is part of the reference data
        return {"error": [type(error).__name__, str(error)]}


def point(p):
    return None if p is None else [num(p.x), num(p.y)]


def segment(s):
    letter = {Move: "M", Line: "L", Close: "Z", QuadraticBezier: "Q", CubicBezier: "C", Arc: "A"}[type(s)]
    row = [replaced.get(id(s), letter), s.relative, s.smooth, point(s.start), point(s.end)]
    if letter == "Q":
        row.append(point(s.control))
    elif letter == "C":
        row += [point(s.control1), point(s.control2)]
    elif letter == "A":
        row += [point(s.center), point(s.prx), point(s.pry), num(s.sweep), attempt(lambda: num(s.get_start_t()))]
    return row


def segments(items):
    return [segment(s) for s in items]


def matrix(m):
    return [num(v) for v in (m.a, m.b, m.c, m.d, m.e, m.f)]


def viewbox(v):
    return None if v is None else [num(v.x), num(v.y), num(v.width), num(v.height), v.preserve_aspect_ratio]


def measures(shape, count=5):
    """length() and point() as the callers use them: with NumPy floats."""
    return {
        "length": attempt(lambda: num(shape.length())),
        "points": attempt(lambda: [point(shape.point(t)) for t in np.linspace(0, 1, count)]),
    }


def describe_path(path):
    positions = {id(s): index for index, s in enumerate(path)}
    subpaths = []
    for subpath in path.as_subpaths():
        single = Path(subpath)
        assert all(a is b for a, b in zip(single, subpath))
        subpaths.append({"segments": [positions[id(s)] for s in subpath.segments(False)], **measures(single)})
    return {
        "segments": segments(path),
        "segment_points": [attempt(lambda s=s: [point(s.point(t)) for t in (0.0, 0.3, 1.0)]) for s in path],
        "segment_lengths": [attempt(lambda s=s: num(s.length())) for s in path],
        "subpaths": subpaths,
        **measures(path),
    }


def sampled(path):
    """The types of all segments, and some of the segments of a long path."""
    rows = segments(path)
    step = max(1, len(rows) // 24)
    indices = [i for i in range(len(rows)) if i % step == 0 or len(rows[i][0]) > 1 or rows[i][0] not in "cC"]
    return {"types": "".join(row[0][0].upper() for row in rows), "segments": [[i, rows[i]] for i in indices]}


# --- Paths -----------------------------------------------------------------------------------------------------

PATHS = """
M0 0|M1 2L3 4|m1 2l3 4|m1 2 3 4 5 6|M1 2 3 4 5 6|M0,0 10,0 10,10z|M0 0h10v10H0V0|M0 0h1 2 3v1 2 3H1 2 3V1 2 3
M0 0H5 6 7V1 2 3z|M0 0V|M0 0v|M0 0H|M0 0h|M0 0H L1 1|M0 0H M 1 1 L 2 2|M0 0H z|h 5|H 5|v 5|V 5|L 5 5|l 5 5|z|Z|zz
M0 0zz|M0 0 L1 1 z z|M0 0L1 1zL5 5|M0 0L1 1zl5 5|M0 0 1 1zM5 5 6 6z|M0 0 1 1zm5 5 6 6z|M0 0L1|M0 0L|M 1|M|m z|M z
M0 0L1 1 2|M0 0 z 5|M0 0 C1 1 2 2 3 3|M0 0c1 1 2 2 3 3 4 4 5 5 6 6|M0 0C1 1 2 2|M0 0C1 1 2 2z|M0 0C1 1 z|M0 0C z
M5 6C1 1 2 2 z L 9 9|M5 6c1 1 2 2 z|M5 6c1 1 z|M5 6cz|C z|C z S 1 1 2 2|C z T 1 1|S z|Q z|T z|L z|l z|S 1 1 2 2|C z L 1 1
M0 0Q1 1 2 0|M0 0q1 1 2 0 1 1 2 0|M0 0Q1 1 z|M0 0Qz|M0 0Q1 1|M0 0T2 2 4 0|M0 0Q1 1 2 0T4 0 6 0t1 1|M0 0T z|M0 0t z
T 5 5 T 1 1|Q 1 1 2 2 T 3 3|C1 1 2 2 3 3 S 4 4 5 5|M0 0S1 1 2 0|M0 0C1 1 2 1 3 0S5 1 6 0s1 1 2 0 1 1 2 2|M0 0S1 1z|M0 0Sz
M0 0s1 1z|M0 0C1 1 2 1 3 0T5 5|M0 0Q1 1 2 2S3 3 4 4|M0 0A10 10 0 0 1 10 10|M0 0a10 10 0 0 1 10 10|M0 0a10,5 30 1,0 5,5
M0 0A10 5 30 1 1 5 5 10 5 30 0 0 20 20|M0 0a1 1 0 00.5.5|M0 0a1 1 0 01.5.5a1 1 0 11-.5.5|M0 0A1 1 0 0 1 10 10
M0 0A0 10 0 0 1 10 10|M0 0A10 0 0 0 1 10 10|M0 0A10 10 0 1 1 0 0|M0 0A-10 -10 0 0 1 10 10|M0 0A-10 5 0 0 1 10 10|A 1 1 0 0 1 5 5
M0 0A z|M0 0 a z|M0 0A10 z|M0 0a10 10 z|M0 0A10 10 z|M0 0A10 10 0 z|M0 0L5 5A10 10 z|M0 0L5 5A10 10 0 z|M0 0L5 5A10 10 0 1 1 z
M0 0L5 5a10 10 0 1 1 z|M0 0L5 5a10 10 0 1 z|M0 0A10 10 0 2 2 5 5|M0 0A10 10 0 2 2 5 5 6 7|M0 0a10 10 0 2 2 5 5
M0 0A1e-200 1e-200 0 0 1 5 5|M0 0A1e200 1e200 0 0 1 5 5|M0 0A1e999 5 0 0 1 5 5|M0 0A5 5 1e999 0 1 5 5|M0 0A5 5 1e999 0 1 0 0
M0 0A5 5 0 0 1 1e999 0|M0 0L1e999 0L5 5|M1e999 0L1e999 0|M1e308 1e308L-1e308 -1e308z|M1e308 1e308C-1e308 1 1 -1e308 1e308 0
M1e999 1 C 1 1 2 2 3 3|M0 0C 1e999 1 2 2 3 3|M0 0Q1e999 1 2 2|M0 0Q1e200 1 2 1e200|M0 0Q1e154 1 2 1e155
M0 0Q0 0 0 0|M0 0Q5 5 10 10|M0 0Q10 10 5 5|M0 0Q-5 -5 10 10|M0 0Q5 5 0 0|M1 1Q1 1 5 5|M1 1Q5 5 5 5|M0 0C0 0 0 0 0 0|M0 0C5 5 5 5 10 10
M0 0C10 10 -5 -5 5 5|M0 0C10 0 0 10 10 10|M0 0C10 0 0 0 10 10|M0 0 C 0 10 10 10 10 0 z C 1 2 3 4 5 6|M0 0L1 1z C 1 2 3 4 5 6
M0 0L1 1z A 5 3 0 0 1 5 5|M0 0L1 1z A 5 3 20 1 1 5 5|M0 0L1 1z A 5 5 0 0 1 5 5|M0 0L1 1z Q 5 3 9 0|M0 0L1 1z a 5 3 0 0 1 1e-13 0
M0 0 L1 1 M 5 5|M0 0 M 5 5 L 1 1|M0 0 M1 1 M2 2|M 0 0 L 1 1 M 5 5 z|M0 0L1 1L1 1.0000000000001L1 1.00000000001z
M0 0L1e-13 0z|M0 0L0 0z|M0 0L1-1.5.5.5-3e1+2e-1|M0 0L1,,2|M0 0L1 , 2|M0,0,L1,1,|,M0 0|  M0 0|x M0 0|M0 0 x L1 1|M0 0L1 1x
M0 0L1 1 2 2|M0 0L１ 1|M0 0\u000bL1 1|M0\t0\nL1\r1\u000c2 2|M.5.5.5.5|M5.5.5.5|M5. 5|M5.5. 5|M1e5e5 5|M--5 5|M+5-5|M+-5 5|M1E1 1E+1|M1e 5|M0 0R 5 5
MM0 0|M0 0LL1 1|M0 0hh5|M0 0aa|M0 0 5|M0 0l5 5z5 5|M0 0L 5 5 Zm 1 1 2 2|M0 0 1 1z 5 5||   |😀|M0 0😀|M0 0L1 1 L2 2
M1 1A5 5 0 0 0 1 1.0000000000001|M1 1A5 5 0 0 0 1 1.00000000001|M1 1A5 5 0 1 0 1 1.0000001|M0 0A5 5 0 0 1 10 0|M0 0A5 5 0 0 0 10 0
M0 0A5 5 0 1 1 10 0|M0 0A5 3 0 0 1 10 0|M0 0A5 3 90 0 1 6 0|M0 0A5 3 45 0 1 6 0|M0 0A50 30 45 0 1 6 0|M0 0A50 30 -720.5 1 0 6 0
M10 10 A1e13 1e13 0 0 1 12 10 L12 12 L10 12 Z|M10 10 A1e13 1e13 0 0 0 12 10 L12 12 L10 12 Z|M20 20 H24 V24 H20 Z
M-1 0 A1e13 1e13 0 0 0 1 0|M-1 0 A1e13 1e13 0 0 1 1 0|M-1 0 A1e13 1e13 0 1 0 1 0|M-1 0 A1e13 1e13 0 1 1 1 0
M-1 0 A1e13 1 0 0 0 1 0|M-1 0 A1e13 1 0 0 1 1 0|M-1 0 A1e13 1 0 1 0 1 0|M-1 0 A1e13 1 0 1 1 1 0
M0 0 A1e13 1e13 0 0 0 2 0 S4 2 5 1|M0 0 A1e13 1e13 0 0 0 2 0 T5 1|m1 1 a1e13 1e13 0 002 0 1e13 1e13 0 01 2 0
M-1e-13 0 A1 1 0 0 0 1e-13 0|M-1e-13 0 A1 1 0 0 1 1e-13 0|M-1e-13 0 A1 1 0 1 0 1e-13 0|M-1e-13 0 A1 1 0 1 1 1e-13 0
M0 -1 A1e13 1e6 0 0 1 0 1|M0 -1 A1e13 1e6 0 0 0 0 1|M0.60181502315204827 -0.79863551004729283 A1e13 1e6 37 0 0 -0.60181502315204827 0.79863551004729283
M0.60181502315204827 -0.79863551004729283 A1e13 1e6 37 0 1 -0.60181502315204827 0.79863551004729283
M-1 0 A1000000.0 1000000.0 0 1 1 1 0|M-1 0 A1e100 1e100 0 1 1 1 0|M0 0A1e13 1e13 0 0 0 2 0L2 2Z L|M0 0 A10 10 z A 1e13 1e13 0 0 1 2 0
M0 0 A1e13 1e13 0 0 1 2 0 A 10 10 z|M0 0A1e8 1e8 0 0 1 1 0A5 5 0 0 1 9 9|M0 0A1e8 1e8 33 1 0 1 0z|M0 0A1e-160 1e-160 0 0 1 1 1
M0 0A1e160 1e160 0 0 1 1 1|M0 0A1e154 1e154 0 1 1 1 1|M0 0A1e154 1e10 0 0 1 1 1|M0 0 A 1e16 1e16 0 0 1 1e-3 0|M0 0A100 100 0 0 1 1e-9 0
M0 0A100 100 0 1 1 1e-9 0|M0 0A100 100 0 0 1 1e-13 0|M0 0A100 100 0 1 1 1e-13 0|M0 0A1e5 1e5 0 1 1 1e-6 1e-6
""".replace("\n", "|").strip("|").split("|")


def random_number(rng, low=-100.0, high=100.0):
    style = rng.random()
    value = rng.uniform(low, high)
    if style < 0.35:
        return str(round(value))
    if style < 0.8:
        return f"{value:.{rng.randint(1, 5)}f}"
    if style < 0.9:
        return f"{value:.3f}".replace("0.", ".", 1) if abs(value) < 1 else f"{value:.15g}"
    return f"{value / 1000:.4e}"


def random_path(rng, damaged=False, arcs=True, smallest=1):
    parts = [f"{rng.choice('Mm')}{random_number(rng)} {random_number(rng)}"]
    for _ in range(rng.randint(smallest, 9)):
        command = rng.choice("MmLlLlHhVvCcCcSsQqTtZz" + ("AaAa" if arcs else ""))
        values = []
        for _ in range(rng.choice([1, 1, 1, 2, 3])):
            if command in "Aa":
                radius = rng.choice([(1, 50), (60, 200), (0, 1), (1e3, 1e5)])
                rx = random_number(rng, *radius)
                values += [
                    rx, rx if rng.random() < 0.5 else random_number(rng, *radius),
                    rng.choice(["0", "0", "0", "90", "45", "-30", random_number(rng, -400, 400)]),
                    rng.choice("01"), rng.choice("01"),
                ]
            count = {"H": 1, "V": 1, "C": 6, "S": 4, "Q": 4, "Z": 0}.get(command.upper(), 2)
            values += [random_number(rng) for _ in range(count)]
        parts.append(command + rng.choice([" ", ",", ", "]).join(values))
    text = rng.choice(["", " ", "\n"]).join(parts)
    if damaged:
        for _ in range(rng.randint(1, 3)):
            index = rng.randrange(len(text) + 1)
            kind = rng.random()
            if kind < 0.4:
                text = text[:index] + text[index + rng.randint(1, 6):]
            elif kind < 0.8:
                text = text[:index] + rng.choice("zZMLhvaACQtS.-e 01x,") + text[index:]
            else:
                text = text[:index]
    return text


def path_inputs():
    rng = random.Random(1001)
    texts = [(text, True) for text in PATHS]
    texts += [(random_path(rng), index % 4 == 0) for index in range(420)]
    return texts + [(random_path(rng, damaged=True), False) for _ in range(420)]


def path_case(text, detailed):
    def parse():
        path = Path(text)
        return describe_path(path) if detailed else {"segments": segments(path)}

    def conditioned(tolerance):
        path = parse_svg_path(text, tolerance)
        return None if type(path) is Path else sampled(path)

    tolerances = (0.02, 1e-5, 1e-9) if detailed else (0.002,)
    return {"d": text, "result": attempt(parse),
            "conditioned": [[tolerance, attempt(conditioned, tolerance)] for tolerance in tolerances]}


def path_cases():
    return [path_case(*args) for args in path_inputs()]


# --- Values ----------------------------------------------------------------------------------------------------

LENGTHS = [
    "5", "5.5", "-5", "+5", ".5", "5.", "1e2", "1e-7", "1e999", "-1e999", "0", "-0", "", " ", "foo", "auto", "nan", "inf",
    "5px", "5pt", "5pc", "5mm", "5cm", "5in", "5em", "5ex", "5rem", "5Q", "5q", "5ch", "5vw", "5vh", "5vmin", "5vmax",
    "5%", "0%", "-10%", "100%", "150.25%", "5 px", "px5", "a5b6c", "5PX", "5e", "5e3em", "5e3", "1.2.3", "--5", "5,6",
    "5%%", "5px%", "1234567890123456789", "0.1234567890123456789mm", "0em", "0mm", "５px", "5µ", "1e-13em", "1e300cm",
]
LENGTH_OPTIONS = [
    {},
    {"ppi": 96, "relative_length": 200.0},
    {"ppi": 96.0, "relative_length": 1000, "font_size": 16.0, "font_height": 12.0},
    {"ppi": 72.0, "relative_length": "5em"},
    {"ppi": 72.0, "relative_length": "50%"},
    {"ppi": 72.0, "relative_length": "0em", "viewbox": "0 0 30 40"},
    {"viewbox": "0 0 30.5 40.25"},
    {"viewbox": "0 0 30.5"},
    {"viewbox": ""},
]


def length_cases():
    cases = []
    for text in LENGTHS:
        values = []
        for options in LENGTH_OPTIONS:
            def value():
                arguments = dict(options)
                if isinstance(arguments.get("relative_length"), str):
                    arguments["relative_length"] = Length(arguments["relative_length"])
                if "viewbox" in arguments:
                    arguments["viewbox"] = Viewbox(arguments["viewbox"])
                return num(Length(text).value(**arguments))
            values.append(attempt(value))
        length = Length(text)
        cases.append({
            "text": text, "length": num(length), "values": values, "str": str(length), "format": Length.str(length),
            "again": num(Length(length)), "float": num(float(length)),
        })
    return {"options": LENGTH_OPTIONS, "cases": cases}


def operand(value):
    return Length(value) if isinstance(value, str) else value


OPERATIONS = {
    "add": lambda a, b: a + b, "sub": lambda a, b: a - b, "mul": lambda a, b: a * b, "div": lambda a, b: a / b,
    "lt": lambda a, b: a < b, "gt": lambda a, b: a > b, "le": lambda a, b: a <= b, "eq": lambda a, b: a == b,
    "min": lambda a, b: min(a, b), "max": lambda a, b: max(a, b),
    "neg": lambda a, b: -a, "abs": lambda a, b: abs(a), "float": lambda a, b: float(a), "sqrt": lambda a, b: math.sqrt(a),
}


def operation_cases():
    operands = [
        0.0, 2.5, -3.0, math.inf, math.nan, None, "0em", "5em", "2em", "3ex", "0%", "50%", "20%", "4px", "4", "4pt", "4pc",
        "4mm", "4cm", "4in", "-1in", "0in", "0px", "1e-13in",
    ]
    rows = []
    for a in operands:
        for b in operands:
            results = {}
            for name, function in OPERATIONS.items():
                if name in ("neg", "abs", "float", "sqrt") and b != 0.0:
                    continue
                results[name] = attempt(lambda: num(function(operand(a), operand(b))))
            rows.append([num(a), num(b), results])
    return rows


COLOR_WORDS = """
none None NONE transparent currentColor currentcolor inherit red Red RED aliceblue grey gray lightgoldenrodyellow
rebeccapurple url(#a) #fff #FFF #abcd #abcde #abcdef #abcdef0 #abcdef01 #abcdef012 ##fff fff abc 123 1234 12345 123456
1234567 12345678 123456789 12345678901234567890123 -1 -5 -300 +7 1_000 1__0 １２３ ９ 0x10 1.5 1e3 #ff #ggg beef
constructor toString __proto__ hasOwnProperty
""".split()
COLORS = [
    *COLOR_WORDS, "", " ", " red", "red ", "light blue", "Light Blue", "r e d", "red;", "#fff ", " #fff", "#fff\n", "#12345\n",
    "#1234567\n", "#12345678\n", "#123\n\n", "9" * 4299, "9" * 4301, "-" + "9" * 4301, "9" * 4301 + "x", "٣" * 4301,
    "rgb(1,2,3)", "rgb( 1 , 2 , 3 )", "rgb(1 2 3)", "rgb(1,2,3,0.5)", "rgba(1,2,3,.25)", "rgba(1,2,3,0.5)x", " rgb(1,2,3)",
    "RGB(1,2,3)", "rgb(1.5,2,3)", "rgb(1e2,2,3)", "rgb(300,-5,+20)", "rgb(1,2)", "rgb(1,2,3", "rgb(1,2,3,)", "rgb(1,2,3,-1)",
    "rgb(1,2,3,7)", "rgb(1,2,3,1e999)", "rgb(1,2,3,-1e999)", "rgb(1,2,3,50%)", "rgb(99999999999999999999,0,0)",
    f"rgb({'9' * 4301},0,0)", "rgb(10%,20%,30%)", "rgb(10%,20.5%,130%,0.3)", "rgb(50%,-5%,0%)", "rgb(1e999%,0%,0%)",
    "rgb(10%,20,30%)", "rgba( 10% , 20% , 30% , .1 )", "hsl(120,50%,50%)", "hsla(120,50%,50%,.3)", "hsl(-30,100%,25%)",
    "hsl(400,120%,-5%)", "hsl(0,0%,50%)", "hsl(0,-10%,33.3%)", "hsl(1e999,50%,50%)", "hsl(-1e999,50%,30%)",
    "hsl(1e999,0%,50%)", "hsl(120deg,50%,50%)", "hsl(240,100%,50%,1e999)", "rgb (1,2,3)", "rgb( 1,2,3)",
    "rgb(\u001c1,2,3)", "rgb(﻿1,2,3)", "REİD", "KHAKI", "0", "00", "007", "1 2 3", "255", "65535", "16777215",
    "4294967295", "4294967296", "9007199254740993", "-4294967296",
]


def color_cases():
    rng = random.Random(1002)
    names = [line.split('"')[1] for line in FilePath(S.__file__).read_text("latin-1").splitlines()
             if line.startswith('        if v == "')]
    texts = COLORS + sorted(set(names))
    for _ in range(500):
        channels = [random_number(rng, -20, 300) for _ in range(3)]
        percents = [random_number(rng, -10, 120) + "%" for _ in range(3)]
        alpha = rng.choice(["", f",{random_number(rng, -0.2, 1.3)}"])
        texts.append(rng.choice([
            f"rgb({','.join(str(round(float(c))) for c in channels)}{alpha})",
            f"rgba({', '.join(channels)}{alpha})",
            f"rgb({','.join(percents)}{alpha})",
            f"hsl({random_number(rng, -400, 800)},{percents[1]},{percents[2]}{alpha})",
            "#" + "".join(rng.choice("0123456789abcdefABCDEF") for _ in range(rng.randint(2, 9))),
        ]))

    def describe(text):
        color = Color(text)
        result = {"value": None if color.value is None else str(color.value),
                  "rgba": [color.red, color.green, color.blue, color.alpha]}
        assert Color(color).value == color.value
        result["opacity"] = []
        for opacity in (0.0, 0.5, 1.0, -2.0, 3.0, 1 / 510, math.inf, math.nan):
            def change():
                changed = Color(text)
                changed.opacity = opacity
                return str(changed.value)
            result["opacity"].append([num(opacity), attempt(change)])
        return result

    return [{"text": text, "result": attempt(describe, text)} for text in texts]


TRANSFORMS = """
matrix(1,2,3,4,5,6)|matrix(1 2 3 4 5 6)|matrix(1-2-3-4-5-6)|matrix(1)|matrix(1,2)|matrix(1,2,3,4,5)|matrix(1,2,3,4,5,6,7)
matrix(foo)|matrix()|matrix(1,2,3,4,5px,6)|matrix(1e999,0,0,1,0,0)|matrix(1e200,1e200,1e200,1e200,1e200,1e200) scale(1e200)
translate(5)|translate(5,6)|translate(5px 6pt)|translate(5em,3)|translate(foo)|translate()|translate(1,2,3)|translate(50%)
translate(50%, 10%) rotate(45) translate(50%)|translate(1in, 2cm)|translate(1in) translate(2cm)|translate(1in) translate(2)
translate(5em) translate(3cm)|translate(5em) translate(3)|translate(5em) scale(2) translate(2em,1px)|translate(0em) translate(3)
translate(5em) matrix(1,0,0,1,0,0)|scale(2) translate(5em)|translate(5deg)|translate(5grad,6turn)|translate(5vw,6vh)
translatex(5)|translateX(5mm)|translateY(5)|translatex(foo)|translatey(foo)|translateX(5,6)|TRANSLATE(5,6)|Scale(2)
scale(2)|scale(2,3)|scale(2,3,4)|scale(2,3,4,5)|scale(2,3,4,5,6)|scale(foo)|scale(5%)|scale(2px)|scale(-1,1)|scale(0)|scale(0,0,5,5)
scalex(2)|scaleX(foo)|scaleY(2)|scaley(2px)|scalex(2,3)|rotate(30)|rotate(30deg)|rotate(0.5rad)|rotate(50grad)|rotate(.25turn)
rotate(25%)|rotate(5px)|rotate(foo)|rotate()|rotate(10,5)|rotate(10,5,6)|rotate(10,5%,3)|rotate(10,5%)|rotate(10 0 0)|rotate(10,0,5)
rotate(10,1in,1in)|rotate(1e999)|rotate(1e999,5,5)|rotate(10,5em,0)|rotate(10,0em,0em)|rotate(90)|rotate(180)|rotate(-90, 3 4)
skewx(10)|skewX(10,5)|skewX(10,5,6)|skewX(foo)|skewX(90)|skewy(10)|skewY(10,5)|skewY(10,5,6)|skewY(1e999)|skewx(1e999)
skew(5)|skew(1,2)|skew(1,2,3)|skew(1,2,3,4)|skew(foo)|skew(1,foo)|skew(1px)|skew(1,2px)|skew(1deg 2rad 3 4px)
foo(1)|foo-scale(2)|scale (2)|scale  \n (2)|scale(2|scale 2|scale(2))|scale((2)|scale(2) , translate(3)|scale(2)translate(3)
translate(1,2)rotate(3)scale(4)skewX(5)skewY(6)matrix(1,0,0,1,7,8)|none||  |scale(1e200) scale(1e200)|translate(1e999)
translate(1e999) scale(2)|scale(1e999) translate(5)|translate(1 2) scale(1e999 1e999)|translate( 5, 6)|translate(1e-320)
translate(5cm, 5em)|translate(5cx)|translate(5q)|translate(5rem,5ch)|translate(5vmin,5vmax)|rotate(45) translate(5%)
translate(5%) translate(5%)|translate(-5%) scale(-1 1)|scale(2) translate(5%, 5mm) scale(3)|translate(5 %)|rotate(5 deg)|rotate(1_0)
""".replace("\n", "|").split("|")
RENDER_OPTIONS = [
    {"ppi": 96.0, "width": 200.0, "height": 100.0},
    {"ppi": 96.0, "width": None, "height": None},
    {"ppi": 96.0, "width": "5em", "height": 50.0},
]


def random_transform(rng, units=False):
    names = ["matrix", "translate", "scale", "rotate", "skewX", "skewY", "translateX", "scaleY", "skew"]
    parts = []
    for _ in range(rng.randint(1, 4)):
        name = rng.choice(names[:3] if rng.random() < 0.5 else names)
        count = {"matrix": 6, "translate": rng.choice([1, 2]), "scale": rng.choice([1, 2]), "rotate": rng.choice([1, 3]),
                 "skew": 2}.get(name, 1)
        if rng.random() < 0.03:
            count = rng.randint(0, 7)
        values = [random_number(rng, -3, 3) if name in ("matrix", "scale", "scaleY") else random_number(rng, -60, 60)
                  for _ in range(count)]
        if units and name.startswith("translate") and rng.random() < 0.3:
            values = [value + rng.choice(["px", "%", "mm", "em"]) for value in values]
        parts.append(f"{name}({rng.choice([',', ' ', ', ']).join(values)})")
    return rng.choice([" ", "", ","]).join(parts)


def render_arguments(options):
    return {key: Length(value) if isinstance(value, str) else value for key, value in options.items()}


def transform_inputs():
    rng = random.Random(1003)
    return [(text,) for text in TRANSFORMS + [random_transform(rng, units=index % 3 == 0) for index in range(400)]]


def transform_case(text):
    def rendered(options):
        m = Matrix(text)
        m.render(**render_arguments(options))
        return matrix(m)

    def describe():
        m = Matrix(text)
        copy = Matrix(m)
        return {
            "matrix": matrix(m), "copy": matrix(copy), "identity": m.is_identity(), "determinant": num(m.determinant),
            "rendered": [attempt(rendered, options) for options in RENDER_OPTIONS],
            "product": attempt(lambda: matrix(Matrix(text) * Matrix("matrix(1.5 0.25 -0.75 2 3 4)"))),
            "point": attempt(lambda: point(Point(3.25, -1.5) * m)),
        }

    return {"text": text, "result": attempt(describe)}


def transform_cases():
    return {"options": RENDER_OPTIONS, "cases": [transform_case(*args) for args in transform_inputs()]}


def viewbox_cases():
    rng = random.Random(1004)
    boxes = ["0 0 100 50", "10,20,30,40", "0 0 0 10", "0 0 10 0", "0 0 100", "", "foo", "0 0 -10 10", "1e999 0 5 5",
             "0 0 1e999 5", "-5-5 10 10", "0 0 100 50 7"]
    ratios = [None, "", "none", "xMidYMid", "xMinYMin meet", "xMaxYMax slice", "xMidYMid  slice", " slice", "none slice",
              "xminymax", "foo bar", "xMaxYMid meet extra", "XMIDYMID slice"]
    frames = [[0.0, 0.0, 100.0, 50.0], [1.0, 2.0, 300.0, 70.0], ["1em", 0.0, 10.0, 10.0], [0.0, 0.0, "5em", "5em"],
              [0.0, 0.0, "5em", 10.0], [0.0, 0.0, 0.0, 10.0], [0.0, 0.0, None, 5.0], ["0em", "3em", 100.0, 50.0]]
    cases = []
    for box in boxes:
        for ratio in ratios:
            for frame in frames if box == boxes[0] else frames[:2]:
                cases.append([box, ratio, frame])
    for _ in range(150):
        cases.append([" ".join(random_number(rng) for _ in range(4)), rng.choice(ratios),
                      [float(random_number(rng)) for _ in range(4)]])
    results = []
    for box, ratio, frame in cases:
        def transform():
            element = Rect(0, 0, 1, 1)
            element.x, element.y, element.width, element.height = map(operand, frame)
            return Viewbox(box, ratio).transform(element)
        results.append([box, ratio, frame, viewbox(Viewbox(box, ratio)), attempt(transform)])
    return results


def number_cases():
    rng = random.Random(1005)
    special = [0.0, -0.0, 1.0, 5e-324, 2.2e-308, 1e-310, 1e-160, 1e160, 1.7e308, math.inf, -math.inf, math.nan]
    pairs = [(x, y) for x in special for y in special]
    pairs += [(rng.uniform(-100, 100), rng.uniform(-100, 100)) for _ in range(1500)]
    pairs += [(math.ldexp(rng.random(), rng.randint(-1074, 1023)), math.ldexp(rng.random(), rng.randint(-1074, 1023)))
              for _ in range(200)]
    pairs += [(v, v * rng.uniform(0.9, 1.1)) for v in (math.ldexp(rng.random(), rng.randint(-1060, 1020))
                                                        for _ in range(300))]
    ellipse = [(phi, m) for phi in (0.0, 1e-160, 1e-4, 0.1, 0.5, 1.2, 1.5, 1.5707, math.pi / 2, 1.58, 3.0, math.pi, 10.0, -2.0,
                                    -0.1, math.inf, math.nan)
               for m in (0.0, 1e-9, 0.3, 0.9, 0.999999, 1.0, 1.1, -1e-9, -0.5, -3.0, -1e4, -1e8, -1e210, -math.inf)]
    ellipse += [(rng.uniform(-8, 8), 1 - rng.uniform(0, 3) ** 2) for _ in range(500)]
    return {
        "hypot": [[num(x), num(y), num(math.hypot(x, y))] for x, y in pairs],
        "ellipeinc": [[num(phi), num(m), num(ellipeinc(phi, m))] for phi, m in ellipse],
    }


# --- Shapes ----------------------------------------------------------------------------------------------------

COMMON_FIELDS = ["transform", "apply", "stroke", "fill", "stroke_width"]
BOX_FIELDS = ["x", "y", "width", "height"]
FIELDS = {
    Path: COMMON_FIELDS,
    Rect: [*COMMON_FIELDS, *BOX_FIELDS, "rx", "ry"],
    Circle: [*COMMON_FIELDS, "cx", "cy", "rx", "ry"],
    Ellipse: [*COMMON_FIELDS, "cx", "cy", "rx", "ry"],
    SimpleLine: [*COMMON_FIELDS, "x1", "y1", "x2", "y2"],
    Polyline: [*COMMON_FIELDS, "points"],
    Polygon: [*COMMON_FIELDS, "points"],
    Group: ["transform", "apply"],
    SVG: ["transform", "apply", *BOX_FIELDS, "viewbox"],
    Use: ["transform", "apply", *BOX_FIELDS],
    ClipPath: ["unit_type"],
    Pattern: [*BOX_FIELDS, "viewbox", "preserve_aspect_ratio", "href", "pattern_content_units", "pattern_transform",
              "pattern_units"],
    Text: [*COMMON_FIELDS, "text", *BOX_FIELDS, "dx", "dy", "anchor", "font_style", "font_variant", "font_weight",
           "font_stretch", "font_size", "line_height", "font_family", "path"],
    Image: [*COMMON_FIELDS, *BOX_FIELDS, "url", "data", "media_type", "viewbox", "preserve_aspect_ratio", "image",
            "image_width", "image_height"],
    Desc: ["desc"],
    Title: ["title"],
    SVGElement: [],
}


def field(value):
    if isinstance(value, Matrix):
        return matrix(value)
    if isinstance(value, Viewbox):
        return viewbox(value)
    if isinstance(value, Color):
        return "none" if value.value is None else str(value.value)
    if isinstance(value, bytes):
        return list(value)
    if isinstance(value, list):
        return [point(v) if isinstance(v, Point) else v for v in value]
    if type(value) is int and abs(value) > 2**53:
        return str(value)
    return num(value)


def fields(element):
    return {name: field(getattr(element, name)) for name in FIELDS[type(element)]}


ATTRIBUTES = {
    Rect: ["x", "y", "width", "height", "rx", "ry"],
    Circle: ["cx", "cy", "r", "rx", "ry"],
    Ellipse: ["cx", "cy", "rx", "ry", "r"],
    SimpleLine: ["x1", "y1", "x2", "y2"],
}
SHAPES = [
    (Rect, {}), (Rect, {"width": "0", "height": "5"}), (Rect, {"x": "1", "y": "2", "width": "30", "height": "20"}),
    (Rect, {"width": "30", "height": "20", "rx": "5"}), (Rect, {"width": "30", "height": "20", "ry": "15"}),
    (Rect, {"width": "30", "height": "20", "rx": "50%"}), (Rect, {"width": "30", "height": "20", "rx": "-5"}),
    (Rect, {"width": "-30", "height": "20", "rx": "-5", "ry": "3"}), (Rect, {"width": "2em", "height": "3em"}),
    (Rect, {"width": "2em", "height": "3em", "x": "1"}), (Rect, {"width": "2em", "height": "3em", "rx": "1em"}),
    (Rect, {"width": "2em", "height": "3em", "rx": "1"}), (Rect, {"width": "1in", "height": "2cm", "rx": "1mm"}),
    (Rect, {"width": "100%", "height": "50%", "rx": "10%", "ry": "5%"}), (Rect, {"d": "M0 0L1 1", "width": "5", "height": "5"}),
    (Rect, {"d": "M0 0L", "width": "5", "height": "5"}), (Rect, {"width": "5", "height": "5", "apply": ""}),
    (Rect, {"width": "10", "height": "10", "rx": "1e999"}), (Rect, {"width": "1e999", "height": "10", "rx": "2"}),
    (Rect, {"width": "10", "height": "10", "transform": "translate(5em)"}),
    (Rect, {"width": "10", "height": "10", "transform": "translate(5em) scale(2)", "x": "3"}),
    (Rect, {"width": "0em", "height": "10"}), (Rect, {"x": "5em", "y": "5em", "width": "5em", "height": "5em", "rx": "1em"}),
    (Circle, {}), (Circle, {"r": "5"}), (Circle, {"r": "0"}), (Circle, {"r": "-5"}), (Circle, {"r": "2em"}),
    (Circle, {"r": "2em", "cx": "1em"}), (Circle, {"r": "5", "center": "3,4"}), (Circle, {"r": "5", "center": "foo"}),
    (Circle, {"r": "10%"}), (Circle, {"rx": "5"}), (Circle, {"cx": "1cm", "cy": "1in", "r": "1mm"}),
    (Circle, {"r": "5", "apply": "", "transform": "scale(2)"}), (Circle, {"r": "0", "transform": "scale(2)"}),
    (Circle, {"r": "5", "d": "M0 0L1 1z"}), (Circle, {"r": "1e999"}), (Circle, {"r": "5", "transform": "scale(0)"}),
    (Ellipse, {}), (Ellipse, {"rx": "5", "ry": "3"}), (Ellipse, {"rx": "5"}), (Ellipse, {"rx": "0", "ry": "3"}),
    (Ellipse, {"rx": "5", "ry": "3", "transform": "scale(-1,1)"}), (Ellipse, {"rx": "5", "ry": "3", "transform": "scale(1,-2)"}),
    (Ellipse, {"rx": "5", "ry": "3", "transform": "rotate(30) translate(5,6)"}),
    (SimpleLine, {}), (SimpleLine, {"x1": "1", "y1": "2", "x2": "3", "y2": "4"}), (SimpleLine, {"x2": "50%", "y2": "1in"}),
    (SimpleLine, {"x2": "5em"}), (SimpleLine, {"x2": "5em", "transform": "translate(1,2)"}),
    (Polyline, {}), (Polyline, {"points": ""}), (Polyline, {"points": "1"}), (Polyline, {"points": "1 2 3"}),
    (Polyline, {"points": "1,2 3,4 5,6"}), (Polyline, {"points": "1-2-3-4"}), (Polyline, {"points": "1e999,2 3,4"}),
    (Polyline, {"points": "1px 2px 3px 4px"}), (Polyline, {"points": "1.5.5 2 3, 4 ,5"}), (Polygon, {"points": "1,2"}),
    (Polygon, {"points": "0,0 10,0 10,10", "transform": "matrix(1 2 3 4 5 6)"}), (Polygon, {"points": "foo"}),
    (Polygon, {"points": "0,0 10,0 10,10", "d": "M5 5"}), (Path, {"d": "M0 0L5 5z"}), (Path, {"d": "M0 0L5 5z", "pathd_loaded": ""}),
    (Path, {"d": "M0 0L5 5z", "pathd_loaded": "x"}), (Path, {"d": ""}), (Path, {}), (Path, {"d": "M0 0L1"}),
    (Path, {"d": "M0 0A5 3 30 0 1 9 9C1 2 3 4 5 6Q7 8 9 1T5 5", "transform": "scale(-2,1) translate(5,6)"}),
    (Path, {"d": "M0 0L0 5", "transform": "translate(5em)"}), (Path, {"d": "M0 0L1 5", "transform": "translate(5em)"}),
    (Path, {"d": "M0 0C0 1 0 2 0 3", "transform": "translate(5em)"}), (Path, {"d": "M0 0Q0 1 0 2", "transform": "translate(5em)"}),
    (Path, {"d": "M0 0H", "transform": "scale(2)"}), (Path, {"d": "M0 0L5 5", "transform": "translate(5%, 10mm)"}),
]
PAINT = [
    {"fill": "red"}, {"stroke": "blue", "stroke-width": "3"}, {"fill": "#123", "fill-opacity": "0.5"},
    {"fill": "rgb(1.5,2,3)"}, {"fill": "none", "fill-opacity": "0.5"}, {"fill": "red", "fill-opacity": "50%"},
    {"fill": "red", "fill-opacity": "nan"}, {"fill": "red", "fill-opacity": "inf"}, {"fill_opacity": "0.2", "fill": "red"},
    {"stroke": "green", "stroke-opacity": "-1", "stroke_opacity": "1"}, {"stroke-width": "2em"}, {"stroke-width": "10%"},
    {"stroke-width": "1mm", "vector-effect": "non-scaling-stroke"}, {"stroke_width": "5"}, {"stroke-width": "foo"},
    {"stroke-width": "3", "vector-effect": "non-scaling-stroke", "viewport_transform": "scale(3)"},
    {"stroke-width": "3", "vector-effect": "non-scaling-stroke", "viewport_transform": "scale(5%)"},
    {"stroke-width": "1e999"}, {"fill": "12345678901234567890"}, {"fill": "url(#a)", "id": "x"}, {"stroke": "rgb(1e999%,0%,0%)"},
]


def random_length(rng):
    return random_number(rng, -20, 100) + rng.choice([""] * 8 + ["px", "%", "mm", "in", "pt"])


def describe_shape(kind, attributes, options):
    def create():
        return kind({**attributes})

    def rendered():
        shape = create()
        shape.render(**render_arguments(options))
        return shape

    def converted():
        path = Path(rendered())
        return {**describe_path(path), **fields(path), "transformed": attempt(lambda: segments(path.segments()))}

    def reified():
        shape = rendered()
        shape.reify()
        path = Path(shape)
        return {
            **fields(shape), "segments": segments(shape.segments(False)), "transformed": segments(shape.segments()),
            "path": segments(path), **measures(shape, 3),
        }

    def inspected(shape):
        return {
            **fields(shape),
            "degenerate": attempt(shape.is_degenerate),
            "segments": attempt(lambda: segments(shape.segments(False))),
            "transformed": attempt(lambda: segments(shape.segments())),
        }

    return {
        "created": attempt(lambda: inspected(create())),
        "rendered": attempt(lambda: inspected(rendered())),
        "converted": attempt(converted),
        "reified": attempt(reified),
    }


def shape_inputs():
    rng = random.Random(1006)
    cases = [(kind, attributes, index % 2) for index, (kind, attributes) in enumerate(SHAPES)]
    cases += [(Rect, {"width": "10", "height": "10", "rx": "2", "transform": "matrix(2 0 0 3 4 5)", **paint}, index % 2)
              for index, paint in enumerate(PAINT)]
    cases += [(Path, {"d": "M0 0h5v5z", "transform": "scale(-2)", **paint}, 0) for paint in PAINT]
    for index in range(150):
        kind = rng.choice([Rect, Rect, Circle, Ellipse, SimpleLine, Polygon, Polyline, Path])
        attributes = {name: random_length(rng) for name in ATTRIBUTES.get(kind, ()) if rng.random() < 0.8}
        if kind in (Polygon, Polyline):
            attributes["points"] = " ".join(random_number(rng) for _ in range(rng.randint(2, 9)))
        if kind is Path:
            attributes["d"] = random_path(rng)
        if rng.random() < 0.7:
            attributes["transform"] = random_transform(rng, units=True)
        attributes.update(rng.choice([{}, {}, rng.choice(PAINT)]))
        cases.append((kind, attributes, rng.choice([0, 0, 0, 1, 2])))
    return cases


def shape_case(kind, attributes, option):
    return {"type": kind.__name__, "attributes": attributes, "options": option,
            "result": describe_shape(kind, attributes, RENDER_OPTIONS[option])}


def shape_cases():
    return {"options": RENDER_OPTIONS, "cases": [shape_case(*args) for args in shape_inputs()]}


def constructor_cases():
    """Every way to create a Path."""
    def line(*coordinates):
        return Line(coordinates[:2], coordinates[2:])

    loose = lambda: [Move(None, (1, 1)), line(2, 2, 3, 3), Close(None, None), Line(None, (5, 5)), Close((9, 9), (8, 8))]
    cases = {
        "empty": lambda: Path(),
        "none": lambda: Path(None),
        "string": lambda: Path("M0 0L1 1"),
        "segment": lambda: Path(line(1, 2, 3, 4)),
        "segments": lambda: Path(line(0, 0, 1, 1), line(5, 5, 6, 6)),
        "list": lambda: Path([line(0, 0, 1, 1), line(5, 5, 6, 6)]),
        "loose list": lambda: Path(loose()),
        "loose segments": lambda: Path(*loose()),
        "not segments": lambda: Path(line(0, 0, 1, 1), "M0 0"),
        "two strings": lambda: Path("M0 0", "L1 1"),
        "shape and segment": lambda: Path(Rect({"width": "5"}), line(0, 0, 1, 1)),
        "path": lambda: Path(Path("M0 0L1 1z")),
        "subpath": lambda: Path(list(Path({"d": "M0 0L1 1zM5 5L6 6z", "transform": "scale(2)", "fill": "red"}).as_subpaths())[1]),
        "rect": lambda: Path(Rect({"width": "5", "stroke": "red", "id": "r", "transform": "scale(2)"})),
    }

    def spliced():
        path = Path("M0 0L1 1L2 2z")
        path[1:2] = [CubicBezier((0, 0), (1, 2), (3, 4), (5, 5)), CubicBezier((5, 5), (1, 2), (3, 4), (7, 7))]
        return path

    def replaced_all():
        path = Path("M0 0L1 1L2 2z")
        path[:] = loose()
        return path

    cases["slice"] = spliced
    cases["full slice"] = replaced_all
    return [[name, attempt(lambda: {**describe_path(create()), **fields(create()), "id": create().id})]
            for name, create in cases.items()]


# --- Documents -------------------------------------------------------------------------------------------------

def svg(content, attributes='viewBox="0 0 100 50"'):
    return f"<svg {NS} {attributes}>{content}</svg>"


SHORT_ARC = 'd="M10 10A1e13 1e13 0 0 0 12 10L12 12L10 12Z"'
RECT = '<rect width="10" height="10"/>'
DOCUMENTS = [
    svg(""), svg("", ""), svg("", 'width="10" height="20"'), svg(RECT, 'width="10cm" height="5in" viewBox="0 0 10 20"'),
    svg(RECT, 'width="0" viewBox="0 0 10 10"'), svg(RECT, 'viewBox="0 0 0 10"'), svg(RECT, 'viewBox="0 0 10"'),
    svg(RECT, 'viewBox="foo"'), svg(RECT, 'viewBox=""'), svg(RECT, 'width="5em" height="5em" viewBox="0 0 10 10"'),
    svg(RECT, 'width="5em" height="5em"'), svg(RECT, 'x="5em" viewBox="0 0 10 10"'), svg(RECT, 'x="1" y="2" width="50%" height="3vh"'),
    svg(RECT, 'viewBox="0 0 10 20" preserveAspectRatio="none" width="30" height="30" transform="rotate(20)"'),
    svg(RECT, 'viewBox="0 0 10 20" preserveAspectRatio="xMinYMin slice" width="30" height="30"'),
    svg('<rect width="50%" height="50%" rx="5%"/>', 'width="5em" height="5em"'),
    svg('<rect width="50%" height="50%"/>', 'viewBox="0 0 10"'), svg('<rect width="5" height="5" stroke-width="5%"/>', 'viewBox="0 0 10"'),
    svg('<rect width="5" height="5" stroke-width="5%"/>'), svg('<rect width="5" height="5" stroke-width="5%"/>', 'width="5em" height="5em"'),
    svg('<rect width="5" height="5" stroke-width="5%"/>', 'width="5em" height="5ex"'),
    svg(RECT, 'width="5vw" height="5vmin" viewBox="0 0 10"'), svg(RECT, 'width="5vw" height="5vmax" viewBox="0 0 10 30"'),
    RECT, f'<g {NS}>{RECT}</g>', f'<g {NS}><rect id="a" width="1"/></g>', f'<path {NS} d="M0 0L1 1"/>', f"<path {NS}/>",
    f"<text {NS}>x</text>", f'<g {NS}><text id="a">x</text></g>', f'<title {NS}>x</title>', f'<g {NS}><use id="a"/></g>',
    f"<foo {NS}>{RECT}</foo>", f'<foo {NS}><svg>{RECT}</svg></foo>', f"<defs {NS}>{RECT}</defs>", f'<style {NS}>a{{}}</style>',
    f'<g {NS} clip-path="url(#a)"><g clip-path="url(#a)"/></g>', f'<clipPath {NS}>{RECT}<desc>a</desc></clipPath>',
    f'<g {NS} display="none">{RECT}</g>', "<svg><rect width='5' height='5'/></svg>", f'<rect {NS} width="0"/>',
    svg("<path/>"), svg('<path d=""/>'), svg('<path d="M0 0L5"/><rect width="5" height="5"/>'), svg('<path d="M0 0H"/>'),
    svg('<path d="h5"/>'), svg('<path d="M0 0L5 5L" id="p"/><path d="M1 1" id="q"/>'), svg('<g d="M1 2L3 4"><path/>' + RECT + "</g>"),
    svg('<rect width="5" height="5" transform="scale(5%)" id="bad"/><rect width="6" height="6"/>'), svg('<g transform="scale(5%)"/>'),
    svg('<g transform="rotate(foo)"/>'), svg('<rect transform="rotate(foo)"/>'), svg('<rect width="5" height="5" fill="rgb(1.5,0,0)"/>'),
    svg('<text fill="rgb(1.5,0,0)">x</text>'), svg('<rect width="5" height="5" fill="rgb(1e999%,0%,0%)"/>'),
    svg('<circle r="5" center="foo"/>'), svg('<circle r="5" center="1,2"/><circle id="zero" r="0"/><polygon id="none"/>'),
    svg('<image image="x"/>'), svg('<image href="a.png" x="1" width="5" viewBox="0 0 5 6" preserveAspectRatio="none"/>'),
    svg('<image xlink:href="data:image/png;base64,aGVsbG8="/>'), svg('<image href="data:image/png;base64,aGVsbG8"/>'),
    svg('<image href="data:;base64,aaaaa"/>'), svg('<image href="data:;base64,é"/>'), svg('<image href="data:;base64,a=b=c=d==="/>'),
    svg('<image href="data:;base64,aa=a=="/>'), svg('<image href="data:;base64,aa==aa"/>'), svg('<image href="data:;base64,a-a_\na\ta"/>'),
    svg('<image href="data:text/plain,a%20b%zz%4é%"/>'), svg('<image href="data:nocomma"/>'), svg('<image href="data:;base64;x,aGk"/>'),
    svg('<image xlink:href="a" href="b" width="1in" height="1em" stroke-width="5%" transform="translate(5%)"/>'),
    svg('<text x="1" y="5%" dx="1em" dy="1mm" font-size="12pt" font-weight="bold" text-anchor="end" stroke-width="5%">a<tspan>b</tspan>c</text>'),
    svg('<text font="italic small-caps bold condensed 12px/14px serif">a</text><text font="foo"/><text font="12pt a, b;"/>'),
    svg('<text font="normal normal italic bold 900 5em/x-large x"/><text font="larger y"/><text font="a;b"/><text font=""/>'),
    svg('<text font="bold italic small-caps expanded normal 1e1% x y;"/><text font="0px z"/><text font="medium/0 z&#10;"/>'),
    svg('<text font_size="5" font-size="foo" font_family="a" font-family="b" font-weight="1_0" text="t"/><text/>'),
    svg(f'<text font-weight="{"9" * 30}"/><text font-weight="{"9" * 4400}"/><text font-weight="7.5" text_anchor="middle"/>'),
    svg("<desc>a</desc><title>b</title><desc/><title><desc>c</desc>d</title><desc desc='x' id='d'>e</desc>"),
    svg('<defs><linearGradient id="g"><stop offset="0"/></linearGradient><rect id="r" width="5" height="5"/></defs><use href="#r"/>'),
    svg('<defs><rect id="r" width="5" height="5"/></defs><use xlink:href="#r" x="5" y="6"/><use href="#r" xlink:href="#x" x="5mm"/>'),
    svg('<use id="u" href="#r" x="1" y="2" width="3" height="4" transform="scale(2)"/><g id="r" fill="red"><rect id="i" width="5" height="5"/></g>'),
    svg('<use href="#a"/><use href="b"/><use href=""/><use/><use href="#"/><use href="😀a"/><g id="a"/><g id=""/>'),
    svg('<g id="a"><use href="#b"/></g><g id="b"><rect width="5" height="5"/></g><use href="#a"/><use href="#a"><desc>z</desc></use>'),
    svg('<use id="a" href="#a"/>'), svg('<g id="a"><use href="#a"/></g>'), svg('<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>'),
    svg('<g id="a"><use href="#a"/></g><path/>'), svg('<path/><g id="a"><use href="#a"/></g>'), svg('<g display="none" id="a"><use href="#a"/></g>'),
    svg('<symbol id="s" viewBox="0 0 10 10"><circle r="5"/></symbol><use href="#s" x="10" y="20" width="100" height="50"/>'),
    svg('<use href="#r" x="5em"/><rect id="r" width="5" height="5"/>'), svg('<use href="#r" x="5em"/><g id="r"/>'),
    svg('<use href="#r" x="1e999"/><g id="r"/>'), svg('<use href="#r" x="1e-7" y="123456789012345678"/><rect id="r" width="5" height="5"/>'),
    svg('<style>/* c */ .a{fill:red;stroke:blue} rect , #x { stroke-width : 3 } *{opacity:.5;} .a{fill:green}\n// z { }\n</style>'
        '<rect class="a  b" width="5" height="5"/><rect id="x" style="fill:none; stroke:currentColor" color="red" width="5" height="5"/>'),
    svg('<rect class="a" width="5" height="5"/><style>rect.a{fill:red}rect.a{stroke:blue;}.a{x:3}</style><rect class="a" width="5" height="5"/>'),
    svg('<style/><style>foo</style><style>{a}</style><style>a{}</style><style>a{b}</style><style> a { b:c } } d { e:f }</style><a/><d/>'),
    svg('<style>*{display:none}</style>' + RECT), svg('<style>rect{display: NONE }</style>' + RECT + '<circle r="5"/>'),
    svg('<style>rect{width:5;height:5;fill:a:b;:x;y:;z}</style><rect class=""/><rect style="width:7;;x:1:2;tag:foo;id:new"/>'),
    svg('<g display="none"><rect id="h" width="5" height="5"/><g display="inline"><rect width="5" height="5"/></g></g>' + RECT),
    svg('<g display="None" id="x"/><g display=" none"/><g visibility="hidden"><rect width="5" height="5" display="none"/></g>'),
    svg(RECT, 'display="none"'), svg('<defs display="none"><clipPath id="c">' + RECT + '</clipPath></defs><rect clip-path="url(#c)" width="5" height="5"/>'),
    svg('<g color="red" fill="currentColor"><rect width="5" height="5" fill="currentColor"/><rect width="5" height="5" color="blue" stroke="currentColor"/>'
        '<rect width="5" height="5" fill="currentcolor"/></g>'),
    svg('<clipPath id="c" clipPathUnits="objectBoundingBox" clip-rule="evenodd"><rect width="5" height="5"/><g><path d="M0 0h5v5z" clip-rule="nonzero"/>'
        '<text>t</text></g></clipPath><g clip-path="url(#c)"><rect width="5" height="5" clip-path="url(c)"/></g>'
        '<rect width="5" height="5" clip-path="url(#nope)"/><rect width="5" height="5" clip-path="none"/><text clip-path="url(#c)">x</text>'),
    svg('<rect width="5" height="5" clip-path="url(#late)"/><clipPath id="late"/><g clip-path="url(#late) url(#x)"/><g clip-path="url(#late&#10;)"/>'),
    svg('<clipPath id="a"><clipPath id="b">' + RECT + '</clipPath>' + RECT + '</clipPath>' + RECT + '<use clip-path="url(#b)" href="#a"/>'),
    svg('<pattern id="p" x="1" y="5%" width="10%" height="1in" viewBox="0 0 5 5" preserveAspectRatio="none" patternUnits="userSpaceOnUse" '
        'patternContentUnits="a" patternTransform="translate(5%) rotate(5)" xlink:href="#q"><rect width="5" height="5" id="inner"/></pattern>'
        '<pattern href="#p"/><rect fill="url(#p)" width="5" height="5"/>'),
    svg('<pattern patternTransform="scale(5%)"/>'), svg('<pattern width="5em"/>'), svg('<g patternUnits="x" href="#a"><pattern/></g>'),
    svg('<svg x="5" y="6" width="50%" height="50%" viewBox="0 0 10 10">' + RECT + '</svg><svg><rect width="50%" height="50%"/></svg>'),
    svg('<svg width="0" viewBox="0 0 10 10">' + RECT + "</svg>" + RECT), svg('<svg viewBox="0 0 0 0"/>' + RECT), svg('<g><svg viewBox="0 0 10"/></g>' + RECT),
    svg('<g transform="translate(5,6)"><g transform="scale(2)"><rect width="5" height="5" transform="rotate(30)"/><ellipse rx="5" ry="3"/></g></g>'),
    svg('<g transform="translate(5%,10%)"><rect width="5" height="5"/><path d="M0 0L5 5"/></g>'),
    svg('<g transform="translate(5em)"><path d="M0 0L0 5"/></g>'), svg('<g transform="translate(5em)"><path d="M0 0L1 5"/></g>'),
    svg('<g transform="translate(5em)"><rect width="5" height="5"/></g>'), svg('<g transform="translate(5em)"><rect x="2" width="5" height="5"/></g>'),
    svg('<g transform="translate(5em)"><circle r="5"/><polygon points="0,1 0,2"/><line y2="5"/></g>'),
    svg('<rect width="2em" height="3em" rx="1em"/><circle r="2em"/><line x2="2em"/><rect width="0em" height="5"/>'),
    svg('<rect width="2em" height="3em" x="1" transform="translate(1,0)"/>'), svg('<rect width="5" height="5" stroke-width="2em" transform="scale(3)"/>'),
    f'<svg {NS} xmlns:x="http://a/5" xmlns:d="http://b" xmlns:fill="red" xmlns:transform="scale(2)">{RECT}<g xmlns:y="http://c/7.5">{RECT}</g>{RECT}</svg>',
    f'<svg {NS} xmlns:image="http://a"><image/></svg>', f'<svg {NS} xmlns:attributes="http://a" xmlns:apply="">{RECT}<text>x</text></svg>',
    f'<svg {NS} xmlns:display="none">{RECT}</svg>', f'<g {NS}><g xmlns:display="none">{RECT}</g>{RECT}</g>',
    f'<svg {NS} xmlns:s="http://www.w3.org/2000/svg"><s:rect width="5" height="5"/><x:rect xmlns:x="http://www.w3.org/2000/svg2" width="5"/>'
    '<y:rect xmlns:y="http://www.w3.org/2000/svg😀" width="5" height="5"/><z:rect xmlns:z="http://other" width="5"/></svg>',
    '<!DOCTYPE svg [<!ENTITY w "7"><!ENTITY r "<rect width=\'&w;\' height=\'5\'/>">]>' + svg('&r;<rect width="&w;" height="&w;"/><text>a&amp;&w;&#x1F600;</text>'),
    svg("<!-- c --><?pi x?><![CDATA[<rect/>]]>" + RECT + "<text><![CDATA[<a>]]><!-- z -->b</text>"),
    svg('<rect xml:space="preserve" xml:id="q" width="5" height="5" data-x="1"/><a href="x">' + RECT + "</a><switch>" + RECT + "</switch>"),
    svg('<rect width="5" height="5" vector-effect="non-scaling-stroke" stroke-width="3" transform="scale(5)"/>', 'width="300" viewBox="0 0 100 100"'),
    svg('<g id="dup"/><rect id="dup" width="5" height="5"/><text id="dup">x</text><g id="other"><g id="dup"/></g>'),
    svg('<g id="a" class="c" viewBox="0 0 1 1" preserveAspectRatio="none" clip-path="url(#a)"><g><svg/></g></g>'),
    svg('<path fill="#ff0000" fill-rule="evenodd" d="M10 10 A1e13 1e13 0 0 1 12 10 L12 12 L10 12 Z"/>'
        '<path fill="#0000ff" fill-rule="evenodd" d="M20 20 H24 V24 H20 Z"/>', 'viewBox="0 0 40 40"'),
    svg('<g transform="matrix(2 .5 .75 3 4 -7)"><path d="M0 -1 A1e13 1e6 0 0 1 0 1"/></g>', 'viewBox="0 0 40 40"'),
    svg('<g transform="matrix(-2 .5 .75 3 4 -7)"><path d="M0 -1 A1e13 1e6 0 0 1 0 1"/></g>', 'viewBox="0 0 40 40"'),
    svg('<path fill="red" d="M0 0A1e13 1e13 0 0 0 2 0L2 2Z L"/><path fill="blue" d="M10 10H14V14H10Z"/>', 'viewBox="0 0 20 20"'),
    svg(f'<defs><clipPath id="clip"><path {SHORT_ARC}/></clipPath></defs><rect width="30" height="30" fill="red" clip-path="url(#clip)"/>'
        '<rect x="20" y="20" width="4" height="4" fill="blue"/>', 'viewBox="0 0 40 40"'),
    svg(f'<defs><path id="arc" {SHORT_ARC}/></defs><use href="#arc" fill="red"/><rect x="20" y="20" width="4" height="4" fill="blue"/>',
        'viewBox="0 0 40 40"'),
    svg('<defs><path id="shape" transform="translate(3 4)" d="M1 1H4V5H1Z"/></defs><use href="#shape" x="2" transform="scale(2 3)"/>'
        '<g transform="rotate(20)"><ellipse id="ellipse" cx="4" cy="4" rx="2" ry="1" stroke="red" stroke-width="2"/></g>',
        'viewBox="0 0 40 40"'),
    svg('<path d="M0 0A1e100 1e100 0 1 1 1 0"/>'), svg('<path transform="scale(0)" d="M0 0A1e8 1e8 0 0 1 1 0"/>'),
    svg('<path transform="scale(1e6)" d="M0 0A10 10 0 0 1 1 0"/>'), svg('<path d="M0 0A10 10 z A1e13 1e13 0 0 1 1 0"/>'),
    svg('<svg width="80" height="40" viewBox="0 0 80 40" preserveAspectRatio="none"><rect width="80" height="40" fill="#f00"/></svg>',
        'width="200" height="100" viewBox="10 20 100 50" transform="translate(20 30) rotate(90)"'),
    svg('<svg x="10" y="20" width="100" height="50" viewBox="0 0 100 50"><rect width="100" height="50" fill="#f00"/></svg>',
        'width="200" height="100" viewBox="10 20 100 50" transform="translate(20 30) rotate(90)"'),
    svg('<defs><symbol id="tile" viewBox="0 0 100 50"><rect width="100" height="50" fill="#f00"/></symbol></defs>'
        '<use href="#tile" x="10" y="20" width="100" height="50"/>',
        'width="200" height="100" viewBox="10 20 100 50" transform="translate(20 30) rotate(90)"'),
    svg('<svg width="200" height="100" overflow="visible"><rect x="-100" width="400" height="100" fill="#f00"/></svg>', 'width="4in" height="1in"'),
    "", "<svg", "<svg></g>", "not xml", "<svg xmlns:a=''/>", "<a:svg/>", '<svg a="1" a="2"/>', "<svg/><svg/>", "<svg>&nope;</svg>",
]


def random_document(rng):
    ids = ["a", "b", "c", "d"]

    def attributes(tag):
        result = {}

        def maybe(probability, name, value):
            if rng.random() < probability:
                result[name] = value()

        maybe(0.35, "id", lambda: rng.choice(ids))
        maybe(0.25, "class", lambda: rng.choice(["k", "m", "k m", "", "k  z"]))
        maybe(0.3, "transform", lambda: random_transform(rng, units=rng.random() < 0.1) if rng.random() < 0.93
              else rng.choice(["scale(5%)", "foo", "", "translate()", "rotate(5px)"]))
        maybe(0.3, "fill", lambda: rng.choice(["red", "none", "#abc", "currentColor", "url(#a)", "rgb(1,2,3)", "rgba(9,8,7,.5)",
                                               "foo", "inherit", "rgb(1.5,2,3)" if rng.random() < 0.2 else "blue"]))
        maybe(0.2, "stroke", lambda: rng.choice(["green", "none", "currentColor", "hsl(30,50%,50%)"]))
        maybe(0.1, "color", lambda: rng.choice(["red", "#123456", ""]))
        maybe(0.15, "stroke-width", lambda: rng.choice(["2", "5%", "1mm", "", "0", "0.5px"]))
        maybe(0.1, "fill-opacity", lambda: rng.choice(["0.5", "1", "0", "50%", "", "2"]))
        maybe(0.06, "display", lambda: rng.choice(["none", "NONE", "inline", ""]))
        maybe(0.06, "visibility", lambda: rng.choice(["hidden", "visible"]))
        maybe(0.1, "style", lambda: rng.choice(["fill:red", "stroke: blue; fill : none;", "display:none", "x:3;;y", "a:b:c", "color:red;fill:currentColor",
                                                "transform:scale(2)", "width:20;height:10"]))
        maybe(0.1, "clip-path", lambda: rng.choice(["url(#a)", "url(#b)", "none", "url(c)"]))
        maybe(0.1, "clip-rule", lambda: rng.choice(["evenodd", "nonzero"]))
        maybe(0.06, "fill-rule", lambda: "evenodd")
        maybe(0.05, "vector-effect", lambda: "non-scaling-stroke")
        maybe(0.02, "apply", lambda: rng.choice(["", "x"]))
        names = {"rect": ["x", "y", "width", "height", "rx", "ry"], "circle": ["cx", "cy", "r"], "ellipse": ["cx", "cy", "rx", "ry"],
                 "line": ["x1", "y1", "x2", "y2"], "use": ["x", "y"], "image": ["x", "y", "width", "height"],
                 "pattern": ["x", "width"], "text": ["x", "y"], "svg": ["x", "width", "height"]}.get(tag, [])
        for name in names:
            maybe(0.6, name, lambda: random_length(rng) if rng.random() < 0.97 else rng.choice(["2em", "foo", "", "1e999", "3vw"]))
        if tag == "path":
            maybe(0.995, "d", lambda: random_path(rng, damaged=rng.random() < 0.08, smallest=0))
        if tag in ("polygon", "polyline"):
            maybe(0.9, "points", lambda: " ".join(random_number(rng) for _ in range(rng.randint(0, 8))))
        if tag == "use":
            maybe(0.9, rng.choice(["href", "xlink:href"]), lambda: "#" + rng.choice([*ids, "zz"]))
        if tag == "svg":
            maybe(0.6, "viewBox", lambda: rng.choice(["0 0 100 100", "-10 5 60 40", "0 0 50", "0,0,20,30"]))
            maybe(0.3, "preserveAspectRatio", lambda: rng.choice(["none", "xMinYMax slice", "xMaxYMin meet"]))
        return "".join(f" {name}={quoteattr(value)}" for name, value in result.items())

    def element(depth):
        containers = ["g", "g", "svg", "defs", "clipPath", "pattern", "symbol", "a"]
        leaves = ["rect", "circle", "ellipse", "line", "polygon", "polyline", "path", "path", "path", "use", "use", "image", "text",
                  "desc", "title", "foo", "style"]
        tag = rng.choice(containers if depth < 4 and rng.random() < 0.35 else leaves)
        namespace = rng.choice([' xmlns:k="http://x/3"', ' xmlns:y="http://x/4"']) if rng.random() < 0.02 else ""
        if tag == "style":
            css = rng.choice([".k{fill:red}", "rect{stroke:blue;} .m , #a {fill:green}", "*{stroke-width:2}", "path.k{display:none}", "/*x*/g{fill:#123;}"])
            return f"<style>{css}</style>"
        if tag in containers:
            content = "".join(element(depth + 1) for _ in range(rng.randint(0, 4)))
        else:
            content = rng.choice(["", "t", "<tspan>u</tspan>"]) if tag in ("text", "desc", "title") else ""
        return f"<{tag}{attributes(tag)}{namespace}>{content}</{tag}>"

    content = "".join(element(1) for _ in range(rng.randint(1, 6)))
    return svg(content, rng.choice(['viewBox="0 0 100 50"', 'width="10cm" height="5cm" viewBox="0 0 200 100"', 'width="100" height="80"',
                                    'viewBox="5 6 70 80" preserveAspectRatio="xMidYMax slice" width="200"']))


def events(data):
    rows = []
    for event, value in iterparse(io.BytesIO(data), events=("start", "end", "start-ns")):
        if event == "start":
            rows.append(["start", value.tag, dict(value.attrib)])
        elif event == "end":
            rows.append(["end", value.text])
        else:
            rows.append(["start-ns", *value])
    return rows


def dump_document(root):
    """All reachable elements, each with its number, so that shared objects can be checked."""
    numbers: dict[int, int] = {}
    pending = []
    attribute_numbers: dict[int, int] = {}
    attribute_sets = []

    def reference(element):
        if element is None:
            return None
        if id(element) not in numbers:
            numbers[id(element)] = len(pending)
            pending.append(element)
        return numbers[id(element)]

    def value(key, v):
        if isinstance(v, dict):
            assert key == "attributes"
            if id(v) not in attribute_numbers:
                attribute_numbers[id(v)] = len(attribute_sets)
                attribute_sets.append(v)
            return attribute_numbers[id(v)]
        return v

    def dump(element):
        row = {"type": type(element).__name__, "id": element.id,
               "values": [[key, value(key, v)] for key, v in element.values.items()], **fields(element)}
        if isinstance(element, (Group, Use, ClipPath, Pattern)):
            row["children"] = [reference(child) for child in element]
        if isinstance(element, SVG):
            row["objects"] = [[key, reference(target)] for key, target in element.objects.items()]
            row["elements"] = [reference(child) for child in element.elements()]
        if isinstance(element, Shape):
            row["segments"] = attempt(lambda: segments(element.segments(False)))
        for name in ("clip_path", "clip_rule"):
            if hasattr(element, name):
                row[name] = reference(element.clip_path) if name == "clip_path" else element.clip_rule
        return row

    if root is None:
        return None
    reference(root)
    rows = []
    while len(rows) < len(pending):
        rows.append(dump(pending[len(rows)]))
    return {"elements": rows, "attributes": [list(a.items()) for a in attribute_sets]}


def document_inputs():
    rng = random.Random(1007)
    sources = [(f"hand {index}", text.encode(), True) for index, text in enumerate(DOCUMENTS)]
    sources += [(path.name, path.read_bytes(), True) for path in sorted(COMMON.glob("*.svg"))]
    return sources + [(f"random {index}", random_document(rng).encode(), False) for index in range(260)]


def has_text(data):
    return re.search(rb"<(?:[\w.-]+:)?(?:text|tspan)\b", data) is not None


def document_case(name, data, detailed):
    case = {"name": name, "events": attempt(events, data)}
    try:
        case["source"] = data.decode()
    except UnicodeDecodeError:
        case["bytes"] = list(data)
    case["plain"] = attempt(lambda: dump_document(SVG.parse(io.BytesIO(data), reify=False)))
    if detailed:
        case["reified"] = attempt(lambda: dump_document(SVG.parse(io.BytesIO(data), reify=True)))
    case["document"] = attempt(lambda: dump_document(parse_svg_document(io.BytesIO(data), 0.002)))
    return case


def document_cases():
    return [None if has_text(args[1]) else document_case(*args) for args in document_inputs()]


def recursion_cases():
    """The deepest nesting that works, for several numbers of frames on the stack."""
    def frame_count():
        frame, count = sys._getframe(1), 0
        while frame:
            frame, count = frame.f_back, count + 1
        return count

    def parse(data, with_document):
        # This frame is the caller.
        depths.add(frame_count())
        try:
            if with_document:
                parse_svg_document(io.BytesIO(data), 0.01)
            else:
                SVG.parse(io.BytesIO(data), reify=False)
            return None
        except RecursionError as error:
            return str(error)

    def deeper(count, *args):
        return deeper(count - 1, *args) if count else parse(*args)

    def nested(count, kind):
        if kind == "use":
            parts = "".join(f'<use id="n{i}" href="#n{i + 1}"/>' for i in range(count))
            return f'<svg {NS}><defs>{parts}<g id="n{count}"/></defs></svg>'.encode()
        if kind == "mixed":
            return f"<svg {NS}>{'<g><foo>' * count}{'</foo></g>' * count}</svg>".encode()
        return f"<svg {NS}>{f'<{kind}>' * count}{f'</{kind}>' * count}</svg>".encode()

    results = []
    for kind, with_document, extra in [
        ("g", False, 0), ("g", False, 20), ("g", False, 133), ("g", True, 0), ("g", True, 70), ("foo", False, 0), ("mixed", True, 5),
        ("use", False, 0), ("use", True, 40), ("svg", False, 3), ("text", False, 0),
    ]:
        if kind == "text":
            results.append(None)
            continue
        low, high = 1, 1200
        while high - low > 1:
            middle = (low + high) // 2
            depths: set[int] = set()
            if deeper(extra, nested(middle, kind), with_document) is None:
                low = middle
            else:
                high = middle
        message = deeper(extra, nested(high, kind), with_document)
        (depth,) = depths
        results.append({"kind": kind, "document": with_document, "caller_depth": depth, "works": low, "message": message})
    return results


# --- Math library ------------------------------------------------------------------------------------------------

def differs(a, b):
    if isinstance(a, float) and isinstance(b, (int, float)) or isinstance(b, float) and isinstance(a, int):
        return abs(a - b) > 1e-12 and abs(a - b) > 1e-12 * abs(a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) != len(b) or any(map(differs, a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() != b.keys() or any(differs(a[key], b[key]) for key in a)
    return a != b


def library_cases():
    """The cases that depend on the last bit, and the function results that all of them use."""
    global calls, disturbance
    table: dict[tuple, float] = {}
    cases = {}
    for name, inputs, build in [
        ("paths", path_inputs(), path_case), ("transforms", transform_inputs(), transform_case),
        ("shapes", shape_inputs(), shape_case), ("documents", document_inputs(), document_case),
    ]:
        cases[name] = []
        for index, args in enumerate(inputs):
            if name == "documents" and has_text(args[1]):
                continue
            calls = {}
            reference = build(*args)
            recorded, calls = calls, None
            if RECURSION in json.dumps(reference):
                continue
            unstable = False
            for disturbance in range(1, 9):
                unstable = unstable or differs(reference, build(*args))
            disturbance = 0
            if unstable:
                cases[name].append(index)
                table.update(recorded)
    functions: dict[str, list] = {}
    for (name, *args), result in table.items():
        functions.setdefault(name, []).append([*map(num, args), num(result)])
    return {"cases": cases, "functions": functions}


RECURSION = "maximum recursion depth exceeded"

SECTIONS = {
    "paths": path_cases, "lengths": length_cases, "operations": operation_cases, "colors": color_cases,
    "transforms": transform_cases, "viewboxes": viewbox_cases, "numbers": number_cases, "shapes": shape_cases,
    "constructors": constructor_cases, "documents": document_cases, "recursion": recursion_cases,
    "libm": library_cases,
}


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def compare_list(new, old):
    """Compares all items except the skipped ones, which are None."""
    skipped = sum(item is None for item in new)
    different = [i for i, item in enumerate(new) if item is not None and encode(item) != encode(old[i])]
    return {"compared": len(new) - skipped, "different": different + ["count"] * (len(new) != len(old)), "skipped": skipped}


def compare_library(new, old):
    """Text documents also recorded function results, so some old results can have no new one."""
    texts = {index for index, args in enumerate(document_inputs()) if has_text(args[1])}
    different = [name for name, indices in old["cases"].items()
                 if [i for i in indices if name != "documents" or i not in texts] != new["cases"][name]]
    old_results = {(name, *map(str, row[:-1])): row[-1] for name, rows in old["functions"].items() for row in rows}
    new_results = {(name, *map(str, row[:-1])): row[-1] for name, rows in new["functions"].items() for row in rows}
    different += [key for key, result in new_results.items() if old_results.get(key) != result]
    return {"compared": len(new_results), "different": different, "skipped": len(old_results.keys() - new_results.keys())}


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    failed = False
    for name, build in SECTIONS.items():
        path = OUT / f"{name}.json.gz"
        new = json.loads(encode(build()))
        if not path.exists():
            path.write_bytes(gzip.compress(encode(new).encode(), 9, mtime=0))
            print(name, "written")
            continue
        old = json.loads(gzip.decompress(path.read_bytes()))
        if name == "libm":
            result = compare_library(new, old)
        elif name in ("documents", "recursion"):
            result = compare_list(new, old)
        else:
            result = compare_list([new], [old])
        failed |= bool(result["different"])
        print(name, {**result, "different": result["different"][:10]}, flush=True)
    sys.exit(failed)


if __name__ == "__main__":
    main()
