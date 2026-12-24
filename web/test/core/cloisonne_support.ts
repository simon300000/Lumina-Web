// SPDX-License-Identifier: AGPL-3.0-only
// Shared by the cloisonné tests: the fixtures of tools/oracle/gen_cloisonne.py and the comparison of geometry.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { loadNpz } from "../../src/lib/npy.ts";
import { type Geometry, type Polygon, fromWkb, getParts } from "../../src/wasm/geos.ts";

const root = new URL("../../../tests/fixtures/cloisonne/", import.meta.url);
export const cloisonneJson = (name: string): any => JSON.parse(readFileSync(new URL(name, root), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));

/** The array "$name" of a JSON file. */
export const load = (name: string): { data: any; shape: readonly number[] } => {
  const { data, shape } = arrays.get(name.slice(1));
  return { data, shape };
};
export const loadGeometry = (name: string): Geometry => fromWkb(load(name).data);

export const loadImage = (name: string) => {
  const { data, shape: [height, width, channels = 1] } = load(name);
  return { data: data.slice(), height: height!, width: width!, channels };
};
export const loadMask = (name: string) => {
  const { data, shape: [height, width] } = load(name);
  return { data: Uint8Array.from(data, Number), height: height!, width: width! };
};

/** `array_digest()` of a bool mask. */
export const maskDigest = ({ data, height, width }: { data: Uint8Array; height: number; width: number }): string =>
  createHash("sha256").update(`|b1|${height},${width}|`).update(data).digest("hex");

/**
 * The parts, rings and points must be the same and in the same order. Returns the largest difference of a coordinate,
 * so that a test states what it allows.
 */
export function geometryDifference(actual: Geometry | readonly Geometry[], expected: Geometry): number {
  const rings = (geometry: Geometry): Float64Array[] => (geometry as Polygon).rings as Float64Array[];
  const left = (Array.isArray(actual) ? actual : [actual as Geometry]).flatMap(getParts);
  const right = getParts(expected).flatMap(getParts);
  expect(left.map((part) => rings(part).map((ring) => ring.length)))
    .toEqual(right.map((part) => rings(part).map((ring) => ring.length)));
  let largest = 0;
  left.forEach((part, index) => rings(part).forEach((ring, at) => {
    const other = rings(right[index]!)[at]!;
    for (let i = 0; i < ring.length; i++) largest = Math.max(largest, Math.abs(ring[i]! - other[i]!));
  }));
  return largest;
}
