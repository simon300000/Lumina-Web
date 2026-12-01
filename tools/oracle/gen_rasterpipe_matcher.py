# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the nearest-colour ties in processing_ops/lut_color_matcher.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_matcher.py

Runs the unchanged functions of upstream ec3df716 and also records the types of the values
that each path gives to numpy.isclose. For comparison, every case is repeated with the scalar
distance as a Python float ("weak"). That is NOT upstream's behaviour: it only shows which
cases notice the difference. All input is synthetic. Writes
tests/fixtures/rasterpipe/matcher/: arrays.npz and cases.json.
"""
from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from unittest import mock

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest
from scipy.spatial import KDTree

deterministic()

from core.native_reference import detect_opencv_lab_encoding
from core.pipeline.processing_ops import lut_color_matcher as matcher

OUT = FIXTURES / "rasterpipe" / "matcher"
ATOL = matcher._TIE_DISTANCE_ATOL
arrays: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []
real_isclose = np.isclose


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.asarray(a)
    key = array_digest(a)[:16]
    arrays.setdefault(key, np.array(a))
    return {"array": key, "dtype": a.dtype.str}


def describe(value: Any) -> str:
    if isinstance(value, np.ndarray):
        return f"array {value.dtype.name} {value.ndim}d"
    if isinstance(value, np.generic):
        return f"scalar {value.dtype.name}"
    return type(value).__name__


def run(call, weak: bool = False):
    """Returns the result and the distinct operand types of numpy.isclose, in order of use."""
    seen: list[list[str]] = []

    def isclose(a, b, **kwargs):
        operands = [describe(a), describe(b)]
        if operands not in seen:
            seen.append(operands)
        if weak and isinstance(b, np.generic):
            b = float(b)
        return real_isclose(a, b, **kwargs)

    with mock.patch.object(np, "isclose", isclose):
        return call(), seen


def match_case(name: str, unique: np.ndarray, lut_rgb: np.ndarray, runtime_lab: np.ndarray | None) -> None:
    stacks = np.stack([np.arange(len(lut_rgb)) // 4**i % 4 for i in range(6)], axis=1).astype(np.int32)
    lab = matcher._rgb_to_lab(lut_rgb)
    runtime = None if runtime_lab is None else SimpleNamespace(pred_lab=runtime_lab)

    def call():
        return matcher._match_colors_to_db(unique, lab, KDTree(lab), lut_rgb=lut_rgb, predictive_runtime=runtime)

    (indices, distances), types = run(call)
    (weak, _), _ = run(call, weak=True)
    # The whole way to the final recipe, as in map_pixels_to_lut().
    image = unique.reshape(1, -1, 3)
    order = np.lexsort((unique[:, 2], unique[:, 1], unique[:, 0]))
    rgb, recipes = matcher.map_pixels_to_lut(
        image, unique[order], indices[order], lut_rgb, stacks, 1, len(unique), stacks.shape[1])
    cases.append({
        "fn": "match", "name": name,
        "encoding": None if runtime_lab is None else detect_opencv_lab_encoding(runtime_lab),
        "args": {"unique": ref(unique), "lut_rgb": ref(lut_rgb), "stacks": ref(stacks),
                 "runtime_lab": None if runtime_lab is None else ref(runtime_lab)},
        # The float32 Lab values of the predictive path. predictive_lut.py makes them, and it is another port.
        "lab": None if runtime_lab is None else {
            "unique": ref(matcher._rgb_to_runtime_opencv_lab(unique, runtime_lab)),
            "lut": ref(matcher._rgb_to_runtime_opencv_lab(lut_rgb, runtime_lab))},
        "lut_lab_dtype": lab.dtype.str, "isclose": types,
        "result": {"indices": ref(indices), "distances": ref(distances), "rgb": ref(rgb), "recipes": ref(recipes)},
        "weak_differs": int(np.count_nonzero(weak != indices)),
    })


def tie_case(name: str, offsets: list[float], dtype: type) -> None:
    """Two candidates on opposite sides of each colour: one at x, one at x + offset."""
    for distance in (1.0, 3.5, 5.0):
        for offset in offsets:
            lab = np.array([[50 + distance, 0, 0], [50, distance + offset, 0], [90, 90, 90]], dtype=dtype)
            # The second candidate is nearer in RGB, so it wins only if upstream sees a tie.
            lut_rgb = np.array([[200, 0, 0], [10, 10, 10], [0, 0, 255]], dtype=np.uint8)
            unique = np.array([[10, 10, 10]], dtype=np.uint8)
            unique_lab = np.array([[50, 0, 0]], dtype=dtype)
            tree = KDTree(lab)
            distances, indices = tree.query(unique_lab)

            def call():
                return matcher._break_nearest_ties_by_rgb_distance(
                    unique, unique_lab, lab, lut_rgb, tree, distances, indices)

            result, types = run(call)
            weak, _ = run(call, weak=True)
            cases.append({
                "fn": "ties", "name": f"{name}, distance {distance}, offset {offset!r}",
                "args": {"unique": ref(unique), "unique_lab": ref(unique_lab), "lut_lab": ref(lab),
                         "lut_rgb": ref(lut_rgb)},
                "query": {"distance": float(distances[0]), "index": int(indices[0])},
                "isclose": types, "result": {"index": int(result[0])},
                "weak_differs": int(weak[0] != result[0]),
            })


def main() -> None:
    rng = np.random.default_rng(95)
    integer_lab = np.array([[120, 128, 140], [200, 130, 126]], dtype=np.float32)
    float_lab = np.array([[50.5, -3.25, 12.0], [80.0, 4.5, -20.0]], dtype=np.float32)
    assert detect_opencv_lab_encoding(integer_lab) == "uint8"
    assert detect_opencv_lab_encoding(float_lab) == "float"
    # Dark colours share few 8-bit Lab values, so there are many equal distances.
    for name, high, count in [("dark colours", 40, 400), ("all colours", 256, 600)]:
        lut_rgb = rng.integers(0, high, (count, 3), dtype=np.uint8)
        lut_rgb = np.concatenate([lut_rgb, lut_rgb[::7]])  # duplicate colours with other recipes
        unique = np.unique(rng.integers(0, high, (300, 3), dtype=np.uint8), axis=0)
        match_case(f"{name}, database", unique, lut_rgb, None)
        match_case(f"{name}, integer encoding", unique, lut_rgb, integer_lab)
        match_case(f"{name}, float encoding", unique, lut_rgb, float_lab)
    gray = np.repeat(np.arange(0, 256, 5, dtype=np.uint8)[:, None], 3, axis=1)
    coloured = rng.integers(0, 256, (200, 3), dtype=np.uint8)
    match_case("gray input, database", gray, np.concatenate([coloured, gray[::4] // 2 * 2]), None)
    match_case("one entry, database", gray, coloured[:1], None)

    # Both sides of the tolerance for float64, and the same offsets after rounding to float32.
    offsets = [0.0, 5e-13, ATOL, 1.5e-12, 2e-12, 1e-11, 1e-7, 5e-7]
    tie_case("float64", offsets + [-o for o in offsets[1:]], np.float64)
    tie_case("float32", offsets + [-o for o in offsets[1:]], np.float32)

    # Added before lut_color_matcher.ts existed: .npy and .npz files can hold int64 colours. Lab only uses the
    # lowest 8 bits, so colours that differ by multiples of 256 are tied. Their RGB distance uses int32,
    # where large squares wrap, and is then added as int64.
    rng = np.random.default_rng(107)
    for name, high in [("int64 colours", 1), ("int64 colours with wrapping squares", 400)]:
        base = rng.integers(0, 60, (60, 3))
        copies = [base + 256 * rng.integers(1 - high, high, base.shape) for _ in range(5)]
        unique = np.unique(base.astype(np.uint8), axis=0)
        wide = np.concatenate([base, *copies]).astype(np.int64)
        match_case(f"{name}, database", unique, rng.permutation(wide), None)
        match_case(f"{name}, integer encoding", unique, rng.permutation(wide), integer_lab)

    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", {"atol": ATOL, "cases": cases})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic input (fixed seed)", license="AGPL-3.0-only")
    for case in cases:
        if case["fn"] == "match":
            print(case["name"], case["encoding"], case["isclose"], "weak differs:", case["weak_differs"])
    for dtype in ("float64", "float32"):
        group = [c for c in cases if c["fn"] == "ties" and c["name"].startswith(dtype)]
        print(dtype, len(group), "ties", {str(c["isclose"]) for c in group},
              "weak differs:", sum(c["weak_differs"] for c in group))


if __name__ == "__main__":
    main()
