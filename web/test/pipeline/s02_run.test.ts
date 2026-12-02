// SPDX-License-Identifier: AGPL-3.0-only
// S01 then S02 (run) against the saved steps of the raster cases in tests/fixtures/raster (unchanged). The
// pixels themselves are compared in image_processing.test.ts; this checks what S02 puts in the context:
// matched_rgb, material_matrix and mask_solid (values, dtype, shape), target_w, target_h, pixel_scale,
// mode_info, debug_data, lut_match_info and lut_metadata, all level E. Storage paths have two parts, so
// common/luts/x and common/images/x are stored as luts/x and images/x.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { run as runS01 } from "../../src/core/pipeline/s01_input_validation.ts";
import { run as runS02 } from "../../src/core/pipeline/s02_image_processing.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import { initImageCodec } from "../../src/lib/pillow_open.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { PyFloat } from "../../src/lib/python_json.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const names = readdirSync(new URL("raster/", fixtures)).filter((f) => f.endsWith(".npz")).map((f) => f.slice(0, -4));
/** Cases that need ports outside S02: they must fail as listed, and every other case must pass. */
const KNOWN_DIFFERENCES: Record<string, RegExp> = {
  hifi_svg_shapes: /^\[ERROR\] Image processing failed: .*(SVG|svg)/,
};

beforeAll(async () => {
  await initImageCodec();
  for (const [from, to] of [["common/luts/", "luts"], ["common/images/", "images"]]) {
    const dir = new URL(from, fixtures);
    for (const file of readdirSync(dir)) {
      const writer = await openFileWriter(`${to}/${file}`);
      writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
      await writer.close();
    }
  }
});

function plain(value: any): any {
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), plain(v)]));
  if (ArrayBuffer.isView(value)) return Array.from(value as any, (v: any) => Number(v));
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === "bigint") return Number(value);
  if (value !== null && typeof value === "object") {
    if (typeof value.toDict === "function") return plain(value.toDict());
    // lutcore keeps a float read from msgpack or JSON as PyFloat, so that 5.0 stays a float.
    if (value instanceof PyFloat) return value.value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

const DESCR: Record<string, string> = { uint8: "|u1", bool: "|b1", int32: "<i4", int64: "<i8" };

async function runCase(name: string) {
  const { steps } = JSON.parse(readFileSync(new URL(`raster/${name}.json`, fixtures), "utf8")).generate;
  const npz = loadNpz(new Uint8Array(readFileSync(new URL(`raster/${name}.npz`, fixtures))));
  const changed = (step: string) => steps.find((s: any) => s.step === step).changed;
  const ctx: Record<string, any> = structuredClone(changed("input"));
  ctx.lut_path = String(ctx.lut_path).replace(/^common\//, "");
  ctx.image_path = String(ctx.image_path).replace(/^common\//, "");
  await runS01(ctx);
  expect(ctx.error).toBeUndefined();
  await runS02(ctx);
  return { ctx, expected: changed("S02"), npz };
}

function check({ ctx, expected, npz }: Awaited<ReturnType<typeof runCase>>) {
  expect(ctx.error).toBeUndefined();
  const arrayOf = (ref: any) => npz.get(ref.array) as any;
  const rgb = ctx.matched_rgb;
  expect([rgb.height, rgb.width, rgb.channels]).toEqual(expected.matched_rgb.shape);
  expect(rgb.data).toEqual(arrayOf(expected.matched_rgb).data);
  for (const key of ["material_matrix", "mask_solid"]) {
    expect([DESCR[ctx[key].dtype], ctx[key].shape], key).toEqual([expected[key].dtype, expected[key].shape]);
    expect(ctx[key].data, key).toEqual(arrayOf(expected[key]).data);
  }
  const { matched_rgb: _r, material_matrix: _m, mask_solid: _s, debug_data: debug, ...rest } = structuredClone(expected);
  // The stored LUT path, as in actual_lut_path.
  const metadata = rest.lut_metadata;
  if (metadata?.native_model_package_path) {
    metadata.native_model_package_path = metadata.native_model_package_path.replace(/^common\//, "");
  }
  expect(Object.fromEntries(Object.keys(rest).map((key) => [key, plain(ctx[key])]))).toEqual(rest);
  expect(ctx.debug_data === null).toBe(debug === null);
  if (debug !== null) {
    expect(ctx.debug_data.num_colors).toBe(debug.num_colors);
    expect(ctx.debug_data.quantized_image.data).toEqual(arrayOf(debug.quantized_image).data);
    expect(ctx.debug_data.filter_settings).toEqual(debug.filter_settings);
  }
}

for (const name of names) {
  if (name in KNOWN_DIFFERENCES) test.skip(`known differences: ${name}`, async () => check(await runCase(name)));
  else test(name, { timeout: 120_000 }, async () => check(await runCase(name)));
}

test("the known differences fail as listed", { timeout: 120_000 }, async () => {
  for (const [name, error] of Object.entries(KNOWN_DIFFERENCES)) {
    const { ctx } = await runCase(name);
    expect(ctx.error, name).toMatch(error);
  }
});
