# SPDX-License-Identifier: AGPL-3.0-only
"""More reference data for web/src/lib/np_math.ts, from NumPy 2.5.5 (macOS arm64). It adds to, and never
replaces, tests/fixtures/numerics/math/cases.json and inputs.npz (tools/oracle/gen_numerics_math.py).

    tools/oracle/run.sh python tools/oracle/gen_numerics_math_more.py

Writes tests/fixtures/numerics/math/more/{cases.json, inputs.npz, manifest.json} (a new folder, so that the
first data and its manifest stay as they are):
  linspace_int64   np.linspace(start, stop, num, endpoint, dtype=np.int64) including the values where the
                   conversion from float64 is undefined in C (NaN, infinities, beyond +-2**63) and what the
                   arm64 reference does with them, and the warnings NumPy raises
  interp           np.interp where the slopes are precomputed (len(xp) <= len(x)) and where they are not; the
                   generator checks that the results equal the fused multiply-add form and that the unfused
                   form would differ on some of them, in both paths
  isclose, allclose  int64 operands beyond 2**53 against int64, float64, float32 and Python floats
Results: int64 as decimal strings (up to 16 values) or {"len", "sha256"} of the little-endian int64 bytes;
floats and booleans as in cases.json. Every sample is synthetic.
"""
from __future__ import annotations

import hashlib
import json
import struct
import warnings
from fractions import Fraction
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "math" / "more"
rng = np.random.default_rng(20261203)
inputs: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []
WARNINGS: dict[str, int] = {}
INF = float("inf")
NAN = float("nan")


def hx(v: float) -> str:
    return struct.pack(">d", v).hex()


def expect_float(a: Any) -> Any:
    flat = np.array(a, dtype=np.float64).ravel() + 0.0
    flat[np.isnan(flat)] = np.float64("nan")
    if flat.size <= 16:
        return [hx(float(v)) for v in flat]
    return {"len": int(flat.size), "sha256": hashlib.sha256(flat.astype("<f8").tobytes()).hexdigest()[:24]}


def expect_int(a: Any) -> Any:
    flat = np.asarray(a).astype(np.int64).ravel()
    if flat.size <= 16:
        return [str(int(v)) for v in flat]
    return {"len": int(flat.size), "sha256": hashlib.sha256(flat.astype("<i8").tobytes()).hexdigest()[:24]}


def run_recording(run: Any) -> tuple[Any, list[str]]:
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        value = run()
    return value, sorted({f"{w.category.__name__}: {w.message}" for w in caught})


# ------------------------------------------------------------------ linspace, dtype=int64

def linspace_int64(start: Any, stop: Any, num: int, endpoint: bool = True) -> None:
    """start and stop are Python floats or ints; ints are written as {"int": decimal}."""
    def arg(v: Any) -> Any:
        return {"int": str(v)} if isinstance(v, int) else hx(v)

    case: dict[str, Any] = {"op": "linspace_int64", "args": {"start": arg(start), "stop": arg(stop), "num": num, "endpoint": endpoint}}
    try:
        value, caught = run_recording(lambda: np.linspace(start, stop, num, endpoint=endpoint, dtype=np.int64))
        case["out"] = expect_int(value)
        case["w"] = [WARNINGS.setdefault(text, len(WARNINGS)) for text in caught]
    except Exception as ex:  # noqa: BLE001
        case["err"] = [type(ex).__name__, str(ex)]
    cases.append(case)


def make_linspace_int64() -> None:
    big = [2.0**53 - 2, 2.0**53, 2.0**53 + 2, -(2.0**53), -(2.0**53) - 2, 2.0**62, 2.0**63 - 1024, 2.0**63, 2.0**63 + 2048,
           -(2.0**63), -(2.0**63) - 2048, 1e19, -1e19, 1e30, -1e30, 1.7976931348623157e308, -1.7976931348623157e308,
           INF, -INF, NAN, 0.0, -0.0, 0.5, -0.5, 1.5, -1.5, 2.5, 0.9999999999999999, -0.9999999999999999, 1e-300, -1e-300,
           5e-324, 9007199254740993.0, 4611686018427387904.0]
    for start in (0.0, -1.0, 2.0**53, -(2.0**53)):
        for stop in big:
            linspace_int64(start, stop, 3)
    for start in big:
        for stop in (1.0, 2.0**63, -(2.0**63)):
            linspace_int64(start, stop, 4)
    for value in big[::2]:
        for num in (0, 1):
            for endpoint in (True, False):
                linspace_int64(value, value, num, endpoint)
    for value in big[1::2]:
        linspace_int64(value, value, 2, True)
    # floor of negative values, endpoint False, tiny steps and huge steps
    for start, stop, num, endpoint in ((-5.5, 5.5, 12, True), (-5.5, 5.5, 12, False), (-0.1, 0.1, 5, True), (-1e-300, 1e-300, 5, True),
                                       (0.0, 1e-320, 7, True), (1e308, -1e308, 4, True), (-1e308, 1e308, 4, True),
                                       (0.0, 2.0**63, 9, True), (-(2.0**63), 2.0**63, 9, True), (2.0**52, 2.0**54, 9, True),
                                       (0.0, 1e15 + 0.5, 6, True), (-3.0, -3.0, 5, True), (7.0, -7.0, 15, True)):
        linspace_int64(start, stop, num, endpoint)
    # Python integers, as the product passes them (np.linspace(0, population, ..., dtype=np.int64))
    for population in (0, 1, 2, 10, 2**31 - 1, 2**31, 2**32, 2**53 - 1, 2**53, 2**53 + 1, 2**53 + 3, 2**60 + 1, 2**63 - 1):
        for sample in (1, 2, 5, 500000):
            linspace_int64(0, population, sample + 1)
    for population in (4_000_000, 89_478_485, 178_956_970, 2**32, 2**34 + 12345):  # up to the pixel limit and beyond
        linspace_int64(0, population, 500_001)


# ------------------------------------------------------------------ interp

def fused(a: float, b: float, c: float) -> float:
    return float(Fraction(a) * Fraction(b) + Fraction(c))


def interp_more(name: str, xp: np.ndarray, fp: np.ndarray, x: np.ndarray, left: float | None = None,
                shared: str | None = None) -> dict[str, int]:
    out = np.interp(x, xp, fp, left=left)
    stats = {"fused": 0, "unfused_differs": 0}
    if np.all(np.diff(xp) > 0):
        for xv, got in zip(x, out):
            if np.isnan(xv) or xv < xp[0] or xv > xp[-1]:
                continue
            j = int(np.searchsorted(xp, xv, side="right")) - 1
            if j >= len(xp) - 1 or xp[j] == xv:
                continue
            slope = (fp[j + 1] - fp[j]) / (xp[j + 1] - xp[j])
            if fused(float(slope), float(xv - xp[j]), float(fp[j])) != got:
                raise SystemExit(f"{name}: the reference is not the fused form")
            stats["fused"] += 1
            if float(slope * (xv - xp[j]) + fp[j]) != got:
                stats["unfused_differs"] += 1
    base = shared or name
    case = {"op": "interp", "args": {"x": f"{name}_x", "xp": f"{base}_xp", "fp": f"{base}_fp", "path": "slopes" if len(xp) <= len(x) else "direct"},
            "out": expect_float(out)}
    if left is not None:
        case["args"]["left"] = hx(left)
    inputs[f"{name}_x"], inputs[f"{base}_xp"], inputs[f"{base}_fp"] = x, xp, fp
    cases.append(case)
    return stats


def make_interp() -> None:
    totals = {"slopes": [0, 0], "direct": [0, 0]}
    for t in range(24):
        n = int(rng.integers(3, 40))
        xp = np.sort(rng.uniform(-10, 10, n))
        xp = np.unique(xp)
        fp = rng.uniform(-5, 5, len(xp))
        for lenx in (max(1, len(xp) // 2), len(xp) + 1, 3 * len(xp)):
            x = rng.uniform(-11, 11, lenx)
            stats = interp_more(f"more_interp{t}_{lenx}", xp, fp, x, shared=f"more_interp{t}")
            key = "slopes" if len(xp) <= lenx else "direct"
            totals[key][0] += stats["fused"]
            totals[key][1] += stats["unfused_differs"]
    for path, (fused_count, differs) in totals.items():
        print(f"interp {path}: {fused_count} results checked, the unfused form differs on {differs}")
        if differs < 50:
            raise SystemExit(f"too few discriminating results for the {path} path")
    # unordered, repeated, NaN in xp and x, in both paths
    for t in range(16):
        n = int(rng.integers(2, 30))
        xp = rng.integers(0, 12, n).astype(np.float64) / 2.0
        if t % 5 == 0:
            xp[int(rng.integers(0, n))] = NAN
        fp = rng.uniform(-3, 3, n)
        for lenx in (1, n, 2 * n):
            x = rng.integers(-2, 16, lenx).astype(np.float64) / 2.0
            if t % 7 == 0:
                x[0] = NAN
            interp_more(f"more_interp_unordered{t}_{lenx}", xp, fp, x, left=-1.5 if t % 3 == 0 else None)
    # int64 values beyond 2**53, converted to float64 as C does
    big = np.array([2**53, 2**53 + 1, 2**53 + 2, 2**53 + 3, 2**60 + 255, 2**62 + 1], dtype=np.int64)
    for name, xp, x in (("big_xp", big, big.astype(np.float64)), ("big_x", big.astype(np.float64), big),
                        ("big_both", big, big)):
        out = np.interp(x, xp, np.linspace(0.0, 1.0, len(big)))
        inputs[f"more_{name}_x"], inputs[f"more_{name}_xp"] = x, xp
        inputs[f"more_{name}_fp"] = np.linspace(0.0, 1.0, len(big))
        cases.append({"op": "interp", "args": {"x": f"more_{name}_x", "xp": f"more_{name}_xp", "fp": f"more_{name}_fp", "path": "int64"},
                      "out": expect_float(out)})
    f32 = rng.uniform(-3, 13, 50).astype(np.float32)
    out = np.interp(f32, np.arange(10), rng.uniform(0, 1, 10).astype(np.float32))
    inputs["more_f32_x"], inputs["more_f32_xp"] = f32, np.arange(10)
    inputs["more_f32_fp"] = rng.uniform(0, 1, 10).astype(np.float32)
    out = np.interp(f32, inputs["more_f32_xp"], inputs["more_f32_fp"])
    cases.append({"op": "interp", "args": {"x": "more_f32_x", "xp": "more_f32_xp", "fp": "more_f32_fp", "path": "float32"},
                  "out": expect_float(out)})


# ------------------------------------------------------------------ isclose with large integers

def operand(value: Any, name: str) -> dict[str, Any]:
    if isinstance(value, np.ndarray):
        inputs[name] = value
        return {"dtype": {np.float32: "f32", np.float64: "f64", np.int64: "i64"}[value.dtype.type], "name": name}
    return {"dtype": "py", "value": hx(float(value))}


def close_more(op: str, a: Any, b: Any, rtol: Any = 1e-5, atol: Any = 1e-8, equal_nan: bool = False) -> None:
    n = len(cases)
    args = {"a": operand(a, f"more_close{n}_a"), "b": operand(b, f"more_close{n}_b"), "rtol": operand(rtol, f"more_close{n}_r"),
            "atol": operand(atol, f"more_close{n}_t"), "equal_nan": equal_nan}
    with np.errstate(all="ignore"):
        if op == "isclose":
            out = np.isclose(a, b, rtol=rtol, atol=atol, equal_nan=equal_nan)
            cases.append({"op": op, "args": args, "out": expect_int(out)})
        else:
            cases.append({"op": op, "args": args, "out": [int(bool(np.allclose(a, b, rtol=rtol, atol=atol, equal_nan=equal_nan)))]})


def make_close() -> None:
    ints = np.array(sorted({2**53 - 1, 2**53, 2**53 + 1, 2**53 + 2, 2**53 + 3, 2**54 + 1, 2**60, 2**60 + 1, 2**60 + 255,
                            2**62 + 1, 2**63 - 1, -(2**53) - 1, -(2**60) - 1, -(2**63), 0, 1}), dtype=np.int64)
    same = np.repeat(ints, len(ints)), np.tile(ints, len(ints))
    floats = ints.astype(np.float64)
    for rtol, atol in ((1e-5, 1e-8), (0.0, 0.0), (0.0, 1.0), (0.0, 1024.0), (1e-17, 0.0), (2.0**-53, 0.0), (1e-5, 1e5)):
        close_more("isclose", *same, rtol, atol)
        close_more("isclose", same[0], same[1].astype(np.float64), rtol, atol)
        close_more("isclose", same[0].astype(np.float64), same[1], rtol, atol)
        close_more("isclose", same[0], same[1].astype(np.float32), rtol, atol)
        close_more("isclose", same[0].astype(np.float32), same[1], rtol, atol)
        close_more("isclose", ints, float(2**53), rtol, atol)
        close_more("isclose", float(2**63), ints, rtol, atol)
        close_more("isclose", ints, floats, rtol, atol)
        close_more("isclose", floats, ints + 1, rtol, atol)
    # product shapes: slot_meshing (float64 against int64), merged writer (list against list of ints)
    close_more("allclose", np.array([2.0 * 2**30, 7.0, 0.0]), np.array([2**31, 7, 0], dtype=np.int64), 0.0, 1e-9)
    close_more("allclose", np.array([float(2**53) + 2.0]), np.array([2**53 + 1], dtype=np.int64), 0.0, 0.0)
    close_more("allclose", np.array([1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]),
               np.array([1, 0, 0, 0, 1, 0, 0, 0, 1], dtype=np.int64), 0.0, 1e-9)
    close_more("allclose", ints, ints.astype(np.float64), 0.0, 0.0)


def main() -> None:
    deterministic()
    make_linspace_int64()
    make_interp()
    make_close()
    OUT.mkdir(parents=True, exist_ok=True)
    save_npz(OUT / "inputs.npz", **inputs)
    (OUT / "cases.json").write_text(json.dumps({"warnings": list(WARNINGS), "cases": cases}, separators=(",", ":")) + "\n", encoding="utf-8")
    write_manifest(OUT, source="Synthetic samples made by gen_numerics_math.py and gen_numerics_math_more.py",
                   license="AGPL-3.0-only", extra={"numpy": np.__version__})
    total = sum(p.stat().st_size for p in OUT.iterdir())
    print(len(cases), "cases", len(inputs), "arrays", total, "bytes in", OUT.name)


if __name__ == "__main__":
    main()
