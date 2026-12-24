// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/trace_mask.ts against lumina_kernels.trace_mask 0.1.1: the same polygons, rings and points in the same
// order, with the same start points (no tolerance). Reference data: tools/oracle/gen_numerics_trace_mask.py.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { traceMask } from "../../src/lib/trace_mask.ts";
import { fixtureJson } from "./fixtures.ts";

type Packed = { xy: number[]; rings: number[]; polygons: number[] } | { lengths: number[]; sha256: string };
const { cases } = fixtureJson("trace_mask/cases.json") as {
  cases: { label: string; w: number; h: number; mask: string[]; out: Packed; flipped: Packed }[];
};

function pack(result: Float64Array[][], wanted: Packed): Packed {
  const xy = result.flat().flatMap((ring) => [...ring]);
  const rings = [0];
  for (const ring of result.flat()) rings.push(rings.at(-1)! + ring.length / 2);
  const polygons = [0];
  for (const polygon of result) polygons.push(polygons.at(-1)! + polygon.length);
  if ("xy" in wanted) return { xy, rings, polygons };
  const sha256 = createHash("sha256").update(Float64Array.from(xy)).update(BigInt64Array.from(rings, BigInt))
    .update(BigInt64Array.from(polygons, BigInt)).digest("hex");
  return { lengths: [xy.length / 2, rings.length, polygons.length], sha256 };
}

test("there are reference cases", () => expect(cases.length).toBeGreaterThan(20));

test.each(cases)("$label", ({ w, h, mask, out, flipped }) => {
  const pixels = Uint8Array.from(mask.join(""), Number);
  expect(pack(traceMask(pixels, w, h), out)).toEqual(out);
  expect(pack(traceMask(pixels, w, h, true), flipped)).toEqual(flipped);
});
