// SPDX-License-Identifier: AGPL-3.0-only
// Tests of processing_ops/svg_rasterizer.ts against tests/fixtures/rasterpipe/svg_raster
// (tools/oracle/gen_rasterpipe_svg_raster.py, upstream e31d78c8 with resvg-py 0.5.0).
//
// Level E, with no tolerance: parseSvgLengthToPx and svgCanvasHeightWidthRatio values; for rasterizeSvg the
// RGBA pixels and shape (render, alpha crop, INTER_AREA scale-back, thumbnail and pixel-budget bounds), or
// the error class and message. The SVGs are stored as svg/<file name>. None of them has text.
// Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import {
  parseSvgLengthToPx, rasterizeSvg, svgCanvasHeightWidthRatio,
} from "../../src/core/pipeline/processing_ops/svg_rasterizer.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import { loadNpz } from "../../src/lib/npy.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("rasterpipe/svg_raster/cases.json", fixtures), "utf8"));
const stored = (file: string) => `svg/${file.split("/").pop()}`;
const npz = loadNpz(new Uint8Array(readFileSync(new URL("rasterpipe/svg_raster/arrays.npz", fixtures))));

beforeAll(async () => {
  const files = new Set<string>(reference.rasters.map((c: any) => c.file));
  for (const file of files) {
    const writer = await openFileWriter(stored(file));
    writer.write(new Uint8Array(readFileSync(new URL(file, fixtures))));
    await writer.close();
  }
});

test("parseSvgLengthToPx", () => {
  for (const [raw, value] of reference.lengths) expect([raw, parseSvgLengthToPx(raw)]).toEqual([raw, value]);
});

test("svgCanvasHeightWidthRatio", () => {
  for (const [file, value] of reference.ratios) {
    expect([file, svgCanvasHeightWidthRatio(new Uint8Array(readFileSync(new URL(file, fixtures))))]).toEqual([file, value]);
  }
});

describe("rasterizeSvg", () => {
  for (const c of reference.rasters as any[]) {
    test(`${c.file} ${c.target_width_mm} ${JSON.stringify(c.kwargs)}`, async () => {
      const { pixels_per_mm: ppm, ...kwargs } = c.kwargs;
      // Python keyword names → option names (_min_quality_px → _minQualityPx).
      const options = Object.fromEntries(Object.entries(kwargs).map(([key, value]) => [
        key === "crop_to_content" ? "cropToContent" : key.replace(/(?<=.)_([a-z])/g, (_m, ch: string) => ch.toUpperCase()), value,
      ]));
      let result;
      try {
        result = await rasterizeSvg(stored(c.file), c.target_width_mm, ppm, options);
      } catch (error: any) {
        expect(c.error, String(error)).toBeDefined();
        expect([error.name, error.message]).toEqual([c.error.type, c.error.message]);
        return;
      }
      expect(c.error).toBeUndefined();
      expect([result.height, result.width, result.channels]).toEqual(c.result.shape);
      const expected = (npz.get(c.result.array) as any).data as Uint8Array;
      expect(Buffer.from(result.data.buffer, result.data.byteOffset, result.data.byteLength)
        .equals(Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength))).toBe(true);
    });
  }
});

test("the cache keeps the results with and without anti-aliasing apart", async () => {
  const options = { cropToContent: false, _minQualityPx: 1 };
  const draw = async (antiAlias: boolean, cache = true) =>
    Buffer.from((await rasterizeSvg("svg/crisp_two_colors.svg", 10, 10, { ...options, antiAlias, _cacheResult: cache })).data);
  const smooth = await draw(true);
  const crisp = await draw(false);
  expect(smooth.equals(crisp)).toBe(false);
  for (const [antiAlias, expected] of [[true, smooth], [false, crisp]] as const) {
    expect((await draw(antiAlias)).equals(expected)).toBe(true);
    expect((await draw(antiAlias, false)).equals(expected)).toBe(true);
  }
});
