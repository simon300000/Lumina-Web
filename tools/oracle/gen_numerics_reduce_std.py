# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for std() and average() in web/src/lib/np_reduce.ts, from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_reduce_std.py
    ORACLE_THREADS=6 tools/oracle/run.sh python tools/oracle/gen_numerics_reduce_std.py --check

The inputs are those of gen_numerics_reduce.py, in tests/fixtures/numerics/reduce/inputs.npz.
Writes tests/fixtures/numerics/reduce_std/:
  cases.json    "std": [input name, shape, strides, offset, axes or null, result dtype, result]
                "average": [input name, start of values, weights, start of weights, length]
  expected.npz  "std" and "average" results as float64
std results are stored as in reduce/cases.json: [start, length] or [length, SHA-256]. The weights
of average() are an input name, "ones" or "counts" (1 + abs(uint16 input % 5000)).
``--check`` writes nothing: it fails unless the same results are already saved.
"""
from __future__ import annotations

import json
import sys
import warnings
from typing import Any

import numpy as np
from gen_numerics_reduce import OUT as INPUT_DIR
from gen_numerics_reduce import POOL, all_axes, digest, exact_float64, grid, inputs, make_inputs
from oracle_common import FIXTURES, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "reduce_std"
std_cases: list[list[Any]] = []
average_cases: list[list[Any]] = []
std_results: list[float] = []
average_results: list[float] = []


def std_case(name: str, view: np.ndarray, axis: int | tuple[int, ...] | None = None) -> None:
    base = inputs[name]
    size = base.itemsize
    offset = (view.__array_interface__["data"][0] - base.__array_interface__["data"][0]) // size
    value = np.std(view, axis=axis)
    flat = exact_float64(value)
    if flat.size <= 16:
        expected: list[Any] = [len(std_results), flat.size]
        std_results.extend(flat.tolist())
    else:
        expected = [flat.size, digest(flat)]
    axes = None if axis is None else [int(i) for i in np.atleast_1d(axis)]
    std_cases.append([name, list(view.shape), [s // size for s in view.strides],
                      int(offset) if view.size else 0, axes, value.dtype.name, expected])


def make_std_cases() -> None:
    for name in ("f8", "f4"):
        base = inputs[name]
        for n in [*range(301), 1000, 4097, 8191, 8192, 8193, 16_385, 20_000, POOL]:
            std_case(name, base[min(n, POOL - n):][:n])
        for step in (2, -1, -3):
            for n in (1, 8, 9, 129, 300, 8193):
                std_case(name, base[::step][:n])
        for shape in ((0, 3), (3, 0), (1, 3), (2, 3), (9, 3), (129, 3), (2731, 3), (13_333, 3), (300, 1),
                      (1, 300), (3, 500), (200, 17), (129, 130), (4, 8193), (2731, 4)):
            a = grid(name, *shape)
            transposed = grid(name, *shape[::-1]).T
            views = [a, transposed, a[::-1], a[:, ::-1], a[::2, ::2], transposed[1::2, ::3], a[1:, :-1]]
            for view in views:
                for axis in all_axes(2):
                    std_case(name, view, axis)
        for shape in ((4, 5, 3), (20, 30, 3), (110, 100, 3), (7, 1, 9), (0, 4, 3), (90, 10, 9)):
            a = grid(name, *shape)
            for view in (a, a.transpose(0, 2, 1), a.transpose(1, 0, 2), a.transpose(2, 0, 1), a.T,
                         a[1:, 1:], a[..., ::-1], a[::2, ::3], a[:, :, 1:]):
                for axis in all_axes(3):
                    std_case(name, view, axis)
        row = base[:600]
        for view in (np.broadcast_to(row, (9, 600)), np.broadcast_to(row[:, None], (600, 9)),
                     np.broadcast_to(row.reshape(200, 1, 3), (200, 5, 3)),
                     np.broadcast_to(row.reshape(1, 200, 3), (5, 200, 3))):
            for axis in all_axes(view.ndim):
                std_case(name, view, axis)
        for key in [k for k in inputs if k.startswith(f"{name}_")]:
            block = inputs[key]
            for n in (1, 2, 7, 8, 9, 128, 129, 152, 300):
                std_case(key, block[:n])
            for axis in all_axes(2):
                std_case(key, block.reshape(100, 3), axis)
    # A grey image, also with a layout that is not contiguous.
    for name in ("uint8", "uint16", "int32"):
        base = inputs[name]
        for view in (base[:0], base[:1], base[:9], base, base.reshape(40, 50), base.reshape(40, 50)[3:, 5:],
                     base.reshape(40, 50).T, base.reshape(40, 50)[::2, ::-1], base[:1998].reshape(666, 3)):
            for axis in all_axes(view.ndim):
                std_case(name, view, axis)


def make_average_cases() -> None:
    counts = 1.0 + np.abs(inputs["uint16"].astype(np.int64) % 5000)
    lengths = [*range(1, 140), 200, 255, 256, 257, 300, 1000, 2000]
    for n in lengths:
        for weights in ("ones", "counts", "f8"):
            start, weight_start = n % 97, n % 89 if weights == "f8" else 0
            if weights == "ones":
                w = np.ones(n)
            else:
                w = (counts if weights == "counts" else inputs["f8"])[weight_start:weight_start + n]
            average_cases.append(["f8", start, weights, weight_start, n])
            average_results.append(float(np.average(inputs["f8"][start:start + n], weights=w)))
    for key in [k for k in inputs if k.startswith("f8_")]:
        for n in (1, 2, 8, 9, 152, 300):
            for weights in ("ones", "counts"):
                w = np.ones(n) if weights == "ones" else counts[:n]
                average_cases.append([key, 0, weights, 0, n])
                average_results.append(float(np.average(inputs[key][:n], weights=w)))


def main() -> None:
    make_inputs()
    with np.load(INPUT_DIR / "inputs.npz") as saved:
        assert all(saved[key].tobytes() == array.tobytes() for key, array in inputs.items())
    with warnings.catch_warnings(), np.errstate(all="ignore"):
        warnings.simplefilter("ignore", RuntimeWarning)
        make_std_cases()
        make_average_cases()
    expected = {"std": np.array(std_results), "average": np.array(average_results)}
    if "--check" in sys.argv:
        data = json.loads((OUT / "cases.json").read_text())
        assert data["std"] == std_cases and data["average"] == average_cases
        with np.load(OUT / "expected.npz") as saved:
            for key, array in expected.items():
                assert saved[key].tobytes() == array.tobytes(), key
        print(f"identical: {len(std_cases)} std and {len(average_cases)} average cases")
        return
    save_npz(OUT / "expected.npz", **expected)
    rows = {key: ",\n".join(json.dumps(c, separators=(",", ":")) for c in cases)
            for key, cases in (("std", std_cases), ("average", average_cases))}
    (OUT / "cases.json").write_text(
        f'{{"numpy":"{np.__version__}","std":[\n{rows["std"]}\n],"average":[\n{rows["average"]}\n]}}\n')
    write_manifest(OUT, source="synthetic: seeded random numbers and constants", license="AGPL-3.0-only",
                   extra={"numpy": np.__version__})
    print(len(std_cases), "std cases,", len(average_cases), "average cases")


if __name__ == "__main__":
    main()
