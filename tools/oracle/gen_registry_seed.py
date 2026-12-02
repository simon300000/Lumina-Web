# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/resource_seed.py, core/filament_display.py and core/lut_board_preview.py.

All inputs are made here. Run with ``tools/oracle/run.sh python tools/oracle/gen_registry_seed.py``.

Each case saves the input and the result of the original function (or the class and message of its
error). The seed cases run on a real directory below ``build/oracle/data/registry_seed`` (the current
directory of the process is that directory, so paths in messages are relative, as in the browser).
Every run makes new directories there; nothing is deleted.
"""
from __future__ import annotations

import os

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

# The browser version has no environment variables, so the original must run without them too.
for _name in list(os.environ):
    if _name.startswith("LUMINA_"):
        del os.environ[_name]

import base64
import copy
import hashlib
import json
import math
import re
import tempfile
from pathlib import Path
from typing import Any, Callable

import numpy as np

deterministic()

from core import filament_display as fd_module
from core import lut_board_preview as board_module
from core import resource_seed

OUT = FIXTURES / "registry_seed"
WORK = DATA / "registry_seed"
WORK.mkdir(parents=True, exist_ok=True)


def roundtrip(value: Any) -> Any:
    """What the Web test reads back from the saved JSON."""
    return json.loads(json.dumps(value))


def sanitize(value: Any) -> Any:
    """JSON cannot hold NaN or infinity: they become {"float": "nan" | "inf" | "-inf"} (the Web test does the same)."""
    if isinstance(value, float) and not math.isfinite(value):
        return {"float": "nan" if math.isnan(value) else "inf" if value > 0 else "-inf"}
    if isinstance(value, dict):
        return {key: sanitize(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize(item) for item in value]
    return value


def outcome(fn: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"value": sanitize(fn())}
    except Exception as exc:  # noqa: BLE001 - the class and message are the reference
        return {"error": type(exc).__name__, "message": str(exc)}


# ---------------------------------------------------------------------------------------------------------
# core/lut_board_preview.py
# ---------------------------------------------------------------------------------------------------------

def colors(count: int, salt: int = 0) -> np.ndarray:
    index = np.arange(count, dtype=np.int64) + salt
    return np.stack([(index * 37 + 11) % 256, (index * 91 + 5) % 256, (index * 13 + 200) % 256], axis=1).astype(np.uint8)


def encode_array(array: np.ndarray) -> dict[str, Any]:
    """The little-endian bytes in C order."""
    data = np.ascontiguousarray(array).astype(array.dtype.newbyteorder("<"), copy=False).tobytes()
    return {"dtype": array.dtype.name, "shape": list(array.shape), "b64": base64.b64encode(data).decode("ascii")}


board_cases: list[dict[str, Any]] = []


def add_board(name: str, array: np.ndarray, mode: str | None, metadata: dict[str, Any] | None = None) -> None:
    metadata = roundtrip(metadata or {})
    board_cases.append({
        "name": name, "array": encode_array(array), "mode": mode, "metadata": metadata,
        "result": outcome(lambda: board_module.lut_board_preview(array, mode, copy.deepcopy(metadata))),
    })


add_board("bw 32", colors(32), "BW (Black & White)")
add_board("bw 32 with alias", colors(32, 3), "BW")
legacy = colors(36, 7)
legacy[32:] = 0
add_board("bw 36 legacy window", legacy, "BW (Black & White)")
add_board("bw 36 legacy window 2-color", legacy, "2-Color")
add_board("bw 36 legacy window 2色", legacy, "2色")
add_board("bw 36 legacy window casefold", legacy, "2-COLOR")
add_board("bw 36 with a pixel in the padding", colors(36, 7), "BW (Black & White)")
add_board("no mode, 32", colors(32), None)
add_board("empty mode, 36 zero padded", legacy, "")
add_board("4 color 1024", colors(1024), "4-Color")
add_board("4 color cmyw 1024", colors(1024, 5), "4-Color (CMYW)")
add_board("6 color 1296", colors(1296), "6-Color (CMYWGK 1296)")
add_board("6 color rybw 1296 with metadata", colors(1296, 9), "6-Color (RYBWGK 1296)",
          {"block_size_mm": 5, "gap_mm": 0.84})
add_board("5 color extended 2468", colors(2468), "5-Color Extended")
add_board("5 color extended 1024 page", colors(1024), "5-Color Extended")
add_board("5 color extended 1444 page", colors(1444, 4), "5-Color Extended")
add_board("5 color 1024 alias", colors(1024, 2), "5-Color")
add_board("5色 1444 alias", colors(1444, 2), "5色")
add_board("5 color (extended) 1444, other metadata", colors(1444), "5-Color (Extended)", {"page_index": 7, "total_pages": 9})
add_board("5 color extended 1000 (not a page)", colors(1000), "5-Color Extended")
add_board("8 color 2738", colors(2738), "8-Color Max")
add_board("8 color page 1 of 2", colors(1369), "8-Color Max", {"page_index": 1, "total_pages": 2})
add_board("8 color page 2 of 2", colors(1369, 100), "8-Color", {"page_index": 2, "total_pages": 2})
add_board("8 color page 3 of 2", colors(1369), "8-Color Max", {"page_index": 3, "total_pages": 2})
add_board("8 color page 0 of 2", colors(1369), "8-Color Max", {"page_index": 0, "total_pages": 2})
add_board("8 color page of 3 pages", colors(1369), "8-Color Max", {"page_index": 1, "total_pages": 3})
add_board("8 color page, wrong count", colors(1000), "8-Color Max", {"page_index": 1, "total_pages": 2})
add_board("8 color page, bool page index", colors(1369), "8-Color Max", {"page_index": True, "total_pages": 2})
add_board("8 color page, float page index", colors(1369), "8-Color Max", {"page_index": 1.0, "total_pages": 2})
add_board("8 color page of 24 (first)", colors(1369), "8-Color Max", {"page_index": 1, "total_pages": 24})
add_board("8 color page of 24 (last)", colors(8**5 - 23 * 1369, 3), "8-Color Max", {"page_index": 24, "total_pages": 24})
add_board("8 color page of 24 (middle)", colors(1369, 8), "8-Color Max", {"page_index": 12, "total_pages": 24})
add_board("8 color full 32768", colors(8**5), "8-Color Max")
add_board("8 color 2738 with page metadata", colors(2738), "8-Color Max", {"page_index": 1, "total_pages": 2})
add_board("6 color page metadata is ignored", colors(1296), "6-Color", {"page_index": 1, "total_pages": 2})
add_board("merged 2738", colors(2738), "Merged")
add_board("merged 5-color name", colors(1024), "Merged 5-Color")
add_board("predictive source", colors(1024), "4-Color", {"source_kind": "predictive_model"})
add_board("predictive source not a string", colors(1024), "4-Color", {"source_kind": 5})
add_board("source kind null", colors(1024), "4-Color", {"source_kind": None})
add_board("unknown mode 100 colors", colors(100), "Mystery")
add_board("unknown mode 1 color", colors(1), "Mystery")
add_board("unknown mode 2 colors", colors(2), None)
add_board("unknown mode 10 colors", colors(10), "Mystery")
add_board("unknown mode 5000 colors (sampled)", colors(5000), "Mystery")
add_board("unknown mode 2401 colors (49 side)", colors(2401), "Mystery")
add_board("unknown mode 2304 colors (48 side)", colors(2304), "Mystery")
add_board("32 colors without a mode", colors(32), "")
add_board("1024 colors without a mode", colors(1024), "")
add_board("6 color substring fallback", colors(1296), "My 6-Color board")
add_board("block size fields", colors(32), "BW", {"block_size_mm": 7, "gap_mm": 1.5})
add_board("block size keys without mm", colors(32), "BW", {"block_size": 3.3, "gap": 0.2})
add_board("block size null", colors(32), "BW", {"block_size_mm": None, "block_size": 9})
add_board("block size zero", colors(32), "BW", {"block_size_mm": 0})
add_board("block size 100", colors(32), "BW", {"block_size_mm": 100, "gap_mm": 100})
add_board("block size 101", colors(32), "BW", {"block_size_mm": 101, "gap_mm": 101})
add_board("block size bool", colors(32), "BW", {"block_size_mm": True, "gap_mm": False})
add_board("block size string", colors(32), "BW", {"block_size_mm": "5", "gap_mm": "1"})
add_board("block size tiny", colors(32), "BW", {"block_size_mm": 0.1, "gap_mm": 0.01})
add_board("block size float integral", colors(32), "BW", {"block_size_mm": 5.0, "gap_mm": 2.0})
add_board("block size big int", colors(32), "BW", {"block_size_mm": 2**70, "gap_mm": -3})
add_board("block size negative", colors(32), "BW", {"block_size_mm": -1.0, "gap_mm": -0.5})
# Other dtypes and shapes
add_board("uint16 values", colors(32).astype(np.uint16), "BW")
add_board("uint16 values too large", (colors(32).astype(np.uint16) + 1000), "BW")
add_board("uint32 values", colors(1024).astype(np.uint32), "4-Color")
add_board("uint64 values", colors(32).astype(np.uint64), "BW")
add_board("uint64 value too large", np.array([2**63, 1, 2] * 32, dtype=np.uint64), "BW")
add_board("int8 values with negatives", np.array([-1, 5, 6] * 32, dtype=np.int8), "BW")
add_board("int8 values", np.array([1, 5, 6] * 32, dtype=np.int8), "BW")
add_board("int16 values", colors(32).astype(np.int16), "BW")
add_board("int32 values", colors(32).astype(np.int32), "BW")
add_board("int64 values", colors(32).astype(np.int64), "BW")
add_board("int64 value 256", np.array([256, 1, 2] * 32, dtype=np.int64), "BW")
add_board("float64 values", colors(32).astype(np.float64), "BW")
add_board("float32 truncation", colors(32).astype(np.float32) + np.float32(0.75), "BW")
add_board("float64 255.0", np.full((32, 3), 255.0), "BW")
add_board("float64 255.5", np.full((32, 3), 255.5), "BW")
add_board("float64 minus zero", np.full((32, 3), -0.0), "BW")
add_board("float64 slightly negative", np.full((32, 3), -0.001), "BW")
add_board("float16 values", (colors(32).astype(np.float16) / 2), "BW")
add_board("float64 nan", np.where(np.arange(96).reshape(32, 3) == 5, np.nan, 3.0), "BW")
add_board("float64 inf", np.where(np.arange(96).reshape(32, 3) == 5, np.inf, 3.0), "BW")
add_board("float64 -inf", np.where(np.arange(96).reshape(32, 3) == 5, -np.inf, 3.0), "BW")
add_board("bool values", np.ones((32, 3), dtype=bool), "BW")
add_board("flat uint8", colors(32).reshape(-1), "BW")
add_board("flat uint8 length not a multiple of 3", np.arange(100, dtype=np.uint8), "BW")
add_board("empty", np.zeros((0, 3), dtype=np.uint8), "BW")
add_board("empty flat", np.zeros(0, dtype=np.uint8), "BW")
add_board("scalar", np.array(5, dtype=np.uint8), "BW")
add_board("three values", np.array([1, 2, 3], dtype=np.uint8), None)
add_board("rows of four", np.zeros((24, 4), dtype=np.uint8), "BW")
add_board("rows of two (size ok)", np.zeros((48, 2), dtype=np.uint8), "BW")
add_board("3-dimensional last axis 3", colors(32).reshape(2, 16, 3), "BW")
add_board("3-dimensional last axis not 3", colors(32).reshape(32, 3, 1), "BW")
add_board("two columns of three", colors(32).reshape(3, 32), "BW")
add_board("one row of 96", colors(32).reshape(1, 96), "BW")
add_board("column of 3", colors(1).reshape(3, 1), "BW")
# Index boards with a single color or odd geometry
add_board("index 3 colors", colors(3), "Mystery")
add_board("index 4 colors", colors(4), "Mystery")
add_board("index 5 colors", colors(5), "Mystery")
add_board("index 49 colors", colors(49), "Mystery")
add_board("index 50 colors", colors(50), "Mystery")
add_board("index 2402 colors", colors(2402), "Mystery")
add_board("index 70000 colors", colors(70000), "Mystery")
add_board("4 color 1000 colors", colors(1000), "4-Color")
add_board("6 color 1295 colors", colors(1295), "6-Color")
add_board("1444 colors 4-Color", colors(1444), "4-Color")
add_board("2468 colors unknown mode", colors(2468), "Mystery")
add_board("2738 colors unknown mode", colors(2738), "Mystery")
add_board("32768 colors unknown mode", colors(8**5), "Mystery")
add_board("32 colors 8-Color", colors(32), "8-Color Max")
add_board("1024 colors 8-Color", colors(1024), "8-Color Max")
add_board("1024 colors, 8 color page of 24 metadata", colors(1024), "8-Color Max", {"page_index": 1, "total_pages": 24})
add_board("page metadata big ints", colors(1369), "8-Color Max", {"page_index": 2**70, "total_pages": 2**70})
add_board("page metadata strings", colors(1369), "8-Color Max", {"page_index": "1", "total_pages": "2"})

# published_lut_board()
published_cases: list[dict[str, Any]] = []


def add_published(name: str, value: Any) -> None:
    value = roundtrip(value)
    published_cases.append({
        "name": name, "input": value,
        "result": outcome(lambda: board_module.published_lut_board(copy.deepcopy(value))),
    })


def good_board(count: int = 1024, mode: str = "4-Color", metadata: dict[str, Any] | None = None) -> dict[str, Any]:
    return board_module.lut_board_preview(colors(count), mode, metadata or {})["lut_board_preview"]


good = good_board()
good_index = good_board(100, "Mystery")
good_five = good_board(2468, "5-Color Extended")
good_full = good_board(8**5, "8-Color Max")
good_eight_page = good_board(1369, "8-Color Max", {"page_index": 2, "total_pages": 2})
add_published("valid board", good)
add_published("valid index", good_index)
add_published("valid five", good_five)
add_published("valid full (24 pages)", good_full)
add_published("valid eight page", good_eight_page)
add_published("valid with extra keys", {**good, "extra": 1, "pages": [{**good["pages"][0], "extra": 2}]})
for _name, _value in [
    ("none", None), ("list", []), ("string", "five"), ("number", 5), ("empty dict", {}),
]:
    add_published(f"not a board: {_name}", _value)
for _family in ("five", "eight", "full", "board", "index", "Board", "", None, 5, ["board"], {"a": 1}):
    add_published(f"family {_family!r}", {**good, "family": _family})
add_published("family missing", {k: v for k, v in good.items() if k != "family"})
for _size in (0, 1, 2, 24, 25, -1, True, False, 2.0, 1.5, "2", None, 2**70, [1]):
    add_published(f"set_size {_size!r}", {**good, "set_size": _size})
add_published("set_size missing", {k: v for k, v in good.items() if k != "set_size"})
for _pages in (None, [], {}, "x", [None], [[]], [good["pages"][0]] * 2, ["x"], [1]):
    add_published(f"pages {_pages!r}", {**good, "set_size": 1, "pages": _pages})
add_published("more pages than the set size", {**good_five, "set_size": 1})
add_published("two pages with set size 2", good_five)
add_published("pages repeated number", {**good_five, "pages": [good_five["pages"][0], good_five["pages"][0]]})
add_published("pages numbers decreasing", {**good_five, "pages": [good_five["pages"][1], good_five["pages"][0]]})
add_published("pages number above set", {**good_five, "set_size": 2, "pages": [{**good_five["pages"][0], "number": 3}]})
add_published("pages number in gap", {**good_full, "pages": [{**good_full["pages"][0], "number": 1}, {**good_full["pages"][1], "number": 5}]})


def page_with(**changes: Any) -> dict[str, Any]:
    page = {**good["pages"][0]}
    for key, value in changes.items():
        if value is KeyError:
            del page[key]
        else:
            page[key] = value
    return {**good, "pages": [page]}


for _key, _values in {
    "number": (0, 2, -1, True, 1.0, "1", None, KeyError, 2**70),
    "rows": (0, 1, 32, 65536, 65537, True, 32.0, "32", None, KeyError, -1, 2**70),
    "cols": (0, 1, 32, 65536, 65537, True, 32.0, "32", None, KeyError, -1, 2**70),
    "padding": (-1, 0, 8, 9, True, 1.0, "1", None, KeyError, 2**70),
    "count": (0, 1, 1023, 1024, 1025, 65536 * 65536, True, 1024.0, "1024", None, KeyError, 2**70),
}.items():
    for _value in _values:
        add_published(f"page {_key} {'missing' if _value is KeyError else repr(_value)}", page_with(**{_key: _value}))
_png = good["pages"][0]["png"]
for _name, _png_value in [
    ("missing", KeyError), ("none", None), ("number", 5), ("list", [_png]), ("empty", ""), ("31 chars", _png[:28] + "AAAA"[:3]),
    ("short", "A" * 28), ("32 chars of A", "A" * 32), ("too long", "A" * 16388), ("exactly 16384 of A", "A" * 16384),
]:
    add_published(f"png {_name}", page_with(png=_png_value))
_raw = base64.b64decode(_png)
_b64 = lambda data: base64.b64encode(data).decode("ascii")  # noqa: E731
add_published("png with url-safe characters", page_with(png=_png.replace("+", "-").replace("/", "_")
                                                        if ("+" in _png or "/" in _png) else _png + "-" * 0 + "_" * 0))
add_published("png url-safe forced", page_with(png=_b64(b"\xfb\xff\xfe" * 12)))
add_published("png url-safe chars in text", page_with(png="-_-_" * 8))
add_published("png with newline", page_with(png=_png[:40] + "\n" + _png[40:]))
add_published("png with trailing newline", page_with(png=_png + "\n"))
add_published("png with space", page_with(png=_png[:40] + " " + _png[40:]))
add_published("png with missing padding", page_with(png=_png.rstrip("=")))
add_published("png with one extra pad", page_with(png=_png + "="))
add_published("png padded in the middle", page_with(png=_png[:20] + "==" + _png[20:]))
add_published("png non-ascii", page_with(png=_png[:20] + "é" + _png[21:]))
add_published("png with non-bmp char", page_with(png=_png[:20] + "\U0001F600" + _png[22:]))
add_published("png length not multiple of 4", page_with(png=_png[:-1] if not _png.endswith("=") else _png[:-3]))
add_published("png padding too long", page_with(png=_png.rstrip("=") + "===="))
add_published("png only equals tail", page_with(png="A" * 30 + "=="))
add_published("png A-padded with bad signature", page_with(png="A" * 32))
add_published("png signature changed", page_with(png=_b64(b"\x88" + _raw[1:])))
add_published("png ihdr changed", page_with(png=_b64(_raw[:12] + b"IHDS" + _raw[16:])))
add_published("png length field changed", page_with(png=_b64(_raw[:8] + b"\x00\x00\x00\x0e" + _raw[12:])))
add_published("png width changed", page_with(png=_b64(_raw[:19] + b"\x21" + _raw[20:])))
add_published("png height changed", page_with(png=_b64(_raw[:23] + b"\x21" + _raw[24:])))
add_published("png width as 16-bit match", page_with(png=_b64(_raw[:16] + b"\x00\x00\x00\x20" + _raw[20:])))
add_published("png header only 24 bytes", page_with(png=_b64(_raw[:24] * 1 + b"abc"[:0])))
add_published("png header only (24 bytes exact)", page_with(png=_b64(_raw[:24]) + ""))
add_published("png 22 bytes with 2-byte height match", {
    **good, "pages": [{**good["pages"][0], "rows": 5, "cols": 5,
                       "png": _b64(_raw[:16] + b"\x00\x00\x00\x05" + b"\x00\x05")}],
})
add_published("png 22 bytes with 2-byte height mismatch", {
    **good, "pages": [{**good["pages"][0], "rows": 5, "cols": 5,
                       "png": _b64(_raw[:16] + b"\x00\x00\x00\x05" + b"\x00\x06")}],
})
add_published("png 21 bytes", {
    **good, "pages": [{**good["pages"][0], "rows": 5, "cols": 5,
                       "png": _b64(_raw[:16] + b"\x00\x00\x00\x05" + b"\x00")}],
})
add_published("png 16 bytes", page_with(png=_b64(_raw[:16] + b"\x00" * 6)))
add_published("png 15 bytes of data", page_with(png=_b64(_raw[:15] + b"\x00" * 7)))
add_published("png 24 bytes size 100x100 sampled", {
    **good, "pages": [{**good["pages"][0], "rows": 100, "cols": 200, "count": 20000,
                       "png": _b64(_raw[:16] + (48).to_bytes(4, "big") * 1 + (48).to_bytes(4, "big"))}],
})
add_published("png 48 wide, 200 cols", {
    **good, "pages": [{**good["pages"][0], "rows": 50, "cols": 200, "count": 20000,
                       "png": _b64(_raw[:16] + (48).to_bytes(4, "big") + (48).to_bytes(4, "big"))}],
})
add_published("png 48 wide, 200 cols, 48 high 48 rows", {
    **good, "pages": [{**good["pages"][0], "rows": 48, "cols": 200, "count": 20000,
                       "png": _b64(_raw[:16] + (48).to_bytes(4, "big") + (48).to_bytes(4, "big"))}],
})
for _fraction in (None, 0.5, 0.0, 1.0, 1, 0, True, "0.5", -0.5, 1.5, 0.999999, 1e-9, 2**70, [0.5], 5e-324, 0.5000000000000001):
    add_published(f"block_fraction {_fraction!r}", {**good, "block_fraction": _fraction})
add_published("block_fraction missing", good)
add_published("real block fraction", good_board(32, "BW", {"block_size_mm": 7, "gap_mm": 1.5}))

# ---------------------------------------------------------------------------------------------------------
# core/filament_display.py
# ---------------------------------------------------------------------------------------------------------

filament_cases: list[dict[str, Any]] = []


def add_filament(name: str, value: Any, *, functions: tuple[str, ...] = ("filament_display", "filament_preview")) -> None:
    value = roundtrip(value)
    row: dict[str, Any] = {"name": name, "input": value}
    if "filament_display" in functions:
        row["filament_display"] = outcome(lambda: fd_module.filament_display(copy.deepcopy(value)))
    if "filament_preview" in functions:
        row["filament_preview"] = outcome(lambda: fd_module.filament_preview(copy.deepcopy(value)))
    if "catalog_thumbnail_metadata" in functions:
        row["catalog_thumbnail_metadata"] = outcome(lambda: fd_module.catalog_thumbnail_metadata(copy.deepcopy(value)))
    filament_cases.append(row)


ALL = ("filament_display", "filament_preview", "catalog_thumbnail_metadata")
for _name, _value in [
    ("none", None), ("list", [1]), ("string", "brand"), ("number", 4), ("true", True), ("empty dict", {}), ("float", 1.5),
]:
    add_filament(f"not a dict: {_name}", _value, functions=("filament_display", "filament_preview"))
add_filament("empty dict (all)", {}, functions=ALL)

KEYS = [
    "brand", "manufacturer", "vendor", "material_name", "name", "display_name", "lut_name", "title",
    "material_type", "color_name", "market_names", "localized_names", "aliases",
    "sku", "color_code", "fila_color_code", "brand_identity",
    "series", "description", "contributor_name", "author", "license", "original_name",
    "purchase_links", "product_url", "purchase_url",
]
full = {key: f"value of {key}" for key in KEYS if key != "purchase_links"}
full.update({
    "market_names": {"cn": "名称", "us": "Name"}, "localized_names": ["a", {"b": 1}], "aliases": ["x", "y"],
    "purchase_links": [{"url": "https://shop.example/x", "label": " Shop ", "market": "US "}],
    "extra": "ignored", "path": "/etc/passwd", "calibration": {"a": 1},
})
add_filament("all display keys", full, functions=ALL)
add_filament("display keys with odd values", {
    "brand": None, "name": 3, "title": 1.0, "sku": 2**70, "aliases": [1.0, 2.5, None, True], "series": "\u00e9\u4e2d\U0001F600",
    "description": "", "license": False, "color_code": {"nested": [1, 2, {"d": 1.0}]},
}, functions=ALL)
add_filament("key order is the key list order", {key: key for key in reversed(KEYS)}, functions=ALL)
add_filament("preview keys do not leak", {"brand": "b", "preview_swatches": 5, "palette_rgb": "x", "lut_board_preview": 4}, functions=ALL)

LINK = "https://shop.example/path?q=1"
for _name, _links in [
    ("one valid link", [{"url": LINK, "label": "Shop", "market": "US"}]),
    ("trimmed values", [{"url": "  " + LINK + "\t\n", "label": "\u3000Shop\u00a0", "market": "\n US \x1f"}]),
    ("unicode whitespace in url", [{"url": "\u2003https://shop.example/\u2003"}]),
    ("only url", [{"url": LINK}]),
    ("label not a string", [{"url": LINK, "label": 5, "market": None}]),
    ("extra keys dropped", [{"url": LINK, "label": "a", "extra": "x", "market": "m"}]),
    ("ftp scheme", [{"url": "ftp://shop.example/x"}]),
    ("javascript scheme", [{"url": "javascript:alert(1)"}]),
    ("no scheme", [{"url": "shop.example/x"}]),
    ("uppercase scheme", [{"url": "HTTP://Shop.Example/x"}]),
    ("no host", [{"url": "http:///path"}]),
    ("empty host with port", [{"url": "http://:80/x"}]),
    ("username", [{"url": "https://user@shop.example/x"}]),
    ("username and password", [{"url": "https://user:pw@shop.example/x"}]),
    ("password only", [{"url": "https://:pw@shop.example/x"}]),
    ("empty username with at", [{"url": "https://@shop.example/x"}]),
    ("empty password", [{"url": "https://user:@shop.example/x"}]),
    ("empty user and password", [{"url": "https://:@shop.example/x"}]),
    ("ipv6 host", [{"url": "http://[::1]:8080/x"}]),
    ("invalid ipv6 (bracket)", [{"url": "http://[::1/x"}]),
    ("invalid ipv6 (bracket 2)", [{"url": "http://::1]/x"}]),
    ("invalid ipv6 address", [{"url": "http://[zzz]/x"}]),
    ("bad port", [{"url": "http://shop.example:abc/x"}]),
    ("huge port", [{"url": "http://shop.example:99999/x"}]),
    ("netloc with nfkc", [{"url": "http://a\u2100b.example/x"}]),
    ("control chars in url", [{"url": "http://shop.example/\t\nx"}]),
    ("leading control chars", [{"url": "\x01http://shop.example/x"}]),
    ("scheme with plus", [{"url": "http+x://shop.example/x"}]),
    ("data scheme", [{"url": "data:text/html,hi"}]),
    ("url not a string", [{"url": 5}]),
    ("url missing", [{"label": "x"}]),
    ("row not a dict", ["https://shop.example", None, 3, [], {"url": LINK}]),
    ("empty list", []),
    ("not a list", {"url": LINK}),
    ("string", LINK),
    ("none", None),
    ("nine valid links", [{"url": f"https://shop.example/{i}", "label": str(i)} for i in range(9)]),
    ("eight valid links", [{"url": f"https://shop.example/{i}"} for i in range(8)]),
    ("nine links with invalid ones", [{"url": "ftp://x"}, *[{"url": f"https://s.example/{i}"} for i in range(9)]]),
    ("ten links, eighth invalid", [{"url": f"https://s.example/{i}"} if i != 7 else {"url": "ftp://x"} for i in range(10)]),
]:
    add_filament(f"purchase_links: {_name}", {"purchase_links": _links}, functions=ALL)
add_filament("product_url and purchase_url are copied as they are", {"product_url": "javascript:x", "purchase_url": 5})

add_filament("filaments: 1 row", {"brand": "b", "filaments": [{"slot": 1, "material_id": "m", "revision_id": "r", "color_hex": "#abc", "rgb": [1, 2, 3], "brand": "x", "sku": "s", "other": 1}]}, functions=ALL)
add_filament("filaments: purchase_links filtered", {"filaments": [{"purchase_links": [{"url": "ftp://x"}, {"url": LINK, "label": " l "}], "name": "n"}]})
add_filament("filaments: 16 rows", {"filaments": [{"slot": i} for i in range(16)]})
add_filament("filaments: 17 rows", {"filaments": [{"slot": i} for i in range(17)]})
add_filament("filaments: empty", {"filaments": []})
add_filament("filaments: not a list", {"filaments": {"slot": 1}})
add_filament("filaments: non-dict rows are dropped", {"filaments": [1, None, {"slot": 2}, "x", [], {"slot": 3}]})
add_filament("filaments: only non-dict rows", {"filaments": [1, None]})
add_filament("filaments: empty dict row", {"filaments": [{}]})
add_filament("filaments: row with display keys and preview keys", {"filaments": [{
    "palette_rgb": [[1, 2, 3]], "preview_swatches": {}, "lut_board_preview": good, "brand": "b", "attribution": {"relationship": "original"},
}]})

for _name, _attribution in [
    ("original", {"relationship": "original"}),
    ("original with extras", {"relationship": "original", "original_author": "x", "extra": 1}),
    ("adapted", {"relationship": "adapted", "original_author": " Author ", "rights_basis": "CC0\nlicense", "source_url": " https://a.example/x "}),
    ("adapted with source", {"relationship": "adapted", "original_author": "A", "rights_basis": "B", "source": {"kind": "luts", "resource_id": "abc", "revision_id": "r1"}}),
    ("adapted bad source kind", {"relationship": "adapted", "original_author": "A", "rights_basis": "B", "source": {"kind": "x", "resource_id": "abc", "revision_id": "r1"}}),
    ("adapted bad source id", {"relationship": "adapted", "original_author": "A", "rights_basis": "B", "source": {"kind": "luts", "resource_id": "-a", "revision_id": "r1"}}),
    ("redistributed", {"relationship": "redistributed", "original_author": "A", "rights_basis": "B"}),
    ("missing author", {"relationship": "adapted", "rights_basis": "B"}),
    ("bad relationship", {"relationship": "stolen"}),
    ("not a dict", "original"),
    ("none", None),
    ("empty dict", {}),
    ("bad url", {"relationship": "adapted", "original_author": "A", "rights_basis": "B", "source_url": "ftp://x"}),
    ("url with credentials", {"relationship": "adapted", "original_author": "A", "rights_basis": "B", "source_url": "https://u:p@x.example"}),
    ("author too long", {"relationship": "adapted", "original_author": "A" * 201, "rights_basis": "B"}),
    ("author control char", {"relationship": "adapted", "original_author": "A\x01", "rights_basis": "B"}),
    ("author non-string", {"relationship": "adapted", "original_author": 5, "rights_basis": "B"}),
]:
    add_filament(f"attribution: {_name}", {"brand": "b", "attribution": _attribution}, functions=("filament_display",))
add_filament("attribution inside filaments is not changed", {"filaments": [{"attribution": {"relationship": "stolen"}}]})
add_filament("attribution comes after the keys", {"attribution": {"relationship": "original"}, "brand": "b", "purchase_links": []})

SW = lambda n, offset=0: [[(i * 3 + offset) % 256, (i * 5 + offset) % 256, (i * 7 + offset) % 256] for i in range(n)]  # noqa: E731
for _name, _swatches in [
    ("measured", {"source": "measured", "black": SW(4), "white": SW(4, 9)}),
    ("model", {"source": "model", "black": SW(2), "white": SW(2, 1)}),
    ("unknown source", {"source": "guess", "black": SW(4), "white": SW(4)}),
    ("source missing", {"black": SW(4), "white": SW(4)}),
    ("source not a string", {"source": ["model"], "black": SW(4), "white": SW(4)}),
    ("one entry", {"source": "model", "black": SW(1), "white": SW(1)}),
    ("length mismatch", {"source": "model", "black": SW(4), "white": SW(3)}),
    ("not lists", {"source": "model", "black": "ab", "white": "cd"}),
    ("18 entries", {"source": "model", "black": SW(18), "white": SW(18, 4)}),
    ("19 entries sampled", {"source": "model", "black": SW(19), "white": SW(19, 4)}),
    ("40 entries sampled", {"source": "model", "black": SW(40), "white": SW(40, 4)}),
    ("1000 entries sampled", {"source": "model", "black": SW(1000), "white": SW(1000, 4)}),
    ("17 entries", {"source": "model", "black": SW(17), "white": SW(17)}),
    ("one invalid entry", {"source": "model", "black": SW(3) + [[1, 2]], "white": SW(4)}),
    ("one invalid entry not sampled", {"source": "model", "black": SW(40)[:1] + [None] + SW(40)[2:], "white": SW(40)}),
    ("hex strings", {"source": "model", "black": ["#ff0000", "00ff00", "#0000FF"], "white": ["#AbCdEf", "123456", "#000000"]}),
    ("bad hex strings", {"source": "model", "black": ["#ff000", "00ff00"], "white": ["#AbCdEf", "123456"]}),
    ("hex with 8 digits", {"source": "model", "black": ["#ff0000ff", "00ff00"], "white": ["#AbCdEf", "123456"]}),
    ("hex with trailing newline", {"source": "model", "black": ["#ff0000\n", "00ff00"], "white": ["#AbCdEf", "123456"]}),
    ("hex unicode digits", {"source": "model", "black": ["#ff000\u0660", "00ff00"], "white": ["#AbCdEf", "123456"]}),
    ("dicts hex_color", {"source": "model", "black": [{"hex_color": "#102030"}, {"hex": "#405060"}], "white": [{"rgb": [1, 2, 3]}, {"bgr": [1, 2, 3]}]}),
    ("dict key priority", {"source": "model", "black": [{"hex": "#102030", "hex_color": "#405060", "rgb": [1, 1, 1]}, {"rgb": [9, 8, 7], "bgr": [1, 2, 3]}], "white": [{"bgr": [1, 2, 3], "rgb": [4, 5, 6]}, {"extra": 1}]}),
    ("dict with None value", {"source": "model", "black": [{"hex_color": None, "hex": "#102030"}, [1, 2, 3]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("dict bgr list reversed", {"source": "model", "black": [{"bgr": [10, 20, 30]}, {"bgr": [0, 0, 255]}], "white": [[1, 2, 3], [4, 5, 6]]}),
    ("dict with nested dict", {"source": "model", "black": [{"rgb": {"rgb": [1, 2, 3]}}, [1, 2, 3]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entries out of range", {"source": "model", "black": [[0, 0, 256], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry negative", {"source": "model", "black": [[0, -1, 1], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry 255", {"source": "model", "black": [[255, 255, 255], [0, 0, 0]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry float", {"source": "model", "black": [[1.0, 2, 3], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry float fraction", {"source": "model", "black": [[1.5, 2, 3], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry bool", {"source": "model", "black": [[True, 2, 3], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry big int", {"source": "model", "black": [[2**70, 2, 3], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry negative big int", {"source": "model", "black": [[-2**70, 2, 3], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry string", {"source": "model", "black": [["1", 2, 3], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry with 4 values", {"source": "model", "black": [[1, 2, 3, 4], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("list entry with 2 values", {"source": "model", "black": [[1, 2], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("tuple-like empty entry", {"source": "model", "black": [[], [1, 1, 1]], "white": [[0, 0, 0], [1, 1, 1]]}),
    ("thickness int", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 3}),
    ("thickness float", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 3.25}),
    ("thickness integral float", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 5.0}),
    ("thickness 34", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 34}),
    ("thickness 34.0", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 34.0}),
    ("thickness 34.5", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 34.5}),
    ("thickness 0", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 0}),
    ("thickness 0.001", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 0.001}),
    ("thickness negative", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": -1}),
    ("thickness True", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": True}),
    ("thickness string", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": "3"}),
    ("thickness None", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": None}),
    ("thickness big int", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 2**70}),
    ("thickness 1e300", {"source": "model", "black": SW(2), "white": SW(2), "board_thickness_mm": 1e300}),
    ("not a dict", [1, 2]),
    ("none", None),
    ("empty dict", {}),
    ("black only", {"source": "model", "black": SW(2)}),
]:
    add_filament(f"preview_swatches: {_name}", {"preview_swatches": _swatches}, functions=ALL)

PAL = lambda n, o=0: [[(i * 11 + o) % 256, (i * 13 + o) % 256, (i * 17 + o) % 256] for i in range(n)]  # noqa: E731
for _name, _value in [
    ("palette_rgb", {"palette_rgb": PAL(4)}),
    ("palette_rgb 16", {"palette_rgb": PAL(16)}),
    ("palette_rgb 17 sampled", {"palette_rgb": PAL(17)}),
    ("palette_rgb 100 sampled", {"palette_rgb": PAL(100)}),
    ("palette_rgb 1", {"palette_rgb": PAL(1)}),
    ("palette_rgb empty", {"palette_rgb": []}),
    ("palette_rgb empty with other palette", {"palette_rgb": [], "palette": PAL(2)}),
    ("palette_rgb hex", {"palette_rgb": ["#010203", "040506", {"hex": "#ffffff"}]}),
    ("palette_rgb invalid entry", {"palette_rgb": PAL(3) + [[1, 2]]}),
    ("palette_rgb invalid entry hidden by sampling", {"palette_rgb": PAL(40)[:5] + [None] + PAL(40)[6:]}),
    ("palette_rgb not a list", {"palette_rgb": "x", "palette": PAL(2)}),
    ("palette_rgb dict", {"palette_rgb": {"a": [1, 2, 3]}, "palette": PAL(2)}),
    ("palette_bgr", {"palette_bgr": [[1, 2, 3], [4, 5, 6], "#010203", {"rgb": [1, 2, 3]}, {"bgr": [1, 2, 3]}]}),
    ("palette_bgr empty", {"palette_bgr": []}),
    ("palette_bgr and palette", {"palette_bgr": [[1, 2, 3]], "palette": PAL(2)}),
    ("palette_bgr not a list", {"palette_bgr": "x", "palette": [[9, 8, 7]]}),
    ("palette_bgr 20 sampled", {"palette_bgr": PAL(20)}),
    ("palette list", {"palette": PAL(3)}),
    ("palette list with hex", {"palette": ["#0a0b0c", "#0d0e0f"]}),
    ("palette dict", {"palette": {"a": [1, 2, 3], "b": "#ffffff", "c": {"hex_color": "#000001"}}}),
    ("palette dict with order", {"palette": {"a": [1, 2, 3], "b": "#ffffff"}, "ordered_channels": ["b", "a", "b"]}),
    ("palette dict with unknown order slot", {"palette": {"a": [1, 2, 3]}, "ordered_channels": ["a", "z"]}),
    ("palette dict order slot is a color", {"palette": {"a": [1, 2, 3]}, "ordered_channels": ["#112233", [4, 5, 6], {"hex": "#445566"}]}),
    ("palette dict order slot non-str", {"palette": {"a": [1, 2, 3]}, "ordered_channels": [5, None, "a"]}),
    ("palette list with order", {"palette": PAL(3), "ordered_channels": ["a", "#102030"]}),
    ("palette list with order and ints", {"palette": PAL(3), "ordered_channels": [[1, 2, 3], [4, 5, 6]]}),
    ("palette missing with order", {"ordered_channels": ["#102030", "#405060"]}),
    ("palette None with order", {"palette": None, "ordered_channels": ["#102030"]}),
    ("palette None with channels", {"palette": None, "channels": PAL(2)}),
    ("channels list", {"channels": PAL(2)}),
    ("channels dict", {"channels": {"x": [1, 2, 3], "y": [4, 5, 6]}}),
    ("channels dict with order", {"channels": {"x": [1, 2, 3], "y": [4, 5, 6]}, "ordered_channels": ["y", "x"]}),
    ("palette string with order", {"palette": "abc", "ordered_channels": ["#102030"]}),
    ("palette string", {"palette": "abc"}),
    ("palette number", {"palette": 5}),
    ("palette empty list", {"palette": []}),
    ("palette empty dict", {"palette": {}}),
    ("palette empty dict with order", {"palette": {}, "ordered_channels": ["a"]}),
    ("ordered_channels empty", {"palette": PAL(2), "ordered_channels": []}),
    ("ordered_channels not a list", {"palette": PAL(2), "ordered_channels": "ab"}),
    ("ordered_channels 20 sampled", {"palette": {chr(97 + i): PAL(20)[i] for i in range(20)}, "ordered_channels": [chr(97 + i) for i in range(20)]}),
    ("palette with dict entries and bgr list", {"palette_bgr": [{"hex": "#010203"}, {"rgb": [1, 2, 3]}]}),
    ("palette 15 entries one invalid", {"palette": PAL(14) + [{"x": 1}]}),
    ("palette dict values 17", {"palette": {f"k{i}": PAL(17)[i] for i in range(17)}}),
]:
    add_filament(f"palette: {_name}", _value, functions=ALL)

# lut_board_preview inside the display, and the catalog projection.
add_filament("lut_board_preview valid", {"lut_board_preview": good}, functions=ALL)
add_filament("lut_board_preview invalid", {"lut_board_preview": {**good, "family": "x"}}, functions=ALL)
add_filament("lut_board_preview with swatches and palette", {
    "lut_board_preview": good_index, "preview_swatches": {"source": "model", "black": SW(2), "white": SW(2)},
    "palette_rgb": PAL(2), "brand": "b",
}, functions=ALL)
add_filament("catalog: blocks", {
    "id": "x", "palette_rgb": PAL(2),
    "card_metadata": {"palette_rgb": PAL(3), "keep": 1, "lut_board_preview": good},
    "compatibility": {"preview_swatches": {"source": "model", "black": SW(2), "white": SW(2)}, "other": [1]},
    "display": {"brand": "b", "palette_rgb": PAL(4), "lut_board_preview": good_index},
}, functions=("catalog_thumbnail_metadata", "filament_display"))
add_filament("catalog: later blocks win", {
    "palette_rgb": PAL(2),
    "card_metadata": {"palette_rgb": PAL(3, 1)}, "compatibility": {"palette_rgb": PAL(3, 2)}, "display": {"palette_rgb": PAL(3, 3)},
}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: block without preview fields is untouched", {
    "card_metadata": {"keep": 1}, "compatibility": {}, "display": {"brand": "b"},
}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: invalid preview field is removed from the block", {
    "card_metadata": {"palette_rgb": "x", "keep": 1}, "display": {"preview_swatches": 5, "lut_board_preview": 3, "name": "n"},
}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: blocks that are not dicts", {
    "card_metadata": [1], "compatibility": "x", "display": None, "palette_rgb": PAL(2),
}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: display is not a dict and there is a preview", {
    "display": "x", "palette_rgb": PAL(2),
}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: nothing to project", {"id": "x", "display": {"brand": "b"}}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: nothing to project, only top-level invalid", {"id": "x", "palette_rgb": "bad"}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: display is created", {"id": "x", "palette_rgb": PAL(2), "filaments": [1]}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: top-level palette dict", {"palette": {"a": [1, 2, 3]}, "id": "q"}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: key order of display", {
    "display": {"z": 1, "palette_rgb": PAL(2), "a": 2}, "palette_rgb": PAL(3), "id": 1,
}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: display with preview and keep", {
    "display": {"z": 1, "preview_swatches": 1, "a": 2}, "id": 1,
}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: the item is copied shallowly", {"display": {"a": 1}, "list": [1, {"b": 2}]}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: empty dict values", {"display": {}, "card_metadata": {}, "compatibility": {}}, functions=("catalog_thumbnail_metadata",))
add_filament("catalog: float and big values stay", {"x": 1.0, "y": 2**70, "z": [1.5, 2.0], "palette_rgb": PAL(1)}, functions=("catalog_thumbnail_metadata",))

# preview_step_indices
step_cases = [
    {"count": count, "limit": limit, "result": fd_module.preview_step_indices(count, limit)}
    for count in (0, 1, 2, 3, 15, 16, 17, 18, 19, 20, 33, 34, 35, 36, 37, 100, 1000, 1369, 2468, 32768, 10**6)
    for limit in (18, 16, 2, 3, 5)
] + [{"count": count, "result": fd_module.preview_step_indices(count)} for count in (0, 1, 18, 19, 77, 5000)]

# ---------------------------------------------------------------------------------------------------------
# core/resource_seed.py
# ---------------------------------------------------------------------------------------------------------


def file_text(spec: dict[str, Any]) -> bytes:
    if "text" in spec:
        return spec["text"].encode("utf-8")
    if "b64" in spec:
        return base64.b64decode(spec["b64"])
    if "repeat" in spec:
        char, count = spec["repeat"]
        return (char * count).encode("utf-8")
    raise ValueError(spec)


def b64(data: bytes) -> dict[str, str]:
    return {"b64": base64.b64encode(data).decode("ascii")}


def text(value: str) -> dict[str, str]:
    return {"text": value}


def dumps(value: Any) -> dict[str, str]:
    return text(json.dumps(value))


ERRORS: dict[str, Callable[..., Exception]] = {
    "ValueError": ValueError, "RuntimeError": RuntimeError, "OSError": OSError, "KeyError": KeyError,
    "FileNotFoundError": FileNotFoundError, "ZeroDivisionError": ZeroDivisionError, "PermissionError": PermissionError,
}
UPDATED_AT = re.compile(r'("updated_at": )"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00"')
ISO_TIME = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$")


def normalize_state(value: Any) -> Any:
    """Replace the time of a state (checking its format); returns the value for the saved result."""
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            if key == "updated_at" and isinstance(item, str) and ISO_TIME.match(item):
                result[key] = "<time>"
            else:
                result[key] = normalize_state(item)
        return result
    if isinstance(value, list):
        return [normalize_state(item) for item in value]
    return value


def run_seed_case(name: str, files: dict[str, dict[str, Any]], steps: list[dict[str, Any]]) -> dict[str, Any]:
    root = Path(tempfile.mkdtemp(prefix="case-", dir=WORK))
    for relative, spec in files.items():
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(file_text(spec))
    os.chdir(root)
    results: list[dict[str, Any]] = []
    for step in steps:
        op = step["op"]
        state_dir = Path(step["dir"]) if "dir" in step else None
        if op == "read_state":
            results.append(outcome(lambda: resource_seed.read_seed_state(state_dir)))
        elif op == "write_state":
            results.append(outcome(lambda: resource_seed.write_seed_state(state_dir, **step["fields"])))
        elif op == "verify":
            results.append(outcome(lambda: resource_seed.verify_seed_release(Path(step["path"]), step["family"])))
        elif op == "signature":
            def signature() -> Any:
                value = resource_seed.seed_catalog_signature(Path(step["path"]), step["family"])
                return {"size": value[0][1], "descriptor_size": None if value[1] is None else value[1][1], "env": value[2]}
            results.append(outcome(signature))
        elif op == "initialize":
            counts = {"has_content": 0, "install": 0}

            def has_content() -> bool:
                counts["has_content"] += 1
                spec = step.get("has_content", False)
                if isinstance(spec, dict):
                    raise ERRORS[spec["raises"][0]](spec["raises"][1])
                return spec

            def install() -> Any:
                counts["install"] += 1
                spec = step.get("install")
                if isinstance(spec, dict) and "raises" in spec:
                    raise ERRORS[spec["raises"][0]](spec["raises"][1])
                if isinstance(spec, dict) and "raises_codes" in spec:
                    raise ERRORS[spec["raises_codes"][0]]("".join(map(chr, spec["raises_codes"][1])))
                if isinstance(spec, dict) and spec.get("nested"):
                    return resource_seed.initialize_seed(
                        state_dir=state_dir, has_content=lambda: False, install=lambda: None, restore=True)
                return spec

            result = outcome(lambda: resource_seed.initialize_seed(
                state_dir=state_dir, has_content=has_content, install=install, restore=step.get("restore", False)))
            result["calls"] = counts
            results.append(result)
        else:
            raise ValueError(op)
    after: dict[str, Any] = {}
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        relative = path.relative_to(root).as_posix()
        if relative.endswith("seed.lock"):
            continue  # upstream's lock file; a browser has Web Locks instead
        data = path.read_bytes()
        try:
            decoded = data.decode("utf-8") if relative.endswith("seed.json") else None
        except UnicodeDecodeError:
            decoded = None  # a damaged record that was not rewritten
        if decoded is not None:
            after[relative] = UPDATED_AT.sub(r'\1"<time>"', decoded)
        else:
            after[relative] = {"bytes": len(data)}
    os.chdir(WORK)
    return {"name": name, "files": files, "steps": steps, "results": [normalize_state(r) for r in results], "after": after}


seed_cases: list[dict[str, Any]] = []


def add_seed(name: str, files: dict[str, dict[str, Any]], steps: list[dict[str, Any]]) -> None:
    seed_cases.append(run_seed_case(name, files, steps))


D = "materials/_sync"
S = f"{D}/seed.json"
read = {"op": "read_state", "dir": D}
add_seed("no state", {}, [read])
for _name, _state in [
    ("ready", {"state": "ready", "installed_count": 3}),
    ("initializing", {"state": "initializing"}),
    ("failed", {"state": "failed", "error": "x", "needs_restore": True}),
    ("failed without restore", {"state": "failed", "error": "x"}),
    ("float and big values", {"state": "ready", "a": 1.0, "b": 2**70, "c": [1.5, 2.0], "d": {"x": None}}),
    ("unknown state", {"state": "bogus"}),
    ("state missing", {"installed_count": 1}),
    ("state null", {"state": None}),
    ("state number", {"state": 1}),
    ("state bool", {"state": True}),
    ("state float", {"state": 1.0}),
    ("state list", {"state": ["ready"]}),
    ("state empty list", {"state": []}),
    ("state dict", {"state": {"a": 1}}),
    ("state uppercase", {"state": "READY"}),
    ("state with spaces", {"state": " ready"}),
    ("unicode text", {"state": "failed", "error": "\u9519\u8bef \u00e9 \U0001F600"}),
]:
    add_seed(f"state file: {_name}", {S: dumps(_state)}, [read])
for _name, _spec in [
    ("list", dumps([1])), ("string", dumps("ready")), ("number", dumps(1)), ("null", text("null")), ("true", text("true")),
    ("empty file", text("")), ("whitespace", text("  \n")), ("truncated", text('{"state": "ready"')),
    ("trailing comma", text('{"state": "ready",}')), ("nan", text('{"state": "ready", "x": NaN}')),
    ("infinity", text('{"state": "ready", "x": Infinity}')), ("trailing data", text('{"state": "ready"} x')),
    ("bom", b64(b"\xef\xbb\xbf" + b'{"state": "ready"}')), ("invalid utf-8", b64(b'{"state": "ready", "x": "\xff"}')),
    ("duplicate keys", text('{"state": "failed", "state": "ready"}')),
    ("single quotes", text("{'state': 'ready'}")),
    ("deep nesting", text("[" * 5000 + "]" * 5000)),
    ("crlf", text('{"state":\r\n"ready"}')), ("cr only", text('{"state":\r"ready"}')),
    ("crlf in a string", text('{"state": "a\r\nb"}')),
    ("big exponent", text('{"state": "ready", "x": 1e999}')),
    ("python literal", text('{"state": "ready", "x": None}')),
    ("control char in string", text('{"state": "ready", "x": "a\tb"}')),
    ("leading zeros", text('{"state": "ready", "x": 01}')),
    ("nul byte", b64(b'{"state": "ready"}\x00')),
]:
    add_seed(f"state file damaged: {_name}", {S: _spec}, [read])

# write_seed_state
add_seed("write: plain", {}, [{"op": "write_state", "dir": D, "fields": {"state": "ready"}}, read])
add_seed("write: replaces", {S: dumps({"state": "failed"})}, [{"op": "write_state", "dir": D, "fields": {"state": "ready", "x": 1}}, read])
add_seed("write: field order and overrides", {}, [
    {"op": "write_state", "dir": D, "fields": {"z": 1, "schema_version": 7, "a": 2, "updated_at": "never"}}, read])
add_seed("write: indent and escapes", {}, [{"op": "write_state", "dir": D, "fields": {
    "state": "failed", "error": "line\nbreak \"quoted\" \\ \u00e9\u4e2d\U0001F600 \x01", "list": [1, [2, {"a": []}], {}], "empty": {},
    "float": 1.0, "float2": 1.5e-7, "big": 2**70, "none": None, "bool": True, "nested": {"k": {"k2": [1.0]}},
}}, read])
add_seed("write: nested dir", {}, [{"op": "write_state", "dir": "a/b/c", "fields": {"state": "ready"}}, {"op": "read_state", "dir": "a/b/c"}])
add_seed("write: root dir name", {}, [{"op": "write_state", "dir": "lut-preset/Cloud/_sync", "fields": {"state": "failed", "error": "e"}},
                                      {"op": "read_state", "dir": "lut-preset/Cloud/_sync"}])

# initialize_seed
INIT = {"op": "initialize", "dir": D}
add_seed("initialize: nothing, no content", {}, [{**INIT, "install": None}, read, {**INIT, "install": None}])
add_seed("initialize: existing library", {}, [{**INIT, "has_content": True, "install": None}, read])
add_seed("initialize: existing library does not call install", {}, [{**INIT, "has_content": True, "install": {"installed_count": 1}}, read])
add_seed("initialize: install result", {}, [{**INIT, "install": {"installed_count": 3, "dataset_version": "v1"}}, read])
add_seed("initialize: install result without version", {}, [{**INIT, "install": {"installed_count": 3}}, read])
add_seed("initialize: install result with extra", {}, [{**INIT, "install": {"installed_count": 2, "dataset_version": None, "other": 1}}, read])
add_seed("initialize: install result float count", {}, [{**INIT, "install": {"installed_count": 2.0, "dataset_version": 1.0}}, read])
add_seed("initialize: install result empty dict", {}, [{**INIT, "install": {}}, read])
add_seed("initialize: install result unicode", {}, [{**INIT, "install": {"installed_count": 0, "dataset_version": "\u7248\u672c-1"}}, read])
add_seed("initialize: ready is not reinstalled", {S: dumps({"state": "ready"})}, [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: needs_restore is not reinstalled", {S: dumps({"state": "failed", "needs_restore": True})},
         [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: needs_restore falsy values", {S: dumps({"state": "failed", "needs_restore": 0})},
         [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: needs_restore truthy values", {S: dumps({"state": "failed", "needs_restore": "yes"})},
         [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: needs_restore empty list", {S: dumps({"state": "failed", "needs_restore": []})},
         [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: needs_restore non-empty dict", {S: dumps({"state": "initializing", "needs_restore": {"a": 1}})},
         [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: needs_restore 0.0", {S: dumps({"state": "failed", "needs_restore": 0.0})},
         [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: failed state is retried", {S: dumps({"state": "failed", "error": "old"})},
         [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: initializing state is retried", {S: dumps({"state": "initializing"})}, [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: initializing state with content", {S: dumps({"state": "initializing"})},
         [{**INIT, "has_content": True, "install": {"installed_count": 1}}, read])
add_seed("initialize: failed state with content", {S: dumps({"state": "failed"})},
         [{**INIT, "has_content": True, "install": {"installed_count": 1}}, read])
add_seed("initialize: damaged state", {S: text("{")}, [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: damaged state with restore", {S: text("{")}, [{**INIT, "restore": True, "install": {"installed_count": 1}}, read])
add_seed("initialize: unhashable state is an error", {S: dumps({"state": []})}, [{**INIT, "install": {"installed_count": 1}}, read])
add_seed("initialize: unhashable dict state is an error", {S: dumps({"state": {}})}, [read, {**INIT, "restore": True, "install": None}, read])
add_seed("initialize: restore ready", {S: dumps({"state": "ready"})}, [{**INIT, "restore": True, "install": {"installed_count": 4}}, read])
add_seed("initialize: restore without a seed", {S: dumps({"state": "ready"})}, [{**INIT, "restore": True, "install": None}, read])
add_seed("initialize: restore skips has_content", {}, [{**INIT, "restore": True, "has_content": True, "install": {"installed_count": 1}}, read])
add_seed("initialize: restore after damage", {S: text("[]")}, [{**INIT, "restore": True, "install": None}, read])
add_seed("initialize: two calls", {}, [
    {**INIT, "install": {"installed_count": 1}}, {**INIT, "install": {"installed_count": 2}},
    {**INIT, "restore": True, "install": {"installed_count": 3, "dataset_version": "x"}}, read])
add_seed("initialize: install fails", {}, [{**INIT, "install": {"raises": ["ValueError", "no good \u00e9"]}}, read, {**INIT, "install": {"installed_count": 1}}, read])
for _error in ("ValueError", "RuntimeError", "OSError", "KeyError", "FileNotFoundError", "ZeroDivisionError", "PermissionError"):
    add_seed(f"initialize: install raises {_error}", {}, [{**INIT, "install": {"raises": [_error, "failure \"x\" 'y'"]}}, read])
add_seed("initialize: install raises with empty message", {}, [{**INIT, "install": {"raises": ["ValueError", ""]}}, read])
add_seed("initialize: install raises multiline message", {}, [{**INIT, "install": {"raises": ["RuntimeError", "a\nb\tc \u4e2d"]}}, read])
add_seed("initialize: error message with a lone surrogate", {}, [{**INIT, "install": {"raises_codes": ["ValueError", [97, 0xD800, 98]]}}, read])
add_seed("initialize: error message with a surrogate pair", {}, [{**INIT, "install": {"raises_codes": ["ValueError", [97, 0x1F600, 98]]}}, read])
add_seed("initialize: has_content raises", {}, [{**INIT, "has_content": {"raises": ["OSError", "disk"]}, "install": None}, read])
add_seed("initialize: has_content raises with restore", {}, [{**INIT, "restore": True, "has_content": {"raises": ["OSError", "disk"]}, "install": None}, read])
add_seed("initialize: has_content raises on a ready library is not called", {S: dumps({"state": "ready"})},
         [{**INIT, "has_content": {"raises": ["OSError", "disk"]}, "install": None}, read])
add_seed("initialize: result without count", {}, [{**INIT, "install": {"dataset_version": "v"}}, read])
add_seed("initialize: nested call is busy", {}, [{**INIT, "install": {"nested": True}}, read, {**INIT, "install": None}, read])
add_seed("initialize: nested call is busy with restore", {S: dumps({"state": "ready"})}, [{**INIT, "restore": True, "install": {"nested": True}}, read])
add_seed("initialize: other directory", {}, [{"op": "initialize", "dir": "lut-preset/Cloud/_sync", "install": None},
                                             {"op": "read_state", "dir": "lut-preset/Cloud/_sync"}])

# verify_seed_release
PKG = "materials/_sync/packs/starter.zip"
DESC = "materials/_sync/resource-release.json"
PKG_BYTES = b"starter package bytes\n" * 20
PKG_SHA = hashlib.sha256(PKG_BYTES).hexdigest()


def release(**changes: Any) -> dict[str, Any]:
    value: dict[str, Any] = {
        "kind": "lumina_resource_release", "schema_version": 1, "dataset_version": "2026.01",
        "artifacts": {"materials": {"path": "starter.zip", "bytes": len(PKG_BYTES), "sha256": PKG_SHA}},
    }
    for key, item in changes.items():
        if item is KeyError:
            del value[key]
        else:
            value[key] = item
    return value


def artifact(**changes: Any) -> dict[str, Any]:
    value = {"path": "starter.zip", "bytes": len(PKG_BYTES), "sha256": PKG_SHA}
    for key, item in changes.items():
        if item is KeyError:
            del value[key]
        else:
            value[key] = item
    return {"materials": value}


VERIFY = {"op": "verify", "path": PKG, "family": "materials"}
pkg_file = {PKG: b64(PKG_BYTES)}
add_seed("verify: no descriptor", pkg_file, [VERIFY])
add_seed("verify: no descriptor and no package", {}, [VERIFY])
add_seed("verify: valid", {**pkg_file, DESC: dumps(release())}, [VERIFY])
add_seed("verify: valid for another family fails", {**pkg_file, DESC: dumps(release())}, [{**VERIFY, "family": "luts"}])
add_seed("verify: unicode family", {**pkg_file, DESC: dumps(release())}, [{**VERIFY, "family": "\u6750"}])
add_seed("verify: two families", {**pkg_file, DESC: dumps(release(artifacts={
    "materials": artifact()["materials"], "luts": {"path": "starter.zip", "bytes": len(PKG_BYTES), "sha256": PKG_SHA}}))},
    [VERIFY, {**VERIFY, "family": "luts"}])
add_seed("verify: package at the root", {"starter.zip": b64(PKG_BYTES), "resource-release.json": dumps(release())},
         [{"op": "verify", "path": "starter.zip", "family": "materials"}])
add_seed("verify: package one level deep", {"a/starter.zip": b64(PKG_BYTES), "resource-release.json": dumps(release())},
         [{"op": "verify", "path": "a/starter.zip", "family": "materials"}])
add_seed("verify: package three levels deep", {"a/b/c/starter.zip": b64(PKG_BYTES), "a/resource-release.json": dumps(release())},
         [{"op": "verify", "path": "a/b/c/starter.zip", "family": "materials"}])
add_seed("verify: descriptor missing for a deeper package", {"a/b/c/starter.zip": b64(PKG_BYTES), "a/b/resource-release.json": dumps(release())},
         [{"op": "verify", "path": "a/b/c/starter.zip", "family": "materials"}])
add_seed("verify: package missing (path equal)", {DESC: dumps(release())}, [VERIFY])
add_seed("verify: package missing (path differs)", {DESC: dumps(release(artifacts=artifact(path="other.zip")))}, [VERIFY])
add_seed("verify: descriptor too big", {**pkg_file, DESC: {"repeat": [" ", 512 * 1024 + 1]}}, [VERIFY])
add_seed("verify: descriptor at the size limit is parsed", {**pkg_file, DESC: {"repeat": [" ", 512 * 1024]}}, [VERIFY])
add_seed("verify: descriptor at the size limit, valid", {**pkg_file, DESC: text(json.dumps(release()) + " " * (512 * 1024 - len(json.dumps(release()))))}, [VERIFY])
add_seed("verify: descriptor empty", {**pkg_file, DESC: text("")}, [VERIFY])
add_seed("verify: descriptor invalid json", {**pkg_file, DESC: text("{")}, [VERIFY])
add_seed("verify: descriptor invalid utf-8", {**pkg_file, DESC: b64(b"\xff\xfe{}")}, [VERIFY])
for _name, _bytes in [
    ("lone continuation", b"\x80"), ("c0", b"\xc0\x80"), ("c1", b"\xc1\xbf"), ("f5", b"\xf5\x80\x80\x80"), ("ff", b"\xff"),
    ("2-byte cut", b"{\xc3"), ("2-byte bad continuation", b"{\xc3("), ("3-byte cut after one", b"[\xe4"), ("3-byte cut after two", b"[\xe4\xb8"),
    ("3-byte bad second", b"[\xe4(\x80"), ("3-byte bad third", b"[\xe4\xb8("), ("e0 overlong", b"\xe0\x80\x80"),
    ("e0 overlong cut", b"\xe0\x80"), ("ed surrogate", b"\xed\xa0\x80"), ("ed surrogate cut", b"\xed\xa0"),
    ("4-byte cut after one", b"\xf0"), ("4-byte cut after two", b"\xf0\x9f"), ("4-byte cut after three", b"\xf0\x9f\x98"),
    ("4-byte bad second", b"\xf0(\x98\x80"), ("4-byte bad third", b"\xf0\x9f(\x80"), ("4-byte bad fourth", b"\xf0\x9f\x98("),
    ("f0 overlong", b"\xf0\x80\x80\x80"), ("f4 too large", b"\xf4\x90\x80\x80"), ("f4 too large cut", b"\xf4\x90"),
    ("after valid text", b'{"a": "\xe4\xb8\xad\xff"}'), ("far from the start", b" " * 300 + b"\xff"),
    ("two errors", b"\xff\xfe"), ("cut after valid 3-byte", b"\xe4\xb8\xad\xe4"),
]:
    add_seed(f"verify: descriptor utf-8 error: {_name}", {**pkg_file, DESC: b64(_bytes)}, [VERIFY])
add_seed("verify: descriptor with CRLF is valid", {**pkg_file, DESC: b64(json.dumps(release(), indent=2).replace("\n", "\r\n").encode())}, [VERIFY])
add_seed("verify: descriptor with CR is valid", {**pkg_file, DESC: b64(json.dumps(release(), indent=2).replace("\n", "\r").encode())}, [VERIFY])
add_seed("verify: descriptor with CRLF and a syntax error", {**pkg_file, DESC: b64(b'{\r\n"kind": 1,\r\n\r\n"x": ,\r\n}')}, [VERIFY])
add_seed("verify: descriptor with CR and a syntax error", {**pkg_file, DESC: b64(b'{\r"kind": 1,\r\r"x": ,\r}')}, [VERIFY])
add_seed("verify: descriptor with a raw CR in a string", {**pkg_file, DESC: b64(b'{"kind": "a\rb"}')}, [VERIFY])
add_seed("verify: descriptor with a raw CRLF in a string", {**pkg_file, DESC: b64(b'{"kind": "a\r\nb"}')}, [VERIFY])
add_seed("verify: descriptor with LF only and a syntax error", {**pkg_file, DESC: b64(b'{\n"kind": 1,\n\n"x": ,\n}')}, [VERIFY])
add_seed("verify: descriptor bom", {**pkg_file, DESC: b64(b"\xef\xbb\xbf" + json.dumps(release()).encode())}, [VERIFY])
add_seed("verify: descriptor list", {**pkg_file, DESC: dumps([release()])}, [VERIFY])
add_seed("verify: descriptor null", {**pkg_file, DESC: text("null")}, [VERIFY])
add_seed("verify: descriptor nan", {**pkg_file, DESC: text('{"kind": NaN}')}, [VERIFY])
for _name, _release in [
    ("wrong kind", release(kind="other")), ("kind missing", release(kind=KeyError)), ("kind None", release(kind=None)),
    ("kind list", release(kind=["lumina_resource_release"])), ("schema 2", release(schema_version=2)),
    ("schema 1.0", release(schema_version=1.0)), ("schema true", release(schema_version=True)),
    ("schema '1'", release(schema_version="1")), ("schema missing", release(schema_version=KeyError)),
    ("schema 0", release(schema_version=0)), ("schema false", release(schema_version=False)),
    ("schema 1.5", release(schema_version=1.5)), ("schema None", release(schema_version=None)),
    ("schema big", release(schema_version=2**70)), ("schema list", release(schema_version=[1])),
    ("artifacts missing", release(artifacts=KeyError)), ("artifacts None", release(artifacts=None)),
    ("artifacts list", release(artifacts=[artifact()["materials"]])), ("artifacts empty", release(artifacts={})),
    ("artifact None", release(artifacts={"materials": None})), ("artifact list", release(artifacts={"materials": []})),
    ("artifact empty", release(artifacts={"materials": {}})),
    ("artifact string", release(artifacts={"materials": "starter.zip"})),
    ("path differs", release(artifacts=artifact(path="x.zip"))), ("path missing", release(artifacts=artifact(path=KeyError))),
    ("path None", release(artifacts=artifact(path=None))), ("path with dir", release(artifacts=artifact(path="packs/starter.zip"))),
    ("path case", release(artifacts=artifact(path="Starter.zip"))),
    ("bytes differs", release(artifacts=artifact(bytes=1))), ("bytes missing", release(artifacts=artifact(bytes=KeyError))),
    ("bytes float equal", release(artifacts=artifact(bytes=float(len(PKG_BYTES))))),
    ("bytes float differs", release(artifacts=artifact(bytes=len(PKG_BYTES) + 0.5))),
    ("bytes string", release(artifacts=artifact(bytes=str(len(PKG_BYTES))))),
    ("bytes true", release(artifacts=artifact(bytes=True))), ("bytes None", release(artifacts=artifact(bytes=None))),
    ("bytes big", release(artifacts=artifact(bytes=2**70))), ("bytes negative", release(artifacts=artifact(bytes=-len(PKG_BYTES)))),
    ("version missing", release(dataset_version=KeyError)), ("version empty", release(dataset_version="")),
    ("version None", release(dataset_version=None)), ("version number", release(dataset_version=1)),
    ("version list", release(dataset_version=["a"])), ("version unicode", release(dataset_version="\u7248\u672c")),
    ("version whitespace", release(dataset_version=" ")),
    ("sha wrong", release(artifacts=artifact(sha256="0" * 64))), ("sha uppercase", release(artifacts=artifact(sha256=PKG_SHA.upper()))),
    ("sha missing", release(artifacts=artifact(sha256=KeyError))), ("sha None", release(artifacts=artifact(sha256=None))),
    ("sha number", release(artifacts=artifact(sha256=5))), ("sha prefixed", release(artifacts=artifact(sha256="sha256:" + PKG_SHA))),
    ("sha padded", release(artifacts=artifact(sha256=PKG_SHA + " "))),
    ("extra keys", {**release(), "extra": [1, {"b": 2}], "artifacts": {"materials": {**artifact()["materials"], "x": 1}, "other": 3}}),
    ("version big text", release(dataset_version="v" * 5000)),
]:
    add_seed(f"verify: {_name}", {**pkg_file, DESC: dumps(_release)}, [VERIFY])
add_seed("verify: package of other bytes with the right size", {PKG: b64(b"x" * len(PKG_BYTES)), DESC: dumps(release())}, [VERIFY])
add_seed("verify: empty package", {PKG: text(""), DESC: dumps(release(artifacts=artifact(
    bytes=0, sha256=hashlib.sha256(b"").hexdigest())))}, [VERIFY])
add_seed("verify: bytes true and a one byte package", {PKG: text("x"), DESC: dumps(release(artifacts=artifact(
    bytes=True, sha256=hashlib.sha256(b"x").hexdigest())))}, [VERIFY])
add_seed("verify: bytes false and an empty package", {PKG: text(""), DESC: dumps(release(artifacts=artifact(
    bytes=False, sha256=hashlib.sha256(b"").hexdigest())))}, [VERIFY])
add_seed("verify: big package", {PKG: {"repeat": ["z", 3 * 1024 * 1024 + 5]}, DESC: dumps(release(artifacts=artifact(
    bytes=3 * 1024 * 1024 + 5, sha256=hashlib.sha256(b"z" * (3 * 1024 * 1024 + 5)).hexdigest())))}, [VERIFY])
add_seed("verify: package name with unicode", {"materials/_sync/p/\u8d44\u6e90.zip": b64(PKG_BYTES), DESC: dumps(release(artifacts=artifact(path="\u8d44\u6e90.zip")))},
         [{"op": "verify", "path": "materials/_sync/p/\u8d44\u6e90.zip", "family": "materials"}])
add_seed("verify: sequence", {**pkg_file, DESC: dumps(release())}, [VERIFY, VERIFY, {**VERIFY, "family": "luts"}])

# seed_catalog_signature
SIG = {"op": "signature", "path": PKG, "family": "materials"}
add_seed("signature: no descriptor", pkg_file, [SIG])
add_seed("signature: with descriptor", {**pkg_file, DESC: dumps(release())}, [SIG])
add_seed("signature: empty package", {PKG: text("")}, [SIG])
add_seed("signature: missing package", {}, [SIG])
add_seed("signature: missing package with descriptor", {DESC: dumps(release())}, [SIG])
add_seed("signature: descriptor is empty", {**pkg_file, DESC: text("")}, [SIG])
add_seed("signature: other family", {**pkg_file, DESC: dumps(release())}, [{**SIG, "family": "luts"}])
add_seed("signature: package at the root", {"starter.zip": b64(PKG_BYTES), "resource-release.json": dumps(release())},
         [{"op": "signature", "path": "starter.zip", "family": "materials"}])

# ---------------------------------------------------------------------------------------------------------

save_json(OUT / "board.json", {"cases": board_cases})
save_json(OUT / "published.json", {"cases": published_cases})
save_json(OUT / "filament.json", {"cases": filament_cases, "steps": step_cases})
save_json(OUT / "seed.json", {"cases": seed_cases})
write_manifest(
    OUT, source="tools/oracle/gen_registry_seed.py: made from formulas and constants, then run through the original functions",
    license="AGPL-3.0-only",
)
print(f"board {len(board_cases)}, published {len(published_cases)}, filament {len(filament_cases)}, "
      f"steps {len(step_cases)}, seed {len(seed_cases)}")
