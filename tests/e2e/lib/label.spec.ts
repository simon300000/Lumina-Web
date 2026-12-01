// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/label.ts in a module Worker of each browser, with every case of web/test/lib/label.test.ts.
// Expected values are the stored results of SciPy 1.18.1; nothing is regenerated.
//
// Pass criteria, fixed before this test was run for the first time, the same as in the Node test:
// - label() (E): the number of components, every label, length and type (int32).
// - find_objects() (E): start and stop of every label, and -1 for missing labels.
// - distance_transform_edt() indices (E): the chosen seed of every pixel, including ties.
// Complete results are compared where they are stored, and the SHA-256 always.
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { check, eachCase, expectStored, test, valueOf, type Stored } from "./library";

interface LabelCase {
  name: string;
  shape: [number, number, number];
  formula: boolean;
  count: number;
  labels: Stored;
  bounds?: Stored;
}

const cases = fixtureJson("label/cases.json") as {
  label: LabelCase[];
  gaps: Stored;
  edt: { name: string; shape: [number, number]; indices: Stored }[];
};
const inputs = fixtureNpz("label/inputs.npz");
const expected = fixtureNpz("label/expected.npz");

/** (hashed(n, 7) % 100) < 33, as in gen_numerics_label.py. */
function formula(n: number): Uint8Array {
  return Uint8Array.from({ length: n }, (_, i) => {
    let x = (i + 7) >>> 0;
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 15), 0xc2b2ae35);
    return ((x ^ (x >>> 16)) >>> 0) % 100 < 33 ? 1 : 0;
  });
}

test("label and find_objects", async ({ run }) => {
  check(cases.label.length).toBe(22);
  const items = cases.label.map((c) => {
    const size = c.shape[0] * c.shape[1] * c.shape[2];
    return [c.formula ? formula(size) : inputs["label." + c.name].data, c.shape, c.bounds !== undefined];
  });
  const outcomes = await run("label", "components", items);
  check(outcomes.length).toBe(cases.label.length);
  await eachCase(cases.label, (c) => c.name, (c, i) => {
    const { labels, count, bounds } = valueOf(outcomes[i], c.name);
    check(count, c.name).toBe(c.count);
    check([c.labels.dtype, labels.constructor.name], c.name).toEqual(["int32", "Int32Array"]);
    expectStored(labels, c.labels, expected, "always", c.name);
    if (c.bounds) expectStored(bounds, c.bounds, expected, "always", c.name + " bounds");
  });
});

test("find_objects marks labels that do not occur", async ({ run }) => {
  const { data, shape } = inputs.gaps;
  const [outcome] = await run("label", "calls", [["findObjects", data, shape]]);
  expectStored(valueOf(outcome, "gaps"), cases.gaps, expected, "always", "gaps");
});

test("distance_transform_edt", async ({ run }) => {
  check(cases.edt.length).toBe(11);
  const outcomes = await run("label", "calls", cases.edt.map((c) =>
    ["distanceTransformIndices", inputs["edt." + c.name].data.map((v: number) => 1 - v), ...c.shape]));
  check(outcomes.length).toBe(cases.edt.length);
  await eachCase(cases.edt, (c) => c.name, (c, i) => {
    expectStored(valueOf(outcomes[i], c.name), c.indices, expected, "always", c.name);
  });
});
