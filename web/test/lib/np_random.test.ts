// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits, written before np_random.ts and python_random.ts existed. Everything is level E:
// - Floats must have the same float64 bits as NumPy 2.5.5 or CPython 3.12, including the sign of zero.
// - Integers, error messages and the state left for the next call must be identical.
// - Probabilities must be accepted or rejected exactly as in NumPy, also at the limit of the sum
//   (1 +- 2**-26, inclusive) and for NaN and infinity.
// There is no numeric tolerance.
// Reference data: tools/oracle/gen_numerics_random.py. It must not be changed to make a test pass.
// A None seed gives different results on every run. The original never passes one, so it is not ported.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { ValueError } from "../../src/engine/errors.ts";
import { defaultRng, RandomState } from "../../src/lib/np_random.ts";
import { Random } from "../../src/lib/python_random.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

interface Call {
  op: "random" | "integers" | "choice" | "uniform";
  n?: number;
  widths?: string;
  p?: string;
  a?: number;
  b?: number;
  repeat?: number;
  result?: { len: number; first: string; sha256: string };
  error?: string;
}

const inputs = fixtureNpz("random/inputs.npz");
const { cases } = fixtureJson("random/cases.json") as { cases: ["default_rng" | "RandomState" | "Random", string, Call[]][] };

const parseSeed = (text: string) => (text.startsWith("-") ? -BigInt(text.slice(1)) : BigInt(text));

function create(kind: string, seed: number | bigint): (call: Call) => number[] | Float64Array {
  const repeat = (call: Call, draw: () => number) => Array.from({ length: call.repeat! }, draw);
  if (kind === "default_rng") {
    const rng = defaultRng(seed);
    return (call) =>
      call.op === "random" ? rng.random(call.n!) : rng.integers(Float64Array.from(inputs[call.widths!].data, Number));
  }
  if (kind === "RandomState") {
    const rng = new RandomState(Number(seed));
    return (call) => repeat(call, () => rng.choice(call.n!, call.p === undefined ? undefined : inputs[call.p].data));
  }
  const rng = new Random(seed);
  return (call) => repeat(call, () => rng.uniform(call.a!, call.b!));
}

function digest(values: ArrayLike<number>) {
  const data = new Uint8Array(Float64Array.from(values).buffer);
  return {
    len: values.length,
    first: Buffer.from(data.subarray(0, 32)).toString("hex"),
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

test.each(cases.map(([kind, seed, calls]) => [kind, seed.slice(0, 30), seed, calls] as const))(
  "%s(%s)",
  (kind, _label, seedText, calls) => {
    const seed = parseSeed(seedText);
    // Small seeds are passed as numbers, as product code does.
    const value = Number.isSafeInteger(Number(seed)) ? Number(seed) : seed;
    let draw: ((call: Call) => ArrayLike<number>) | undefined;
    calls.forEach((call, i) => {
      const label = `call ${i}: ${JSON.stringify({ ...call, result: undefined })}`;
      let values: ArrayLike<number> | undefined;
      let thrown: unknown;
      try {
        draw ??= create(kind, value);
        values = draw(call);
      } catch (e) {
        thrown = e;
      }
      if (call.error !== undefined) {
        expect(thrown, label).toBeInstanceOf(ValueError);
        expect((thrown as Error).message, label).toBe(call.error);
      } else {
        expect(thrown, label).toBeUndefined();
        expect(digest(values!), label).toEqual(call.result);
      }
    });
  },
);

test("every generator is covered", () => {
  expect(cases.map((c) => c[0]).filter((kind) => kind === "default_rng").length).toBe(11);
  expect(cases.map((c) => c[0]).filter((kind) => kind === "RandomState").length).toBe(8);
  expect(cases.map((c) => c[0]).filter((kind) => kind === "Random").length).toBe(11);
});
