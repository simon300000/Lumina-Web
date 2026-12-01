// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/label.ts against SciPy 1.18.1 (macOS arm64 wheel); tools/oracle/gen_numerics_label.py.
//
// Limits, set before any result of the port had been written or seen. Nothing here may be loosened.
// - label() (E): the number of components, every label, shape and type (int32).
// - find_objects() (E): start and stop of every label, and None (stored as -1) for missing labels.
// - distance_transform_edt() indices (E): the chosen seed of every pixel, including ties.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { distanceTransformIndices, findObjects, label, type IntegerArray, type Shape3 } from '../../src/lib/label.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

interface Expected {
  key: string;
  shape: number[];
  dtype: string;
  sha256: string;
}
interface LabelCase {
  name: string;
  shape: Shape3;
  formula: boolean;
  count: number;
  labels: Expected;
  bounds?: Expected;
}

const cases = fixtureJson('label/cases.json') as {
  label: LabelCase[];
  gaps: Expected;
  edt: { name: string; shape: [number, number]; indices: Expected }[];
};
const inputs = fixtureNpz('label/inputs.npz');
const expected = fixtureNpz('label/expected.npz');

/** Compares with the complete result if there is one, and always with the digest. */
function check(actual: IntegerArray, want: Expected) {
  expect(want.dtype).toBe('int32');
  expect(actual).toBeInstanceOf(Int32Array);
  expect(actual.length).toBe(want.shape.reduce((a, b) => a * b, 1));
  const full = expected[want.key];
  if (full) expect(actual).toEqual(full.data);
  const hash = createHash('sha256').update('<i4|' + want.shape.join(',') + '|');
  hash.update(new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength));
  expect(hash.digest('hex')).toBe(want.sha256);
}

/** (hashed(n, 7) % 100) < 33, as in gen_numerics_label.py. */
function formula(n: number): Uint8Array {
  return Uint8Array.from({ length: n }, (_, i) => {
    let x = (i + 7) >>> 0;
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 15), 0xc2b2ae35);
    return ((x ^ (x >>> 16)) >>> 0) % 100 < 33 ? 1 : 0;
  });
}

describe('scipy.ndimage', () => {
  it.each(cases.label.map((c) => [c.name, c] as const))('label %s', (name, c) => {
    const size = c.shape[0] * c.shape[1] * c.shape[2];
    const { labels, count } = label(c.formula ? formula(size) : inputs['label.' + name].data, c.shape);
    expect(count).toBe(c.count);
    check(labels, c.labels);
    if (c.bounds) check(findObjects(labels, c.shape), c.bounds);
  });

  it('find_objects marks labels that do not occur', () => {
    const { data, shape } = inputs.gaps;
    check(findObjects(data, shape as [number, number, number]), cases.gaps);
  });

  it.each(cases.edt.map((c) => [c.name, c] as const))('distance_transform_edt %s', (name, c) => {
    const seeds: Uint8Array = inputs['edt.' + name].data;
    check(distanceTransformIndices(seeds.map((v) => 1 - v), ...c.shape), c.indices);
  });
});
