# SPDX-License-Identifier: AGPL-3.0-only
"""More reference data for web/src/lib/np_reduce.ts, from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_reduce_edges.py

Grey images and height maps as in core/heightmap_loader.py, and one value per mesh face. The
inputs are simple formulas, which np_reduce_edges.test.ts repeats. Writes
tests/fixtures/numerics/reduce_edges/cases.json:
  "std"   [height, width, counts, std, std < 1.0]: a uint8 image that repeats counts[0] times 0,
          counts[1] times 1, and so on; a dict gives the value of every pixel instead
  "mean"  [height, width, mean]: float32(0.01 * (i * 7919 % 1000))
  "sum"   [length, float64 sum]: (i * 2654435761 % 2**32) / 2**32 - 0.5
Floats are stored as hexadecimal strings.
"""
from __future__ import annotations

import itertools
import json
from typing import Any

import numpy as np
from oracle_common import FIXTURES, write_manifest

OUT = FIXTURES / "numerics" / "reduce_edges"
# The widths of the last four are not multiples of 8.
SHAPES = [(1, 1), (1, 2), (1, 8191), (1, 8192), (1, 8193), (64, 128), (8191, 1), (37, 61), (131, 63),
          (3, 2731), (777, 1001)]


def image(height: int, width: int, counts: Any) -> np.ndarray:
    if isinstance(counts, dict):
        return np.full((height, width), counts["value"], dtype=np.uint8)
    pattern = np.repeat(np.arange(len(counts)), counts)
    return np.resize(pattern, height * width).astype(np.uint8).reshape(height, width)


def exact_one() -> list[tuple[list[int], list[int]]]:
    """Patterns whose exact standard deviation is 1, with numbers of repetitions.

    The repetitions include those whose computed value is not 1, if there are any.
    """
    found = []
    totals = {"below": 0, "equal": 0, "above": 0}
    for counts in itertools.product(range(7), repeat=5):
        n = sum(counts)
        total = sum(i * c for i, c in enumerate(counts))
        squares = sum(i * i * c for i, c in enumerate(counts))
        if n == 0 or n * squares - total * total != n * n:
            continue
        selected = [1, 3]
        kept = {"below": 0, "above": 0}
        for repetitions in range(1, 1500, 7):
            value = np.std(image(repetitions, n, list(counts)))
            side = "below" if value < 1.0 else "above" if value > 1.0 else "equal"
            totals[side] += 1
            if side != "equal" and kept[side] < 2:
                kept[side] += 1
                selected.append(repetitions)
        found.append((list(counts), selected))
    print(len(found), "patterns whose exact value is 1; computed:", totals)
    return found


def main() -> None:
    std_cases: list[list[Any]] = []

    def add_std(height: int, width: int, counts: Any) -> None:
        value = np.std(image(height, width, counts))
        std_cases.append([height, width, counts, float(value).hex(), bool(value < 1.0)])

    for shape in SHAPES:
        for counts in ({"value": 0}, {"value": 255}, [1, 0, 1], [1, 1, 1], [1] * 256, [3, 5, 2, 1]):
            add_std(*shape, counts)
    for counts, repetitions in exact_one():
        n = sum(counts)
        for height in repetitions:
            add_std(height, n, counts)
        # These do not end with a whole pattern, so the exact value is not 1 but close to it.
        add_std(37, 61, counts)
        add_std(131, 63, counts)

    mean_cases = []
    for height, width in SHAPES:
        i = np.arange(height * width, dtype=np.int64)
        data = (0.01 * (i * 7919 % 1000)).astype(np.float32).reshape(height, width)
        mean_cases.append([height, width, float(np.mean(data)).hex()])
    sum_cases = []
    for n in (1, 7, 8, 9, 128, 129, 65_536, 65_537):
        i = np.arange(n, dtype=np.int64)
        sum_cases.append([n, float((i * 2654435761 % 2**32 / 2**32 - 0.5).sum()).hex()])

    OUT.mkdir(parents=True, exist_ok=True)
    rows = {key: ",\n".join(json.dumps(c, separators=(",", ":")) for c in cases)
            for key, cases in (("std", std_cases), ("mean", mean_cases), ("sum", sum_cases))}
    body = ",".join(f'"{key}":[\n{text}\n]' for key, text in rows.items())
    (OUT / "cases.json").write_text(f'{{"numpy":"{np.__version__}",{body}}}\n')
    write_manifest(OUT, source="synthetic: formulas", license="AGPL-3.0-only", extra={"numpy": np.__version__})
    print(len(std_cases), "std cases,", sum(c[4] for c in std_cases), "below 1.0;", len(mean_cases), "mean,",
          len(sum_cases), "sum")


if __name__ == "__main__":
    main()
