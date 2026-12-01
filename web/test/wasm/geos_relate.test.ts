// SPDX-License-Identifier: AGPL-3.0-only
/**
 * relatePattern() against shapely 2.2.0 / GEOS 3.14.1 (tools/oracle/gen_geos_relate.py).
 *
 * Rules, all E (exact):
 * - Every boolean is the same. Every error has the same type name and the same full text.
 * - Every case in the fixture is compared; none is skipped. Null geometries are only passed where
 *   Shapely accepts them.
 * - After every error the next call gives its reference result.
 * - 60 rounds of all cases, including the errors, do not grow the WASM memory after the first round.
 *
 * Order: the implementation (3f08e251, geos.wasm SHA-256 165abd4b...) was committed and built BEFORE this
 * file, so these rules did not come before the implementation. Its author did not call the new function
 * or see a Web result before committing the rules and then the reference data, but Git cannot prove that.
 * Upstream only uses the pattern "**F******" (core/vector_structure.py:61-75). The only other patterns
 * here are invalid strings, for their errors. They were narrowed to this before the data was committed
 * and before the first run.
 */
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { loadNpz } from "../../src/lib/npy.ts";
import { type Geometry, decodeGeometries, geosMemoryBytes, initGeos, relatePattern } from "../../src/wasm/geos.ts";

interface Case { a: string; b: string; pattern: string; result?: boolean; error?: string; message?: string }

const root = new URL("../../../tests/fixtures/geos_relate/", import.meta.url);
const data = JSON.parse(readFileSync(new URL("relate.json", root), "utf8")) as {
  geos: string; names: string[]; cases: Case[];
};
const npz = loadNpz(new Uint8Array(readFileSync(new URL("relate.npz", root))));
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
const array = (name: string): any => npz.get(`g_${name}`).data;
const geometries = new Map(decodeGeometries({
  count: array("count")[0],
  ints: array("ints"),
  scales: (array("grids") as Float64Array).map((grid) => (grid === 0 ? 0 : 1 / grid)),
  coords: array("coords"),
}).map((geometry, i) => [data.names[i]!, geometry as Geometry]));

function run({ a, b, pattern }: Case): Omit<Case, "a" | "b" | "pattern"> {
  try {
    return { result: relatePattern(geometries.get(a)!, geometries.get(b)!, pattern) };
  } catch (error) {
    return { error: (error as Error).name, message: (error as Error).message };
  }
}

function expected({ result, error, message }: Case): Omit<Case, "a" | "b" | "pattern"> {
  return error === undefined ? { result } : { error, message };
}

beforeAll(() => initGeos());

test("every result and error is the same", () => {
  expect(data.geos).toBe("3.14.1");
  expect(geometries.size).toBe(data.names.length);
  const differences: unknown[] = [];
  for (const item of data.cases) {
    const actual = run(item);
    if (JSON.stringify(actual) !== JSON.stringify(expected(item))) differences.push({ ...item, actual });
  }
  expect(differences).toEqual([]);
});

test("every error is followed by a correct call", () => {
  const good = data.cases.find((item) => item.a === "box" && item.b === "box_inside" && item.result !== undefined)!;
  const bad = data.cases.filter((item) => item.error !== undefined);
  expect(bad.length).toBeGreaterThan(0);
  for (const item of bad) {
    expect(run(item)).toHaveProperty("error");
    expect(run(good)).toEqual(expected(good));
  }
});

test("repeated calls and errors do not grow the memory", () => {
  for (const item of data.cases) run(item);
  const before = geosMemoryBytes();
  for (let round = 0; round < 60; round += 1) for (const item of data.cases) run(item);
  expect(geosMemoryBytes()).toBe(before);
});
