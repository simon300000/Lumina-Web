// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for three functions of s03_color_replacement.ts, written and committed before the file
// existed: _resize_spatial_nearest, _apply_region_replacement and _compute_connected_region_mask_4n.
//
// Everything is level E: values, shape, dtype, and the error class and text. There is no tolerance.
// - The resize computes each index in float64 and truncates it. If the size is the same, it returns the
//   input itself ("same").
// - A connected region only grows through the 4 direct neighbours, never through corners. It is empty if the
//   point is outside the image or not solid.
// - The input must not change. Results must not share memory with it, except for a resize to the same size.
// Not tested here: _apply_regions_to_raster_outputs. Its reference data is saved ("regions"), but it needs
// hexToRgbTuple of pipeline_utils.ts, which is not in this branch yet. It will get its own rules before it
// is ported. The rest of S03 is not ported either.
// Reference data: tools/oracle/gen_rasterpipe_s03_regions.py. It must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  applyRegionReplacement,
  computeConnectedRegionMask4n,
  resizeSpatialNearest,
} from "../../src/core/pipeline/s03_color_replacement.ts";
import { ValueError } from "../../src/engine/errors.ts";
import { type NpyArray, loadNpz } from "../../src/lib/npy.ts";
import type { ImageArray } from "../../src/lib/types.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/s03_regions/", import.meta.url);
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const { cases } = JSON.parse(readFileSync(new URL("cases.json", root), "utf8")) as { cases: any[] };
const cv = await loadOpenCV();

/** A copy, so that no case can change the input of another one. */
function array(ref: { array: string; dtype: string }): Extract<NpyArray, { dtype: "uint8" }> {
  // The dtype can be any numeric one. This type was corrected after the first run; the checks have not changed.
  const { shape, data } = npz.get(ref.array) as any;
  return { dtype: ref.dtype, shape: [...shape], data: data.slice() } as any;
}

function image(ref: { array: string; dtype: string }): ImageArray {
  const { data, shape } = array(ref);
  return { data, height: shape[0], width: shape[1], channels: shape[2] ?? 1 };
}

const of = (fn: string): [string, any][] => cases.filter((c) => c.fn === fn).map((c) => [c.name, c]);

test.each(of("resize"))("resize: %s", (_, { args, result, error }) => {
  const values = array(args.values);
  const [height, width] = args.target;
  const call = () => resizeSpatialNearest(values, height, width);
  if (error) {
    expect(error.type).toBe("ValueError");
    expect(call).toThrow(ValueError);
    expect(call).toThrow(error.message);
  } else {
    const resized = call();
    expect(resized).toEqual(array(result.values));
    expect(resized === values).toBe(result.same);
    expect((resized.data as any).buffer === values.data.buffer).toBe(result.same);
  }
  expect(values).toEqual(array(args.values));
});

test.each(of("replace"))("replace a region: %s", (_, { args, result }) => {
  const rgb = image(args.rgb);
  const mask = image(args.mask);
  const replaced = applyRegionReplacement(rgb, mask, args.color);
  expect(replaced).toEqual(image(result.rgb));
  expect(replaced.data.buffer).not.toBe(rgb.data.buffer);
  expect([rgb, mask]).toEqual([image(args.rgb), image(args.mask)]);
});

test.each(of("connected"))("connected region: %s", (_, { args, result }) => {
  const rgb = image(args.image);
  const mask = image(args.mask);
  expect(computeConnectedRegionMask4n(cv, rgb, mask, args.x, args.y)).toEqual(image(result.mask));
  expect([rgb, mask]).toEqual([image(args.image), image(args.mask)]);
});

test("all cases belong to a known function", () => {
  expect(new Set(cases.map((c) => c.fn))).toEqual(new Set(["resize", "connected", "replace", "regions"]));
});
