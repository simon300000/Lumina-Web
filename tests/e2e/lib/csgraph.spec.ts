// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/csgraph.ts in a module Worker of each browser, with every case of web/test/lib/csgraph.test.ts.
// Expected values are the stored results of SciPy 1.18.1; nothing is regenerated.
//
// Pass criteria, fixed before this test was run for the first time, the same as in the Node test:
// - The number of components and the label of every vertex (E), and their type (int32). Complete results
//   are compared where they are stored, and the SHA-256 always.
import { expect } from "@playwright/test";
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { expectStored, test, valueOf, type Stored } from "./library";

interface GraphCase {
  name: string;
  n: number;
  count: number;
  labels: Omit<Stored, "shape">;
}

const cases = fixtureJson("label/cases.json").graph as GraphCase[];
const inputs = fixtureNpz("label/inputs.npz");
const expected = fixtureNpz("label/expected.npz");

test("connected_components", async ({ run }) => {
  expect(cases.length).toBe(18);
  const outcomes = await run("csgraph", "calls", cases.map((c) =>
    ["connectedComponents", c.n, inputs[`graph.${c.name}.first`].data, inputs[`graph.${c.name}.second`].data]));
  expect(outcomes.length).toBe(cases.length);
  for (const [i, c] of cases.entries()) {
    const { count, labels } = valueOf(outcomes[i], c.name);
    expect(count, c.name).toBe(c.count);
    expect([c.labels.dtype, labels.constructor.name], c.name).toEqual(["int32", "Int32Array"]);
    expectStored(labels, { ...c.labels, shape: [c.n] }, expected, "always", c.name);
  }
});
