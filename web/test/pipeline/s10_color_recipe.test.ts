// SPDX-License-Identifier: AGPL-3.0-only
// Tests of s10_color_recipe.ts. The expectations come from reading core/pipeline/s10_color_recipe.py of
// upstream ec3df716 with its default settings (no reference run). The report itself is tested by lutcore's
// color_recipe_logger tests.
import { expect, test } from "vitest";
import { run } from "../../src/core/pipeline/s10_color_recipe.ts";
import { setLogSink } from "../../src/api/structured_logging.ts";
import { readFileBytes } from "../../src/engine/storage.ts";

const lutRgb = { dtype: "uint8", shape: [2, 3], data: Uint8Array.of(255, 255, 255, 0, 0, 0) };
const stacks = { dtype: "int32", shape: [2, 2], data: Int32Array.of(0, 0, 1, 1) };
const image = (pixels: number) => ({
  processor: { lut_path: "lut-preset/Custom/bw.npy", lut_rgb: lutRgb, ref_stacks: stacks, color_mode: "BW" },
  matched_rgb: { dtype: "uint8", shape: [1, pixels, 3], data: new Uint8Array(pixels * 3) },
  material_matrix: { dtype: "int32", shape: [1, pixels, 2], data: new Int32Array(pixels * 2).fill(1) },
  mask_solid: { dtype: "bool", shape: [1, pixels], data: new Uint8Array(pixels).fill(1) },
  out_path: "models/photo_Lumina_HiFi_BW_20260302_101010.3mf",
});

test("writes the report and names it after the 3MF file", async () => {
  const ctx = await run(image(4));
  expect(ctx.color_recipe_path).toEqual(expect.any(String));
  expect(ctx.color_recipe_filename).toBe("photo_Lumina_HiFi_BW_20260302_101010_color_recipe.txt");
  const text = new TextDecoder().decode(await readFileBytes(ctx.color_recipe_path));
  expect(text).toContain("bw.npy");
  expect(ctx._hifi_timings.color_recipe_s).toBeGreaterThanOrEqual(0);
});

test("material archives have no processor and no report", async () => {
  const ctx = await run({ ...image(4), processor: null });
  expect(ctx.color_recipe_path).toBeNull();
  expect(ctx._hifi_timings).toBeUndefined();
});

test("more than 1,200,000 solid pixels skip the report", async () => {
  const ctx = await run(image(1_200_001));
  expect(ctx.color_recipe_path).toBeNull();
  expect(ctx.color_recipe_filename).toBeUndefined();
});

// S02 hands matched_rgb on as an ImageArray (and P03 masks as ImageArrays); upstream has numpy arrays. The report
// must be the same as with { dtype, shape, data }, and nothing may be logged as failed.
test("matched_rgb and mask_solid as ImageArrays give the same report", async () => {
  const events: string[] = [];
  setLogSink((text: string) => events.push(JSON.parse(text).event));
  try {
    const shaped = await run(image(4));
    const forms = image(4);
    const ctx = await run({
      ...forms,
      matched_rgb: { data: forms.matched_rgb.data, height: 1, width: 4, channels: 3 },
      mask_solid: { data: forms.mask_solid.data, height: 1, width: 4, channels: 1 },
    } as any);
    expect(events).not.toContain("s10_color_recipe_report_failed");
    expect(ctx.color_recipe_path).toEqual(expect.any(String));
    const [a, b] = await Promise.all([readFileBytes(shaped.color_recipe_path), readFileBytes(ctx.color_recipe_path)]);
    // The reports may differ only in their time stamp lines.
    const strip = (bytes: Uint8Array) =>
      new TextDecoder().decode(bytes).split("\n").filter((line) => !/\d{4}-\d{2}-\d{2}/.test(line));
    expect(strip(b)).toEqual(strip(a));
  } finally {
    setLogSink(() => {});
  }
});

test("a failed report is only logged", async () => {
  const broken = image(4);
  broken.processor.ref_stacks = { dtype: "int32", shape: [1, 2], data: Int32Array.of(0, 0) };
  const ctx = await run(broken);
  expect(ctx.color_recipe_path).toBeNull();
});
