// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits for norm() and dot(), written before they existed.
// Level E (same bits as NumPy 2.5.5 on macOS arm64; -0 equals 0, NaN only in the same position):
// - norm() with one axis, for every layout, like sum(). NumPy uses add.reduce there, in its own source.
//   Results of float32 are float32, of integers float64.
// - dot() and norm() without an axis for contiguous vectors of 2 or 3 values, which decide nearest
//   colours and thresholds. NumPy calls Apple's Accelerate for them. Its source is not public, so
//   the order was found with inputs that only give 1 if two values are added before a third:
//   (0 + 1) + 2 for float64 but (0 + 2) + 1 for float32, with products that are not fused. That
//   was the same at all tested alignments. It can depend on the processor and macOS version; the
//   references say which version they come from. If a 3-value float64 vector has a stride above 1,
//   the order is (0 + 2) + 1, so dot() and norm() without an axis only accept contiguous data. (NumPy
//   first copies vectors with negative strides, so in the tests those behaved like contiguous ones.)
// Level N (float64_math_functions in tests/fixtures/tolerances.json: 1e-12, absolute or relative):
// - Longer dot() and norm() without an axis. Only _safe_pearson_r() in diagnostics.py uses them, with
//   centred float64 values below 1 in magnitude. Accelerate splits the sum in another way for each
//   tested length, partly with fused products, as the same kind of inputs shows: for 5 values it is
//   (0 + 2*) + ((1 + 3*) + 4), where * is fused. There is no public rule that covers every length.
//   Its check "denominator <= 1e-14" is E and is tested here with the references. Its owner
//   must also test it, and the rounding to 6 digits, with the product's own values.
// Changing the thread setting (VECLIB_MAXIMUM_THREADS=1 or 6) did not change any reference.
// Reference data: tools/oracle/gen_numerics_reduce_norm.py. It must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { dot, mean, norm } from "../../src/lib/np_reduce.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Expected = [start: number, length: number] | [length: number, hash: string];
type AxisCase = [
  input: string, shape: number[], strides: number[], offset: number, axis: number, dtype: string, expected: Expected,
];

const inputs = fixtureNpz("reduce/inputs.npz");
const saved = fixtureNpz("reduce_norm/expected.npz");
const cases = fixtureJson("reduce_norm/cases.json") as {
  axis: AxisCase[];
  short: [input: string, xStart: number, yStart: number, length: number][];
  long: [xStart: number, yStart: number, length: number][];
};

/** The bits of each value as float64, with one zero and one NaN. */
function bits(values: ArrayLike<number>): BigUint64Array {
  const out = new BigUint64Array(Float64Array.from(values, (x) => x + 0).buffer);
  for (let i = 0; i < out.length; i++) if (Number.isNaN(values[i])) out[i] = 0x7ff8000000000000n;
  return out;
}

/** Describes the difference, or returns undefined. */
function difference(item: AxisCase): string | undefined {
  const [input, shape, strides, offset, axis, dtype, expected] = item;
  const result = norm({ data: inputs[input].data, shape, strides, offset }, axis);
  const label = JSON.stringify(item.slice(0, 5));
  if (!(result instanceof (dtype === "float32" ? Float32Array : Float64Array))) return `${label}: wrong type`;
  if (typeof expected[1] === "string") {
    const hash = createHash("sha256").update(new Uint8Array(bits(result).buffer)).digest("hex");
    return result.length === expected[0] && hash === expected[1] ? undefined : `${label}: wrong hash`;
  }
  const wanted = saved.axis.data.slice(expected[0], expected[0] + expected[1]) as Float64Array;
  if (bits(result).join() === bits(wanted).join()) return undefined;
  return `${label}: ${Array.from(result)} instead of ${Array.from(wanted)}`;
}

test.each([...new Set(cases.axis.map(([name]) => name))])("norm of %s along one axis", (name) => {
  const failures = cases.axis.filter((item) => item[0] === name).map(difference).filter((text) => text !== undefined);
  expect({ failed: failures.length, first: failures.slice(0, 5) }).toEqual({ failed: 0, first: [] });
});

test.each([...new Set(cases.short.map(([name]) => name))])("dot and norm of 2 or 3 values of %s", (name) => {
  const { data } = inputs[name];
  const failures = cases.short.flatMap(([input, xStart, yStart, length], i) => {
    if (input !== name) return [];
    const x = data.slice(xStart, xStart + length);
    const result = [dot(x, data.slice(yStart, yStart + length)), norm(x)];
    const wanted = saved.short.data.slice(2 * i, 2 * i + 2) as Float64Array;
    return bits(result).join() === bits(wanted).join() ? [] : [`${xStart} ${length}: ${result} instead of ${wanted}`];
  });
  expect({ failed: failures.length, first: failures.slice(0, 5) }).toEqual({ failed: 0, first: [] });
});

test("dot and norm of longer centred values", () => {
  const within = (a: number, b: number) => Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b));
  const failures: unknown[] = [];
  const centred = (start: number, length: number) => {
    const values = (inputs.f8.data as Float64Array).slice(start, start + length).map((x) => 1 / (1 + Math.abs(x)));
    const centre = mean(values);
    return values.map((x) => x - centre);
  };
  cases.long.forEach(([xStart, yStart, length], i) => {
    const x = centred(xStart, length);
    const result = [dot(x, centred(yStart, length)), norm(x)];
    const [wantedDot, wantedNorm] = saved.long.data.slice(2 * i, 2 * i + 2) as Float64Array;
    const correct = within(result[0], wantedDot) && within(result[1], wantedNorm)
      && (result[1] * result[1] <= 1e-14) === (wantedNorm * wantedNorm <= 1e-14);
    if (!correct) failures.push([xStart, yStart, length, ...result, wantedDot, wantedNorm]);
  });
  expect(failures).toEqual([]);
});

test("integer colour distances around the threshold of 8 in calibration.py", () => {
  // The squares add up to exact integers, so these follow from the square root alone.
  expect(norm(Int32Array.of(7, 3, 2))).toBe(Math.sqrt(62));
  expect(norm(Int32Array.of(-6, 5, 1)) < 8).toBe(true); // 62
  expect(norm(Int32Array.of(8, 0, 0)) < 8).toBe(false); // 64
  expect(norm(Int32Array.of(7, 4, 0)) < 8).toBe(false); // 65
  expect([...norm({ data: Int32Array.of(8, 0, 0, 7, 3, 2, 6, 5, 2), shape: [3, 3] }, 1)].map((x) => x < 8))
    .toEqual([false, true, false]); // 64, 62, 65
});

test("every case is covered", () => {
  expect([cases.axis.length, cases.short.length, cases.long.length]).toEqual([729, 1856, 168]);
});
