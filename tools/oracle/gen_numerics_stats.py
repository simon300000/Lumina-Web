# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/np_stats.ts, from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_stats.py

Every sample is synthetic. Writes tests/fixtures/numerics/stats/:
  inputs.npz   every input array
  cases.json   [function, input name, axis (null, 0 or -1), q or null, result]
A result is {"dtype", "shape", "bits"} or {"error", "message"}. "bits" holds the float64 bits of
each value in hexadecimal, with -0 stored as 0 and one NaN pattern; for more than 8 values it is
the SHA-256 of those values as little-endian float64 bytes.
"""
from __future__ import annotations

import hashlib
import json
import warnings
from typing import Any

import numpy as np
from oracle_common import FIXTURES, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "stats"
# The only values the original uses.
PERCENTILES = (1, 85, 95, 98, 99)
inputs: dict[str, np.ndarray] = {}
cases: list[list[Any]] = []


def case(function: str, name: str, axis: int | None, q: int | None = None) -> None:
    a = inputs[name]
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)
            r = np.median(a, axis=axis) if q is None else np.percentile(a, q, axis=axis)
    except (ValueError, IndexError) as exc:
        cases.append([function, name, axis, q, {"error": type(exc).__name__, "message": str(exc)}])
        return
    r = np.asarray(r)
    values = np.ascontiguousarray(r, dtype="<f8").ravel() + 0.0
    values[np.isnan(values)] = np.nan
    bits = ([f"{x:016x}" for x in values.view("<u8").tolist()] if values.size <= 8
            else hashlib.sha256(values.tobytes()).hexdigest())
    cases.append([function, name, axis, q, {"dtype": r.dtype.name, "shape": list(r.shape), "bits": bits}])


def build() -> tuple[list[str], list[str]]:
    rng = np.random.default_rng(20261205)
    flat: list[str] = []
    table: list[str] = []

    def add(names: list[str], name: str, array: np.ndarray) -> None:
        inputs[name] = np.ascontiguousarray(array)
        names.append(name)

    # 11, 26, 51 and 201 give an interpolation weight of 0.5 (or next to it) for some percentiles.
    sizes = (0, 1, 2, 3, 4, 5, 11, 20, 21, 26, 51, 100, 101, 201, 3000)
    for n in sizes:
        add(flat, f"flat_f8_{n}", rng.normal(0.4, 3.0, n))
        add(table, f"table_f8_{n}", rng.random((n, 3)))
    for n in (0, 1, 2, 3, 20, 21, 3000):
        add(flat, f"flat_f4_{n}", rng.normal(90.0, 40.0, n).astype(np.float32))
        add(table, f"table_u1_{n}", rng.integers(0, 256, (n, 3)).astype(np.uint8))
        add(flat, f"ties_f8_{n}", rng.integers(-2, 3, n) / 4)
    add(flat, "image_f4", np.round(rng.random((37, 24)) * 255).astype(np.float32))
    add(flat, "image_f8", rng.integers(0, 256, (90, 70)) * 0.587 + rng.integers(0, 256, (90, 70)) * 0.114)
    add(table, "table_5x0", np.empty((5, 0)))

    big = np.finfo(np.float64).max
    for name, values in {
        "nan_first": [np.nan, 1.0, 2.0, 3.0], "nan_last": [1.0, 2.0, np.nan], "all_nan": [np.nan, np.nan],
        "one_nan": [np.nan], "plus_inf": [1.0, np.inf, 2.0, np.inf], "minus_inf": [-np.inf, -np.inf, 5.0, 6.0],
        "both_inf": [-np.inf, np.inf], "both_inf_odd": [-np.inf, 0.0, np.inf], "all_inf": [np.inf] * 5,
        "inf_and_nan": [np.inf, np.nan, -np.inf], "overflow": [big, big], "overflow_span": [-big, big],
        "overflow_many": [-big, -big, 0.0, big, big, big], "subnormal": [5e-324, 1e-323, 5e-324, 0.0],
        "zeros": [-0.0, 0.0, -0.0, -0.0], "inf_tail": [*range(30), np.inf, np.inf], "cancel": [1e16, 1.0, -1e16, 3.0],
    }.items():
        add(flat, f"{name}_f8", np.array(values))
        with np.errstate(over="ignore"):
            add(flat, f"{name}_f4", np.array(values, np.float32))
    top = np.finfo(np.float32).max
    add(flat, "overflow_top_f4", np.array([top, top], np.float32))
    add(flat, "rounding_f4", np.array([1.0, 1.0000001, 16777216.0, 16777218.0], np.float32))
    add(table, "special_table_f8", np.array([
        [1.0, np.nan, np.inf], [2.0, 5.0, np.inf], [-0.0, 1.0, -np.inf], [0.0, 2.0, 3.0], [9.0, 3.0, big],
    ]))
    return flat, table


if __name__ == "__main__":
    flat, table = build()
    for name in flat + table:
        case("median", name, None)
        if inputs[name].dtype == np.float64:
            for q in PERCENTILES:
                case("percentile", name, None, q)
    for name in table:
        case("median", name, 0)
        if inputs[name].dtype == np.float64:
            case("median", name, -1)
            for q in PERCENTILES:
                case("percentile", name, 0, q)
    save_npz(OUT / "inputs.npz", **inputs)
    lines = ",\n".join(json.dumps(c, allow_nan=False) for c in cases)
    (OUT / "cases.json").write_text(f'{{"numpy": "{np.__version__}", "cases": [\n{lines}\n]}}\n', encoding="utf-8")
    write_manifest(OUT, source="synthetic (gen_numerics_stats.py)", license="AGPL-3.0-only")
    print(len(inputs), "inputs,", len(cases), "cases")
