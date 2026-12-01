// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/csgraph.ts against SciPy 1.18.1 (macOS arm64 wheel); tools/oracle/gen_numerics_label.py.
//
// Limits, set before any result of the port had been written or seen. Nothing here may be loosened.
// - Component count and the label of every vertex (E), with directed=False. Self-loops, isolated
//   vertices and repeated edges are included; edges still connect when their uint8 weight wraps to 0.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { connectedComponents } from '../../src/lib/csgraph.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

interface GraphCase {
  name: string;
  n: number;
  count: number;
  labels: { key: string; dtype: string; sha256: string };
}

const cases = fixtureJson('label/cases.json').graph as GraphCase[];
const expected = fixtureNpz('label/expected.npz');
const inputs = fixtureNpz('label/inputs.npz');

describe('connectedComponents', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', (name, c) => {
    const { count, labels } = connectedComponents(c.n, inputs[`graph.${name}.first`].data, inputs[`graph.${name}.second`].data);
    expect(count).toBe(c.count);
    expect(c.labels.dtype).toBe('int32');
    expect(labels).toBeInstanceOf(Int32Array);
    expect(labels.length).toBe(c.n);
    const full = expected[c.labels.key];
    if (full) expect(labels).toEqual(full.data);
    const hash = createHash('sha256').update(`<i4|${c.n}|`).update(new Uint8Array(labels.buffer));
    expect(hash.digest('hex')).toBe(c.labels.sha256);
  });
});
