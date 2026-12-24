// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/rasterio_features.ts: rasterize against rasterize_touched of lumina-kernels, which upstream uses since e31d78c8
// (tests/fixtures/numerics/rasterize_touched, tools/oracle/gen_numerics_rasterize_touched.py). The inputs are the
// `rasterize` cases of tests/fixtures/numerics/rasterio/cases.json, made once by tools/oracle/gen_numerics_rasterio.py. The
// reference data must not be changed to make a test pass. (rasterio's `shapes` is no longer ported: see trace_mask.test.ts.)
//
// Acceptance limits, fixed before the implementation existed (class E, no tolerance):
//  - rasterize (all_touched=True, burn value 1, fill 0, uint8): the same mask, pixel for pixel, also for the cases that
//    depend on the arithmetic that maps vertices to pixels (grid-aligned footprints, `fma` in the data) and on the
//    orientation of rings (horizontal edges at pixel centres).
// A difference that turns out not to change any result of the product goes to a list of known differences in this file
// (skipped tests with the reason, plus a test that the differing cases are exactly that list).
import { expect, test } from "vitest";
import { rasterize, type Affine } from "../../src/lib/rasterio_features.ts";
import { createHash } from "node:crypto";
import { fixtureJson } from "./fixtures.ts";

interface RasterizeCase {
  kind: "rasterize";
  label: string;
  w: number;
  h: number;
  transform: Affine;
  polygons: number[][][];
  multi: boolean;
  fma: boolean;
  out: { ones: number; sha256: string; rows?: string[] };
}
const data = fixtureJson("rasterio/cases.json") as { cases: ({ kind: "shapes" } | RasterizeCase)[] };
const { cases: touched } = fixtureJson("rasterize_touched/cases.json") as { cases: { label: string; out: RasterizeCase["out"] }[] };
const rasterizeCases = data.cases.filter((c): c is RasterizeCase => c.kind === "rasterize");

test("the reference data are there", () => {
  expect(rasterizeCases.length).toBe(171);
  expect(touched.map((c) => c.label)).toEqual(rasterizeCases.map((c) => c.label));
});

test("rasterize matches lumina-kernels, pixel for pixel", () => {
  rasterizeCases.forEach((c, index) => {
    const { out } = touched[index]!;
    const polygons = c.polygons.map((rings) => rings.map((ring) => Float64Array.from(ring)));
    const mask = rasterize(polygons, c.w, c.h, c.transform);
    expect(mask.length, c.label).toBe(c.w * c.h);
    const ones = mask.reduce((a, b) => a + b, 0);
    expect(ones, c.label).toBe(out.ones);
    if (out.rows) {
      const rows = Array.from({ length: c.h }, (_, y) => Array.from(mask.subarray(y * c.w, (y + 1) * c.w)).join(""));
      expect(rows, c.label).toEqual(out.rows);
    }
    expect(createHash("sha256").update(mask).digest("hex").slice(0, 24), c.label).toBe(out.sha256);
  });
});
