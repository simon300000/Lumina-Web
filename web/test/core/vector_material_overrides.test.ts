// SPDX-License-Identifier: AGPL-3.0-only
//
// The vector analysis with a material-archive matcher (fixed layer count): structured replacement records, whose
// source colours the matcher solves before they are re-matched (rematchStaticVectorReplacementRecords and
// VectorProcessor.analyzeSvg), and applyMatchedRgbOverridesToAnalysis on that matcher's palette, against
// core/vector_engine.py with core.vector_matchers.MaterialVectorMatcher (block E3). Rules fixed on 2026-12-02,
// before the reference was generated and before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_material_overrides/{cases.json,arrays.npz}
// (tools/oracle/gen_vector_material_overrides.py). The Web builds MaterialVectorMatcher.fromMaterials with the
// materials and solver cache of tests/fixtures/vector_matchers (as vector_matchers.test.ts does), wraps it in
// VectorProcessor.fromImgProcessor(matcher, "Material Archive"), analyses basic_shapes.svg at 60 mm, and for the
// region cases applies the function to the arrays of arrays.npz (a missing array is null).
//
//   E: the error type and message, if any; the return value and matched_rgb_override_metrics (region cases);
//      the number and order of matched_shapes and, for every shape, its keys and every value except the geometry;
//      slot_names, preview_colors (keys, order and values); num_layers and num_channels; the matcher's lut_rgb and
//      ref_stacks after the case (shape, dtype and values).
//   N: geometries within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 in SVG units, area 1e-6
//      relative), as in vector_analysis.test.ts.
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MaterialParams } from "../../src/core/material_color_solver.ts";
import { type NativeSvgModule, loadNativeModule } from "../../src/core/native_svg_adapter.ts";
import { applyMatchedRgbOverridesToAnalysis } from "../../src/core/vector_engine/matched_rgb_overrides.ts";
import { VectorProcessor } from "../../src/core/vector_engine/processor.ts";
import { MaterialVectorMatcher } from "../../src/core/vector_matchers.ts";
import { publishLargeFile } from "../../src/engine/large_files.ts";
import { writeFile } from "../../src/engine/storage.ts";
import { type NpyArray, loadNpz } from "../../src/lib/npy.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";
import { disposeSvgCore } from "../../src/wasm/svg_core.ts";
import { num } from "./legacy_svg_compare.ts";
import { differences } from "./vector_analysis_compare.ts";

type Json = any;
const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_material_overrides/cases.json", fixtures), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("vector_material_overrides/arrays.npz", fixtures))));
const matcherReference = JSON.parse(readFileSync(new URL("vector_matchers/expected.json", fixtures), "utf8"));
const FIELDS = ["matched_shapes", "slot_names", "preview_colors", "num_layers", "num_channels"];
const materials: MaterialParams[] = matcherReference.materials.map((m: Json) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb), material_type: m.material_type,
}));
const slotNames = materials.map((m) => m.name);
const previewColors = Object.fromEntries(materials.map((m, i) => [i, [...m.estimated_rgb, 255]]));
const colorConf = { name: "Material", slots: slotNames, preview: previewColors, map: Object.fromEntries(slotNames.map((n, i) => [n, i])) };
const input = (wanted: { inputs: Record<string, string | null> }, key: string): NpyArray | null =>
  wanted.inputs[key] === null ? null : arrays.get(wanted.inputs[key]!) as NpyArray;

let cv: OpenCV;
let native: NativeSvgModule;
beforeAll(async () => {
  await initGeos();
  cv = await loadOpenCV();
  native = await loadNativeModule(1);
  const dir = new URL("vector_matchers/cache_root/_solver_cache/", fixtures);
  for (const name of readdirSync(dir)) {
    await publishLargeFile(`solver_cache/${name}`, await writeFile(new Uint8Array(readFileSync(new URL(name, dir)))));
  }
});
afterAll(() => disposeSvgCore());

async function newProcessor(): Promise<VectorProcessor> {
  const matcher = await MaterialVectorMatcher.fromMaterials(cv, {
    materials, layerCount: 5, layerHeightMm: 0.08, substrate: "white", slotNames, previewColors, colorConf,
    gridResolution: 64,
  });
  const processor = VectorProcessor.fromImgProcessor(matcher, "Material Archive");
  processor.layer_height_mm = 0.08;
  return processor;
}

const matrixValue = (array: { shape: number[]; dtype: string; data: ArrayLike<number> }) =>
  ({ shape: array.shape, dtype: array.dtype, data: Array.from(array.data) });
/** gen_vector_analysis.py's enc() of an ndarray, as the reference holds it. */
const encodedArray = (encoded: Json) => ({
  shape: encoded.shape, dtype: ({ "|u1": "uint8", "<i4": "int32" } as Record<string, string>)[encoded.ndarray] ?? encoded.ndarray,
  data: encoded.data,
});

describe("vector material overrides", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: { name: string }) => c.name)).toEqual([
      "replacements_records", "replacements_unknown_source", "region_recolor", "region_rgb_off_palette",
    ]);
  });

  for (const wanted of reference.cases) {
    it(wanted.name, async () => {
      const processor = await newProcessor();
      const svg = new Uint8Array(readFileSync(new URL("common/svg/basic_shapes.svg", fixtures)));
      let error: unknown = null;
      let result: number | null = null;
      let analysis = null as Awaited<ReturnType<VectorProcessor["analyzeSvg"]>> | null;
      try {
        analysis = await processor.analyzeSvg(svg, 60, wanted.replacements ?? null, { native, cv });
        if (wanted.inputs) {
          result = applyMatchedRgbOverridesToAnalysis(cv, analysis, {
            matchedRgb: input(wanted, "matched_rgb"), heightIdentityRgb: input(wanted, "height_identity_rgb"),
            materialMatrix: input(wanted, "material_matrix"), maskSolid: input(wanted, "mask_solid"),
            imgProcessor: processor.img_processor, pixelsPerMm: 10.0,
          });
        }
      } catch (caught) {
        error = caught;
      }
      const out: string[] = [];
      const matcher = processor.img_processor as unknown as MaterialVectorMatcher;
      expect(matrixValue(matcher.lut_rgb as Json)).toEqual(encodedArray(wanted.matcher.lut_rgb));
      expect(matrixValue(matcher.ref_stacks as Json)).toEqual(encodedArray(wanted.matcher.ref_stacks));
      if (wanted.error) {
        expect([(error as Error)?.name, (error as Error)?.message]).toEqual(wanted.error);
        return;
      }
      if (error) throw error;
      const mm = num(analysis!.scale_factor);
      if (wanted.inputs) {
        expect(result).toBe(wanted.result);
        differences(analysis!.matched_rgb_override_metrics, wanted.metrics, mm, "metrics", out);
      }
      for (const field of FIELDS) {
        differences((analysis as unknown as Record<string, unknown>)[field], wanted.analysis[field], mm, field, out);
      }
      expect(out).toEqual([]);
    }, 120_000);
  }
});
