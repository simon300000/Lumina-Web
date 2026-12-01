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
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ValueError } from '../../src/engine/errors.ts';
import { CKDTree, KDTree } from '../../src/lib/kdtree.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

interface Expected {
  key: string;
  shape: number[];
  sha256: string;
}
interface Case {
  name: string;
  kind: 'KDTree' | 'cKDTree';
  n: number;
  formula: boolean;
  indices: Expected;
  nodes: Record<'dim' | 'split' | 'start' | 'end', Expected>;
  queries: { k: number; d: Expected; i: Expected }[];
  balls: { r: number; counts: Expected; i: Expected }[];
}

const { cases, errors, shapes } = fixtureJson('kdtree/cases.json') as {
  cases: Case[];
  errors: Record<string, [string, string]>;
  shapes: Record<string, number[]>;
};
const inputs = fixtureNpz('kdtree/inputs.npz');
const expected = fixtureNpz('kdtree/expected.npz');

/** uint32 values, as in gen_numerics_kdtree.py. */
function hashed(n: number, seed: number): Uint32Array {
  return Uint32Array.from({ length: n }, (_, i) => {
    let x = (i + seed) >>> 0;
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 15), 0xc2b2ae35);
    return x ^ (x >>> 16);
  });
}
const formulas: Record<string, () => [Float64Array, Float64Array]> = {
  formula_u8_40000: () => [
    Float64Array.from(hashed(120000, 1), (v) => v >>> 24),
    Float64Array.from(hashed(15000, 2_000_000), (v) => v >>> 24),
  ],
  formula_f64_40000: () => [
    Float64Array.from(hashed(120000, 3_000_000), (v) => v / 2 ** 24),
    Float64Array.from(hashed(15000, 4_000_000), (v) => v / 2 ** 24),
  ],
};
const load = (name: string): [ArrayLike<number>, ArrayLike<number>] =>
  formulas[name]?.() ?? [inputs[name + '.points'].data, inputs[name + '.queries'].data];

/** Compares with the complete result if there is one, then with the digest. */
function check(actual: Int32Array | Float64Array, want: Expected) {
  expect(actual.length).toBe(want.shape.reduce((a, b) => a * b, 1));
  // Signed zeros are equal (E).
  const values = actual instanceof Float64Array ? actual.map((v) => v + 0) : actual;
  const full = expected[want.key];
  if (full) expect(values).toEqual(full.data.map((v: number) => v + 0));
  else {
    const head = (values instanceof Float64Array ? '<f8' : '<i4') + '|' + want.shape.join(',') + '|';
    const hash = createHash('sha256').update(head).update(new Uint8Array(values.buffer, values.byteOffset, values.byteLength));
    expect(hash.digest('hex')).toBe(want.sha256);
  }
}

const make = (kind: string, points: ArrayLike<number>) => (kind === 'KDTree' ? new KDTree(points) : new CKDTree(points));

describe('KDTree', () => {
  it.each(cases.map((c) => [c.name, c.kind, c] as const))('%s (%s)', (name, kind, c) => {
    const [points, queries] = load(name);
    const tree = make(kind, points);
    expect(tree.n).toBe(c.n);
    check(tree.indices, c.indices);
    check(tree.splitDim, c.nodes.dim);
    check(tree.split, c.nodes.split);
    check(tree.start, c.nodes.start);
    check(tree.end, c.nodes.end);
    for (const q of c.queries) {
      const { distances, indices } = tree.query(queries, q.k);
      check(indices, q.i);
      check(distances, q.d);
    }
    for (const ball of c.balls) {
      const rows = Array.from({ length: Math.min(20, queries.length / 3) }, (_, i) =>
        tree.queryBallPoint([queries[3 * i], queries[3 * i + 1], queries[3 * i + 2]], ball.r),
      );
      check(Int32Array.from(rows, (r) => r.length), ball.counts);
      check(Int32Array.from(rows.flat()), ball.i);
    }
  });

  it('gives the same results when queries are divided', () => {
    const [points, queries] = load('near_ties');
    const tree = new KDTree(points);
    const q = Float64Array.from(queries);
    const whole = tree.query(q, 12);
    const parts = [tree.query(q.subarray(0, 21), 12), tree.query(q.subarray(21), 12)];
    expect(parts.flatMap((p) => [...p.indices])).toEqual([...whole.indices]);
    expect(parts.flatMap((p) => [...p.distances])).toEqual([...whole.distances]);
  });

  it('uses flat results for every shape', () => {
    const tree = new KDTree(inputs['sorted.points'].data);
    const rows = { point: 1, row: 1, rows: 2 };
    for (const [label, count] of Object.entries(rows)) {
      for (const k of [1, 2]) {
        const size = shapes[`${label}_k${k}`].reduce((a, b) => a * b, 1);
        expect(tree.query(new Float64Array(3 * count), k).indices.length).toBe(size);
      }
    }
  });

  it('rejects the same input', () => {
    const tree = new KDTree(new Float64Array(9));
    const run = (label: string, call: () => unknown) => {
      const [name, message] = errors[label];
      expect(name).toBe('ValueError');
      let caught: unknown;
      try {
        call();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ValueError);
      expect((caught as Error).message).toBe(message);
    };
    for (const [label, bad] of [['nan', NaN], ['inf', Infinity], ['neg_inf', -Infinity]] as const) {
      run('points_' + label, () => new KDTree([1, bad, 2]));
      run('queries_' + label, () => tree.query([1, bad, 2]));
      run('ball_' + label, () => tree.queryBallPoint([1, bad, 2], 1));
    }
    run('k0', () => tree.query(new Float64Array(6), 0));
  });
});
