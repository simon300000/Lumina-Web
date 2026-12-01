# SPDX-License-Identifier: AGPL-3.0-only
"""Signs of zero in matrix products, from NumPy 2.5.5 and trimesh 5.2.2 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_matmul_zeros.py
    ORACLE_THREADS=6 tools/oracle/run.sh python tools/oracle/gen_numerics_matmul_zeros.py --check

Writes tests/fixtures/numerics/matmul_zeros/cases.json:
  "products"  [function, dtype, shapes and layouts, rows, inner, cols, pattern, results]
              Every row of a and every column of b has the values of pattern(), so that all results
              come from the same products. "dot" is np.dot, "@" is the operator.
  "transform" [name, matrix, points, translate, results] of trimesh.transformations.transform_points,
              which calls np.dot(matrix, stack.T). "-0" is a negative zero.
Results are in C order: "+" and "-" are zeros, anything else is the value.
Each product is repeated with its input at 4 alignments, which must give the same signs.
``--check`` writes nothing: it fails unless the same results are already saved.
"""
from __future__ import annotations

import json
import platform
import sys
from typing import Any

import numpy as np
from oracle_common import FIXTURES, write_manifest
from trimesh.transformations import transform_points

OUT = FIXTURES / "numerics" / "matmul_zeros"
PATTERNS = ("negative", "positive", "first negative", "first positive", "cancel", "underflow")


def pattern(name: str, inner: int, dtype: type) -> tuple[list[float], list[float]]:
    """One row of a and one column of b. Their products are zeros except in "cancel" and "underflow"."""
    if name == "cancel":  # 2 * 3 - 2 * 3, then -0
        return [2.0, 2.0] + [-0.0] * (inner - 2), [3.0, -3.0] + [1.0] * (inner - 2)
    if name == "underflow":  # each exact product is negative, but rounds to -0
        tiny = 1e-200 if dtype == np.float64 else 1e-30
        return [-tiny] * inner, [tiny] * inner
    first, rest = {"negative": (-0.0, -0.0), "positive": (0.0, 0.0), "first negative": (-0.0, 0.0),
                   "first positive": (0.0, -0.0)}[name]
    return [first] + [rest] * (inner - 1), [k + 1.0 for k in range(inner)]


# [function, dtype, shapes and layouts, rows, inner, cols]. They are those of upstream: "@" as in
# gen_numerics_reduce_products.py and "dot" as in trimesh. A trailing "+" means padded rows.
SHAPES: list[tuple[str, type, str, int, int, int]] = [
    *[("dot", np.float64, "C@F", 4, 4, n) for n in (1, 2, 3, 8)],  # np.dot(matrix, stack.T)
    *[("dot", np.float64, "C+@F", 3, 3, n) for n in (1, 5)],  # np.dot(matrix[:3, :3], points.T)
    *[("@", np.float64, "C@F", n, 3, 3) for n in (1, 2, 3, 30)],
    *[("@", np.float64, "C@C", n, k, 3) for n, k in ((3, 3), (30, 3), (30, 4), (30, 6), (30, 13))],
    ("@", np.float64, "C@C", 4, 4, 4), ("@", np.float64, "C@C", 20, 2, 2), ("@", np.float64, "C@C", 24, 3, 2),
    ("@", np.float64, "C@F", 3, 3, 20),
    *[("@", np.float64, "C@vector", n, 3, 1) for n in (3, 30)], ("@", np.float64, "C+@vector", 30, 3, 1),
    ("@", np.float64, "vector@F", 1, 3, 3),
    ("@", np.float32, "C@F", 30, 3, 3), ("@", np.float32, "C@C", 15, 3, 3), ("@", np.float32, "C@C", 30, 6, 3),
    ("@", np.float32, "C@F", 4, 2, 2), ("@", np.float32, "C@vector", 3, 3, 1), ("@", np.float32, "C@vector", 2, 2, 1),
    ("@", np.float32, "vector@C", 1, 3, 3),
]


def place(array: np.ndarray, order: str, offset: int, padding: int = 0) -> np.ndarray:
    """A copy at another alignment, with `padding` unused values after each row."""
    shape = (*array.shape[:-1], array.shape[-1] + padding)
    memory = np.empty(int(np.prod(shape)) + offset, array.dtype)
    out = memory[offset:].reshape(shape, order=order)
    out = out[..., : array.shape[-1]]
    out[...] = array
    return out


def text(values: np.ndarray) -> list[str]:
    return [("-" if np.signbit(x) else "+") if x == 0 else repr(float(x)) for x in np.ravel(values)]


def product_case(function: str, dtype: type, layouts: str, rows: int, inner: int, cols: int, name: str) -> list[Any]:
    row, column = pattern(name, inner, dtype)
    a_layout, b_layout = layouts.split("@")
    a = np.array(row, dtype) if a_layout == "vector" else np.array([row] * rows, dtype)
    b = np.array(column, dtype) if b_layout == "vector" else np.array([column] * cols, dtype).T
    found = set()
    for offset in range(4):
        x = place(a, "C", offset, 1 if a_layout == "C+" else 0)
        y = place(b, "F" if b_layout == "F" else "C", offset)
        out = np.dot(x, y) if function == "dot" else x @ y
        assert out.dtype == dtype and out.size == rows * cols
        found.add(tuple(text(out)))
    assert len(found) == 1, (function, dtype, layouts, rows, inner, cols, name, found)
    signs = found.pop()
    # One text if all results are the same.
    return [function, dtype.__name__, layouts, rows, inner, cols, name,
            signs[0] if len(set(signs)) == 1 else list(signs)]


def transform_cases() -> list[list[Any]]:
    mirror = np.diag([-1.0, 1.0, 1.0, 1.0])
    negative_shift = mirror.copy()
    negative_shift[0, 3] = -0.0
    matrices = {"mirror": mirror, "mirror, shift of -0": negative_shift,
                "y flip": np.diag([1.0, -1.0, 1.0, 1.0]), "scale": np.diag([0.1, 0.1, 0.08, 1.0]),
                "all -0": np.full((4, 4), -0.0)}
    points = np.array([[0.0, 0.0, 0.0], [0.0, -1.0, -2.0], [-0.0, 1.0, 2.0], [0.0, 3.0, 0.0], [2.0, 0.0, -0.5]])

    def plain(values: np.ndarray) -> list[float | str]:
        return ["-0" if x == 0 and np.signbit(x) else float(x) for x in np.ravel(values)]

    cases = []
    for name, matrix in matrices.items():
        for translate in (True, False):
            for used in (points[1:2], points):
                cases.append([name, plain(matrix), plain(used), translate,
                              text(transform_points(used, matrix, translate=translate))])
    return cases


def main() -> None:
    products = [product_case(*shape, name) for shape in SHAPES for name in PATTERNS]
    data = {"numpy": np.__version__, "system": f"macOS {platform.mac_ver()[0]} {platform.machine()}",
            "products": products, "transform": transform_cases()}
    if "--check" in sys.argv:
        assert json.loads((OUT / "cases.json").read_text()) == data
        print("identical:", len(products), len(data["transform"]))
        return
    OUT.mkdir(parents=True, exist_ok=True)
    body = ",\n".join(
        f'"{key}":[\n' + ",\n".join(json.dumps(c, separators=(",", ":")) for c in rows) + "\n]"
        if isinstance(rows, list) else f'"{key}":{json.dumps(rows)}' for key, rows in data.items())
    (OUT / "cases.json").write_text(f"{{{body}}}\n")
    write_manifest(OUT, source="synthetic: constants", license="AGPL-3.0-only",
                   extra={"numpy": np.__version__, "system": data["system"]})
    print(len(products), "products,", len(data["transform"]), "transforms")


if __name__ == "__main__":
    main()
