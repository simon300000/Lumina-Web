// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits for addReduceat(), written before it existed. Everything is level E: the same
// bits as numpy.add.reduceat(a, starts, axis=0) in NumPy 2.5.5 on macOS arm64. -0 equals 0, and NaN only
// has to be in the same position. There is no numeric tolerance.
// Already known when this was written:
// - PyUFunc_Reduceat in NumPy's source: a segment is its first value plus the pairwise sum of the others.
// - A diagnosis of 2,520 random results, and one by the SVG port for 21 segment lengths from 1 to 513.
//   All agreed with that rule. Adding in order, or pairwise from the first value, differs from 3 values
//   on. The SVG port also ran raw_rgba[positions, :3] * weights[:, np.newaxis] 400 times with random
//   input: it was always float64 and (N, 3) in C order. Other layouts are still possible.
// - An example: for 0.1, 0.2 and 0.3 NumPy gives 0.6, and adding in order gives 0.6000000000000001.
// None of these was committed, and none of their data is used here.
// Only for (N, K) float64 values in C order. `starts` must increase strictly, each start must be a
// valid row, and each segment has at least one row. Anything else throws a RangeError, which is a
// programming error: NumPy accepts some of it. The generator checks that the same values in
// Fortran order give the same bits, so callers can copy them to C order.
// The check of the results against 1e-12 * n and its error belong to native_svg_adapter.ts, which tests
// them. Integer reduceat belongs to the mesh port.
// Reference data: tools/oracle/gen_numerics_reduceat.py. It must not be changed to make a test pass.
import { expect, test } from "vitest";
import { addReduceat } from "../../src/lib/np_reduce.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Case = [name: string, lengths: number[], changes: [index: number, value: string][], start: number];

const { results } = fixtureNpz("reduceat/expected.npz");
const { cases } = fixtureJson("reduceat/cases.json") as { cases: Case[] };
const special: Record<string, number> = { nan: NaN, inf: Infinity, "-inf": -Infinity, "-0": -0 };

const value = (i: number, offset = 0) => (Math.imul(i + offset, 2654435761) >>> 0) / 2 ** 32;

function startsOf(lengths: number[]): Uint32Array {
  let next = 0;
  return Uint32Array.from(lengths, (n) => (next += n) - n);
}

test.each(cases)("%s", (_, lengths, changes, start) => {
  const rows = lengths.reduce((total, n) => total + n, 0);
  const data = Float64Array.from({ length: 3 * rows }, (_, i) => value(i) * value(Math.floor(i / 3), 1_000_000));
  for (const [index, text] of changes) data[index] = special[text];
  const copy = data.slice();
  const result = addReduceat(data, startsOf(lengths), 3);
  expect(result).toBeInstanceOf(Float64Array);
  const wanted = (results.data as Float64Array).slice(3 * start, 3 * (start + lengths.length));
  // Adding 0 turns -0 into 0.
  expect(result.map((x) => x + 0)).toEqual(wanted.map((x) => x + 0));
  expect(data).toEqual(copy);
});

test("other input throws", () => {
  const data = new Float64Array(12);
  expect(() => addReduceat(data, [0, 2, 2], 3)).toThrow(RangeError);
  expect(() => addReduceat(data, [0, 3, 2], 3)).toThrow(RangeError);
  expect(() => addReduceat(data, [0, 4], 3)).toThrow(RangeError);
  expect(() => addReduceat(data, [-1, 2], 3)).toThrow(RangeError);
  expect(() => addReduceat(data, [0, 1.5], 3)).toThrow(RangeError);
  expect(() => addReduceat(data, [0, NaN], 3)).toThrow(RangeError);
  expect(() => addReduceat(data, [], 3)).toThrow(RangeError);
  expect(() => addReduceat(data, [0], 5)).toThrow(RangeError);
  expect(() => addReduceat(data, [0], 0)).toThrow(RangeError);
  for (const other of [new Float32Array(12), new Int32Array(12)]) {
    expect(() => addReduceat(other as unknown as Float64Array, [0], 3)).toThrow(RangeError);
  }
});

test("every case is covered", () => {
  expect(cases.length).toBe(6);
  expect(results.shape).toEqual([513 + 11 + 1 + 1 + 7 + 6, 3]);
});
