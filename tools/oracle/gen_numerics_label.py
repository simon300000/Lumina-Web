# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/{label,csgraph,cdist}.ts, from SciPy 1.18.1.

    tools/oracle/run.sh python tools/oracle/gen_numerics_label.py

Every sample is synthetic. Writes tests/fixtures/numerics/label/:
  inputs.npz     inputs (the "formula" case is computed in both languages)
  expected.npz   complete results of the small cases
  cases.json     the cases and SHA-256 digests of all results
  topk.npz, topk.json   cdist and argpartition together, as material_cache.py uses them
"""
from __future__ import annotations

from typing import Any

import cv2
import numpy as np
from core.material_cache import _top_k_candidate_rows_blockwise
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest
from scipy import ndimage, sparse
from scipy.spatial.distance import cdist

OUT = FIXTURES / "numerics" / "label"
SMALL = 1000  # results with at most this many elements are stored completely as well

deterministic()
rng = np.random.default_rng(20261203)
inputs: dict[str, np.ndarray] = {}
expected: dict[str, np.ndarray] = {}


def record(key: str, array: np.ndarray) -> dict[str, Any]:
    if array.size <= SMALL:
        expected[key] = array
    return {"key": key, "shape": list(array.shape), "dtype": str(array.dtype), "sha256": array_digest(array)}


def hashed(n: int, seed: int) -> np.ndarray:
    """uint32 values; the same as in gen_numerics_kdtree.py and kdtree.test.ts."""
    x = (np.arange(n, dtype=np.uint64) + np.uint64(seed)) & np.uint64(0xFFFFFFFF)
    for factor in (0x85EBCA6B, 0xC2B2AE35):
        x ^= x >> np.uint64(15)
        x = (x * np.uint64(factor)) & np.uint64(0xFFFFFFFF)
    return (x ^ (x >> np.uint64(16))).astype(np.uint32)


# ---------------------------------------------------- label and find_objects

def bounds(slices: list[Any]) -> np.ndarray:
    """(start z, y, x, stop z, y, x) per label; -1 where SciPy returns None."""
    rows = [[-1] * 6 if s is None else [a.start for a in s] + [a.stop for a in s] for s in slices]
    return np.array(rows, dtype=np.int32).reshape(-1, 6)


label_cases: list[dict[str, Any]] = []


def add_label(name: str, mask: np.ndarray, *, formula: bool = False) -> None:
    mask = mask.astype(bool)
    if not formula:
        inputs["label." + name] = mask
    labels, count = ndimage.label(mask, structure=ndimage.generate_binary_structure(3, 1))
    case = {
        "name": name, "shape": list(mask.shape), "formula": formula, "count": int(count),
        "labels": record(f"label.{name}.labels", labels),
    }
    if mask.size:
        case["bounds"] = record(f"label.{name}.bounds", bounds(ndimage.find_objects(labels)))
    label_cases.append(case)


z, y, x = np.indices((7, 9, 11))
add_label("checkerboard", (z + y + x) % 2 == 0)
add_label("full", np.ones((4, 5, 6)))
add_label("none", np.zeros((4, 5, 6)))
add_label("edges_only", ((z + y) % 2 == 0) & (x % 3 == 0))
add_label("shells", np.maximum(np.maximum(abs(z - 3), abs(y - 4)), abs(x - 5)) % 2 == 1)
comb = np.zeros((3, 12, 15))
comb[0, :, ::2] = 1
comb[0, 11, :8] = 1  # joins the first teeth last
comb[2, 0, :] = 1
comb[1, 0, 14] = 1  # joins two layers last
add_label("comb", comb)
spiral = np.zeros((2, 15, 15))
for ring in range(0, 7, 2):
    spiral[0, ring, ring:15 - ring] = spiral[0, 14 - ring, ring:15 - ring] = 1
    spiral[0, ring:15 - ring, ring] = spiral[0, ring:15 - ring, 14 - ring] = 1
    spiral[0, ring + 1, ring] = 0
spiral[1, 7, :] = 1
add_label("spiral", spiral)
for number, density in enumerate((0.1, 0.3116, 0.5, 0.7)):
    add_label(f"random_{number}", rng.random((12, 17, 19)) < density)
for shape in ((1, 1, 1), (1, 1, 40), (1, 40, 1), (40, 1, 1), (1, 9, 8), (9, 8, 1), (8, 1, 9)):
    add_label("thin_" + "_".join(map(str, shape)), rng.random(shape) < 0.6)
for shape in ((0, 3, 3), (3, 0, 3), (3, 3, 0)):
    add_label("empty_" + "_".join(map(str, shape)), np.zeros(shape))
add_label("formula", (hashed(30 * 150 * 160, 7) % 100 < 33).reshape(30, 150, 160), formula=True)

# Labels that do not occur, given without max_label
gaps = np.zeros((3, 4, 5), dtype=np.int32)
gaps[0, 1, 2] = gaps[2, 3, 0] = 2
gaps[1, 0, 4] = 5
inputs["gaps"] = gaps
gap_bounds = record("gaps.bounds", bounds(ndimage.find_objects(gaps)))

# ------------------------------------------------------ connected_components

graph_cases: list[dict[str, Any]] = []


def add_graph(name: str, n: int, first: Any, second: Any) -> None:
    first = np.asarray(first, dtype=np.int64)
    second = np.asarray(second, dtype=np.int64)
    inputs[f"graph.{name}.first"] = first.astype(np.int32)
    inputs[f"graph.{name}.second"] = second.astype(np.int32)
    # As in layered_meshing.py: repeated edges are added up as uint8 and can wrap to 0.
    graph = sparse.csr_matrix((np.ones(len(first), dtype=np.uint8), (first, second)), shape=(n, n))
    count, labels = sparse.csgraph.connected_components(graph, directed=False, return_labels=True)
    graph_cases.append({
        "name": name, "n": n, "count": int(count), "labels": record(f"graph.{name}.labels", labels),
    })


add_graph("no_edges", 6, [], [])
add_graph("one_vertex", 1, [0], [0])
add_graph("self_loops", 5, [0, 2, 2, 4], [0, 2, 2, 3])
add_graph("directions", 8, [7, 1, 5, 3, 3], [0, 6, 1, 4, 2])
for times in (2, 255, 256, 257, 512):
    add_graph(f"repeated_{times}", 4, [3] * times, [1] * times)
add_graph("repeated_both_ways", 4, [3] * 256 + [1] * 256, [1] * 256 + [3] * 256)
add_graph("chain_up", 300, np.arange(299), np.arange(1, 300))
add_graph("chain_down", 300, np.arange(1, 300)[::-1], np.arange(299)[::-1])
order = rng.permutation(300)
add_graph("chain_shuffled", 300, order[:-1], order[1:])
for n, edges in ((50, 20), (1000, 400), (1000, 900), (5000, 2600), (5000, 9000)):
    add_graph(f"random_{n}_{edges}", n, rng.integers(0, n, edges), rng.integers(0, n, edges))

# --------------------------------------------------------------------- cdist

cdist_cases: list[dict[str, Any]] = []


def add_cdist(name: str, a: np.ndarray, b: np.ndarray) -> None:
    inputs[f"cdist.{name}.a"] = a
    inputs[f"cdist.{name}.b"] = b
    cdist_cases.append({"name": name, "d": record(f"cdist.{name}.d", cdist(a, b, metric="euclidean"))})


for rows, columns in ((1, 1), (3, 4), (5, 7), (60, 203)):  # SciPy handles four columns at a time
    add_cdist(f"f64_{rows}_{columns}", rng.uniform(-100, 100, (rows, 3)), rng.uniform(-100, 100, (columns, 3)))
add_cdist("u8", rng.integers(0, 256, (20, 3), dtype=np.uint8).astype(np.float64),
          rng.integers(0, 256, (90, 3), dtype=np.uint8).astype(np.float64))
add_cdist("f32", rng.uniform(0, 255, (20, 3)).astype(np.float32).astype(np.float64),
          rng.uniform(0, 255, (90, 3)).astype(np.float32).astype(np.float64))
add_cdist("no_rows", np.zeros((0, 3)), np.ones((4, 3)))
add_cdist("no_columns", np.ones((4, 3)), np.zeros((0, 3)))
special = np.array([[0, 0, 0], [np.nan, 1, 2], [np.inf, 1, 2], [-np.inf, 1, 2], [1, -0.0, 2]])
add_cdist("nan_inf", special, special)

# ------------------------------------------------- distance_transform_edt

edt_cases: list[dict[str, Any]] = []


def add_edt(name: str, seeds: np.ndarray) -> None:
    seeds = np.asarray(seeds, dtype=bool)
    inputs["edt." + name] = seeds
    # As in vector_glb_preview.py
    nearest = ndimage.distance_transform_edt(~seeds, return_distances=False, return_indices=True)
    edt_cases.append({"name": name, "shape": list(seeds.shape), "indices": record(f"edt.{name}.indices", nearest)})


yy, xx = np.indices((20, 23))
add_edt("one", (yy == 4) & (xx == 17))
add_edt("corners", ((yy == 0) | (yy == 19)) & ((xx == 0) | (xx == 22)))
add_edt("ties", (yy % 4 == 1) & (xx % 4 == 2))
add_edt("ring", np.hypot(yy - 10, xx - 11).round() == 8)
add_edt("all", np.ones((6, 7)))
add_edt("no_seeds", np.zeros((6, 7)))
for number, density in enumerate((0.005, 0.05, 0.4)):
    add_edt(f"random_{number}", rng.random((61, 83)) < density)
add_edt("one_row", rng.random((1, 40)) < 0.15)
add_edt("one_column", rng.random((40, 1)) < 0.15)

save_npz(OUT / "inputs.npz", **inputs)
save_npz(OUT / "expected.npz", **expected)
save_json(OUT / "cases.json", {
    "label": label_cases, "gaps": gap_bounds, "graph": graph_cases, "cdist": cdist_cases, "edt": edt_cases,
})

# ------------------------------------------------------ cdist + argpartition

topk_arrays: dict[str, np.ndarray] = {}
topk_cases: list[dict[str, Any]] = []


def add_topk(name: str, targets: np.ndarray, candidates: np.ndarray, ks: list[int]) -> None:
    topk_arrays[name + ".targets"] = targets
    topk_arrays[name + ".candidates"] = candidates
    for k in ks:
        index, distance = _top_k_candidate_rows_blockwise(target_lab=targets, candidate_lab=candidates, top_k=k)
        topk_cases.append({
            "name": name, "k": k, "shape": list(index.shape),
            "i": array_digest(index.astype(np.int32)), "d": array_digest(distance),
        })


def lab(n: int) -> np.ndarray:
    rgb = rng.integers(0, 256, (1, n, 3), dtype=np.uint8)
    return cv2.cvtColor((rgb / np.float32(255)).astype(np.float32), cv2.COLOR_RGB2LAB).reshape(-1, 3)


add_topk("lab", lab(24), lab(1500), [1, 8, 64, 1499, 1500, 1600])
add_topk("integers", rng.integers(0, 20, (24, 3)).astype(np.float64),
         rng.integers(0, 20, (1200, 3)).astype(np.float64), [1, 8, 64, 600])
bases = rng.uniform(0.1, 3, (60, 3))
orders = ([0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0])
near = np.concatenate([sign * bases[:, order] for sign in (1, -1) for order in orders])
add_topk("near_ties", np.array([[0.0, 0.0, 0.0], [0.1, 0.1, 0.1]]), near, [1, 8, 64, 300])
add_topk("near_ties_shifted", np.full((1, 3), 50.3), near + 50.3, [1, 8, 64, 300])

save_npz(OUT / "topk.npz", **topk_arrays)
save_json(OUT / "topk.json", topk_cases)
write_manifest(OUT, source="Synthetic data; results from SciPy 1.18.1 (macOS arm64 wheel)", license="AGPL-3.0-only")
