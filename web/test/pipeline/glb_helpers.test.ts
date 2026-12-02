// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for s11_glb_preview.ts, written and committed before the file existed.
// Reference data: tools/oracle/gen_rasterpipe_glb.py. It must not be changed to make a test pass.
//
// 1. Tested here, all level E, with no numeric tolerance: the pixel scale, the downsampling factor
//    (more than 500,000 pixels, as in upstream), the contours (order of colours, contours and points, and
//    every coordinate), and the merge of rare colours. Upstream sorts the counts with an unstable argsort,
//    so colours with equal counts depend on NumPy's order, and equal distances use the first kept colour.
// 2. The requested kernel is level E. The browser has no LUMINA_GLB_KERNEL, so it always requests
//    "rasterio_manifold3d" and cannot force v2. Cache keys use the requested kernel, not the one used.
// 3. Not tested yet, because GEOS and trimesh are not in main. kernels.json is the reference for:
//    - The kernel that is used: always shapely_v1, as in a standard installation without rasterio.
//    - Warnings ("fallback" in kernels.json): the same two texts and fields, in the same order, each once
//      per process, however many colours there are. Level E. The run with "v1" has no warnings.
//    - Meshes: "v1" and "fallback" have the same meshes in the reference. Closed state and component
//      count are E; areas, volumes and coordinates use geometry_defaults in tolerances.json. The order of
//      triangles need not be the same.
//    - "default" is what this reference environment does, because it has rasterio: it uses v2. It only
//      documents that and must never be used as the expected result.
//    Until those tests exist and pass, S11 is not complete.
// The fallback reference was first made with an entry in sys.modules, which changed the error text. Before
// it was committed, and before there was any TypeScript code, it was replaced by the error that Python
// raises when rasterio is not installed. Only those two texts changed.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  extractColorContours,
  mergeLowFrequencyColors,
  resolveGlbDownsampleFactor,
  resolveGlbPixelScale,
  resolveKernelChoice,
} from "../../src/core/pipeline/s11_glb_preview.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import type { ImageArray } from "../../src/lib/types.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/glb/", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, root), "utf8"));
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const helpers = json("helpers.json");
const cv = await loadOpenCV();

const array = (ref: { array: string }): any => npz.get(ref.array);

function image(ref: { array: string }): ImageArray {
  const { data, shape } = array(ref);
  return { data: data.slice(), height: shape[0], width: shape[1], channels: shape[2] ?? 1 };
}

test.each(helpers.pixel_scale as any[])("pixel scale $args", ({ args, result }) => {
  expect(resolveGlbPixelScale(args[0], args[1])).toBe(result);
});

test.each(helpers.downsample_factor as any[])("downsampling $pixels", ({ pixels, result }) => {
  expect(resolveGlbDownsampleFactor(pixels)).toBe(result);
});

describe("contours", () => {
  // The larger timeout was added after a run with all pipeline tests at once, where "reduced" (more than
  // 500,000 pixels) took 5.6 s. It only lets the case finish; it is not a speed limit.
  test.each(helpers.contours as any[])("$name", { timeout: 60_000 }, (c) => {
    const rgb = image(c.rgb);
    const mask = image(c.mask);
    const contours = extractColorContours(cv, rgb, mask, c.width_mm);
    // Changed after the first run, to make the check stricter. JSON.parse() moves keys such as "500000" to
    // the front, so comparing its keys did not check the order. Upstream sorts the colours, and so does the
    // text of helpers.json. The result is now a Map, which keeps that order.
    expect([...contours.keys()]).toEqual(Object.keys(c.result).sort());
    expect(Object.fromEntries(contours)).toEqual(c.result);
    expect(rgb.data).toEqual(array(c.rgb).data);
    expect(mask.data).toEqual(array(c.mask).data);
  });
  test("missing input", () => {
    const { rgb, mask } = helpers.contours[0];
    expect(extractColorContours(cv, null, image(mask), 1)).toEqual(new Map());
    expect(extractColorContours(cv, image(rgb), null, 1)).toEqual(new Map());
  });
});

describe("merge of rare colours", () => {
  test.each(helpers.merge as any[])("$name", (c) => {
    const colors = array(c.colors).data.slice();
    // int64 in upstream. The counts are numbers of pixels, so a Float64Array holds them exactly.
    const counts = Float64Array.from(array(c.counts).data as BigInt64Array, Number);
    const merged = mergeLowFrequencyColors(colors, counts, c.limit);
    expect(merged).toBeInstanceOf(Uint8Array);
    expect(merged).toEqual(array(c.result).data);
    expect(merged.buffer).not.toBe(colors.buffer);
    expect(colors).toEqual(array(c.colors).data);
  });
});

test("the requested kernel is the one of a standard installation", () => {
  const fallback = json("kernels.json").runs.find((run: any) => run.setting === "fallback");
  expect(fallback.v2_import_ok).toBe(false);
  expect(resolveKernelChoice()).toBe(fallback.requested);
});
