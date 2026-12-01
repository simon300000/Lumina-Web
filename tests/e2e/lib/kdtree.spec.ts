// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/kdtree.ts (both classes) in a module Worker of each browser, with every case of
// web/test/lib/kdtree.test.ts. Expected values are the stored results of SciPy 1.18.1; nothing is regenerated.
//
// Pass criteria, fixed before this test was run for the first time, the same as in the Node test:
// - Tree (E): order of the points, and split_dim, split, start and end of every node.
// - query() (E): indices, including ties and their order for k > 1, and index n with distance Infinity
//   where there are fewer than k points. query_ball_point() (E): indices in SciPy's order.
// - Distances and splits: exactly equal (max_abs 0), except that -0 equals 0.
// - Error classes and messages (E), checked after the error was sent from the Worker to the page.
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { check, eachCase, expectError, expectStored, test, valueOf, type Outcome, type Stored } from "./library";

interface Case {
  name: string;
  kind: "KDTree" | "cKDTree";
  n: number;
  indices: Stored;
  nodes: Record<"dim" | "split" | "start" | "end", Stored>;
  queries: { k: number; d: Stored; i: Stored }[];
  balls: { r: number; counts: Stored; i: Stored }[];
}

const { cases, errors, shapes } = fixtureJson("kdtree/cases.json") as {
  cases: Case[];
  errors: Record<string, [string, string]>;
  shapes: Record<string, number[]>;
};
const inputs = fixtureNpz("kdtree/inputs.npz");
const stored = fixtureNpz("kdtree/expected.npz");
// Signed zeros are equal (E).
const zero = (a: any) => (a instanceof Float64Array ? a.map((v) => v + 0) : a);
const expected = Object.fromEntries(Object.entries(stored).map(([key, a]) => [key, { ...a, data: zero(a.data) }]));

/** uint32 values, as in gen_numerics_kdtree.py. */
function hashed(n: number, seed: number): Uint32Array {
  return Uint32Array.from({ length: n }, (_, i) => {
    let x = (i + seed) >>> 0;
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 15), 0xc2b2ae35);
    return x ^ (x >>> 16);
  });
}
const formulas: Record<string, () => [Float64Array, Float64Array]> = {
  formula_u8_40000: () => [
    Float64Array.from(hashed(120000, 1), (v) => v >>> 24),
    Float64Array.from(hashed(15000, 2_000_000), (v) => v >>> 24),
  ],
  formula_f64_40000: () => [
    Float64Array.from(hashed(120000, 3_000_000), (v) => v / 2 ** 24),
    Float64Array.from(hashed(15000, 4_000_000), (v) => v / 2 ** 24),
  ],
};
const load = (name: string) => formulas[name]?.() ?? [inputs[name + ".points"].data, inputs[name + ".queries"].data];

const compare = (actual: Int32Array | Float64Array, want: Stored, what: string) =>
  expectStored(zero(actual), want, expected, "if not stored", what);

for (const kind of ["KDTree", "cKDTree"] as const) {
  test(`${kind}: tree, query and query_ball_point`, async ({ run }) => {
    const selected = cases.filter((c) => c.kind === kind);
    check(selected.length).toBe(cases.length / 2);
    await eachCase(selected, (c) => c.name, async (c) => {
      const [points, queries] = load(c.name);
      const ks = c.queries.map((q) => q.k);
      const radii = c.balls.map((b) => b.r);
      const [outcome] = await run("kdtree", "tree", kind, points, queries, ks, radii);
      const tree = valueOf(outcome, c.name);
      check(tree.n, c.name).toBe(c.n);
      compare(tree.indices, c.indices, c.name + " indices");
      compare(tree.splitDim, c.nodes.dim, c.name + " split_dim");
      compare(tree.split, c.nodes.split, c.name + " split");
      compare(tree.start, c.nodes.start, c.name + " start");
      compare(tree.end, c.nodes.end, c.name + " end");
      check([tree.queries.length, tree.balls.length], c.name).toEqual([ks.length, radii.length]);
      for (const [i, q] of c.queries.entries()) {
        compare(tree.queries[i].indices, q.i, `${c.name} k=${q.k} indices`);
        compare(tree.queries[i].distances, q.d, `${c.name} k=${q.k} distances`);
      }
      for (const [i, ball] of c.balls.entries()) {
        compare(tree.balls[i].counts, ball.counts, `${c.name} r=${ball.r} counts`);
        compare(tree.balls[i].indices, ball.i, `${c.name} r=${ball.r} indices`);
      }
    });
  });
}

test("every case is covered", () => {
  check(cases.length).toBe(74);
  check(new Set(cases.map((c) => c.kind + c.name)).size).toBe(cases.length);
});

test("divided queries and flat results", async ({ run }) => {
  const [points, queries] = load("near_ties");
  const q = Float64Array.from(queries);
  const outcomes: Outcome[] = await run("kdtree", "single", [
    [points, "query", q, 12], [points, "query", q.slice(0, 21), 12], [points, "query", q.slice(21), 12],
  ]);
  const [whole, ...parts] = outcomes.map((o) => valueOf(o, "near_ties"));
  check(parts.flatMap((p) => [...p.indices])).toEqual([...whole.indices]);
  check(parts.flatMap((p) => [...p.distances])).toEqual([...whole.distances]);

  const rows = { point: 1, row: 1, rows: 2 };
  for (const [label, count] of Object.entries(rows)) {
    for (const k of [1, 2]) {
      const size = shapes[`${label}_k${k}`].reduce((a, b) => a * b, 1);
      const [outcome] = await run("kdtree", "single", [[inputs["sorted.points"].data, "query", new Float64Array(3 * count), k]]);
      check(valueOf(outcome, label).indices.length, `${label} k=${k}`).toBe(size);
    }
  }
});

test("the same input is rejected", async ({ run }) => {
  const good = new Float64Array(9);
  const items: [string, unknown[]][] = [];
  for (const [label, bad] of [["nan", NaN], ["inf", Infinity], ["neg_inf", -Infinity]] as const) {
    items.push(["points_" + label, [[1, bad, 2], "build", [], 0]]);
    items.push(["queries_" + label, [good, "query", [1, bad, 2], 1]]);
    items.push(["ball_" + label, [good, "ball", [1, bad, 2], 1]]);
  }
  items.push(["k0", [good, "query", new Float64Array(6), 0]]);
  check(items.map(([label]) => label).sort()).toEqual(Object.keys(errors).sort());
  const outcomes: Outcome[] = await run("kdtree", "single", items.map(([, item]) => item));
  await eachCase(items, ([label]) => label, ([label], i) =>
    expectError(outcomes[i], errors[label][0], errors[label][1], label));
});
