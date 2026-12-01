// SPDX-License-Identifier: AGPL-3.0-only
// Signs of zero in matmul(). Stricter than tests/fixtures/tolerances.json, where -0 equals 0:
// - If NumPy's result and ours are both 0, their signs must be the same.
// - All other finite results keep the limits of np_reduce_products.test.ts: 1e-12 for float64 and
//   1e-6 for float32, absolute or relative. No case has NaN or infinite results.
// This was written after the mesh port found that its vertices had -0 where trimesh 5.2.2 gives 0,
// for a 4 x 4 matrix of -0. The current code was known: it starts with the first product, so it
// gives -0 if all products are -0. The references had been seen, but no result of matmul() for them.
// np.dot and "@" are separate cases. trimesh uses np.dot(matrix, stack.T), and for one point NumPy
// calls the matrix-vector function of Accelerate for that, not the matrix-matrix function. The
// signs depend on the shape, and for products that underflow also on the position in the result.
// They were the same at 4 alignments of the input, when generated again in a new process, and
// with both thread settings (1 and 6).
// Shapes and layouts without a case here are not verified, and neither are other processors or macOS
// versions. Whether products that are all -0 occur in upstream is not confirmed, and that does not
// mean that they cannot. The matrices of only -0 and the underflow cases are edge cases.
// Reference data: tools/oracle/gen_numerics_matmul_zeros.py. It must not be changed to make a test pass.
import { expect, test } from "vitest";
import { matmul } from "../../src/lib/np_reduce.ts";
import { fixtureJson } from "./fixtures.ts";

type Product = [
  fn: string, dtype: "float64" | "float32", layouts: string, rows: number, inner: number, cols: number,
  pattern: string, results: string | string[],
];
type Transform = [
  name: string, matrix: (number | "-0")[], points: (number | "-0")[], translate: boolean, results: string[],
];

const cases = fixtureJson("matmul_zeros/cases.json") as { products: Product[]; transform: Transform[] };

/** The pattern() of the generator. */
function pattern(name: string, inner: number, dtype: string): [row: number[], column: number[]] {
  const fill = (value: number) => new Array<number>(inner).fill(value);
  if (name === "cancel") return [[2, 2, ...fill(-0)].slice(0, inner), [3, -3, ...fill(1)].slice(0, inner)];
  if (name === "underflow") {
    const tiny = dtype === "float64" ? 1e-200 : 1e-30;
    return [fill(-tiny), fill(tiny)];
  }
  const first = name === "negative" || name === "first negative" ? -0 : 0;
  const rest = name === "negative" || name === "first positive" ? -0 : 0;
  return [[first, ...fill(rest).slice(1)], fill(0).map((_, k) => k + 1)];
}

/** Describes the results that differ. */
function differences(result: ArrayLike<number>, wanted: string[], limit: number): string[] {
  if (result.length !== wanted.length) return [`${result.length} instead of ${wanted.length} results`];
  return wanted.flatMap((text, i) => {
    const x = result[i];
    const value = text === "+" ? 0 : text === "-" ? -0 : Number(text);
    const same = value === 0 && x === 0
      ? Object.is(value, x)
      : Math.abs(x - value) <= limit * Math.max(1, Math.abs(value));
    return same ? [] : [`${i}: ${Object.is(x, -0) ? "-0" : x} instead of ${text}`];
  });
}

test.each(cases.products)("%s %s %s (%i, %i, %i), %s", (_, dtype, _layouts, rows, inner, cols, name, results) => {
  const [row, column] = pattern(name, inner, dtype);
  const a = Array.from({ length: rows * inner }, (_, i) => row[i % inner]);
  const b = Array.from({ length: inner * cols }, (_, i) => column[Math.floor(i / cols)]);
  const result = dtype === "float32"
    ? matmul(Float32Array.from(a), Float32Array.from(b), inner)
    : matmul(Float64Array.from(a), Float64Array.from(b), inner);
  const wanted = Array.isArray(results) ? results : new Array<string>(rows * cols).fill(results);
  expect(differences(result, wanted, dtype === "float32" ? 1e-6 : 1e-12)).toEqual([]);
});

test.each(cases.transform)("transform_points: %s, points %j, translate=%s", (_, matrix, points, translate, wanted) => {
  const numbers = (values: (number | "-0")[]) => values.map(Number);
  const flat = numbers(points);
  const count = flat.length / 3;
  const size = translate ? 4 : 3;
  const a = Float64Array.from(numbers(matrix).filter((_, i) => translate || (i < 12 && i % 4 < 3)));
  // np.column_stack((points, np.ones(count))).T, or points.T
  const b = Float64Array.from({ length: size * count }, (_, i) => {
    const k = Math.floor(i / count);
    return k === 3 ? 1 : flat[3 * (i % count) + k];
  });
  const out = matmul(a, b, size);
  const result = Array.from({ length: 3 * count }, (_, i) => out[(i % 3) * count + Math.floor(i / 3)]);
  expect(differences(result, wanted, 1e-12)).toEqual([]);
});

test("every case is covered", () => {
  expect([cases.products.length, cases.transform.length]).toEqual([180, 20]);
});
