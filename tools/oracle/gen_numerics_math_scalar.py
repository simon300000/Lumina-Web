# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for np.isclose / np.allclose with numpy.float64 scalars, written after the review of np_math.ts
(the first version treated every scalar as a Python float). NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_math_scalar.py

A Python float is "weak" and takes the type of the array it meets (float32 stays float32); a numpy.float64 scalar is
not weak (float32 array with it is computed in float64). lut_color_matcher.py:93-95 compares a float32 array
(`np.linalg.norm` of float32 Lab rows) with `distances[row]`, a numpy.float64 from KDTree, with rtol=0 and atol=1e-12.

Writes tests/fixtures/numerics/math/scalar/{cases.json, inputs.npz, manifest.json}: a new folder, so that the
earlier data stay as they are. An operand is {"dtype": "f32" | "f64" | "py" | "f64s", ...}; "f64s" is a numpy.float64
scalar and is stored as an array of one float64. Results: isclose as 0/1 lists, allclose as [0] or [1].
`differences` counts the pairs of cases (numpy.float64 scalar against the same value as a Python float) whose
results differ. Every sample is synthetic.
"""
from __future__ import annotations

import json
import struct
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "math" / "scalar"
rng = np.random.default_rng(20261204)
inputs: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []
pairs: list[tuple[int, int]] = []
stored: dict[Any, str] = {}


def hx(v: float) -> str:
    return struct.pack(">d", v).hex()


def operand(value: Any, name: str) -> dict[str, Any]:
    """value: an array, ("np64", number) for a numpy.float64 scalar, or a number for a Python float."""
    if isinstance(value, np.ndarray):
        key = (value.dtype.str, value.shape, value.tobytes())
        name = stored.setdefault(key, name)  # an array used again is stored once
        inputs[name] = value
        return {"dtype": "f32" if value.dtype == np.float32 else "f64", "name": name}
    if isinstance(value, tuple):
        inputs[name] = np.array([value[1]], dtype=np.float64)
        return {"dtype": "f64s", "name": name}
    return {"dtype": "py", "value": hx(float(value))}


def python_value(value: Any) -> Any:
    if isinstance(value, tuple):
        return np.float64(value[1])
    return value


def add(op: str, a: Any, b: Any, rtol: Any, atol: Any, equal_nan: bool = False) -> int:
    n = len(cases)
    args = {"a": operand(a, f"s{n}_a"), "b": operand(b, f"s{n}_b"), "rtol": operand(rtol, f"s{n}_r"),
            "atol": operand(atol, f"s{n}_t"), "equal_nan": equal_nan}
    pa, pb, pr, pt = map(python_value, (a, b, rtol, atol))
    with np.errstate(all="ignore"):
        if op == "isclose":
            out = [int(v) for v in np.atleast_1d(np.isclose(pa, pb, rtol=pr, atol=pt, equal_nan=equal_nan))]
        else:
            out = [int(bool(np.allclose(pa, pb, rtol=pr, atol=pt, equal_nan=equal_nan)))]
    cases.append({"op": op, "args": args, "out": out})
    return n


def pair(op: str, a: Any, b: Any, rtol: Any, atol: Any) -> None:
    """The same call with a numpy.float64 scalar and with a Python float in place of each scalar."""
    def py(v: Any) -> Any:
        return float(v[1]) if isinstance(v, tuple) else v

    first = add(op, a, b, rtol, atol)
    second = add(op, py(a), py(b), py(rtol), py(atol))
    pairs.append((first, second))


def make_scalar_against_float32() -> None:
    x = rng.random(40).astype(np.float32) * np.float32(5.0)
    x[:4] = x[4:8]  # repeated values
    for index in (0, 9, 25):
        for delta in (0.0, 5e-13, 3e-12, -2e-9, 4e-8):
            for rtol, atol in ((0.0, 1e-12), (0.0, 1e-9), (1e-5, 1e-8)):
                y = float(x[index]) + delta
                pair("isclose", x, ("np64", y), rtol, atol)
    # the scalar on the left
    for index in (1, 12, 30):
        for delta in (0.0, 1e-9, 5e-8):
            pair("isclose", ("np64", float(x[index]) + delta), x, 0.0, 1e-12)
    # allclose with a float32 array
    flat = np.full(10, 0.1, dtype=np.float32)
    for delta in (0.0, 1e-9, 2e-8):
        pair("allclose", flat, ("np64", 0.1 + delta), 0.0, 1e-12)
        pair("allclose", flat, ("np64", 0.1 + delta), 1e-5, 1e-8)
    # numpy.float64 tolerances against float32 arrays
    y32 = (x + np.float32(1e-6)).astype(np.float32)
    add("isclose", x, y32, 1e-5, 1e-8)
    add("isclose", x, y32, 0.0, ("np64", 1e-6))
    add("isclose", x, y32, ("np64", 1e-5), 1e-8)
    add("isclose", x, y32, ("np64", 1e-7), ("np64", 1e-8))
    add("isclose", x, y32, 0.0, 1e-6)


def make_lut_color_matcher() -> None:
    """lut_color_matcher.py:93-95: float32 norms against the float64 distance of KDTree, rtol=0, atol=1e-12."""
    for trial in range(6):
        n = int(rng.integers(8, 30))
        lut = (rng.random((n, 3)) * np.array([100.0, 255.0, 255.0]) - np.array([0.0, 128.0, 128.0])).astype(np.float32)
        lut[1] = lut[0]  # equal rows: a tie
        query = lut[int(rng.integers(0, n))] + np.float32(0.0)
        if trial % 2:
            query = (rng.random(3) * 50).astype(np.float32)
        candidate_distances = np.linalg.norm(lut - query, axis=1)  # float32, as in the product
        assert candidate_distances.dtype == np.float32
        # KDTree works in float64: the exact distance of the float32 rows
        d64 = np.sqrt(((lut.astype(np.float64) - query.astype(np.float64)) ** 2).sum(axis=1))
        for row in (0, int(rng.integers(2, n)), int(np.argmin(d64))):
            pair("isclose", candidate_distances, ("np64", float(d64[row])), 0.0, 1e-12)
    # the values the same function sees when the distances are float64 (the ordinary database path)
    for trial in range(3):
        lut = rng.random((20, 3)) * 100
        query = lut[3] + 0.0
        distances = np.linalg.norm(lut - query, axis=1)
        for row in (3, 7):
            pair("isclose", distances, ("np64", float(distances[row])), 0.0, 1e-12)


def make_float64_control() -> None:
    x = rng.random(30) * 3
    for index in (0, 5, 29):
        for delta in (0.0, 5e-13, 3e-12, 1e-9):
            pair("isclose", x, ("np64", float(x[index]) + delta), 0.0, 1e-12)
            pair("isclose", x, ("np64", float(x[index]) + delta), 1e-5, 1e-8)
    pair("allclose", x, ("np64", float(x[0])), 0.0, 1e-12)


def main() -> None:
    deterministic()
    make_scalar_against_float32()
    make_lut_color_matcher()
    make_float64_control()
    differing = [(a, b) for a, b in pairs if cases[a]["out"] != cases[b]["out"]]
    f32_pairs = [(a, b) for a, b in pairs if "f32" in (cases[a]["args"]["a"]["dtype"], cases[a]["args"]["b"]["dtype"])]
    f64_pairs = [p for p in pairs if p not in f32_pairs]
    print(f"{len(pairs)} pairs: {len(differing)} differ; float32 arrays: {sum(p in differing for p in f32_pairs)} of "
          f"{len(f32_pairs)}; float64 arrays: {sum(p in differing for p in f64_pairs)} of {len(f64_pairs)}")
    if sum(p in differing for p in f64_pairs):
        raise SystemExit("a float64 array must not distinguish the two kinds of scalar")
    if len(differing) < 20:
        raise SystemExit("too few pairs that distinguish a numpy.float64 scalar from a Python float")
    OUT.mkdir(parents=True, exist_ok=True)
    save_npz(OUT / "inputs.npz", **inputs)
    (OUT / "cases.json").write_text(
        json.dumps({"differences": len(differing), "pairs": pairs, "cases": cases}, separators=(",", ":")) + "\n", encoding="utf-8")
    write_manifest(OUT, source="Synthetic samples made by this script with formulas and seeded random numbers",
                   license="AGPL-3.0-only", extra={"numpy": np.__version__})
    print(len(cases), "cases", sum(p.stat().st_size for p in OUT.iterdir()), "bytes")


if __name__ == "__main__":
    main()
