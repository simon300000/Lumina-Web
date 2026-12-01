# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for norm() and dot() in web/src/lib/np_reduce.ts, from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_reduce_norm.py
    ORACLE_THREADS=6 tools/oracle/run.sh python tools/oracle/gen_numerics_reduce_norm.py --check

The inputs are those of gen_numerics_reduce.py, in tests/fixtures/numerics/reduce/inputs.npz.
Writes tests/fixtures/numerics/reduce_norm/:
  cases.json    "axis":  [input name, shape, strides, offset, axis, result dtype, result], where the
                         result is [start, length] or [length, SHA-256], as in reduce/cases.json
                "short": [input name, start of x, start of y, length]: x and y are contiguous
                "long":  [start of x, start of y, length] of centred float64 values, as in
                         _safe_pearson_r() in core/colorchecker/diagnostics.py
  expected.npz  "axis"; "short" and "long": [dot(x, y), norm(x)] for each case, as float64
``--check`` writes nothing: it fails unless the same results are already saved.
"""
from __future__ import annotations

import json
import platform
import sys
import warnings
from typing import Any

import numpy as np
from gen_numerics_reduce import OUT as INPUT_DIR
from gen_numerics_reduce import digest, exact_float64, grid, inputs, make_inputs
from oracle_common import FIXTURES, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "reduce_norm"
axis_cases: list[list[Any]] = []
short_cases: list[list[Any]] = []
long_cases: list[list[int]] = []
results: dict[str, list[Any]] = {"axis": [], "short": [], "long": []}


def axis_case(name: str, view: np.ndarray, axis: int) -> None:
    base = inputs[name]
    size = base.itemsize
    offset = (view.__array_interface__["data"][0] - base.__array_interface__["data"][0]) // size
    value = np.linalg.norm(view, axis=axis)
    flat = exact_float64(value)
    if flat.size <= 16:
        expected: list[Any] = [len(results["axis"]), flat.size]
        results["axis"].extend(flat.tolist())
    else:
        expected = [flat.size, digest(flat)]
    axis_cases.append([name, list(view.shape), [s // size for s in view.strides],
                       int(offset) if view.size else 0, axis, value.dtype.name, expected])


def make_cases() -> None:
    for name in ("f8", "f4"):
        for shape in ((0, 3), (3, 0), (1, 3), (2, 3), (9, 3), (129, 3), (2731, 3), (13_333, 3), (500, 2),
                      (3, 500), (200, 17), (129, 130), (4, 8193)):
            a = grid(name, *shape)
            transposed = grid(name, *shape[::-1]).T
            for view in (a, transposed, a[::-1], a[:, ::-1], a[::2, ::2], a[1:, :-1]):
                for axis in (0, 1, -1):
                    axis_case(name, view, axis)
        for shape in ((4, 5, 3), (20, 30, 3), (110, 100, 3), (0, 4, 3)):
            a = grid(name, *shape)
            for view in (a, a.transpose(1, 0, 2), a.T, a[1:, 1:], a[..., ::-1], a[::2, ::3]):
                for axis in (0, 1, 2, -1):
                    axis_case(name, view, axis)
        for key in [k for k in inputs if k.startswith(f"{name}_")]:
            block = inputs[key].reshape(100, 3)
            axis_case(key, block, 1)
            axis_case(key, block[:12], 1)
            axis_case(key, block, 0)
    for name in ("uint8", "int16", "int32"):
        base = inputs[name]
        for view in (base[:1800].reshape(600, 3), base[:30].reshape(10, 3), base[:1800].reshape(20, 30, 3)):
            for axis in range(view.ndim):
                axis_case(name, view, axis)

    def short(name: str, x_start: int, y_start: int, length: int) -> None:
        x = inputs[name][x_start:x_start + length]
        y = inputs[name][y_start:y_start + length]
        short_cases.append([name, x_start, y_start, length])
        results["short"].append([float(np.dot(x, y)), float(np.linalg.norm(x))])

    for name in ("f8", "f4"):
        for length in (2, 3):
            for i in range(400):
                short(name, 7 * i, 20_000 + 11 * i, length)
            for key in [k for k in inputs if k.startswith(f"{name}_")]:
                for start in (0, 1, 2, 3, 148, 149, 150, 200):
                    short(key, start, start + 1, length)

    for length in (*range(4, 41), 96, 127, 128, 129, 140):
        for i in range(4):
            x_start, y_start = 100 * i + length, 10_000 + 130 * i + length
            x, y = (1 / (1 + np.abs(inputs["f8"][s:s + length])) for s in (x_start, y_start))
            x, y = x - float(np.mean(x)), y - float(np.mean(y))
            long_cases.append([x_start, y_start, length])
            results["long"].append([float(np.dot(x, y)), float(np.linalg.norm(x))])


def main() -> None:
    make_inputs()
    with np.load(INPUT_DIR / "inputs.npz") as saved:
        assert all(saved[key].tobytes() == array.tobytes() for key, array in inputs.items())
    with warnings.catch_warnings(), np.errstate(all="ignore"):
        warnings.simplefilter("ignore", RuntimeWarning)
        make_cases()
    cases = {"axis": axis_cases, "short": short_cases, "long": long_cases}
    expected = {key: np.array(values, dtype=np.float64) for key, values in results.items()}
    if "--check" in sys.argv:
        data = json.loads((OUT / "cases.json").read_text())
        assert all(data[key] == rows for key, rows in cases.items())
        with np.load(OUT / "expected.npz") as saved:
            for key, array in expected.items():
                assert saved[key].tobytes() == array.tobytes(), key
        print("identical:", {key: len(rows) for key, rows in cases.items()})
        return
    save_npz(OUT / "expected.npz", **expected)
    body = ",".join(
        f'"{key}":[\n' + ",\n".join(json.dumps(c, separators=(",", ":")) for c in rows) + "\n]"
        for key, rows in cases.items())
    system = f"macOS {platform.mac_ver()[0]} {platform.machine()}"
    (OUT / "cases.json").write_text(f'{{"numpy":"{np.__version__}","system":"{system}",{body}}}\n')
    write_manifest(OUT, source="synthetic: seeded random numbers and constants", license="AGPL-3.0-only",
                   extra={"numpy": np.__version__, "system": system})
    print({key: len(rows) for key, rows in cases.items()})


if __name__ == "__main__":
    main()
