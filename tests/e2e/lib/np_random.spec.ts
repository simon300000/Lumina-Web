// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/np_random.ts and python_random.ts in a module Worker of each browser, with every case of
// web/test/lib/np_random.test.ts. Expected values are the stored results of NumPy 2.5.5 and CPython 3.12;
// nothing is regenerated.
//
// Pass criteria, fixed before this test was run for the first time, the same as in the Node test (class E,
// no tolerance): every float64 has the same bits, including the sign of zero. Integers, error classes and
// messages, and the state left for the next call are identical. Probabilities are accepted or rejected
// exactly as in NumPy, also at the limit of the sum and for NaN and infinity. Errors are checked after they
// were sent from the Worker to the page.
import { createHash } from "node:crypto";
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { check, eachCase, expectError, test, valueOf, type Outcome } from "./library";

interface Call {
  op: string;
  widths?: string;
  p?: string;
  result?: { len: number; first: string; sha256: string };
  error?: string;
}

const inputs = fixtureNpz("random/inputs.npz");
const { cases } = fixtureJson("random/cases.json") as { cases: [kind: string, seed: string, calls: Call[]][] };
const KINDS: Record<string, number> = { default_rng: 11, RandomState: 8, Random: 11 };

const parseSeed = (text: string) => (text.startsWith("-") ? -BigInt(text.slice(1)) : BigInt(text));

for (const [kind, count] of Object.entries(KINDS)) {
  test(`${kind === "Random" ? "python_random" : "np_random"}: ${kind}`, async ({ run }) => {
    const selected = cases.filter((c) => c[0] === kind);
    check(selected.length).toBe(count);
    await eachCase(selected, (c) => `${kind}(${c[1].slice(0, 30)})`, async ([, seedText, calls]) => {
      const seed = parseSeed(seedText);
      // Small seeds are passed as numbers, as product code does.
      const value = Number.isSafeInteger(Number(seed)) ? Number(seed) : seed;
      const outcomes: Outcome[] = await run("np_random", "sequence", kind, value, calls.map(({ result, error, ...call }) => ({
        ...call,
        widths: call.widths === undefined ? undefined : inputs[call.widths].data,
        p: call.p === undefined ? undefined : inputs[call.p].data,
      })));
      check(outcomes.length).toBe(calls.length);
      const label = (call: Call, i: number) => `${kind}(${seedText.slice(0, 30)}) call ${i}: ${call.op}`;
      await eachCase(calls, label, (call, i) => {
        const what = label(call, i);
        if (call.error !== undefined) {
          expectError(outcomes[i], "ValueError", call.error, what);
          return;
        }
        const values = valueOf(outcomes[i], what);
        check(values.constructor.name, what).toBe("Float64Array");
        const data = Buffer.from(values.buffer, values.byteOffset, values.byteLength);
        const sha256 = createHash("sha256").update(data).digest("hex");
        check({ len: values.length, first: data.subarray(0, 32).toString("hex"), sha256 }, what).toEqual(call.result);
      });
    });
  });
}

test("every stored case is covered", () => {
  check(cases.length).toBe(30);
  check(cases.reduce((sum, c) => sum + c[2].length, 0)).toBe(551);
});
