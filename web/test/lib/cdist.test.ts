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
import { argpartitionRows } from '../../src/lib/np_sort.ts';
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

describe('cdist with argpartitionRows', () => {
  const topk = fixtureJson('label/topk.json') as { name: string; k: number; shape: [number, number]; i: string; d: string }[];
  const arrays = fixtureNpz('label/topk.npz');

  it.each(topk.map((c) => [c.name, c.k, c] as const))('%s, top %i', (name, k, c) => {
    const distances = cdist(arrays[name + '.targets'].data, arrays[name + '.candidates'].data);
    const [rows, columns] = [arrays[name + '.targets'].shape[0], arrays[name + '.candidates'].shape[0]];
    const size = Math.min(k, columns);
    expect([rows, size]).toEqual(c.shape);
    // As in _top_k_candidate_block()
    const indices =
      k >= columns
        ? Int32Array.from({ length: rows * columns }, (_, i) => i % columns)
        : argpartitionRows(distances, rows, columns, k);
    const selected = Float64Array.from(indices, (column, i) => distances[Math.floor(i / size) * columns + column]);
    const digest = (type: string, a: Int32Array | Float64Array) =>
      createHash('sha256').update(`${type}|${rows},${size}|`).update(new Uint8Array(a.buffer)).digest('hex');
    expect(digest('<i4', indices)).toBe(c.i);
    expect(digest('<f8', selected)).toBe(c.d);
  });
});
