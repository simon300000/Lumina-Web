// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits, written before np_stats.ts existed. Everything is level E, because median and
// percentile only use selection and + - * / in a fixed order:
// - Every value must have the same bits as NumPy 2.5.5 on macOS arm64; -0 equals 0, and NaN only has
//   to be in the same position. This includes infinities, overflow and weights of 0.5.
// - The result type (float32 or float64), error class and error message must be identical.
//   A scalar result is a JavaScript number, so for it only the value can be checked.
// There is no numeric tolerance. NumPy's warnings are not reproduced.
// Covered: what the original uses (median of uint8, float32 and float64; percentiles 1, 85, 95, 98
// and 99 of float64; flat, axis 0 and, for median, the last axis of a table).
// Reference data: tools/oracle/gen_numerics_stats.py. It must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { IndexError } from "../../src/engine/errors.ts";
import { median, medianColumns, medianRows, percentile, percentileColumns } from "../../src/lib/np_stats.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Result = { dtype: string; shape: number[]; bits: string[] | string } | { error: string; message: string };
type Case = ["median" | "percentile", string, null | 0 | -1, number | null, Result];

const inputs = fixtureNpz("stats/inputs.npz");
const { cases } = fixtureJson("stats/cases.json") as { cases: Case[] };

function run([name, input, axis, q]: Case): number | Float32Array | Float64Array {
  const { data, shape } = inputs[input];
  const [rows, cols] = shape;
  if (name === "percentile") return axis === null ? percentile(data, q!) : percentileColumns(data, rows, cols, q!);
  if (axis === null) return median(data);
  return axis === 0 ? medianColumns(data, rows, cols) : medianRows(data, rows, cols);
}

function bitsOf(result: ArrayLike<number>): string[] | string {
  const values = Float64Array.from(result, (x) => x + 0);
  const bits = new BigUint64Array(values.buffer);
  for (let i = 0; i < values.length; i++) if (Number.isNaN(result[i])) bits[i] = 0x7ff8000000000000n;
  if (values.length <= 8) return Array.from(bits, (x) => x.toString(16).padStart(16, "0"));
  return createHash("sha256").update(new Uint8Array(values.buffer)).digest("hex");
}

test.each(cases.map((c) => [c[0], c[1], c[2], c[3], c] as const))("%s(%s, axis=%s, q=%s)", (_f, _n, _a, _q, item) => {
  const wanted = item[4];
  if ("error" in wanted) {
    let thrown: unknown;
    try {
      run(item);
    } catch (e) {
      thrown = e;
    }
    expect(wanted.error).toBe("IndexError");
    expect(thrown).toBeInstanceOf(IndexError);
    expect((thrown as Error).message).toBe(wanted.message);
    return;
  }
  const result = run(item);
  if (typeof result === "number") {
    expect(wanted.shape).toEqual([]);
    expect(bitsOf([result])).toEqual(wanted.bits);
  } else {
    expect([result.length]).toEqual(wanted.shape);
    expect(result instanceof Float32Array ? "float32" : "float64").toBe(wanted.dtype);
    expect(bitsOf(result)).toEqual(wanted.bits);
  }
});

test("inputs are not changed", () => {
  const values = Float64Array.of(3, 1, 2, 0);
  median(values);
  percentile(values, 95);
  medianColumns(values, 2, 2);
  medianRows(values, 2, 2);
  percentileColumns(values, 2, 2, 1);
  expect([...values]).toEqual([3, 1, 2, 0]);
});

test("every case is covered", () => {
  expect(cases.length).toBe(502);
});
