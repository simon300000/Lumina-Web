// SPDX-License-Identifier: AGPL-3.0-only
// More comparisons of web/src/lib/np_math.ts with NumPy 2.5.5 (macOS arm64), added after the review of the
// first version. Reference data: tests/fixtures/numerics/math/more/, made by tools/oracle/gen_numerics_math_more.py
// (a new folder; the first data and np_math.test.ts are unchanged). Not to be changed to make a test pass.
//
// What the reference shows about np.linspace(..., dtype=np.int64) on arm64: the float64 values are floored
// and converted like C does on arm64: NaN gives 0, values of 2**63 or more give 2**63 - 1, values below
// -2**63 give -2**63 (saturation). NumPy also emits RuntimeWarnings for them ("invalid value encountered in
// cast" and others); the port does not warn, which no caller can observe. On x86 the same cast gives
// -2**63 for NaN and for out-of-range values; there is no x86 reference.
//
// Acceptance limits, fixed before the implementation was changed:
//  - linspaceInt64 returns a BigInt64Array with every value identical to NumPy's (E), for every case of the data:
//    beyond +-2**53, beyond +-2**63, NaN, +-Infinity, negative values (floor), num of 0 and 1, endpoint, equal
//    ends, tiny and huge steps, and Python integers as ends (rounded to float64 like NumPy).
//  - linspaceInt64Safe returns a Float64Array of the same values when all of them are safe integers (|v| <=
//    2**53 - 1) and throws a RangeError otherwise; it never returns a rounded value.
//  - interp: every value identical (E) with the slopes computed in advance (len(xp) <= len(x)) and on demand,
//    with unordered, repeated and NaN xp, left, NaN x, int64 and float32 arrays. In both paths the reference
//    is the single fused multiply-add form (the generator checks that the unfused sum would differ on 591
//    and 68 of the results), which is the form the implementation must reproduce.
//  - isclose and allclose: every element E for int64 above 2**53 against int64, float64, float32 and Python
//    floats, with the tolerances of the data (NumPy converts int64 to float64 first, rounding to nearest even).
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { allclose, interp, isclose, linspaceInt64, linspaceInt64Safe } from "../../src/lib/np_math.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Out = string[] | number[] | { len: number; sha256: string };
interface Case {
  op: "linspace_int64" | "interp" | "isclose" | "allclose";
  args: any;
  out?: Out;
  err?: [string, string];
  w?: number[];
}

const inputs = fixtureNpz("math/more/inputs.npz");
const { cases, warnings } = fixtureJson("math/more/cases.json") as { cases: Case[]; warnings: string[] };

const fromHex = (hex: string): number => {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${hex}`));
  return view.getFloat64(0);
};
const toHex = (value: number): string => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value === 0 ? 0 : value);
  return view.getBigUint64(0).toString(16).padStart(16, "0");
};
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex").slice(0, 24);

function floats(values: ArrayLike<number>): Out {
  if (values.length <= 16) return Array.from(values, toHex);
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = values[i] === 0 ? 0 : values[i];
  const bits = new BigUint64Array(out.buffer);
  for (let i = 0; i < values.length; i++) if (Number.isNaN(values[i])) bits[i] = 0x7ff8000000000000n;
  return { len: values.length, sha256: sha(new Uint8Array(out.buffer)) };
}

function ints(values: ArrayLike<number | bigint>): Out {
  if (values.length <= 16) return Array.from(values, String) as string[];
  const out = BigInt64Array.from(Array.from(values, (v) => BigInt(v)));
  return { len: values.length, sha256: sha(new Uint8Array(out.buffer)) };
}

const end = (v: any): number => (typeof v === "object" ? Number(BigInt(v.int)) : fromHex(v));

function operand(o: any) {
  if (o.dtype === "py") return fromHex(o.value);
  return inputs[o.name].data as Float64Array | Float32Array | BigInt64Array;
}

test("the data contain the conversions that C leaves undefined", () => {
  expect(warnings).toContain("RuntimeWarning: invalid value encountered in cast");
  expect(cases.filter((c) => c.op === "linspace_int64").length).toBeGreaterThan(300);
  expect(cases.filter((c) => c.op === "interp").length).toBeGreaterThan(80);
  expect(cases.filter((c) => c.op === "isclose").length).toBeGreaterThan(50);
});

test("linspaceInt64 matches NumPy exactly, also beyond 2**53 and 2**63", () => {
  for (const [index, c] of cases.entries()) {
    if (c.op !== "linspace_int64") continue;
    const a = c.args;
    const what = `case ${index} ${JSON.stringify(a)}`;
    const start = end(a.start);
    const stop = end(a.stop);
    if (c.err) {
      expect(() => linspaceInt64(start, stop, a.num, a.endpoint), what).toThrow(c.err[1]);
      continue;
    }
    const values = linspaceInt64(start, stop, a.num, a.endpoint);
    expect(values, what).toBeInstanceOf(BigInt64Array);
    expect(ints(values), what).toEqual(c.out);
    const safe = Array.from(values).every((v) => v >= -9007199254740991n && v <= 9007199254740991n);
    if (safe) {
      expect(Array.from(linspaceInt64Safe(start, stop, a.num, a.endpoint), BigInt), what).toEqual(Array.from(values));
    } else {
      expect(() => linspaceInt64Safe(start, stop, a.num, a.endpoint), what).toThrow(RangeError);
    }
  }
});

test("interp matches NumPy bit for bit with precomputed and on-demand slopes", () => {
  const paths = new Set<string>();
  for (const [index, c] of cases.entries()) {
    if (c.op !== "interp") continue;
    const a = c.args;
    paths.add(a.path);
    const left = a.left === undefined ? undefined : fromHex(a.left);
    const actual = floats(interp(inputs[a.x].data, inputs[a.xp].data, inputs[a.fp].data, left));
    expect(actual, `case ${index} ${a.path}`).toEqual(c.out);
  }
  expect([...paths].sort()).toEqual(["direct", "float32", "int64", "slopes"]);
});

test("isclose and allclose match NumPy for large integers", () => {
  for (const [index, c] of cases.entries()) {
    if (c.op !== "isclose" && c.op !== "allclose") continue;
    const a = c.args;
    const options = { rtol: operand(a.rtol), atol: operand(a.atol), equalNan: a.equal_nan };
    const result = c.op === "allclose" ? [allclose(operand(a.a), operand(a.b), options) ? 1 : 0] : ints(isclose(operand(a.a), operand(a.b), options));
    expect(result, `case ${index} ${c.op}`).toEqual(c.out);
  }
});

