# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for S06 (voxels) and S07 (raster meshes): tests/fixtures/rastermesh/.

Every input is made here from constants and seeded noise; there is no text, font or user data.
Each group records single functions with their own inputs. Arrays are written as
{"array": key, "dtype", "shape", "sha256"}; large outputs only have the digest.

    tools/oracle/run.sh python tools/oracle/gen_rastermesh.py            write the fixtures
    tools/oracle/run.sh python tools/oracle/gen_rastermesh.py --check    compare without writing
Before anything is written, all meshes are also built with the equal segment keys in a random
order, and the output must not change ("tie_order" in mesh.json).

layered_meshing.ts and wireframe_extractor.ts still port upstream ec3df716, so four groups are only written
with that version: "kernels" (functions that e31d78c8 moved to Rust), "mesh", "validation" and "images". With
e31d78c8, "--check --only meshes" gives the same meshes, except that a grid of 24898 cells is no longer too large;
"validation" no longer fails for meshes without export parts, and the wire of "images" is a new design.
"""
from __future__ import annotations

import argparse
import itertools
import json
import os
import sys
from collections.abc import Iterator
from io import BytesIO
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any
from unittest import mock

from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

import cv2
import numpy as np
import shapely
from PIL import Image

from config import LUTMetadata, ModelingMode
from core import layered_meshing as lm
from core import layered_z, mesh_generators as mg, print_layers
from core import cloisonne
from core.pipeline.pipeline_utils import load_piece_boundary
from core.heightmap_loader import HeightmapLoader
from core.mesh_export_parts import get_mesh_export_part_ranges, mesh_export_parts_are_conditional
from core.pipeline import s06_voxel_building as s06, s07_mesh_generation as s07, s08_auxiliary_meshes as s08
from core.pipeline.processing_ops.wireframe_extractor import extract_wireframe_mask

OUT = FIXTURES / "rastermesh"
HAS_PYTHON_KERNELS = hasattr(lm, "_rank_packed_keys")
KEEP = 600  # output elements stored in full, so a failing test can show the difference


class Group:
    def __init__(self, name: str) -> None:
        self.name, self.arrays, self.index = name, {}, {}

    def put(self, value, keep: bool = True):
        if isinstance(value, np.ndarray):
            digest = array_digest(value)
            entry = {"dtype": value.dtype.name, "shape": list(value.shape), "sha256": digest}
            if keep or value.size <= KEEP:
                self.arrays.setdefault(digest[:16], np.array(value))
                entry["array"] = digest[:16]
            return entry
        if isinstance(value, np.generic):
            return self.put(value.item())
        if isinstance(value, float) and not np.isfinite(value):
            return {"float": str(value)}
        if isinstance(value, int) and not isinstance(value, bool) and abs(value) > 2**53 - 1:
            return {"int": str(value)}
        if isinstance(value, dict):
            return {str(k): self.put(v, keep) for k, v in value.items()}
        if isinstance(value, (list, tuple)):
            return [self.put(v, keep) for v in value]
        if value is None or isinstance(value, (str, bool, int, float)):
            return value
        raise TypeError(type(value).__name__)

    def out(self, value):
        return self.put(value, keep=False)

    def call(self, function, *args, **kwargs):
        """The result, or the error of the call."""
        try:
            return {"result": self.out(function(*args, **kwargs))}
        except Exception as error:  # noqa: BLE001 - every error is part of the reference
            return {"error": type(error).__name__, "message": str(error)}


def rng(seed: int) -> np.random.Generator:
    return np.random.default_rng(seed)


# ---------------------------------------------------------------- kernels

def kernels() -> Group:
    g = Group("kernels")
    exhaustive = np.array(list(itertools.product((False, True), repeat=9)), dtype=bool).reshape(-1, 3, 3)
    masks = [np.zeros((0, 4), bool), np.zeros((4, 0), bool), np.ones((1, 1), bool), np.ones((17, 23), bool),
             np.indices((12, 15)).sum(axis=0) % 2 == 0, np.zeros((5, 5), bool), np.ones((1, 70), bool)]
    ring = np.ones((9, 9), bool)
    ring[2:7, 2:7] = False
    ring[4, 4] = True
    masks.append(ring)
    for seed, density in enumerate((0.05, 0.3, 0.5, 0.7, 0.95)):
        r = rng(seed)
        masks.append(r.random((int(r.integers(5, 40)), int(r.integers(5, 40)))) < density)
    masks += [np.array([[0, 2, -1], [0.0, np.nan, 0.5]]), np.asfortranarray(masks[-1])]
    rects = [lm.merge_boolean_rectangles(m) for m in exhaustive]
    for m in (*exhaustive, *masks[2:]):
        fallback = np.asarray(lm._greedy_rectangles_python(np.asarray(m, dtype=bool)), dtype=np.int32).reshape(-1, 4)
        assert np.array_equal(fallback, lm.merge_boolean_rectangles(m))
    g.index["rectangles"] = {
        "exhaustive": {"masks": g.put(exhaustive), "counts": g.put(np.array([len(r) for r in rects], dtype=np.int64)),
                       "rectangles": g.put(np.concatenate(rects))},
        "masks": [{"mask": g.put(np.ascontiguousarray(m)), **g.call(lm.merge_boolean_rectangles, m)} for m in masks],
        "errors": [g.call(lm.merge_boolean_rectangles, np.zeros((2,) * n, bool)) for n in (1, 3)],
    }

    def split(first, second):
        first, second = np.asarray(first, np.int32).reshape(-1, 3), np.asarray(second, np.int32).reshape(-1, 3)
        axis = np.argmax(first != second, axis=1).astype(np.int32)
        return {"first": g.put(first), "second": g.put(second), "axis": g.put(axis),
                **g.call(lm._split_patch_edges, first, second, axis)}

    cases = [split([[0, 0, 0], [5, 0, 0], [2, 0, 0]], [[5, 0, 0], [0, 0, 0], [3, 0, 0]]),
             split([[-3, 4, 7]], [[-3, -2, 7]]), split([[1, 1, 1], [0, 0, 0]], [[1, 1, 1], [0, 0, 2]]), split([], [])]
    for seed in range(12):
        r = rng(100 + seed)
        n = int(r.integers(1, 80))
        first = r.integers(-4, 6, (n, 3))
        second = first.copy()
        axis = r.integers(0, 3, n)
        second[np.arange(n), axis] += r.integers(1, 9, n) * r.choice([-1, 1], n)
        cases.append(split(first, second))
    for seed in range(6):
        r = rng(200 + seed)
        box = r.random(tuple(r.integers(1, 7, 3))) < 0.6
        box[0, 0, 0] = True
        patches, _ = lm._component_patches(box, shell_id=1, origin=(3, 1, 2))
        cases.append(split(patches.corners.reshape(-1, 3), np.roll(patches.corners, -1, axis=1).reshape(-1, 3)))
    g.index["split"] = cases

    g.index["rings"] = [{"counts": list(c), **g.call(lm._rectangle_ring_triangle_offsets, np.array(c))}
                        for c in [*itertools.product((1, 2, 3), repeat=4), (16, 16, 16, 16), (17, 16, 16, 16),
                                  (40, 1, 2, 30), (0, 1, 1, 1), (1, -2, 1, 1), (1, 1, 1)]]

    key_cases = []
    limit = 49796  # largest base with 3 * base**4 < 2**64
    for base in (3, 10, 7401, 7402, 7403, 11585, limit, limit + 1, 0, -1):
        r = rng(abs(base))
        high = max(base, 1)
        fields = [r.integers(0, 3, 24)] + [r.integers(0, high, 24) for _ in range(4)]
        for field in fields[1:]:
            field[0], field[1] = 0, high - 1
        fields[0][1] = 2
        fields = [f.astype(np.int32) for f in fields]
        key_cases.append({"base": base, "fields": g.put(np.array(fields)),
                          **g.call(lm._pack_grid_key, tuple(fields), coordinate_base=base)})
    for bad in (-1, 10):
        fields = np.zeros((5, 2), np.int32)
        fields[3, 1] = bad
        key_cases.append({"base": 10, "fields": g.put(fields), **g.call(lm._pack_grid_key, tuple(fields), coordinate_base=10)})
    g.index["keys"] = key_cases
    ranks = []
    for seed, n in enumerate((1, 2, 16, 17, 100, 1000)):
        r = rng(300 + seed)
        for keys in (r.integers(0, max(1, n // 3), n).astype(np.uint64),
                     r.integers(2**63, 2**63 + max(1, n // 3), n, dtype=np.uint64)):
            ranks.append({"keys": g.put(keys), **g.call(lm._rank_packed_keys, keys)})
    g.index["ranks"] = ranks
    # The types and overflow of the integer reductions that upstream uses.
    def reduction(value):
        return {"dtype": value.dtype.name, "values": [str(v) for v in np.atleast_1d(value).tolist()]}

    ones, top = np.array([1, 0, 1, 1], np.int32), np.full(3, 2**31 - 1, np.int32)
    starts = np.array([0, 1, 3], np.int64)
    with np.errstate(over="ignore"):
        g.index["reductions"] = {
            "reduceat_int32": reduction(np.add.reduceat(ones, starts)),
            "reduceat_int32_large": reduction(np.add.reduceat(top, np.array([0, 2]))),
            "reduceat_int32_plus_int32": reduction(ones[:3] + np.add.reduceat(ones, starts)),
            "sum_int32_large": reduction(top.sum()),
            "sum_int32_axis": reduction(np.stack([top, top]).sum(axis=1)),
            "prod_int64": reduction(np.prod(np.array([[2**21, 2**21, 2**20], [2**21, 2**21, 2**21], [2**32, 2**31, 3]]), axis=1)),
            "cumsum_bool_uint32": reduction(np.cumsum(np.ones(3, bool), dtype=np.uint32) - np.uint32(1)),
            "bincount_uint32": reduction(np.bincount(np.array([0, 2, 2], np.uint32))),
        }
    # Equal segment keys: the order of two or four equal keys must not matter (see meshes()).
    g.index["key_bounds"] = [
        {"base": base, "largest": str(2 * base**4 + (base - 1) * (base**3 + base**2 + base + 1)), "guard": str(3 * base**4)}
        for base in (3, 7402, 7403, limit, limit + 1)]

    r = rng(5)
    stack = r.integers(-1, 3, (4, 5, 6))
    stack[2] = stack[1]
    stack[0] = -1
    runs = np.repeat(stack, [1, 2, 3, 1], axis=0)
    g.index["layer_groups"] = [
        {"volume": g.put(v), "material": m, **g.call(lm.group_identical_material_layers, v, m)}
        for v, m in ((runs, 0), (runs, 1), (runs, -1), (runs, 9), (np.zeros((0, 2, 2), int), 0), (np.zeros((2, 2), int), 0))]

    contacts = []
    for seed in range(10):
        r = rng(400 + seed)
        selected = r.random(tuple(r.integers(1, 7, 3))) < r.uniform(0.2, 0.6)
        labels, _ = lm.ndimage.label(selected, structure=lm.ndimage.generate_binary_structure(3, 1))
        for widths in (None, np.ones(len(selected), np.int64), r.integers(1, 9, len(selected)),
                       np.full(len(selected), 2**55 + 1)):
            entry = {"selected": g.put(selected), "widths": g.put(widths),
                     "contacts": g.call(lm._count_source_contacts, selected, labels, widths)}
            if widths is not None:
                entry["exposed"] = g.call(lm._weighted_exposed_face_count, selected, widths)
            contacts.append(entry)
    g.index["contacts"] = contacts
    return g


# ---------------------------------------------------------------- layer boundaries and heights

def layers() -> Group:
    g = Group("layers")
    maximum = np.iinfo(np.int64).max // 2
    edges = [
        (np.array([0, 1, 5]), 2), (np.array([0.0, 2.0, 3.0]), 2), (np.array([0, 1, 2], np.uint8), 2),
        (np.array([0, 2**53 + 1, maximum]), 2), (np.array([0, maximum + 1]), 1), (np.array([0, 2**63], np.uint64), 1),
        (np.array([0, 1, 1]), 2), (np.array([0, 3, 2]), 2), (np.array([1, 2]), 1), (np.array([0, -1]), 1),
        (np.array([0, 1.5]), 1), (np.array([0, np.nan]), 1), (np.array([0, np.inf]), 1), (np.array([0, 1, 2]), 1),
        (np.array([0]), 0), (np.array([], float), 0), (np.array([False, True]), 1), (np.array([0.0, 2.0**62]), 1),
        (np.array([-0.0, 1.0]), 1), (np.array([0, 1], np.float32), 1),
    ]
    g.index["edges"] = [{"edges": g.put(e), "planes": n, **g.call(layered_z.validate_layer_z_edges, e, n)} for e, n in edges]
    schedule = np.array([0, 1, 4, 2**24, 2**53 + 1, maximum])
    positions = [np.arange(11), np.array([-1]), np.array([11]), np.array([], np.int64)]
    g.index["doubled"] = [{"positions": g.put(p), "edges": g.put(schedule),
                           **g.call(layered_z.map_doubled_layer_z, p, schedule)} for p in positions]
    heights = [None, 0.1, 0, -1, 1, "0.12", " 0.2 ", "x", "", "1_0", "nan", "inf", True, False,
               float("nan"), float("inf"), 1e-12, [], {}]
    g.index["layer_height"] = [
        {"ctx": g.put(ctx), **g.call(print_layers.resolve_layer_height_mm, ctx)}
        for ctx in [{}, *({"layer_height_mm": h} for h in heights),
                    *({"layer_height_mm": h, "material_source": "material_archive", "material_layer_height_mm": 0.06}
                      for h in (None, 0.1, "x", 0)),
                    {"material_source": "lut", "material_layer_height_mm": 0.06},
                    {"material_source": "material_archive", "material_layer_height_mm": "bad"}]]
    g.index["coating_height"] = [{"value": g.put(v), **g.call(print_layers.resolve_coating_height_mm, v)}
                                 for v in [*heights, 0.04, 0.05, 0.0499999, 0.07, 0.09, 0.11, 0.1199, 0.12, 0.13, 0.03]]
    return g


# ---------------------------------------------------------------- surfaces

def ring_volume() -> np.ndarray:
    v = np.full((3, 9, 11), -1, np.int16)
    v[:, 1:8, 1:10] = 1
    v[:, 3:6, 3:8] = -1
    v[1, 4, 4:7] = 1  # island inside the hole
    v[1, 2, 2] = 2  # closed cavity filled with another material
    return v


def surfaces() -> list[tuple[str, np.ndarray, dict]]:
    cases: list[tuple[str, np.ndarray, dict]] = []

    def add(name, volume, material=1, height=None, **extra):
        cases.append((name, np.asarray(volume), {"material_id": material, "height_px": height, **extra}))

    ring = ring_volume()
    for material in (-1, 1, 2, 5):
        add(f"ring_{material}", ring, material)
    add("ring_z", ring, 1, z_edges=np.array([0, 2, 3, 40]))
    checker = np.indices((6, 7, 8)).sum(axis=0) % 2
    add("checker_3d", checker, 0)
    add("checker_3d_z", checker, 1, z_edges=np.array([0, 1, 4, 5, 9, 10, 100]))
    add("checker_2d", np.indices((1, 16, 16)).sum(axis=0) % 2)
    add("edge_contact", [[[1, 0], [0, 1]]])
    add("point_contact", np.array([[[1, 0], [0, 0]], [[0, 0], [0, 1]]]))
    # A large surface that needs the contact normalization (from upstream's own topology tests).
    y, x = np.indices((24, 24))
    relief = np.full((2, 24, 24), -1, np.int16)
    relief[0] = np.where((x + y) % 2 == 0, 1, -1)
    relief[1] = np.where(y % 2 == 0, 1, -1)
    add("relief_contacts", relief)
    spiral = np.zeros((1, 11, 11), int)
    top, left, bottom, right = 0, 0, 11, 11
    while top < bottom and left < right:
        spiral[0, top, left:right] = spiral[0, top:bottom, right - 1] = 1
        spiral[0, bottom - 1, left:right] = 1
        top, right, bottom, left = top + 2, right - 2, bottom - 2, left + 2
        if top < bottom:
            spiral[0, top:bottom, left - 1 if left else 0] = 1
    add("spiral", spiral)
    letters = np.zeros((2, 40, 40), np.int8)
    for row, column in itertools.product(range(0, 40, 5), range(0, 40, 5)):
        letters[:, row:row + 3, column] = 1
        letters[0, row, column:column + (3 if (row + column) % 10 else 4)] = 1
    add("templates", letters)
    add("templates_z", letters, 1, z_edges=np.array([0, 7, 9]))
    add("layers_30", np.repeat(rng(1).integers(-3, 4, (30, 1, 1)), 6, axis=1) * np.ones((1, 1, 5), int), 0)
    for material in (-3, -2, -1, 0, 7):
        add(f"layers_labels_{material}", rng(2).choice([-3, -2, -1, 0, 7], (8, 9, 10)), material)
    noise = rng(3).integers(0, 8, (5, 48, 64))
    noise[:, 8:30, 10:50] = 3
    add("noise_8_materials", noise.astype(np.int8), 3)
    add("noise_8_materials_z", noise, 3, z_edges=np.array([0, 1, 2, 3, 4, 19]))
    add("half_dense", rng(4).random((6, 30, 30)) < 0.5, True)
    add("dense", rng(5).random((6, 30, 30)) < 0.9, True)
    add("one_voxel", [[[1]]])
    add("filled", np.ones((3, 4, 5), int))

    # Types. The comparison follows NumPy, so a bool volume matches True and 1.
    base = rng(6).integers(0, 3, (3, 5, 6))
    for dtype in ("int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64", "float32", "float64"):
        add(f"dtype_{dtype}", base.astype(dtype))
    add("dtype_bool_one", base == 1, 1)
    add("material_true_int", base, True)
    add("material_float", base, 1.5)
    special = base.astype(float)
    special[0] = np.nan
    special[1, 0, 0] = -0.0
    add("float_nan", special, float("nan"))
    add("float_negative_zero", special, 0)
    wide = np.where(base == 1, 2**53 + 1, 2**53).astype(np.int64)
    add("int64_exact", wide, 2**53 + 1)
    add("int64_next", wide, 2**53)
    add("uint64_exact", np.where(base == 1, np.uint64(2**64 - 1), np.uint64(2**64 - 2)), 2**64 - 1)
    # Memory layouts: the result depends only on the values.
    add("fortran", np.asfortranarray(base))
    add("reversed_rows", base[:, ::-1, :])
    add("broadcast", np.broadcast_to(ring[1] == 1, (4, 9, 11)), True)

    # Empty input and errors.
    for shape in ((0, 3, 4), (3, 0, 4), (3, 4, 0)):
        add(f"empty_{'x'.join(map(str, shape))}", np.zeros(shape, int), 0)
    add("missing", base, 9)
    add("empty_bad_edges", np.zeros((0, 3, 4), int), 0, z_edges=np.array([1]))
    add("missing_bad_edges", base, 9, z_edges=np.array([0, 1, 1, 2]))
    for ndim in (2, 4):
        add(f"ndim_{ndim}", np.ones((2,) * ndim, int), 1, 4)
    for name, edges in {"zero": [0, 0], "order": [0, 2, 1, 3], "float": [0, 1, 2.5, 3], "nan": [0, 1, np.nan, 3],
                        "start": [1, 2, 3, 4]}.items():
        add(f"edges_{name}", base, 1, z_edges=np.array(edges))
    for name, height in {"low": 4, "fraction": 5.5, "float": 5.0, "nan": float("nan"), "inf": float("inf"),
                         "negative": -1}.items():
        add(f"height_{name}", base, 1, height)

    # Large coordinates with small volumes.
    notch = np.array([[[1, 1], [1, 0]]])
    for name, height in {"below": 2**23, "at": 2**23 + 1, "collide": 2**24 + 1, "int32": 2**30 - 1,
                         "int64": 2**30, "wide": 2**31, "2**32": 2**32, "2**40": 2**40}.items():
        add(f"world_{name}", notch, 1, height)
        add(f"world_cuboid_{name}", np.ones((1, 2, 2), int), 1, height)
        add(f"world_single_{name}", np.array([[[1, 0, 1], [0, 0, 0]]]), 1, height)
    pair = np.zeros((1, 2, 5), int)
    pair[0, 0, 0:2] = pair[0, 1, 0] = pair[0, 0, 3:5] = pair[0, 1, 3] = 1
    add("world_template", pair, 1, 2**24 + 2)
    for name, edges in {"2**23": [0, 2**23, 2**23 + 4], "2**24": [0, 2**24, 2**24 + 1], "2**53": [0, 2**53 + 1, 2**54 + 3],
                        "max": [0, 5, 2**62 - 1], "collide": [0, 2**60, 2**60 + 1]}.items():
        add(f"z_{name}", np.ones((2, 1, 2), int) * [[[1, 1]], [[1, 0]]], 1, z_edges=np.array(edges))
        add(f"z_cuboids_{name}", np.array([[[1, 0]], [[0, 1]]]), 1, z_edges=np.array(edges))
    for length in (3701, 24897, 24898):
        strip = np.ones((1, 2, length), np.int8)
        strip[0, 1, 5::7] = 0
        add(f"strip_{length}", strip)
    straight = np.ones((1, 1, 24898), np.int8)
    add("long_cuboid", straight)
    # Just below and above the signature limit of 8 MiB voxels per box: two equal shapes are
    # one template, or two single components.
    return cases


def signature_limit_cases() -> list[tuple[str, np.ndarray, dict]]:
    result = []
    for name, width in (("at", 4096), ("over", 4097)):
        volume = np.zeros((1, 4098, width), np.int8)
        for top in (0, 2050):
            volume[0, top, :] = 1
            volume[0, top:top + 2048, 0] = 1
        result.append((f"signature_{name}", volume, {"material_id": 1, "height_px": 4098}))
    return result


def mesh_entry(g: Group, mesh, keep: bool = False) -> dict | None:
    if mesh is None:
        return None
    ranges = get_mesh_export_part_ranges(mesh)
    return {
        "vertices": g.put(np.asarray(mesh.vertices), keep), "faces": g.out(np.asarray(mesh.faces)),
        "metadata": g.out({k: v for k, v in mesh.metadata.items()}),
        "ranges": g.out(np.array([[r.vertex_start, r.vertex_stop, r.face_start, r.face_stop] for r in ranges], np.int64)),
        "conditional": mesh_export_parts_are_conditional(mesh),
    }


def build(g: Group, volume, kwargs) -> dict:
    try:
        return {"mesh": mesh_entry(g, lm.build_labeled_surface_mesh(volume, **kwargs))}
    except Exception as error:  # noqa: BLE001
        return {"error": type(error).__name__, "message": str(error)}


def with_height(volume, kwargs):
    height = kwargs["height_px"]
    return {**kwargs, "height_px": volume.shape[1] if height is None else height}


def shuffled_ranks(seed: int):
    """_rank_packed_keys with the positions of equal keys in a random order."""
    original, random = lm._rank_packed_keys, rng(seed)

    def ranks(keys):
        unique, inverse, counts, order = original(keys)
        order = np.lexsort((random.random(len(keys)), keys))
        return unique, inverse, counts, order
    return mock.patch.object(lm, "_rank_packed_keys", ranks)


def tie_groups() -> dict:
    """Every order of 2 and 4 equal keys in two small shapes, and whether the mesh changed."""
    result = {}
    two = np.array([[[1, 1], [1, 0]]])  # an L: every segment has two equal keys
    # A face-connected ring around one diagonal edge: that edge has four equal keys.
    four = np.array([[[1, 0], [0, 1]], [[1, 1], [0, 1]]])
    for name, volume in (("two", two), ("four", four)):
        original = lm._rank_packed_keys
        sizes = []

        def spy(keys):
            ranked = original(keys)
            sizes.append(np.unique(ranked[2]).tolist())
            return ranked
        with mock.patch.object(lm, "_rank_packed_keys", spy):
            reference = build(Group("scratch"), volume, {"material_id": 1, "height_px": 2})
        group_size = max(sizes[-1])
        changed = 0
        for order in itertools.permutations(range(group_size)):
            def permuted(keys, order=order):
                unique, inverse, counts, ranked = original(keys)
                starts = np.concatenate(([0], np.cumsum(counts)[:-1]))
                ranked = np.lexsort((np.arange(len(keys)), keys))
                for start, count in zip(starts, counts):
                    if count == group_size:
                        ranked[start:start + count] = ranked[start:start + count][list(order)]
                return unique, inverse, counts, ranked
            with mock.patch.object(lm, "_rank_packed_keys", permuted):
                changed += build(Group("scratch"), volume, {"material_id": 1, "height_px": 2}) != reference
        result[name] = {"volume": volume.tolist(), "group_sizes": sizes, "orders": int(np.prod(range(1, group_size + 1))),
                        "changed": changed, "failed": "error" in reference}
        assert changed == 0 and "error" not in reference and group_size == {"two": 2, "four": 4}[name], result
    return result


def meshes() -> Group:
    g = Group("mesh")
    g.index["cases"], checked = {}, 0

    def record(name, volume, kwargs, store=True):
        nonlocal checked
        kwargs = with_height(volume, kwargs)
        result = build(g, volume, kwargs)
        scratch = Group("scratch")
        for seed in range(3 if HAS_PYTHON_KERNELS else 0):
            with shuffled_ranks(seed):
                assert build(scratch, volume, kwargs) == result, name
            checked += 1
        if store:
            g.index["cases"][name] = {"volume": g.put(np.ascontiguousarray(volume)), **g.put(kwargs), **result}
        return kwargs, result

    for name, volume, kwargs in surfaces():
        record(name, volume, kwargs)
    # The test makes these two volumes itself; they are too large for a fixture.
    g.index["signature"] = {}
    for name, volume, kwargs in signature_limit_cases():
        kwargs, result = record(name, volume, kwargs, store=False)
        g.index["signature"][name] = {"shape": list(volume.shape), "sha256": array_digest(volume), **kwargs, **result}

    # All 2x2x2 volumes, and small random ones.
    def many(volumes):
        stacked = np.array(volumes)
        rows = []
        for volume in stacked:
            kwargs, result = record("", volume, {"material_id": 1, "height_px": None}, store=False)
            mesh = result["mesh"]
            rows.append(None if mesh is None else [mesh["vertices"]["sha256"], mesh["faces"]["sha256"],
                                                   mesh["ranges"]["sha256"], mesh["metadata"]["layered_mesh_stats"]])
        return {"volumes": g.put(stacked), "results": rows}
    g.index["all_2x2x2"] = many([np.array(bits, np.int8).reshape(2, 2, 2) for bits in itertools.product((0, 1), repeat=8)])
    g.index["random_3x4x4"] = many([(rng(1000 + i).random((3, 4, 4)) < 0.3 + 0.1 * (i % 6)).astype(np.int8) for i in range(240)])
    g.index["tie_order"] = (
        {"shuffled_builds": checked, "changed": 0, "groups": tie_groups()} if HAS_PYTHON_KERNELS
        else json.loads((OUT / "mesh.json").read_text(encoding="utf-8"))["tie_order"])
    return g


# ---------------------------------------------------------------- S06

def s06_inputs(seed=0, layers=5, dtype=np.int64, shape=(20, 24), materials=4):
    r = rng(seed)
    height, width = shape
    material = r.integers(0, materials, (height, width, layers)).astype(dtype)
    y, x = np.indices(shape)
    solid = (x - width / 2 + 0.5) ** 2 / (width / 2) ** 2 + (y - height / 2 + 0.5) ** 2 / (height / 2) ** 2 <= 1
    solid[height // 3: height // 2, width // 3: width // 2] = False
    material[~solid] = -1
    palette = np.array([[255, 0, 0], [17, 34, 51], [0, 0, 255], [250, 251, 252]], np.uint8)
    return {"material_matrix": material, "mask_solid": solid, "matched_rgb": palette[r.integers(0, 4, shape)],
            "pixel_scale": 0.1, "spacer_thick": 1.2, "structure_mode": "双面", "backing_color_id": 0, "color_mode": "4-Color (RYBW)"}


ROUND = {"shape": "round", "diameter_mm": 0.8, "thickness_mm": 0.3, "center_x_mm": 0.1, "center_y_mm": -0.3}
RECT = {"shape": "rect", "width_mm": 0.7, "height_mm": 0.5, "thickness_mm": 0.5, "center_x_mm": -0.4, "center_y_mm": 0.2}
RELIEF = {"enable_relief": True, "color_height_map": {"#ff0000": 2.0, "112233": 1.0, "#0000FF": 0.3}}


def s06_cases() -> dict[str, dict]:
    base = s06_inputs()
    hole = base["mask_solid"].copy()
    hole[:4] = True
    backing = np.zeros_like(hole)
    backing[2:18, 2:22] = True
    cases: dict[str, dict] = {}

    def add(name, values=base, **changes):
        cases[name] = {**values, **changes}

    for mode in ("双面", "单面", "Double-sided", "Single-sided", "", None):
        if mode is not None:
            add(f"structure_{mode or 'empty'}", structure_mode=mode)
    palette = {"slot_names": ["White", "Red", "Yellow", "Blue"], "preview_colors": {i: [10 * i, 20, 30, 255] for i in range(4)}}
    for name, extra in {
        "plain": {}, "double": {"structure_mode": "双面"}, "backing_mask": {"backing_mask": backing},
        "separate": {"backing_color_id": -2}, "coating": {"enable_coating": True}, "modifier_off": {"enable_base_layer_height_modifier": False},
        "magnet": {"enable_fridge_magnet": True, "fridge_magnets": [ROUND, RECT], "spacer_thick": 0.4},
        "free": {"free_color_set": ["#FF0000", "112233", "#123456"]}, "free_none": {"free_color_set": ["#123456"]},
        "free_bad": {"free_color_set": ["#12345"]}, "relief": RELIEF, "five": {"color_mode": "5-Color Extended"},
    }.items():
        add(f"face_up_{name}", **{"structure_mode": "单面", "face_orientation": "up", **palette, **extra})
        add(f"face_down_{name}", **{"structure_mode": "单面", "face_orientation": "down", **palette, **extra})
    add("magnet_separate", enable_fridge_magnet=True, fridge_magnets=[ROUND, RECT], backing_color_id=-2)
    add("magnet_double", enable_fridge_magnet=True, fridge_magnets=[ROUND])
    for thickness in (0.2, 0.41, 0.8, 1.0, 1.01):
        for layer in (0.08, 0.1, 0.06):
            add(f"magnet_depth_{thickness}_{layer}", enable_fridge_magnet=True, layer_height_mm=layer, spacer_thick=0.5,
                fridge_magnets=[{**RECT, "thickness_mm": thickness}])
    for maximum in (None, 0.3):
        add(f"relief_archive_{maximum}", material_source="material_archive", relief_global_max_height=maximum, **RELIEF)
    add("relief_archive_backing", material_source="material_archive", backing_mask=backing, **RELIEF)
    add("relief_archive_five", material_source="material_archive", color_mode="5-Color Extended", **RELIEF)
    add("archive_five", material_source="material_archive", color_mode="5-Color Extended")
    add("cloisonne_five", enable_cloisonne=True, wire=hole, color_mode="5-Color Extended")
    for density in (0, 15):
        add(f"density_{density}", backing_infill_density_percent=density)
        add(f"density_{density}_relief", backing_infill_density_percent=density, **RELIEF)
    add("separate_project", backing_output="separate_project", backing_color_id=-2)
    for i, mode in enumerate(("4-Color", "4-Color (CMYW)", "5-Color Extended", "6-Color (CMYWGK 1296)", "6-Color (RYBWGK 1296)",
                              "8-Color Max", "BW (Black & White)", "Merged", "")):
        add(f"color_mode_{i}", s06_inputs(i, materials=8), color_mode=mode)
    for layers in (1, 5, 6, 10, 30):
        add(f"layers_{layers}", s06_inputs(layers, layers=layers))
        add(f"layers_{layers}_relief", s06_inputs(layers, layers=layers), **RELIEF)
    for dtype in ("int8", "int16", "int32", "int64", "uint8"):
        source = s06_inputs(3, dtype=np.int64)
        source["material_matrix"] = np.abs(source["material_matrix"]).astype(dtype)
        add(f"dtype_{dtype}", source)
        add(f"dtype_{dtype}_relief", source, **RELIEF)
    for backing_id in (-2, -129, 127, 128, 200, 255, 256, 32768, 65536, 2**31, 2**32, 2**40, -(2**31) - 1):
        add(f"backing_id_{backing_id}", s06_inputs(4, dtype=np.int8), backing_color_id=backing_id, structure_mode="单面")
    for backing_id in (40000, 70000):
        add(f"backing_id16_{backing_id}", s06_inputs(4, dtype=np.int16), backing_color_id=backing_id)
    for thick, layer in ((0.0, None), (0.2, 0.08), (1.2, 0.08), (0.1, 0.04), (0.12, 0.08), (0.3, 0.2), (25.0, 0.08), (0.42, 0.12),
                         (25.0, 1e-6)):
        for mode in ("双面", "单面"):
            add(f"thickness_{thick}_{layer}_{mode}", spacer_thick=thick, layer_height_mm=layer, structure_mode=mode)
    add("archive_height", material_source="material_archive", material_layer_height_mm=0.06)
    add("coating", enable_coating=True, coating_height_mm=0.09, structure_mode="单面")
    add("coating_default", enable_coating=True)
    add("modifier_off", enable_base_layer_height_modifier=False)
    for name, extra in (("flat", {}), ("five", {"color_mode": "5-Color Extended"}), ("relief", RELIEF),
                        ("wire", {"enable_cloisonne": True, "wire": backing})):
        add(f"backing_mask_{name}", backing_mask=backing, **extra)
        add(f"backing_mask_int_{name}", backing_mask=backing.astype(np.int32) * 3, **extra)
        add(f"backing_mask_bad_{name}", backing_mask=backing[:5], **extra)
        add(f"backing_separate_{name}", backing_color_id=-2, **extra)
        for m, magnets in enumerate(([], [ROUND], [RECT], [ROUND, RECT, {**ROUND, "center_x_mm": 0.6, "thickness_mm": 0.7}])):
            add(f"magnet_{name}_{m}", enable_fridge_magnet=True, fridge_magnets=magnets, **extra)
        add(f"magnet_{name}_thin", enable_fridge_magnet=True, fridge_magnets=[{**RECT, "thickness_mm": 3.0}],
            spacer_thick=0.4, **extra)
        add(f"empty_{name}", mask_solid=np.zeros_like(hole), **{**extra, **({"wire": hole} if "wire" in extra else {})})
    for name, magnet in {"unknown": {**ROUND, "shape": "star"}, "upper": {**ROUND, "shape": "ROUND"}, "none": {},
                         "zero_round": {**ROUND, "diameter_mm": 0}, "null_round": {**ROUND, "diameter_mm": None},
                         "negative": {**RECT, "width_mm": -1}, "zero_thick": {**ROUND, "thickness_mm": 0},
                         "outside": {**ROUND, "center_x_mm": 40}, "null_center": {**RECT, "center_x_mm": None},
                         "edge": {**ROUND, "diameter_mm": 1.4, "center_x_mm": 0.05, "center_y_mm": 0.05}}.items():
        add(f"magnet_shape_{name}", enable_fridge_magnet=True, fridge_magnets=[magnet], structure_mode="单面")
    add("magnet_disabled", enable_fridge_magnet=False, fridge_magnets=[ROUND])
    add("magnet_tiny_scale", enable_fridge_magnet=True, fridge_magnets=[ROUND], pixel_scale=0.0)
    for height, width in ((0, 0), (0, 5), (1, 1), (1, 40), (40, 1)):
        values = s06_inputs(7, shape=(1, 1))
        values["material_matrix"] = np.ones((height, width, 5), np.int64)
        values["mask_solid"] = np.ones((height, width), bool)
        values["matched_rgb"] = np.zeros((height, width, 3), np.uint8)
        add(f"size_{height}x{width}", values)
        add(f"size_{height}x{width}_relief", values, **RELIEF)

    identity = np.zeros((20, 24, 3), np.uint8)
    identity[:, :12] = (17, 34, 51)
    add("relief_identity", height_identity_rgb=identity, **RELIEF)
    add("relief_identity_bad", height_identity_rgb=identity[:3], **RELIEF)
    add("relief_five_disabled", color_mode="5-Color Extended", **RELIEF)
    add("relief_no_map", enable_relief=True)
    add("relief_empty_map", enable_relief=True, color_height_map={})
    add("relief_no_heightmap", enable_relief=True, height_mode="heightmap")
    add("relief_missing_heightmap", enable_relief=True, height_mode="heightmap", heightmap_path="<data>/missing.png",
        target_w=24, target_h=20)
    for name, heights in {"short": {"#abc": 1.0}, "empty": {"#": 1.0}, "letters": {"#gg0000": 1.0}, "spaces": {"#f f f ": 1.0},
                          "signs": {"#+1+2+3": 3.0}, "many_hashes": {"###112233": 2.0}, "repeat": {"112233": 1.0, "#112233": 2.0},
                          "case": {"#FF0000": 1.0, "#ff0000": 2.0}, "nan": {"#ff0000": float("nan")},
                          "inf": {"#ff0000": float("inf")}, "overflow": {"#ff0000": 1e39},
                          "negative": {"#ff0000": -5.0}, "underscore": {"#1_2233": 1.0}}.items():
        add(f"relief_map_{name}", enable_relief=True, color_height_map=heights)
    # Exact multiples of the layer height are sensitive to float32 and to the two kinds of rounding.
    for layer in (0.04, 0.06, 0.08, 0.1, 0.12, 0.2):
        heights = {"#ff0000": layer * 7, "#112233": layer * 13, "#0000ff": float(np.nextafter(layer * 9, 10))}
        for thick in (layer * 11, 0.0):
            add(f"relief_multiple_{layer}_{thick}", enable_relief=True, color_height_map=heights, layer_height_mm=layer,
                spacer_thick=thick)
        for maximum in (layer * 15, layer * 9.5, 0.0):
            add(f"relief_global_{layer}_{maximum}", enable_relief=True, color_height_map=heights, layer_height_mm=layer,
                relief_global_max_height=maximum)
    add("relief_global_nan", relief_global_max_height=float("nan"), **RELIEF)
    add("relief_global_inf", relief_global_max_height=float("inf"), **RELIEF)
    add("relief_spacer_nan", **{**RELIEF, "spacer_thick": float("nan"), "mask_solid": np.zeros_like(hole)})
    for name, values in (("bool", {"wire": hole}), ("height_0", {"wire": hole, "wire_height_mm": 0.0}),
                         ("height_1", {"wire": backing, "wire_height_mm": 1.0}), ("none", {"wire": np.zeros_like(hole)})):
        add(f"cloisonne_{name}", enable_cloisonne=True, **values)
    add("cloisonne_relief", enable_cloisonne=True, wire=hole, **RELIEF)
    for name, metadata in {"legacy": {"base_channel_idx": 2}, "package": {"base_channel_idx": 2, "source_kind": "predictive_package"},
                           "negative": {"base_channel_idx": -1, "source_kind": "model"}}.items():
        for backing_id in (0, -2):
            add(f"lut_{name}_{backing_id}", lut_metadata=metadata, backing_color_id=backing_id)
    return cases


S06_KEYS = ("error", "full_matrix", "voxel_z_edges", "backing_metadata", "total_layers", "heightmap_stats", "structure_mode",
            "spacer_thick", "layer_height_mm", "bambu_base_height_mm", "bambu_color_height_mm", "bambu_face_orientation",
            "enable_base_layer_height_modifier", "slot_names", "preview_colors", "free_colors_in_optical_stack")


def run_s06(values: dict) -> dict:
    ctx = {k: v.copy() if isinstance(v, np.ndarray) else v for k, v in values.items()}
    # The wire of a case, in place of the design of core/cloisonne.py, which the Web does not have yet.
    wire = ctx.pop("wire", None)
    if isinstance(ctx.get("heightmap_path"), str):
        ctx["heightmap_path"] = ctx["heightmap_path"].replace("<data>", str(DATA))
    if ctx.get("lut_metadata") is not None:
        spec = ctx["lut_metadata"]
        kind = spec.get("source_kind")
        metadata = LUTMetadata(extensions={"source_kind": kind} if kind else {})
        metadata.base_channel_idx = spec["base_channel_idx"]
        ctx["lut_metadata"] = metadata
    with mock.patch.object(cloisonne, "printable_silhouette", lambda mask, *_args: mask), \
            mock.patch.object(cloisonne, "source_guide", lambda *_args: None), \
            mock.patch.object(cloisonne, "build_design", lambda *_a, **_k: SimpleNamespace(wire_mask=lambda *_args: wire)):
        ctx = s06.run(ctx)
    ctx.pop("cloisonne_design", None)
    return ctx


def voxels() -> Group:
    g = Group("s06")
    g.index["cases"] = {}
    for name, values in s06_cases().items():
        try:
            ctx = run_s06(values)
            # The map copies are the same for most cases, so only their digests are kept.
            result = {"result": g.out({k: ctx[k] for k in S06_KEYS if k in ctx})}
        except Exception as error:  # noqa: BLE001
            result = {"error": type(error).__name__, "message": str(error)}
        text = json.dumps(result, ensure_ascii=False).replace(str(DATA), "<data>")
        g.index["cases"][name] = {"input": g.put(values), **json.loads(text)}

    heightmaps = []
    source = s06_inputs(9)
    for seed in range(8):
        r = rng(500 + seed)
        layer = (0.08, 0.06, 0.1, 0.2)[seed % 4]
        heights = (r.integers(0, 40, (20, 24)) * layer / (1 if seed % 2 else 2)).astype(np.float32)
        if seed == 6:
            heights[:, 5] = np.nan
        if seed == 7:
            heights[3, 12] = np.inf
        for mask in (None, np.ones((20, 24), bool)):
            for maximum in (None, 1.0):
                kwargs = dict(matched_rgb=source["matched_rgb"], material_matrix=source["material_matrix"],
                              mask_solid=source["mask_solid"], color_height_map={}, default_height=1.2, structure_mode="单面",
                              backing_color_id=0, pixel_scale=0.1, height_matrix=heights, backing_mask=mask,
                              global_max_height=maximum, layer_height_mm=layer, minimum_backing_layers=seed % 3)
                inputs = {k: g.put(v) for k, v in kwargs.items()}
                heightmaps.append({"input": inputs, **g.call(s06._build_relief_voxel_matrix, **kwargs)})
    g.index["relief_heights"] = heightmaps
    carve = []
    planes = np.zeros((6, 4, 4), int)
    planes[3:] = 1
    planes[5, 0, 0] = 2
    for edges in (None, np.array([0, 1, 5, 6, 9, 11, 12])):
        for volume in (planes, planes[4:], planes[:1], np.arange(6)[:, None, None] * np.ones((1, 4, 4), int)):
            metadata = {} if edges is None else {"voxel_z_edges": edges[: len(volume) + 1]}
            before = dict(metadata)
            result = s06._coalesce_carved_planes(volume, metadata)
            carve.append({"volume": g.put(volume), "edges": g.put(before.get("voxel_z_edges")),
                          "result": g.out(result), "new_edges": g.out(metadata.get("voxel_z_edges"))})
    g.index["coalesce"] = carve
    g.index["cavity_range"] = [{"args": [list(b), s, c], **g.call(s06._resolve_fridge_cavity_z_range, b, s, c)}
                               for b in ((0, 14), (5, 19), (0, 0), (3, 2)) for s in (0, 1, 5, 15) for c in (0, 1, 9, 10, 11)]
    g.index["label_dtype"] = [
        {"dtype": dtype, "backing": g.put(b), "result": s06._compact_label_dtype(np.zeros(1, dtype), b).name}
        for dtype in ("int8", "int16", "int32", "int64", "uint8", "float32", "bool")
        for b in (-1, -2, 127, 128, -128, -129, 255, 256, 32767, 32768, 65535, 65536, -32769, 2**31 - 1, 2**31, 2**32 - 1,
                  2**32, -(2**31) - 1, 2**63 - 1)]
    return g


# ---------------------------------------------------------------- mesh generators and S07

def polygon_cases() -> dict[str, dict]:
    square = [[2, 2], [20, 2], [20, 18], [2, 18]]
    return {
        "square": {"polygon_px": square},
        "hole": {"polygon_px": square, "holes_px": [[[6, 6], [12, 6], [12, 12], [6, 12]]]},
        "centers": {"polygon_px": [[2.5, 2.5], [10.5, 2.5], [10.5, 9.5], [2.5, 9.5]]},  # on cell centres
        "bowtie": {"polygon_px": [[1, 1], [22, 18], [22, 1], [1, 18]]},
        "triangle": {"polygon_px": [[0.2, 0.3], [23.7, 4.1], [8.4, 19.6]]},
        "outside": {"polygon_px": [[100, 100], [120, 100], [120, 120]]},
        "line": {"polygon_px": [[1, 1], [5, 5], [9, 9]]},
        "short": {"polygon_px": [[1, 1], [2, 2]]},
        "missing": {},
    }


def scene_entry(g: Group, ctx: dict) -> dict:
    return {"scene": [{"name": name, "mesh": mesh_entry(g, mesh),
                       "face_color": np.asarray(mesh.visual.face_colors)[0].tolist()} for name, mesh in ctx["scene"].geometry.items()],
            "valid_slot_names": ctx["valid_slot_names"], "transform": g.out(ctx["transform"])}


def generators() -> Group:
    g = Group("s07")
    volume = rng(11).choice([-1, 0, 1, 2, 3], (6, 20, 24), p=[0.4, 0.15, 0.15, 0.15, 0.15])
    volume[:, 4:16, 4:20] = np.where(volume[:, 4:16, 4:20] == -1, 2, volume[:, 4:16, 4:20])
    volume[2] = volume[1]
    thin = np.full((4, 20, 24), -1)
    thin[:2, 3:17, 5] = thin[:2, 3, 5:20] = thin[:2, 16, 5:20] = thin[:2, 3:17, 19] = 0
    thin[3, 8, 10] = 0
    volumes = {"noise": (volume, None), "thin": (thin, None), "noise_z": (volume, np.array([0, 1, 2, 3, 4, 5, 20])),
               "empty": (np.full((2, 5, 6), -1), None)}

    masks = [np.zeros((0, 4), bool), np.zeros((3, 4), bool), np.ones((3, 4), bool), np.ones((1, 1), bool), thin[0] == 0, thin[3] == 0]
    for seed in range(20):
        r = rng(600 + seed)
        masks.append(r.random(tuple(r.integers(1, 16, 2))) < r.uniform(0.1, 0.9))
    kernel = np.ones((3, 3), np.uint8)
    g.index["dilate"] = [{"mask": g.put(m), **g.call(mg._dilate_mask_preserving_enclosed_voids, m, kernel)} for m in masks]
    mesher = mg.HighFidelityMesher()
    g.index["merge_dilated"] = [{"volume": g.put(v), "material": m, **g.call(mesher._merge_layers_with_dilation, v, m)}
                                for v, _ in volumes.values() for m in (0, 2, -1, 7)]

    def polygon(spec):
        path = DATA / "boundary.json"
        path.write_text(json.dumps(spec), encoding="utf-8")
        return load_piece_boundary(str(path))

    boundaries, usable = {}, {}
    for name, spec in polygon_cases().items():
        try:
            geometry = usable[name] = polygon(spec)
            boundaries[name] = {"spec": spec, **g.call(mg.rasterize_boundary_geometry, geometry, height_px=20, width_px=24)}
        except Exception as error:  # noqa: BLE001
            boundaries[name] = {"spec": spec, "error": type(error).__name__, "message": str(error)}
    g.index["boundaries"] = boundaries
    g.index["boundary_size"] = [g.call(mg.rasterize_boundary_geometry, usable["square"], height_px=h, width_px=w)
                                for h, w in ((0, 5), (5, -1))]

    runs = []
    for name, (labels, edges) in volumes.items():
        for mode, dilate, boundary in ((ModelingMode.PIXEL, False, None), (ModelingMode.HIGH_FIDELITY, False, None),
                                       (ModelingMode.HIGH_FIDELITY, True, None), (ModelingMode.VECTOR, False, None),
                                       (ModelingMode.COLOR_CARD, False, None), (ModelingMode.HIGH_FIDELITY, False, "hole"),
                                       (ModelingMode.HIGH_FIDELITY, True, "triangle"), (ModelingMode.PIXEL, False, "hole")):
            path = None
            if boundary:
                path = DATA / "boundary.json"
                path.write_text(json.dumps(polygon_cases()[boundary]), encoding="utf-8")
            ctx = {"full_matrix": labels, "voxel_z_edges": edges, "slot_names": ["White", "Red", "Yellow", "Blue", "Unused"],
                   "preview_colors": {i: [10 * i, 20, 30, 255] for i in range(5)}, "modeling_mode": mode,
                   "target_h": labels.shape[1], "pixel_scale": 0.1, "disable_material_dilation": not dilate,
                   "piece_boundary_geometry_path": str(path) if path else None}
            outputs = []
            for workers in (1, 4):
                with mock.patch.dict(os.environ, {"LUMINA_DISABLE_PARALLEL_MESH": "0" if workers > 1 else "1"}), \
                        mock.patch.object(s07, "_MIN_PARALLEL_MESH_WORK_UNITS", 1), \
                        mock.patch.object(s07, "get_effective_memory_capacity", lambda: SimpleNamespace(available_bytes=2**40)), \
                        mock.patch.object(s07, "resolve_task_parallelism_plan", plan_with(workers)):
                    outputs.append(scene_entry(g, s07.run(dict(ctx))))
            assert outputs[0] == outputs[1], "serial and parallel meshes differ"
            runs.append({"volume": g.put(labels), "z_edges": g.put(edges), "mode": mode.value, "dilate": dilate,
                         "boundary": boundary, **outputs[0]})
    g.index["runs"] = runs

    # Failures: every material is tried and nothing partial is returned.
    failures = []
    for workers in (1, 3):
        for failing, error in (({1}, ValueError("bad")), ({0, 2}, RuntimeError("worse")), ({3}, OSError("disk")),
                               ({1}, TypeError("type")), ({2}, MemoryError("memory")), ({1}, KeyError("key"))):
            called = []

            class Mesher:
                def generate_mesh(self, _volume, mat_id, _height, **_kwargs):
                    called.append(mat_id)
                    if mat_id in failing:
                        raise error
                    return None
            ctx = {"full_matrix": volume, "slot_names": ["a", "b", "c", "d"], "preview_colors": {i: [0, 0, 0, 255] for i in range(4)},
                   "modeling_mode": ModelingMode.PIXEL, "target_h": 20, "pixel_scale": 0.1}
            with mock.patch.object(s07, "get_mesher", lambda *_a, **_k: Mesher()), \
                    mock.patch.object(s07, "get_effective_memory_capacity", lambda: SimpleNamespace(available_bytes=2**40)), \
                    mock.patch.object(s07, "resolve_task_parallelism_plan", plan_with(workers)):
                try:
                    s07.run(ctx)
                    raise AssertionError("no error")
                except Exception as raised:  # noqa: BLE001
                    cause = raised.__cause__
                    failures.append({"workers": workers, "failing": sorted(failing), "thrown": type(error).__name__,
                                     "thrown_message": str(error.args[0]), "error": type(raised).__name__, "message": str(raised),
                                     "cause": [type(cause).__name__, str(cause)] if cause else None,
                                     "called": sorted(called), "has_scene": "scene" in ctx})
    g.index["failures"] = failures

    names = ["White", "White", "White_4", "", "Blue"]
    ctx = {"full_matrix": volume, "slot_names": names, "preview_colors": {i: [i, i, i, 255] for i in range(5)},
           "modeling_mode": ModelingMode.PIXEL, "target_h": 20, "pixel_scale": 0.42, "layer_height_mm": 0.12}
    g.index["repeated_names"] = {"volume": g.put(volume), "slot_names": names, **scene_entry(g, s07.run(ctx))}
    scales = []
    for scale, layer in ((1.0, 1.0), (1.0, 0.08), (0.1, 0.08), (0.42, 0.04), (1 + 1e-9, 1.0), (0.02, 1 / 3)):
        ctx = {"full_matrix": volume, "slot_names": ["a", "b"], "preview_colors": {0: [1, 2, 3, 4], 1: [5, 6, 7, 8]},
               "modeling_mode": ModelingMode.PIXEL, "target_h": 33, "pixel_scale": scale, "layer_height_mm": layer}
        scales.append({"pixel_scale": scale, "layer_height_mm": layer, **scene_entry(g, s07.run(ctx))})
    g.index["scales"] = {"volume": g.put(volume), "target_h": 33, "cases": scales}

    # How many workers the memory allows.
    plans = []
    r = rng(12)
    smooth = np.zeros((6, 60, 60), np.int16)
    smooth[:, :, 30:] = 2
    for labels in (smooth, r.integers(-1, 4, (6, 30, 40)), np.indices((4, 24, 24)).sum(axis=0) % 2, volume.astype(np.int8),
                   r.integers(-3, 9, (3, 5, 7)), np.full((2, 3, 4), -1), np.zeros((1, 1, 1), int)):
        estimate = s07._estimate_material_mesh_working_bytes(labels, 4)
        bound = s07._mesh_surface_run_upper_bound(labels)
        size = labels.size
        limits = {0, 1, 4 * size - 1, 4 * size, 4 * size + 2, 2 * (size * 40 + size * 6 * 512), 2 * (size * 40 + size * 6 * 512) - 2,
                  2 * (size * 40 + bound * 512), 2 * (size * 40 + bound * 512) - 2,
                  *(2 * int(x) for x in np.cumsum(np.sort(estimate)[::-1])), *(2 * int(x) - 2 for x in np.cumsum(np.sort(estimate)[::-1]))}
        rows = []
        for available in (None, -5, *sorted(limits)):
            ctx = {"full_matrix": labels, "slot_names": list("abcd"), "preview_colors": dict.fromkeys(range(4), [0, 0, 0, 255]),
                   "modeling_mode": ModelingMode.PIXEL, "target_h": labels.shape[1], "pixel_scale": 0.1}
            with mock.patch.object(s07, "get_effective_memory_capacity", lambda: SimpleNamespace(available_bytes=available)), \
                    mock.patch.object(s07, "_timed_generate_mesh", lambda *_a: (None, 0.0)), \
                    mock.patch.object(s07, "resolve_task_parallelism_plan", plan_with(4)):
                timings = s07.run(ctx)["_hifi_timings"]
            rows.append([available, timings["mesh_parallelism_workers"], timings["mesh_parallelism_limit"]])
        plans.append({"volume": g.put(labels), "estimate": g.out(estimate), "run_bound": bound, "workers": rows})
    g.index["plans"] = plans
    return g


def plan_with(workers: int):
    original = s07.resolve_task_parallelism_plan

    def resolve(kind, **kwargs):
        kwargs["min_parallel_work_units"] = 1
        return original(kind, **kwargs, effective_cpu_capacity=workers, outer_demand=1)
    return resolve


# ---------------------------------------------------------------- images

def images() -> Group:
    g = Group("images")
    wires = []
    for seed in range(8):
        r = rng(700 + seed)
        palette = r.integers(0, 256, (4, 3)).astype(np.uint8)
        rgb = palette[cv2.resize(r.integers(0, 4, (5, 6)).astype(np.uint8), (48, 40), interpolation=cv2.INTER_NEAREST)]
        if seed == 0:
            rgb[:] = 128
        if seed == 1:
            rgb = r.integers(0, 256, (24, 30, 3)).astype(np.uint8)
        for scale, width in ((0.1, 0.4), (0.1, 0.6), (0.42, 0.4), (0.05, 0.75), (0.1, 0.05)):
            wires.append({"rgb": g.put(rgb), "pixel_scale": scale, "wire_width_mm": width,
                          **g.call(extract_wireframe_mask, rgb, scale, width)})
    g.index["wireframe"] = wires

    folder = OUT / "heightmaps"
    folder.mkdir(parents=True, exist_ok=True)
    y, x = np.indices((30, 50))
    ramp = (x * 5 % 256).astype(np.uint8)
    files = {"gray.png": ramp, "gray16.png": (x * 1311 + y).astype(np.uint16), "rgb.png": np.dstack([ramp, ramp[::-1], 255 - ramp]),
             "rgba.png": np.dstack([ramp, ramp[::-1], 255 - ramp, (y * 8).astype(np.uint8)]),
             "flat.png": np.full((30, 50), 77, np.uint8), "low.png": (77 + (x > 25) * 2).astype(np.uint8),
             "almost_low.png": (77 + (x >= 25) * 2 - (y == 0)).astype(np.uint8), "pixel.png": np.full((1, 1), 9, np.uint8),
             "wide.png": rng(13).integers(0, 256, (20, 310)).astype(np.uint8), "gray.bmp": ramp,
             "gray.tiff": ramp, "gray16.tiff": (x * 1311 + y).astype(np.uint16)}
    for name, pixels in files.items():
        target = folder / name
        data = pixels[..., ::-1] if pixels.ndim == 3 and pixels.shape[2] == 3 else pixels
        encoded = cv2.imencode(target.suffix, data)[1].tobytes()
        if not target.exists():
            target.write_bytes(encoded)
    (folder / "broken.png").write_bytes(b"\x89PNG\r\n\x1a\nbroken")
    (folder / "empty.png").write_bytes(b"")
    heightmaps = []
    for path in [*sorted(folder.iterdir()), folder / "absent.png"]:
        replace = lambda value: json.loads(json.dumps(value, ensure_ascii=False).replace(str(folder), "<heightmaps>"))  # noqa: E731
        entry = {"file": path.name, "validate": replace(g.call(HeightmapLoader.load_and_validate, str(path))), "process": []}
        for size in ((24, 20), (50, 30), (91, 65)):
            for maximum, base in ((5.0, 1.2), (0.5, 1.2), (2.4, 0.2)):
                entry["process"].append({"target": list(size), "max": maximum, "base": base, **replace(g.call(
                    HeightmapLoader.load_and_process, str(path), size[0], size[1], maximum, base))})
        heightmaps.append(entry)
    g.index["heightmaps"] = heightmaps
    g.index["aspect"] = [{"args": list(a), **g.call(HeightmapLoader._check_aspect_ratio, *a)}
                         for a in ((10, 10, 10, 10), (12, 10, 10, 10), (121, 100, 100, 100), (8, 10, 10, 10), (79, 100, 100, 100),
                                   (10, 0, 5, 5), (5, 5, 5, 0), (5, 5, 0, 5))]
    return g


# ---------------------------------------------------------------- numbers as text

def text() -> Group:
    g = Group("text")
    spaces = [" 0.2\n", "\t0.2", "\x0b0.2\x0c", "\x1c0.2\x1f", "\x850.2", "\xa00.2　", "​0.2", "\x000.2", "0.2\x00", "0 .2"]
    digits = ["٠.١", "０．１", "０.１", "\U0001d7ce.\U0001d7cf", "²", "①"]
    numbers = ["+0.1", "-0.1", ".1", "1.", "1e-1", "1E-1", "1e400", "1e-400", "0x1p-3", "1__0", "_1", "1_", "0_1.0_1", "0.1.",
               "infinity", "-INF", "+nan", "0." + "1" * 5000, "0" * 4301 + ".1", "True", "None"]
    values = [*spaces, *digits, *numbers]
    g.index["layer_height"] = [{"value": v, **g.call(print_layers.resolve_layer_height_mm, {"layer_height_mm": v})} for v in values]
    g.index["coating_height"] = [{"value": v, **g.call(print_layers.resolve_coating_height_mm, v)} for v in values]
    g.index["archive_height"] = [
        {"value": v, **g.call(print_layers.resolve_layer_height_mm,
                              {"layer_height_mm": "x", "material_source": "material_archive", "material_layer_height_mm": v})}
        for v in values]

    colors = ["#112233", "112233", "1", "#1 2 3 ", "# 1 2 3", "#+1-2+3", "#-1-1-1", "#0x0x0x", "#0X1122", "#1_1122", "#_11122",
              "#١٢٣٤٥٦", "#１２３４５６", "#\xa01　2\x1c3", "#\x001122",
              "#\U0001d7cf\U0001d7d0\U0001d7cf\U0001d7d0\U0001d7cf\U0001d7d0", "#\U0001f6001122", "#'\"1122", "#\\\n1122", "##", "",
              "#11223344", "#​11122"]
    rgb = np.array([[[0x11, 0x22, 0x33], [0x12, 0x34, 0x56], [1, 2, 3], [0x12, 0x12, 0x12], [0, 0, 1], [0, 0, 0]]], np.uint8)
    relief = []
    for color in colors:
        relief.append({"color": color, **g.call(
            s06._build_relief_voxel_matrix, rgb, np.zeros((1, 6, 2), np.int64), np.ones((1, 6), bool), {color: 0.8}, 0.4,
            "", 1, 0.1)})
    g.index["colors"] = {"rgb": g.put(rgb), "cases": relief}

    long = ["1" * 4300, "1" * 4301, "0" * 4301, "1_" * 4300 + "1"]
    suffixes = ["3", " 3 ", "+3", "-3", "-0", "٣", "３", "\xa03　", "\x1c3", "3\x00", "3.0", "", "x", "³", "9" * 20, *long]
    from trimesh.util import unique_name
    g.index["unique_names"] = []
    for suffix in suffixes:
        start = f"a_{suffix}"
        for contains in ([start], [start, "a_4", f"{start}_1"]):
            result = g.call(unique_name, start, contains)
            g.index["unique_names"].append({"start": start, "contains": contains, **result})
    return g


# ---------------------------------------------------------------- validate_output=True

def validation() -> Group:
    g = Group("validation")
    policy = lm.LayeredMeshPolicy(validate_output=True)
    # The volumes are in mesh.npz.
    g.index["cases"] = {name: build(g, volume, {**with_height(volume, kwargs), "policy": policy})
                        for name, volume, kwargs in surfaces()}
    small = {
        "all_2x2x2": [np.array(bits, np.int8).reshape(2, 2, 2) for bits in itertools.product((0, 1), repeat=8)],
        "random_3x4x4": [(rng(1000 + i).random((3, 4, 4)) < 0.3 + 0.1 * (i % 6)).astype(np.int8) for i in range(240)],
    }
    for name, volumes in small.items():
        rows = []
        for volume in volumes:
            result = build(g, volume, {"material_id": 1, "height_px": volume.shape[1], "policy": policy})
            mesh = result.get("mesh")
            rows.append([result["error"], result["message"]] if "error" in result else None if mesh is None else
                        [mesh["vertices"]["sha256"], mesh["faces"]["sha256"], mesh["metadata"]["layered_mesh_stats"]])
        g.index[name] = rows
    # One component with more than one block of 65,536 faces.
    y, x = np.indices((160, 160))
    relief = np.stack([(x + y) % 2 == 0, y % 2 == 0])  # the pattern of "relief_contacts"
    steps = np.arange(6)[:, None, None] <= rng(20).integers(0, 6, (110, 110))
    noise = rng(20).random((8, 110, 110)) < 0.72
    g.index["large"] = {}
    for name, large in {"relief": relief, "steps": steps, "noise": noise}.items():
        result = build(g, large, {"material_id": True, "height_px": large.shape[1], "policy": policy})
        g.index["large"][name] = {"volume": g.put(large), **result}
    assert any(entry.get("mesh") and entry["mesh"]["metadata"]["layered_mesh_stats"]["component_count"] == 1
               and entry["mesh"]["metadata"]["layered_mesh_stats"]["face_count"] > 65_536
               for entry in g.index["large"].values())

    cube = lm.build_labeled_surface_mesh(np.ones((1, 1, 1), int), material_id=1, height_px=1)
    cube_vertices, cube_faces = np.asarray(cube.vertices, np.float32), np.asarray(cube.faces, np.uint32)
    checks = []

    def check(name, vertices, faces, expected):
        faces = np.asarray(faces, np.uint32).reshape(-1, np.shape(faces)[-1] if np.size(faces) else 3)
        checks.append({"name": name, "vertices": g.put(vertices), "faces": g.put(faces), "expected": g.put(expected),
                       **g.call(lm._validate_component_arrays, vertices, faces, expected_volume=expected)})

    check("cube", cube_vertices, cube_faces, 1)
    check("wrong_volume", cube_vertices, cube_faces, 2)
    check("reversed", cube_vertices, cube_faces[:, ::-1], 1)
    check("empty", cube_vertices, np.zeros((0, 3)), 1)
    check("columns", cube_vertices, np.zeros((2, 4)), 1)
    check("open", cube_vertices, cube_faces[1:], 1)
    check("repeated_face", cube_vertices, np.concatenate([cube_faces, cube_faces[:1]]), 1)
    check("twice", cube_vertices, np.concatenate([cube_faces, cube_faces]), 2)
    check("index", cube_vertices[:7], cube_faces, 1)
    check("same_corner", cube_vertices, np.concatenate([cube_faces, [[0, 0, 1]]]), 1)
    flat = cube_vertices.copy()
    flat[2] = (flat[0] + flat[1]) / 2
    check("collinear", flat, cube_faces, 1)
    nan = cube_vertices.copy()
    nan[3, 1] = np.nan
    check("nan", nan, cube_faces, 1)
    # The largest and smallest expected volumes that pass, and their neighbors that fail.
    for scale in (1, 3, 4096, 65536, 2**23):
        vertices = (cube_vertices.astype(np.float64) * scale + (0.5 if scale < 2**23 else 0)).astype(np.float32)
        volume = float(scale) ** 3

        def passes(expected, vertices=vertices):
            return "error" not in g.call(lm._validate_component_arrays, vertices, cube_faces, expected_volume=expected)
        for direction in (-1.0, 1.0):
            good, bad = volume, volume + direction * max(volume, 1.0)
            assert passes(good) and not passes(bad)
            while True:
                middle = (good + bad) / 2
                if middle in (good, bad):
                    break
                good, bad = (middle, bad) if passes(middle) else (good, middle)
            check(f"limit_{scale}_{direction}_pass", vertices, cube_faces, good)
            check(f"limit_{scale}_{direction}_fail", vertices, cube_faces, bad)
    g.index["checks"] = checks
    edges = [("open", cube_faces[1:]), ("closed", cube_faces), ("empty", cube_faces[:0]), ("columns", np.zeros((2, 4), np.uint32)),
             ("large_indices", cube_faces + np.uint32(2**32 - 8)), ("twice", np.concatenate([cube_faces, cube_faces]))]
    g.index["paired"] = [{"name": name, "faces": g.put(faces), "result": lm._indexed_face_edges_are_paired(faces)}
                         for name, faces in edges]
    return g


# ---------------------------------------------------------------- formats of height maps

def formats() -> Group:
    """Files that only Pillow can read, other formats, and damaged files."""
    g = Group("formats")
    folder = OUT / "heightmap_formats"
    folder.mkdir(parents=True, exist_ok=True)
    y, x = np.indices((30, 50))
    red, green, blue = (x * 5 % 256).astype(np.uint8), (y * 8).astype(np.uint8), (255 - x * 3).astype(np.uint8)
    rgb = Image.fromarray(np.dstack([red, green, blue]))
    gray = Image.fromarray(red)
    rgba = rgb.copy()
    rgba.putalpha(Image.fromarray(green))
    palette = rgb.quantize(16, method=Image.Quantize.MEDIANCUT)
    files = {}

    def add(name, image, kind, **options):
        data = BytesIO()
        image.save(data, kind, **options)
        files[name] = data.getvalue()

    add("bit.bmp", gray.convert("1", dither=Image.Dither.NONE), "BMP")
    add("palette.bmp", palette, "BMP")
    add("palette.gif", palette, "GIF")
    add("palette.png", palette, "PNG")
    add("transparent.png", palette, "PNG", transparency=1)
    add("bit.png", gray.convert("1", dither=Image.Dither.NONE), "PNG")
    add("gray_alpha.png", rgba.convert("LA"), "PNG")
    add("gray.jpg", gray, "JPEG", quality=95)
    add("rgb.jpg", rgb, "JPEG", quality=95, subsampling=0)
    add("cmyk.jpg", rgb.convert("CMYK"), "JPEG", quality=95)
    add("rgb.webp", rgb, "WEBP", lossless=True)
    add("rgba.webp", rgba, "WEBP", lossless=True)
    for name, image in {"rgb": rgb, "rgba": rgba, "cmyk": rgb.convert("CMYK"), "palette": palette, "ycbcr": rgb.convert("YCbCr"),
                        "bit": gray.convert("1", dither=Image.Dither.NONE), "gray_alpha": rgba.convert("LA"),
                        "int32": Image.fromarray((x * 7).astype(np.int32)),
                        "float32": Image.fromarray((x * 7.5).astype(np.float32))}.items():
        add(f"{name}.tiff", image, "TIFF")
    for name, dtype in {"rgb16.png": np.uint16, "rgb16.tiff": np.uint16}.items():
        pixels = np.dstack([x * 1311, y * 2100, 65535 - x * 900]).astype(dtype)
        files[name] = cv2.imencode(name[name.index("."):], pixels)[1].tobytes()
    files["rgba16.png"] = cv2.imencode(".png", np.dstack([x * 1311, y * 2100, 65535 - x * 900, y * 2000]).astype(np.uint16))[1].tobytes()
    for name in ("rgb.jpg", "palette.gif", "rgb.tiff", "rgb.webp", "palette.bmp", "palette.png"):
        files[f"cut_{name}"] = files[name][:len(files[name]) * 3 // 4]
    # Pillow ignores a missing end, but OpenCV may not. It also reads LAB and big-endian TIFF files.
    files["no_end.png"], files["no_end.gif"] = files["bit.png"][:-12], files["palette.gif"][:-1]
    add("lab.tiff", Image.frombytes("LAB", (50, 30), rgb.tobytes()), "TIFF")
    add("big_endian16.tiff", Image.frombytes("I;16B", (50, 30), (x * 1311 + y).astype(">u2").tobytes()), "TIFF")
    files["text.png"] = b"not an image"
    g.index["files"] = []
    for name, data in sorted(files.items()):
        path = folder / name
        if not path.exists():
            path.write_bytes(data)
        data = path.read_bytes()
        try:
            decoded = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_UNCHANGED)
            opencv = None if decoded is None else [str(decoded.dtype), list(decoded.shape)]
        except cv2.error as error:
            opencv = str(error)
        replace = lambda value: json.loads(json.dumps(value, ensure_ascii=False).replace(str(folder), "<heightmaps>"))  # noqa: E731
        g.index["files"].append({
            "file": name, "opencv": opencv,
            "validate": replace(g.call(HeightmapLoader.load_and_validate, str(path))),
            "process": replace(g.call(HeightmapLoader.load_and_process, str(path), 24, 20, 5.0, 1.2))})
    zero = folder / "palette.png"
    g.index["zero_target"] = [{"target": [w, h], **g.call(HeightmapLoader.load_and_process, str(zero), w, h, 5.0, 1.2)}
                              for w, h in ((0, 20), (24, 0))]
    return g


# ---------------------------------------------------------------- boundaries and the isclose() types

def boundary() -> Group:
    """Boundaries of the meshers and their files, and what validate_output passes to np.isclose()."""
    g = Group("boundary")
    size = {"height_px": 20, "width_px": 24}
    shapes = {
        "empty": "POLYGON EMPTY", "empty_collection": "GEOMETRYCOLLECTION EMPTY",
        "point": "POINT (3 3)", "line": "LINESTRING (1 1, 9 9)",
        "multi": "MULTIPOLYGON (((1 1, 8 1, 8 8, 1 8, 1 1)), ((10 10, 20 10, 20 18, 10 18, 10 10)))",
        "overlapping_multi": "MULTIPOLYGON (((1 1, 12 1, 12 12, 1 12, 1 1)), ((6 6, 20 6, 20 18, 6 18, 6 6)))",
        "bowtie": "POLYGON ((1 1, 22 18, 22 1, 1 18, 1 1))",
        "touching_hole": "POLYGON ((1 1, 20 1, 20 18, 1 18, 1 1), (1 1, 10 5, 5 10, 1 1))",
        "collection": "GEOMETRYCOLLECTION (POLYGON ((1 1, 12 1, 12 12, 1 12, 1 1)), LINESTRING (0 0, 23 19), "
                      "POLYGON ((6 6, 20 6, 20 18, 6 18, 6 6)), POINT (22 2), MULTIPOLYGON (((14 1, 18 1, 18 4, 14 4, 14 1))))",
        "collection_lines": "GEOMETRYCOLLECTION (POINT (1 1), LINESTRING (1 1, 5 5))",
        "nested": "GEOMETRYCOLLECTION (GEOMETRYCOLLECTION (POLYGON ((1 1, 12 1, 12 12, 1 12, 1 1))))",
        "center_edges": "POLYGON ((2.5 2.5, 18.5 2.5, 10.5 17.5, 2.5 2.5))",
    }
    for seed in range(12):
        r = rng(900 + seed)
        points = np.round(r.uniform((-3, -3), (27, 23), (int(r.integers(3, 12)), 2)) * 4) / (4 if seed % 2 else 3.7)
        shapes[f"random_{seed}"] = shapely.Polygon(points).wkt
    g.index["geometries"] = {}
    for name, wkt in {"none": None, **shapes}.items():
        geometry = None if wkt is None else shapely.from_wkt(wkt)
        normalized = mg._normalize_polygonal_geometry(geometry)
        # Web tests make the same geometry from these coordinates.
        g.index["geometries"][name] = {
            "geometry": None if geometry is None else shapely.geometry.mapping(geometry),
            "normalized": None if normalized is None else normalized.geom_type,
            "mask": g.call(mg.rasterize_boundary_geometry, geometry, **size)}

    volume = rng(12).choice([-1, 0, 1], (5, 20, 24), p=[0.3, 0.5, 0.2]).astype(np.int8)
    volume[3] = volume[2]
    volume[4] = -1
    g.index["volume"] = g.put(volume)
    g.index["meshes"] = []
    for own, call, shape in ((None, "multi", None), ("bowtie", None, (20, 24)), ("bowtie", None, None),
                             ("bowtie", None, (7, 9)), ("bowtie", "collection", (20, 24)), ("bowtie", "point", (20, 24)),
                             ("bowtie", "empty", (20, 24)), ("point", None, (20, 24))):
        for setting, override in ((True, None), (False, None), (True, False), (False, True)):
            def make(material, edges, own=own, call=call, shape=shape, setting=setting, override=override):
                mesher = mg.HighFidelityMesher(setting, own and shapely.from_wkt(shapes[own]), boundary_shape=shape)
                extra = {} if edges is None else {"z_edges": edges}
                mesh = mesher.generate_mesh(volume, material, 20, call and shapely.from_wkt(shapes[call]), override, **extra)
                return mesh_entry(g, mesh)
            for material, edges in ((0, None), (1, np.array([0, 1, 4, 5, 7, 8])), (7, None)):
                g.index["meshes"].append({
                    "own": own, "call": call, "shape": shape, "disable": setting, "override": override,
                    "material": material, "z_edges": g.put(edges), "mesh": make(material, edges)})

    ring, hole = [[2, 2], [20, 2], [20, 18], [2, 18]], [[6, 6], [12, 6], [12, 12], [6, 12]]
    files = {
        "not_json": b"{", "empty_file": b"", "bom": b"\xef\xbb\xbf{}", "bad_utf8": b'{"polygon_px": "\xff"}',
        "closed": {"polygon_px": [*ring, ring[0]], "holes_px": None}, "two_holes": {"polygon_px": ring, "holes_px": [
            hole, [[14, 4], [18, 4], [18, 16]]]},
        "hole_outside": {"polygon_px": ring, "holes_px": [[[30, 30], [33, 30], [33, 33]]]},
        "hole_covers": {"polygon_px": ring, "holes_px": [[[1, 1], [21, 1], [21, 19], [1, 19]]]},
        "floats": {"polygon_px": [[2.25, 2.5], [20.125, 1.75], [11, 18.5]]}, "null": {"polygon_px": None},
        "collinear": {"polygon_px": [[1, 1], [2, 2], [3, 3], [4, 4]]},
    }
    g.index["files"] = []
    for name, content in files.items():
        data = content if isinstance(content, bytes) else json.dumps(content).encode()
        path = DATA / "boundary_file.json"
        path.write_bytes(data)
        entry = {"name": name, "bytes": list(data)}
        loaded = None
        try:
            loaded = load_piece_boundary(str(path))
            entry["type"] = loaded.geom_type
            entry["mask"] = g.call(mg.rasterize_boundary_geometry, loaded, **size)
        except Exception as error:  # noqa: BLE001
            entry |= {"error": type(error).__name__, "message": str(error)}
        g.index["files"].append(entry)

    cube = lm.build_labeled_surface_mesh(np.ones((1, 1, 1), int), material_id=1, height_px=1)
    g.index["isclose"] = []
    original = np.isclose
    for scale in (1, 41, 42, 64, 256):
        def spy(*args, scale=scale, **kwargs):
            g.index["isclose"].append({"scale": scale, "arguments": [type(a).__name__ for a in args],
                                       "options": {k: [type(v).__name__, float(v)] for k, v in kwargs.items()}})
            return original(*args, **kwargs)
        vertices = (np.asarray(cube.vertices) * scale).astype(np.float32)
        with mock.patch.object(np, "isclose", spy):
            lm._validate_component_arrays(vertices, np.asarray(cube.faces, np.uint32), expected_volume=scale**3)
    return g


# ---------------------------------------------------------------- negative and zero scales

def scales() -> Group:
    """S07 and S08 with a negative or zero pixel scale: trimesh reverses the faces for a negative determinant."""
    g = Group("negative_scale")
    coat = SimpleNamespace(rgb=(12, 34, 56), name="Clear Coat")
    runs = []
    for case in ("structure_双面", "backing_separate_flat"):
        for pixel_scale in (-0.1, 0.0, -0.42):
            entry = {"case": case, "pixel_scale": pixel_scale}
            try:
                ctx = run_s06({**s06_cases()[case], "pixel_scale": pixel_scale})
                ctx |= {"slot_names": ["White", "Red", "Yellow", "Blue"], "modeling_mode": ModelingMode.HIGH_FIDELITY,
                        "preview_colors": {i: [10 * i, 20, 30, 255] for i in range(4)}, "target_h": 20, "target_w": 24,
                        "resolved_coating_material": coat, "color_conf": {}}
                ctx = s07.run(ctx)
                entry["input"] = g.put({"full_matrix": ctx["full_matrix"], "voxel_z_edges": ctx.get("voxel_z_edges"),
                                        "backing_metadata": dict(ctx["backing_metadata"]), "total_layers": ctx["total_layers"],
                                        "layer_height_mm": ctx["layer_height_mm"], "structure_mode": ctx.get("structure_mode"),
                                        "bambu_face_orientation": ctx.get("bambu_face_orientation"),
                                        "slot_names": ctx["slot_names"]})
                entry["s07"] = scene_entry(g, ctx)
                before = list(ctx["scene"].geometry)
                ctx |= {"separate_backing": True, "enable_coating": True, "bambu_face_orientation": "double",
                        "enable_outline": True, "outline_width": 0.3}
                ctx = s08.run(ctx)
                entry["s08"] = [{"name": n, "mesh": mesh_entry(g, ctx["scene"].geometry[n])}
                                for n in ctx["scene"].geometry if n not in before]
            except Exception as error:  # noqa: BLE001
                entry |= {"error": type(error).__name__, "message": str(error)}
            runs.append(entry)
    g.index["runs"] = runs
    return g


# ---------------------------------------------------------------- large images

def large_inputs(size: int = 1600, layers: int = 5) -> dict:
    """An image that rastermesh.test.ts makes with the same integer formulas, so that no input is in Git."""
    y, x, z = np.indices((size, size, layers))
    material = ((x // 37) * 3 + (y // 29) * 5 + z + ((x // 37) * (y // 29)) % 7) % 4
    yy, xx = np.indices((size, size))
    half = size / 2
    solid = (xx - half + 0.5) ** 2 / half**2 + (yy - half + 0.5) ** 2 / half**2 <= 1
    solid[size // 3: size // 2, size // 3: size // 2] = False
    material[~solid] = -1
    palette = np.array([[255, 0, 0], [17, 34, 51], [0, 0, 255], [250, 251, 252]], np.uint8)
    return {"material_matrix": material.astype(np.int64), "mask_solid": solid,
            "matched_rgb": palette[((xx // 53) + (yy // 41)) % 4], "pixel_scale": 0.1, "spacer_thick": 1.2,
            "structure_mode": "双面", "backing_color_id": 0, "color_mode": "4-Color (RYBW)"}


def large() -> Group:
    """S06 -> S07 of a 1600 x 1600 image. Only digests of the outputs are kept."""
    g = Group("large")
    g.index["cases"] = {}
    for name, extra in {"double": {}, "relief": RELIEF}.items():
        ctx = run_s06({**large_inputs(), **extra})
        entry = {"s06": g.out({k: ctx[k] for k in S06_KEYS if k in ctx})}
        ctx |= {"slot_names": ["White", "Red", "Yellow", "Blue"], "modeling_mode": ModelingMode.HIGH_FIDELITY,
                "preview_colors": {i: [10 * i, 20, 30, 255] for i in range(4)}, "target_h": 1600}
        with mock.patch.dict(os.environ, {"LUMINA_DISABLE_PARALLEL_MESH": "1"}):
            entry["s07"] = scene_entry(g, s07.run(ctx))
        g.index["cases"][name] = entry
    return g


# ---------------------------------------------------------------- S08

def auxiliary() -> Group:
    """S08: its helpers, and S06 -> S07 -> S08 with every kind of auxiliary mesh."""
    g = Group("s08")
    g.index["outline_slots"] = [{"value": v, **g.call(s08._parse_outline_slot, v, 4)}
                                for v in ("Slot 1", "Slot 3", "Slot 9", "Slot 0", "Slot -1", " Slot 2", "x", None, 3, "Slot ٣")]
    g.index["rgba"] = [{"value": g.put(v), **g.call(s08._coerce_preview_rgba, v)}
                       for v in ([1, 2, 3], [1, 2, 3, 4], (5, 6, 7, 8, 9), np.array([9, 8, 7], np.uint8), [1.7, 2.2, 3.9],
                                 [1, 2], None, "abc", [1, "x", 3], [300, -1, 2])]
    base = s06_inputs()
    masks = [base["mask_solid"], np.ones((3, 4), bool), np.zeros((5, 6), bool), np.eye(6, dtype=bool)]
    g.index["outline"] = []
    for mask in masks:
        for scale, width, thickness, layer, inner in (
                (0.1, 0.35, 1.0, 0.08, None), (0.42, 2.0, 0.12, 0.12, None), (0.1, 0.01, 0.0, 0.08, None),
                (0.1, 0.35, 1.0, 0.08, 0.0), (0.1, 0.1, 0.2, 0.08, 0.3), (0.1, 0.0, 0.2, 0.08, 0.2), (0.1, 0.25, 0.2, 0.08, 0.15)):
            def make(mask=mask, scale=scale, width=width, thickness=thickness, layer=layer, inner=inner):
                return mesh_entry(g, s08._generate_outline_mesh(mask, scale, width, thickness, mask.shape[0],
                                                                layer_height_mm=layer, inner_width_mm=inner))
            g.index["outline"].append({"mask": g.put(mask), "args": [scale, width, thickness, layer, inner], **g.call(make)})

    sources = {"double": "structure_双面", "single": "structure_单面", "relief": "layers_5_relief",
               "separate": "backing_separate_flat", "wire": "cloisonne_bool", "archive": "archive_height",
               "up": "face_up_plain", "up_separate": "face_up_separate", "up_free": "face_up_free", "five": "color_mode_2",
               "relief_separate": "backing_separate_relief", "wider_backing": "backing_mask_flat",
               "wider_relief": "backing_mask_relief", "magnet_separate": "magnet_separate"}
    loop = {"width_mm": 2.0, "length_mm": 3.0, "hole_dia_mm": 0.8, "attach_x_mm": 1.2, "attach_y_mm": 0.4, "angle_deg": 30.0,
            "color_id": 1}
    coat = SimpleNamespace(rgb=(12, 34, 56), name="Clear Coat")
    options = {
        "plain": {}, "backing": {"separate_backing": True}, "backing_color": {"separate_backing": True, "separate_backing_color_id": 2},
        "archive": {"material_source": "material_archive", "material_base_channel_idx": 3, "separate_backing": True},
        "wire": {"enable_cloisonne": True}, "free": {"free_color_set": {"#112233", "#FF0000", "#abcdef", "", "#zz0000"}},
        "coating": {"enable_coating": True, "coating_height_mm": 0.09},
        "coating_up": {"enable_coating": True, "bambu_face_orientation": "up"},
        "coating_double": {"enable_coating": True, "bambu_face_orientation": "double", "enable_outline": True},
        "coating_outline": {"enable_coating": True, "enable_outline": True, "outline_width": 0.35},
        "coating_up_outline": {"enable_coating": True, "bambu_face_orientation": "up", "enable_outline": True},
        "outline": {"enable_outline": True}, "outline_batch": {"enable_outline": True, "outline_width": 0.25, "batch_preview": True},
        "loop": {"add_loop": True, "loop_info": loop},
        "boundary_outline": {"boundary": True, "enable_outline": True, "outline_width": 0.3, "enable_coating": True},
        "boundary_up": {"boundary": True, "enable_outline": True, "enable_coating": True, "bambu_face_orientation": "up"},
    }
    beside = {**loop, "attach_x_mm": 1.2, "attach_y_mm": 2.2, "angle_deg": 10.0}
    both = {"separate_backing": True, "enable_outline": True, "outline_width": 0.3}
    plate = {**both, "backing_output": "separate_project", "add_loop": True, "loop_info": beside}
    options |= {
        "inner_only": {"enable_outline": False, "enable_inner_outline": True, "inner_outline_width": 0.1},
        "outer_only": {"enable_outline": True, "outline_width": 0.3, "enable_inner_outline": False},
        "two_widths": {"enable_outline": True, "outline_width": 0.3, "enable_inner_outline": True, "inner_outline_width": 0.1},
        "both": both, "both_through": {**both, "outline_through_backing": True}, "both_batch": {**both, "batch_preview": True},
        "both_up": {**both, "bambu_face_orientation": "up", "batch_preview": True, "enable_coating": True},
        "both_boundary": {**both, "boundary": True}, "both_dilated": {**both, "disable_material_dilation": False},
        "both_pixel": {**both, "modeling_mode": "pixel", "boundary": True}, "pixel_backing": {"modeling_mode": "pixel", "separate_backing": True},
        "loop_blocked": {"add_loop": True, "loop_info": loop, "enable_outline": True},
        "loop_outline": {"add_loop": True, "loop_info": beside, "enable_outline": True, "outline_width": 0.3},
        "loop_outline_coating": {"add_loop": True, "loop_info": beside, "enable_outline": True, "outline_width": 0.3, "enable_coating": True},
        "loop_coating": {"add_loop": True, "loop_info": loop, "enable_coating": True},
        "plate": plate, "plate_no_outline": {**plate, "enable_outline": False},
        "loop_unknown": {"add_loop": True, "loop_info": {**loop, "color_id": 9}},
        "loop_wide_hole": {"add_loop": True, "loop_info": {**loop, "hole_dia_mm": 5.0}},
        "coating_bad": {"enable_coating": True, "resolved_coating_material": None},
        "ring": {"enable_outline": True, "outline_width": 0.3, "add_loop": True, "loop_info": beside, "outline_ring": True},
    }
    g.index["sources"] = sources
    # Sets become lists. "boundary" and "outline_ring" stand for a file and an array.
    g.index["options"] = json.loads(json.dumps(options, default=sorted))
    small = ("plain", "backing", "wire", "coating_up", "outline", "both", "both_batch", "both_up", "loop_outline")
    runs = []
    for source_name, case in sources.items():
        cases = s06_cases()
        s06_ctx = run_s06(cases[case])
        for option_name, extra in options.items():
            if source_name not in ("double", "single") and option_name not in small:
                continue
            extra = json.loads(json.dumps(extra, default=list))
            if "free_color_set" in extra:
                extra["free_color_set"] = set(extra["free_color_set"])
            boundary = extra.pop("boundary", False)
            if "modeling_mode" in extra:
                extra["modeling_mode"] = ModelingMode(extra["modeling_mode"])
            if extra.pop("outline_ring", False):  # not the ring of this outline, to see that it is used
                ring = np.zeros((28, 32), bool)
                ring[1:27, 1:31] = True
                extra["outline_ring"] = ring & ~np.pad(s06_ctx["mask_solid"], 4)
            ctx = {k: v for k, v in s06_ctx.items()}
            slots = ctx.get("slot_names", ["White", "Red", "Yellow", "Blue"])
            ctx |= {"slot_names": slots, "modeling_mode": ModelingMode.HIGH_FIDELITY,
                    "preview_colors": {i: [10 * i, 20, 30, 255] for i in range(len(slots))}, "target_h": 20, "target_w": 24,
                    "resolved_coating_material": coat, "color_conf": {}}
            if boundary:
                path = DATA / "s08_boundary.json"
                path.write_text(json.dumps(polygon_cases()["hole"]), encoding="utf-8")
                ctx["piece_boundary_geometry_path"] = str(path)
            entry = {"source": source_name, "option": option_name}
            ctx |= extra
            try:
                ctx = s07.run(ctx)
                before = list(ctx["scene"].geometry)
                inputs = {"full_matrix": ctx["full_matrix"], "voxel_z_edges": ctx.get("voxel_z_edges"),
                          "backing_metadata": {k: v for k, v in ctx["backing_metadata"].items()},
                          "total_layers": ctx["total_layers"], "layer_height_mm": ctx["layer_height_mm"],
                          "bambu_face_orientation": ctx.get("bambu_face_orientation"), "structure_mode": ctx.get("structure_mode"),
                          "slot_names": slots, "free_colors_in_optical_stack": ctx.get("free_colors_in_optical_stack")}
                entry["input"] = g.put(inputs)
                ctx = s08.run(ctx)
                added = [name for name in ctx["scene"].geometry if name not in before]
                entry["result"] = {
                    "added": [{"name": n, "mesh": mesh_entry(g, ctx["scene"].geometry[n], n == "Keychain_Loop"),
                               "face_color": np.asarray(ctx["scene"].geometry[n].visual.face_colors)[0].tolist()} for n in added],
                    "valid_slot_names": ctx["valid_slot_names"],
                    "preview_colors": {str(k): g.out(v) for k, v in ctx["preview_colors"].items()},
                    "loop_added": ctx["loop_added"], "outline_added": ctx["outline_added"],
                    "loop_info": g.out(ctx.get("loop_info")),
                    "preview_outline": mesh_entry(g, ctx.get("preview_outline_mesh")),
                    "preview_backing": mesh_entry(g, ctx.get("preview_backing_mesh"))}
            except Exception as error:  # noqa: BLE001
                entry |= {"error": type(error).__name__, "message": str(error)}
            runs.append(entry)
    g.index["runs"] = runs
    return g


def frames() -> Group:
    """raster_frame.py and BaseMesher.generate_backing_mesh."""
    from core import raster_frame as rf

    g = Group("frames")
    y, x = np.indices((40, 48))
    body = np.hypot(x - 23.5, y - 19.5) < 17
    body[14:24, 18:29] = False  # a hole
    body[17:20, 21:25] = True
    body[0:9, 23:25] = False  # an open notch
    whole = np.zeros((90, 130), bool)
    whole[8:82, 10:120] = True
    whole[30:55, 50:80] = False
    whole[40:44, 60:66] = True
    whole[0:20, 30:34] = False
    holes = rf.raster_outline_holes(whole)
    transform = np.array([[0.1, 0, 0, 0], [0, -0.1, 0, 4.0], [0, 0, 0.08, 0], [0, 0, 0, 1]])
    shapes = {
        "polygon": shapely.Polygon([(3, 3), (44, 5), (40, 37), (6, 33)], [[(15, 12), (15, 25), (30, 25), (30, 12)]]),
        "corner": shapely.box(-5, -5, 20, 22),
    }
    g.index["transform"] = transform.tolist()
    g.index["shapes"] = {name: json.loads(json.dumps(shapely.geometry.mapping(s))) for name, s in shapes.items()}
    g.index["whole"], g.index["holes"] = g.put(whole), g.put(holes)

    volume = np.full((12, 40, 48), -1, np.int16)
    volume[:3][:, body] = 1
    volume[3:9][:, body] = -2
    volume[3:5, 12:16, 8:14] = -1  # a cavity
    volume[9:][:, body] = 2
    relief = np.full((10, 40, 48), -1, np.int16)
    relief[:4][:, body] = -2
    relief[4:6][:, body & (x < 20)] = 0
    relief[4:8][:, body & (x >= 20)] = -2
    relief[8:10][:, body & (x >= 20) & (x < 36)] = 3
    volumes = {"flat": volume, "relief": relief}
    g.index["volumes"] = {name: g.put(v) for name, v in volumes.items()}
    flat = {"backing_metadata": {"is_relief": False, "backing_z_range": [3, 8]}, "total_layers": 12}
    raised = {"backing_metadata": {"is_relief": True, "backing_z_range": [0, 7]}, "total_layers": 10}
    outer = {"enable_outline": True, "outline_width": 0.4}
    both = {**outer, "enable_inner_outline": True, "inner_outline_width": 0.1}
    inner = {"enable_outline": False, "enable_inner_outline": True, "inner_outline_width": 0.2}
    split = {"separate_backing": True}
    wide = np.zeros_like(body)
    wide[4:36, 5:44] = True
    half = [0, 0, 65, 90]
    tile = {"bounds": [0.0, 0.0, 0.5, 1.0], "exterior": [True, True, False, True], "label": "A1"}
    inside = {"bounds": [0.25, 0.2, 0.75, 0.8], "exterior": [False] * 4, "label": "B2"}
    cases = {
        "outer": outer, "both": both, "inner": inner, "none": {},
        "split": {**outer, **split}, "split_both": {**both, **split},
        "through": {**both, **split, "outline_through_backing": True},
        "backing_mask": {**both, **split, "backing_mask": wide},
        "edges": {**outer, **split, "z_edges": [0, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 16]},
        "relief": {**outer, "volume": "relief"}, "relief_split": {**both, **split, "volume": "relief"},
        "relief_through": {**outer, **split, "outline_through_backing": True, "volume": "relief"},
        "relief_edges": {**outer, **split, "volume": "relief", "z_edges": [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12]},
        "polygon": {**outer, **split, "boundary": "polygon"}, "polygon_both": {**both, "boundary": "polygon"},
        "corner": {**both, **split, "boundary": "corner"},
        "ring": {**outer, **split, "outline_ring": np.pad(wide & ~body, 5)},
        "ring_boundary": {**outer, "boundary": "corner", "outline_ring": np.pad(wide & ~body, 5)},
        "empty": {**outer, **split, "mask_solid": np.zeros_like(body)},
        "tile": {**outer, **split, "crop": tile}, "tile_both": {**both, **split, "crop": tile},
        "tile_holes": {**both, **split, "crop": {**tile, "holes": True}},
        "tile_pixels": {**both, "crop": {**tile, "pixel_bounds": half}},
        "tile_inside": {**both, "crop": {**inside, "pixel_bounds": [33, 18, 98, 72]}},
        "tile_boundary": {**both, "boundary": "corner", "crop": inside},
        "tile_schedule": {**both, **split, "crop": {**tile, "schedule": [15, [[2, 3], [3, 4], [7, 9]]]}},
        "envelope": {**outer, **split, "crop": {"label": "C1", "source": np.pad(wide, 5)}},
        "bad_envelope": {**outer, "crop": {"label": "C1", "source": wide}},
        "bad_holes": {**both, "crop": {**tile, "holes": np.zeros((3, 4), bool)}},
        "zero_scale": {**outer, "pixel_scale": 0.0},
    }
    path, holes_path = "frame.npy", "holes.npy"
    g.index["prepare"] = {}
    for name, extra in cases.items():
        extra = dict(extra)
        source = extra.pop("volume", "flat")
        ctx = {"mask_solid": body, "pixel_scale": 0.1, **(raised if source == "relief" else flat), **extra}
        entry = g.index["prepare"][name] = {"input": g.put(ctx), "volume": source}
        ctx["full_matrix"] = volumes[source]
        edges = np.array(ctx.pop("z_edges"), np.int64) if "z_edges" in ctx else None
        ctx["voxel_z_edges"] = edges
        ctx["boundary_geometry"] = shapes.get(ctx.pop("boundary", None))
        with TemporaryDirectory() as folder:
            if crop := ctx.pop("crop", None):
                crop = dict(crop)
                np.save(f"{folder}/{path}", crop.pop("source", whole))
                if (kept := crop.pop("holes", None)) is not None:
                    np.save(f"{folder}/{holes_path}", holes if kept is True else kept)
                    crop["holes_path"] = f"{folder}/{holes_path}"
                ctx["frame_crop"] = {"path": f"{folder}/{path}", **crop}
            try:
                frame = rf.prepare_raster_frame(ctx)
            except Exception as error:  # noqa: BLE001
                entry |= {"error": type(error).__name__, "message": str(error)}
                continue
        entry["result"] = {"body": g.out(frame.body), "ring": g.out(frame.ring), "pad": frame.pad,
                           "bands": [[b.owner, b.start, b.stop] for b in frame.bands]}
        entry["meshes"] = {owner: mesh_entry(g, frame.mesh(owner, transform)) for owner in ("backing", "outline")}
        entry["backing"] = {}
        for label, mesher in {"voxel": mg.VoxelMesher(), "plain": mg.HighFidelityMesher(disable_material_dilation=True),
                              "dilated": mg.HighFidelityMesher(disable_material_dilation=False)}.items():
            entry["backing"][label] = mesh_entry(g, mesher.generate_backing_mesh(
                volumes[source], 40, z_edges=edges, frame=frame))

    g.index["tile"] = []
    r = rng(5)
    for index in range(60):
        height, width = (int(v) for v in r.integers(3, 30, 2))
        px = [0, 0, 130, 90] if index % 4 == 0 else [int(v) for v in (
            r.integers(0, 60), r.integers(0, 40), r.integers(61, 131), r.integers(41, 91))]
        args = {"radius": int(r.integers(0, 6)), "inner_radius": [None, 0, 1, 4][index % 4],
                "bounds": [px[0] / 130, px[1] / 90, px[2] / 130, px[3] / 90], "exterior": (r.random(4) < 0.5).tolist(),
                "pixel_bounds": px if index % 3 else None, "holes": index % 5 > 0}
        tile_body = r.random((height, width)) < 0.6
        g.index["tile"].append({"body": g.put(tile_body), **args, **g.call(
            rf.tile_frame_mask, tile_body, args["radius"], whole, args["bounds"], args["exterior"],
            inner_radius=args["inner_radius"], holes=holes if args["holes"] else None, pixel_bounds=args["pixel_bounds"])})

    g.index["schedule"] = []
    base = s06_inputs()
    cache = {k: base[k] for k in ("material_matrix", "mask_solid", "matched_rgb")}
    wider = np.zeros_like(cache["mask_solid"])
    wider[1:19, 1:23] = True
    gray = rng(6).integers(0, 256, (20, 24), dtype=np.uint8)
    caches = {
        "plain": {}, "archive": {"material_source": "material_archive"}, "backing": {"backing_mask": wider},
        "identity": {"height_identity_rgb": np.full_like(cache["matched_rgb"], (17, 34, 51))},
        "missing_layers": {"material_matrix": np.where(cache["material_matrix"] == 1, -1, cache["material_matrix"])},
        "empty": {"mask_solid": np.zeros_like(cache["mask_solid"])},
    }
    heights = {"#ff0000": 2.0, "112233": 1.0, "#0000FF": 0.3}
    runs = [{"heights": None}, {"heights": {}}, {"heights": heights}, {"heights": heights, "global_max_height": 1.4},
            {"heights": None, "grayscale": gray}, {"heights": None, "grayscale": gray, "maximum": 0.4},
            {"heights": heights, "grayscale": gray[:13, :9], "maximum": 3.0}, {"heights": heights, "thickness": 0.2, "pitch": 0.12}]
    for name, extra in caches.items():
        for options in runs:
            values = {"thickness": 1.2, "pitch": 0.08, **options}
            result = rf.relief_frame_schedule({**cache, **extra}, **values)
            g.index["schedule"].append({"cache": g.put({**cache, **extra}), "options": g.put(values),
                                        "result": json.loads(json.dumps(result))})
    return g


def differences(old, new, path: str = "") -> Iterator[tuple[str, Any, Any]]:
    if type(old) is type(new) is dict:
        for key in {**old, **new}:
            yield from differences(old.get(key), new.get(key), f"{path}/{key}")
    elif type(old) is type(new) is list and len(old) == len(new):
        for index, pair in enumerate(zip(old, new)):
            yield from differences(*pair, f"{path}/{index}")
    elif old != new:
        yield path, old, new


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--only", action="append")
    parser.add_argument("--show", type=int, default=20, help="differences to print for each group")
    args = parser.parse_args()
    different = []
    makers = {f.__name__: f for f in (kernels, layers, meshes, voxels, generators, images, text, validation, formats, boundary, auxiliary, large, scales, frames)}
    if not HAS_PYTHON_KERNELS and not args.only:
        makers = {name: maker for name, maker in makers.items() if name not in ("kernels", "meshes", "validation", "images")}
    for name in args.only or makers:
        deterministic()
        g = makers[name]()
        index = json.loads(json.dumps(g.index, ensure_ascii=False, allow_nan=False))
        if args.check:
            saved = json.loads((OUT / f"{g.name}.json").read_text(encoding="utf-8"))
            same = index == saved
            print(f"{g.name}: {'same' if same else 'DIFFERENT'}", flush=True)
            for path, old, new in itertools.islice(differences(saved, index), args.show):
                print(f"  {path}: {json.dumps(old, ensure_ascii=False)[:160]} -> {json.dumps(new, ensure_ascii=False)[:160]}")
            if not same:
                different.append(g.name)
            continue
        save_json(OUT / f"{g.name}.json", g.index)
        save_npz(OUT / f"{g.name}.npz", **g.arrays)
        sizes = [(OUT / f"{g.name}{s}").stat().st_size // 1024 for s in (".json", ".npz")]
        print(f"{g.name}: {len(g.arrays)} arrays, {sizes} KiB", flush=True)
    if not args.check:
        write_manifest(OUT, source="Upstream e31d78c8 (kernels, mesh, validation and images: ec3df716) outputs for inputs made by gen_rastermesh.py", license="AGPL-3.0-only")
    if different:
        sys.exit(f"not reproducible: {different}")


if __name__ == "__main__":
    main()
