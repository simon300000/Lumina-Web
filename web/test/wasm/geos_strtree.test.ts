// SPDX-License-Identifier: AGPL-3.0-only
/** STRtree, contains_xy: indices, order and distances must equal Shapely 2.2.0 exactly. */
import { beforeAll, expect, test } from "vitest";
import * as g from "../../src/wasm/geos.ts";
import { readJson, readNpz, readPool } from "./geos_fixtures.ts";

interface Fixture {
  size: number;
  boxes: number;
  query: Record<string, [number[], number[]]>;
  nearest: {
    options: { all_matches?: boolean; exclusive?: boolean; max_distance?: number };
    index: [number[], number[]];
    distance: number[];
  }[];
  contains_xy: { xy: number[]; hits: Record<string, number[]> };
}

const fixture = readJson<Fixture>("strtree.json");
const pool = readPool(readNpz("strtree.npz"), "tree");
const boxes = pool.slice(0, fixture.boxes);
const queries = pool.slice(fixture.boxes);

beforeAll(() => g.initGeos());

test.each(Object.keys(fixture.query))("query %s", (name) => {
  g.withSTRtree(boxes, (tree) => {
    expect(tree.size).toBe(fixture.size);
    const predicate = (name || undefined) as g.TreePredicate | undefined;
    const [source, index] = tree.query(queries, predicate);
    expect([[...source], [...index]]).toEqual(fixture.query[name]);
    // A single geometry gives its slice of the tree indices.
    const first = [...index].filter((_, position) => source[position] === 0);
    expect([...tree.query(queries[0]!, predicate)]).toEqual(first);
  });
});

test.each(fixture.nearest)("query_nearest $options", ({ options, index, distance }) => {
  g.withSTRtree(boxes, (tree) => {
    const result = tree.queryNearest(queries, {
      allMatches: options.all_matches, exclusive: options.exclusive, maxDistance: options.max_distance,
    });
    expect([[...result.source], [...result.tree]]).toEqual(index);
    expect([...result.distance]).toEqual(distance);
  });
});

test("contains_xy", () => {
  const { names } = readJson<{ names: string[] }>("geometry.json");
  const source = readPool(readNpz("geometry.npz"), "source");
  const { xy, hits } = fixture.contains_xy;
  const xs = xy.filter((_, index) => index % 2 === 0);
  const ys = xy.filter((_, index) => index % 2 === 1);
  for (const [name, expected] of Object.entries(hits)) {
    const result = g.containsXY(source[names.indexOf(name)]!, xs, ys);
    expect([...result.keys()].filter((index) => result[index] === 1), name).toEqual(expected);
  }
});

test("empty trees and invalid arguments", () => {
  g.withSTRtree([], (tree) => {
    expect(tree.query(new g.Point(0, 0))).toEqual(new Int32Array(0));
    expect(tree.query([new g.Point(0, 0)])).toEqual([new Int32Array(0), new Int32Array(0)]);
    expect(tree.queryNearest(new g.Point(0, 0)).distance).toHaveLength(0);
    expect(() => tree.query(new g.Point(0, 0), "x" as g.TreePredicate)).toThrow(/^'x' is not a valid option/);
    expect(() => tree.query(new g.Point(0, 0), "disjoint" as g.TreePredicate)).toThrow(/^'disjoint' is not a valid/);
    expect(() => tree.queryNearest(new g.Point(0, 0), { maxDistance: 0 })).toThrow("max_distance must be greater than 0");
  });
  const tree = new g.STRtree([g.box(0, 0, 1, 1)]);
  tree.free();
  tree.free();
  expect(() => tree.query(new g.Point(0, 0))).toThrow("already freed");
});
