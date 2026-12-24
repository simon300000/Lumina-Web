// SPDX-License-Identifier: AGPL-3.0-only
//
// applyMatchedRgbOverridesToAnalysis (web/src/core/vector_engine/matched_rgb_overrides.ts) and its use in the vector
// branch (web/src/core/pipeline/vector_branch.ts) against apply_matched_rgb_overrides_to_analysis of
// core/vector_engine.py and core/pipeline/vector_branch.py: the legacy full-cache replay, without pristine artifacts
// and without source_grid_shape (block E2). Rules fixed on 2026-12-02, before the reference was generated and
// before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_matched_rgb_overrides/{cases.json,arrays.npz}
// (tools/oracle/gen_vector_matched_rgb_overrides.py). The Web analyses the same SVG with analyzeSvg (rybw4 LUT, the
// width of the case), repeats the generator's changes to the analysis ("merged", "clear_shapes"), applies the
// function to the arrays of arrays.npz (a missing array is null) and compares.
//
// Function cases:
//   E: the error, if any; the return value; matched_rgb_override_metrics (keys, order and every value; the ratio is
//      an integer division in both, so it is compared as the other numbers of vector_analysis_compare.ts); the
//      number and order of matched_shapes and, for every shape, its keys and every value except the geometry
//      (recipe, matched_rgb, lut_idx, height_identity_rgb, original_recipe, ...); slot_names, preview_colors (keys,
//      order and values); num_layers and num_channels.
//   N: geometries within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 in SVG units, area 1e-6
//      relative), as in vector_analysis.test.ts.
// 3MF case (generate_final_model with the arrays of "recolor_basic" as .npy files at matched_rgb_path,
//   mask_solid_path, material_matrix_path and height_identity_rgb_path): the 3MF rules of vector_branch.test.ts,
//   unchanged.
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateFinalModel } from "../../src/core/converter.ts";
import { type NativeSvgModule, loadNativeModule } from "../../src/core/native_svg_adapter.ts";
import "../../src/core/pipeline/vector_branch.ts";
import { initLegacySvg } from "../../src/core/vector_engine/legacy_entry.ts";
import { applyMatchedRgbOverridesToAnalysis } from "../../src/core/vector_engine/matched_rgb_overrides.ts";
import { VectorProcessor } from "../../src/core/vector_engine/processor.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { type NpyArray, loadNpz, saveNpy } from "../../src/lib/npy.ts";
import { MultiPolygon, type Polygon, initGeos } from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";
import { disposeSvgCore } from "../../src/wasm/svg_core.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";
import { num } from "./legacy_svg_compare.ts";
import { summarise3mf, threemfDifferences } from "./vector_3mf_summary.ts";
import { differences, rybw4Lut } from "./vector_analysis_compare.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_matched_rgb_overrides/cases.json", fixtures), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("vector_matched_rgb_overrides/arrays.npz", fixtures))));
const FIELDS = ["matched_shapes", "slot_names", "preview_colors", "num_layers", "num_channels"];
const svgUrl = (name: string) => new URL(name === "compound" ? "vector_extra_svg/compound.svg" : `common/svg/${name}.svg`, fixtures);
const input = (wanted: { inputs: Record<string, string | null> }, key: string): NpyArray | null =>
  wanted.inputs[key] === null ? null : arrays.get(wanted.inputs[key]!) as NpyArray;

let cv: OpenCV;
let native: NativeSvgModule;
beforeAll(async () => {
  await initGeos();
  await initLegacySvg();
  cv = await loadOpenCV();
  native = await loadNativeModule(1);
  installMachineRegistry();
  for (const [from, to] of [["common/luts/", "luts"], ["common/svg/", "svg"]]) {
    const dir = new URL(from, fixtures);
    for (const file of readdirSync(dir)) {
      const writer = await openFileWriter(`${to}/${file}`);
      writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
      await writer.close();
    }
  }
});
afterAll(() => disposeSvgCore());

describe("vector matched RGB overrides", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: { name: string }) => c.name)).toEqual([
      "noop_basic", "recolor_basic", "minority_majority_basic", "rgb_only_no_matrix", "matrix_only", "ties",
      "compound_one_part", "compound_both_parts", "holes_recolor", "occlusion_recolor", "mask_pattern_recolor",
      "matrix_int32_air_clamp", "matrix_int64_wide", "rgb_int16", "grid_mismatch_50mm", "matrix_identity_mask_ignored",
      "empty_shapes", "supersample_basic", "supersample_holes", "supersample_occlusion", "supersample_compound",
      "combination_votes", "combination_votes_supersample", "identity_ties",
    ]);
    expect(reference.generate.map((c: { name: string }) => c.name)).toEqual(["3mf_recolor_basic"]);
  });

  for (const wanted of reference.cases) {
    it(wanted.name, async () => {
      const processor = VectorProcessor.fromImgProcessor(rybw4Lut(cv), "4-Color (RYBW)");
      processor.layer_height_mm = 0.08;
      const svg = new Uint8Array(readFileSync(svgUrl(wanted.svg)));
      const analysis = await processor.analyzeSvg(svg, wanted.width_mm, null, { native, cv });
      if (wanted.merged) {
        // The generator joins two shapes into one MultiPolygon (merge_same_recipe of gen_vector_recipe_overrides.py).
        const [i, j] = wanted.merged as [number, number];
        const shapes = analysis.matched_shapes;
        shapes[i]!.geometry = new MultiPolygon([shapes[i]!.geometry as Polygon, shapes[j]!.geometry as Polygon]);
        shapes.splice(j, 1);
      }
      if (wanted.clear_shapes) analysis.matched_shapes = [];
      let error: unknown = null;
      let result: number | null = null;
      try {
        result = applyMatchedRgbOverridesToAnalysis(cv, analysis, {
          matchedRgb: input(wanted, "matched_rgb"), heightIdentityRgb: input(wanted, "height_identity_rgb"),
          materialMatrix: input(wanted, "material_matrix"), maskSolid: input(wanted, "mask_solid"),
          imgProcessor: processor.img_processor, pixelsPerMm: 10.0, maskSupersample: wanted.supersample,
        });
      } catch (caught) {
        error = caught;
      }
      const out: string[] = [];
      const mm = num(analysis.scale_factor);
      differences(analysis.matched_rgb_override_metrics, wanted.metrics, mm, "metrics", out);
      if (wanted.error) {
        expect([(error as Error)?.name, (error as Error)?.message]).toEqual(wanted.error);
        expect(out).toEqual([]);
        return;
      }
      if (error) throw error;
      expect(result).toBe(wanted.result);
      for (const field of FIELDS) {
        differences((analysis as unknown as Record<string, unknown>)[field], wanted.analysis[field], mm, field, out);
      }
      expect(out).toEqual([]);
    }, 120_000);
  }

  for (const wanted of reference.generate) {
    it(wanted.name, async () => {
      const from = reference.cases.find((c: { name: string }) => c.name === wanted.from_case);
      const paths: Record<string, string> = {};
      for (const [key, ref] of Object.entries(from.inputs as Record<string, string | null>)) {
        if (ref === null) continue;
        const path = `cache/${from.name}_${key}.npy`;
        const writer = await openFileWriter(path);
        writer.write(saveNpy(arrays.get(ref) as NpyArray));
        await writer.close();
        paths[`${key}_path`] = path;
      }
      expect(Object.keys(paths).sort()).toEqual(wanted.paths);
      const result = await generateFinalModel({
        lut_path: "luts/rybw4.npy", target_width_mm: 60, color_mode: "4-Color (RYBW)", modeling_mode: "vector",
        quantize_colors: 48, image_path: `svg/${from.svg}.svg`, spacer_thick: 1.2, structure_mode: "Double-sided",
        add_loop: false, loop_width: 4.0, loop_length: 8.0, loop_hole: 2.5, loop_pos: null, ...paths,
      });
      expect(result[3]).toBe(wanted.status);
      const summary = summarise3mf(await readFileBytes(result[0] as string));
      expect(threemfDifferences(summary, wanted.threemf, false)).toEqual([]);
    }, 300_000);
  }
});
