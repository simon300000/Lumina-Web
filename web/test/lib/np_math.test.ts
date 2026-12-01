// SPDX-License-Identifier: AGPL-3.0-only
// Compares web/src/lib/np_math.ts with NumPy 2.5.5 (macOS arm64): np.linspace, np.interp, np.isclose and
// np.allclose, in the forms Lumina-Layers calls them (inventory: tools/oracle/gen_numerics_math.py).
// Reference data: tests/fixtures/numerics/math/, made by tools/oracle/gen_numerics_math.py. It must not be
// changed to make a test pass.
//
// Acceptance limits, fixed before np_math.ts existed:
//  - linspace and linspace with dtype=int64 are plus, minus, times and divide in a fixed order, so every value
//    is identical to NumPy's (level E). -0 equals 0 and NaN only has to be a NaN, as in tolerances.json.
//    The product's `.round().astype(int)` of a linspace is E as well (indices).
//  - interp is E too, bit for bit, in the groups "fma" and "plain". The compiled NumPy of the reference fuses
//    `slope * (x - xp[j]) + fp[j]` into one fused multiply-add on arm64 (the reference data show it: 42,802 of
//    142,000 sampled results differ from the unfused sum), so the port uses a fused multiply-add as well.
//    The emulation of a fused multiply-add in lib/fma.ts is exact only far from the overflow and underflow
//    limits, so the group "extreme" (magnitudes near 1e-300 and 1e300) only has to be within
//    float64_math_functions of tolerances.json: |diff| <= 1e-12 or relative diff <= 1e-12. NaN and
//    infinities must still be in the same places. The search of the position (which depends on the previous
//    position, so it matters for unordered or repeated xp) and every special case must be identical.
//  - isclose and allclose give booleans: every element is E, for float64, float32 (computed in float32, as
//    NumPy does), int64 and Python-float operands, with NaN, infinities, signed zeros and subnormal numbers.
//  - Errors are E: the registered class and the message.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { serializeError } from "../../src/engine/errors.ts";
import { allclose, interp, isclose, linspace, linspaceInt64 } from "../../src/lib/np_math.ts";
import { rint } from "../../src/lib/np_round.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Out = string[] | number[] | { len: number; sha256: string };
interface Case {
  op: "linspace" | "linspace_round" | "interp" | "isclose" | "allclose";
  args: any;
  out?: Out;
  err?: [string, string];
}

const inputs = fixtureNpz("math/inputs.npz");
const { cases } = fixtureJson("math/cases.json") as { cases: Case[] };

const fromHex = (hex: string): number => {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${hex}`));
  return view.getFloat64(0);
};
const toHex = (value: number): string => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value === 0 ? 0 : Number.isNaN(value) ? NaN : value);
  return view.getBigUint64(0).toString(16).padStart(16, "0");
};

/** The representation of expect() in the generator: -0 as 0, one NaN, a digest for more than 16 values. */
function describeFloats(values: ArrayLike<number>): Out {
  if (values.length <= 16) return Array.from(values, toHex);
  const bytes = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) bytes[i] = values[i] === 0 ? 0 : values[i];
  const bits = new BigUint64Array(bytes.buffer);
  for (let i = 0; i < values.length; i++) if (Number.isNaN(values[i])) bits[i] = 0x7ff8000000000000n;
  const hash = createHash("sha256").update(new Uint8Array(bytes.buffer)).digest("hex").slice(0, 24);
  return { len: values.length, sha256: hash };
}

function describeInts(values: ArrayLike<number | bigint>): Out {
  if (values.length <= 16) return Array.from(values, Number);
  const bytes = BigInt64Array.from(Array.from(values, (v) => BigInt(v)));
  return { len: values.length, sha256: createHash("sha256").update(new Uint8Array(bytes.buffer)).digest("hex").slice(0, 24) };
}

function operand(o: any) {
  if (o.dtype === "py") return fromHex(o.value);
  return inputs[o.name].data as Float64Array | Float32Array | BigInt64Array;
}

function run(c: Case): Out {
  const a = c.args;
  switch (c.op) {
    case "linspace": {
      const start = fromHex(a.start);
      const stop = fromHex(a.stop);
      return a.dtype === "int64"
        ? describeInts(linspaceInt64(start, stop, a.num, a.endpoint))
        : describeFloats(linspace(start, stop, a.num, a.endpoint));
    }
    case "linspace_round":
      return describeInts(linspace(0, a.stop, a.num).map(rint));
    case "interp": {
      const left = a.left === undefined ? undefined : fromHex(a.left);
      const right = a.right === undefined ? undefined : fromHex(a.right);
      return describeFloats(interp(inputs[a.x].data, inputs[a.xp].data, inputs[a.fp].data, left, right));
    }
    case "isclose":
    case "allclose": {
      const options = { rtol: operand(a.rtol), atol: operand(a.atol), equalNan: a.equal_nan, columns: a.columns };
      if (c.op === "allclose") return [allclose(operand(a.a), operand(a.b), options) ? 1 : 0];
      return describeInts(isclose(operand(a.a), operand(a.b), options));
    }
  }
}

/** Within float64_math_functions: 1e-12 absolute or relative, NaN and infinities in the same places. */
function withinMath(actual: Float64Array, wanted: Float64Array): string | null {
  for (let i = 0; i < wanted.length; i++) {
    const [x, y] = [actual[i], wanted[i]];
    if (Number.isNaN(y) || !Number.isFinite(y) ? !Object.is(x, y) && !(Number.isNaN(x) && Number.isNaN(y)) : !(Math.abs(x - y) <= 1e-12 || Math.abs(x - y) <= 1e-12 * Math.abs(y))) {
      return `index ${i}: ${x} vs ${y}`;
    }
  }
  return null;
}

test("the reference data are NumPy 2.5.5 results and are not empty", () => {
  const count = (op: string) => cases.filter((c) => c.op === op).length;
  expect(count("linspace")).toBeGreaterThan(1000);
  expect(count("interp")).toBeGreaterThan(70);
  expect(count("isclose")).toBeGreaterThan(250);
  expect(count("allclose")).toBeGreaterThan(70);
});

test("linspace, with and without dtype=int64, matches NumPy exactly", () => {
  for (const [index, c] of cases.entries()) {
    if (c.op !== "linspace" && c.op !== "linspace_round") continue;
    const what = `case ${index} ${JSON.stringify(c.args)}`;
    if (c.err) {
      let error: any;
      try {
        run(c);
      } catch (e) {
        error = e;
      }
      expect(error, what).toBeInstanceOf(Error);
      expect([serializeError(error).registered, error.message], what).toEqual(c.err);
    } else {
      expect(run(c), what).toEqual(c.out);
    }
  }
});

test("interp matches NumPy: bit for bit, or within 1e-12 for extreme magnitudes", () => {
  for (const [index, c] of cases.entries()) {
    if (c.op !== "interp") continue;
    const what = `case ${index} ${c.args.group}`;
    if (c.err) {
      let error: any;
      try {
        run(c);
      } catch (e) {
        error = e;
      }
      expect(error, what).toBeInstanceOf(Error);
      expect([serializeError(error).registered, error.message], what).toEqual(c.err);
    } else if (c.args.group === "extreme") {
      const left = c.args.left === undefined ? undefined : fromHex(c.args.left);
      const actual = interp(inputs[c.args.x].data, inputs[c.args.xp].data, inputs[c.args.fp].data, left);
      expect(Array.isArray(c.out), what).toBe(true);
      const wanted = Float64Array.from(c.out as string[], fromHex);
      expect(withinMath(actual, wanted), what).toBeNull();
    } else {
      expect(run(c), what).toEqual(c.out);
    }
  }
});

test("isclose and allclose match NumPy for every element", () => {
  for (const [index, c] of cases.entries()) {
    if (c.op !== "isclose" && c.op !== "allclose") continue;
    expect(run(c), `case ${index} ${c.op} ${JSON.stringify(c.args).slice(0, 300)}`).toEqual(c.out);
  }
});
