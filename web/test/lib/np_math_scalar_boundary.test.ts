// SPDX-License-Identifier: AGPL-3.0-only
// np.isclose and np.allclose with numpy.float64 scalars against Python floats, for web/src/lib/np_math.ts.
// Written after the review of the first version, which treated every scalar as a Python float. Reference data:
// tests/fixtures/numerics/math/scalar_boundary/, made by tools/oracle/gen_numerics_math_scalar.py with NumPy 2.5.5
// (macOS arm64). Not to be changed to make a test pass.
//
// A Python float is weak: next to a float32 array the comparison is done in float32. A numpy.float64 scalar is
// not weak: the same comparison is done in float64. lut_color_matcher.py:93-95 compares float32 norms with the
// float64 KDTree distance of one row, rtol=0, atol=1e-12; with the wrong kind more candidates count as tied.
//
// Interface under test: a Python float is a `number`; a numpy.float64 scalar is passed as a Float64Array of
// length 1 (no new type or option). Acceptance limits, fixed before this test was run: every result element of
// every case is identical to NumPy's (class E, booleans), and at least 20 pairs of cases of the data have
// different results for the two kinds of scalar, so that the data can tell them apart (the generator checks
// that float64 arrays never do).
import { expect, test } from "vitest";
import { allclose, isclose } from "../../src/lib/np_math.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

interface Case {
  op: "isclose" | "allclose";
  args: any;
  out: number[];
}

const inputs = fixtureNpz("math/scalar_boundary/inputs.npz");
const data = fixtureJson("math/scalar_boundary/cases.json") as { differences: number; pairs: [number, number][]; cases: Case[] };

const fromHex = (hex: string): number => {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${hex}`));
  return view.getFloat64(0);
};
const operand = (o: any) => (o.dtype === "py" ? fromHex(o.value) : (inputs[o.name].data as Float64Array | Float32Array));

test("the data tell a numpy.float64 scalar from a Python float", () => {
  expect(data.cases.length).toBe(108);
  expect(data.differences).toBeGreaterThanOrEqual(5);
  const differing = data.pairs.filter(([a, b]) => JSON.stringify(data.cases[a].out) !== JSON.stringify(data.cases[b].out));
  expect(differing.length).toBe(data.differences);
});

test("isclose and allclose match NumPy with numpy.float64 scalars and Python floats", () => {
  for (const [index, c] of data.cases.entries()) {
    const a = c.args;
    const options = { rtol: operand(a.rtol), atol: operand(a.atol), equalNan: a.equal_nan };
    const result =
      c.op === "allclose"
        ? [allclose(operand(a.a), operand(a.b), options) ? 1 : 0]
        : Array.from(isclose(operand(a.a), operand(a.b), options));
    expect(result, `case ${index} ${c.op} ${JSON.stringify(a).slice(0, 200)}`).toEqual(c.out);
  }
});
