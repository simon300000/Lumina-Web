// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/np_math.ts (linspace, linspaceInt64, linspaceInt64Safe, interp, isclose, allclose) in a module
// Worker of each browser, with every case of web/test/lib/np_math.test.ts and np_math_more.test.ts: the 1555
// cases of tests/fixtures/numerics/math/ and the 584 of math/more/, including errors, int64, float32 and the
// extreme interp cases. Expected values are the stored results of NumPy 2.5.5 (macOS arm64); nothing is
// regenerated.
//
// Pass criteria, fixed before this test was run for the first time, the same as in the Node tests (class E, no
// tolerance): linspace, linspaceInt64, interp, isclose and allclose are identical to NumPy (-0 equals 0, NaN
// is one pattern; interp is a plain division and one fused multiply-add per value); linspaceInt64 returns a
// BigInt64Array and linspaceInt64Safe the same integers as a Float64Array, or a RangeError when one is not a
// safe integer; errors have the registered class ValueError and the message of NumPy. Values and errors are
// checked after the Worker has sent them to the page.
import { createHash } from "node:crypto";
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { check, eachCase, expectError, test, valueOf, type Outcome } from "./library";

type Out = string[] | number[] | { len: number; sha256: string };
interface Case {
  op: "linspace" | "linspace_round" | "linspace_int64" | "interp" | "isclose" | "allclose";
  args: any;
  out?: Out;
  err?: [string, string];
}

const first = { inputs: fixtureNpz("math/inputs.npz"), cases: (fixtureJson("math/cases.json") as { cases: Case[] }).cases };
const more = { inputs: fixtureNpz("math/more/inputs.npz"), cases: (fixtureJson("math/more/cases.json") as { cases: Case[] }).cases };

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

/** The representation of the generators: -0 as 0, one NaN, a digest for more than 16 values. */
function describeFloats(values: Float64Array): Out {
  if (values.length <= 16) return Array.from(values, toHex);
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = values[i] === 0 ? 0 : values[i];
  const bits = new BigUint64Array(out.buffer);
  for (let i = 0; i < values.length; i++) if (Number.isNaN(values[i])) bits[i] = 0x7ff8000000000000n;
  return { len: values.length, sha256: sha(new Uint8Array(out.buffer)) };
}

/** Integers: numbers in the first data (up to 16 values), decimal strings in the second. */
function describeInts(values: ArrayLike<number | bigint>, asText: boolean): Out {
  if (values.length <= 16) return Array.from(values, (v) => (asText ? String(v) : Number(v))) as Out;
  const out = BigInt64Array.from(Array.from(values, (v) => BigInt(v)));
  return { len: values.length, sha256: sha(new Uint8Array(out.buffer)) };
}

const end = (v: any): number => (typeof v === "object" ? Number(BigInt(v.int)) : fromHex(v));

type Inputs = typeof first.inputs;
const operand = (o: any, inputs: Inputs) => (o.dtype === "py" ? fromHex(o.value) : inputs[o.name].data);

/** The call [function, ...arguments] of a case. */
function callOf(c: Case, inputs: Inputs): [string, ...unknown[]] {
  const a = c.args;
  switch (c.op) {
    case "linspace":
      return [a.dtype === "int64" ? "linspaceInt64" : "linspace", fromHex(a.start), fromHex(a.stop), a.num, a.endpoint];
    case "linspace_int64":
      return ["linspaceInt64", end(a.start), end(a.stop), a.num, a.endpoint];
    case "linspace_round":
      return ["linspaceRound", a.stop, a.num];
    case "interp":
      return ["interp", inputs[a.x].data, inputs[a.xp].data, inputs[a.fp].data,
        a.left === undefined ? undefined : fromHex(a.left), a.right === undefined ? undefined : fromHex(a.right)];
    case "isclose":
    case "allclose":
      return [c.op, operand(a.a, inputs), operand(a.b, inputs),
        { rtol: operand(a.rtol, inputs), atol: operand(a.atol, inputs), equalNan: a.equal_nan, columns: a.columns }];
  }
  throw new Error(`unknown operation ${c.op}`);
}

function describe(c: Case, value: any, isMore: boolean): Out {
  switch (c.op) {
    case "linspace":
      return c.args.dtype === "int64" ? describeInts(value, false) : describeFloats(value);
    case "linspace_int64":
      return describeInts(value, true);
    case "linspace_round":
      return describeInts(value, false);
    case "interp":
      return describeFloats(value);
    case "isclose":
      return describeInts(value, isMore);
    case "allclose":
      return [value ? 1 : 0];
  }
}

const label = (c: Case, i: number) => `case ${i} ${c.op} ${JSON.stringify(c.args).slice(0, 160)}`;

for (const [name, data, isMore] of [["first data", first, false], ["more data", more, true]] as const) {
  test(`np_math: ${name}`, async ({ run }) => {
    const cases = data.cases;
    check(cases.length).toBe(isMore ? 584 : 1555);
    const outcomes: Outcome[] = [];
    for (let start = 0; start < cases.length; start += 60) {
      const batch = cases.slice(start, start + 60).map((c) => callOf(c, data.inputs));
      outcomes.push(...(await run("np_math", "calls", batch)));
    }
    check(outcomes.length).toBe(cases.length);
    await eachCase(cases, label, (c, i) => {
      const what = label(c, i);
      if (c.err) {
        expectError(outcomes[i], c.err[0] as "ValueError", c.err[1], what);
        return;
      }
      const value = valueOf(outcomes[i], what);
      check(describe(c, value, isMore), what).toEqual(c.out);
      if (c.op === "linspace" && c.args.dtype === "int64") check(value.constructor.name, what).toBe("BigInt64Array");
      if (c.op === "linspace" && c.args.dtype !== "int64") check(value.constructor.name, what).toBe("Float64Array");
    });
  });
}

test("np_math: linspaceInt64Safe", async ({ run }) => {
  const cases = more.cases.filter((c) => c.op === "linspace_int64");
  check(cases.length).toBeGreaterThan(300);
  const args = cases.map((c) => [end(c.args.start), end(c.args.stop), c.args.num, c.args.endpoint]);
  const exact: Outcome[] = [];
  const safe: Outcome[] = [];
  for (let start = 0; start < cases.length; start += 60) {
    const part = args.slice(start, start + 60);
    exact.push(...(await run("np_math", "calls", part.map((a) => ["linspaceInt64", ...a]))));
    safe.push(...(await run("np_math", "calls", part.map((a) => ["linspaceInt64Safe", ...a]))));
  }
  await eachCase(cases, label, (c, i) => {
    const what = label(c, i);
    const values: BigInt64Array = valueOf(exact[i], what);
    if (Array.from(values).every((v) => v >= -9007199254740991n && v <= 9007199254740991n)) {
      const numbers = valueOf(safe[i], what);
      check(numbers.constructor.name, what).toBe("Float64Array");
      check(Array.from(numbers, BigInt), what).toEqual(Array.from(values));
    } else {
      check([safe[i].error?.registered, safe[i].error?.name], what).toEqual([null, "RangeError"]);
    }
  });
});
