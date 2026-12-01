// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/cdist.ts against SciPy 1.18.1 (macOS arm64 wheel); tools/oracle/gen_numerics_label.py.
//
// Limits, set before any result of the port had been written or seen. Nothing here may be loosened.
// - Distances: exactly equal (float64_basic_ops, max_abs 0). NaN and infinities must be in the same
//   places. The wheel's function has no fused multiply-add, unlike its KDTree. x86_64 is not compared.
//
// Added before cdist() and argpartitionRows() had been run together (each already had its own results):
// - _top_k_candidate_rows_blockwise() of material_cache.py: indices and their order (E), and exactly
//   equal distances.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cdist } from '../../src/lib/cdist.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

interface CdistCase {
  name: string;
  d: { key: string; shape: number[]; sha256: string };
}

const cases = fixtureJson('label/cases.json').cdist as CdistCase[];
const expected = fixtureNpz('label/expected.npz');
const inputs = fixtureNpz('label/inputs.npz');

describe('cdist', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', (name, c) => {
    const d = cdist(inputs[`cdist.${name}.a`].data, inputs[`cdist.${name}.b`].data);
    expect(d.length).toBe(c.d.shape[0] * c.d.shape[1]);
    const full = expected[c.d.key];
    // toEqual treats NaN as equal to NaN. NaN bits may differ, so the digest is only for large results.
    if (full) expect(d).toEqual(full.data);
    else {
      const hash = createHash('sha256').update('<f8|' + c.d.shape.join(',') + '|').update(new Uint8Array(d.buffer));
      expect(hash.digest('hex')).toBe(c.d.sha256);
    }
  });
});
