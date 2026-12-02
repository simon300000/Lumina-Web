// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for keychain_attachment.ts, written and committed before the file existed.
//
// - Level E: the error class and text; the body centre of a raster placement (only products, sums and one
//   division); and for the polygon of a mask, its area, bounds and numbers of parts and holes (all
//   coordinates are whole numbers).
// - Level N: both coordinates of an anchor are within 1e-9 mm of upstream, like "mesh_vertices_mm" in
//   tests/fixtures/tolerances.json. This is much stricter than geometry_defaults. Two points can be almost
//   equally near to the target, so a small difference could move the anchor to another place. That is a
//   failure, and such cases must not be excluded.
// - Not tested here: vector_keychain_body (it needs vector_structure) and validate_keychain_export (it
//   needs trimesh). Until they are ported, the final check of an export does not work.
// Reference data: tools/oracle/gen_rasterpipe_attachment.py (macOS arm64). It must not be changed to make a
// test pass.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { KeychainPlacementError } from "../../src/core/errors.ts";
import { LoopProfile, rasterFootprint, solveRasterLoop, solveVectorLoop } from "../../src/core/keychain_attachment.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import type { ImageArray } from "../../src/lib/types.ts";
import { type Geometry, MultiPolygon, Polygon, getParts, initGeos } from "../../src/wasm/geos.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/attachment/", import.meta.url);
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const reference = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));

beforeAll(() => initGeos());

function mask(name: string): ImageArray {
  const { data, shape } = npz.get(name.replaceAll(" ", "_")) as any;
  return { data: data.slice(), height: shape[0], width: shape[1], channels: 1 };
}

function body(name: string): Geometry {
  const polygons = reference.bodies[name].map((rings: [number, number][][]) => new Polygon(rings[0], rings.slice(1)));
  return polygons.length > 1 ? new MultiPolygon(polygons) : (polygons[0] ?? new Polygon());
}

function expectAnchor(actual: readonly number[], expected: readonly number[]): void {
  expect(Math.abs(actual[0] - expected[0]), `x: ${actual[0]}, upstream ${expected[0]}`).toBeLessThanOrEqual(1e-9);
  expect(Math.abs(actual[1] - expected[1]), `y: ${actual[1]}, upstream ${expected[1]}`).toBeLessThanOrEqual(1e-9);
}

function expectError(call: () => unknown, error: { type: string; message: string }): void {
  expect(error.type).toBe("KeychainPlacementError");
  expect(call).toThrow(KeychainPlacementError);
  expect(call).toThrow(error.message);
}

test.each(reference.footprints as any[])("polygon of $mask", (c) => {
  const shape = rasterFootprint(mask(c.mask), 3, 5);
  const parts = getParts(shape) as Polygon[];
  expect(shape.area).toBe(c.area);
  expect([...shape.bounds]).toEqual(c.bounds);
  expect(parts.length).toBe(c.parts);
  expect(parts.reduce((holes, part) => holes + part.interiors.length, 0)).toBe(c.holes);
});

describe("raster", () => {
  test.each(reference.raster as any[])("$mask, $preset, $profile", (c) => {
    const image = mask(c.mask);
    const before = image.data.slice();
    const [width, length, hole, angle] = c.profile;
    const call = () =>
      solveRasterLoop(image, c.scale[0], c.scale[1], new LoopProfile(width, length, hole, angle), c.preset);
    if (c.error) expectError(call, c.error);
    else {
      const [anchor, center] = call();
      expectAnchor(anchor, c.result[0]);
      expect([...center]).toEqual(c.result[1]);
    }
    expect(image.data).toEqual(before);
  });
});

describe("vector", () => {
  test.each(reference.vector as any[])("$body, $preset, $profile", (c) => {
    const [width, length, hole, angle] = c.profile;
    const call = () => solveVectorLoop(body(c.body), new LoopProfile(width, length, hole, angle), c.preset);
    if (c.error) expectError(call, c.error);
    else expectAnchor(call(), c.result);
  });
});
