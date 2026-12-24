// SPDX-License-Identifier: AGPL-3.0-only
//
// applyRecipeOverridesToAnalysis (web/src/core/vector_engine/recipe_overrides.ts) and its use in the vector branch
// (web/src/core/pipeline/vector_branch.ts) against apply_recipe_overrides_to_analysis of core/vector_engine.py and
// core/pipeline/vector_branch.py. Rules fixed on 2026-12-02, before the reference was generated and before the
// implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_recipe_overrides/{cases.json,masks.npz}
// (tools/oracle/gen_vector_recipe_overrides.py). The Web analyses the same SVG with analyzeSvg (rybw4 LUT, 60 mm),
// applies the same overrides with the masks of masks.npz, and compares.
//
// Function cases:
//   E: the error, if any; the number and order of matched_shapes and, for every shape, its keys and every value
//      except the geometry (recipe, colours, ids, ...); slot_names, preview_colors and color_conf (keys, order and
//      values); num_layers and num_channels.
//   N: geometries within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 in SVG units, area 1e-6
//      relative), as in vector_analysis.test.ts.
// 3MF case (generate_final_model with the overrides of "halves_boxes" and its masks; the Web writes the masks in its
//   own file format, recipe_override_masks.ts, because upstream's file is a pickle): the 3MF rules of
//   vector_branch.test.ts, unchanged.
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateFinalModel } from "../../src/core/converter.ts";
import { type NativeSvgModule, loadNativeModule } from "../../src/core/native_svg_adapter.ts";
import "../../src/core/pipeline/vector_branch.ts";
import { saveRecipeOverrideMasks } from "../../src/core/recipe_override_masks.ts";
import { VectorProcessor } from "../../src/core/vector_engine/processor.ts";
import { applyRecipeOverridesToAnalysis } from "../../src/core/vector_engine/recipe_overrides.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { type NpyArray, loadNpz } from "../../src/lib/npy.ts";
import { MultiPolygon, type Polygon, initGeos } from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";
import { disposeSvgCore } from "../../src/wasm/svg_core.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";
import { num } from "./legacy_svg_compare.ts";
import { summarise3mf, threemfDifferences } from "./vector_3mf_summary.ts";
import { differences, rybw4Lut } from "./vector_analysis_compare.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_recipe_overrides/cases.json", fixtures), "utf8"));
const masks = loadNpz(new Uint8Array(readFileSync(new URL("vector_recipe_overrides/masks.npz", fixtures))));
const FIELDS = ["matched_shapes", "slot_names", "preview_colors", "color_conf", "num_layers", "num_channels"];
const svgUrl = (name: string) => new URL(name === "compound" ? "vector_extra_svg/compound.svg" : `common/svg/${name}.svg`, fixtures);

let cv: OpenCV;
let native: NativeSvgModule;
beforeAll(async () => {
  await initGeos();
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

describe("vector recipe overrides", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: { name: string }) => c.name)).toEqual([
      "halves_boxes", "repeat_virtual_target8", "compound_split", "compound_whole", "wrong_size_base3",
      "all_masks_wrong_size", "backing_only_slot", "bad_hex",
    ]);
    expect(reference.generate.map((c: { name: string }) => c.name)).toEqual(["3mf_halves_boxes"]);
  });

  for (const wanted of reference.cases) {
    it(wanted.name, async () => {
      const processor = VectorProcessor.fromImgProcessor(rybw4Lut(cv), "4-Color (RYBW)");
      processor.layer_height_mm = 0.08;
      const svg = new Uint8Array(readFileSync(svgUrl(wanted.svg)));
      const analysis = await processor.analyzeSvg(svg, 60, null, { native, cv });
      if (wanted.merged) {
        // The generator joins two shapes into one MultiPolygon (see gen_vector_recipe_overrides.py).
        const [i, j] = wanted.merged as [number, number];
        const shapes = analysis.matched_shapes;
        shapes[i]!.geometry = new MultiPolygon([shapes[i]!.geometry as Polygon, shapes[j]!.geometry as Polygon]);
        shapes.splice(j, 1);
      }
      if (wanted.recipe_channels !== null) {
        // The generator adds a backing-only slot.
        analysis.slot_names = [...analysis.slot_names, "Backing"];
        analysis.num_channels += 1;
      }
      const regionMasks = new Map<string, NpyArray>((wanted.masks as string[]).map((rid) => [rid, masks.get(`${wanted.name}/${rid}`)!]));
      let error: unknown = null;
      try {
        applyRecipeOverridesToAnalysis(cv, analysis, {
          recipeOverrides: wanted.recipe_overrides, regionMasks, targetLayers: wanted.target_layers,
          recipeChannels: wanted.recipe_channels,
          baseChannelIdx: wanted.base_channel_idx, lutRgb: processor.img_processor.lut_rgb, pixelsPerMm: 10.0,
        });
      } catch (caught) {
        error = caught;
      }
      if (wanted.error) {
        expect([(error as Error)?.name, (error as Error)?.message]).toEqual(wanted.error);
        return;
      }
      if (error) throw error;
      const out: string[] = [];
      const mm = num(analysis.scale_factor);
      for (const field of FIELDS) {
        differences((analysis as unknown as Record<string, unknown>)[field], wanted.analysis[field], mm, field, out);
      }
      expect(out).toEqual([]);
    }, 120_000);
  }

  for (const wanted of reference.generate) {
    it(wanted.name, async () => {
      const from = reference.cases.find((c: { name: string }) => c.name === wanted.from_case);
      const path = `masks/${from.name}.npz`;
      const writer = await openFileWriter(path);
      writer.write(saveRecipeOverrideMasks(new Map((from.masks as string[]).map((rid) => [rid, masks.get(`${from.name}/${rid}`)!]))));
      await writer.close();
      const result = await generateFinalModel({
        lut_path: "luts/rybw4.npy", target_width_mm: 60, color_mode: "4-Color (RYBW)", modeling_mode: "vector",
        quantize_colors: 48, image_path: `svg/${from.svg}.svg`, spacer_thick: 1.2, structure_mode: "Double-sided",
        add_loop: false, loop_width: 4.0, loop_length: 8.0, loop_hole: 2.5, loop_pos: null,
        recipe_overrides: from.recipe_overrides, recipe_override_masks_path: path,
      });
      expect(result[3]).toBe(wanted.status);
      const summary = summarise3mf(await readFileBytes(result[0] as string));
      expect(threemfDifferences(summary, wanted.threemf, false)).toEqual([]);
    }, 300_000);
  }
});
