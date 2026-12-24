// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_solver_basics.py (core/material_color_solver.py, basic part, and
// core/material_lut_synthesis.py). The material archives are tests/fixtures/material_solver/materials, written to the
// user's library as "materials/".
//
// Pass criteria, fixed before the implementation was written (level E unless stated):
// - Integer results are equal: linear_to_srgb_uint8, predict_material_recipe_srgb, estimated_rgb (and its dtype
//   uint8), find_white_material_index, infer_material_archive_base_channel_idx, slot names and preview colours.
// - rgb_to_lab: the float32 bits from OpenCV are equal (its values feed colour decisions of the solver).
// - Single float64 operations with pow or exp (srgb_to_linear, linear_to_srgb_float, beer_lambert_layer): at most
//   2 ulp from the reference (JavaScript's Math.pow and Math.exp are not the same libm). Chained models
//   (forward_model, forward_batch_model, up to 30 layers): absolute difference at most 1e-14 (values are in [0, 1]).
// - Values read from files or JSON (E, k, C0, names, material_type) are equal.
// - Errors: the same Python error type and message.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type MaterialParams, beerLambertLayer, findWhiteMaterialIndex, forwardBatchModel, forwardModel, linearToSrgbFloat,
  linearToSrgbUint8, predictMaterialRecipeSrgb, rgbToLab, srgbToLinear,
} from "../src/core/material_color_solver";
import {
  buildMaterialPreviewColors, buildMaterialSlotNames, captureLockedMaterialRevisions, inferMaterialArchiveBaseChannelIdx,
  loadMaterialParams, loadMultipleMaterials, materialOutputNames, validateStageASolverParameters,
  verifyLockedMaterialRevisions, withIndependentBacking,
} from "../src/core/material_lut_synthesis";
import { nativeOpenCV } from "../src/core/native_reference";
import { changeUserFiles } from "../src/engine/user_files";
import { pyJsonLoads } from "../src/lib/python_json";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_solver/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;
const S = expected.solver;
const Y = expected.synthesis;

type Outcome = { value: unknown } | { error: [string, string] };

const ulps = (a: number, b: number): number => {
  if (Object.is(a, b) || a === b) return 0;
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.sign(a) !== Math.sign(b)) return Infinity;
  const view = new DataView(new ArrayBuffer(16));
  view.setFloat64(0, Math.abs(a));
  view.setFloat64(8, Math.abs(b));
  return Number(view.getBigUint64(0) > view.getBigUint64(8)
    ? view.getBigUint64(0) - view.getBigUint64(8) : view.getBigUint64(8) - view.getBigUint64(0));
};

function expectUlps(actual: ArrayLike<number>, reference: number[], max: number): void {
  expect(actual.length).toBe(reference.length);
  const bad = reference.map((value, i) => [i, ulps(actual[i]!, value)] as const).filter(([, d]) => d > max);
  expect(bad.slice(0, 5).map(([i]) => [i, actual[i], reference[i]])).toEqual([]);
}

function expectAbs(actual: ArrayLike<number>, reference: number[], max: number): void {
  expect(actual.length).toBe(reference.length);
  const bad = reference.map((value, i) => i).filter((i) => !(Math.abs(actual[i]! - reference[i]!) <= max));
  expect(bad.slice(0, 5).map((i) => [i, actual[i], reference[i]])).toEqual([]);
}

/** MaterialParams from the reference's params_json(). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function params(json: any): MaterialParams {
  return {
    name: json.name, directory_name: json.directory_name, E: Float64Array.from(json.E), k: Float64Array.from(json.k),
    C0_white: Float64Array.from(json.C0_white), estimated_rgb: Uint8Array.from(json.estimated_rgb),
    material_type: json.material_type,
  };
}

function paramsJson(p: MaterialParams): unknown {
  return {
    name: p.name, directory_name: p.directory_name, E: [...p.E], k: [...p.k], C0_white: [...p.C0_white],
    estimated_rgb: [...p.estimated_rgb],
    estimated_rgb_dtype: p.estimated_rgb instanceof Uint8Array ? "uint8" : "?", material_type: p.material_type,
    backing_only: p.backing_only, material_id: p.material_id, revision_id: p.revision_id, content_hash: p.content_hash,
  };
}

async function outcome(fn: () => unknown): Promise<Outcome> {
  try {
    return { value: await fn() };
  } catch (error) {
    const { name, message } = error as Error;
    return { error: [name.replace(/^Py/, ""), message] };
  }
}

const strip = ({ label: _l, name: _n, materials_dir: _m, names: _ns, payload_json: _p, selected: _s, slots: _sl,
  preview: _pr, ...rest }: Record<string, unknown>) => rest;

describe("material_color_solver basics", () => {
  const materials = (S.materials as unknown[]).map(params);
  const byName = new Map(materials.map((m) => [m.name, m]));
  for (const p of Object.values(S.palettes) as unknown[]) {
    const m = params(p);
    if (!byName.has(m.name)) byName.set(m.name, m);
  }

  it("srgb_to_linear", () => {
    expectUlps(srgbToLinear(Uint8Array.from({ length: 256 }, (_, i) => i)), S.srgb_to_linear, 2);
  });

  it("linear_to_srgb_float and linear_to_srgb_uint8", () => {
    expectUlps(linearToSrgbFloat(S.linear_inputs), S.linear_to_srgb_float, 2);
    expect([...linearToSrgbUint8(S.linear_inputs)]).toEqual(S.linear_to_srgb_uint8);
  });

  it("estimated colours of the generated materials", () => {
    expect(materials.map((m) => [...linearToSrgbUint8(m.E)])).toEqual(S.materials_estimated_rgb);
  });

  it("rgb_to_lab (float32 bits)", async () => {
    const cv = await nativeOpenCV();
    const lab = rgbToLab(cv, Uint8Array.from(S.lab_inputs));
    expect([...new Uint32Array(Float32Array.from(lab).buffer)]).toEqual(S.rgb_to_lab_float32_bits);
    expect([...lab]).toEqual(S.rgb_to_lab);
  });

  it("beer_lambert_layer", () => {
    for (const c of S.beer_lambert_layer) {
      const m = byName.get(c.material)!;
      expectUlps(beerLambertLayer(c.C_prev, m.E, m.k, c.t), c.value, 2);
    }
  });

  it("forward_model and predict_material_recipe_srgb", () => {
    for (const c of S.recipes) {
      expectAbs(forwardModel(c.recipe, materials, c.h), c.forward_white, 1e-14);
      expectAbs(forwardModel(c.recipe, materials, c.h, Float64Array.from(c.substrate)), c.forward_substrate, 1e-14);
      expect([...predictMaterialRecipeSrgb(c.recipe, materials, c.h)]).toEqual(c.predict_white);
      expect([...predictMaterialRecipeSrgb(c.recipe, materials, c.h, "black")]).toEqual(c.predict_black);
    }
  });

  it("predict_material_recipe_srgb with another substrate", async () => {
    expect(await outcome(() => predictMaterialRecipeSrgb([0], materials, 0.08, "grey")))
      .toEqual(S.predict_bad_substrate);
  });

  it("forward_batch_model", async () => {
    const recipes = { shape: [300, 7], data: Int32Array.from(S.batch_recipes) };
    expectAbs(forwardBatchModel(recipes, materials, 0.08), S.forward_batch, 1e-14);
    const sub = Float64Array.of(0.2, 0.5, 0.9);
    expectAbs(forwardBatchModel(recipes, materials, 0.04, sub), S.forward_batch_substrate, 1e-14);
    expect(forwardBatchModel({ shape: [0, 4], data: new Int32Array(0) }, materials, 0.08).length / 3)
      .toBe(S.forward_batch_empty_rows[0]);
    expect([...forwardBatchModel({ shape: [3, 0], data: new Int32Array(0) }, materials, 0.08, sub)])
      .toEqual(S.forward_batch_zero_layers);
    expect(await outcome(() => forwardBatchModel({ shape: [3], data: new Int32Array(3) }, materials, 0.08)))
      .toEqual(S.forward_batch_errors.one_dim);
    expect(await outcome(() => forwardBatchModel({ shape: [2, 2], data: new Int32Array(4) }, [], 0.08)))
      .toEqual(S.forward_batch_errors.no_materials);
  });

  it("find_white_material_index", () => {
    for (const c of S.find_white) {
      const palette = (c.names as string[]).map((name) => byName.get(name)!);
      const options = c.threshold === null ? {} : { maxLinearDistance: c.threshold as number };
      expect(findWhiteMaterialIndex(palette, options)).toBe(c.value);
    }
  });
});

function fixtureFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? fixtureFiles(path) : [path];
  });
}

describe("material_lut_synthesis", () => {
  beforeAll(async () => {
    const root = join(fixtures, "materials");
    await changeUserFiles(async (changes) => {
      for (const file of fixtureFiles(root)) {
        await changes.write(`materials/${relative(root, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)));
      }
    });
  });

  it("validate_stage_a_solver_parameters", async () => {
    for (const c of Y.validate) {
      const payload = pyJsonLoads(c.payload_json);
      const result = await outcome(() =>
        validateStageASolverParameters(payload, { materialLabel: c.label }).map((vector) => [...vector]));
      expect([c.label, result]).toEqual([c.label, strip(c)]);
    }
    for (const c of Y.validate_label) {
      expect(await outcome(() => validateStageASolverParameters(null, { materialLabel: c.label }))).toEqual(strip(c));
    }
  });

  it("load_material_params", async () => {
    for (const c of Y.load_material_params) {
      const options = c.materials_dir === null ? {} : { materialsDir: c.materials_dir as string };
      const result = await outcome(async () => paramsJson(await loadMaterialParams(c.name, options)));
      expect([c.name, c.materials_dir, result]).toEqual([c.name, c.materials_dir, strip(c)]);
    }
  });

  it("load_multiple_materials, slot names and preview colours", async () => {
    for (const c of Y.load_multiple_materials) {
      const result = await outcome(async () => (await loadMultipleMaterials(c.names)).map(paramsJson));
      expect([c.names, result]).toEqual([c.names, strip(c)]);
    }
    const loaded = await loadMultipleMaterials(["PLA White", "PLA Red", "Brand/PLA Blue"]);
    expect(buildMaterialSlotNames(loaded)).toEqual(Y.slot_names);
    expect(buildMaterialPreviewColors(loaded)).toEqual(Y.preview_colors);
  });

  it("slot order, independent backing and locked revisions", async () => {
    const { output_names: names, backing_only: backings, locked, verify } = Y.slots;
    for (const [selected, backing, value] of names) expect(materialOutputNames(selected, backing)).toEqual(value);
    const palette = await loadMultipleMaterials(["PLA White", "PLA Red", "custom params"]);
    for (const [backing, flags] of backings) {
      expect(withIndependentBacking(palette, backing).map((material) => material.backing_only)).toEqual(flags);
    }
    expect(palette.some((material) => material.backing_only)).toBe(false);
    expect(captureLockedMaterialRevisions(palette)).toEqual(locked);
    for (const c of verify) expect(verifyLockedMaterialRevisions(c.locked, palette)).toBe(c.expected);
  });

  it("infer_material_archive_base_channel_idx", async () => {
    for (const c of Y.infer_base_channel) {
      const result = await outcome(() => inferMaterialArchiveBaseChannelIdx(c.selected, c.slots, c.preview));
      expect([c.selected, c.slots, c.preview, result]).toEqual([c.selected, c.slots, c.preview, strip(c)]);
    }
    // Upstream also looks up integer keys; a Map with a number key is the closest Web value.
    expect(inferMaterialArchiveBaseChannelIdx(["x", "y"], [], new Map<unknown, unknown>([[1, [245, 245, 245]], ["0", [10, 10, 10]]])))
      .toBe(Y.infer_base_channel_int_keys);
  });
});
