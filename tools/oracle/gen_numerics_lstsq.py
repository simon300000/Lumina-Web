# SPDX-License-Identifier: AGPL-3.0-only
"""numpy.linalg.lstsq(a, b, rcond=None) for web/src/lib/lstsq.ts.

    tools/oracle/run.sh python tools/oracle/gen_numerics_lstsq.py

Two groups, written before the TypeScript was changed:
- not_finite: the shapes of the four product calls (gray_normalization (n, 2) with one column of b,
  detection's grid fit (n, 3) with two, detection's affine score (n, 4) with three, color_models
  (n, width) with three) with NaN, +inf or -inf in a, in b, or in both. Each records the error class and
  message, or the solution x, the rank and the singular values.
- cutoff: (10, 3) and (24, 10) matrices made from orthonormal factors with a smallest singular value of
  f * eps * max(m, n) * s_max, for f from 0.5 to 2. NumPy treats singular values at or below
  rcond * s_max as zero (rcond = eps * max(m, n)). Records x, rank and the singular values that
  numpy.linalg.svd computes for the same matrix.

Floats are written as their bits ("f64:" and 16 hex digits). Writes tests/fixtures/numerics/lstsq.json.
"""
from __future__ import annotations

import struct
import warnings
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json

deterministic()
rng = np.random.default_rng(20261205)


def f64(value: Any) -> str:
    return "f64:" + struct.pack(">d", float(value)).hex()


def bits(array: np.ndarray) -> list[str]:
    return [f64(v) for v in np.asarray(array, dtype=np.float64).ravel()]


def run(a: np.ndarray, b: np.ndarray) -> dict[str, Any]:
    record: dict[str, Any] = {"m": a.shape[0], "n": a.shape[1], "k": 1 if b.ndim == 1 else b.shape[1],
                              "b_ndim": b.ndim, "a": bits(a), "b": bits(b)}
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        try:
            x, _residuals, rank, s = np.linalg.lstsq(a, b, rcond=None)
        except Exception as exc:  # noqa: BLE001 - the class is the result
            record["error"] = [type(exc).__module__ + "." + type(exc).__qualname__, str(exc),
                               [c.__name__ for c in type(exc).__mro__]]
        else:
            record.update(x=bits(x), rank=int(rank), s=bits(s))
    record["warnings"] = [f"{w.category.__name__}: {w.message}" for w in caught]
    return record


def problem(m: int, n: int, k: int) -> tuple[np.ndarray, np.ndarray]:
    a = rng.uniform(-1, 1, (m, n))
    b = rng.uniform(-1, 1, (m,)) if k == 1 else rng.uniform(-1, 1, (m, k))
    return a, b


SHAPES = {"gray": (11, 2, 1), "grid": (24, 3, 2), "affine": (24, 4, 3), "color_model": (34, 10, 3)}
not_finite: list[dict[str, Any]] = []
for shape_name, (m, n, k) in SHAPES.items():
    base_a, base_b = problem(m, n, k)
    not_finite.append({"name": f"{shape_name}/finite", **run(base_a, base_b)})
    for value_name, value in (("nan", np.nan), ("inf", np.inf), ("-inf", -np.inf)):
        for where in ("a_first", "a_last", "a_column", "b_first", "b_last", "both"):
            a, b = base_a.copy(), base_b.copy()
            if where == "a_first":
                a[0, 0] = value
            elif where == "a_last":
                a[-1, -1] = value
            elif where == "a_column":
                a[:, 1] = value
            elif where == "b_first":
                b.flat[0] = value
            elif where == "b_last":
                b.flat[-1] = value
            else:
                a[2, 0] = value
                b.flat[3] = value
            not_finite.append({"name": f"{shape_name}/{value_name}/{where}", **run(a, b)})
    a = base_a.copy()
    a[0, 0] = np.inf
    a[1, 1] = -np.inf
    not_finite.append({"name": f"{shape_name}/inf_and_-inf", **run(a, base_b)})

cutoff: list[dict[str, Any]] = []
EPS = np.finfo(np.float64).eps
for m, n in ((10, 3), (24, 10)):
    for factor in (0.5, 0.9, 0.99, 0.999, 1.0, 1.001, 1.01, 1.1, 2.0):
        u, _ = np.linalg.qr(rng.normal(size=(m, n)))
        v, _ = np.linalg.qr(rng.normal(size=(n, n)))
        s = np.linspace(1.0, 0.5, n)
        s[-1] = factor * EPS * max(m, n)
        a = (u * s) @ v.T
        b = rng.uniform(-1, 1, (m, 3))
        record = run(a, b)
        record["svd"] = bits(np.linalg.svd(a, compute_uv=False))
        cutoff.append({"name": f"{m}x{n}/{factor}", "factor": factor, **record})

save_json(FIXTURES / "numerics" / "lstsq.json", {
    "numpy": np.__version__,
    "not_finite": not_finite,
    "cutoff": cutoff,
})
print(len(not_finite), "not_finite,", len(cutoff), "cutoff")
for r in not_finite:
    print(r["name"], r.get("error", [None, "ok"])[:2], r["warnings"][:1])
for r in cutoff:
    print(r["name"], "rank", r.get("rank"), r.get("error"))
