// SPDX-License-Identifier: AGPL-3.0-only
/**
 * relatePattern() with an array: the same as calling it for each geometry in order.
 *
 * Rules (E, exact), written before this file first ran:
 * - Without an error, the array result equals the single results, in order. An empty array gives [].
 * - When any single call fails, the array call throws the error of the FIRST failing single call:
 *   same class, name and text. Errors come from NaN geometries or from the pattern.
 * - The call after an error gives its normal result.
 * Geometries and patterns come from tests/fixtures/geos_relate (shapely 2.2.0 / GEOS 3.14.1).
 */
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { loadNpz } from "../../src/lib/npy.ts";
import { type Geometry, box, decodeGeometries, initGeos, relatePattern } from "../../src/wasm/geos.ts";

const root = new URL("../../../tests/fixtures/geos_relate/", import.meta.url);
const data = JSON.parse(readFileSync(new URL("relate.json", root), "utf8")) as {
  names: string[]; cases: { pattern: string }[];
};
const npz = loadNpz(new Uint8Array(readFileSync(new URL("relate.npz", root))));
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
const array = (name: string): any => npz.get(`g_${name}`).data;
let geometries: Map<string, Geometry>;

beforeAll(async () => {
  await initGeos();
  geometries = new Map(decodeGeometries({
    count: array("count")[0],
    ints: array("ints"),
    scales: (array("grids") as Float64Array).map((grid) => (grid === 0 ? 0 : 1 / grid)),
    coords: array("coords"),
  }).map((geometry, i) => [data.names[i]!, geometry as Geometry]));
});

type Outcome = { result: boolean[] } | { error: Error };

function single(sources: readonly Geometry[], b: Geometry, pattern: string): Outcome {
  const result: boolean[] = [];
  for (const a of sources) {
    try {
      result.push(relatePattern(a, b, pattern));
    } catch (error) {
      return { error: error as Error };
    }
  }
  return { result };
}

function batch(sources: readonly Geometry[], b: Geometry, pattern: string): Outcome {
  try {
    return { result: relatePattern(sources, b, pattern) };
  } catch (error) {
    return { error: error as Error };
  }
}

function expectSame(sources: readonly Geometry[], b: Geometry, pattern: string): "ok" | "error" {
  const expected = single(sources, b, pattern);
  const actual = batch(sources, b, pattern);
  if ("result" in expected) {
    expect(actual).toEqual(expected);
    return "ok";
  }
  expect("error" in actual).toBe(true);
  const error = (actual as { error: Error }).error;
  expect(error.constructor).toBe(expected.error.constructor);
  expect([error.name, error.message]).toEqual([expected.error.name, expected.error.message]);
  return "error";
}

const get = (name: string): Geometry => geometries.get(name)!;

test("an empty array gives [] for every pattern", () => {
  for (const pattern of new Set(data.cases.map((item) => item.pattern))) {
    expect(relatePattern([], box(0, 0, 1, 1), pattern)).toEqual([]);
  }
});

test("all geometries against several others", () => {
  const all = data.names.map(get);
  for (const b of ["box", "with_hole", "collection", "null", "empty_polygon"]) {
    expect(expectSame(all.filter((_g, i) => !["nan", "inf", "nan_point"].includes(data.names[i]!)), get(b),
      "**F******")).toBe("ok");
  }
});

test("errors in the middle, with each pattern", () => {
  const groups = [
    ["box", "box_inside", "nan", "point_in"],
    ["null", "null", "nan", "box"],
    ["box", "inf", "nan", "nan_point"],
    ["point_out", "box_apart", "nan_point"],
    ["null", "box"],
    ["box", "nan"],
  ];
  const seen = new Set<string>();
  for (const pattern of new Set(data.cases.map((item) => item.pattern))) {
    for (const group of groups) {
      for (const b of ["box", "nan"]) {
        seen.add(expectSame(group.map(get), get(b), pattern));
        const good = relatePattern(box(0, 0, 2, 2), box(0, 0, 1, 1), "**F******");
        expect(good).toBe(false);
      }
    }
  }
  expect([...seen].sort()).toEqual(["error", "ok"]);
});
