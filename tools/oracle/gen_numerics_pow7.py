# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/pow7.ts: x**7, as used twice by colormath's delta_e_cie2000.

    tools/oracle/run.sh python tools/oracle/gen_numerics_pow7.py

Added after the first run in three browsers, in which WebKit's Math.pow(x, 7) led to another hue branch in two more
rows, and after it was measured that NumPy's power(x, 7.0) on macOS arm64 is not correctly rounded for some inputs
(no difference in the branches or Delta E of any stored row). It was then decided to use a correctly rounded x**7.
All of this happened before pow7.ts was written. The older references and the list of known differences are not
changed.

colormath calls numpy.power() with a float64 array of shape (1,) and the Python float 7.0, which is checked here.
Only float64 is covered: no call with float32 was recorded. (colorchecker/calibration_core.py has a float32
formula, which is not ported because no caller was found.)

Writes tests/fixtures/numerics/pow7/:
  cases.npz   <group>.{x,exact,macos}: x, x**7 correctly rounded (from integers), and numpy.power() on macOS.
              both.<group>.{hues,flags,delta}: every row of color_branches/cases.json, computed by the original code
              with only atan2 and x**7 replaced by their correctly rounded versions. The groups are the same.
  cases.json  for each group, the number of results that differ from macOS and the largest difference in units in the
              last place. They are not allowed differences: choices must still match macOS. The generator stops if
              a difference is above the limit for float64 math functions in tolerances.json.
"""
from __future__ import annotations

import json
import math
import struct
from typing import Any

import numpy as np

setattr(np, "asscalar", lambda a: a.item())  # the same patch upstream applies

from colormath import color_diff_matrix  # noqa: E402
from colormath.color_diff import delta_e_cie2000  # noqa: E402
from colormath.color_objects import LabColor  # noqa: E402
from exact_atan2 import exact_atan2  # noqa: E402
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest  # noqa: E402

OUT = FIXTURES / "numerics" / "pow7"
LIMIT = 1e-12  # float64_math_functions in tolerances.json, absolute or relative
DELTA_LIMIT = 1e-9  # delta_e00, absolute


def exact_pow7(x: float) -> float:
    """x**7 for x >= 0 or NaN, rounded to nearest with ties to even. Uses only integers."""
    if math.isnan(x) or math.isinf(x) or x == 0:
        return x
    num, den = x.as_integer_ratio()
    num, den = num ** 7, den ** 7
    shift = den.bit_length() - 1  # den is a power of two
    exponent = max(num.bit_length() - shift - 53, -1074)
    drop = shift + exponent
    if drop <= 0:
        mantissa = num << -drop
    else:
        mantissa, rest = num >> drop, num & ((1 << drop) - 1)
        half = 1 << (drop - 1)
        if rest > half or (rest == half and mantissa & 1):
            mantissa += 1
    try:
        return math.ldexp(mantissa, exponent)
    except OverflowError:
        return math.inf


def bits(x: float) -> int:
    return struct.unpack("<Q", struct.pack("<d", x))[0]


class Numpy:
    """NumPy for colormath. Records its calls of power(x, 7.0) and can replace them and atan2 by exact versions."""

    def __init__(self, exact: bool) -> None:
        self.exact = exact
        self.powers: list[float] = []
        self.degrees_results: list[float] = []

    def __getattr__(self, name: str) -> Any:
        return getattr(np, name)

    def power(self, base: Any, exponent: Any) -> Any:
        if not (isinstance(exponent, float) and exponent == 7.0):
            return np.power(base, exponent)
        if isinstance(base, float):
            assert base == 25.0
        else:
            assert type(base) is np.ndarray and base.dtype == np.float64 and base.shape == (1,)
            self.powers.append(float(base[0]))
        return np.vectorize(exact_pow7, otypes=[np.float64])(base)[()] if self.exact else np.power(base, exponent)

    def arctan2(self, y: Any, x: Any) -> Any:
        return np.vectorize(exact_atan2, otypes=[np.float64])(y, x)[()] if self.exact else np.arctan2(y, x)

    def degrees(self, angle: Any) -> Any:
        result = np.degrees(angle)
        self.degrees_results.append(float(np.ravel(result)[0]))
        return result


def evaluate(row: list[float], exact: bool) -> tuple[list[float], list[bool], float, list[float]]:
    proxy = Numpy(exact)
    color_diff_matrix.numpy = proxy
    try:
        with np.errstate(all="ignore"):
            delta = float(delta_e_cie2000(LabColor(*row[:3]), LabColor(*row[3:])))
    finally:
        color_diff_matrix.numpy = np
    assert len(proxy.powers) == 4 and len(proxy.degrees_results) == 2
    h1, h2 = (h + (h < 0) * 360 for h in proxy.degrees_results)
    return [h1, h2], [abs(h1 - h2) > 180, h2 > h1], delta, proxy.powers


def close(a: float, b: float, absolute: float, relative: float) -> bool:
    if not (math.isfinite(a) and math.isfinite(b)):
        return a == b or (math.isnan(a) and math.isnan(b))
    return abs(a - b) <= absolute or abs(a - b) <= relative * abs(b)


def stored_rows(arrays: dict[str, np.ndarray]) -> np.ndarray:
    """Saves every row with both functions replaced. Returns the different inputs of x**7 in the original code."""
    folder = FIXTURES / "numerics"
    color = np.load(folder / "color" / "cases.npz", allow_pickle=False)
    branches = np.load(folder / "color_branches" / "cases.npz", allow_pickle=False)
    cases = json.loads((folder / "color_branches" / "cases.json").read_text())
    known = {(k["group"], k["row"]): k for k in cases["known_differences"]}
    inputs: set[float] = set()
    different = set()
    largest = 0.0
    for group in cases["groups"]:
        name = group["name"]
        rows = color["delta_e_in"] if "file" in group else branches[f"{name}.in"]
        stored = (color["delta_e_out"] if "file" in group else branches[f"{name}.delta"]).reshape(-1).tolist()
        hues, flags, deltas = [], [], []
        for index, row in enumerate(rows.tolist()):
            _hues, macos_flags, macos_delta, powers = evaluate(row, False)
            assert close(macos_delta, stored[index], 0, 0), "the original result is not the stored one"
            inputs.update(x for x in powers if not math.isnan(x))
            h, f, d, _powers = evaluate(row, True)
            hues.append(h)
            flags.append(f)
            deltas.append(d)
            if (name, index) in known:
                k = known[name, index]
                assert f == k["exact_flags"] and close(d, k["exact_delta"], DELTA_LIMIT, 0), (name, index)
            else:
                assert close(d, macos_delta, DELTA_LIMIT, 0), (name, index, d, macos_delta)
                if math.isfinite(d):
                    largest = max(largest, abs(d - macos_delta))
            if f != macos_flags:
                different.add((name, index))
        arrays[f"both.{name}.hues"] = np.array(hues)
        arrays[f"both.{name}.flags"] = np.array(flags, np.uint8)
        arrays[f"both.{name}.delta"] = np.array(deltas)
    assert different == set(known), "the branches that differ from macOS are not exactly the known ones"
    print(len(different), "rows with another branch; largest Delta E difference in the other rows:", largest)
    return np.array(sorted(inputs))


def powers(x: np.ndarray) -> np.ndarray:
    """numpy.power() as colormath calls it: one array of shape (1,) at a time."""
    with np.errstate(all="ignore"):
        return np.array([np.power(x[i:i + 1], 7.0)[0] for i in range(len(x))])


def main() -> None:
    deterministic()
    arrays: dict[str, np.ndarray] = {}
    groups = {"colormath_calls": stored_rows(arrays)}
    # The chroma of sRGB colours is below 200. The first 20,000 of the 100,000 inputs measured before.
    groups["chroma"] = np.random.default_rng(20261209).uniform(0, 200, 100_000)[:20_000]
    groups["multiples"] = np.arange(0, 200, 1 / 64)
    # x**7 has exactly 54 bits for these odd integers, so it is a tie between two numbers.
    ties = [math.ldexp(odd, e) for odd in range(191, 211, 2) for e in (-155, -100, -30, -6, 0, 6, 30, 100, 137)]
    groups["ties"] = np.array(ties)
    groups["exponents"] = np.array([math.ldexp(m, e) for e in range(-170, 160) for m in (1.0, 4 / 3, 1.7, 2 - 2 ** -52)])
    edges = []
    for center in (float.fromhex("0x1.fffffffffffffp+1023") ** (1 / 7), 2.0 ** (-1022 / 7), 2.0 ** (-1074 / 7), 2.0 ** (-1075 / 7)):
        up = down = center
        for _ in range(200):
            edges += [up, down]
            up, down = math.nextafter(up, math.inf), math.nextafter(down, 0)
    groups["limits"] = np.array(edges)
    groups["special"] = np.array([
        0.0, 5e-324, 2.2250738585072014e-308, 1e-100, 1e-30, 1.0, 25.0, 1e44, 1e45, 1.7976931348623157e308, math.inf, math.nan])

    info = []
    for name, x in groups.items():
        macos = powers(x)
        exact = np.array([exact_pow7(v) for v in x.tolist()])
        different = largest = 0
        for e, m in zip(exact.tolist(), macos.tolist()):
            assert close(m, e, LIMIT, LIMIT), f"{name}: NumPy differs from x**7 by more than the limit: {m} {e}"
            if not math.isnan(e) and bits(e) != bits(m):
                different += 1
                largest = max(largest, abs(bits(e) - bits(m)))
        arrays[f"{name}.x"], arrays[f"{name}.exact"], arrays[f"{name}.macos"] = x, exact, macos
        info.append({"name": name, "n": len(x), "macos_differs": different, "macos_largest_ulp": largest})
        print(info[-1])
    save_npz(OUT / "cases.npz", **arrays)
    save_json(OUT / "cases.json", {"groups": info})
    write_manifest(OUT, source="synthetic, and the rows of tests/fixtures/numerics/{color,color_branches}", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
