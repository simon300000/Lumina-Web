// SPDX-License-Identifier: AGPL-3.0-only
// Near-boundary and boundary cases for np.isclose and np.allclose with numpy.float64 scalars against Python floats,
// for web/src/lib/np_math.ts, added to np_math_scalar.test.ts after that test had passed. Reference data:
// tests/fixtures/numerics/math/scalar_boundary/, made by tools/oracle/gen_numerics_math_scalar_boundary.py with
// NumPy 2.5.5 (macOS arm64). Not to be changed to make a test pass.
//
// The first 108 cases are only NEAR atol = 1e-12 (an offset of 1e-12 plus or minus one float64 step added to an x of
// 0.25-4.25 rounds to the same y; found by the review of f1b4e38e). The 104 cases after them, added after that
// review, are exactly at and next to the limit: x = 0.0 with y = +-1e-12 and its neighbours; x = 1.0 with
// atol = 2**-40 and y = 1 +- 2**-40 and its neighbours (exact differences below, equal to and above atol); and
// the nearest representable y on each side of 1e-12 around x = 0.3, 1.7, 4.1, upwards and downwards (not
// "exactly 1e-12"); each with a float64 control array. The generator checks the relation of |x - y| to atol in
// float64 and that the neighbouring y values give different results.
//
// A Python float is weak: next to a float32 array the comparison is done in float32. A numpy.float64 scalar is
// not weak: the same comparison is done in float64. lut_color_matcher.py:93-95 compares float32 norms with the
// float64 KDTree distance of one row, rtol=0, atol=1e-12; with the wrong kind more candidates count as tied.
//
// Interface under test: a Python float is a `number`; a numpy.float64 scalar is passed as a Float64Array of
// length 1 (no new type or option). Acceptance limits: every result element of every case is identical to NumPy's
// (class E, booleans), and at least 20 pairs of cases of the data have different results for the two kinds of
// scalar (38 in the data; the first version of this test checked at least 5 and said 20 in this comment; the check
// is tightened to 20 after the review), so that the data can tell them apart (the generator checks that
// float64 arrays never do).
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
  expect(data.cases.length).toBe(212);
  expect(data.differences).toBeGreaterThanOrEqual(20);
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
