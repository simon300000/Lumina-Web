// SPDX-License-Identifier: AGPL-3.0-only
// More acceptance cases for np_reduce.ts. Everything is level E: the same bits as NumPy 2.5.5 on
// macOS arm64 (-0 equals 0, NaN only in the same position).
// Written before the code they need:
// - cross() of float64 and float32 rows, with one 3-value vector broadcast to all rows. The products are
//   not fused: the generator compares 1,000 results with both formulas, which differ for 238 of them.
//   Elements are computed on their own, so views such as triangles[:, 1] only change where the input is
//   read; the caller copies them. float32 input gives float32.
// - mean() of int32 and uint32 whose sum is above 2**53. NumPy converts the values to float64 in
//   blocks of 8192, so the order is visible in the result.
//   The four cases with more than 10,000 columns were added later: the other views need a buffer
//   anyway, so they did not show the blocks.
// - sum() of integers returns a number. If it cannot be sure that the result is exact, it throws a
//   RangeError instead of returning a rounded number. This is a programming error, not an error
//   that upstream has; callers that can reach it need int64 or uint64 arithmetic.
// Written after the code, but before any of these inputs was given to it: std() of grey images with
// the check std < 1.0, and mean() of height maps. Both use the shapes that the mesh port needs.
// Reference data: tools/oracle/gen_numerics_reduce_more.py. It must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { cross, mean, std, sum } from "../../src/lib/np_reduce.ts";
import { fixtureJson } from "./fixtures.ts";

type Result = string[] | string;

const cases = fixtureJson("reduce_more/cases.json") as {
  integer: [dtype: "int32" | "uint32", rows: number, cols: number, axis: number | null, sum: string[] | null, mean: Result][];
  gray: [height: number, width: number, kind: string, value: string, low: boolean][];
  height: [height: number, width: number, kind: string, max: number, base: number, value: string][];
  cross: [dtype: string, layout: string, kind: string, n: number, result: Result][];
};

/** Parses the result of Python's float.hex() for finite, normal numbers and 0. */
function fromHex(text: string): number {
  const [, sign, whole, digits, exponent] = /^(-?)0x([01])\.([0-9a-f]+)p([+-]\d+)$/.exec(text)!;
  const value = (Number(whole) + parseInt(digits, 16) / 16 ** digits.length) * 2 ** Number(exponent);
  return sign ? -value : value;
}

function matches(values: ArrayLike<number>, wanted: Result): boolean {
  if (Array.isArray(wanted)) {
    return values.length === wanted.length && wanted.every((text, i) => fromHex(text) === values[i]);
  }
  const data = new Uint8Array(Float64Array.from(values, (x) => x + 0).buffer);
  return createHash("sha256").update(data).digest("hex") === wanted;
}

// The formulas of the generator.
// Math.imul() stays exact where the product is above 2**53.
const value = (i: number, offset = 0) => (Math.imul(i + offset, 2654435761) >>> 0) / 2 ** 32;

function gray(length: number, kind: string): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => {
    if (kind === "half") return (i % 2) * 2;
    if (kind === "uneven") return value(i) < 0.51 ? 0 : 2;
    return kind === "random" ? Math.floor(value(i) * 256) : Number(kind);
  });
}

function rint(x: number): number {
  const floor = Math.floor(x);
  const rest = x - floor;
  return rest > 0.5 || (rest === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
}

function vectors(n: number, kind: string, offset: number, float32: boolean): Float32Array | Float64Array {
  const convert = (_: unknown, i: number) => {
    const x = value(i, offset) * 200 - 100;
    if (kind === "half") return rint(x * 2) / 2;
    return kind === "large" ? rint(x) / 2 + 2 ** 24 : x;
  };
  return float32 ? Float32Array.from({ length: 3 * n }, convert) : Float64Array.from({ length: 3 * n }, convert);
}

test.each(cases.integer)("%s sum and mean of %i x %i, axis=%s", (dtype, rows, cols, axis, wantedSum, wantedMean) => {
  const low = (dtype === "int32" ? 2 ** 31 : 2 ** 32) - 1 - 1_000_000;
  const row = { length: cols };
  const convert = (_: unknown, i: number) => low + Math.floor(value(i) * 1_000_000);
  const data = dtype === "int32" ? Int32Array.from(row, convert) : Uint32Array.from(row, convert);
  const view = { data, shape: [rows, cols], strides: [0, 1] };
  const means = axis === null ? [mean(view)] : mean(view, axis);
  expect(matches(means, wantedMean)).toBe(true);
  if (wantedSum === null) return;
  const exact = BigInt(wantedSum[0]);
  if (exact > 2n ** 53n) expect(() => sum(view)).toThrow(RangeError);
  else expect(BigInt(sum(view))).toBe(exact);
  // The 1 x 20000003 cases build 20 million values: about 1.4 s and 2.2 s at a load of 18, and over vitest's
  // default 5 s on a busy machine. Only the time limit is longer; the checks are unchanged.
}, 60_000);

test("integer sums that are not certain to be exact", () => {
  const large = Int32Array.of(2 ** 31 - 1, -(2 ** 31 - 1));
  // The sum is 0, but the numbers in between are too large.
  expect(() => sum({ data: large, shape: [2, 5_000_000], strides: [1, 0] })).toThrow(RangeError);
  expect(sum({ data: large, shape: [2, 1_000_000], strides: [1, 0] })).toBe(0);
  expect(() => sum({ data: Uint32Array.of(2 ** 32 - 1), shape: [2, 4_000_000], strides: [0, 0] }, 1)).toThrow(RangeError);
  expect([...sum({ data: Uint8Array.of(255), shape: [2, 4_000_000], strides: [0, 0] }, 1)]).toEqual([1.02e9, 1.02e9]);
});

// These cases were added after the code, but had not been run with it. A sum is only checked if the number
// of added values * 2 ** (bits of the type) is above 2**53. It throws if the absolute values add up
// to 2**53 or more. This is not how NumPy's int64 and uint64 results behave.
test.each([
  ["not checked", 2 ** 32 - 1, 2 ** 21, 2 ** 53 - 2 ** 21],
  ["just too large", 2 ** 32 - 1, 2 ** 21 + 1, undefined],
  ["below 2**53", 2 ** 31, 2 ** 22 - 1, 2 ** 53 - 2 ** 31],
  ["exactly 2**53", 2 ** 31, 2 ** 22, undefined],
])("integer sum limit: %s", (_, x, n, wanted) => {
  const view = { data: Uint32Array.of(x), shape: [n], strides: [0] };
  if (wanted === undefined) expect(() => sum(view)).toThrow(RangeError);
  else expect(sum(view)).toBe(wanted);
});

test("std of grey images, and std < 1.0", () => {
  const failures = cases.gray.filter(([height, width, kind, wanted, low]) => {
    const result = std({ data: gray(height * width, kind), shape: [height, width] });
    return result !== fromHex(wanted) || result < 1 !== low;
  });
  expect(failures).toEqual([]);
});

test("mean of height maps", () => {
  const failures = cases.height.filter(([height, width, kind, max, base, wanted]) => {
    const f = Math.fround;
    // As in Python, max - base is a float64 that is rounded to float32 for the float32 product.
    const range = f(max - base);
    const data = Float32Array.from(gray(height * width, kind), (x) => f(base) + f(f(x / 255) * range));
    return mean({ data, shape: [height, width] }) !== fromHex(wanted);
  });
  expect(failures).toEqual([]);
});

test.each(["float64", "float32"])("cross of %s vectors", (type) => {
  const failures = cases.cross.filter(([dtype, layout, kind, n, wanted]) => {
    if (dtype !== type) return false;
    let a = vectors(n, kind, 5, type === "float32");
    let b = vectors(n, kind, 77_777, type === "float32");
    if (layout === "single") [a, b] = [a.slice(-3), b.slice(-3)];
    if (layout === "broadcast") a = a.slice(0, 3);
    const result = cross(a, b);
    return result.constructor !== a.constructor || !matches(result, wanted);
  });
  expect(failures).toEqual([]);
});

test("cross with the second vector broadcast, and zero results of collinear points", () => {
  const a = Float64Array.of(1, 0, 0, 0, 1, 0);
  expect([...cross(a, Float64Array.of(0, 0, 1))].map((x) => x + 0)).toEqual([0, -1, 0, 1, 0, 0]);
  expect([...cross(Float64Array.of(0.1, 0.2, 0.3), Float64Array.of(0.2, 0.4, 0.6))].every((x) => x === 0)).toBe(true);
});

test("every case is covered", () => {
  expect([cases.integer, cases.gray, cases.height, cases.cross].map((x) => x.length)).toEqual([28, 60, 108, 180]);
});
