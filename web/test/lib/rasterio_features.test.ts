// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/rasterio_features.ts: shapes compared with rasterio 1.5.2 on GDAL 3.12.2 (macOS arm64), and rasterize with
// rasterize_touched of lumina-kernels, which upstream uses since e31d78c8 (tests/fixtures/numerics/rasterize_touched,
// tools/oracle/gen_numerics_rasterize_touched.py, on the inputs of the rasterio cases).
// Reference data: tests/fixtures/numerics/rasterio/cases.json, made once by tools/oracle/gen_numerics_rasterio.py. It must
// not be changed to make a test pass. The calls of the product (s11_glb_preview.py:691, vector_glb_preview.py:1495 and 2162)
// are in the header of the generator.
//
// Acceptance limits, fixed before the implementation existed (class E, no tolerance):
//  - shapes: the same polygons in the same order, each with the same rings in the same order (exterior first), each ring
//    with the same points, start point and direction (the ring is closed), and the same value; also for several values,
//    masks, connectivity 8, int32 values and an affine transform (GDAL's polygon writer applies it).
//  - rasterize (all_touched=True, burn value 1, fill 0, uint8): the same mask, pixel for pixel, also for the cases that
//    depend on the arithmetic that maps vertices to pixels (grid-aligned footprints, `fma` in the data) and on the
//    orientation of rings (horizontal edges at pixel centres).
// A difference that turns out not to change any result of the product goes to a list of known differences in this file
// (skipped tests with the reason, plus a test that the differing cases are exactly that list).
import { expect, test } from "vitest";
import { rasterize, shapes, type Affine } from "../../src/lib/rasterio_features.ts";
import { createHash } from "node:crypto";
import { fixtureJson } from "./fixtures.ts";

interface ShapesCase {
  kind: "shapes";
  label: string;
  connectivity: 4 | 8;
  product: boolean;
  w: number;
  h: number;
  dtype: string;
  source: number[];
  mask: number[] | null;
  transform: Affine | null;
  out: { v: number; rings: number[][] }[] | { len: number; sha256: string };
}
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
const data = fixtureJson("rasterio/cases.json") as { cases: (ShapesCase | RasterizeCase)[] };
const { cases: touched } = fixtureJson("rasterize_touched/cases.json") as { cases: { label: string; out: RasterizeCase["out"] }[] };
const shapeCases = data.cases.filter((c): c is ShapesCase => c.kind === "shapes");
const rasterizeCases = data.cases.filter((c): c is RasterizeCase => c.kind === "rasterize");

/** repr() of a Python float, for the numbers of these data (integers and ordinary fractions). */
const pyFloat = (x: number): string => (Number.isInteger(x) ? x.toFixed(1) : String(x));

function describeShapes(result: ReturnType<typeof shapes>) {
  const list = result.map((s) => ({ v: s.value, rings: s.rings.map((r) => Array.from(r)) }));
  if (list.length <= 40) return list;
  const text = "[" + list.map((s) => `{"v":${pyFloat(s.v)},"rings":[${s.rings.map((r) => "[" + r.map(pyFloat).join(",") + "]").join(",")}]}`).join(",") + "]";
  return { len: list.length, sha256: createHash("sha256").update(text).digest("hex").slice(0, 24) };
}

test("the reference data are there", () => {
  expect(shapeCases.length).toBe(31);
  expect(rasterizeCases.length).toBe(171);
  expect(touched.map((c) => c.label)).toEqual(rasterizeCases.map((c) => c.label));
  expect(shapeCases.filter((c) => c.product).length).toBe(23);
});

test("shapes matches rasterio", () => {
  for (const c of shapeCases) {
    const source = c.dtype === "int32" ? Int32Array.from(c.source) : Uint8Array.from(c.source);
    const mask = c.mask ? Uint8Array.from(c.mask) : undefined;
    const result = shapes(source, c.w, c.h, { mask, connectivity: c.connectivity, transform: c.transform ?? undefined });
    expect(describeShapes(result), c.label).toEqual(c.out);
  }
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
