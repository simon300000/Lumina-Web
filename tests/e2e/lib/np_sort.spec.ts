// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/np_sort.ts, np_round.ts and isin() in a module Worker of each browser, with every case of
// web/test/lib/np_sort.test.ts and np_isin.test.ts. Expected values are the stored results of NumPy 2.5.5
// (macOS arm64); nothing is regenerated.
//
// Pass criteria, fixed before this test was run for the first time, the same as in the Node tests (class E,
// no tolerance): indices, tie order (also of the default argsort and of argpartition), inverse indices,
// counts, masks, bits, values, error classes and messages are identical. -0 equals 0, and NaN only has to
// be in the same position. Errors are checked after they were sent from the Worker to the page.
// As in the Node test, one case is excluded: unpackbits of an empty array with count=20, for which the
// stored output is uninitialized memory (see np_sort.test.ts).
import { createHash } from "node:crypto";
import type { TypedArray } from "../../../web/src/lib/types";
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { check, eachCase, expectError, test, valueOf, type Outcome } from "./library";

type Expected = number[] | { len: number; sha256: string };
type Case = [op: string, names: string[], args: { count?: number }, result: Record<string, Expected> & { error?: string }];

const inputs = fixtureNpz("sort/inputs.npz");
const { cases } = fixtureJson("sort/cases.json") as { cases: Case[] };
const isUndefinedInNumPy = ([op, names, args]: Case) =>
  op === "unpackbits" && names[0] === "packed_0" && args.count === 20;

/** The same representation as expect() in gen_numerics_sort.py. */
function represent(a: TypedArray, inline: boolean) {
  if (inline) return Array.from(a as Iterable<number | bigint>, (x) => Number(typeof x === "bigint" ? BigInt.asIntN(64, x) : x));
  let values: Float64Array | BigInt64Array;
  if (a instanceof Float32Array || a instanceof Float64Array) {
    values = Float64Array.from(a, (x) => x + 0);
    const bits = new BigUint64Array(values.buffer);
    for (let i = 0; i < a.length; i++) if (a[i] !== a[i]) bits[i] = 0x7ff8000000000000n;
  } else {
    values = BigInt64Array.from(a as Iterable<number | bigint>, (x) => BigInt(x));
  }
  return { len: a.length, sha256: createHash("sha256").update(new Uint8Array(values.buffer)).digest("hex") };
}

const ROUND = ["rint", "round", "rintToUint8", "truncToUint8", "packbits", "unpackbits"];
const operations = [...new Set(cases.map(([op]) => op))];

for (const op of operations) {
  test(`${ROUND.includes(op) ? "np_round" : op === "isin" ? "isin" : "np_sort"}: ${op}`, async ({ run }) => {
    const selected = cases.filter((c) => c[0] === op && !isUndefinedInNumPy(c));
    let checked = 0;
    // Batches keep single messages small.
    for (let start = 0; start < selected.length; start += 50) {
      const batch = selected.slice(start, start + 50);
      const outcomes: Outcome[] = await run("np_sort", "operations", op,
        batch.map(([, names, args]) => [names.map((name) => inputs[name].data), inputs[names[0]].shape, args]));
      check(outcomes.length).toBe(batch.length);
      const label = ([, names, args]: Case) => `${op} ${names.join(",")} ${JSON.stringify(args)}`;
      await eachCase(batch, label, (item, i) => {
        const result = item[3];
        const what = label(item);
        checked++;
        const { error, ...wanted } = result;
        if (error !== undefined) {
          expectError(outcomes[i], "ValueError", error, what);
        } else {
          const value = valueOf(outcomes[i], what);
          check(Object.keys(wanted).length, what).toBeGreaterThan(0);
          for (const [key, want] of Object.entries(wanted)) {
            check(represent(value[key], Array.isArray(want)), `${what} ${key}`).toEqual(want);
          }
          if (op === "unique") check(represent(value.plain, false), what).toEqual(represent(value.values, false));
        }
      });
    }
    check(checked).toBe(selected.length);
  });
}

test("every stored case is covered", () => {
  check(cases.length).toBe(1882);
  check(cases.filter(isUndefinedInNumPy).length).toBe(1);
  check(operations.length).toBe(25);
  check(ROUND.every((op) => operations.includes(op))).toBe(true);
});

test("isin: more NumPy cases", async ({ run }) => {
  type IsinCase = ["isin", [string, string], object, { mask: Expected }];
  const more = fixtureNpz("sort_isin/inputs.npz");
  const isinCases = fixtureJson("sort_isin/cases.json").cases as IsinCase[];
  check(isinCases.length).toBe(25);
  const outcomes = await run("np_sort", "calls", isinCases.map(([, [a, b]]) => ["isin", more[a].data, more[b].data]));
  check(outcomes.length).toBe(isinCases.length);
  await eachCase(isinCases, (c) => c[1].join(", "), ([, names, , { mask }], i) => {
    const what = names.join(", ");
    check(represent(valueOf(outcomes[i], what), Array.isArray(mask)), what).toEqual(mask);
  });
});

// The expected mask follows from how the values are made, as in the Node test.
test("isin: more than 2**24 values", async ({ run }) => {
  const [outcome] = await run("np_sort", "isinLarge");
  check([...valueOf(outcome, "large")]).toEqual([1, 0, 1, 0, 0]);
});
