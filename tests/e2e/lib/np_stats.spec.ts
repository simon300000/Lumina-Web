// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/np_stats.ts in a module Worker of each browser, with every case of web/test/lib/np_stats.test.ts.
// Expected values are the stored results of NumPy 2.5.5 (macOS arm64); nothing is regenerated.
//
// Pass criteria, fixed before this test was run for the first time, the same as in the Node test (class E,
// no tolerance): every value has the same bits, except that -0 equals 0 and NaN only has to be in the same
// position. The type of array results, error classes and messages are identical. Errors are checked after
// they were sent from the Worker to the page.
import { createHash } from "node:crypto";
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { check, eachCase, expectError, test, valueOf, type Outcome } from "./library";

type Result = { dtype: string; shape: number[]; bits: string[] | string } | { error: string; message: string };
type Case = [name: "median" | "percentile", input: string, axis: null | 0 | -1, q: number | null, result: Result];

const inputs = fixtureNpz("stats/inputs.npz");
const { cases } = fixtureJson("stats/cases.json") as { cases: Case[] };

function call([name, input, axis, q]: Case): unknown[] {
  const { data, shape } = inputs[input];
  const [rows, cols] = shape;
  if (name === "percentile") return axis === null ? ["percentile", data, q] : ["percentileColumns", data, rows, cols, q];
  if (axis === null) return ["median", data];
  return [axis === 0 ? "medianColumns" : "medianRows", data, rows, cols];
}

function bitsOf(result: ArrayLike<number>): string[] | string {
  const values = Float64Array.from(result, (x) => x + 0);
  const bits = new BigUint64Array(values.buffer);
  for (let i = 0; i < values.length; i++) if (Number.isNaN(result[i])) bits[i] = 0x7ff8000000000000n;
  if (values.length <= 8) return Array.from(bits, (x) => x.toString(16).padStart(16, "0"));
  return createHash("sha256").update(new Uint8Array(values.buffer)).digest("hex");
}

for (const [name, count] of [["median", 132], ["percentile", 370]] as const) {
  test(name, async ({ run }) => {
    const selected = cases.filter((c) => c[0] === name);
    check(selected.length).toBe(count);
    const outcomes: Outcome[] = await run("np_stats", "calls", selected.map(call));
    check(outcomes.length).toBe(selected.length);
    const label = (item: Case) => `${name}(${item[1]}, axis=${item[2]}, q=${item[3]})`;
    await eachCase(selected, label, (item, i) => {
      const what = label(item);
      const wanted = item[4];
      if ("error" in wanted) {
        expectError(outcomes[i], wanted.error, wanted.message, what);
        return;
      }
      const result = valueOf(outcomes[i], what);
      if (typeof result === "number") {
        check(wanted.shape, what).toEqual([]);
        check(bitsOf([result]), what).toEqual(wanted.bits);
      } else {
        check([result.length], what).toEqual(wanted.shape);
        check(result.constructor.name, what).toBe(wanted.dtype === "float32" ? "Float32Array" : "Float64Array");
        check(bitsOf(result), what).toEqual(wanted.bits);
      }
    });
  });
}

test("every stored case is covered", () => {
  check(cases.length).toBe(502);
});
