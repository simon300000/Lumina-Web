# SPDX-License-Identifier: AGPL-3.0-only
"""Large integer, height map and cross product references for web/src/lib/np_reduce.ts, from
NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_reduce_more.py

The inputs are formulas, which np_reduce_more.test.ts repeats; see value(), gray() and vectors().
Writes tests/fixtures/numerics/reduce_more/cases.json:
  "integer" [dtype, rows, cols, axis or null, sum, mean]: one row of `cols` values, broadcast to
            `rows` rows. Sums are strings with the exact int64 or uint64 value.
  "gray"    [height, width, kind, std, std < 1.0]
  "height"  [height, width, kind, max, base, mean]
  "cross"   [dtype, layout, kind of values, n, result or SHA-256]
Floats are hexadecimal strings. Long results are a SHA-256 of their float64 values, as in
gen_numerics_reduce.py.
"""
from __future__ import annotations

import json
from fractions import Fraction
from typing import Any

import numpy as np
from gen_numerics_reduce import digest
from oracle_common import FIXTURES, write_manifest

OUT = FIXTURES / "numerics" / "reduce_more"
SHAPES = [(1, 1), (1, 7), (1, 8), (1, 9), (1, 128), (1, 129), (1, 8191), (1, 8192), (1, 8193), (3, 2731),
          (20, 24), (65, 91)]


def value(n: int, offset: int = 0) -> np.ndarray:
    """Exact values below 1."""
    return (np.arange(n, dtype=np.int64) + offset) * 2654435761 % 2**32 / 2**32


def result(a: np.ndarray) -> Any:
    flat = a.astype(np.float64).ravel()
    return [float(x).hex() for x in flat] if flat.size <= 9 else digest(flat)


def integer_cases() -> list[list[Any]]:
    cases = []
    for dtype in (np.int32, np.uint32):
        for rows, cols in ((3000, 2000), (3001, 1999), (1500, 4099), (1, 9000), (1, 5_000_011), (1, 20_000_003)):
            low = np.iinfo(dtype).max - 1_000_000
            row = (low + (value(cols) * 1_000_000).astype(np.int64)).astype(dtype)
            view = np.broadcast_to(row, (rows, cols))
            # Only long contiguous rows show the blocks: the other views need a buffer anyway.
            for axis in (None, 0, 1) if cols < 10_000 else (None,):
                total, mean = np.sum(view, axis=axis), np.mean(view, axis=axis)
                exact = [str(int(x)) for x in np.ravel(total)]
                cases.append([dtype.__name__, rows, cols, axis,
                              exact if len(exact) == 1 else None, result(mean)])
    return cases


def gray(height: int, width: int, kind: str) -> np.ndarray:
    n = height * width
    if kind in ("0", "255"):
        data = np.full(n, int(kind))
    elif kind == "half":  # half 0, half 2: the standard deviation is 1 if n is even
        data = np.arange(n) % 2 * 2
    elif kind == "uneven":  # slightly more 0 than 2
        data = np.where(value(n) < 0.51, 0, 2)
    else:
        data = (value(n) * 256).astype(np.int64)
    return data.astype(np.uint8).reshape(height, width)


def vectors(n: int, kind: str, offset: int) -> np.ndarray:
    data = value(3 * n, offset) * 200.0 - 100.0
    if kind == "half":
        data = np.rint(data * 2.0) / 2.0
    elif kind == "large":
        data = np.rint(data) / 2.0 + 2.0**24
    return data.reshape(n, 3)


def cross_cases() -> list[list[Any]]:
    cases = []
    fused_differs = 0
    for dtype in (np.float64, np.float32):
        for layout in ("flat", "single", "triangles", "broadcast"):
            for kind in ("plain", "half", "large"):
                for n in (1, 2, 3, 7, 8, 9, 128, 129, 1000):
                    a, b = vectors(n, kind, 5).astype(dtype), vectors(n, kind, 77_777).astype(dtype)
                    if layout == "single":
                        if n > 3:
                            continue
                        a, b = a[-1], b[-1]
                    elif layout == "triangles":  # views such as triangles[:, 1]
                        triangles = np.zeros((n, 3, 3), dtype)
                        triangles[:, 1], triangles[:, 2] = a, b
                        a, b = triangles[:, 1], triangles[:, 2]
                    elif layout == "broadcast":
                        a = np.broadcast_to(a[0], b.shape)
                    out = np.cross(a, b)
                    assert out.dtype == dtype and out.flags.c_contiguous
                    if dtype == np.float64 and kind == "plain" and layout == "flat" and n == 1000:
                        for (x0, x1, _), (y0, y1, _), got in zip(a.tolist(), b.tolist(), out[:, 2].tolist()):
                            plain = x0 * y1 - x1 * y0
                            fused = float(Fraction(x0) * Fraction(y1) - Fraction(x1 * y0))
                            assert plain == got
                            fused_differs += fused != got
                    cases.append([dtype.__name__, layout, kind, n, result(out)])
    print("cross: plain products match all 1000 checked values; fused ones differ in", fused_differs)
    assert fused_differs > 0
    return cases


def main() -> None:
    gray_cases = []
    for shape in SHAPES:
        for kind in ("0", "255", "half", "uneven", "random"):
            std = np.std(gray(*shape, kind))
            gray_cases.append([*shape, kind, float(std).hex(), bool(std < 1.0)])
    height_cases = []
    for shape in SHAPES:
        for kind in ("0", "255", "random"):
            for high, base in ((5.0, 1.2), (2.4, 0.2), (1.2, 1.2)):
                # The formula of HeightmapLoader._map_grayscale_to_height.
                data = base + (gray(*shape, kind).astype(np.float32) / 255.0) * (high - base)
                assert data.dtype == np.float32
                height_cases.append([*shape, kind, high, base, float(np.mean(data)).hex()])
    groups = {"integer": integer_cases(), "gray": gray_cases, "height": height_cases, "cross": cross_cases()}
    OUT.mkdir(parents=True, exist_ok=True)
    body = ",".join(f'"{key}":[\n' + ",\n".join(json.dumps(c, separators=(",", ":")) for c in cases) + "\n]"
                    for key, cases in groups.items())
    (OUT / "cases.json").write_text(f'{{"numpy":"{np.__version__}",{body}}}\n')
    write_manifest(OUT, source="synthetic: formulas", license="AGPL-3.0-only", extra={"numpy": np.__version__})
    print({key: len(cases) for key, cases in groups.items()})


if __name__ == "__main__":
    main()
