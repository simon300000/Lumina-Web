// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits for std() and average(), written before they existed. Everything is level E:
// - Results must be bit-identical to NumPy 2.5.5 on macOS arm64. -0 equals 0, and NaN only has to be
//   in the same position (tests/fixtures/tolerances.json). There is no numeric tolerance.
// - std() of float32 is float32, of everything else float64. Empty input gives NaN, without
//   NumPy's warning (see np_reduce.test.ts).
// - average() is only used with one-dimensional, contiguous float64 values and weights. The
//   weights are always 1 (gray_normalization.py) or pixel counts above 0 that were checked
//   (material_dynamic_solver.py), and there is at least one value. Their sum is never 0, so
//   NumPy's ZeroDivisionError is not needed.
// - ddof, out, where, dtype and keepdims are not supported: see np_reduce.test.ts.
// The squared differences are in a new array, whose layout NumPy chooses from that of the input. The
// layout of some upstream inputs is not known yet, so the std() cases cover the same kinds of
// layouts as those of sum().
// Reference data: tools/oracle/gen_numerics_reduce_std.py. It must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { average, std } from "../../src/lib/np_reduce.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Expected = [start: number, length: number] | [length: number, hash: string];
type StdCase = [
  input: string, shape: number[], strides: number[], offset: number, axes: number[] | null,
  dtype: string, expected: Expected,
];
type AverageCase = [input: string, start: number, weights: string, weightStart: number, length: number];

const inputs = fixtureNpz("reduce/inputs.npz");
const saved = fixtureNpz("reduce_std/expected.npz");
const cases = fixtureJson("reduce_std/cases.json") as { std: StdCase[]; average: AverageCase[] };

/** The bits of each value as float64, with one zero and one NaN. */
function bits(values: ArrayLike<number>): BigUint64Array {
  const out = new BigUint64Array(Float64Array.from(values, (x) => x + 0).buffer);
  for (let i = 0; i < out.length; i++) if (Number.isNaN(values[i])) out[i] = 0x7ff8000000000000n;
  return out;
}

/** Describes the difference, or returns undefined. */
function difference(item: StdCase): string | undefined {
  const [input, shape, strides, offset, axes, dtype, expected] = item;
  const result = std({ data: inputs[input].data, shape, strides, offset }, axes ?? undefined);
  const label = JSON.stringify(item.slice(0, 5));
  if ((typeof result === "number") !== (axes === null)) return `${label}: wrong kind of result`;
  const values = typeof result === "number" ? [result] : result;
  if (typeof result !== "number" && !(result instanceof (dtype === "float32" ? Float32Array : Float64Array))) {
    return `${label}: wrong type`;
  }
  if (typeof expected[1] === "string") {
    const hash = createHash("sha256").update(new Uint8Array(bits(values).buffer)).digest("hex");
    return values.length === expected[0] && hash === expected[1] ? undefined : `${label}: wrong hash`;
  }
  const wanted = saved.std.data.slice(expected[0], expected[0] + expected[1]) as Float64Array;
  if (values.length === wanted.length && bits(values).join() === bits(wanted).join()) return undefined;
  return `${label}: ${Array.from(values)} instead of ${Array.from(wanted)}`;
}

test.each([...new Set(cases.std.map(([name]) => name))])("std of %s", (name) => {
  const failures = cases.std.filter((item) => item[0] === name).map(difference).filter((text) => text !== undefined);
  expect({ failed: failures.length, first: failures.slice(0, 5) }).toEqual({ failed: 0, first: [] });
});

test.each([...new Set(cases.average.map(([name]) => name))])("average of %s", (name) => {
  const counts = Float64Array.from(inputs.uint16.data as Uint16Array, (x) => 1 + (x % 5000));
  const all: Record<string, Float64Array> = { ones: new Float64Array(2000).fill(1), counts, f8: inputs.f8.data };
  const failures = cases.average.flatMap(([input, start, weights, weightStart, length], i) => {
    if (input !== name) return [];
    const result = average(
      inputs[input].data.slice(start, start + length), all[weights].slice(weightStart, weightStart + length),
    );
    const wanted = saved.average.data[i] as number;
    return bits([result])[0] === bits([wanted])[0] ? [] : [`${weights} ${length}: ${result} instead of ${wanted}`];
  });
  expect({ failed: failures.length, first: failures.slice(0, 5) }).toEqual({ failed: 0, first: [] });
});

test("flat arrays, and inputs are not changed", () => {
  for (const name of ["f8", "f4", "uint8"]) {
    const data = inputs[name].data.slice(0, 1000);
    const copy = data.slice();
    expect(std(data)).toBe(std({ data, shape: [1000], strides: [1], offset: 0 }));
    expect(std({ data, shape: [100, 10] }, -1)).toEqual(std({ data, shape: [100, 10], strides: [10, 1] }, [1]));
    expect(data).toEqual(copy);
  }
});

test("every case is covered", () => {
  expect([cases.std.length, cases.average.length]).toEqual([3067, 534]);
  expect(saved.average.data.length).toBe(534);
});
