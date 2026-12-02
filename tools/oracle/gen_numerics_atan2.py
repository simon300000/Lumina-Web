# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/atan2.ts.

    tools/oracle/run.sh python tools/oracle/gen_numerics_atan2.py

Two kinds of results, which must not be mixed:
  exact   the correctly rounded value (exact_atan2.py, integers only). This is what the port must return.
  macos   what NumPy 2.5.5 returns on macOS arm64 (the system math library). This is the reference for products.
They differ for some inputs. Added after the first colour port failed (row 7710 of delta_e) and after the system
library was measured, but before atan2.ts was written. Writes tests/fixtures/numerics/atan2/:
  cases.npz   <group>.<type>.{y,x,exact,macos}; float32 groups are float32
  cases.json  the groups, how many results differ between macos and exact, and for all 65,536 (a, b) of 8-bit
              OpenCV Lab (b first, both from -128 to 127) the SHA-256 of each result and every difference
"""
from __future__ import annotations

import hashlib
import math

import numpy as np
from exact_atan2 import distance_to_midpoint, exact_array, exact_atan2
from oracle_common import FIXTURES, save_json, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "atan2"
arrays: dict[str, np.ndarray] = {}
groups: list[dict] = []
rng = np.random.default_rng(20261206)


def same(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    view = "<u8" if a.dtype == np.float64 else "<u4"
    return (a.view(view) == b.view(view)) | (np.isnan(a) & np.isnan(b))


def both(y: np.ndarray, x: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    with np.errstate(all="ignore"):
        macos = np.arctan2(y, x)
    if y.dtype == np.float64:
        python = np.array([math.atan2(a, b) for a, b in zip(y.tolist(), x.tolist())])
        assert same(macos, python).all(), "NumPy and Python use different functions"
    return exact_array(y, x), macos


def add(name: str, y, x, dtype: type) -> None:
    with np.errstate(over="ignore"):
        y, x = np.asarray(y, dtype).copy(), np.asarray(x, dtype).copy()
    exact, macos = both(y, x)
    key = f"{name}.{dtype.__name__}"
    for part, value in (("y", y), ("x", x), ("exact", exact), ("macos", macos)):
        arrays[f"{key}.{part}"] = value
    groups.append({"name": key, "n": len(y), "macos_differs": int(np.count_nonzero(~same(exact, macos)))})


def random_bits(n: int, dtype: type) -> np.ndarray:
    """Every exponent, including subnormal numbers, with about the same probability."""
    unsigned = np.uint64 if dtype is np.float64 else np.uint32
    values = rng.integers(0, np.iinfo(unsigned).max, n * 2, dtype=unsigned, endpoint=True).view(dtype)
    return values[np.isfinite(values) & (values != 0)][:n]


def main() -> None:
    n = 500
    special = [0.0, -0.0, 1.0, -1.0, 2.0, 5e-324, -5e-324, 2.2250738585072014e-308, 1e-300, 1e300, -1e300,
               1.7976931348623157e308, math.inf, -math.inf, math.nan, 1e-45, -1e-45, 1.1754943508222875e-38,
               3.4028234663852886e38, -3.4028234663852886e38, 2.0**-64, 2.0**64]
    special_y, special_x = (v.ravel() for v in np.meshgrid(special, special, indexing="ij"))
    for dtype in (np.float64, np.float32):
        for name, sy, sx in (("q1", 1, 1), ("q2", 1, -1), ("q3", -1, -1), ("q4", -1, 1)):
            add(name, sy * rng.uniform(1e-3, 128, n), sx * rng.uniform(1e-3, 128, n), dtype)
        signs = rng.choice([-1.0, 1.0], (2, 2 * n))
        add("near_axes", signs[0] * np.concatenate([rng.uniform(1, 128, n), 10.0 ** rng.uniform(-20, -1, n)]),
            signs[1] * np.concatenate([10.0 ** rng.uniform(-20, -1, n), rng.uniform(1, 128, n)]), dtype)
        # |y| = |x|, and one step away from it.
        diagonal = rng.uniform(1, 128, n).astype(dtype)
        add("diagonals", signs[0] * np.concatenate([diagonal, np.nextafter(diagonal, dtype(1000))]),
            signs[1] * np.concatenate([diagonal, diagonal]), dtype)
        # Table boundaries of any argument reduction by k/64, and their neighbours.
        k = np.arange(0, 129) / 128.0
        around = np.concatenate([np.nextafter(k.astype(dtype), dtype(-1)), k.astype(dtype),
                                 np.nextafter(k.astype(dtype), dtype(2))])
        add("steps", np.concatenate([around, np.ones_like(around)]), np.concatenate([np.ones_like(around), around]), dtype)
        add("all_exponents", random_bits(1500, dtype), random_bits(1500, dtype), dtype)
        add("special", special_y, special_x, dtype)
        # y/x is exactly a midpoint between subnormal numbers, and the exact result is just below it.
        tiny = 5e-324 if dtype is np.float64 else 2.0**-149
        odd = np.arange(1, 60, 2) * tiny
        add("subnormal_midpoints", np.concatenate([odd, -odd, odd]),
            np.concatenate([np.full(30, 2.0), np.full(30, 2.0), np.full(30, 4.0)]), dtype)
        # The results closest to a rounding midpoint among many random inputs.
        y, x = (rng.uniform(-128, 128, 40_000).astype(dtype) for _ in range(2))
        distance = np.array([distance_to_midpoint(a, b, dtype.__name__) for a, b in zip(y.tolist(), x.tolist())])
        hardest = np.argsort(distance, kind="stable")[:400]
        add("near_midpoints", y[hardest], x[hardest], dtype)
        groups[-1]["smallest_distance_to_midpoint_ulp"] = float(distance[hardest[0]])

    axis = np.arange(-128.0, 128.0)
    lab8 = {}
    for dtype in (np.float64, np.float32):
        b, a = (v.ravel().astype(dtype) for v in np.meshgrid(axis, axis, indexing="ij"))
        exact, macos = both(b, a)
        different = np.flatnonzero(~same(exact, macos))
        lab8[dtype.__name__] = {
            "exact_sha256": hashlib.sha256(exact.tobytes()).hexdigest(),
            "macos_sha256": hashlib.sha256(macos.tobytes()).hexdigest(),
            "differences": [[float(b[i]), float(a[i]), float(exact[i]).hex(), float(macos[i]).hex()] for i in different],
        }
    # float32 results come from the exact value. Rounding to float64 first would differ for some inputs.
    y, x = arrays["near_midpoints.float32.y"], arrays["near_midpoints.float32.x"]
    twice = np.array([exact_atan2(p, q) for p, q in zip(y.tolist(), x.tolist())]).astype(np.float32)
    save_npz(OUT / "cases.npz", **arrays)
    save_json(OUT / "cases.json", {
        "groups": groups, "lab8": lab8,
        "near_midpoints_float32_rounded_twice_differs": int(np.count_nonzero(~same(twice, arrays["near_midpoints.float32.exact"]))),
    })
    write_manifest(OUT, source="synthetic (gen_numerics_atan2.py)", license="AGPL-3.0-only")
    for g in groups:
        print(g)
    for name, value in lab8.items():
        print("lab8", name, len(value["differences"]), "differences")


if __name__ == "__main__":
    main()
