// SPDX-License-Identifier: AGPL-3.0-only
// More acceptance cases for np_reduce.ts. They were added after sum(), mean() and std() had passed
// np_reduce.test.ts and np_reduce_std.test.ts, but before any of these inputs was given to them.
// Everything is level E: the same bits as NumPy 2.5.5 on macOS arm64, and the same result of the
// check that follows in heightmap_loader.py (std < 1.0). That check is also tested on its own, with
// images whose exact standard deviation is 1 and images that are very close to it on both sides. The
// generator tried 14,405 images with an exact value of 1. NumPy returned exactly 1 for all of them,
// so there is no case in which rounding alone changes the check.
// Reference data: tools/oracle/gen_numerics_reduce_edges.py. It must not be changed to make a test pass.
import { expect, test } from "vitest";
import { mean, std, sum } from "../../src/lib/np_reduce.ts";
import { fixtureJson } from "./fixtures.ts";

const cases = fixtureJson("reduce_edges/cases.json") as {
  std: [height: number, width: number, counts: number[] | { value: number }, value: string, low: boolean][];
  mean: [height: number, width: number, value: string][];
  sum: [length: number, value: string][];
};

/** Parses the result of Python's float.hex(). */
function fromHex(text: string): number {
  const [, sign, whole, digits, exponent] = /^(-?)0x([01])\.([0-9a-f]+)p([+-]\d+)$/.exec(text)!;
  const value = (Number(whole) + parseInt(digits, 16) / 16 ** digits.length) * 2 ** Number(exponent);
  return sign ? -value : value;
}

test("std of grey images, and std < 1.0", () => {
  const wrongValues: unknown[] = [];
  const wrongChecks: unknown[] = [];
  for (const [height, width, counts, value, low] of cases.std) {
    const pattern = Array.isArray(counts) ? counts.flatMap((n, i) => new Array<number>(n).fill(i)) : [counts.value];
    const data = Uint8Array.from({ length: height * width }, (_, i) => pattern[i % pattern.length]);
    const result = std({ data, shape: [height, width] });
    if (result !== fromHex(value)) wrongValues.push([height, width, counts, result, value]);
    if (result < 1 !== low) wrongChecks.push([height, width, counts, result, value]);
  }
  expect(wrongValues).toEqual([]);
  expect(wrongChecks).toEqual([]);
});

test.each(cases.mean)("mean of a %i x %i float32 height map", (height, width, value) => {
  const data = Float32Array.from({ length: height * width }, (_, i) => 0.01 * ((i * 7919) % 1000));
  expect(mean({ data, shape: [height, width] })).toBe(fromHex(value));
});

test.each(cases.sum)("sum of %i face values", (length, value) => {
  const data = Float64Array.from({ length }, (_, i) => ((i * 2654435761) % 2 ** 32) / 2 ** 32 - 0.5);
  expect(sum(data)).toBe(fromHex(value));
});

test("the cases include both results of the check", () => {
  const exact = cases.std.filter(([, , , value]) => fromHex(value) === 1);
  const low = cases.std.filter(([, , , , result]) => result);
  const near = cases.std.map(([, , , value]) => fromHex(value) - 1).filter((x) => x !== 0 && Math.abs(x) < 1e-3);
  expect(exact.length).toBeGreaterThan(0);
  expect(low.length).toBeGreaterThan(0);
  expect(low.length).toBeLessThan(cases.std.length);
  expect(near.some((x) => x < 0) && near.some((x) => x > 0)).toBe(true);
  expect(cases.mean.length + cases.sum.length).toBe(19);
});
