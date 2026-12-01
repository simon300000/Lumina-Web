# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/recipe_order.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_recipe_order.py

Runs upstream ec3df716 with synthetic input. Writes tests/fixtures/rasterpipe/recipe_order/cases.json:
one entry per call, with either "result" or "error" (type and text). "nan", "inf" and "-inf" stand for
those floats. Arrays are {"dtype", "shape", "data"}. "same" tells whether upstream returned its input.
"""
from __future__ import annotations

import math
import warnings
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from core import recipe_order

OUT = FIXTURES / "rasterpipe" / "recipe_order"
ORDERS = ["Top2Bottom", "Bottom2Top", "", "top2bottom", None]
cases: list[dict[str, Any]] = []


def encode(value: Any) -> Any:
    if isinstance(value, np.ndarray):
        return {"dtype": value.dtype.name, "shape": list(value.shape), "data": value.ravel().tolist()}
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    if isinstance(value, (list, tuple)):
        return [encode(v) for v in value]
    return value


def call(fn: str, *args: Any) -> None:
    case: dict[str, Any] = {"fn": fn, "args": [encode(a) for a in args]}
    before = [a.copy() if isinstance(a, np.ndarray) else a for a in args]
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        try:
            result = getattr(recipe_order, fn)(*args)
        except Exception as error:
            case["error"] = {"type": type(error).__name__, "message": str(error)}
        else:
            case["result"] = encode(result)
            if isinstance(args[0], np.ndarray):
                case["same"] = result is args[0]
    for old, new in zip(before, args, strict=True):
        assert not isinstance(old, np.ndarray) or np.array_equal(old, new)
    cases.append(case)


def matrices() -> None:
    name = "pad_material_matrix_layers"
    base = np.arange(2 * 3 * 2).reshape(2, 3, 2) % 5
    mask = np.array([[1, 0, 1], [0, 1, 1]], dtype=bool)
    for dtype in (np.int8, np.int16, np.int32, np.int64, np.uint8, np.uint16, np.uint32, np.uint64):
        matrix = base.astype(dtype)
        if dtype in (np.uint32, np.uint64):
            matrix[0, 0, 0] = np.iinfo(dtype).max  # wraps when upstream converts it to int32
        else:
            matrix[0, 0, 0] = np.iinfo(dtype).max if np.issubdtype(dtype, np.unsignedinteger) else -1
        for order in ("Top2Bottom", "Bottom2Top"):
            call(name, matrix, 5, 3, order)
            call(name, matrix, 5, 3, order, mask)
        call(name, matrix, 2, 3, "Top2Bottom", mask)  # unchanged, even for unsigned types
    matrix = base.astype(np.int32)
    for order in ("", "bottom2top"):  # this function does not normalize the order
        call(name, matrix, 3, 0, order, mask)
    call(name, matrix, 1, 0, "Top2Bottom")
    call(name, matrix, 4, -1, "Top2Bottom", mask.astype(np.uint8) * 7)
    call(name, matrix, 4, 0, "Top2Bottom", mask[:1])
    call(name, matrix, 2, 0, "Top2Bottom", mask[:1])  # enough layers: the mask is not checked
    call(name, matrix[:0], 4, 0, "Top2Bottom", mask[:0])
    call(name, matrix[:, :, :0], 2, 4, "Bottom2Top", mask)


def main() -> None:
    for value in ORDERS:
        call("normalize_layer_order", value)
        call("normalize_layer_order", value, "Bottom2Top")
    for recipe in ([], [3], [0, 1, 2, 3, -1]):
        for source in ORDERS:
            for target in ORDERS:
                call("convert_recipe_between_orders", recipe, source, target)
            call("normalize_recipe_to_internal_order", recipe, source)
            call("normalize_recipe_to_internal_order", recipe, source, "Top2Bottom")
    call("convert_recipe_between_orders", [1.9, -1.9, True], "Top2Bottom", "Bottom2Top")

    expand = "expand_recipe_by_layer_height"
    recipes: list[list[int]] = [[], [1], [1, 1, 2, 2], [1, 1, 2, 3], [0, 0, 0, 5, 5, 5], [1, 2, 3]]
    heights = [
        (0.08, 0.08), (0.08, 0.0805), (0.08, 0.0811), (0.16, 0.08), (0.08, 0.16), (0.24, 0.08), (0.08, 0.24),
        (0.2, 0.08), (0.08, 0.2), (0.1201, 0.04), (0.04, 0.1201), (0.0, 0.08), (0.08, 0.0), (-0.1, 0.08),
        (0.0, 0.0), (0.0001, 0.0), (1, 2), (2, 1), (math.nan, 0.08), (0.08, math.nan), (math.inf, 0.08),
        (0.08, math.inf), (math.inf, math.inf), (-math.inf, 0.08), (1e308, 1e-308), (1e-308, 1e308),
    ]
    for recipe in recipes:
        for source_height, target_height in heights:
            call(expand, recipe, source_height, target_height)
    for source in ORDERS:
        for target in ORDERS:
            call(expand, [1, 1, 2, 2], 0.08, 0.16, source, target)
            call(expand, [1, 2], 0.16, 0.08, source, target)
    for eps in (0.0, 0.01, 0.5, 1.0):
        for pair in ((0.2, 0.08), (0.08, 0.2), (5.0, 2.0), (2.0, 5.0), (7.0, 2.0), (2.0, 7.0)):
            call(expand, [1, 1, 1, 1], *pair, "Top2Bottom", None, eps)

    for height in (0.08, 0.2, 0.005, 0.015, 0.025, 0.125, 0.375, 1, 12.345, -0.001, 0.0):
        call("build_mode_key", height, 5)
    call("build_mode_key", 0.08, 6.9)
    call("build_mode_key", "0.08", "5")

    for recipe in ([], [1, 2, 3]):
        for layers in (-5, -1, 0, 2, 3, 5):
            for order in ORDERS:
                call("pad_recipe_to_layer_count", recipe, layers, 4, order)
    matrices()

    # Added before recipe_order.ts existed, for calls in predictive_lut.py: heights that are not finite,
    # and rows of an int32 array.
    for height in (math.nan, math.inf, -math.inf):
        call("build_mode_key", height, 5)
    rows = np.array([[0, 1, 2, -1], [3, 3, 0, 0]], dtype=np.int32)
    for row in rows:
        for target in ("Top2Bottom", "Bottom2Top", "unknown"):
            call("convert_recipe_between_orders", row, "Top2Bottom", target)
            call("convert_recipe_between_orders", row, "unknown", target)

    assert {c["fn"] for c in cases} == {
        n for n, f in vars(recipe_order).items() if callable(f) and getattr(f, "__module__", "") == recipe_order.__name__}
    save_json(OUT / "cases.json", {"numpy": np.__version__, "cases": cases})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic input", license="AGPL-3.0-only")
    errors = sorted({f"{c['error']['type']}: {c['error']['message']}" for c in cases if "error" in c})
    print(len(cases), "cases,", (OUT / "cases.json").stat().st_size, "bytes", *errors, sep="\n")


if __name__ == "__main__":
    main()
