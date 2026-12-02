// SPDX-License-Identifier: AGPL-3.0-only
//
// The dynamic layer count of MaterialVectorMatcher (web/src/core/vector_matchers.ts, _solve_dynamic_for_coverage),
// the prefer_cached_material_state branch of applyMatchedRgbOverridesToAnalysis, and the SVG preview and 3MF with
// material_dynamic_layer_count_enabled, against core/vector_matchers.py, core/vector_engine.py and
// core/pipeline/vector_branch.py. Rules fixed on 2026-12-02, before the reference was generated and before the
// implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_material_dynamic/{cases.json,arrays.npz}
// (tools/oracle/gen_vector_material_dynamic.py). The Web builds MaterialVectorMatcher.fromMaterials with the same
// materials (tests/fixtures/vector_matchers/expected.json) and dynamic settings, or, for the pipeline cases, writes
// the archives of tests/fixtures/material_solver/materials to the user's library as "materials/" and runs
// generatePreviewCached / generateFinalModel with the same parameters.
//
//   E: the error type and message, if any; every integer, string, boolean and array value (lut_rgb, ref_stacks,
//      exact rows, recipes, matched colours, the return value and metrics, slot names, the preview arrays, the 3MF
//      rules of vector_branch.test.ts); the keys and their order of every dict.
//   N: floats (ΔE00 values, weighted means of the benefit curve, mean/max ΔE of material_solver_info) within 1e-12,
//      absolute or relative (closeNumber), as material-dynamic's accepted ulp differences of ΔE00 need;
//      geometries within the limits of tests/fixtures/tolerances.json, as in vector_analysis.test.ts.
//   Not compared: dict values whose key ends in _s, _ms or _seconds (times).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateFinalModel, generatePreviewCached } from "../../src/core/converter.ts";
import type { MaterialParams } from "../../src/core/material_color_solver.ts";
import { type NativeSvgModule, loadNativeModule } from "../../src/core/native_svg_adapter.ts";
import "../../src/core/pipeline/vector_branch.ts";
import { buildPreviewCache } from "../../src/core/vector_engine/preview_cache.ts";
import { applyMatchedRgbOverridesToAnalysis } from "../../src/core/vector_engine/matched_rgb_overrides.ts";
import { VectorProcessor } from "../../src/core/vector_engine/processor.ts";
import { MaterialVectorMatcher } from "../../src/core/vector_matchers.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { changeUserFiles } from "../../src/engine/user_files.ts";
import { type NpyArray, loadNpz, saveNpy } from "../../src/lib/npy.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";
import { disposeSvgCore } from "../../src/wasm/svg_core.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";
import { num } from "./legacy_svg_compare.ts";
import { summarise3mf, threemfDifferences } from "./vector_3mf_summary.ts";
import { differences } from "./vector_analysis_compare.ts";

type Json = any;
const fixtures = fileURLToPath(new URL("../../../tests/fixtures/", import.meta.url));
const reference = JSON.parse(readFileSync(join(fixtures, "vector_material_dynamic/cases.json"), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(join(fixtures, "vector_material_dynamic/arrays.npz"))));
const matcherReference = JSON.parse(readFileSync(join(fixtures, "vector_matchers/expected.json"), "utf8"));
const { dynamic, pipeline } = reference.inputs;
const FIELDS = ["matched_shapes", "slot_names", "preview_colors", "num_layers", "num_channels",
  "material_dynamic_layer_info", "material_solver_info"];
const materials: MaterialParams[] = matcherReference.materials.map((m: Json) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb), material_type: m.material_type,
}));
const slotNames = materials.map((m) => m.name);
const previewColors = Object.fromEntries(materials.map((m, i) => [i, [...m.estimated_rgb, 255]]));
const colorConf = { name: "Material", slots: slotNames, preview: previewColors, map: Object.fromEntries(slotNames.map((n, i) => [n, i])) };
const TIME_KEY = /_(s|ms|seconds)$/;

/** The rules' "not compared" times, removed from an encoded reference value. */
function withoutTimesWanted(value: Json): Json {
  if (Array.isArray(value)) return value.map(withoutTimesWanted);
  if (value === null || typeof value !== "object") return value;
  if ("dict" in value) {
    return { dict: (value.dict as [unknown, Json][]).filter(([k]) => !TIME_KEY.test(String(k)))
      .map(([k, v]) => [k, withoutTimesWanted(v)]) };
  }
  if ("tuple" in value) return { tuple: value.tuple.map(withoutTimesWanted) };
  return value;
}
/** The same for a Web value. */
function withoutTimes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimes);
  if (value instanceof Map) return new Map([...value].filter(([k]) => !TIME_KEY.test(String(k))).map(([k, v]) => [k, withoutTimes(v)]));
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value) || "geometryType" in (value as object)) return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k]) => !TIME_KEY.test(k))
    .map(([k, v]) => [k, withoutTimes(v)]));
}
const compare = (actual: unknown, wanted: Json, path: string, out: string[], mm = 1) =>
  differences(withoutTimes(actual), withoutTimesWanted(wanted), mm, path, out);

const encodedArray = (encoded: Json) => ({
  shape: encoded.shape, dtype: ({ "|u1": "uint8", "<i4": "int32" } as Record<string, string>)[encoded.ndarray] ?? encoded.ndarray,
  data: encoded.data,
});
const tableValue = (array: { shape: number[]; dtype: string; data: ArrayLike<number> }) =>
  ({ shape: array.shape, dtype: array.dtype, data: Array.from(array.data) });

function snapshotDifferences(m: MaterialVectorMatcher, wanted: Json, path: string, out: string[]): void {
  if (m.layer_count !== wanted.layer_count) out.push(`${path}.layer_count: ${m.layer_count}, expected ${wanted.layer_count}`);
  if (JSON.stringify(tableValue(m.lut_rgb as Json)) !== JSON.stringify(encodedArray(wanted.lut_rgb))) out.push(`${path}.lut_rgb differs`);
  if (JSON.stringify(tableValue(m.ref_stacks as Json)) !== JSON.stringify(encodedArray(wanted.ref_stacks))) out.push(`${path}.ref_stacks differs`);
  for (const [rgb, index] of wanted.exact_rows) {
    if (m.exact_lut_index_for_rgb(rgb) !== index) out.push(`${path}.exact ${rgb}: ${m.exact_lut_index_for_rgb(rgb)}, expected ${index}`);
  }
  compare(m.dynamic_layer_info, wanted.dynamic_layer_info, `${path}.dynamic_layer_info`, out);
  compare(m.material_solver_info, wanted.material_solver_info, `${path}.material_solver_info`, out);
  for (const [rgb, metadata] of wanted.metadata) compare(m.dynamic_metadata_for_fill(rgb), metadata, `${path}.metadata ${rgb}`, out);
}

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

let cv: OpenCV;
let native: NativeSvgModule;
beforeAll(async () => {
  await initGeos();
  cv = await loadOpenCV();
  native = await loadNativeModule(1);
  installMachineRegistry();
  const root = join(fixtures, "material_solver/materials");
  await changeUserFiles(async (changes) => {
    for (const file of files(root)) {
      await changes.write(`materials/${relative(root, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)));
    }
  });
  const writer = await openFileWriter("svg/basic_shapes.svg");
  writer.write(new Uint8Array(readFileSync(join(fixtures, "common/svg/basic_shapes.svg"))));
  await writer.close();
});
afterAll(() => disposeSvgCore());

const newMatcher = () => MaterialVectorMatcher.fromMaterials(cv, {
  materials, layerCount: 5, layerHeightMm: reference.inputs.layer_height_mm, substrate: "white", slotNames, previewColors,
  colorConf, gridResolution: 64, dynamicLayerCountEnabled: true, dynamicMinLayerCount: dynamic.min,
  dynamicMaxLayerCount: dynamic.max, dynamicDeltaE00Tolerance: dynamic.tolerance, backingMaterialIndex: 0,
});

async function analyse() {
  const processor = VectorProcessor.fromImgProcessor(await newMatcher(), "Material Archive");
  processor.layer_height_mm = reference.inputs.layer_height_mm;
  const svg = new Uint8Array(readFileSync(join(fixtures, "common/svg/basic_shapes.svg")));
  return { processor, analysis: await processor.analyzeSvg(svg, 60, null, { native, cv }) };
}

const fieldDifferences = (analysis: Json, wanted: Json, out: string[]) => {
  for (const field of FIELDS) compare(analysis[field], wanted[field], field, out, num(analysis.scale_factor));
};

describe("vector material dynamic", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: Json) => c.name)).toEqual([
      "solve_for_fills", "dynamic_analysis", "prefer_cached_region", "lut_region", "prefer_cached_custom_recipe",
    ]);
    expect(reference.pipeline.map((c: Json) => c.name)).toEqual(["preview_dynamic", "3mf_dynamic", "3mf_dynamic_region_required"]);
    expect(reference.cases.concat(reference.pipeline).filter((c: Json) => c.error)).toEqual([]);
  });

  const cases = new Map<string, Json>(reference.cases.map((c: Json) => [c.name, c]));

  it("solve_for_fills", async () => {
    const wanted = cases.get("solve_for_fills");
    const matcher = await newMatcher();
    const out: string[] = [];
    for (const [i, step] of wanted.steps.entries()) {
      await matcher.solve_for_fills(step.fills);
      snapshotDifferences(matcher, step.snapshot, `step${i}`, out);
    }
    expect(out).toEqual([]);
  }, 300_000);

  it("dynamic_analysis", async () => {
    const wanted = cases.get("dynamic_analysis");
    const { processor, analysis } = await analyse();
    const out: string[] = [];
    fieldDifferences(analysis, wanted.analysis, out);
    snapshotDifferences(processor.img_processor as unknown as MaterialVectorMatcher, wanted.matcher, "matcher", out);
    expect(out).toEqual([]);
  }, 300_000);

  for (const [name, prefer] of [["prefer_cached_region", true], ["lut_region", false], ["prefer_cached_custom_recipe", true]] as const) {
    it(name, async () => {
      const wanted = cases.get(name);
      const { processor, analysis } = await analyse();
      // The generator edits the arrays of build_preview_cache; the Web's cache of the same analysis must match the
      // unedited parts, so check the mask first and then apply the reference's edited arrays.
      const cache = buildPreviewCache(cv, analysis);
      expect(Array.from(cache.mask_solid.data as ArrayLike<number>)).toEqual(Array.from((arrays.get(wanted.inputs.mask_solid) as NpyArray).data as Uint8Array));
      const input = (key: string) => arrays.get(wanted.inputs[key]) as NpyArray;
      const result = applyMatchedRgbOverridesToAnalysis(cv, analysis, {
        matchedRgb: input("matched_rgb"), heightIdentityRgb: input("height_identity_rgb"),
        materialMatrix: input("material_matrix"), maskSolid: input("mask_solid"), imgProcessor: processor.img_processor,
        pixelsPerMm: 10.0, preferCachedMaterialState: prefer,
      });
      expect(result).toBe(wanted.result);
      const out: string[] = [];
      compare(analysis.matched_rgb_override_metrics, wanted.metrics, "metrics", out);
      fieldDifferences(analysis, wanted.analysis, out);
      expect(out).toEqual([]);
    }, 300_000);
  }

  const pipelineCases = new Map<string, Json>(reference.pipeline.map((c: Json) => [c.name, c]));
  const common = {
    lut_path: "", target_width_mm: 60, color_mode: "4-Color (RYBW)", modeling_mode: "vector", quantize_colors: 48,
    image_path: "svg/basic_shapes.svg", ...pipeline,
  };

  it("preview_dynamic", async () => {
    const wanted = pipelineCases.get("preview_dynamic");
    const [, cache, status] = await generatePreviewCached(common as Json);
    expect(status).toBe(wanted.status);
    const values = cache as Record<string, Json>;
    const out: string[] = [];
    for (const [key, value] of Object.entries(wanted.cache as Record<string, Json>)) {
      // preview_colors is a Map (int and str keys, as the dict upstream).
      compare(values[key], value, `cache.${key}`, out);
    }
    for (const [key, ref] of Object.entries(wanted.arrays as Record<string, string>)) {
      const expected = (arrays.get(ref) as NpyArray).data as ArrayLike<number>;
      if (JSON.stringify(Array.from(values[key].data as ArrayLike<number>)) !== JSON.stringify(Array.from(expected))) {
        out.push(`cache.${key} differs`);
      }
    }
    expect(out).toEqual([]);
  }, 300_000);

  for (const name of ["3mf_dynamic", "3mf_dynamic_region_required"]) {
    it(name, async () => {
      const wanted = pipelineCases.get(name);
      const extra: Record<string, unknown> = {};
      if (wanted.inputs) {
        for (const [key, ref] of Object.entries(wanted.inputs as Record<string, string>)) {
          const path = `cache/dynamic_${key}.npy`;
          const writer = await openFileWriter(path);
          writer.write(saveNpy(arrays.get(ref) as NpyArray));
          await writer.close();
          extra[`${key}_path`] = path;
        }
        extra.reuse_preview_analysis = "required";
      }
      const result = await generateFinalModel({
        ...common, spacer_thick: 1.2, structure_mode: "Double-sided", add_loop: false, loop_width: 4.0, loop_length: 8.0,
        loop_hole: 2.5, loop_pos: null, ...extra,
      } as Json);
      expect(result[3]).toBe(wanted.status);
      const summary = summarise3mf(await readFileBytes(result[0] as string));
      expect(threemfDifferences(summary, wanted.threemf, false)).toEqual([]);
    }, 300_000);
  }
});
