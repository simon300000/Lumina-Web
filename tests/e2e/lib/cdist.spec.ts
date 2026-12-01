// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/cdist.ts in a module Worker of each browser, alone and with argpartitionRows(), with every case
// of web/test/lib/cdist.test.ts. Expected values are the stored results of SciPy 1.18.1 and NumPy 2.5.5;
// nothing is regenerated.
//
// Pass criteria, fixed before this test was run for the first time, the same as in the Node test:
// - Distances: exactly equal (max_abs 0), with NaN and infinities in the same places. Complete results are
//   compared where they are stored, otherwise the SHA-256.
// - _top_k_candidate_rows_blockwise() of material_cache.py: indices and their order (E), also for near ties,
//   and exactly equal distances (SHA-256 of all bytes).
import { createHash } from "node:crypto";
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { check, eachCase, expectStored, test, valueOf, type Stored } from "./library";

const cases = fixtureJson("label/cases.json").cdist as { name: string; d: Stored }[];
const expected = fixtureNpz("label/expected.npz");
const inputs = fixtureNpz("label/inputs.npz");
const topk = fixtureJson("label/topk.json") as { name: string; k: number; shape: [number, number]; i: string; d: string }[];
const arrays = fixtureNpz("label/topk.npz");

test("cdist", async ({ run }) => {
  check(cases.length).toBe(9);
  const outcomes = await run("cdist", "calls", cases.map(({ name }) =>
    ["cdist", inputs[`cdist.${name}.a`].data, inputs[`cdist.${name}.b`].data]));
  check(outcomes.length).toBe(cases.length);
  await eachCase(cases, (c) => c.name, (c, i) => {
    const distances = valueOf(outcomes[i], c.name);
    check(distances.constructor.name, c.name).toBe("Float64Array");
    expectStored(distances, c.d, expected, "if not stored", c.name);
  });
});

test("cdist with argpartitionRows", async ({ run }) => {
  check(topk.length).toBe(18);
  const outcomes = await run("cdist", "topk", topk.map(({ name, k }) => {
    const targets = arrays[name + ".targets"];
    const candidates = arrays[name + ".candidates"];
    return [targets.data, candidates.data, targets.shape[0], candidates.shape[0], k];
  }));
  check(outcomes.length).toBe(topk.length);
  await eachCase(topk, (c) => `${c.name}, top ${c.k}`, (c, i) => {
    const what = `${c.name}, top ${c.k}`;
    const { indices, selected } = valueOf(outcomes[i], what);
    const digest = (type: string, a: Int32Array | Float64Array) =>
      createHash("sha256").update(`${type}|${c.shape.join(",")}|`)
        .update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)).digest("hex");
    check([indices.constructor.name, selected.constructor.name], what).toEqual(["Int32Array", "Float64Array"]);
    check([indices.length, selected.length], what).toEqual([c.shape[0] * c.shape[1], c.shape[0] * c.shape[1]]);
    check(digest("<i4", indices), what).toBe(c.i);
    check(digest("<f8", selected), what).toBe(c.d);
  });
});
