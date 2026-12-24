// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for LuminaImageProcessor in image_processing.ts, written and committed before the file
// existed. The expected values are the saved steps of 15 raster cases in tests/fixtures/raster, which have
// not changed.
//
// Everything is level E, with no tolerance: every pixel, value, shape and dtype of the resized RGBA, the
// filtered and quantized images, the unique colours, and what S02 takes from process_image: matched_rgb,
// material_matrix, mask_solid, target_w, target_h, pixel_scale, mode_info, debug_data and
// lut_match_info. Floats are plain numbers (main's decision), so 1 and 1.0 are not told apart here.
// - The LUT data is input that upstream loaded (tools/oracle/gen_rasterpipe_lut_data.py), because loading
//   LUT files is another port. That also means the processor gets data that was loaded with the same
//   settings.
// - hifi_max8_hue (hue matching) was moved to the compared cases once lutcore's hue matcher was in main.
// - Not tested here: hifi_model_package needs the real predictive runtime, which the saved LUT data does not
//   hold; s02_run.test.ts and p03_run.test.ts compare it with the LUT file. hifi_large is not in Git.
// - hifi_svg_shapes (SVG input, svg_rasterizer) was moved to the compared cases once svg_rasterizer was ported.
// Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { LuminaImageProcessor, type LutData } from "../../src/core/image_processing.ts";

/** Every output of applyBilateralFilter, so that it can be compared byte for byte (not only after the median). */
const bilateralOutputs = vi.hoisted(() => [] as { data: ArrayLike<number> }[]);
vi.mock("../../src/core/pipeline/processing_ops/bilateral_filter.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/core/pipeline/processing_ops/bilateral_filter.ts")>();
  return {
    ...original,
    applyBilateralFilter: (...args: Parameters<typeof original.applyBilateralFilter>) => {
      const result = original.applyBilateralFilter(...args);
      bilateralOutputs.push(result);
      return result;
    },
  };
});
import { KDTree } from "../../src/lib/kdtree.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { initImageCodec } from "../../src/lib/pillow_open.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));
const lutData = json("rasterpipe/lut_data/cases.json");
const lutArrays = loadNpz(new Uint8Array(readFileSync(new URL("rasterpipe/lut_data/arrays.npz", fixtures))));
const cv = await loadOpenCV();
await initImageCodec();

const PORTED = [
  "hifi_bw_outline_loop", "hifi_cmyw4_alpha_single", "hifi_cmyw6_photo", "hifi_ext5_alpha",
  "hifi_fully_transparent", "hifi_keyed_no_cleanup", "hifi_max8_hue", "hifi_merged_constrained",
  "hifi_rybw4_photo", "hifi_rybw6_dynamic_range", "pixel_bw_single", "pixel_cmyw4_remap", "pixel_ext5_one_pixel",
  "pixel_max8_coating", "pixel_rybw4", "pixel_rybw6_photo", "hifi_svg_shapes",
];

function processor(name: string): LuminaImageProcessor {
  const c = lutData[name];
  const array = (ref: { array: string }) => lutArrays.get(ref.array) as any;
  const lutLab = array(c.lut_lab).data as Float64Array;
  const data: LutData = {
    lut_rgb: array(c.lut_rgb),
    lut_lab: lutLab,
    ref_stacks: array(c.ref_stacks),
    kdtree: lutLab.length ? new KDTree(lutLab) : null,
    layer_count: c.layer_count,
    predictive_runtime: c.predictive_runtime ? {} : null,
    predictive_modes: c.predictive_modes,
    supported_modes: c.supported_modes,
    source_kind: c.source_kind,
    native_reference_source: c.native_reference_source,
    requested_color_layers: c.requested_color_layers,
    requested_layer_height_mm: c.requested_layer_height_mm,
    predictive_warnings: c.predictive_warnings,
    predictive_threshold: c.predictive_threshold,
    predictive_margin: c.predictive_margin,
  };
  const settings = { hue_weight: c.hue_weight, chroma_gate: c.chroma_gate, use_lut_constrained: c.use_lut_constrained,
    auto_dynamic_range: c.auto_dynamic_range, svg_pixels_per_mm: c.svg_pixels_per_mm };
  const result = new LuminaImageProcessor(cv, settings, data);
  result.enable_cleanup = c.process_image.enable_cleanup;
  return result;
}

describe("the saved steps of the raster cases", () => {
  test.each(PORTED)("%s", { timeout: 120_000 }, async (name) => {
    const { steps } = json(`raster/${name}.json`).generate;
    const npz = loadNpz(new Uint8Array(readFileSync(new URL(`raster/${name}.npz`, fixtures))));
    const values = (step: string) => steps.find((s: any) => s.step === step)?.values;
    /** A saved value, with each {"array": key, ...} replaced by that array. */
    const saved = (value: any): any => {
      if (value === null || typeof value !== "object") return value;
      if (Array.isArray(value)) return value.map(saved);
      if (typeof value.array === "string" && value.sha256) {
        const { dtype, shape, data } = npz.get(value.array) as any;
        return { dtype, shape, data };
      }
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, saved(item)]));
    };
    const p = processor(name);
    const args = lutData[name].process_image;
    const image = { bytes: new Uint8Array(readFileSync(new URL(args.image_path, fixtures))), filename: args.image_path };

    const resized = await p.loadAndResizeImage(image, args.target_width_mm, args.modeling_mode, args.blur_kernel, args.smooth_sigma);
    const expectedResize = saved(values("op:_load_and_resize_image"));
    expect(resized.image.toUint8Array().data).toEqual(expectedResize.rgba.data);
    expect([resized.image.height, resized.image.width]).toEqual(expectedResize.rgba.shape.slice(0, 2));
    expect([resized.targetW, resized.targetH, resized.pixelScale, resized.blurKernel, resized.smoothSigma]).toEqual([
      expectedResize.target_w, expectedResize.target_h, expectedResize.pixel_scale,
      expectedResize.blur_kernel, expectedResize.smooth_sigma,
    ]);

    bilateralOutputs.length = 0;
    const result = await p.processImage(image, args.target_width_mm, args.modeling_mode, args.quantize_colors,
      args.blur_kernel, args.smooth_sigma);
    const s02 = saved(steps.find((s: any) => s.step === "S02").changed);
    expect(result.matched_rgb).toEqual(s02.matched_rgb);
    expect(result.material_matrix).toEqual(s02.material_matrix);
    expect(result.mask_solid).toEqual(s02.mask_solid);
    expect(result.dimensions).toEqual([s02.target_w, s02.target_h]);
    expect(result.pixel_scale).toBe(s02.pixel_scale);
    expect(result.mode_info).toEqual(s02.mode_info);
    expect(result.lut_match_info).toEqual(s02.lut_match_info);
    expect(result.debug_data ?? null).toEqual(s02.debug_data);
    if (args.modeling_mode === "high-fidelity") {
      const bilateral = saved(values("op:apply_bilateral_filter")).rgb;
      expect(bilateral.dtype).toBe("uint8");
      expect(bilateralOutputs).toHaveLength(1);
      expect(Array.from(bilateralOutputs[0].data, Number)).toEqual(Array.from(bilateral.data, Number));
      expect(result.debug_data!.bilateral_filtered.data).toEqual(saved(values("op:apply_median_filter")).rgb.data);
      expect(result.quantized_image.data).toEqual(saved(values("op:kmeans_quantize")).rgb.data);
      expect(p.lastUniqueColors).toBe(saved(values("op:_unique_rgb_rows_fast")).unique_colors.shape[0]);
    }
  });

});

test("target_height_mm sets both sides of the pixel grid, rounded half to even", async () => {
  const p = processor("hifi_rybw4_photo");
  const path = lutData.hifi_rybw4_photo.process_image.image_path;
  const image = { bytes: new Uint8Array(readFileSync(new URL(path, fixtures))), filename: path };
  const size = async (width: number, height: number) => {
    const { targetW, targetH } = await p.loadAndResizeImage(image, width, "high-fidelity", 0, 10, height);
    return [targetW, targetH];
  };
  // 10 pixels per mm.
  expect(await size(12.34, 23.15)).toEqual([123, 232]);
  expect(await size(12.25, 7.75)).toEqual([122, 78]);
  expect(await size(0.01, 0.01)).toEqual([1, 1]);
});
