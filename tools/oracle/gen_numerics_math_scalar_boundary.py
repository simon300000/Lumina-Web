# SPDX-License-Identifier: AGPL-3.0-only
"""Boundary cases for np.isclose / np.allclose with numpy.float64 scalars (written after the review of np_math.ts and
after math/scalar/ had passed; this adds to it)
(the first version treated every scalar as a Python float). NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_math_scalar_boundary.py

A Python float is "weak" and takes the type of the array it meets (float32 stays float32); a numpy.float64 scalar is
not weak (float32 array with it is computed in float64). lut_color_matcher.py:93-95 compares a float32 array
(`np.linalg.norm` of float32 Lab rows) with `distances[row]`, a numpy.float64 from KDTree, with rtol=0 and atol=1e-12.

Writes tests/fixtures/numerics/math/scalar_boundary/{cases.json, inputs.npz, manifest.json}: a new folder, so that the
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

OUT = FIXTURES / "numerics" / "math" / "scalar_boundary"
rng = np.random.default_rng(20261205)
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


def make_boundary() -> None:
    """The scalar at 0, just inside, exactly at and just outside atol = 1e-12 (rtol = 0), against float32 arrays."""
    x = (rng.random(12) * 4 + 0.25).astype(np.float32)
    tolerance = 1e-12
    offsets = [0.0, tolerance * (1 - 2.0**-50), np.nextafter(tolerance, 0.0), tolerance, np.nextafter(tolerance, 1.0),
               tolerance * (1 + 2.0**-50), 2 * tolerance, -tolerance * (1 - 2.0**-50), -tolerance, -2 * tolerance,
               tolerance / 2, 1e-9, -1e-9]
    for index in (0, 5, 11):
        for delta in offsets:
            y = float(x[index]) + float(delta)
            pair("isclose", x, ("np64", y), 0.0, tolerance)
    # the same distances as a float64 array (control: no difference between the kinds)
    wide = x.astype(np.float64)
    for delta in offsets[:7]:
        pair("isclose", wide, ("np64", float(wide[3]) + float(delta)), 0.0, tolerance)
    # equal values and values one float32 step away, whole arrays
    flat = np.full(6, 1.5, dtype=np.float32)
    for delta in (0.0, 1e-12, 2e-12, float(np.spacing(np.float32(1.5)))):
        pair("allclose", flat, ("np64", 1.5 + delta), 0.0, tolerance)
        pair("allclose", flat, ("np64", 1.5 + delta), 1e-5, 1e-8)


def main() -> None:
    deterministic()
    make_boundary()
    differing = [(a, b) for a, b in pairs if cases[a]["out"] != cases[b]["out"]]
    f32_pairs = [(a, b) for a, b in pairs if "f32" in (cases[a]["args"]["a"]["dtype"], cases[a]["args"]["b"]["dtype"])]
    f64_pairs = [p for p in pairs if p not in f32_pairs]
    print(f"{len(pairs)} pairs: {len(differing)} differ; float32 arrays: {sum(p in differing for p in f32_pairs)} of "
          f"{len(f32_pairs)}; float64 arrays: {sum(p in differing for p in f64_pairs)} of {len(f64_pairs)}")
    if sum(p in differing for p in f64_pairs):
        raise SystemExit("a float64 array must not distinguish the two kinds of scalar")
    if len(differing) < 5:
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
