// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/cdist.ts against SciPy 1.18.1 (macOS arm64 wheel); tools/oracle/gen_numerics_label.py.
//
// Limits, set before any result of the port had been written or seen. Nothing here may be loosened.
// - Distances: exactly equal (float64_basic_ops, max_abs 0). NaN and infinities must be in the same
//   places. The wheel's function has no fused multiply-add, unlike its KDTree. x86_64 is not compared.
import { describe, it } from 'vitest';

describe('cdist', () => {
  it.todo('matches SciPy');
});
