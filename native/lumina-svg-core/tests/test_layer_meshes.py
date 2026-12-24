"""Tests for native C++ layer merging and watertight closed-shell extrusion."""

from __future__ import annotations

import gc
import numpy as np
import pytest

import lumina_svg_core


def _pack_regions(regions: list[list[list[list[tuple[int | float, int | float]]]]]):
    """Pack regions[region][poly][ring] -> (xy, ring_offs, poly_offs, region_offs)."""
    xy_list: list[tuple[int | float, int | float]] = []
    ring_offs = [0]
    poly_offs = [0]
    region_offs = [0]
    for region in regions:
        for poly in region:
            for ring in poly:
                xy_list.extend(ring)
                ring_offs.append(len(xy_list))
            poly_offs.append(len(ring_offs) - 1)
        region_offs.append(len(poly_offs) - 1)
    dtype = np.float64 if any(isinstance(v, float) for p in xy_list for v in p) else np.int64
    xy = np.asarray(xy_list, dtype=dtype).reshape((-1, 2))
    return (
        xy,
        np.asarray(ring_offs, dtype=np.int64),
        np.asarray(poly_offs, dtype=np.int64),
        np.asarray(region_offs, dtype=np.int64),
    )


def _assert_watertight_manifold(vertices: np.ndarray, faces: np.ndarray) -> float:
    """Verify every undirected edge is shared by 2 opposite directed edges and no zero-area float32 faces."""
    assert vertices.dtype == np.float32
    assert faces.dtype == np.uint32
    assert len(vertices) > 0 and len(faces) > 0

    v64 = vertices.astype(np.float64)
    tris = v64[faces]
    cross = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    areas2 = np.linalg.norm(cross, axis=1)
    assert np.all(areas2 > 0.0), "Found zero-area triangle in float32 output"

    directed: dict[tuple[int, int], int] = {}
    for f in faces:
        a, b, c = int(f[0]), int(f[1]), int(f[2])
        assert a != b and b != c and c != a
        for u, v in ((a, b), (b, c), (c, a)):
            directed[(u, v)] = directed.get((u, v), 0) + 1

    for (u, v), cnt in directed.items():
        assert cnt == 1, f"Duplicate directed edge {(u, v)}: {cnt}"
        assert directed.get((v, u), 0) == 1, f"Missing opposite edge for {(u, v)}"

    # Signed volume via divergence theorem
    vol6 = np.sum(np.einsum("ij,ij->i", tris[:, 0], np.cross(tris[:, 1], tris[:, 2])))
    assert vol6 > 0.0
    return float(vol6 / 6.0)


def test_simple_polygon_and_lifetime() -> None:
    regions = [[[[(0, 0), (1000, 0), (1000, 500), (0, 500)]]]]
    xy, ro, po, rgo = _pack_regions(regions)
    runs = np.asarray([[0, 2, 0, 1]], dtype=np.int64)
    z = np.asarray([0.0, 0.24], dtype=np.float64)

    res = lumina_svg_core.build_layer_meshes(xy, ro, po, rgo, runs, z, 0.001, workers=1)
    assert res.slot_indices.tolist() == [2]
    assert len(res.slots) == 1
    slot = res.slots[0]
    verts = slot.vertices
    faces = slot.faces
    ranges = slot.component_ranges
    del slot, res
    gc.collect()

    assert not verts.flags.writeable
    assert not faces.flags.writeable
    assert ranges.tolist() == [[0, 8, 0, 12]]
    vol = _assert_watertight_manifold(verts, faces)
    assert vol == pytest.approx(1.0 * 0.5 * 0.24, rel=1e-5)


def test_holed_polygon_and_island_in_hole() -> None:
    outer = [(0, 0), (1000, 0), (1000, 1000), (0, 1000)]
    hole = [(200, 200), (200, 800), (800, 800), (800, 200)]
    island = [(400, 400), (600, 400), (600, 600), (400, 600)]
    regions = [[[outer, hole], [island]]]
    xy, ro, po, rgo = _pack_regions(regions)
    runs = np.asarray([[0, 0, 0, 1]], dtype=np.int64)
    z = np.asarray([0.0, 0.5], dtype=np.float64)

    res = lumina_svg_core.build_layer_meshes(xy, ro, po, rgo, runs, z, 0.001, workers=2)
    slot = res.slots[0]
    assert slot.component_count == 2
    assert slot.hole_count == 1
    vol = _assert_watertight_manifold(slot.vertices, slot.faces)
    expected_area = (1.0 - 0.36 + 0.04)
    assert vol == pytest.approx(expected_area * 0.5, rel=1e-5)


def test_point_contact_hole_splits_fans_watertight() -> None:
    # Hole touches outer boundary at (500, 0) and (500, 1000) -> 2 contact aliases
    outer = [(0, 0), (1000, 0), (1000, 1000), (0, 1000)]
    hole_a = [(500, 0), (250, 400), (750, 400)]
    regions = [[[outer, hole_a]]]
    xy, ro, po, rgo = _pack_regions(regions)
    runs = np.asarray([[0, 0, 0, 1]], dtype=np.int64)
    z = np.asarray([0.0, 0.2], dtype=np.float64)

    res = lumina_svg_core.build_layer_meshes(xy, ro, po, rgo, runs, z, 0.001, workers=1)
    slot = res.slots[0]
    vol = _assert_watertight_manifold(slot.vertices, slot.faces)
    expected_area = 1.0 - 0.5 * 0.5 * 0.4
    assert vol == pytest.approx(expected_area * 0.2, rel=1e-5)


def test_fast_edge_cancel_and_overlap_fallback() -> None:
    # Two adjacent non-overlapping squares sharing edge x=500 with collinear midpoint (500, 250)
    r0 = [[[(0, 0), (500, 0), (500, 250), (500, 500), (0, 500)]]]
    r1 = [[[(500, 0), (1000, 0), (1000, 500), (500, 500), (500, 250)]]]
    xy, ro, po, rgo = _pack_regions([r0, r1])
    runs = np.asarray([[0, 0, 0, 1], [1, 0, 0, 1]], dtype=np.int64)
    z = np.asarray([0.0, 0.16], dtype=np.float64)

    res = lumina_svg_core.build_layer_meshes(xy, ro, po, rgo, runs, z, 0.001, workers=1, allow_overlap=False)
    assert res.fast_merge_groups == 1
    assert res.clipper_merge_groups == 0
    slot = res.slots[0]
    assert slot.component_count == 1
    vol = _assert_watertight_manifold(slot.vertices, slot.faces)
    assert vol == pytest.approx(1.0 * 0.5 * 0.16, rel=1e-5)

    # Overlapping squares: fast path detects overlap and falls back to Clipper2 NonZero
    ov0 = [[[(0, 0), (600, 0), (600, 500), (0, 500)]]]
    ov1 = [[[(400, 0), (1000, 0), (1000, 500), (400, 500)]]]
    xy2, ro2, po2, rgo2 = _pack_regions([ov0, ov1])
    res2 = lumina_svg_core.build_layer_meshes(xy2, ro2, po2, rgo2, runs, z, 0.001, workers=1, allow_overlap=False)
    assert res2.clipper_merge_groups == 1
    vol2 = _assert_watertight_manifold(res2.slots[0].vertices, res2.slots[0].faces)
    assert vol2 == pytest.approx(1.0 * 0.5 * 0.16, rel=1e-5)


def test_vertical_coalescing_and_non_welding_disjoint_z() -> None:
    # Region 0 on z=[0,1] and z=[1,2] -> coalesces to [0,2]
    # Region 0 also on z=[3,4] -> separate component (no welding across gap [2,3])
    # Region 1 (different footprint) on z=[2,3] -> separate component
    r0 = [[[(0, 0), (1000, 0), (1000, 1000), (0, 1000)]]]
    r1 = [[[(0, 0), (500, 0), (500, 1000), (0, 1000)]]]
    xy, ro, po, rgo = _pack_regions([r0, r1])
    runs = np.asarray([
        [0, 1, 0, 1],
        [0, 1, 1, 2],
        [0, 1, 3, 4],
        [1, 1, 2, 3],
    ], dtype=np.int64)
    z = np.asarray([0.0, 0.08, 0.16, 0.24, 0.32], dtype=np.float64)

    res = lumina_svg_core.build_layer_meshes(xy, ro, po, rgo, runs, z, 0.001, workers=2)
    assert res.coalesced_slab_count == 1
    slot = res.slots[0]
    assert slot.component_count == 3
    vol = _assert_watertight_manifold(slot.vertices, slot.faces)
    assert vol == pytest.approx(1.0 * 0.16 + 0.5 * 0.08 + 1.0 * 0.08, rel=1e-5)


def test_float64_input_and_subpixel_slit() -> None:
    # 10mm x 10mm with a 0.05mm slit
    outer = [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)]
    slit = [(2.0, 4.975), (2.0, 5.025), (8.0, 5.025), (8.0, 4.975)]
    xy, ro, po, rgo = _pack_regions([[[outer, slit]]])
    runs = np.asarray([[0, 0, 0, 1]], dtype=np.int64)
    z = np.asarray([0.0, 0.2], dtype=np.float64)
    grid_mm = 1.0 / 8192.0

    res = lumina_svg_core.build_layer_meshes(xy, ro, po, rgo, runs, z, grid_mm, workers=1)
    vol = _assert_watertight_manifold(res.slots[0].vertices, res.slots[0].faces)
    assert vol == pytest.approx((100.0 - 6.0 * 0.05) * 0.2, rel=1e-4)


def test_multithread_byte_identical_determinism() -> None:
    regions = []
    runs_list = []
    for idx in range(24):
        x0 = (idx % 6) * 2000
        y0 = (idx // 6) * 2000
        ext = [(x0, y0), (x0 + 1500, y0), (x0 + 1500, y0 + 1500), (x0, y0 + 1500)]
        hole = [(x0 + 300, y0 + 300), (x0 + 300, y0 + 1200), (x0 + 1200, y0 + 1200), (x0 + 1200, y0 + 300)]
        regions.append([[ext, hole]])
        runs_list.append([idx, idx % 4, 0, 1])
    xy, ro, po, rgo = _pack_regions(regions)
    runs = np.asarray(runs_list, dtype=np.int64)
    z = np.asarray([0.0, 0.16], dtype=np.float64)

    r1 = lumina_svg_core.build_layer_meshes(xy, ro, po, rgo, runs, z, 0.001, workers=1)
    r4 = lumina_svg_core.build_layer_meshes(xy, ro, po, rgo, runs, z, 0.001, workers=4)
    r8 = lumina_svg_core.build_layer_meshes(xy, ro, po, rgo, runs, z, 0.001, workers=8)

    assert r1.slot_indices.tolist() == r4.slot_indices.tolist() == r8.slot_indices.tolist()
    for s1, s4, s8 in zip(r1.slots, r4.slots, r8.slots, strict=True):
        assert s1.vertices.tobytes() == s4.vertices.tobytes() == s8.vertices.tobytes()
        assert s1.faces.tobytes() == s4.faces.tobytes() == s8.faces.tobytes()
        assert s1.component_ranges.tobytes() == s4.component_ranges.tobytes() == s8.component_ranges.tobytes()
        _assert_watertight_manifold(s4.vertices, s4.faces)


def test_empty_and_invalid_inputs_rejected() -> None:
    # Empty region + empty runs
    xy, ro, po, rgo = _pack_regions([[]])
    z = np.asarray([0.0, 0.1], dtype=np.float64)
    res = lumina_svg_core.build_layer_meshes(
        xy, ro, po, rgo, np.zeros((0, 4), dtype=np.int64), z, 0.001, workers=1
    )
    assert len(res.slots) == 0

    # Run referencing empty region -> empty result
    res_empty = lumina_svg_core.build_layer_meshes(
        xy, ro, po, rgo, np.asarray([[0, 0, 0, 1]], dtype=np.int64), z, 0.001, workers=1
    )
    assert len(res_empty.slots) == 0

    # Invalid region index
    with pytest.raises(ValueError):
        lumina_svg_core.build_layer_meshes(
            xy, ro, po, rgo, np.asarray([[1, 0, 0, 1]], dtype=np.int64), z, 0.001, workers=1
        )
    # Invalid z0 >= z1
    with pytest.raises(ValueError):
        lumina_svg_core.build_layer_meshes(
            xy, ro, po, rgo, np.asarray([[0, 0, 1, 1]], dtype=np.int64), z, 0.001, workers=1
        )
    # Invalid grid_mm
    with pytest.raises(ValueError):
        lumina_svg_core.build_layer_meshes(
            xy, ro, po, rgo, np.zeros((0, 4), dtype=np.int64), z, 0.0, workers=1
        )
    # Coordinate exceeding safe int64 multiplication bound (> 2^28)
    big = 1 << 29
    big_xy, big_ro, big_po, big_rgo = _pack_regions([[[[(0, 0), (big, 0), (big, 100), (0, 100)]]]])
    with pytest.raises(ValueError):
        lumina_svg_core.build_layer_meshes(
            big_xy, big_ro, big_po, big_rgo, np.asarray([[0, 0, 0, 1]], dtype=np.int64), z, 0.001, workers=1
        )
