// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/sobol.ts against scipy.stats.qmc.Sobol of SciPy 1.18.1 (macOS arm64 wheel);
// tools/oracle/gen_numerics_sobol.py.
//
// Limits, set before the port had been written or run. Everything is level E and nothing may be loosened:
// - Direction numbers of the first 30 dimensions: identical integers.
// - Points: identical float64 bits and shapes, for every seed, dimension and division into calls.
// - The number of points generated after every call, including calls that fail.
// - Error classes and messages, including a negative seed and the end of the 2**30 points.
// There is no numeric tolerance. The warning for a first random(n) that is not a power of two is not
// ported: upstream never triggers it. The points of such calls are still compared.
// Only d from 1 to 30, scramble=True, the default 30 bits and integer seeds are supported, because
// upstream uses nothing else. fast_forward() is only needed to test the end of the sequence.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ValueError } from '../../src/engine/errors.ts';
import { DIRECTION_NUMBERS, Sobol } from '../../src/lib/sobol.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

interface Call {
  op: 'random' | 'random_base2' | 'fast_forward';
  n: number;
  shape?: [number, number];
  sha256?: string;
  key?: string;
  error?: [string, string];
  num_generated: number;
}

const cases = fixtureJson('sobol/cases.json') as { d: number; seed: string; calls: Call[]; error?: [string, string] }[];
const expected = fixtureNpz('sobol/expected.npz');

const bits = (a: Float64Array) => new BigUint64Array(a.buffer, a.byteOffset, a.length);

function expectError(error: [string, string], call: () => unknown) {
  expect(error[0]).toBe('ValueError');
  let caught: unknown;
  try {
    call();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ValueError);
  expect((caught as Error).message).toBe(error[1]);
}

describe('Sobol', () => {
  it('has the same direction numbers', () => {
    const { poly, vinit } = expected;
    const width = vinit.shape[1];
    expect(poly.shape).toEqual([DIRECTION_NUMBERS.length + 1]);
    DIRECTION_NUMBERS.forEach(([p, ...initial], i) => {
      expect(p).toBe(poly.data[i + 1]);
      const row = Array.from(vinit.data.subarray((i + 1) * width, (i + 2) * width));
      expect([...initial, ...new Array(width - initial.length).fill(0)]).toEqual(row);
    });
  });

  it.each(cases.map((c, i) => [i, c.d, c.seed, c] as const))('case %i: d=%i, seed=%s', (_i, d, seed, c) => {
    if (c.error) {
      expectError(c.error, () => new Sobol(d, BigInt(seed)));
      return;
    }
    const engine = new Sobol(d, BigInt(seed));
    for (const { op, n, shape, sha256, key, error, num_generated } of c.calls) {
      const run = () => (op === 'random' ? engine.random(n) : op === 'random_base2' ? engine.randomBase2(n) : engine.fastForward(n));
      if (error) expectError(error, run);
      else {
        const points = run();
        if (shape) {
          const values = points as Float64Array;
          expect(values.length).toBe(shape[0] * shape[1]);
          if (key) expect(bits(values)).toEqual(bits(expected[key].data));
          const hash = createHash('sha256').update('<f8|' + shape.join(',') + '|');
          hash.update(new Uint8Array(values.buffer, values.byteOffset, values.byteLength));
          expect(hash.digest('hex')).toBe(sha256);
        }
      }
      expect(engine.generated).toBe(num_generated);
    }
  });

  it('accepts safe integers and bigints as the seed', () => {
    expect(new Sobol(5, 17).random(8)).toEqual(new Sobol(5, 17n).random(8));
  });
});
