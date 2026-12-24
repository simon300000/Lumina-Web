// SPDX-License-Identifier: AGPL-3.0-only
// The raster part of core/outline_geometry.ts and core/outline_backing_policy.ts against Python
// (tools/oracle/gen_outline_geometry.py). Tolerance: exact. expandOutline is compared in vector_structure_plan.test.ts.
import { expect, test } from "vitest";
import { type FrameBand, planFrameLayers } from "../../src/core/outline_backing_policy.ts";
import {
  type RasterMask, dilateRasterOutline, outlinePixels, outlineWidths, rasterOutlineHoles,
} from "../../src/core/outline_geometry.ts";
import { fixtureText } from "../support/threemf.ts";

const cases = JSON.parse(fixtureText("outline_geometry/cases.json"));

const parse = (rows: string[]): RasterMask => ({
  data: Uint8Array.from(rows.join(""), (char) => (char === "#" ? 255 : 0)), height: rows.length, width: rows[0]!.length,
});
const show = ({ data, height, width }: RasterMask): string[] => Array.from({ length: height }, (_, y) =>
  Array.from(data.subarray(y * width, (y + 1) * width), (value) => (value === 1 ? "#" : ".")).join(""));

test("dilation and enclosed background of masks", () => {
  for (const { mask: rows, holes, dilations } of cases.raster) {
    const mask = parse(rows);
    expect(show({ ...mask, data: rasterOutlineHoles(mask) })).toEqual(holes);
    for (const { outer, inner, pad, mask: expected } of dilations) {
      const result = dilateRasterOutline(mask, outer, inner);
      expect({ outer, inner, pad: result.pad, mask: show(result) }).toEqual({ outer, inner, pad, mask: expected });
    }
  }
});

test("widths", () => {
  for (const [params, expected] of cases.widths) expect(outlineWidths(params), JSON.stringify(params)).toEqual(expected);
  for (const [width, scale, expected] of cases.pixels) expect(outlinePixels(width, scale)).toBe(expected);
});

test("ownership of the frame layers", () => {
  for (const { total, intervals, through, expected } of cases.bands) {
    let actual: unknown;
    try {
      actual = { value: planFrameLayers(total, intervals, { through }).map((band: FrameBand) => [band.start, band.stop, band.owner]) };
    } catch (error) {
      actual = { error: [(error as Error).name, (error as Error).message] };
    }
    expect(actual, JSON.stringify([total, intervals, through])).toEqual(expected);
  }
});
