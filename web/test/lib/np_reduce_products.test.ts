// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits for matmul() and rowDots(), written before they existed. The references are from
// NumPy 2.5.5 on macOS arm64, where it calls Apple's Accelerate for floating point matrix products.
//
// Matrix products of floats are level N (tests/fixtures/tolerances.json):
// - float64: 1e-12 (float64_math_functions), float32: 1e-6 (float32). Absolute or relative, for each value.
// - Reason: Accelerate's source is not public. Inputs that only give 1 if two products are added
//   before a third show that the order, and which products are fused, changes with the type, the
//   shape, the memory layout and the row. For example, the last row of (N, 3) @ (3, 3).T had no fused
//   products for N = 3, but most other rows did, and 4 x 4 matrices used another order. It can
//   also change with the processor and macOS version. The thread setting (1 or 6) changed nothing.
// - The cases have the types, shapes and layouts that upstream uses, as far as they are known. The
//   layout of some upstream inputs still has to be confirmed by the ports that use them.
// - Integer matrices do not use BLAS. They are not supported here: their owners use exact int64
//   arithmetic that wraps as in NumPy.
// Decisions that use a product are level E. One different decision is a failure, even if the
// values are within the limits. Here these are, for the colour models, the clipped ratios of
// strict_pipeline.py (below 0 or above 1), which include colours that end exactly at 0 or 1, and
// for the luminance <= 0.000001 in sampling.py. Other decisions (directions, nearest points,
// sorting, plane distances) need level E tests in the ports that make them.
//
// rowDots() is numpy.einsum("ij,ij->i") for float64 rows of 2 or 3 values, or "ijk,ijk->ij" for flat
// rows. It is level E (-0 equals 0): NumPy uses its own NEON code for it. For 3 values that code gives
// (a0 * b0 fused with a2 * b2) + a1 * b1. Rows can be read from views or broadcast from one row.
// Upstream also uses the int64 version; its owner ports that. The mesh volume check of
// layered_meshing.py is level E as well: zero areas, block sums, the fsum() of the blocks and
// whether the expected volume is accepted, at the two neighbouring doubles where that changes.
// It compares with the formula of numpy.isclose() for finite values, not with a port of it.
// Reference data: tools/oracle/gen_numerics_reduce_products.py. It must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { cross, matmul, norm, rowDots, sum } from "../../src/lib/np_reduce.ts";
import { fsum } from "../../src/lib/py_fsum.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Result = string[] | string;

const arrays = fixtureNpz("reduce_products/matmul.npz");
const cases = fixtureJson("reduce_products/cases.json") as {
  matmul: string[];
  einsum: [layout: string, kind: string, n: number, result: Result][];
  volume: [
    kind: string, faces: number, zeros: number, norms: Result, terms: string[], volume: string,
    limits: [accepted: string, rejected: string][],
  ][];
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

function rint(x: number): number {
  const floor = Math.floor(x);
  const rest = x - floor;
  return rest > 0.5 || (rest === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
}

/** vectors() of gen_numerics_reduce_more.py. */
function vectors(n: number, kind: string, offset: number): Float64Array {
  return Float64Array.from({ length: 3 * n }, (_, i) => {
    const x = ((Math.imul(i + offset, 2654435761) >>> 0) / 2 ** 32) * 200 - 100;
    if (kind === "half") return rint(x * 2) / 2;
    return kind === "large" ? rint(x) / 2 + 2 ** 24 : x;
  });
}

test.each(cases.matmul)("%s", (name) => {
  const [a, b, out] = ["a", "b", "out"].map((key) => arrays[`${name}/${key}`]);
  const inner = a.shape[a.shape.length - 1];
  const columns = b.data.length / inner;
  const result = matmul(a.data, b.data, inner);
  expect(result.constructor).toBe(out.data.constructor);
  expect(result.length).toBe((a.data.length / inner) * columns);
  expect(result.length).toBe(out.data.length);

  const limit = out.data instanceof Float32Array ? 1e-6 : 1e-12;
  const wanted = Array.from(out.data as Float64Array);
  expect(wanted.flatMap((x, i) => (Math.abs(result[i] - x) <= limit * Math.max(1, Math.abs(x)) ? [] : [[i, result[i], x]])))
    .toEqual([]);
  const decisions: ((x: number) => boolean)[] = [];
  if (name.endsWith("model")) decisions.push((x) => x < 0, (x) => x > 1);
  if (name.endsWith("luminance")) decisions.push((x) => x <= 0.000001);
  for (const decide of decisions) expect(Array.from(result, decide)).toEqual(wanted.map(decide));
});

test.each(["flat", "triangles", "broadcast", "pairs", "distances"])("rowDots of %s rows", (layout) => {
  const selected = cases.einsum.filter((item) => item[0] === layout);
  const failures = selected.flatMap(([, kind, n, wanted]) => {
    let a = vectors(n, kind, 5);
    let b = vectors(n, kind, 77_777);
    if (layout === "broadcast") a = a.slice(0, 3);
    if (layout === "pairs") [a, b] = [a.slice(0, 2 * n), b.slice(0, 2 * n)];
    if (layout === "distances") {
      const rows = a;
      a = new Float64Array(3 * n * n);
      for (let i = 0; i < a.length; i++) {
        const first = Math.floor(i / (3 * n));
        a[i] = rows[3 * first + (i % 3)] - rows[i % (3 * n)];
      }
      b = a;
    }
    return matches(rowDots(a, b, layout === "pairs" ? 2 : 3), wanted) ? [] : [[kind, n]];
  });
  expect(selected.length).toBeGreaterThan(0);
  expect(failures).toEqual([]);
});

test.each(cases.volume)("mesh volume check, %s coordinates, %i faces", (kind, faces, zeros, norms, terms, volume, limits) => {
  const corners = [5, 77_777, 123_456].map((offset) => vectors(faces, kind, offset));
  for (let face = 0; face < faces; face += 50) {
    for (let k = 0; k < 3; k++) {
      corners[1][3 * face + k] = corners[0][3 * face + k] + k + 1;
      corners[2][3 * face + k] = corners[0][3 * face + k] + 2 * (k + 1);
    }
  }
  const lengths = new Float64Array(faces);
  const sums: number[] = [];
  for (let start = 0; start < faces; start += 65_536) {
    const [a, b, c] = corners.map((corner) => corner.slice(3 * start, 3 * (start + 65_536)));
    const normals = cross(b.map((x, i) => x - a[i]), c.map((x, i) => x - a[i]));
    lengths.set(norm({ data: normals, shape: [normals.length / 3, 3] }, 1), start);
    sums.push(sum(rowDots(a, cross(b, c) as Float64Array, 3)));
  }
  expect(lengths.filter((x) => x === 0).length).toBe(zeros);
  // The formula also gives other faces with an area of exactly 0.
  expect(zeros).toBeGreaterThanOrEqual(Math.ceil(faces / 50));
  expect(matches(lengths, norms)).toBe(true);
  expect(sums).toEqual(terms.map(fromHex));
  const result = fsum(sums) / 6;
  expect(result).toBe(fromHex(volume));
  for (const [accepted, rejected] of limits) {
    const check = (text: string) => {
      const expected = fromHex(text);
      return Math.abs(result - expected) <= Math.max(1e-9, Math.abs(expected) * Number.EPSILON * 64);
    };
    expect([check(accepted), check(rejected)]).toEqual([true, false]);
  }
});

test("every case is covered", () => {
  expect([cases.matmul.length, cases.einsum.length, cases.volume.length]).toEqual([34, 144, 16]);
  expect(Object.keys(arrays).length).toBe(3 * 34);
});
