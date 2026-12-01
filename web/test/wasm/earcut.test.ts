// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares with mapbox-earcut 2.1.0. Acceptance, fixed before the first comparison:
 * - Integer coordinates up to 2^20 (the print-grid path): exactly the same indices.
 *   All earcut products are exact there, so FMA in the arm64 wheel cannot matter.
 * - Other coordinates: exactly the same indices as well, or the test must be
 *   explained by FMA in the wheel. No tolerance is applied.
 */
import { beforeAll, expect, test } from "vitest";
import { initEarcut, triangulateFloat64 } from "../../src/wasm/earcut.ts";
import { readJson, readNpz } from "./geos_fixtures.ts";

const meta = readJson<{ name: string; vertices: number; rings: number; indices: number }[]>("earcut.json");
const get = readNpz("earcut.npz");

beforeAll(() => initEarcut());

test("triangle indices", () => {
  let vertex = 0;
  let ring = 0;
  let index = 0;
  const different: string[] = [];
  for (const item of meta) {
    const result = triangulateFloat64(
      get("vertices").slice(2 * vertex, 2 * (vertex + item.vertices)),
      get("ends").slice(ring, ring + item.rings),
    );
    const expected: Uint32Array = get("triangles").slice(index, index + item.indices);
    if (result.join() !== expected.join()) different.push(item.name);
    vertex += item.vertices;
    ring += item.rings;
    index += item.indices;
  }
  expect(different).toEqual([]);
});

test("argument errors and empty input", () => {
  const three = new Float64Array(6);
  expect(triangulateFloat64(new Float64Array(0), [])).toEqual(new Uint32Array(0));
  expect(() => triangulateFloat64(three, [2])).toThrow("The last value of ring_end_indices must be equal");
  expect(() => triangulateFloat64(three, [])).toThrow("ring_end_indices is empty, but vertices is not!");
  expect(() => triangulateFloat64(three, [2, 2, 3])).toThrow("ring_end_indices must be in strictly increasing order!");
  expect(() => triangulateFloat64(three, [4, 3])).toThrow("ring_end_indices cannot contain values larger");
});
