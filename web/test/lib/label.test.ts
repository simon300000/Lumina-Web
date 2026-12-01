// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/label.ts against SciPy 1.18.1 (macOS arm64 wheel); tools/oracle/gen_numerics_label.py.
//
// Limits, set before any result of the port had been written or seen. Nothing here may be loosened.
// - label() (E): the number of components, every label, shape and type (int32).
// - find_objects() (E): start and stop of every label, and None (stored as -1) for missing labels.
// - distance_transform_edt() indices (E): the chosen seed of every pixel, including ties.
import { describe, it } from 'vitest';

describe('scipy.ndimage', () => {
  it.todo('matches SciPy');
});
