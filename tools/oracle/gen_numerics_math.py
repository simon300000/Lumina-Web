# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/np_math.ts, from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_math.py

Calls that Lumina-Layers makes (inventory; upstream @ ec3df716, tests and scripts excluded):
  np.linspace(start, stop, num)           gray_normalization.py:306 (0.0, max_offset, 81); extractor.py:497-498
      (float64 means, width); geometry_utils.py:41,46 (endpoint=False); lut_board_preview.py:41-42
      (ints, then .round().astype(int)); model_surface/assembly.py:639-640 (num=6, then [1:-1]);
      p06_bed_rendering.py:286; vector_engine.py:149, 1366, 1824, 1842, 4606, 7774, 7794 (0.1..1.0 and 0..1);
      kmeans_quantizer.py:96 (ints, num=sample_size+1, dtype=np.int64)
  np.interp(x, xp, fp)                    s08_auxiliary_meshes.py:289 (xp = arange(n), sorted fp, no left/right)
  np.isclose(a, b, rtol, atol)            layered_meshing.py:1602 (floats, rtol=0); native_svg_adapter.py:511 (floats),
      657 (2-D arrays, atol of shape (n, 1)); lut_color_matcher.py:71, 95 (arrays, rtol=0, atol=1e-12; inf
      in the first); s11_glb_preview.py:1057 (array, float, atol=1e-9 and the default rtol)
  np.allclose(a, b, ...)                  color_metrics.py:74 (3-vectors); kmeans_quantizer.py:259 (2-D arrays);
      slot_meshing.py:125 (float64 and int64 arrays, rtol=0, atol=1e-9); s09_export_3mf.py:41 (array, 0.0);
      s11_glb_preview.py:702 (rows); merged_bambu_3mf_writer.py:415 (array, list, atol=1e-9, rtol=0)

Writes tests/fixtures/numerics/math/:
  inputs.npz   every input array (float64, float32 or int64)
  cases.json   {"cases": [{"op", "args", "out" | "err"}]}
Floats in arguments are the 16 hex digits of their big-endian float64. Results of up to 16 values are written
out (floats as hex, with -0 stored as 0 and one NaN pattern; booleans as 0/1; integers as numbers); longer
ones are {"len", "sha256"} of the same values as little-endian float64 (booleans and integers as int64).
Every sample is synthetic.
"""
from __future__ import annotations

import hashlib
import math
import struct
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "math"
rng = np.random.default_rng(20261202)
inputs: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []

INF = float("inf")
NAN = float("nan")


def hx(v: float) -> str:
    return struct.pack(">d", v).hex()


def canon(a: np.ndarray) -> np.ndarray:
    """float64 with -0 as 0 and one NaN."""
    out = np.array(a, dtype=np.float64) + 0.0
    out[np.isnan(out)] = np.float64("nan")
    return out


def expect(a: Any) -> Any:
    a = np.asarray(a)
    if a.dtype == np.bool_ or a.dtype.kind in "iu":
        flat = a.astype(np.int64).ravel()
        if flat.size <= 16:
            return [int(v) for v in flat]
        return {"len": int(flat.size), "sha256": hashlib.sha256(flat.astype("<i8").tobytes()).hexdigest()[:24]}
    flat = canon(a).ravel()
    if flat.size <= 16:
        return [hx(float(v)) for v in flat]
    return {"len": int(flat.size), "sha256": hashlib.sha256(flat.astype("<f8").tobytes()).hexdigest()[:24]}


def record(op: str, args: dict[str, Any], run: Any) -> None:
    case: dict[str, Any] = {"op": op, "args": args}
    try:
        with np.errstate(all="ignore"):
            case["out"] = expect(run())
    except Exception as ex:  # noqa: BLE001 - the oracle records every error
        case["err"] = [type(ex).__name__, str(ex)]
    cases.append(case)


def store(name: str, array: np.ndarray) -> str:
    inputs[name] = array
    return name


# ------------------------------------------------------------------ linspace

def linspace_case(start: float, stop: float, num: int, endpoint: bool = True, dtype: str | None = None) -> None:
    args = {"start": hx(float(start)), "stop": hx(float(stop)), "num": num, "endpoint": endpoint, "dtype": dtype}
    record("linspace", args, lambda: np.linspace(start, stop, num, endpoint=endpoint, dtype=dtype))


def make_linspace() -> None:
    pairs = [
        (0.0, 1.0), (0.1, 1.0), (0.0, math.pi), (0.0, 2 * math.pi), (0.0, math.pi / 2), (-1.0, 1.0), (1.0, 0.0),
        (5.0, 5.0), (0.0, 1e-320), (1e-310, 3e-310), (5e-324, 1.5e-323), (1e308, -1e308), (-1e308, 1e308),
        (0.0, 1e308), (0.0, INF), (-INF, 0.0), (-INF, INF), (INF, INF), (NAN, 1.0), (0.0, NAN), (-0.0, 0.0),
        (0.0, -0.0), (0.0, 2.0**53), (0.0, 1e22), (3.0, 7.0), (0.0, 255.0), (0.0, 99999999.0),
        (2.5, 2.5000000000000004), (-7.25, 13.125), (1e-5, 1e5), (0.0, 47.0), (0.0, 1.0 - 2.0**-53),
    ]
    nums = [0, 1, 2, 3, 4, 5, 6, 10, 16, 17, 49, 81, 257, 1000]
    for start, stop in pairs:
        for num in nums:
            for endpoint in (True, False):
                linspace_case(start, stop, num, endpoint)
    for num in (-1, -50):
        linspace_case(0.0, 1.0, num)
    # the calls of the product, with their literal arguments
    max_offset = 12.5
    linspace_case(0.0, max_offset, 81)
    for max_offset in (0.001, 0.3, 7.77, 100.0, 255.0):
        linspace_case(0.0, max_offset, 81)
    for w in (1, 2, 3, 100, 1023, 4096):
        for tl, tr in ((10.5, 200.25), (0.0, 255.0), (127.3333333333, 127.3333333333), (200.123, 17.0)):
            linspace_case(tl, tr, w)
    for segments in (32, 16):
        linspace_case(0.0, math.pi, segments + 1)
        linspace_case(0.0, 2 * math.pi, segments, endpoint=False)
        linspace_case(0.0, math.pi / 2, segments + 1)
    for lo, hi in ((0.0, 1.0), (-3.7, 9.1), (1e-9, 3e-9), (0.0, 1234.5678)):
        linspace_case(lo, hi, 6)
    for count in (2, 3, 10, 11, 100, 4001, 8000):
        linspace_case(0.1, 1.0, count)
        linspace_case(0.0, 1.0, count)
    linspace_case(0.1, 1.0, 10)
    for bands in (2, 3, 7, 16, 255):
        linspace_case(0.0, 1.0, bands)
    # lut_board_preview.py: .round().astype(int) of linspace(0, rows - 1, min(rows, 48))
    for rows in (1, 2, 3, 20, 47, 48, 49, 50, 96, 97, 100, 101, 144, 150, 193, 1000, 4097, 100000):
        n = min(rows, 48)
        case = {"op": "linspace_round", "args": {"stop": rows - 1, "num": n}}
        case["out"] = expect(np.linspace(0, rows - 1, n).round().astype(int))
        cases.append(case)
    # kmeans_quantizer.py: np.linspace(0, population, num=sample + 1, dtype=np.int64)
    for population, sample in ((10, 3), (10, 10), (100, 7), (1000, 999), (2**20, 4096), (123456, 100), (99, 100),
                               (1, 1), (0, 5), (7, 1), (10**7, 25000), (10**7 + 1, 16384), (2**31 + 5, 1000)):
        linspace_case(0.0, float(population), sample + 1, True, "int64")
    for _ in range(120):
        population = int(rng.integers(1, 10**7))
        sample = int(rng.integers(1, min(population, 30000) + 1))
        linspace_case(0.0, float(population), sample + 1, True, "int64")
    # values that land just below an integer before the floor
    for stop, num in ((9.0, 10), (29.0, 30), (0.3 * 10, 4), (1.0, 11), (2.0, 21), (0.7, 8)):
        linspace_case(0.0, stop, num, True, "int64")
    linspace_case(-5.0, 5.0, 11, True, "int64")
    linspace_case(-0.5, 5.5, 7, True, "int64")
    linspace_case(0.0, 10.0, 5, False, "int64")


# ------------------------------------------------------------------ interp

def interp_case(x: np.ndarray, xp: np.ndarray, fp: np.ndarray, left: float | None = None, right: float | None = None,
                group: str = "fma") -> None:
    key = len([c for c in cases if c["op"] == "interp"])
    args: dict[str, Any] = {
        "x": store(f"interp{key}_x", x), "xp": store(f"interp{key}_xp", xp), "fp": store(f"interp{key}_fp", fp),
        "group": group,
    }
    if left is not None:
        args["left"] = hx(left)
    if right is not None:
        args["right"] = hx(right)
    record("interp", args, lambda: np.interp(x, xp, fp, left=left, right=right))


def make_interp() -> None:
    # the product: np.interp(vertex z, np.arange(n), transitions)
    for n in (2, 3, 4, 5, 6, 9, 10, 17, 40, 150, 300):
        transitions = np.unique(np.round(rng.uniform(0, 30, n) * 0.05, 12))
        transitions = np.union1d(transitions, np.round(transitions + 0.2, 12))[:n]
        n = len(transitions)
        xp = np.arange(n)
        z = rng.integers(0, 2 * (n - 1) + 1, 400) / 2.0
        interp_case(z, xp, transitions)
        interp_case(np.sort(z), xp, transitions)  # a sorted x walks the guess along
        interp_case(z[::-1].copy(), xp, transitions)
    interp_case(np.array([0.0, 0.5, 1.0, 1.5, 2.0]), np.arange(3), np.array([0.2, 0.4, 0.6]))
    interp_case(np.array([0.0, 0.5]), np.arange(1), np.array([0.25]))
    interp_case(np.array([-1.0, 0.0, 1.0]), np.arange(1), np.array([0.25]))
    # general behaviour: boundaries, outside, NaN, infinities, left/right
    xp = np.array([0.0, 1.0, 2.0, 4.0, 8.0, 9.0, 12.0])
    fp = np.array([1.0, -2.0, 3.5, 3.5, 0.0, 10.0, -7.0])
    x = np.array([-1.0, -0.0, 0.0, 0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 5.0, 8.0, 8.5, 9.0, 11.0, 12.0, 13.0, NAN, INF, -INF])
    interp_case(x, xp, fp)
    interp_case(x, xp, fp, left=-100.0, right=100.0)
    interp_case(x, xp, fp, left=NAN, right=INF)
    for n in (2, 3, 4, 5, 6, 7, 8, 12, 33):
        xs = np.sort(rng.uniform(-5, 5, n))
        interp_case(rng.uniform(-6, 6, 50), xs, rng.uniform(-3, 3, n))
        interp_case(np.sort(rng.uniform(-6, 6, 50)), xs, rng.uniform(-3, 3, n))
    # duplicate and unordered xp: what NumPy does with them, which the guess makes order dependent
    interp_case(np.array([0.5, 1.0, 1.5, 2.0, 2.5, 3.0]), np.array([0.0, 1.0, 1.0, 2.0, 3.0]),
                np.array([0.0, 1.0, 5.0, 2.0, 3.0]), group="plain")
    interp_case(np.array([1.0, 1.0, 0.5]), np.array([1.0, 1.0, 1.0]), np.array([1.0, 2.0, 3.0]), group="plain")
    interp_case(np.array([0.5, 2.5, 1.5, 4.5, 3.5, -1.0, 9.0]), np.array([3.0, 0.0, 1.0, 2.0, 5.0, 4.0]),
                np.array([1.0, 2.0, 3.0, 4.0, 5.0, 6.0]), group="plain")
    interp_case(rng.uniform(-1, 11, 80), rng.permutation(np.arange(10.0)), rng.uniform(0, 1, 10), group="plain")
    interp_case(rng.uniform(-1, 11, 80), np.repeat(np.arange(5.0), 2), rng.uniform(0, 1, 10), group="plain")
    # non-finite fp: the fallbacks when the slope is NaN
    fp_bad = np.array([1.0, INF, INF, 2.0, -INF, NAN, 3.0])
    interp_case(np.array([0.5, 1.0, 1.5, 2.0, 3.0, 5.0, 8.5, 10.0, 12.0]), xp, fp_bad)
    interp_case(np.array([0.5, 1.5, 3.0, 5.0, 8.5]), xp, np.array([INF, INF, 1.0, 1.0, -INF, -INF, 2.0]))
    interp_case(np.array([0.5, 1.5, 3.0, 5.0, 8.5]), xp, np.array([1.0, 1.0, 2.0, NAN, NAN, 3.0, 3.0]))
    interp_case(np.array([0.5, 1.5, 3.0]), np.array([0.0, 1.0, INF, INF]), np.array([0.0, 1.0, 2.0, 3.0]))
    interp_case(np.array([0.5, 1.5, 1e300, INF]), np.array([-INF, 1.0, 2.0, INF]), np.array([0.0, 1.0, 2.0, 3.0]))
    interp_case(np.array([NAN, 1.0]), np.array([0.0, NAN, 2.0]), np.array([1.0, 2.0, 3.0]), group="plain")
    # magnitudes: where a fused multiply-add cannot be emulated exactly
    interp_case(np.array([0.5e-300, 1.5e-300, 2.5e-300]), np.array([0.0, 1e-300, 3e-300]), np.array([0.0, 1e-300, 2e-300]),
                group="extreme")
    interp_case(np.array([5e-324, 1e-320, 3e-308]), np.array([0.0, 1e-310, 1e-300]), np.array([0.0, 1.0, 2.0]),
                group="extreme")
    interp_case(np.array([0.5e300, 1.5e300, 2.5e300]), np.array([0.0, 1e300, 3e300]), np.array([0.0, 1e300, 2e300]),
                group="extreme")
    interp_case(np.array([1e308, 1.5e308]), np.array([0.0, 1e308, 1.7e308]), np.array([-1e308, 1e308, -1e308]),
                group="extreme")
    # float32 and integer inputs are converted to float64
    interp_case(rng.uniform(-1, 11, 40).astype(np.float32).astype(np.float64), np.arange(10.0), rng.uniform(0, 1, 10))
    # errors
    for name, x, xp, fp in (
        ("empty xp", np.array([1.0]), np.array([]), np.array([])),
        ("length mismatch", np.array([1.0]), np.arange(3.0), np.arange(4.0)),
        ("length mismatch 2", np.array([1.0]), np.arange(4.0), np.arange(3.0)),
    ):
        del name
        interp_case(x, xp, fp, group="plain")
    interp_case(np.array([]), np.array([]), np.array([]), group="plain")
    interp_case(np.array([]), np.arange(3.0), np.arange(3.0), group="plain")
    interp_case(np.array([]), np.arange(3.0), np.arange(4.0), group="plain")


# ------------------------------------------------------------------ isclose, allclose

SPECIAL = [0.0, -0.0, 1.0, -1.0, 1.5, 1e-8, 2e-8, 1e-5, 1.00001, 1.0000100000000001, 1.00001000001, 1.0 + 1e-5 + 1e-8,
           100.0, 100.001, 100.00100000000001, 1e-300, 5e-324, -5e-324, 1e308, -1e308, 1.7976931348623157e308, INF, -INF, NAN,
           2.0**53, 2.0**53 + 2.0, 1.0 - 2.0**-53, 1.0 + 2.0**-52, 3.0, 0.1 + 0.2, 0.3]
TOLERANCES = [(1e-5, 1e-8), (0.0, 1e-9), (0.0, 0.0), (1e-3, 0.0), (0.0, 1e-12), (1e-5, 1e-9), (0.5, 0.5), (INF, 0.0),
              (0.0, INF), (NAN, 1e-8), (1e-5, NAN)]


def close_args(a: Any, b: Any, rtol: float, atol: Any, equal_nan: bool, **kinds: str) -> dict[str, Any]:
    def operand(value: Any, name: str) -> Any:
        if isinstance(value, np.ndarray):
            return {"dtype": {np.float32: "f32", np.float64: "f64", np.int64: "i64"}[value.dtype.type],
                    "name": store(f"close{len(cases)}_{name}", value)}
        return {"dtype": "py", "value": hx(float(value))}

    return {"a": operand(a, "a"), "b": operand(b, "b"), "rtol": operand(rtol, "rtol"), "atol": operand(atol, "atol"),
            "equal_nan": equal_nan, **kinds}


def close_case(op: str, a: Any, b: Any, rtol: float = 1e-5, atol: Any = 1e-8, equal_nan: bool = False,
               **extra: Any) -> None:
    args = close_args(a, b, rtol, atol, equal_nan, **extra)
    if op == "isclose":
        record(op, args, lambda: np.isclose(a, b, rtol=rtol, atol=atol, equal_nan=equal_nan))
    else:
        record(op, args, lambda: bool(np.allclose(a, b, rtol=rtol, atol=atol, equal_nan=equal_nan)))


def make_close() -> None:
    values = np.array(SPECIAL)
    first = np.repeat(values, len(values))
    second = np.tile(values, len(values))
    for rtol, atol in TOLERANCES:
        for equal_nan in (False, True):
            close_case("isclose", first, second, rtol, atol, equal_nan)
            close_case("isclose", first.astype(np.float32), second.astype(np.float32), rtol, atol, equal_nan)
            close_case("isclose", first.astype(np.float32), second, rtol, atol, equal_nan)
            close_case("isclose", first, second.astype(np.float32), rtol, atol, equal_nan)
    finite = np.array([v for v in SPECIAL if math.isfinite(v) and abs(v) < 1e15])
    ints = np.array([0, 1, -1, 5, 2**53, 2**53 + 1, -(2**53) - 1, 2**62, -(2**63), 2**63 - 1, 10**15], dtype=np.int64)
    close_case("isclose", np.repeat(finite, len(ints)), np.tile(ints, len(finite)), 0.0, 1e-9)
    close_case("isclose", np.repeat(ints, len(finite)), np.tile(finite, len(ints)), 0.0, 1e-9)
    close_case("isclose", np.repeat(ints, len(ints)), np.tile(ints, len(ints)))
    close_case("isclose", np.repeat(ints, len(ints)), np.tile(ints, len(ints)), 0.0, 0.5)
    close_case("isclose", np.repeat(ints, len(ints)), np.tile(ints, len(ints)), 0.0, 0.0)
    # scalar against array, array against scalar, scalar against scalar
    for scalar in (0.0, 1.0, 1e-9, 2e-9, INF, NAN, 1.00001):
        for rtol, atol in ((1e-5, 1e-8), (0.0, 1e-9), (1e-5, 1e-9)):
            close_case("isclose", values, scalar, rtol, atol)
            close_case("isclose", scalar, values, rtol, atol)
            close_case("isclose", values.astype(np.float32), scalar, rtol, atol)
            close_case("isclose", scalar, values.astype(np.float32), rtol, atol)
            close_case("isclose", ints, scalar, rtol, atol)
    for a, b in ((1.0, 1.0), (1.0, 1.0 + 1e-9), (0.0, 1e-9), (0.0, 2e-9), (INF, INF), (INF, -INF), (NAN, NAN), (1e308, -1e308),
                 (123456789.0, 123456789.5), (-0.0, 0.0), (5.0, 5.0 + 1e-12)):
        for rtol, atol in ((0.0, 1e-9), (1e-5, 1e-8), (0.0, 1e-12 * 3)):
            close_case("isclose", a, b, rtol, atol)
            close_case("isclose", a, b, rtol, atol, True)
    # the 2-D call of native_svg_adapter.py: atol of shape (n, 1)
    for n in (1, 5, 40):
        rgb = rng.random((n, 3))
        other = rgb + rng.normal(0, 1e-12, (n, 3))
        counts = np.maximum(1.0, rng.integers(0, 6, n).astype(np.float64))
        close_case("isclose", other, rgb, 0.0, (1e-12 * counts)[:, None], columns=3)
        close_case("isclose", rgb, rgb, 0.0, (1e-12 * counts)[:, None], columns=3)
        close_case("isclose", rgb + 3e-12, rgb, 0.0, (1e-12 * counts)[:, None], columns=3)
    # the tie test of lut_color_matcher.py (infinity in the first array)
    d = rng.random(30)
    first_d = d + rng.choice([0.0, 1e-13, 1e-11, -5e-13], 30)
    first_d[::7] = INF
    d[::11] = INF
    close_case("isclose", first_d, d, 0.0, 1e-12)
    close_case("isclose", first_d.astype(np.float32), d, 0.0, 1e-12)
    close_case("isclose", d, 0.5, 0.0, 1e-12)
    # s11_glb_preview.py: face z against the minimum, default rtol
    z = np.round(rng.uniform(-2, 2, (20, 3)), 1)
    z[::3] = 0.1
    z[5] = 0.1 + 5e-10
    close_case("isclose", z, float(z.min()), 1e-5, 1e-9)
    close_case("isclose", np.full((4, 3), 2.0), 2.0 + 2e-5, 1e-5, 1e-9)
    # allclose: the product calls, and edge cases
    close_case("allclose", np.array([0.96422, 1.0, 0.82521]), np.array([0.95047, 1.0, 1.08883]))
    close_case("allclose", np.array([0.95047, 1.0, 1.08883]), np.array([0.95047, 1.0, 1.08883]))
    close_case("allclose", np.array([0.95047, 1.0, 1.08883]), np.array([0.95047, 1.0, 1.08883 + 1e-5]))
    for n in (0, 1, 4, 50):
        centers = rng.random((n, 3)) * 100
        for noise in (0.0, 1e-9, 1e-6, 1e-3):
            moved = centers + rng.normal(0, noise, (n, 3)) if noise else centers.copy()
            close_case("allclose", centers, moved)
            close_case("allclose", centers.astype(np.float32), moved.astype(np.float32))
            close_case("allclose", centers.astype(np.float32), moved)
    lattice = rng.integers(0, 40, 30).astype(np.float64) / 2.0
    close_case("allclose", lattice * 2.0, np.rint(lattice * 2.0).astype(np.int64), 0.0, 1e-9)
    close_case("allclose", lattice * 2.0 + 2e-9, np.rint(lattice * 2.0).astype(np.int64), 0.0, 1e-9)
    close_case("allclose", lattice * 2.0 + 5e-10, np.rint(lattice * 2.0).astype(np.int64), 0.0, 1e-9)
    close_case("allclose", np.array([0.0, 0.0]), 0.0)
    close_case("allclose", np.array([0.0, 1e-9]), 0.0)
    close_case("allclose", np.array([0.0, 1e-7]), 0.0)
    close_case("allclose", np.array([1e-9, -1e-9, 0.0]), 0.0, 1e-5, 1e-8)
    for pair in ((np.array([1.0, 2.0]), np.array([1.0, 2.0])), (np.array([1.0, 2.0]), np.array([1.0, 2.0000001])),
                 (np.array([1.0, 2.0, 3.0]), np.array([1.0, 2.0, 3.0 + 1e-6])), (np.array([]), np.array([])),
                 (np.array([NAN, 1.0]), np.array([NAN, 1.0])), (np.array([INF, 1.0]), np.array([INF, 1.0])),
                 (np.array([INF, 1.0]), np.array([-INF, 1.0])), (np.array([1e308]), np.array([-1e308]))):
        close_case("allclose", *pair)
        close_case("allclose", *pair, equal_nan=True)
    ident = np.array([1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0])
    close_case("allclose", ident, ident, 0.0, 1e-9)
    close_case("allclose", ident + 1e-10, ident, 0.0, 1e-9)
    close_case("allclose", ident + 1e-8, ident, 0.0, 1e-9)
    close_case("allclose", ident * 1.0000001, ident, 0.0, 1e-9)
    # asymmetry: the tolerance uses abs(b)
    close_case("isclose", np.array([1e-5 * 100 + 1e-8 + 100, 100.0]), np.array([100.0, 100 + 1e-5 * 100 + 1e-8]))
    close_case("isclose", np.array([0.0, 1e-8, 1e-8 + 1e-30]), np.array([1e-8, 0.0, 0.0]))


def main() -> None:
    deterministic()
    make_linspace()
    make_interp()
    make_close()
    save_npz(OUT / "inputs.npz", **inputs)
    save_json(OUT / "cases.json", {"cases": cases})
    write_manifest(OUT, source="Synthetic samples made by this script with formulas and seeded random numbers",
                   license="AGPL-3.0-only", extra={"numpy": np.__version__})
    total = sum(p.stat().st_size for p in OUT.iterdir())
    print(len(cases), "cases", len(inputs), "arrays", total, "bytes")


if __name__ == "__main__":
    main()
