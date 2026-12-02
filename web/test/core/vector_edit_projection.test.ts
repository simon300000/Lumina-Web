// SPDX-License-Identifier: AGPL-3.0-only
//
// applyMatchedRgbOverridesToAnalysis (web/src/core/vector_engine/matched_rgb_overrides.ts) with pristine artifacts
// (the edit delta), source_grid_shape (the edit grid after a size change) and strict mode, and the vector branch's
// edit_projection / reuse_preview_analysis handling (web/src/core/pipeline/vector_branch.ts), against
// apply_matched_rgb_overrides_to_analysis of core/vector_engine.py and core/pipeline/vector_branch.py (block E3).
// Rules fixed on 2026-12-02, before the reference was generated and before the implementation of these paths was
// tested. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_edit_projection/{cases.json,arrays.npz}
// (tools/oracle/gen_vector_edit_projection.py). The Web analyses the same SVG with analyzeSvg (rybw4 LUT, the
// width of the case), repeats the generator's changes to the analysis ("merged", "clear_shapes"), applies the
// function with the case's arrays (a missing array is null), strict flag and source_grid_shape, and compares.
//
// Function cases:
//   E: the error type and message, if any; the return value; matched_rgb_override_metrics (keys, order and every
//      value, as vector_matched_rgb_overrides.test.ts); the number and order of matched_shapes and, for every shape,
//      its keys and every value except the geometry; slot_names, preview_colors (keys, order and values);
//      num_layers and num_channels.
//   N: geometries within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 in SVG units, area 1e-6
//      relative), as in vector_analysis.test.ts.
// 3MF cases (generate_final_model at the case's width with the arrays as .npy files and the case's
//   reuse_preview_analysis and edit_projection): the error type and message when the original raised; otherwise
//   the status and the 3MF rules of vector_branch.test.ts, unchanged.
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
const reference = JSON.parse(readFileSync(new URL("vector_edit_projection/cases.json", fixtures), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("vector_edit_projection/arrays.npz", fixtures))));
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

describe("vector edit projection", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: { name: string }) => c.name)).toEqual([
      "delta_resized_80mm", "delta_resized_matrix_only_80mm", "delta_resized_noop_80mm", "delta_compound_one_part_70mm",
      "delta_same_size_partial", "delta_pristine_depth_4", "strict_replay", "strict_empty_shapes", "strict_mask_uint8",
      "strict_grid_mismatch_50mm", "strict_matrix_float", "strict_matrix_depth_0", "strict_identity_int32",
      "strict_rgb_int16", "strict_missing_rgb", "original_rgb_invalid_nonstrict", "original_matrix_without_matrix_nonstrict",
      "original_rgb_invalid_strict", "original_matrix_without_matrix_strict", "source_grid_zero", "source_grid_text",
      "source_grid_one_value", "source_grid_mismatch",
    ]);
    expect(reference.generate.map((c: { name: string }) => c.name)).toEqual([
      "3mf_delta_resized_80mm", "3mf_required_replay_60mm", "3mf_required_incomplete", "3mf_delta_missing_originals",
      "3mf_required_projection_fails", "3mf_nonstrict_bad_rgb",
    ]);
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
          matchedRgb: input(wanted, "matched_rgb"), originalMatchedRgb: input(wanted, "original_matched_rgb"),
          heightIdentityRgb: input(wanted, "height_identity_rgb"), materialMatrix: input(wanted, "material_matrix"),
          originalMaterialMatrix: input(wanted, "original_material_matrix"), maskSolid: input(wanted, "mask_solid"),
          imgProcessor: processor.img_processor, pixelsPerMm: 10.0, sourceGridShape: wanted.source_grid_shape,
          strict: wanted.strict,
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
      for (const name of wanted.paths as string[]) {
        const key = name.replace(/_path$/, "");
        const path = `cache/${wanted.name}_${key}.npy`;
        const writer = await openFileWriter(path);
        writer.write(saveNpy(arrays.get(from.inputs[key]) as NpyArray));
        await writer.close();
        paths[name] = path;
      }
      let result: unknown[] | null = null;
      let error: unknown = null;
      try {
        result = await generateFinalModel({
          lut_path: "luts/rybw4.npy", target_width_mm: wanted.width_mm, color_mode: "4-Color (RYBW)",
          modeling_mode: "vector", quantize_colors: 48, image_path: `svg/${from.svg}.svg`, spacer_thick: 1.2,
          structure_mode: "Double-sided", add_loop: false, loop_width: 4.0, loop_length: 8.0, loop_hole: 2.5,
          loop_pos: null, reuse_preview_analysis: wanted.reuse_preview_analysis, edit_projection: wanted.edit_projection,
          ...paths,
        });
      } catch (caught) {
        error = caught;
      }
      if (wanted.error) {
        expect([(error as Error)?.name, (error as Error)?.message]).toEqual(wanted.error);
        return;
      }
      if (error) throw error;
      expect(result![3]).toBe(wanted.status);
      const summary = summarise3mf(await readFileBytes(result![0] as string));
      expect(threemfDifferences(summary, wanted.threemf, false)).toEqual([]);
    }, 300_000);
  }
});
