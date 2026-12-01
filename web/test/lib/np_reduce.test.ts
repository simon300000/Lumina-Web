// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits for sum() and mean(), written before np_reduce.ts existed. Everything is level E:
// - Float64 and float32 results must be bit-identical to NumPy 2.5.5 on macOS arm64. -0 equals 0,
//   and NaN only has to be in the same position (tests/fixtures/tolerances.json). No tolerance.
// - float32 input gives float32 results. Integer and bool sums must be exact and their means must
//   be float64. Sums are numbers, so the caller keeps them below 2**53; int64 input is not supported.
// - Empty input gives 0 for sum and NaN for mean. NumPy also warns then. A search of upstream for
//   warnings.* and RuntimeWarning found no code that depends on that warning, so there is none here.
// Evidence that the order is fixed: the pairwise loop and the iterator rules are in the NumPy 2.5.5
// source, and the reference results were identical with 1 and 6 threads.
// The dtype and memory layout of some upstream inputs are not known yet. The cases therefore cover
// float32 and float64 in C order, transposed, sliced, reversed and broadcast, for every axis.
// Not supported, because upstream does not use them with sum, mean, std or average: ddof, out, where
// and float32 input with a float64 dtype. keepdims (two calls) only changes the shape, so callers
// handle it. This comes from the syntax trees of all 352 Python files in core/, api/, utils/ and
// config.py: multi-line calls, array methods, positional arguments, * and ** arguments, numpy
// imports and aliases, getattr() and functions used as values. Reductions inside trimesh and SciPy
// were not checked.
// Reference data: tools/oracle/gen_numerics_reduce.py. It must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { mean, sum } from "../../src/lib/np_reduce.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Expected = [start: number, length: number] | [length: number, sum: string, mean: string];
type Case = [
  input: string, shape: number[], strides: number[], offset: number, axes: number[] | null,
  dtypes: [string, string], expected: Expected,
];

const inputs = fixtureNpz("reduce/inputs.npz");
const saved = fixtureNpz("reduce/expected.npz");
const { cases } = fixtureJson("reduce/cases.json") as { cases: Case[] };

/** The bits of each value as float64, with one zero and one NaN. */
function bits(values: ArrayLike<number>): BigUint64Array {
  const out = new BigUint64Array(Float64Array.from(values, (x) => x + 0).buffer);
  for (let i = 0; i < out.length; i++) if (Number.isNaN(values[i])) out[i] = 0x7ff8000000000000n;
  return out;
}

/** Describes the difference, or returns undefined. */
function difference(op: "sum" | "mean", item: Case): string | undefined {
  const [input, shape, strides, offset, axes, dtypes, expected] = item;
  const result = (op === "sum" ? sum : mean)({ data: inputs[input].data, shape, strides, offset }, axes ?? undefined);
  const label = `${op} ${JSON.stringify(item.slice(0, 5))}`;
  if ((typeof result === "number") !== (axes === null)) return `${label}: wrong kind of result`;
  const values = typeof result === "number" ? [result] : result;
  if (typeof result !== "number") {
    const float32 = dtypes[op === "sum" ? 0 : 1] === "float32";
    if (!(result instanceof (float32 ? Float32Array : Float64Array))) return `${label}: wrong type`;
  }
  if (expected.length === 3) {
    const hash = createHash("sha256").update(new Uint8Array(bits(values).buffer)).digest("hex");
    return values.length === expected[0] && hash === expected[op === "sum" ? 1 : 2] ? undefined : `${label}: wrong hash`;
  }
  const wanted = saved[op].data.slice(expected[0], expected[0] + expected[1]) as Float64Array;
  if (values.length === wanted.length && bits(values).join() === bits(wanted).join()) return undefined;
  return `${label}: ${Array.from(values)} instead of ${Array.from(wanted)}`;
}

test.each(Object.keys(inputs).flatMap((name) => [["sum", name], ["mean", name]] as ["sum" | "mean", string][]))(
  "%s of %s", (op, name) => {
    const selected = cases.filter((item) => item[0] === name);
    const failures = selected.map((item) => difference(op, item)).filter((text) => text !== undefined);
    expect(selected.length).toBeGreaterThan(0);
    expect({ failed: failures.length, first: failures.slice(0, 5) }).toEqual({ failed: 0, first: [] });
  },
);

test("flat arrays, negative axes and omitted strides", () => {
  for (const name of ["f8", "f4"]) {
    const data = inputs[name].data;
    const view = { data, shape: [400, 100], strides: [100, 1], offset: 0 };
    expect(sum(data)).toBe(sum({ data, shape: [data.length], strides: [1], offset: 0 }));
    expect(mean(data)).toBe(mean({ data, shape: [data.length], strides: [1], offset: 0 }));
    expect(sum({ data, shape: [400, 100] }, -1)).toEqual(sum(view, 1));
    expect(mean({ data, shape: [400, 100] }, [-2])).toEqual(mean(view, 0));
  }
});

test("every case is covered", () => {
  expect(cases.length).toBe(7660);
  expect(cases.every((item) => item[0] in inputs)).toBe(true);
});
