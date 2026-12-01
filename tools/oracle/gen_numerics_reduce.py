# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/np_reduce.ts, from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_reduce.py
    ORACLE_THREADS=6 tools/oracle/run.sh python tools/oracle/gen_numerics_reduce.py --check

Every sample is synthetic. Writes tests/fixtures/numerics/reduce/:
  inputs.npz    flat arrays with the input values
  cases.json    [input name, shape, strides, offset, axes or null, result dtypes, results]
  expected.npz  "sum" and "mean": the short results of all cases as float64, in C order
Each case is a view of an input array. Strides and the offset count elements, not bytes.
Results of up to 16 values are given as [start, length] in expected.npz. Longer ones are
[length, SHA-256 of sum, SHA-256 of mean]: little-endian float64 with -0 stored as 0 and one
NaN pattern. float32 and integer results are exact in float64; this is checked. ``--check`` writes nothing:
it fails unless the same results are already saved.
"""
from __future__ import annotations

import hashlib
import itertools
import json
import sys
import warnings
from typing import Any

import numpy as np
from oracle_common import FIXTURES, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "reduce"
POOL = 40_000
inputs: dict[str, np.ndarray] = {}
cases: list[list[Any]] = []
results: dict[str, list[np.ndarray]] = {"sum": [], "mean": []}
position = 0


def exact_float64(value: Any) -> np.ndarray:
    a = np.asarray(value)
    out = a.astype(np.float64)
    if a.dtype.kind in "iu":
        assert np.all(np.abs(out) < 2**53)
    else:
        assert np.array_equal(out.astype(a.dtype), a, equal_nan=True)
    return out.ravel()


def digest(a: np.ndarray) -> str:
    a = a.astype("<f8") + 0.0
    a[np.isnan(a)] = np.nan
    return hashlib.sha256(a.tobytes()).hexdigest()


def case(name: str, view: np.ndarray, axis: int | tuple[int, ...] | None = None) -> None:
    global position
    base = inputs[name]
    size = base.itemsize
    offset = (view.__array_interface__["data"][0] - base.__array_interface__["data"][0]) // size
    total, mean = np.sum(view, axis=axis), np.mean(view, axis=axis)
    sums, means = exact_float64(total), exact_float64(mean)
    if sums.size <= 16:
        expected: list[Any] = [position, sums.size]
        results["sum"].append(sums)
        results["mean"].append(means)
        position += sums.size
    else:
        expected = [sums.size, digest(sums), digest(means)]
    axes = None if axis is None else [int(i) for i in np.atleast_1d(axis)]
    cases.append([
        name, list(view.shape), [s // size for s in view.strides], int(offset) if view.size else 0,
        axes, [total.dtype.name, mean.dtype.name], expected,
    ])


def all_axes(ndim: int) -> list[int | tuple[int, ...] | None]:
    subsets = [c for k in range(2, ndim + 1) for c in itertools.combinations(range(ndim), k)]
    return [None, *range(ndim), -1, *subsets]


def grid(name: str, *shape: int) -> np.ndarray:
    """The start of an input array, as a C-contiguous array. Small arrays do not start at 0."""
    size = int(np.prod(shape))
    start = min(size % 101, POOL - size)
    return inputs[name][start:start + size].reshape(shape)


def make_inputs() -> None:
    rng = np.random.default_rng(20261202)
    # Mixed signs and magnitudes, so that almost every change of order changes the result.
    values = rng.standard_normal(POOL) * 10.0 ** rng.integers(-6, 7, POOL)
    inputs["f8"] = values
    inputs["f4"] = (rng.standard_normal(POOL) * 10.0 ** rng.integers(-3, 4, POOL)).astype(np.float32)
    for dtype in (np.uint8, np.int16, np.uint16, np.int32, np.uint32):
        info = np.iinfo(dtype)
        inputs[dtype.__name__] = rng.integers(info.min, info.max, 2000, dtype=dtype, endpoint=True)
        inputs[dtype.__name__][:4] = [info.max, info.max, info.min, info.max]
    inputs["bool"] = rng.random(2000) < 0.4
    for name, dtype in (("f8", np.float64), ("f4", np.float32)):
        info = np.finfo(dtype)
        big, tiny = info.max, info.smallest_subnormal
        blocks = {
            "zeros": [-0.0] * 300,
            "nan": [1.0] * 150 + [np.nan] + [2.0] * 149,
            "inf": [1.0] * 150 + [np.inf] + [2.0] * 149,
            "infs": [1.0] * 20 + [np.inf] + [2.0] * 100 + [-np.inf] + [3.0] * 178,
            "subnormal": rng.integers(-1000, 1000, 300) * float(tiny),
            # Overflow depends on which values are added first.
            "overflow": [big, big, -big, -big] * 75,
            "overflow_apart": [big] + [1.0] * 7 + [-big] + [1.0] * 7 + [big] + [0.0] * 283,
            "cancel": [1.0, 1.0 / info.eps**2, 1.0, -1.0 / info.eps**2] * 75,
        }
        for key, block in blocks.items():
            inputs[f"{name}_{key}"] = np.array(block, dtype=dtype)


def make_cases() -> None:
    for name in ("f8", "f4"):
        base = inputs[name]
        for n in [*range(301), 511, 512, 513, 1000, 1023, 1024, 1025, 4095, 4096, 4097, 8184, 8191,
                  8192, 8193, 8200, 16383, 16384, 16385, 20_000, 24_577, 39_999, POOL]:
            case(name, base[min(n, POOL - n):][:n])
        for step in (2, 3, -1, -2):
            for n in (0, 1, 2, 7, 8, 9, 15, 16, 17, 127, 128, 129, 255, 256, 257, 300, 1000, 8192, 8193, 13_000):
                case(name, base[::step][:n])

        for shape in ((0, 3), (1, 3), (2, 3), (7, 3), (8, 3), (9, 3), (129, 3), (2730, 3), (2731, 3),
                      (2732, 3), (13_333, 3), (500, 2), (3, 500), (300, 1), (1, 300), (3, 0), (200, 17),
                      (129, 130), (4, 8193), (8193, 4), (2, 20_000), (20_000, 2), (3, 9000)):
            a = grid(name, *shape)
            transposed = grid(name, *shape[::-1]).T
            views = [a, transposed]
            views += [v[s] for v in (a, transposed) for s in (
                np.s_[::2], np.s_[:, ::2], np.s_[:, ::-1], np.s_[::-1], np.s_[1:, :-1])]
            views += [a[::-1, ::-1], a[1::2, ::3], transposed[1::2, ::3]]
            for view in views:
                for axis in all_axes(2):
                    case(name, view, axis)

        for shape in ((4, 5, 3), (20, 30, 3), (110, 100, 3), (7, 1, 9), (2, 3, 5000), (3, 4100, 3),
                      (10, 0, 3), (0, 4, 3), (90, 10, 9), (12, 300, 10)):
            a = grid(name, *shape)
            views = [a.transpose(order) for order in itertools.permutations(range(3))]
            views += [a[1:, 1:], a[..., ::-1], a[::2, ::3], a[:, :, 1:], a[:, 1:], a[..., 0],
                      a[::-1, :, ::2], a.transpose(2, 0, 1)[:, 1:, ::2]]
            for view in views:
                for axis in all_axes(view.ndim):
                    case(name, view, axis)

        # Broadcast views repeat values with stride 0.
        row = base[:700]
        for view in (
            np.broadcast_to(row, (9, 700)),
            np.broadcast_to(row[:, None], (700, 9)),
            np.broadcast_to(row[:, None], (700, 20)),
            np.broadcast_to(row[:600].reshape(200, 1, 3), (200, 5, 3)),
            np.broadcast_to(row[:600].reshape(1, 200, 3), (5, 200, 3)),
            np.broadcast_to(base[:9000], (3, 9000)),
            np.broadcast_to(base[:1], (300,)),
        ):
            for axis in all_axes(view.ndim):
                case(name, view, axis)

        for key in list(inputs):
            if not key.startswith(f"{name}_"):
                continue
            block = inputs[key]
            for n in (1, 2, 3, 4, 7, 8, 9, 16, 17, 127, 128, 129, 152, 256, 257, 300):
                case(key, block[:n])
            for shape in ((100, 3), (3, 100), (10, 10, 3)):
                for axis in all_axes(len(shape)):
                    case(key, block.reshape(shape), axis)
            case(key, block.reshape(30, 10)[:, ::2])

    for name in ("uint8", "int16", "uint16", "int32", "uint32", "bool"):
        base = inputs[name]
        for n in (0, 1, 2, 3, 7, 8, 9, 127, 128, 129, 2000):
            case(name, base[:n])
        for view in (
            base[::4], base[::-1], base.reshape(500, 4)[:, :3], base[:1800].reshape(600, 3),
            base[:1800].reshape(600, 3).T, base.reshape(50, 40)[5:45, 3:30],
            base[:1800].reshape(20, 30, 3), base[:0].reshape(0, 3),
        ):
            for axis in all_axes(view.ndim):
                case(name, view, axis)


def main() -> None:
    make_inputs()
    with warnings.catch_warnings(), np.errstate(all="ignore"):
        warnings.simplefilter("ignore", RuntimeWarning)
        make_cases()
    expected = {op: np.concatenate(values) for op, values in results.items()}
    if "--check" in sys.argv:
        assert json.loads((OUT / "cases.json").read_text())["cases"] == cases
        for file, arrays in (("inputs", inputs), ("expected", expected)):
            with np.load(OUT / f"{file}.npz") as saved:
                assert sorted(saved.files) == sorted(arrays)
                for key, array in arrays.items():
                    assert saved[key].dtype == array.dtype and saved[key].tobytes() == array.tobytes(), key
        print(f"identical: {len(cases)} cases")
        return
    save_npz(OUT / "inputs.npz", **inputs)
    save_npz(OUT / "expected.npz", **expected)
    # One case per line keeps the file small.
    lines = ",\n".join(json.dumps(c, separators=(",", ":")) for c in cases)
    (OUT / "cases.json").write_text(f'{{"numpy":"{np.__version__}","cases":[\n{lines}\n]}}\n')
    write_manifest(OUT, source="synthetic: seeded random numbers and constants", license="AGPL-3.0-only",
                   extra={"numpy": np.__version__})
    print(f"{len(cases)} cases, {position} results")


if __name__ == "__main__":
    main()
