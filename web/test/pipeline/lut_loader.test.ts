// SPDX-License-Identifier: AGPL-3.0-only
// load_lut of core/pipeline/processing_ops/lut_loader.py. The expected values are what upstream ec3df716's
// LuminaImageProcessor loaded for the raster cases (tests/fixtures/rasterpipe/lut_data, from
// tools/oracle/gen_rasterpipe_lut_data.py), with the settings that S01 gave it (tests/fixtures/raster).
// Level E: colours, Lab values, recipes (dtype and shape too), layer count and the predictive fields.
// Not covered by these cases: the companion .npz of a non-standard .npy, the 5-colour extended LUT without
// recipes, the empty LUT and the error texts.
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { LuminaImageProcessor } from "../../src/core/image_processing.ts";
import { loadLut } from "../../src/core/pipeline/processing_ops/lut_loader.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));
const lutData = json("rasterpipe/lut_data/cases.json");
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("rasterpipe/lut_data/arrays.npz", fixtures))));
const cv = await loadOpenCV();

/** The settings of S01's context, as S02 passes them to the processor. */
function settings(name: string): Record<string, any> {
  const { generate } = json(`raster/${name}.json`);
  const changed = (step: string) => generate.steps.find((s: any) => s.step === step).changed;
  const result = { ...changed("input"), ...changed("S01") };
  // Storage paths have two parts: common/luts/x.npy is stored as luts/x.npy.
  result.actual_lut_path = String(result.actual_lut_path).replace(/^common\//, "");
  return result;
}

beforeAll(async () => {
  const dir = new URL("common/luts/", fixtures);
  for (const file of readdirSync(dir)) {
    const writer = await openFileWriter(`luts/${file}`);
    writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
    await writer.close();
  }
});

const array = (ref: { array: string }) => arrays.get(ref.array) as any;

describe("load_lut", () => {
  test.each(Object.keys(lutData))("%s", { timeout: 60_000 }, async (name) => {
    const c = lutData[name];
    const s = settings(name);
    const loaded = await loadLut(cv, s.actual_lut_path, s.color_mode, {
      color_layers: s.color_layers ?? null, layer_height_mm: s.layer_height_mm ?? null,
      model_enable: s.model_enable ?? false, model_only: s.model_only ?? false,
      model_threshold: s.model_threshold ?? null, model_margin: s.model_margin ?? null,
    });
    for (const key of ["lut_rgb", "ref_stacks"] as const) {
      const expected = array(c[key]);
      expect([loaded[key].dtype, loaded[key].shape], key).toEqual([expected.dtype, expected.shape]);
      expect(Array.from(loaded[key].data as ArrayLike<number | bigint>), key).toEqual(Array.from(expected.data));
    }
    expect(Array.from(loaded.lut_lab)).toEqual(Array.from(array(c.lut_lab).data));
    expect(loaded.kdtree === null ? false : "KDTree").toBe(c.kdtree);
    expect({
      layer_count: loaded.layer_count, predictive_runtime: loaded.predictive_runtime !== null,
      source_kind: loaded.source_kind, native_reference_source: loaded.native_reference_source,
      predictive_modes: loaded.predictive_modes, supported_modes: loaded.supported_modes,
      requested_layer_height_mm: loaded.requested_layer_height_mm, predictive_warnings: loaded.predictive_warnings,
      predictive_threshold: loaded.predictive_threshold, predictive_margin: loaded.predictive_margin,
    }).toEqual({
      layer_count: c.layer_count, predictive_runtime: c.predictive_runtime,
      source_kind: c.source_kind, native_reference_source: c.native_reference_source,
      predictive_modes: c.predictive_modes, supported_modes: c.supported_modes,
      requested_layer_height_mm: c.requested_layer_height_mm, predictive_warnings: c.predictive_warnings,
      predictive_threshold: c.predictive_threshold, predictive_margin: c.predictive_margin,
    });
    // The processor keeps the requested layer count as given (None when S01 gave none).
    const processor = await LuminaImageProcessor.create(cv, {
      lut_path: s.actual_lut_path, color_mode: s.color_mode, hue_weight: s.hue_weight ?? 0, color_layers: s.color_layers,
      layer_height_mm: s.layer_height_mm,
    });
    expect(processor.lut_rgb.shape).toEqual(array(c.lut_rgb).shape);
  });
});
