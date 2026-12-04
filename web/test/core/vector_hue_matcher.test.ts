// SPDX-License-Identifier: AGPL-3.0-only
//
// The hue-aware matcher of VectorProcessor.analyzeSvg (web/src/core/vector_engine/processor.ts matchLutIndexForRgb,
// hue_weight > 0) and a LUT without a KDTree, against core/vector_engine.py _match_lut_index_for_rgb :6888-6927.
// Rules fixed on 2026-12-05, before the reference was generated and before the implementation. Do not loosen them
// to make a test pass.
//
// Reference: tests/fixtures/vector_hue_matcher/cases.json (tools/oracle/gen_vector_hue_matcher.py). The Web builds
// the rybw4 LUT matcher of vector_analysis.test.ts with a HueAwareColorMatcher of the case's hue_weight and
// chroma_gate (as LuminaImageProcessor._init_hue_matcher does), and analyses the SVG at 60 mm.
//
// Function cases: the rules of vector_analysis.test.ts (E: outcome, error type and message, every non-float value,
// recipes, lut_idx, matched_rgb; N: floats 1e-12, geometries by tests/fixtures/tolerances.json). kdtree_none:
// the error type and message. At least one case must have a lut_idx that differs from plain_lut_idx (otherwise the
// reference does not exercise the hue matcher).
// 3MF case: generateFinalModel with hue_weight 0.5 and chroma_gate 15; the 3MF rules of vector_branch.test.ts.
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HueAwareColorMatcher } from "../../src/core/color_matching_hue_aware.ts";
import { generateFinalModel } from "../../src/core/converter.ts";
import { type NativeSvgModule, loadNativeModule } from "../../src/core/native_svg_adapter.ts";
import "../../src/core/pipeline/vector_branch.ts";
import { initLegacySvg } from "../../src/core/vector_engine/legacy_entry.ts";
import { VectorProcessor, clearParseClipCache } from "../../src/core/vector_engine/processor.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";
import { disposeSvgCore } from "../../src/wasm/svg_core.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";
import { num } from "./legacy_svg_compare.ts";
import { summarise3mf, threemfDifferences } from "./vector_3mf_summary.ts";
import { differences, rybw4Lut } from "./vector_analysis_compare.ts";

type Json = any;
const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_hue_matcher/cases.json", fixtures), "utf8"));
const svgPath = (name: string) => new URL(`common/svg/${name}.svg`, fixtures);

let cv: OpenCV;
let native: NativeSvgModule;
beforeAll(async () => {
  await initGeos();
  cv = await loadOpenCV();
  native = await loadNativeModule(1);
  await initLegacySvg();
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

function matcher(hueWeight: number, chromaGate: number, noKdtree: boolean) {
  const lut = rybw4Lut(cv);
  if (hueWeight > 0) {
    lut.hue_matcher = new HueAwareColorMatcher(cv, lut.lut_rgb.data as ArrayLike<number>, lut.lut_lab!,
      { hueWeight, chromaGate });
  }
  if (noKdtree) lut.kdtree = null;
  return lut;
}

describe("vector hue-aware matcher", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: Json) => c.name)).toEqual(["hue050/basic_shapes", "hue050/occlusion",
      "hue050/gradient", "hue050/strokes", "hue100/gradient", "hue050_gate0/gradient", "kdtree_none"]);
    const changed = reference.cases.filter((c: Json) => c.analysis && JSON.stringify(c.plain_lut_idx) !==
      JSON.stringify(c.analysis.matched_shapes.map((s: Json) => new Map(s.dict).get("lut_idx"))));
    expect(changed.length).toBeGreaterThan(0);
  });

  for (const wanted of reference.cases) {
    it(wanted.name, async () => {
      clearParseClipCache();
      const processor = VectorProcessor.fromImgProcessor(
        matcher(wanted.hue_weight, wanted.chroma_gate, wanted.name === "kdtree_none"), reference.inputs.color_mode);
      processor.layer_height_mm = reference.inputs.layer_height_mm;
      const svg = new Uint8Array(readFileSync(svgPath(wanted.svg)));
      let analysis: Json = null;
      let error: unknown = null;
      try {
        analysis = await processor.analyzeSvg(svg, reference.inputs.target_width_mm, null, { native, cv });
      } catch (caught) {
        error = caught;
      }
      if (wanted.error) {
        expect([(error as Error)?.constructor.name, (error as Error)?.message]).toEqual(wanted.error);
        return;
      }
      if (error) throw error;
      const mm = num(wanted.analysis.scale_factor);
      const out: string[] = [];
      for (const [field, value] of Object.entries(wanted.analysis)) differences(analysis[field], value, mm, field, out);
      differences(processor.parse_warnings, wanted.parse_warnings, mm, "parse_warnings", out);
      differences(processor.color_mode, wanted.color_mode_after, mm, "color_mode", out);
      expect(out).toEqual([]);
    }, 120_000);
  }

  for (const wanted of reference.generate) {
    it(wanted.name, async () => {
      if (wanted.error) throw new Error("the reference has an error: " + JSON.stringify(wanted.error));
      const result = await generateFinalModel({
        lut_path: "luts/rybw4.npy", target_width_mm: 60, color_mode: reference.inputs.color_mode,
        modeling_mode: "vector", quantize_colors: 48, image_path: `svg/${wanted.svg}.svg`, spacer_thick: 1.2,
        structure_mode: "Double-sided", add_loop: false, loop_width: 4.0, loop_length: 8.0, loop_hole: 2.5,
        loop_pos: null, hue_weight: wanted.hue_weight, chroma_gate: wanted.chroma_gate,
      } as Json);
      expect(result[3]).toBe(wanted.status);
      const summary = summarise3mf(await readFileBytes(result[0] as string));
      expect(threemfDifferences(summary, wanted.threemf, wanted.svg === "gradient" /* drawn by the legacy parser */)).toEqual([]);
    }, 300_000);
  }
});
