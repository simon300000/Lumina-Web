# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/kdtree.ts, from SciPy 1.18.1.

    tools/oracle/run.sh python tools/oracle/gen_numerics_kdtree.py

Every sample is synthetic. Writes tests/fixtures/numerics/kdtree/:
  inputs.npz     points and queries (the two "formula" cases are computed in both languages)
  expected.npz   complete results of the small cases
  cases.json     the cases, error messages and SHA-256 digests of all results
Trees are stored in SciPy's node order: split_dim, split, start_idx and end_idx.
"""
from __future__ import annotations

from typing import Any

import cv2
import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest
from scipy.spatial import KDTree, cKDTree

OUT = FIXTURES / "numerics" / "kdtree"
# Results with at most this many elements are stored completely as well.
SMALL = 600
LEAF = {"KDTree": 10, "cKDTree": 16}

deterministic()
rng = np.random.default_rng(20261202)
inputs: dict[str, np.ndarray] = {}
expected: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []


def record(key: str, array: np.ndarray) -> dict[str, Any]:
    if array.dtype == np.intp:
        array = array.astype(np.int32)
    if array.size <= SMALL:
        expected[key] = array
    return {"key": key, "shape": list(array.shape), "sha256": array_digest(array)}


def nodes(tree: cKDTree) -> dict[str, np.ndarray]:
    rows: list[tuple[int, float, int, int]] = []

    def walk(node: Any) -> None:
        rows.append((node.split_dim, node.split, node.start_idx, node.end_idx))
        if node.split_dim != -1:
            walk(node.lesser)
            walk(node.greater)

    walk(tree.tree)
    # The split of a leaf is unused, so it is stored as 0.
    return {
        "dim": np.array([r[0] for r in rows], dtype=np.int32),
        "split": np.array([r[1] if r[0] != -1 else 0.0 for r in rows], dtype=np.float64),
        "start": np.array([r[2] for r in rows], dtype=np.int32),
        "end": np.array([r[3] for r in rows], dtype=np.int32),
    }


def add(
    name: str,
    points: np.ndarray,
    queries: np.ndarray,
    ks: list[int],
    *,
    kinds: tuple[str, ...] = ("KDTree", "cKDTree"),
    radii: list[float] = (),
    formula: bool = False,
) -> None:
    if not formula:
        inputs[name + ".points"] = points
        inputs[name + ".queries"] = queries
    for kind in kinds:
        prefix = f"{name}.{kind}"
        tree = (KDTree if kind == "KDTree" else cKDTree)(points)
        plain = cKDTree(points, leafsize=LEAF[kind])
        assert np.array_equal(tree.indices, plain.indices) and tree.leafsize == LEAF[kind]
        case: dict[str, Any] = {
            "name": name,
            "kind": kind,
            "n": len(points),
            "formula": formula,
            "indices": record(prefix + ".indices", tree.indices),
            "nodes": {f: record(f"{prefix}.{f}", a) for f, a in nodes(plain).items()},
            "queries": [],
            "balls": [],
        }
        for k in ks:
            d, i = tree.query(queries, k=k)
            key = f"{prefix}.k{k}"
            case["queries"].append({"k": k, "d": record(key + ".d", d), "i": record(key + ".i", i)})
        for number, radius in enumerate(radii):
            # As upstream does: one point at a time, so the result is not sorted.
            rows = [tree.query_ball_point(q, radius) for q in queries[:20]]
            flat = np.array([x for r in rows for x in r], dtype=np.int32)
            counts = np.array([len(r) for r in rows], dtype=np.int32)
            key = f"{prefix}.r{number}"
            case["balls"].append({
                "r": radius, "counts": record(key + ".counts", counts), "i": record(key + ".i", flat),
            })
        cases.append(case)


# ------------------------------------------------------------- random points

for n in (1, 2, 3, 9, 10, 11, 12, 15, 16, 17, 20, 21, 33, 100):
    pts = rng.uniform(-100, 100, (n, 3))
    qry = np.concatenate([rng.uniform(-110, 110, (6, 3)), pts[:3]])
    add(f"f64_{n}", pts, qry, sorted({1, 2, 3, n, n + 1, n + 2}), radii=[40.0])

pts = rng.uniform(0, 255, (1500, 3)).astype(np.float32)
add("f32_1500", pts, rng.uniform(0, 255, (200, 3)).astype(np.float32), [1, 2, 8, 64, 128], radii=[20.0])

# float32 and uint8 Lab as OpenCV makes them
rgb = rng.integers(0, 256, (2738, 3), dtype=np.uint8)
qrgb = np.concatenate([rng.integers(0, 256, (250, 3), dtype=np.uint8), rgb[:50]])


def lab8(a: np.ndarray) -> np.ndarray:
    return cv2.cvtColor(a.reshape(1, -1, 3), cv2.COLOR_RGB2LAB).reshape(-1, 3)


def labf(a: np.ndarray) -> np.ndarray:
    return cv2.cvtColor((a / np.float32(255)).astype(np.float32).reshape(1, -1, 3), cv2.COLOR_RGB2LAB).reshape(-1, 3)


add("lab8_1024", lab8(rgb[:1024]), lab8(qrgb), [1, 2, 8, 32, 64, 128], radii=[6.0, 60.0])
add("lab8_2738", lab8(rgb), lab8(qrgb), [1, 2, 32], radii=[5.000000000001])
add("labf_1024", labf(rgb[:1024]), labf(qrgb), [1, 2, 8, 32, 64, 128], radii=[6.0])

# ------------------------------------------------- ties, duplicates, shapes

cube = np.stack(np.meshgrid(*[np.arange(8)] * 3, indexing="ij"), -1).reshape(-1, 3).astype(np.uint8)
half = np.concatenate([rng.integers(0, 14, (80, 3)) / 2, cube[:20]]).astype(np.float32)
add("grid", cube, half, [1, 2, 8, 27, 64], radii=[1.0, 1.5, 100.0])
add("grid_shuffled", cube[rng.permutation(len(cube))], half, [1, 2, 8, 27], radii=[1.0])
add("duplicates", rng.integers(0, 4, (600, 3), dtype=np.uint8), half, [1, 2, 16, 64], radii=[0.0, 1.0])
add("two_values", np.repeat(np.array([[5, 5, 5], [9, 5, 5]], np.uint8), [5, 60], axis=0), half[:20], [1, 2, 7, 70])
add("mostly_low", np.repeat(np.array([[5, 5, 5], [9, 5, 5]], np.uint8), [60, 5], axis=0), half[:20], [1, 2, 7, 70])
add("identical", np.full((50, 3), 7, np.uint8), half[:10], [1, 2, 50, 52], radii=[0.0, 5.0])

line = np.zeros((300, 3))
line[:, 1] = np.arange(300)
saw = line.copy()
saw[:, 1] = np.concatenate([np.arange(150), np.arange(150)[::-1]])
steps = line.copy()
steps[:, 1] = np.arange(300) // 40
qline = np.stack([np.zeros(12), np.linspace(-5, 310, 12), np.ones(12)], 1)
for name, data in (("sorted", line), ("reversed", line[::-1].copy()), ("organ_pipe", saw), ("steps", steps),
                   ("steps_reversed", steps[::-1].copy()), ("rotated", np.roll(line, 100, axis=0))):
    add(name, data, qline, [1, 2, 5])
add("signed_zero", np.array([[0.0, -0.0, 1.0], [-0.0, 0.0, 1.0], [0.0, 0.0, -1.0], [-1.0, 0.0, 0.0]] * 6),
    np.array([[0.0, 0.0, 0.0], [-0.0, -0.0, -0.0]]), [1, 4, 26])

# Offsets in a different order or with a different sign are the same distance away, but rounding
# (with or without a fused multiply-add) can separate them.
offsets = []
for base in rng.uniform(0.1, 3, (30, 3)):
    for order in ((0, 1, 2), (0, 2, 1), (1, 0, 2), (1, 2, 0), (2, 0, 1), (2, 1, 0)):
        offsets += [base[list(order)], -base[list(order)]]
near = np.array(offsets)
add("near_ties", near, np.concatenate([np.zeros((1, 3)), near[:15] * 0.25]), [1, 2, 12, 128], radii=[2.0])
add("near_ties_shifted", near + 50.3, np.concatenate([np.full((1, 3), 50.3), near[:15] + 50]), [1, 2, 12, 128],
    radii=[2.0])


# --------------------------------------------- large cases made by a formula

def hashed(n: int, seed: int) -> np.ndarray:
    """uint32 values; kdtree.test.ts has the same function."""
    x = (np.arange(n, dtype=np.uint64) + np.uint64(seed)) & np.uint64(0xFFFFFFFF)
    for factor in (0x85EBCA6B, 0xC2B2AE35):
        x ^= x >> np.uint64(15)
        x = (x * np.uint64(factor)) & np.uint64(0xFFFFFFFF)
    return (x ^ (x >> np.uint64(16))).astype(np.uint32)


add("formula_u8_40000", (hashed(120000, 1) >> 24).astype(np.float64).reshape(-1, 3),
    (hashed(15000, 2_000_000) >> 24).astype(np.float64).reshape(-1, 3), [1, 2, 64], formula=True)
add("formula_f64_40000", (hashed(120000, 3_000_000) / 2**24).reshape(-1, 3),
    (hashed(15000, 4_000_000) / 2**24).reshape(-1, 3), [1, 2, 64], radii=[12.0], formula=True)

# --------------------------------------------------- empty inputs and errors

add("no_points", np.zeros((0, 3)), np.array([[1.0, 2.0, 3.0]]), [1, 2], radii=[1.0])
add("no_queries", line[:30], np.zeros((0, 3)), [1, 2])

# k=1 and k>1 for a single point (3,), one row (1, 3) and several rows
shapes = {}
for label, q in (("point", line[3]), ("row", line[3:4]), ("rows", line[3:5])):
    for k in (1, 2):
        shapes[f"{label}_k{k}"] = list(np.shape(KDTree(line).query(q, k=k)[1]))


def error(call: Any) -> list[str]:
    try:
        call()
    except Exception as exc:  # noqa: BLE001
        return [type(exc).__name__, str(exc)]
    raise AssertionError("expected an error")


errors: dict[str, list[str]] = {}
for label, bad in (("nan", np.nan), ("inf", np.inf), ("neg_inf", -np.inf)):
    row = np.array([[1.0, bad, 2.0]])
    errors["points_" + label] = error(lambda: KDTree(row))
    errors["queries_" + label] = error(lambda: KDTree(line).query(row))
    errors["ball_" + label] = error(lambda: KDTree(line).query_ball_point(row[0], 1.0))
errors["k0"] = error(lambda: KDTree(line).query(line[:2], k=0))

save_npz(OUT / "inputs.npz", **inputs)
save_npz(OUT / "expected.npz", **expected)
save_json(OUT / "cases.json", {"cases": cases, "shapes": shapes, "errors": errors})
write_manifest(OUT, source="Synthetic data; results from SciPy 1.18.1 (macOS arm64 wheel)", license="AGPL-3.0-only")
