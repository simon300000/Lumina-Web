# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/py_fsum.ts, from math.fsum in CPython 3.12.16 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_py_fsum.py

Every sample is synthetic. Writes tests/fixtures/numerics/fsum/:
  values.npz  "inputs": all input values; "results": one result per case (0 for errors)
  cases.json  [group, start, length] or [group, start, length, error type, message]
"""
from __future__ import annotations

import json
import math
import platform
import random
import sys
from fractions import Fraction

import numpy as np
from oracle_common import FIXTURES, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "fsum"
inputs: list[float] = []
results: list[float] = []
cases: list[list[object]] = []


def case(group: str, values: list[float]) -> None:
    entry: list[object] = [group, len(inputs), len(values)]
    try:
        result = math.fsum(values)
    except (OverflowError, ValueError) as exc:
        entry += [type(exc).__name__, str(exc)]
        result = 0.0
    else:
        if math.isfinite(result) and all(map(math.isfinite, values)):
            # The result must be the exact sum, rounded once, half to even.
            assert result == float(sum(map(Fraction, values), Fraction(0)))
    inputs.extend(values)
    results.append(result)
    cases.append(entry)


def main() -> None:
    rng = random.Random(20261202)
    big, tiny, eps = sys.float_info.max, 5e-324, sys.float_info.epsilon
    inf, nan = math.inf, math.nan

    for values in ([], [0.0], [-0.0], [-0.0, -0.0], [0.0, -0.0], [1.0, -1.0], [-1.0, 1.0, -0.0],
                   [tiny], [-tiny, tiny], [tiny] * 3, [2.0**-1022, -tiny], [0.1] * 10, [1e16, 1.0, 1e-16]):
        case("zeros and subnormals", values)

    # Ties, and tiny values below them that decide the rounding.
    for base in (1.0, 1.0 + eps, 2.0**53, 2.0**53 + 2.0, 2.0**-1000, 2.0 - eps):
        half = math.ulp(base) / 2
        for sign in (1.0, -1.0):
            for rest in ([], [half * 2.0**-60], [-half * 2.0**-60], [half * 2.0**-60, -half * 2.0**-110],
                         [-half * 2.0**-60, half * 2.0**-110], [half * 2.0**-60, -half * 2.0**-60]):
                values = [sign * v for v in (base, half, *rest)]
                for order in (values, values[::-1], rng.sample(values, len(values))):
                    case("ties", order)
            case("ties", [sign * base, -sign * half])
            case("ties", [sign * base, -sign * half / 2])
            case("ties", [sign * base, -sign * half / 2, sign * half * 2.0**-60])

    for values in (
        [big], [big, -big], [big, big], [big, big, -big], [big, -big, big], [-big, -big, big],
        [big, math.ulp(big) / 2], [big, math.ulp(big) / 2, -1.0], [big, math.ulp(big) / 4], [1e308, 1e308, -1e308],
        [2.0**1023, 2.0**1023], [2.0**1023, 2.0**1023, -(2.0**1023)], [big, big, inf], [big, big, nan],
        [inf, big, big], [inf], [-inf], [inf, inf], [-inf, -inf, 1.0], [inf, -inf], [-inf, 1.0, inf],
        [nan], [nan, 1.0], [1.0, nan, inf], [nan, inf, -inf], [inf, -inf, nan], [inf, nan, -inf],
        [1.0, inf, 2.0], [1e300, inf, -1e300], [big, inf, -big], [inf, 0.0, -0.0],
    ):
        case("overflow and special values", values)

    for length in [*range(1, 40), 100, 127, 128, 129, 500, 1000]:
        for spread in (0, 10, 60, 1000):
            values = [rng.uniform(-1.0, 1.0) * 2.0 ** rng.randint(-spread, min(spread, 900)) for _ in range(length)]
            case("random", values)
            # Almost everything cancels.
            values += [-v for v in values[: length * 3 // 4]]
            rng.shuffle(values)
            case("random", values)

    # Prefixes of layer heights, as in layered_coordinate_domain.py.
    for heights in ([0.08] * 60, [0.2, *[0.08] * 25, 0.42], [0.1, 0.04, 0.12, 0.28] * 10,
                    [round(rng.uniform(0.04, 0.6), 3) for _ in range(40)], [1 / 3, 0.1, 1e-9] * 8):
        for end in range(1, len(heights) + 1):
            case("layer heights", heights[:end])

    # Areas in square grid units, and volume terms.
    for bits in (30, 45, 52, 53, 54, 58, 62):
        for length in (1, 2, 3, 9, 50, 300):
            case("large integers", [float(rng.randint(-(2**bits), 2**bits)) for _ in range(length)])
            case("large integers", [float(rng.randint(1, 2**bits)) for _ in range(length)])

    save_npz(OUT / "values.npz", inputs=np.array(inputs, dtype=np.float64), results=np.array(results))
    lines = ",\n".join(json.dumps(c, separators=(",", ":")) for c in cases)
    (OUT / "cases.json").write_text(f'{{"python":"{platform.python_version()}","cases":[\n{lines}\n]}}\n')
    write_manifest(OUT, source="synthetic: seeded random numbers and constants", license="AGPL-3.0-only",
                   extra={"python": platform.python_version()})
    print(len(cases), "cases,", sum(len(c) > 3 for c in cases), "errors,", len(inputs), "values")


if __name__ == "__main__":
    main()
