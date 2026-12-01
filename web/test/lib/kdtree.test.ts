// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/kdtree.ts against SciPy 1.18.1 (macOS arm64 wheel); tools/oracle/gen_numerics_kdtree.py.
//
// Limits, set before any result of the port had been seen. Nothing here may be loosened.
// - Tree (E): order of the points, and split_dim, split, start and end of every node in SciPy's order.
// - query() (E): indices, including ties and their order for k > 1, and index n with distance
//   Infinity where there are fewer than k points.
// - query_ball_point() (E): indices in SciPy's traversal order (upstream queries one point at a time,
//   so SciPy does not sort them).
// - Distances: exactly equal (float64_basic_ops, max_abs 0). The wheel computes d*d + s with a fused
//   multiply-add, so the port must as well. x86_64 builds without FMA are not compared.
// - Error classes and messages (E).
import { describe, it } from 'vitest';

describe('KDTree', () => {
  it.todo('matches SciPy');
});
