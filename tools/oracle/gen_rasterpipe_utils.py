# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/pipeline/pipeline_utils.py, p04_cache_building.py and p05_palette_extraction.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_utils.py

Runs upstream ec3df716 with synthetic input. Writes tests/fixtures/rasterpipe/utils/cases.json: one entry
per call with "fn", "name", "args" and either "result" or "error" (type and text).

Values are tagged so that nothing is lost in JSON:
  {"$dict": [[key, value], ...]}                       a dict, in its order (JSON objects reorder integer keys)
  {"$array": {"dtype", "shape", "data"}}               a NumPy array (bool is stored as 0/1; dtype says bool)
  {"$float": "nan" | "inf" | "-inf"}                   a float that JSON cannot hold
Floats are written as floats (15.0) and ints as ints (15); tuples and lists are both JSON lists.
"returns_arg0" tells whether the function returned its first argument. The groups of "identity" list the
arrays, dicts and lists that are the same object ("in." before the call, "out." and "cache." after it).
"alias" lists input values that are the same object, so that the test can build them the same way.
"""
from __future__ import annotations

import json
import math
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, write_manifest

deterministic()

from core.pipeline import p04_cache_building, p05_palette_extraction, pipeline_utils

OUT = FIXTURES / "rasterpipe" / "utils"
cases: list[dict[str, Any]] = []
SECONDS = "<seconds>"


def enc(value: Any) -> Any:
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, np.bool_):
        return bool(value)
    if isinstance(value, (int, np.integer)):
        return int(value)
    if isinstance(value, (float, np.floating)):
        number = float(value)
        return number if math.isfinite(number) else {"$float": str(number)}
    if isinstance(value, np.ndarray):
        data = value.ravel()
        data = data.astype(np.uint8) if data.dtype == np.bool_ else data
        return {"$array": {"dtype": value.dtype.name, "shape": list(value.shape), "data": data.tolist()}}
    if isinstance(value, (list, tuple)):
        return [enc(v) for v in value]
    if isinstance(value, dict):
        return {"$dict": [[k, enc(v)] for k, v in value.items()]}
    raise TypeError(type(value).__name__)


def pool(prefix: str, values: dict[str, Any]) -> dict[str, Any]:
    """Names of mutable objects, one level into dicts."""
    named: dict[str, Any] = {}
    for key, value in values.items():
        named[f"{prefix}.{key}"] = value
        if isinstance(value, dict):
            for inner_key, inner in value.items():
                named[f"{prefix}.{key}.{inner_key}"] = inner
    return {n: v for n, v in named.items() if isinstance(v, (np.ndarray, dict, list))}


def groups(named: dict[str, Any]) -> list[list[str]]:
    by_id: dict[int, list[str]] = {}
    for name, value in named.items():
        by_id.setdefault(id(value), []).append(name)
    return sorted(sorted(names) for names in by_id.values() if len(names) > 1)


def record(fn: str, name: str, call, args: list[Any], **extra: Any) -> Any:
    case: dict[str, Any] = {"fn": fn, "name": name, "args": [enc(a) for a in args], **extra}
    result = None
    try:
        result = call(*args)
    except Exception as error:  # the type and the text are part of the reference
        case["error"] = {"type": type(error).__name__, "message": str(error)}
    else:
        case["result"] = enc(result)
    cases.append(case)
    return case if "error" in case else result


# ---------------------------------------------------------------------------------------------- colours

def colours() -> None:
    u8 = np.array([10, 20, 30], dtype=np.uint8)
    rgbs: list[tuple[str, Any]] = [
        ("black", (0, 0, 0)), ("white", [255, 255, 255]), ("small", (1, 2, 3)), ("uint8 array", u8),
        ("float64 array", np.array([0.5, 254.99, 128.0])), ("int64 array", np.array([-1, 300, 7])),
        ("floats truncate", (1.9, 2.5, 255.9)), ("negative one", (-1, 5, 0)), ("negative wide", (-255, 0, -4096)),
        ("above 255", (256, 4096, 65535)), ("huge", (2**40, 0, 2**70)), ("bools", (True, False, True)),
        ("numeric strings", ("12", " 7 ", "+3")), ("string chars", "123"), ("hex string", ("0x1", 1, 1)),
        ("two values", (1, 2)), ("four values", (1, 2, 3, 4)), ("empty", ()), ("none", None), ("int", 5),
        ("none element", (1, None, 3)), ("nan", (1, float("nan"), 3)), ("inf", (float("inf"), 0, 0)),
        ("-inf", (0, 0, float("-inf"))), ("list element", (1, [2], 3)), ("float string", (1.5, "2.5", 3)),
        ("dict", {"r": 1, "g": 2, "b": 3}), ("fullwidth digits", ("１２", "0", "0")),
    ]
    for name, rgb in rgbs:
        record("_rgb_to_hex", name, pipeline_utils._rgb_to_hex, [rgb])

    hexes: list[tuple[str, Any]] = [
        ("plain", "#a1b2c3"), ("upper", "#A1B2C3"), ("no hash", "a1b2c3"), ("spaces", "  #AbCdEf \t\n"),
        ("separators", "\x1c#010203\x1f"), ("double hash", "##a1b2c"), ("short", "#abcde"), ("long", "#abcdef0"),
        ("empty", ""), ("only hash", "#"), ("not hex", "#gg0000"), ("middle not hex", "#00zz00"),
        ("last not hex", "#0000g0"), ("none", None), ("int", 123), ("list", ["#000000"]),
        ("inner space", "#12 456"), ("inner space first", "# 12345"), ("plus sign", "#+1-2+3"),
        ("0x prefix", "#0x1234"), ("underscore", "#1_2345"), ("underscore inside", "#1_2_3_"),
        ("fullwidth digits", "#１２３４５６"), ("arabic digits", "#٠١٢٣٤٥"), ("fullwidth letters", "#ｆｆ0000"),
        ("dotted capital I", "#İabcd"), ("nbsp", " #010203 "), ("emoji", "#12😀456"), ("zeros", "#000000"),
        ("ideographic space", "　010203　"), ("sign only", "#+ - +"), ("tab inside", "#\t1\t2\t3\t"),
    ]
    for name, value in hexes:
        record("_hex_to_rgb_tuple", name, pipeline_utils._hex_to_rgb_tuple, [value])
    for name, value in hexes:
        record("calculate_luminance", name, pipeline_utils.calculate_luminance, [value])
    for name, value in [
        ("too long takes six", "12345678"), ("five digits", "#12345"), ("four digits", "1234"), ("two digits", "12"),
        ("hashes only stripped at the start", "##123456"), ("hash inside", "12#456"), ("spaces are not stripped", " 123456"),
        ("space inside pair", "1 3456"), ("upper", "FFFFFF"), ("mid grey", "#808080"), ("lone red", "ff0000"),
        ("lone green", "00ff00"), ("lone blue", "0000ff"), ("odd rounding", "#0a0b0c"), ("one digit", "1"),
    ]:
        record("calculate_luminance", name, pipeline_utils.calculate_luminance, [value])


# ---------------------------------------------------------------------------------------------- heights

def heights() -> None:
    f = pipeline_utils.generate_auto_height_map
    dark, light = "深色凸起", "浅色凸起"
    primary = ["#ff0000", "#00ff00", "#0000ff"]
    grays = ["#000000", "#404040", "#808080", "#c0c0c0", "#ffffff"]
    cases_in: list[tuple[str, Any]] = [
        ("empty list", ([], dark, 1.2, 5.0)), ("none list", (None, dark, 1.2, 5.0)), ("empty tuple", ((), dark, 1.2, 5.0)),
        ("empty string", ("", dark, 1.2, 5.0)), ("zero", (0, dark, 1.2, 5.0)),
        ("docstring example", (primary, dark, 1.2, 5.0)), ("lighter higher", (primary, light, 1.2, 5.0)),
        ("english darker", (primary, "Darker Higher", 1.2, 5.0)), ("english lighter", (primary, "Lighter Higher", 1.2, 5.0)),
        ("substring match", (primary, "x Darker Higher y", 1.2, 5.0)), ("case matters", (primary, "darker higher", 1.2, 5.0)),
        ("empty mode", (primary, "", 1.2, 5.0)), ("none mode", (primary, None, 1.2, 5.0)),
        ("int mode", (primary, 5, 1.2, 5.0)), ("list mode", (primary, ["Darker Higher"], 1.2, 5.0)),
        ("list mode other", (primary, ["x"], 1.2, 5.0)), ("float mode", (primary, 1.5, 1.2, 5.0)),
        ("one colour", (["#123456"], dark, 1.2, 5.0)), ("one colour ties", (["#123456"], dark, 0.1, 0.4)),
        ("same colour twice", (["#123456", "#123456"], light, 1.2, 5.0)),
        ("same luminance", (["#000000", "#000000", "#000000"], dark, 0.1, 0.4)),
        ("same luminance different keys", (["#FFFFFF", "#ffffff", "ffffff"], dark, 0.5, 0.6)),
        ("duplicates keep first place", (["#ff0000", "#00ff00", "#ff0000", "#0000ff", "#00ff00"], dark, 1.2, 5.0)),
        ("grays dark", (grays, dark, 0.2, 0.5)), ("grays light", (grays, light, 0.2, 0.5)),
        ("grays ties dark", (grays, dark, 0.25, 1.25)), ("grays ties light", (grays, light, 0.25, 1.25)),
        ("grays 0.35", (grays, light, 0.3, 0.4)), ("grays 0.55", (grays, dark, 0.5, 0.6)),
        ("average tie 0.25", (["#101010", "#101010"], dark, 0.1, 0.4)), ("average 0.35", (["#101010"], dark, 0.3, 0.4)),
        ("average 0.45", (["#101010"], dark, 0.4, 0.5)), ("average 0.15", (["#101010"], dark, 0.1, 0.2)),
        ("average 2.675", (["#101010"], dark, 2.675, 2.675)),
        ("clamp low", (grays, light, 0.0, 0.05)), ("clamp negative", (grays, light, -1.0, 0.0)),
        ("clamp average", (["#222222"], light, 0.0, 0.1)), ("clamp average negative", (["#222222"], light, -1, 0)),
        ("inverted range", (grays, light, 5.0, 1.0)), ("equal bounds", (grays, light, 1.2, 1.2)),
        ("int bounds", (primary, dark, 1, 5)), ("int bounds average", (["#000000"], dark, 1, 4)),
        ("one is float", (primary, dark, 1, 5.5)), ("bools", (primary, dark, True, 3)),
        ("big range", (grays, light, 1.0, 1000.0)), ("tiny range", (grays, light, 1.0, 1.0000001)),
        ("upper and no hash", (["#FF0000", "00FF00", "#0000ff"], dark, 1.2, 5.0)),
        ("integer-like keys", (["123456", "000000", "999999", "#111111"], light, 1.2, 5.0)),
        ("integer-like keys same luminance", (["654321", "123456", "000000"], dark, 1.0, 2.0)),
        ("ordered input", (["#ffffff", "#000000", "#808080"], dark, 1.2, 5.0)),
        ("tuple input", (("#ffffff", "#000000"), dark, 1.2, 5.0)),
        ("string input", ("#123456", dark, 1.2, 5.0)),
        ("many colours", ([f"#{i * 13 % 256:02x}{i * 7 % 256:02x}{i * 29 % 256:02x}" for i in range(40)], dark, 1.2, 5.0)),
        ("bad colour", (["#ff0000", "#gggggg"], dark, 1.2, 5.0)), ("short colour", (["#ff0000", "#fff"], dark, 1.2, 5.0)),
        ("none colour", (["#ff0000", None], dark, 1.2, 5.0)), ("int colour", (["#ff0000", 5], dark, 1.2, 5.0)),
        ("bad colour alone", (["#gggggg"], dark, 1.2, 5.0)),
        ("luminance rounding", (["#010101", "#020203", "#030305"], dark, 0.08, 0.16)),
        ("nan bound", (primary, dark, float("nan"), 5.0)), ("inf bound", (primary, dark, 1.0, float("inf"))),
    ]
    for name, args in cases_in:
        # The reference keeps the pairs ({"$dict"}): JSON objects would reorder keys such as "123456".
        record("generate_auto_height_map", name, f, list(args))


# ---------------------------------------------------------------------------------------------- palette

def image(rng: np.random.Generator, h: int, w: int, palette: int | None = None, channels: int = 3) -> np.ndarray:
    if palette is None:
        return rng.integers(0, 256, (h, w, channels), dtype=np.uint8)
    colours = rng.integers(0, 256, (palette, channels), dtype=np.uint8)
    return colours[rng.integers(0, palette, (h, w))]


def palettes() -> None:
    f = pipeline_utils.extract_color_palette
    rng = np.random.default_rng(7)

    def add(name: str, cache: Any) -> None:
        record("extract_color_palette", name, f, [cache])

    rgb = image(rng, 6, 7, palette=4)
    mask = rng.random((6, 7)) < 0.7
    add("cache none", None)
    add("empty cache", {})
    add("no mask", {"matched_rgb": rgb})
    add("no rgb", {"mask_solid": mask})
    add("rgb none", {"matched_rgb": None, "mask_solid": mask})
    add("mask none", {"matched_rgb": rgb, "mask_solid": None})
    add("normal", {"matched_rgb": rgb, "mask_solid": mask})
    add("other keys ignored", {"matched_rgb": rgb, "mask_solid": mask, "color_palette": [1], "x": None})
    add("all solid", {"matched_rgb": rgb, "mask_solid": np.ones((6, 7), bool)})
    add("all transparent", {"matched_rgb": rgb, "mask_solid": np.zeros((6, 7), bool)})
    add("one colour", {"matched_rgb": np.full((5, 5, 3), 77, np.uint8), "mask_solid": np.ones((5, 5), bool)})
    add("one pixel", {"matched_rgb": rgb[:1, :1], "mask_solid": np.ones((1, 1), bool)})
    add("one pixel masked out", {"matched_rgb": rgb[:1, :1], "mask_solid": np.zeros((1, 1), bool)})
    add("empty image", {"matched_rgb": np.zeros((0, 0, 3), np.uint8), "mask_solid": np.zeros((0, 0), bool)})
    add("empty rows", {"matched_rgb": np.zeros((0, 4, 3), np.uint8), "mask_solid": np.zeros((0, 4), bool)})
    add("four channels", {"matched_rgb": image(rng, 6, 7, palette=3, channels=4), "mask_solid": mask})
    add("four channels all different alpha", {"matched_rgb": np.dstack([rgb[..., :3], np.arange(42, dtype=np.uint8).reshape(6, 7)]), "mask_solid": np.ones((6, 7), bool)})
    # Equal counts: the stable sort keeps the colours in ascending order.
    ties = np.array([[3, 3, 3], [1, 1, 1], [2, 2, 2], [0, 0, 0]], np.uint8)[np.arange(24) % 4].reshape(4, 6, 3)
    add("four ties", {"matched_rgb": ties, "mask_solid": np.ones((4, 6), bool)})
    many = np.stack([np.arange(40, dtype=np.uint8) * 5, np.arange(40, dtype=np.uint8)[::-1], np.zeros(40, np.uint8)], 1)
    add("forty colours all equal", {"matched_rgb": np.repeat(many, 3, axis=0).reshape(8, 15, 3), "mask_solid": np.ones((8, 15), bool)})
    unequal = np.repeat(many, np.arange(40) % 4 + 1, axis=0)
    add("forty colours in ties", {"matched_rgb": unequal.reshape(1, -1, 3), "mask_solid": np.ones((1, len(unequal)), bool)})
    # Percentages that are exact ties at two digits: 1/32 = 3.125, 3/32 = 9.375, 5/32 = 15.625, 7/32 = 21.875.
    thirty_two = np.repeat(np.arange(4, dtype=np.uint8), [1, 3, 5, 7])
    pix = np.concatenate([thirty_two, np.full(16, 9, np.uint8)])
    add("ties at two digits", {"matched_rgb": np.stack([pix, pix, pix], 1).reshape(4, 8, 3), "mask_solid": np.ones((4, 8), bool)})
    for total in (3, 6, 7, 9, 11, 16, 25, 40, 64, 125, 160, 200, 320, 1000):
        flat = np.repeat(np.arange(3, dtype=np.uint8), [1, 1, total - 2])
        add(f"percentages of {total}", {"matched_rgb": np.stack([flat] * 3, 1).reshape(1, total, 3), "mask_solid": np.ones((1, total), bool)})
    for total in (1, 2, 4, 8, 16, 32, 64, 128, 160, 400, 800):
        flat = np.repeat(np.arange(total, dtype=np.uint8) % 251, 1)
        add(f"singletons of {total}", {"matched_rgb": np.stack([flat, flat // 2, flat // 3], 1).reshape(1, total, 3), "mask_solid": np.ones((1, total), bool)})
    big = rng.integers(0, 3, (30, 40, 3), dtype=np.uint8) * 100
    add("larger", {"matched_rgb": big, "mask_solid": rng.random((30, 40)) < 0.5})
    # More tiles than one: 513 x 3 is two tiles of 512 rows.
    tall = rng.integers(0, 4, (513, 3, 3), dtype=np.uint8) * 60
    add("two tiles", {"matched_rgb": tall, "mask_solid": rng.random((513, 3)) < 0.8})
    # A mask and an image of different sizes: the first tile decides the message.
    add("mask is smaller in rows", {"matched_rgb": image(rng, 4, 4), "mask_solid": np.ones((3, 4), bool)})
    add("mask is smaller in columns", {"matched_rgb": image(rng, 4, 4), "mask_solid": np.ones((4, 3), bool)})
    add("mask is larger in rows", {"matched_rgb": image(rng, 3, 4), "mask_solid": np.ones((4, 4), bool)})
    add("both differ", {"matched_rgb": image(rng, 3, 4), "mask_solid": np.ones((5, 6), bool)})
    add("mask is larger than a tile", {"matched_rgb": image(rng, 600, 3), "mask_solid": np.ones((520, 3), bool)})
    add("second tile of rows differs", {"matched_rgb": image(rng, 520, 3), "mask_solid": np.ones((600, 3), bool)})
    add("second tile of columns differs", {"matched_rgb": image(rng, 2, 600), "mask_solid": np.ones((2, 520), bool)})
    # No error: upstream only looks at the part of the image that the mask covers.
    add("image has more rows than the last full tile", {"matched_rgb": image(rng, 600, 3), "mask_solid": rng.random((512, 3)) < 0.5})
    add("image has more columns than the last full tile", {"matched_rgb": image(rng, 2, 600), "mask_solid": rng.random((2, 512)) < 0.5})
    add("mask without rows",{"matched_rgb": image(rng, 3, 4), "mask_solid": np.ones((0, 4), bool)})
    add("mask without columns", {"matched_rgb": image(rng, 3, 4), "mask_solid": np.ones((3, 0), bool)})
    add("rgb is empty but mask is not", {"matched_rgb": image(rng, 0, 4), "mask_solid": np.ones((3, 4), bool)})
    add("cache is a list", [1])
    add("cache is a string", "abc")
    add("cache is an int", 5)
    add("cache is zero", 0)
    add("cache is empty list", [])


# ---------------------------------------------------------------------------------------------- cache helpers

def ensure() -> None:
    rng = np.random.default_rng(11)
    matched = image(rng, 3, 4)
    quant = image(rng, 3, 4)
    other = image(rng, 3, 4)
    f = pipeline_utils._ensure_quantized_image_in_cache

    def add(name: str, cache: Any) -> None:
        before = pool("in", cache) if isinstance(cache, dict) else {}
        case = {"fn": "_ensure_quantized_image_in_cache", "name": name, "args": [enc(cache)]}
        if groups(before):
            case["alias"] = groups(before)
        try:
            result = f(cache)
        except Exception as error:
            case["error"] = {"type": type(error).__name__, "message": str(error)}
        else:
            case["result"] = enc(result)
            case["returns_arg0"] = result is cache
            case["identity"] = groups({**before, **pool("out", result)})
        cases.append(case)

    add("already there", {"matched_rgb": matched, "quantized_image": quant})
    add("already there without matched", {"quantized_image": quant})
    add("already there and debug", {"matched_rgb": matched, "quantized_image": quant, "debug_data": {"quantized_image": other}})
    add("from debug data", {"matched_rgb": matched, "debug_data": {"quantized_image": quant}})
    add("quantized is none, debug has it", {"matched_rgb": matched, "quantized_image": None, "debug_data": {"quantized_image": quant}})
    add("debug has none", {"matched_rgb": matched, "debug_data": {"quantized_image": None}})
    add("debug is empty", {"matched_rgb": matched, "debug_data": {}})
    add("debug is none", {"matched_rgb": matched, "debug_data": None})
    add("debug is missing", {"matched_rgb": matched})
    add("debug has other keys", {"matched_rgb": matched, "debug_data": {"filtered": other}})
    add("debug is zero", {"matched_rgb": matched, "debug_data": 0})
    add("debug is empty list", {"matched_rgb": matched, "debug_data": []})
    add("debug is empty string", {"matched_rgb": matched, "debug_data": ""})
    add("debug is a list", {"matched_rgb": matched, "debug_data": [1]})
    add("debug is a string", {"matched_rgb": matched, "debug_data": "abc"})
    add("debug is a number", {"matched_rgb": matched, "debug_data": 5})
    add("matched is missing", {"debug_data": {}})
    add("matched is missing but debug has it", {"debug_data": {"quantized_image": quant}})
    add("matched is none", {"matched_rgb": None})
    add("empty cache", {})
    add("matched is four channels", {"matched_rgb": image(rng, 2, 3, channels=4)})
    add("matched is empty", {"matched_rgb": np.zeros((0, 0, 3), np.uint8)})
    add("keeps key order", {"a": 1, "matched_rgb": matched, "b": 2})
    add("quantized key already first", {"quantized_image": None, "matched_rgb": matched, "z": 0})
    add("alias: debug is the quantized image", {"matched_rgb": matched, "quantized_image": quant, "debug_data": {"quantized_image": quant}})
    add("alias: matched is the debug image", {"matched_rgb": matched, "debug_data": {"quantized_image": matched}})
    add("alias: quantized is the matched image", {"matched_rgb": matched, "quantized_image": matched})
    add("cache is none", None)
    add("cache is a list", [])


# ---------------------------------------------------------------------------------------------- recommendations

def recommendations() -> None:
    f = pipeline_utils._recommend_lut_colors_by_rgb
    rng = np.random.default_rng(3)

    def d(rgb: Any, hx: Any = "auto") -> dict[str, Any]:
        item: dict[str, Any] = {"color": tuple(rgb)}
        item["hex"] = "#%02x%02x%02x" % tuple(rgb) if hx == "auto" else hx
        return item

    grid = [(r, g, b) for r in (0, 128, 255) for g in (0, 128, 255) for b in (0, 128, 255)]
    cube = [d(c) for c in grid]
    cube_tuples = [(f"■ #{r:02x}{g:02x}{b:02x}", f"#{r:02x}{g:02x}{b:02x}") for r, g, b in grid]
    random_colours = [tuple(int(v) for v in rng.integers(0, 256, 3)) for _ in range(100)]
    near = [tuple(int(v) for v in rng.integers(0, 4, 3) * 60) for _ in range(120)]  # many equal distances

    def add(name: str, base: Any, colours: Any, *extra: Any) -> None:
        record("_recommend_lut_colors_by_rgb", name, f, [base, colours, *extra])

    add("none", (1, 2, 3), None)
    add("empty", (1, 2, 3), [])
    add("empty tuple", (1, 2, 3), ())
    add("zero", (1, 2, 3), 0)
    add("not iterable", (1, 2, 3), 5)
    add("a string", (1, 2, 3), "abc")
    add("a dict", (1, 2, 3), {"a": 1})
    add("one dict", (10, 10, 10), [d((10, 20, 30))])
    add("one tuple", (10, 10, 10), [("label", "#0a141e")])
    add("nothing usable", (10, 10, 10), [1, "x", None, ("a",), ("a", 5), {"x": 1}, {"color": (1, 2, 3)}, {"hex": 5}])
    add("tuple of two", (200, 10, 10), [("red", "#ff0000"), ("blue", "#0000ff"), ("x", "#ffffff")])
    add("list of two", (200, 10, 10), [["red", "#ff0000"], ["blue", "#0000ff"]])
    add("tuple of three", (200, 10, 10), [("red", "#ff0000", "extra"), ("blue", "#0000ff", 1, 2)])
    add("tuple with space and hash", (200, 10, 10), [("a", "  #FF0000 "), ("b", "##00ff00"), ("c", "0000FF")])
    add("tuple of wrong length", (200, 10, 10), [("a", "#fff"), ("b", "#ff0000"), ("c", "#ff00000"), ("d", "")])
    add("tuple with bad hex", (200, 10, 10), [("a", "#gggggg")])
    add("tuple with bad hex after good", (200, 10, 10), [("a", "#ff0000"), ("b", "#12345g")])
    add("tuple hex is not a string", (200, 10, 10), [("a", 5), ("b", None), ("d", "#ff0000")])
    add("dict with colour and hex", (200, 10, 10), [{"color": (255, 0, 0), "hex": "#FF0000"}, {"color": [0, 0, 255], "hex": "#0000ff"}])
    add("dict hex is lowered but not fixed", (200, 10, 10), [{"color": (255, 0, 0), "hex": "FF0000"}, {"color": (1, 2, 3), "hex": "Anything"}])
    add("dict colour does not fit the hex", (200, 10, 10), [{"color": (1, 2, 3), "hex": "#ffffff"}])
    add("dict without colour", (200, 10, 10), [{"hex": "#FF0000"}, {"hex": " #00ff00 "}, {"color": None, "hex": "0000FF"}])
    add("dict without colour, wrong hex length", (200, 10, 10), [{"hex": "#FF000"}, {"hex": "#ff0000"}, {"hex": ""}, {"hex": "#"}])
    add("dict without colour, bad hex", (200, 10, 10), [{"hex": "#GGGGGG"}])
    add("dict without colour, upper bad hex", (200, 10, 10), [{"hex": "#ab12ZZ"}])
    add("dict without hex", (200, 10, 10), [{"color": (255, 0, 0)}, {"color": (0, 0, 255), "hex": None}, {"color": (9, 9, 9), "hex": 5}])
    add("dict with extra keys", (200, 10, 10), [{"color": (255, 0, 0), "hex": "#ff0000", "name": "red", "count": 3}])
    add("dict colour as array", (200, 10, 10), [{"color": np.array([255, 0, 0], np.uint8), "hex": "#ff0000"}])
    add("dict colour as floats", (200, 10, 10), [{"color": (255.9, 0.5, 0), "hex": "#ff0000"}, {"color": ("1", "2", "3"), "hex": "#010203"}])
    add("dict colour with a bad element", (200, 10, 10), [{"color": (255, None, 0), "hex": "#ff0000"}])
    add("dict colour not iterable", (200, 10, 10), [{"color": 5, "hex": "#ff0000"}])
    add("dict colour is a string", (200, 10, 10), [{"color": "123", "hex": "#010203"}])
    add("dict colour is a bad string", (200, 10, 10), [{"color": "abc", "hex": "#010203"}])
    add("dict colour is empty (falsy, not None)", (200, 10, 10), [{"color": (), "hex": "#ff0000"}, {"color": (1, 2, 3), "hex": "#010203"}])
    add("mixed", (200, 10, 10), [d((255, 0, 0)), ("blue", "#0000FF"), {"hex": "#00ff00"}, 5, ["x", "#101010"], {"color": (9, 9, 9), "hex": "#090909"}])
    add("mixed order", (0, 0, 0), [("a", "#0a0a0a"), d((20, 20, 20)), ("b", "#050505"), {"hex": "#0f0f0f"}])
    add("cube dicts", (128, 128, 128), cube)
    add("cube tuples", (128, 128, 128), cube_tuples)
    add("cube corner", (10, 10, 10), cube)
    add("cube float base", (127.5, 127.5, 127.5), cube)
    add("cube off grid", (100, 200, 30), cube)
    add("cube top 1", (128, 128, 128), cube, 1)
    add("cube top 0", (128, 128, 128), cube, 0)
    add("cube top 17", (128, 128, 128), cube, 17)
    add("cube top 100", (128, 128, 128), cube, 100)
    add("cube top -1", (128, 128, 128), cube, -1)
    add("cube top -26", (128, 128, 128), cube, -26)
    add("cube top -100", (128, 128, 128), cube, -100)
    add("cube top none", (128, 128, 128), cube, None)
    add("cube top float", (128, 128, 128), cube, 3.0)
    add("cube top string", (128, 128, 128), cube, "3")
    add("cube top bool", (128, 128, 128), cube, True)
    add("cube top keyword default", (128, 128, 128), cube, 10)
    for n in (2, 3, 8, 9, 15, 16, 17, 18, 20, 24, 31, 32, 33, 40, 64, 100):
        colours = [d(c) for c in near[:n]]
        for top_k in (10, 100):
            add(f"{n} colours near ties, top {top_k}", (120, 60, 180), colours, top_k)
    for n in (17, 18, 40, 100):
        add(f"{n} random", (90, 200, 20), [d(c) for c in random_colours[:n]])
    add("120 near ties as tuples", (120, 60, 180), [(f"c{i}", "#%02x%02x%02x" % c) for i, c in enumerate(near)], 120)
    add("duplicates", (5, 5, 5), [d((5, 5, 5))] * 20 + [d((6, 5, 5))] * 5, 30)
    add("all equal 40", (5, 5, 5), [d((7, 7, 7)) for _ in range(40)], 40)
    add("symmetric 24", (128, 128, 128), [d(c) for c in [(128 + a, 128 + b, 128 + c) for a in (-9, 9) for b in (-9, 9) for c in (-9, 9)] * 3], 24)
    add("base as list", [255, 0, 0], cube)
    add("base as array", np.array([255, 0, 0], np.uint8), cube)
    add("base as float array", np.array([255.5, 0.25, 0.0]), cube)
    add("base as strings", ("255", "0", "0"), cube)
    add("base as floats", (254.6, 1.4, 0.5), cube)
    add("base with one value", (255,), cube)
    add("base with two values", (255, 0), cube)
    add("base with four values", (255, 0, 0, 0), cube)
    add("base empty", (), cube)
    add("base none", None, cube)
    add("base with none", (255, None, 0), cube)
    add("base with a bad string", (255, "x", 0), cube)
    add("base errors only when colours are usable", (255, "x", 0), [5])
    add("base with one value, nothing usable", (255,), [5])
    add("base is a number", 100, cube)
    add("base is a float", 127.5, cube[:9])
    add("base is a string", "100", cube)
    add("base is a bad string", "x", cube)
    add("base is a bool", True, cube[:5])
    add("base is a dict", {"a": 1}, cube)
    add("base with a nested list", (1, [2], 3), cube)
    add("colours with one component", (1, 2, 3), [{"color": (5,), "hex": "#a"}, {"color": (200,), "hex": "#b"}, {"color": (2,), "hex": "#c"}])
    add("colours with one component, base with one value", (7,), [{"color": (5,), "hex": "#a"}, {"color": (9,), "hex": "#b"}])
    add("colours with one component, base with two values", (7, 1), [{"color": (5,), "hex": "#a"}, {"color": (9,), "hex": "#b"}])
    add("colours without components, base with one value", (7,), [{"color": (), "hex": "#a"}, {"color": (), "hex": "#b"}])
    add("colours without components", (7, 8, 9), [{"color": (), "hex": "#a"}, {"color": (), "hex": "#b"}])
    add("colours with three components, base with one value", (7,), [{"color": (1, 2, 3), "hex": "#a"}, {"color": (9, 9, 9), "hex": "#b"}])
    add("base negative", (-50, -50, -50), cube)
    add("base large", (1000, 1000, 1000), cube)
    add("colours above 255", (300, 300, 300), [d((256, 256, 256), "#x"), d((0, 0, 0), "#y")])
    add("colours below 0", (0, 0, 0), [d((-5, 0, 0), "#x"), d((5, 0, 0), "#y"), d((0, 4, 0), "#z")])
    add("colours with two components", (0, 0, 0), [{"color": (1, 2), "hex": "#a"}])
    add("colours with four components", (0, 0, 0), [{"color": (1, 2, 3, 4), "hex": "#a"}])
    add("colours with mixed components", (0, 0, 0), [{"color": (1, 2), "hex": "#a"}, {"color": (1, 2, 3), "hex": "#b"}])
    add("input is not changed", (0, 0, 0), [d((9, 9, 9)), d((1, 1, 1))])


def selections() -> None:
    q, m = (10, 20, 30), np.array([200, 100, 0], np.uint8)
    for name, args in [
        ("default scope", (q, m)), ("global", (q, m, "global")), ("none scope", (q, m, None)), ("number scope", (q, m, 5)),
        ("empty scope", (q, m, "")), ("scope as keyword", (q, m, "region")), ("lists", ([1, 2, 3], [4, 5, 6])),
        ("floats", ((1.9, 2.1, 3.5), (254.5, 0.4, 7))), ("big", ((256, 4096, 0), (-1, 0, 0))),
        ("bad q", (None, m)), ("bad m", (q, (1, 2))), ("both bad, q first", ((1, 2), None)),
        ("q has nan", ((1, float("nan"), 3), m)),
    ]:
        record("_build_selection_meta", name, pipeline_utils._build_selection_meta, list(args))

    luts = [{"color": (255, 0, 0), "hex": "#ff0000"}, ("blue", "#0000FF"), {"hex": "#00ff00"}]
    for name, args in [
        ("default", (q, m, luts)), ("top 1", (q, m, luts, 1)), ("top 0", (q, m, luts, 0)), ("top none", (q, m, luts, None)),
        ("no luts", (q, m, [])), ("none luts", (q, m, None)), ("same colour", (q, q, luts)),
        ("bad q", ((1, 2), m, luts)), ("bad m", (q, (1, 2), luts)), ("bad luts", (q, m, [("a", "#zzzzzz")])),
        ("bad q with no luts", ((1, 2), m, [])), ("bad q with unusable luts", ((1, 2), m, [5])),
        ("bad base reached by m only", (q, None, luts)), ("top is a float", (q, m, luts, 1.5)),
        ("grid", ((128, 128, 128), (0, 0, 0), [(f"x{i}", "#%02x%02x%02x" % c) for i, c in enumerate([(r, g, b) for r in (0, 128, 255) for g in (0, 128, 255) for b in (0, 128, 255)])], 20)),
    ]:
        record("_build_dual_recommendations", name, pipeline_utils._build_dual_recommendations, list(args))

    for name, args in [
        ("none cache", (None, "#aabbcc")), ("empty cache", ({}, "#aabbcc")), ("both", ({"selected_quantized_hex": "#111111", "selected_matched_hex": "#222222"}, "#aabbcc")),
        ("only q", ({"selected_quantized_hex": "#111111"}, "#aabbcc")), ("only m", ({"selected_matched_hex": "#222222"}, "#aabbcc")),
        ("q is none", ({"selected_quantized_hex": None, "selected_matched_hex": "#222222"}, "#aabbcc")),
        ("m is none", ({"selected_quantized_hex": "#111111", "selected_matched_hex": None}, "#aabbcc")),
        ("both none", ({"selected_quantized_hex": None, "selected_matched_hex": None}, "#aabbcc")),
        ("q is a number", ({"selected_quantized_hex": 5, "selected_matched_hex": ["#222222"]}, "#aabbcc")),
        ("m is a number", ({"selected_quantized_hex": "#111111", "selected_matched_hex": 5}, "#aabbcc")),
        ("empty strings are strings", ({"selected_quantized_hex": "", "selected_matched_hex": ""}, "#aabbcc")),
        ("default is none", ({}, None)), ("default is a number", ({}, 5)), ("default is a list", (None, ["#aabbcc"])),
        ("default is empty string", ({}, "")), ("default none, cache has q", ({"selected_quantized_hex": "#111111"}, None)),
        ("default none, cache has m", ({"selected_matched_hex": "#222222"}, None)),
        ("default number, m only", ({"selected_matched_hex": "#222222"}, 5)),
        ("cache is zero", (0, "#aabbcc")), ("cache is empty list", ([], "#aabbcc")), ("cache is empty string", ("", "#aabbcc")),
        ("cache is a list", ([1], "#aabbcc")), ("cache is a string", ("abc", "#aabbcc")), ("cache is a number", (5, "#aabbcc")),
        ("cache is true", (True, "#aabbcc")), ("other keys", ({"x": 1, "selected_matched_hex": "#222222"}, "#aabbcc")),
        ("not normalised", ({"selected_quantized_hex": "ABC", "selected_matched_hex": " X "}, "#aabbcc")),
    ]:
        record("_resolve_click_selection_hexes", name, pipeline_utils._resolve_click_selection_hexes, list(args))


def masks() -> None:
    rng = np.random.default_rng(5)
    a = rng.random((3, 4)) < 0.5
    b = rng.random((3, 4)) < 0.5
    c = rng.random((3, 4)) < 0.5
    ones, zeros = np.ones((3, 4), bool), np.zeros((3, 4), bool)

    def add(name: str, *args: Any) -> None:
        case = record("_resolve_highlight_mask", name, pipeline_utils._resolve_highlight_mask, list(args))
        if isinstance(case, dict):
            return
        # Whether the result is one of the arguments (it never is: & makes a new array).
        cases[-1]["is_argument"] = any(case is x for x in args)

    add("default scope, no region", a, b)
    add("global with region", a, b, c, "global")
    add("region with region", a, b, c, "region")
    add("region without region", a, b, None, "region")
    add("region mask only", a, b, c)
    add("scope none", a, b, c, None)
    add("scope number", a, b, c, 5)
    add("scope upper case", a, b, c, "Region")
    add("all true", ones, ones, ones, "region")
    add("all false", zeros, ones, ones, "region")
    add("solid all false", ones, zeros, ones, "region")
    add("region all false", ones, ones, zeros, "region")
    add("global solid all false", ones, zeros)
    add("one pixel", np.ones((1, 1), bool), np.ones((1, 1), bool))
    add("empty", np.zeros((0, 4), bool), np.zeros((0, 4), bool))
    add("empty region", np.zeros((0, 0), bool), np.zeros((0, 0), bool), np.zeros((0, 0), bool), "region")
    add("broadcast rows", rng.random((1, 4)) < 0.5, b)
    add("broadcast columns", a, rng.random((3, 1)) < 0.5)
    add("broadcast both ways", rng.random((1, 4)) < 0.5, rng.random((3, 1)) < 0.5)
    add("broadcast scalar-like", np.ones((1, 1), bool), b)
    add("broadcast with empty", np.ones((1, 4), bool), np.ones((0, 4), bool))
    add("broadcast region", a, b, rng.random((1, 4)) < 0.5, "region")
    add("different rows", np.ones((3, 4), bool), np.ones((4, 4), bool))
    add("different columns", np.ones((3, 4), bool), np.ones((3, 5), bool))
    add("transposed", np.ones((3, 4), bool), np.ones((4, 3), bool))
    add("different region", a, b, np.ones((4, 3), bool), "region")
    add("different region ignored in global", a, b, np.ones((4, 3), bool), "global")
    add("region is not looked at when global", a, b, "anything", "global")
    add("larger", rng.random((20, 30)) < 0.5, rng.random((20, 30)) < 0.5, rng.random((20, 30)) < 0.5, "region")
    add("none match", None, b)
    add("none solid", a, None)


# ---------------------------------------------------------------------------------------------- P04 and P05

REQUIRED = ["matched_rgb", "material_matrix", "mask_solid", "target_w", "target_h", "target_width_mm", "color_conf",
            "color_mode", "quantize_colors"]
DELETE = object()


def base_ctx(h: int = 3, w: int = 4, seed: int = 1, **changes: Any) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    ctx: dict[str, Any] = {
        "matched_rgb": rng.integers(0, 256, (h, w, 3), dtype=np.uint8),
        "material_matrix": rng.integers(0, 5, (h, w, 5), dtype=np.int32),
        "mask_solid": rng.random((h, w)) < 0.6,
        "target_w": w, "target_h": h, "target_width_mm": 60.0,
        "color_conf": {"name": "4-Color", "slots": ["C", "M", "Y", "K"]},
        "color_mode": "4-Color",
        "quantize_colors": 64,
    }
    for key, value in changes.items():
        if value is DELETE:
            ctx.pop(key, None)
        else:
            ctx[key] = value
    return ctx


def run_step(fn: str, name: str, module: Any, ctx: Any) -> None:
    before = pool("in", ctx) if isinstance(ctx, dict) else {}
    case: dict[str, Any] = {"fn": fn, "name": name, "args": [enc(ctx)]}
    if groups(before):
        case["alias"] = groups(before)
    try:
        result = module.run(ctx)
    except Exception as error:
        case["error"] = {"type": type(error).__name__, "message": str(error)}
        case["args_after"] = enc(ctx)
    else:
        case["returns_arg0"] = result is ctx
        written = "p04_s" if fn.startswith("p04") else "p05_s"  # the time of this step is not the same twice
        timings = {k: (SECONDS if k == written else v) for k, v in result["_preview_timings"].items()}
        shown = {**result, "_preview_timings": timings}
        case["result"] = enc(shown)
        cache = result.get("cache")
        after = pool("out", {k: v for k, v in result.items() if k == "preview_rgba"})
        if isinstance(cache, dict):
            after["out.cache"] = cache
            after.update(pool("cache", cache))
        case["identity"] = groups({**before, **after})
        case["ctx_keys"] = list(result)
        case["cache_keys"] = list(cache) if isinstance(cache, dict) else None
    cases.append(case)


def p04() -> None:
    one = base_ctx()
    run_step("p04.run", "required keys only", p04_cache_building, one)
    for key in REQUIRED:
        run_step("p04.run", f"missing {key}", p04_cache_building, base_ctx(**{key: DELETE}))
    run_step("p04.run", "missing the first two keys: the first is named", p04_cache_building, base_ctx(mask_solid=DELETE, matched_rgb=DELETE))
    run_step("p04.run", "missing the last two keys: the first is named", p04_cache_building, base_ctx(quantize_colors=DELETE, color_mode=DELETE))
    run_step("p04.run", "required keys that are none", p04_cache_building, base_ctx(color_conf=None, color_mode=None, quantize_colors=None, target_width_mm=None))
    run_step("p04.run", "empty ctx", p04_cache_building, {})

    full = dict(color_layers=5, layer_height_mm=0.08, model_enable=True, model_only=0, model_threshold=12, model_margin=2.5,
                modeling_mode="high-fidelity", enable_cleanup=False, svg_pixels_per_mm=4.0, hue_weight=0.5, chroma_gate=20,
                use_lut_constrained=1, auto_dynamic_range="yes", material_source="dynamic", backing_color_id=3, is_dark=False,
                lut_metadata={"mode": "x", "n": 3}, lut_match_info={"matched": 12}, preview_colors=["#ffffff", "#000000"],
                slot_names=["a", "b"], pixel_scale=0.4)
    run_step("p04.run", "everything given", p04_cache_building, base_ctx(**full))
    run_step("p04.run", "everything given, other order", p04_cache_building, dict(reversed(list(base_ctx(**full).items()))))
    run_step("p04.run", "defaults are floats", p04_cache_building, base_ctx(hue_weight=DELETE, chroma_gate=DELETE))
    for key, value in [("hue_weight", None), ("hue_weight", 2), ("hue_weight", 0.0), ("chroma_gate", None), ("chroma_gate", 15), ("chroma_gate", 7.5),
                       ("enable_cleanup", None), ("enable_cleanup", 0), ("enable_cleanup", ""), ("enable_cleanup", [0]), ("enable_cleanup", "no"),
                       ("model_enable", None), ("model_enable", 1.5), ("model_enable", {}), ("model_enable", {"a": 1}), ("model_only", []),
                       ("high_precision_3d_preview", None), ("use_lut_constrained", 0.0), ("auto_dynamic_range", "0"),
                       ("material_source", None), ("backing_color_id", None), ("is_dark", None), ("is_dark", 0),
                       ("modeling_mode", None), ("modeling_mode", "pixel"), ("modeling_mode", "vector"), ("color_layers", None),
                       ("target_width_mm", 100), ("target_width_mm", "60"), ("lut_metadata", None), ("debug_data", None), ("lut_match_info", None)]:
        run_step("p04.run", f"{key} = {value!r}", p04_cache_building, base_ctx(**{key: value}))
    run_step("p04.run", "unknown keys are not copied", p04_cache_building, base_ctx(foo=1, bar=[2], pixel_scale_x=3, _preview_timings={"p01_s": 0.25}))

    for pixel_scale in (0.5, 0, None, 1.0, "x", False):
        run_step("p04.run", f"pixel_scale = {pixel_scale!r}", p04_cache_building, base_ctx(pixel_scale=pixel_scale))
    run_step("p04.run", "pixel_scale is the last conditional key before metadata", p04_cache_building,
             base_ctx(pixel_scale=1, material_solver_info={"a": 1}, preview_colors=[1]))

    keys = ["material_solver_info", "material_dynamic_layer_info", "original_material_solver_info", "original_material_dynamic_layer_info"]
    for key in keys:
        run_step("p04.run", f"only {key}", p04_cache_building, base_ctx(**{key: {"layers": 5, "who": key}}))
        run_step("p04.run", f"only {key}, none", p04_cache_building, base_ctx(**{key: None}))
    run_step("p04.run", "all solver keys", p04_cache_building, base_ctx(**{k: {"k": i} for i, k in enumerate(keys)}))
    run_step("p04.run", "all solver keys, reversed", p04_cache_building, base_ctx(**{k: [i] for i, k in reversed(list(enumerate(keys)))}))
    run_step("p04.run", "solver keys that are falsy", p04_cache_building, base_ctx(**{k: v for k, v in zip(keys, [0, "", [], {}])}))
    run_step("p04.run", "solver keys and pixel scale", p04_cache_building, base_ctx(pixel_scale=2, **{keys[1]: {"a": 1}, keys[2]: {"b": 2}}))

    # glb_max_meshes
    for value in (200, 129, 128, 127, 0, -5, 1000, "300", "abc", "", None, 300.7, 128.9, 129.0, float("nan"), True, [3], {"a": 1}, " 400 ", "4_00", 2**70, "１３０"):
        run_step("p04.run", f"pixel with quantize_colors = {value!r}", p04_cache_building, base_ctx(modeling_mode="pixel", quantize_colors=value))
    for mode, high, q in [("high-fidelity", True, 500), ("high-fidelity", False, 500), ("high-fidelity", True, 100), ("vector", 1, 129),
                          (None, True, 129), (None, "x", 129), (None, [], 500), ("pixel", True, 500), ("Pixel", False, 500), ("pixel ", False, 500),
                          ("color-card", True, 150), ("pixel", False, 128), ("pixel", False, 129)]:
        run_step("p04.run", f"mode {mode!r}, high precision {high!r}, quantize {q}", p04_cache_building,
                 base_ctx(modeling_mode=mode, high_precision_3d_preview=high, quantize_colors=q))
    run_step("p04.run", "quantize_colors infinite", p04_cache_building, base_ctx(modeling_mode="pixel", quantize_colors=float("inf")))
    run_step("p04.run", "quantize_colors infinite, not needed", p04_cache_building, base_ctx(quantize_colors=float("inf")))
    run_step("p04.run", "quantize_colors negative infinite", p04_cache_building, base_ctx(high_precision_3d_preview=True, quantize_colors=float("-inf")))

    # quantised images
    q = np.random.default_rng(9).integers(0, 256, (3, 4, 3), dtype=np.uint8)
    q2 = np.random.default_rng(10).integers(0, 256, (3, 4, 3), dtype=np.uint8)
    run_step("p04.run", "quantized_image given", p04_cache_building, base_ctx(quantized_image=q))
    run_step("p04.run", "quantized_image from debug data", p04_cache_building, base_ctx(debug_data={"quantized_image": q}))
    run_step("p04.run", "quantized_image given and debug data", p04_cache_building, base_ctx(quantized_image=q, debug_data={"quantized_image": q2}))
    run_step("p04.run", "quantized_image none, debug data has it", p04_cache_building, base_ctx(quantized_image=None, debug_data={"quantized_image": q}))
    run_step("p04.run", "debug data without it", p04_cache_building, base_ctx(debug_data={"other": q}))
    run_step("p04.run", "debug data is empty", p04_cache_building, base_ctx(debug_data={}))
    run_step("p04.run", "debug data is falsy", p04_cache_building, base_ctx(debug_data=0))
    run_step("p04.run", "debug data is a list", p04_cache_building, base_ctx(debug_data=[1]))
    run_step("p04.run", "original_quantized_image given", p04_cache_building, base_ctx(original_quantized_image=q2))
    run_step("p04.run", "original_quantized_image none", p04_cache_building, base_ctx(original_quantized_image=None))
    run_step("p04.run", "both quantized images and debug data", p04_cache_building,
             base_ctx(quantized_image=q, original_quantized_image=q2, debug_data={"quantized_image": q2, "x": 1}))
    run_step("p04.run", "quantized_image is the debug image", p04_cache_building, base_ctx(quantized_image=q, debug_data={"quantized_image": q}))
    run_step("p04.run", "original quantized image is the quantized image", p04_cache_building, base_ctx(quantized_image=q, original_quantized_image=q))

    # original arrays
    other = np.random.default_rng(12).integers(0, 256, (3, 4, 3), dtype=np.uint8)
    other_m = np.random.default_rng(13).integers(0, 3, (3, 4, 5), dtype=np.int32)
    run_step("p04.run", "original_matched_rgb given", p04_cache_building, base_ctx(original_matched_rgb=other))
    run_step("p04.run", "height_identity_rgb given", p04_cache_building, base_ctx(height_identity_rgb=other))
    run_step("p04.run", "original_matched_rgb is none", p04_cache_building, base_ctx(original_matched_rgb=None))
    run_step("p04.run", "height_identity_rgb is none", p04_cache_building, base_ctx(height_identity_rgb=None))
    run_step("p04.run", "height_identity_rgb is none, original given", p04_cache_building, base_ctx(original_matched_rgb=other, height_identity_rgb=None))
    run_step("p04.run", "both given",p04_cache_building, base_ctx(original_matched_rgb=other, height_identity_rgb=other[::-1].copy()))
    run_step("p04.run", "original_material_matrix given", p04_cache_building, base_ctx(original_material_matrix=other_m))
    ctx_alias = base_ctx()
    ctx_alias["original_matched_rgb"] = ctx_alias["matched_rgb"]
    ctx_alias["height_identity_rgb"] = ctx_alias["matched_rgb"]
    ctx_alias["original_material_matrix"] = ctx_alias["material_matrix"]
    run_step("p04.run", "original arrays given as the same arrays", p04_cache_building, ctx_alias)
    ctx_alias = base_ctx(original_matched_rgb=other)
    ctx_alias["height_identity_rgb"] = ctx_alias["original_matched_rgb"]
    run_step("p04.run", "height identity is the original", p04_cache_building, ctx_alias)
    ctx_alias = base_ctx()
    ctx_alias["quantized_image"] = ctx_alias["matched_rgb"]
    run_step("p04.run", "quantized image is the matched image", p04_cache_building, ctx_alias)
    ctx_alias = base_ctx()
    ctx_alias["debug_data"] = {"quantized_image": ctx_alias["matched_rgb"], "colors": ctx_alias["color_conf"]}
    run_step("p04.run", "debug image is the matched image", p04_cache_building, ctx_alias)

    # pixels
    for h, w in [(1, 1), (1, 5), (5, 1), (6, 9), (0, 0), (0, 4), (4, 0)]:
        run_step("p04.run", f"{h} x {w}", p04_cache_building, base_ctx(h, w, seed=h * 10 + w))
    for h, w in [(3, 4), (2, 2), (1, 1), (0, 0)]:
        for kind in ("all solid", "all transparent"):
            ctx = base_ctx(h, w, seed=4)
            ctx["mask_solid"] = np.full((h, w), kind == "all solid")
            run_step("p04.run", f"{h} x {w}, {kind}", p04_cache_building, ctx)
    run_step("p04.run", "alpha stays zero outside the mask", p04_cache_building,
             base_ctx(5, 5, seed=21, matched_rgb=np.full((5, 5, 3), 255, np.uint8), mask_solid=np.eye(5, dtype=bool)))
    run_step("p04.run", "target size differs from the arrays", p04_cache_building, base_ctx(target_w=5, target_h=3))
    run_step("p04.run", "target size differs in the other way", p04_cache_building, base_ctx(target_w=4, target_h=2))
    run_step("p04.run", "target size zero but arrays are not", p04_cache_building, base_ctx(target_w=0, target_h=0))
    run_step("p04.run", "target height is a float", p04_cache_building, base_ctx(target_h=3.0))
    run_step("p04.run", "target width is none", p04_cache_building, base_ctx(target_w=None))
    run_step("p04.run", "target width is a string", p04_cache_building, base_ctx(target_w="4"))
    run_step("p04.run", "target size is negative", p04_cache_building, base_ctx(target_h=-1))
    run_step("p04.run", "matched has four channels", p04_cache_building, base_ctx(matched_rgb=np.zeros((3, 4, 4), np.uint8), mask_solid=np.ones((3, 4), bool)))
    run_step("p04.run", "matched has four channels, nothing solid", p04_cache_building, base_ctx(matched_rgb=np.zeros((3, 4, 4), np.uint8), mask_solid=np.zeros((3, 4), bool)))
    run_step("p04.run", "mask has other size", p04_cache_building, base_ctx(mask_solid=np.ones((4, 3), bool)))
    run_step("p04.run", "matched has other size", p04_cache_building, base_ctx(matched_rgb=np.zeros((4, 3, 3), np.uint8), mask_solid=np.ones((3, 4), bool)))
    run_step("p04.run", "matched has other size, nothing solid", p04_cache_building, base_ctx(matched_rgb=np.zeros((4, 3, 3), np.uint8), mask_solid=np.zeros((3, 4), bool)))
    run_step("p04.run", "bigger mask", p04_cache_building, base_ctx(18, 20, seed=3))
    run_step("p04.run", "int material matrix types", p04_cache_building, base_ctx(material_matrix=np.arange(3 * 4 * 2, dtype=np.int64).reshape(3, 4, 2)))
    run_step("p04.run", "uint8 material matrix", p04_cache_building, base_ctx(material_matrix=np.arange(3 * 4 * 2, dtype=np.uint8).reshape(3, 4, 2)))
    run_step("p04.run", "int16 material matrix, original is another", p04_cache_building,
             base_ctx(material_matrix=np.arange(3 * 4 * 2, dtype=np.int16).reshape(3, 4, 2), original_material_matrix=np.arange(3 * 4 * 3, dtype=np.int8).reshape(3, 4, 3)))

    # timings
    run_step("p04.run", "timings are added", p04_cache_building, base_ctx(_preview_timings={"p01_s": 0.25, "p03_s": 1}))
    run_step("p04.run", "timings p04_s is replaced", p04_cache_building, base_ctx(_preview_timings={"p04_s": 99, "p05_s": 7}))
    run_step("p04.run", "timings are empty", p04_cache_building, base_ctx(_preview_timings={}))
    run_step("p04.run", "timings are none", p04_cache_building, base_ctx(_preview_timings=None))
    run_step("p04.run", "timings are a list", p04_cache_building, base_ctx(_preview_timings=[]))
    run_step("p04.run", "timings are a number", p04_cache_building, base_ctx(_preview_timings=5))
    run_step("p04.run", "timings are a string", p04_cache_building, base_ctx(_preview_timings="x"))
    run_step("p04.run", "timings are first in ctx", p04_cache_building, {"_preview_timings": {}, **base_ctx()})
    run_step("p04.run", "ctx has other output keys", p04_cache_building, base_ctx(preview_rgba="old", cache="old", color_palette=[1]))
    run_step("p04.run", "ctx is a list", p04_cache_building, [])
    run_step("p04.run", "ctx is none", p04_cache_building, None)


def p05() -> None:
    rng = np.random.default_rng(31)
    rgb = image(rng, 6, 7, palette=4)
    mask = rng.random((6, 7)) < 0.7
    cache = {"matched_rgb": rgb, "mask_solid": mask, "other": 1}
    run_step("p05.run", "normal", p05_palette_extraction, {"cache": cache})
    run_step("p05.run", "ctx keeps its keys", p05_palette_extraction, {"x": 1, "cache": dict(cache), "y": [2]})
    run_step("p05.run", "cache has a palette", p05_palette_extraction, {"cache": {"color_palette": [1], "matched_rgb": rgb, "mask_solid": mask, "z": 0}})
    run_step("p05.run", "cache has a palette, nothing to extract", p05_palette_extraction, {"cache": {"color_palette": [1], "matched_rgb": rgb}})
    run_step("p05.run", "empty cache", p05_palette_extraction, {"cache": {}})
    run_step("p05.run", "no mask", p05_palette_extraction, {"cache": {"matched_rgb": rgb}})
    run_step("p05.run", "mask none", p05_palette_extraction, {"cache": {"matched_rgb": rgb, "mask_solid": None}})
    run_step("p05.run", "transparent", p05_palette_extraction, {"cache": {"matched_rgb": rgb, "mask_solid": np.zeros((6, 7), bool)}})
    run_step("p05.run", "all solid", p05_palette_extraction, {"cache": {"matched_rgb": rgb, "mask_solid": np.ones((6, 7), bool)}})
    run_step("p05.run", "four channels", p05_palette_extraction, {"cache": {"matched_rgb": image(rng, 6, 7, palette=3, channels=4), "mask_solid": mask}})
    run_step("p05.run", "empty image", p05_palette_extraction, {"cache": {"matched_rgb": np.zeros((0, 0, 3), np.uint8), "mask_solid": np.zeros((0, 0), bool)}})
    run_step("p05.run", "mask of other size", p05_palette_extraction, {"cache": {"matched_rgb": rgb, "mask_solid": np.ones((5, 7), bool)}})
    run_step("p05.run", "cache is none", p05_palette_extraction, {"cache": None})
    run_step("p05.run", "cache is missing", p05_palette_extraction, {"x": 1})
    run_step("p05.run", "ctx is empty", p05_palette_extraction, {})
    run_step("p05.run", "cache is a list", p05_palette_extraction, {"cache": []})
    run_step("p05.run", "cache is a list with items", p05_palette_extraction, {"cache": [1]})
    run_step("p05.run", "cache is a string", p05_palette_extraction, {"cache": "abc"})
    run_step("p05.run", "cache is a number", p05_palette_extraction, {"cache": 5})
    run_step("p05.run", "cache is zero", p05_palette_extraction, {"cache": 0})
    run_step("p05.run", "timings are added", p05_palette_extraction, {"cache": dict(cache), "_preview_timings": {"p01_s": 0.5, "p04_s": 0.125}})
    run_step("p05.run", "timings are replaced", p05_palette_extraction, {"cache": dict(cache), "_preview_timings": {"p05_s": 7}})
    run_step("p05.run", "timings are none", p05_palette_extraction, {"cache": dict(cache), "_preview_timings": None})
    run_step("p05.run", "timings are a list", p05_palette_extraction, {"cache": dict(cache), "_preview_timings": []})
    run_step("p05.run", "timings are a string", p05_palette_extraction, {"cache": dict(cache), "_preview_timings": "x"})
    run_step("p05.run", "timings are empty", p05_palette_extraction, {"cache": dict(cache), "_preview_timings": {}})
    ties = np.array([[3, 3, 3], [1, 1, 1], [2, 2, 2], [0, 0, 0]], np.uint8)[np.arange(24) % 4].reshape(4, 6, 3)
    run_step("p05.run", "ties", p05_palette_extraction, {"cache": {"matched_rgb": ties, "mask_solid": np.ones((4, 6), bool)}})
    many = np.stack([np.arange(40, dtype=np.uint8) * 5, np.arange(40, dtype=np.uint8)[::-1], np.zeros(40, np.uint8)], 1)
    run_step("p05.run", "forty equal colours", p05_palette_extraction, {"cache": {"matched_rgb": np.repeat(many, 3, axis=0).reshape(8, 15, 3), "mask_solid": np.ones((8, 15), bool)}})
    # The step runs on the output of P04.
    chained = base_ctx(6, 7, seed=41)
    p04_cache_building.run(chained)
    chained["_preview_timings"]["p04_s"] = 0.25  # the real time differs from run to run
    run_step("p05.run", "after p04", p05_palette_extraction, chained)
    chained = base_ctx(6, 7, seed=42, pixel_scale=1, _preview_timings={"p01_s": 1})
    p04_cache_building.run(chained)
    chained["_preview_timings"]["p04_s"] = 0.25
    run_step("p05.run", "after p04 with timings", p05_palette_extraction, chained)
    chained = base_ctx(3, 3, seed=43, mask_solid=np.zeros((3, 3), bool))
    p04_cache_building.run(chained)
    chained["_preview_timings"]["p04_s"] = 0.25
    run_step("p05.run", "after p04, nothing solid", p05_palette_extraction, chained)


# ---------------------------------------------------------------------------------------------- casts
# Added after the first version, for tests/fixtures/rasterpipe/utils/casts.json. cases.json is not changed.
# An image that is not uint8 goes through np.asarray(x, dtype=np.uint8) in P04 (original_matched_rgb and
# height_identity_rgb) and in extract_color_palette, and through preview_rgba[mask, :3] = matched_rgb[mask]
# in P04. Casts of NaN, infinities and values out of range are undefined in C, so the reference is what
# NumPy does on THIS machine (macOS arm64, the oracle's NumPy). It must not be taken for x86.
CAST_INTS = {
    "uint8": [0, 1, 127, 128, 254, 255],
    "int8": [-128, -127, -1, 0, 1, 127],
    "uint16": [0, 1, 255, 256, 257, 65535],
    "int16": [-32768, -257, -256, -255, -129, -1, 0, 255, 256, 257, 32767],
    "uint32": [0, 255, 256, 65535, 65536, 2**31, 2**32 - 256, 2**32 - 1],
    "int32": [-(2**31), -65537, -257, -256, -1, 0, 255, 256, 65536, 2**31 - 1],
    "uint64": [0, 255, 256, 2**32, 2**32 + 5, 2**63, 2**64 - 256, 2**64 - 1],
    "int64": [-(2**63), -(2**40) - 1, -257, -1, 0, 255, 256, 2**32, 2**32 + 5, 2**40 + 7, 2**63 - 1],
}
CAST_FLOATS = [0.0, -0.0, 0.5, 0.99, 1.0, 1.5, 2.5, 127.5, 254.9, 255.0, 255.5, 255.99, 256.0, 256.5, 257.0, 300.7,
               511.9, -0.5, -0.99, -1.0, -1.5, -1.9, -2.0, -127.9, -128.0, -129.0, -255.0, -256.0, -300.5, 65535.0,
               65536.0, 1e5, -1e5, 2147483647.0, 2147483648.0, -2147483648.0, -2147483649.0, 4294967295.0,
               4294967296.0, 4294967297.0, 1e10, -1e10, 1e19, -1e19, 3e38, float("nan"), float("inf"), float("-inf")]


def enc2(value: Any) -> Any:
    """enc() that also writes the NaN and infinities in float arrays."""
    if isinstance(value, np.ndarray):
        data = value.ravel()
        data = data.astype(np.uint8) if data.dtype == np.bool_ else data
        items = data.tolist()
        if data.dtype.kind == "f":
            items = [x if math.isfinite(x) else {"$float": str(x)} for x in items]
        return {"$array": {"dtype": value.dtype.name, "shape": list(value.shape), "data": items}}
    if isinstance(value, (list, tuple)):
        return [enc2(v) for v in value]
    if isinstance(value, dict):
        return {"$dict": [[k, enc2(v)] for k, v in value.items()]}
    return enc(value)


def cast_image(dtype: str) -> np.ndarray:
    values = CAST_INTS.get(dtype, CAST_FLOATS)
    values = values + [values[-1]] * (-len(values) % 3)
    return np.array(values, dtype=dtype).reshape(1, len(values) // 3, 3)


def cast_case(name: str, module: Any, ctx: dict[str, Any], fn: str) -> None:
    import warnings

    before = pool("in", ctx)
    case: dict[str, Any] = {"fn": fn, "name": name, "args": [enc2(ctx)]}
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        try:
            result = module.run(ctx) if hasattr(module, "run") else module(ctx)
        except Exception as error:
            case["error"] = {"type": type(error).__name__, "message": str(error)}
            case["args_after"] = enc2(ctx)
        else:
            if fn == "p04.run":
                result["_preview_timings"] = {k: SECONDS for k in result["_preview_timings"]}
                after = pool("out", {"preview_rgba": result["preview_rgba"]})
                after.update(pool("cache", result["cache"]))
                case["identity"] = groups({**before, **after})
            case["result"] = enc2(result)
    case["warnings"] = sorted({f"{w.category.__name__}: {w.message}" for w in caught})
    cases_cast.append(case)


cases_cast: list[dict[str, Any]] = []


def casts() -> None:
    for dtype in [*CAST_INTS, "float32", "float64"]:
        image_ = cast_image(dtype)
        k = image_.shape[1]
        small = np.random.default_rng(1).integers(0, 256, (1, k, 3), dtype=np.uint8)
        base = dict(material_matrix=np.zeros((1, k, 5), np.int32), mask_solid=np.ones((1, k), bool),
                    target_w=k, target_h=1, target_width_mm=60.0, color_conf={"n": 1}, color_mode="m", quantize_colors=4)
        cast_case(f"p04 matched_rgb {dtype}", p04_cache_building, {"matched_rgb": image_, **base}, "p04.run")
        cast_case(f"p04 original_matched_rgb {dtype}", p04_cache_building,
                  {"matched_rgb": small, "original_matched_rgb": image_, **base}, "p04.run")
        cast_case(f"p04 height_identity_rgb {dtype}", p04_cache_building,
                  {"matched_rgb": small, "height_identity_rgb": image_, **base}, "p04.run")
        cast_case(f"palette {dtype}", pipeline_utils.extract_color_palette,
                  {"matched_rgb": image_, "mask_solid": np.ones((1, k), bool)}, "extract_color_palette")
        # Only a part of the image is solid: the other pixels are not cast to the preview.
        half = np.zeros((1, k), bool)
        half[:, ::2] = True
        cast_case(f"p04 half solid {dtype}", p04_cache_building, {"matched_rgb": image_, **{**base, "mask_solid": half}}, "p04.run")
        cast_case(f"palette half solid {dtype}", pipeline_utils.extract_color_palette,
                  {"matched_rgb": image_, "mask_solid": half}, "extract_color_palette")
    # Shapes of the other dimensions with a float image: three channels are the only ones the product has.
    f = np.arange(12, dtype=np.float32).reshape(2, 2, 3) * 30.5
    cast_case("p04 float32 2x2", p04_cache_building,
              dict(matched_rgb=f, material_matrix=np.zeros((2, 2, 5), np.int32), mask_solid=np.array([[1, 0], [1, 1]], bool),
                   target_w=2, target_h=2, target_width_mm=60.0, color_conf={}, color_mode="m", quantize_colors=4), "p04.run")
    OUT.mkdir(parents=True, exist_ok=True)
    lines = ",\n".join(json.dumps(case, ensure_ascii=False, allow_nan=False) for case in cases_cast)
    (OUT / "casts.json").write_text(f'{{"seconds": {json.dumps(SECONDS)}, "cases": [\n{lines}\n]}}\n', encoding="utf-8")
    print(len(cases_cast), "cast cases")


def main() -> None:
    colours()
    heights()
    palettes()
    ensure()
    recommendations()
    selections()
    masks()
    p04()
    p05()
    # One case per line: save_json would put every array element on its own line.
    OUT.mkdir(parents=True, exist_ok=True)
    lines = ",\n".join(json.dumps(case, ensure_ascii=False, allow_nan=False) for case in cases)
    (OUT / "cases.json").write_text(f'{{"seconds": {json.dumps(SECONDS)}, "cases": [\n{lines}\n]}}\n', encoding="utf-8")
    casts()
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic input", license="AGPL-3.0-only")
    print(len(cases), "cases,", (OUT / "cases.json").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
