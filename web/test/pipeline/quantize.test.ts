// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for K-Means in kmeans_quantizer.ts. Except for part 3, they were written and committed
// before the file existed.
//
// Level E: every pixel is the same as in upstream ec3df716. This is stricter than "kmeans" in
// tests/fixtures/tolerances.json. The cache (at most 4 results, hits do not change the order) and the
// errors are level E too. The input must not change or share memory with the result.
// 1. Synthetic images and masks, compared by SHA-256: tools/oracle/gen_rasterpipe_quantize.py.
// 2. The saved filtered image of each high-fidelity case in tests/fixtures/raster, with its saved result.
//    Not used: hifi_large, whose arrays are not in Git.
// 3. Masks with more than 500,000 selected pixels, and LUT-constrained K-Means, with the same level E. The
//    random draws, sums, ties and stopping rule decide the result, so there is no tolerance. These tests
//    and their reference data (6f108bdb) came after the rest was ported, but before these two paths. Until
//    then, both had to throw NotImplementedError, because allclose and linspaceInt64 were not in main.
//    The old cases have not changed. This text was only corrected after the first run of the two paths:
//    by mistake, 6f108bdb still had the old temporary rule here, although its tests had the new one.
// All LUT Lab values are float64 (tests/fixtures/rasterpipe/kmeans/types.json). Mask shapes that ImageArray
// cannot hold are not covered.
// Reference data must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "vitest";
import { kmeansCache, quantizeColors } from "../../src/core/pipeline/processing_ops/kmeans_quantizer.ts";
import { rgbToLab } from "../../src/core/pipeline/processing_ops/lut_color_matcher.ts";
import { ValueError } from "../../src/engine/errors.ts";
import { KDTree } from "../../src/lib/kdtree.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import type { ImageArray } from "../../src/lib/types.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));
const reference = json("rasterpipe/quantize/cases.json");
const cv = await loadOpenCV();

const MASKS: Record<string, (y: number, x: number) => boolean> = {
  none: () => false,
  all: () => true,
  stripes: (y, x) => (x + 2 * y) % 5 < 3,
  two: (y, x) => y === 1 && x < 2,
};

/** picture() in gen_rasterpipe_quantize.py */
function picture(height: number, width: number, levels: number): ImageArray {
  const data = new Uint8Array(height * width * 3);
  const step = Math.floor(256 / levels);
  for (let y = 0, p = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const noise = (x * 7919 + y * 104729 + x * y * 31) % 23;
      const channels = [
        Math.floor((x * 255) / width) + noise,
        Math.floor((y * 255) / height) + noise * 2,
        (x + y) * 2 + noise,
      ];
      for (const value of channels) data[p++] = Math.floor((value % 256) / step) * step;
    }
  }
  return { data, height, width, channels: 3 };
}

function maskOf(name: string, height: number, width: number): ImageArray {
  const data = new Uint8Array(height * width);
  for (let i = 0; i < data.length; i++) data[i] = MASKS[name](Math.floor(i / width), i % width) ? 1 : 0;
  return { data, height, width, channels: 1 };
}

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

describe("synthetic images", () => {
  const cases: [number, any][] = reference.cases.map((c: any, i: number) => [i, c]);
  // Changed after the first run: 707 x 707 took longer than the default 5 seconds. This only lets a slow
  // case finish. It is not a speed limit, and the rules above have not changed.
  test.each(cases)("%i %o", { timeout: 120_000 }, (_, c) => {
    if (c.clear) kmeansCache.length = 0;
    const [height, width] = c.size;
    const rgb = picture(height, width, c.levels);
    const before = sha256(rgb.data);
    const mask = c.mask === null ? null : maskOf(c.mask, height, width);
    const result = quantizeColors(cv, rgb, c.colors, { seed: c.seed, mask });
    expect([result.height, result.width, result.channels]).toEqual([height, width, 3]);
    expect(sha256(result.data)).toBe(c.sha256);
    expect(kmeansCache.length).toBe(c.cached);
    expect(result.data.buffer).not.toBe(rgb.data.buffer);
    expect(sha256(rgb.data)).toBe(before);
    // Changing a result must not change the cache.
    result.data.fill(1);
  });
});

describe("saved filtered images", () => {
  beforeEach(() => {
    kmeansCache.length = 0;
  });
  test.each([
    "hifi_bw_outline_loop", "hifi_cmyw4_alpha_single", "hifi_cmyw6_photo", "hifi_ext5_alpha",
    "hifi_fully_transparent", "hifi_keyed_no_cleanup", "hifi_max8_hue", "hifi_model_package",
    "hifi_rybw4_photo", "hifi_rybw6_dynamic_range", "hifi_svg_shapes",
  ])("%s", (name) => {
    const { steps } = json(`raster/${name}.json`).generate;
    const npz = loadNpz(new Uint8Array(readFileSync(new URL(`raster/${name}.npz`, fixtures))));
    const saved = (step: string): any => npz.get(steps.find((s: any) => s.step === step).values.rgb.array);
    const colors = steps.find((s: any) => s.step === "input").changed.quantize_colors;
    const input = saved("op:apply_median_filter");
    const expected = saved("op:kmeans_quantize");
    const [height, width, channels] = input.shape;
    const result = quantizeColors(cv, { data: input.data, height, width, channels }, colors);
    expect([result.height, result.width, result.channels]).toEqual(expected.shape);
    expect(sha256(result.data)).toBe(sha256(expected.data));
  });
});

describe("errors", () => {
  const rgb = picture(4, 3, 256);
  const lutLab = new Float64Array(12);
  const lut = { lutLab, lutRgb: new Uint8Array(12), lutTree: new KDTree(lutLab), useLutConstrained: true };

  test("mask shape", () => {
    const { message } = reference.mask_errors.find((e: any) => e.shape.length === 2);
    const call = () => quantizeColors(cv, rgb, 2, { mask: maskOf("all", 3, 4) });
    expect(call).toThrow(ValueError);
    expect(call).toThrow(new ValueError(message).message);
  });
  test("mask with a LUT", () => {
    const call = () => quantizeColors(cv, rgb, 2, { mask: maskOf("two", 4, 3), ...lut });
    expect(call).toThrow(ValueError);
    expect(call).toThrow(reference.lut_mask_error);
  });
});

describe("LUT-constrained", () => {
  beforeEach(() => {
    kmeansCache.length = 0;
  });

  const constrained: [number, any][] = reference.constrained.map((c: any, i: number) => [i, c]);
  test.each(constrained)("%i %o", { timeout: 120_000 }, (_, c) => {
    const [height, width] = c.size;
    const lutRgb = new Uint8Array(c.entries * 3);
    for (let i = 0; i < c.entries; i++) {
      const n = i % 7 === 6 ? i - 3 : i;
      lutRgb.set([(n * 37) % 256, (n * 101) % 251, (n * n * 13) % 241], i * 3);
    }
    const lutLab = rgbToLab(cv, lutRgb);
    const rgb = picture(height, width, 256);
    const before = sha256(rgb.data);
    const options = { seed: c.seed, lutLab, lutRgb, lutTree: new KDTree(lutLab), useLutConstrained: true };
    for (let run = 0; run < 2; run++) {
      // The second run uses the cache, if upstream stores the result.
      const result = quantizeColors(cv, rgb, c.colors, options);
      expect([result.height, result.width, result.channels]).toEqual([height, width, 3]);
      expect(sha256(result.data)).toBe(c.sha256);
      expect(kmeansCache.length).toBe(c.cached);
      expect(result.data.buffer).not.toBe(rgb.data.buffer);
      result.data.fill(1);
    }
    expect(sha256(rgb.data)).toBe(before);
  });

  test("hifi_merged_constrained", { timeout: 120_000 }, () => {
    const { steps } = json("raster/hifi_merged_constrained.json").generate;
    const npz = loadNpz(new Uint8Array(readFileSync(new URL("raster/hifi_merged_constrained.npz", fixtures))));
    const saved = (step: string): any => npz.get(steps.find((s: any) => s.step === step).values.rgb.array);
    const merged = loadNpz(new Uint8Array(readFileSync(new URL("common/luts/merged.npz", fixtures))));
    const { data: lutRgb } = merged.get("rgb") as any;
    expect(lutRgb).toBeInstanceOf(Uint8Array);
    const lutLab = rgbToLab(cv, lutRgb);
    const input = saved("op:apply_median_filter");
    const expected = saved("op:kmeans_quantize");
    const [height, width, channels] = input.shape;
    const colors = steps.find((s: any) => s.step === "input").changed.quantize_colors;
    const result = quantizeColors(cv, { data: input.data, height, width, channels }, colors, {
      lutLab, lutRgb, lutTree: new KDTree(lutLab), useLutConstrained: true,
    });
    expect([result.height, result.width, result.channels]).toEqual(expected.shape);
    expect(sha256(result.data)).toBe(sha256(expected.data));
  });
});
