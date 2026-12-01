// SPDX-License-Identifier: AGPL-3.0-only
// The wire mask and the steps of height maps against upstream. The rules are in rastermesh.test.ts.
// These tests need build/wasm/opencv.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkAspectRatio, mapGrayscaleToHeight, resizeToTarget, toGrayscale } from "../../src/core/heightmap_loader.ts";
import { extractWireframeMask } from "../../src/core/pipeline/processing_ops/wireframe_extractor.ts";
import { IMREAD_UNCHANGED, loadOpenCV } from "../../src/wasm/opencv.ts";
import { Fixture, type Json } from "./rastermesh_support.ts";

const images = new Fixture("images");
const cv = await loadOpenCV();

describe("images", () => {
  it("extracts wire masks", async () => {
    for (const entry of images.index.wireframe) {
      const { data, shape: [height, width, channels] } = images.array(entry.rgb);
      const rgb = { data: data as Uint8Array, height, width, channels };
      const mask = await extractWireframeMask(rgb, entry.pixel_scale, entry.wire_width_mm, cv);
      images.expectArray(mask, [height, width], entry.result, "bool");
    }
  });

  const readable: string[] = images.index.heightmaps
    .filter((entry: Json) => entry.validate.result?.success).map((entry: Json) => entry.file);
  it.each(readable)("decodes, resizes and maps %s", (file) => {
    const entry = images.index.heightmaps.find((item: Json) => item.file === file);
      const url = new URL(`../../../tests/fixtures/rastermesh/heightmaps/${file}`, import.meta.url);
      const gray = toGrayscale(cv, cv.imdecode(new Uint8Array(readFileSync(url)), IMREAD_UNCHANGED)!);
      const { grayscale, original_size } = entry.validate.result;
      images.expectArray(gray.data, [gray.height, gray.width], grayscale);
      expect([gray.width, gray.height]).toEqual(original_size);
      for (const { target: [width, height], max, base, result } of entry.process) {
        const warning = checkAspectRatio(gray.width, gray.height, width, height);
        expect(warning === null || result.warnings[0] === warning).toBe(true);
        const resized = resizeToTarget(cv, gray, width, height);
        const heights = mapGrayscaleToHeight(resized.data, Math.max(max, base), base);
        images.expectArray(heights, [height, width], result.height_matrix);
      }
    });

  it("checks aspect ratios", () => {
    for (const { args, result, error } of images.index.aspect) {
      const [a, b, c, d] = args;
      // Every caller checks the target size before this division by zero.
      if (error) expect(() => checkAspectRatio(a, b, c, d)).toThrow();
      else expect(checkAspectRatio(a, b, c, d)).toBe(result);
    }
  });

  it.todo("loads files, with thumbnails, HEIC/HEIF, errors, contrast warnings and average heights");
});
