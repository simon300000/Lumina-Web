// SPDX-License-Identifier: AGPL-3.0-only
// Tests of core/pipeline/p03_core_processing.ts against the saved P03 steps of the raster cases
// (tests/fixtures/raster, preview.steps). The ctx is the saved input with the changes of P01 and P02.
//
// Level E, with no tolerance: every key that P03 adds, in upstream's order, and every value, shape and dtype
// (matched_rgb, material_matrix, the original_* aliases, mask_solid, target_w, target_h, pixel_scale,
// debug_data, quantized_image, lut_match_info). The aliases are the same arrays, as np.asarray gives them.
// preview_rgba of P04 run after this P03 is compared too.
// - The processor is made with LuminaImageProcessor.create from the LUT files of tests/fixtures/common/luts.
// - hifi_large is not in Git. No known differences.
// Reference data must not be changed to make a test pass.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { LuminaImageProcessor } from "../../src/core/image_processing.ts";
import { run as runP03, type P03ProcessorSettings } from "../../src/core/pipeline/p03_core_processing.ts";
import { run as runP04 } from "../../src/core/pipeline/p04_cache_building.ts";
import { NotPortedError } from "../../src/core/pipeline/not_ported.ts";
import { openFileWriter, writeFile } from "../../src/engine/storage.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { initImageCodec } from "../../src/lib/pillow_open.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));
const cv = await loadOpenCV();
await initImageCodec();

const CASES = [
  "hifi_bw_outline_loop", "hifi_cmyw4_alpha_single", "hifi_cmyw6_photo", "hifi_ext5_alpha",
  "hifi_fully_transparent", "hifi_keyed_no_cleanup", "hifi_max8_hue", "hifi_merged_constrained",
  "hifi_model_package", "hifi_rybw4_photo", "hifi_rybw6_dynamic_range", "hifi_svg_shapes",
  "pixel_bw_single", "pixel_cmyw4_remap", "pixel_ext5_one_pixel", "pixel_max8_coating", "pixel_rybw4",
  "pixel_rybw6_photo",
];
const KNOWN: string[] = [];

// Storage paths have two parts: common/luts/x is stored as luts/x.
const dir = new URL("common/luts/", fixtures);
for (const file of readdirSync(dir)) {
  const writer = await openFileWriter(`luts/${file}`);
  writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
  await writer.close();
}

/** LuminaImageProcessor.create with the stored LUT file; records the settings that P03 passes. */
const factory = (seen: P03ProcessorSettings[]) => async (_cv: unknown, settings: P03ProcessorSettings) => {
  seen.push(settings);
  return LuminaImageProcessor.create(cv, { ...settings, lut_path: settings.lut_path.replace(/^common\//, "") });
};

async function check(name: string): Promise<void> {
  const { steps } = json(`raster/${name}.json`).preview;
  const npz = loadNpz(new Uint8Array(readFileSync(new URL(`raster/${name}.npz`, fixtures))));
  const changed = (step: string) => steps.find((s: any) => s.step === step).changed;
  /** A saved value: uint8 and bool arrays as ImageArrays, material matrices as { dtype, shape, data }. */
  const saved = (value: any, key = ""): any => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => saved(item));
    if (typeof value.array === "string" && value.sha256) {
      const { dtype, shape, data } = npz.get(value.array) as any;
      if (key.endsWith("material_matrix") || (dtype !== "uint8" && dtype !== "bool")) return { dtype, shape, data };
      const [height, width, channels = 1] = shape;
      return { data, height, width, channels };
    }
    return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, saved(item, k)]));
  };

  const ctx: Record<string, any> = { ...changed("input"), ...changed("P01"), ...changed("P02") };
  const source = String(ctx.image_path);
  ctx.image_path = await writeFile(new Uint8Array(readFileSync(new URL(source, fixtures))), source.slice(source.lastIndexOf(".")));
  const before = Object.keys(ctx);
  const seen: P03ProcessorSettings[] = [];
  const result = await runP03(ctx, { cv, createProcessor: factory(seen) });
  expect(result).toBe(ctx);

  const input = changed("input");
  const p01 = changed("P01");
  expect(seen).toEqual([{
    lut_path: p01.actual_lut_path, color_mode: input.color_mode, hue_weight: input.hue_weight,
    chroma_gate: input.chroma_gate, color_layers: p01.color_layers, layer_height_mm: p01.layer_height_mm,
    model_enable: input.model_enable, model_only: input.model_only, model_threshold: input.model_threshold,
    model_margin: input.model_margin, use_lut_constrained: input.use_lut_constrained,
    auto_dynamic_range: input.auto_dynamic_range, svg_pixels_per_mm: input.svg_pixels_per_mm,
  }]);

  const expected = saved(changed("P03"));
  const added = Object.keys(ctx).filter((key) => !before.includes(key));
  expect(added).toEqual([...Object.keys(expected), "_preview_timings"]);
  for (const [key, value] of Object.entries(expected)) expect(ctx[key], key).toEqual(value);
  expect(typeof ctx._preview_timings.p03_s).toBe("number");
  expect(ctx.original_matched_rgb).toBe(ctx.matched_rgb);
  expect(ctx.height_identity_rgb).toBe(ctx.matched_rgb);
  expect(ctx.original_material_matrix).toBe(ctx.material_matrix);
  expect(ctx.original_quantized_image).toBe(ctx.quantized_image);

  runP04(ctx);
  const p04 = saved(changed("P04"));
  expect(ctx.preview_rgba).toEqual(p04.preview_rgba);
  expect(ctx.cache).toEqual(p04.cache);
}

/** Each case runs once; the tests below share the outcome. */
const outcomes = new Map<string, Promise<unknown>>();
const outcome = (name: string) => {
  if (!outcomes.has(name)) outcomes.set(name, check(name).then(() => null, (error) => error));
  return outcomes.get(name)!;
};

describe("P03 against the saved preview steps", () => {
  test.each(CASES.filter((name) => !KNOWN.includes(name)))("%s", { timeout: 120_000 }, async (name) => {
    const error = await outcome(name);
    if (error) throw error;
  });
  test.skip.each(KNOWN)("known differences: %s", async (name) => {
    const error = await outcome(name);
    if (error) throw error;
  });
  test("only the known cases differ, because those parts are not ported", { timeout: 600_000 }, async () => {
    const errors = await Promise.all(CASES.map(outcome));
    expect(CASES.filter((_, i) => errors[i] !== null)).toEqual(KNOWN);
  });
});

describe("branches that are not ported", () => {
  test("a material archive with dynamic layer counts", async () => {
    await expect(runP03({
      material_source: "material_archive", image_path: "x.png", target_width_mm: 1, modeling_mode: "pixel",
      quantize_colors: 4, _material_params: [], material_dynamic_layer_count_enabled: true,
    }, { cv })).rejects.toThrow(NotPortedError);
  });
  test("a missing key is a KeyError", async () => {
    await expect(runP03({ material_source: "lut" }, { cv })).rejects.toThrow("'actual_lut_path'");
  });
});
