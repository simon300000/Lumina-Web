// SPDX-License-Identifier: AGPL-3.0-only
//
// The dynamic-material projection of replacement records in VectorProcessor.analyzeSvg
// (web/src/core/vector_engine/processor.ts, replacements.ts projectDynamicReplacementTargets) against
// core/vector_engine.py (analyze_svg :5093-5145, _project_dynamic_replacement_targets). Rules fixed on 2026-12-05,
// before the reference was generated and before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_dynamic_replacement/cases.json (tools/oracle/gen_vector_dynamic_replacement.py).
// The Web builds the dynamic MaterialVectorMatcher as vector_material_dynamic.test.ts does, analyses
// basic_shapes.svg at 60 mm with the case's records, and compares; the 3MF case runs generateFinalModel with the
// materials written to the user's library as "materials/".
//
//   E: the error type and message, if any; every integer, string, boolean and array value (matched_shapes'
//      recipes, colours, match colours and keys, slot names, preview colours, the matcher's lut_rgb and ref_stacks);
//      the keys and their order of every dict; the 3MF rules of vector_branch.test.ts.
//   N: floats (ΔE00 values and the other floats of the dynamic metadata) within 1e-12, absolute or relative;
//      geometries within the limits of tests/fixtures/tolerances.json.
//   Not compared: dict values whose key ends in _s, _ms or _seconds (times).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateFinalModel } from "../../src/core/converter.ts";
import type { MaterialParams } from "../../src/core/material_color_solver.ts";
import { type NativeSvgModule, loadNativeModule } from "../../src/core/native_svg_adapter.ts";
import "../../src/core/pipeline/vector_branch.ts";
import { VectorProcessor } from "../../src/core/vector_engine/processor.ts";
import { MaterialVectorMatcher } from "../../src/core/vector_matchers.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { changeUserFiles } from "../../src/engine/user_files.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";
import { disposeSvgCore } from "../../src/wasm/svg_core.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";
import { num } from "./legacy_svg_compare.ts";
import { summarise3mf, threemfDifferences } from "./vector_3mf_summary.ts";
import { differences } from "./vector_analysis_compare.ts";

type Json = any;
const fixtures = fileURLToPath(new URL("../../../tests/fixtures/", import.meta.url));
const reference = JSON.parse(readFileSync(join(fixtures, "vector_dynamic_replacement/cases.json"), "utf8"));
// The matcher settings of gen_vector_material_dynamic.py, which the generator imports.
const settings = JSON.parse(readFileSync(join(fixtures, "vector_material_dynamic/cases.json"), "utf8")).inputs;
const matcherReference = JSON.parse(readFileSync(join(fixtures, "vector_matchers/expected.json"), "utf8"));
const { dynamic } = settings;
const { pipeline } = reference.inputs;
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
  materials, layerCount: 5, layerHeightMm: settings.layer_height_mm, substrate: "white", slotNames, previewColors,
  colorConf, gridResolution: 64, dynamicLayerCountEnabled: true, dynamicMinLayerCount: dynamic.min,
  dynamicMaxLayerCount: dynamic.max, dynamicDeltaE00Tolerance: dynamic.tolerance, backingMaterialIndex: 0,
});

async function analyse(records: unknown) {
  const processor = VectorProcessor.fromImgProcessor(await newMatcher(), "Material Archive");
  processor.layer_height_mm = settings.layer_height_mm;
  const svg = new Uint8Array(readFileSync(join(fixtures, "common/svg/basic_shapes.svg")));
  return { processor, analysis: await processor.analyzeSvg(svg, 60, records, { native, cv }) };
}

const fieldDifferences = (analysis: Json, wanted: Json, out: string[]) => {
  for (const field of FIELDS) compare(analysis[field], wanted[field], field, out, num(analysis.scale_factor));
};


describe("vector dynamic replacement projection", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: Json) => c.name)).toEqual(["by_source", "by_matched", "source_wins", "no_match"]);
    expect(reference.generate.map((c: Json) => c.name)).toEqual(["3mf_by_source"]);
  });

  for (const wanted of reference.cases) {
    it(wanted.name, async () => {
      let result: Awaited<ReturnType<typeof analyse>> | null = null;
      let error: unknown = null;
      try {
        result = await analyse(wanted.replacements);
      } catch (caught) {
        error = caught;
      }
      if (wanted.error) {
        expect([(error as Error)?.name, (error as Error)?.message]).toEqual(wanted.error);
        return;
      }
      if (error) throw error;
      const { processor, analysis } = result!;
      const out: string[] = [];
      fieldDifferences(analysis, wanted.analysis, out);
      const matcher = processor.img_processor as unknown as MaterialVectorMatcher;
      if (JSON.stringify(tableValue(matcher.lut_rgb as Json)) !== JSON.stringify(encodedArray(wanted.matcher.lut_rgb))) out.push("lut_rgb differs");
      if (JSON.stringify(tableValue(matcher.ref_stacks as Json)) !== JSON.stringify(encodedArray(wanted.matcher.ref_stacks))) out.push("ref_stacks differs");
      expect(out).toEqual([]);
    }, 300_000);
  }

  for (const wanted of reference.generate) {
    it(wanted.name, async () => {
      const result = await generateFinalModel({
        lut_path: "", target_width_mm: 60, color_mode: "4-Color (RYBW)", modeling_mode: "vector", quantize_colors: 48,
        image_path: "svg/basic_shapes.svg", spacer_thick: 1.2, structure_mode: "Double-sided", add_loop: false,
        loop_width: 4.0, loop_length: 8.0, loop_hole: 2.5, loop_pos: null, replacement_regions: wanted.replacement_regions,
        ...pipeline,
      } as Json);
      if (wanted.error) throw new Error("the reference has an error: " + JSON.stringify(wanted.error));
      expect(result[3]).toBe(wanted.status);
      const summary = summarise3mf(await readFileBytes(result[0] as string));
      expect(threemfDifferences(summary, wanted.threemf, false)).toEqual([]);
    }, 300_000);
  }
});
