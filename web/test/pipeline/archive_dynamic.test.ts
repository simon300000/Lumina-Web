// SPDX-License-Identifier: AGPL-3.0-only
// Tests of the material-archive branch with dynamic layer counts against upstream ec3df716
// (tools/oracle/gen_rasterpipe_archive_dynamic.py, tests/fixtures/rasterpipe/archive_dynamic):
// - P03 runMaterialArchiveBranch (through run) with material_dynamic_layer_count_enabled: pixel art, a
//   high-fidelity photo (tolerance 0, min == max), partial alpha without cleanup, a fully transparent image;
//   solve errors recorded in material_dynamic_layer_error; replayed preview replacements (matched, quantized and an
//   invalid target); reuse of a dynamic preview analysis (accepted; rejected for a wrong layer count, an int64
//   matrix and a missing path).
// - S03 applyDynamicMaterialArchiveColorReplacements directly (with an unknown source and invalid targets, no
//   replacements, only invalid targets, and the DynamicMaterialCandidateError cases).
// - S03 run with dynamic replacements (also without a target map: a recorded error) and dynamic recipe overrides
//   (consistent ones, a virtual material, a region without a mask, and the DynamicMaterialCandidateError cases).
// Rules (level E, no tolerance), fixed before the Web results were seen:
// - Every key in the ctx afterwards, in upstream's order, and every value that upstream changed: arrays with
//   their shape, dtype (a bool mask is 0/1 bytes here) and every element; numbers and strings exactly.
// - Arrays that are one object upstream are one object here, and different objects are different; results of
//   the direct call that are the input arrays upstream are the input arrays here.
// - Not compared: elapsed times (elapsed_seconds wherever it appears, also in original_material_solver_info and
//   merged solver infos, and the values of _preview_timings and _hifi_timings).
// - material_dynamic_layer_error.exception (the exception object) is compared by its type name only.
// - Errors that upstream raises are compared by type name and message.
// - S03 run inputs: the generator stored the input arrays of a case without copying them, so an array that upstream
//   changed in place (matched_rgb and material_matrix of recipe overrides) holds its state after the run in
//   arrays.npz. The inputs are therefore the arrays of the P03 case they were copied from (s03_run_ctx), and a stored
//   input that differs from them is compared with the Web array after the run (it is the same object upstream).
//   Inputs that are not copies of the P03 case (the five-layer matrix) are used as stored. This rule was added
//   after the first Web run of override_virtual (its height_identity_rgb, the copy before the overrides, did not
//   match the stored matched_rgb input).
// - The materials are the synthetic ones of tests/fixtures/material_cache. Recipe override masks, a pickle
//   upstream, are stored in converterapi's npz format (saveRecipeOverrideMasks).
// No known differences. Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { MaterialParams } from "../../src/core/material_color_solver.ts";
import { run as runP03 } from "../../src/core/pipeline/p03_core_processing.ts";
import {
  applyDynamicMaterialArchiveColorReplacements, colorReplacementJobs, normalizeColorReplacementsInput,
  run as runS03,
} from "../../src/core/pipeline/s03_color_replacement.ts";
import { saveRecipeOverrideMasks } from "../../src/core/recipe_override_masks.ts";
import { writeFile } from "../../src/engine/storage.ts";
import { loadNpz, type NpyArray, saveNpy } from "../../src/lib/npy.ts";
import { initImageCodec } from "../../src/lib/pillow_open.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const read = (name: string) => new Uint8Array(readFileSync(new URL(name, fixtures)));
const reference = JSON.parse(readFileSync(new URL("rasterpipe/archive_dynamic/cases.json", fixtures), "utf8"));
const npz = loadNpz(read("rasterpipe/archive_dynamic/arrays.npz"));
const materialsJson = JSON.parse(readFileSync(new URL("material_cache/expected.json", fixtures), "utf8")).materials;
const ALL: MaterialParams[] = materialsJson.map((m: any) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb),
  material_type: m.material_type,
}));
const cv = await loadOpenCV();
await initImageCodec();

const TIMINGS = new Set(["_preview_timings", "_hifi_timings"]);

/** A reference array as { dtype, shape, data }. */
function refArray(entry: { array: string; dtype: string; shape: number[] }) {
  const array = npz.get(entry.array) as any;
  expect([array.dtype, array.shape]).toEqual([entry.dtype, entry.shape]);
  return array as { dtype: string; shape: number[]; data: any };
}

/** A reference array in the ctx form: uint8/bool images as ImageArrays, other arrays as { dtype, shape, data }. */
function ctxArray(entry: { array: string; dtype: string; shape: number[] }) {
  const array = refArray(entry);
  if (array.dtype !== "uint8" && array.dtype !== "bool") return array;
  const [height, width, channels = 1] = array.shape;
  return { data: array.data.slice(), height, width, channels };
}

/** An array of the Web result as [dtype, shape, data]; ImageArrays are uint8 (bool for masks). */
function webArray(value: any, bool: boolean): [string, number[], number[]] {
  if (typeof value?.dtype === "string") return [value.dtype, value.shape, Array.from(value.data, Number)];
  expect(value.data).toBeInstanceOf(Uint8Array);
  const shape = value.channels === 1 && bool ? [value.height, value.width] : [value.height, value.width, value.channels];
  if (bool) expect(value.data.every((v: number) => v === 0 || v === 1)).toBe(true);
  return [bool ? "bool" : "uint8", shape, Array.from(value.data)];
}

const isRef = (value: any) => value !== null && typeof value === "object" && typeof value.array === "string";
const isExceptionRef = (value: any) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 &&
  typeof value.exception === "string";

/** Compares a value; `path` names it in failures. */
function compareValue(web: any, expected: any, path: string): void {
  if (isRef(expected)) {
    const array = refArray(expected);
    const [dtype, shape, data] = webArray(web, expected.dtype === "bool");
    expect([dtype, shape], path).toEqual([array.dtype, array.shape]);
    const want = Array.from(array.data, Number);
    const firstDiff = data.findIndex((v, i) => v !== want[i]);
    expect(firstDiff, `${path}: first differing element (${data.slice(firstDiff, firstDiff + 6)} vs ${want.slice(firstDiff, firstDiff + 6)})`).toBe(-1);
    return;
  }
  if (path.endsWith(".exception") && isExceptionRef(expected)) {
    expect(web, path).toBeInstanceOf(Error);
    expect(web.constructor.name, path).toBe(expected.exception);
    return;
  }
  if (expected !== null && typeof expected === "object" && !Array.isArray(expected)) {
    expect(web !== null && typeof web === "object", path).toBe(true);
    const webKeys = Object.keys(web);
    expect(webKeys, `${path} keys`).toEqual(Object.keys(expected));
    for (const key of webKeys) if (key !== "elapsed_seconds") compareValue(web[key], expected[key], `${path}.${key}`);
    return;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(web), path).toBe(true);
    expect(web.length, path).toBe(expected.length);
    expected.forEach((item, i) => compareValue(web[i], item, `${path}[${i}]`));
    return;
  }
  expect(web, path).toEqual(expected);
}

/** Keys and changed values of a ctx, and which top-level arrays are the same object. */
function compareCtx(ctx: Record<string, any>, expected: { keys: string[]; changed: Record<string, any> }): void {
  expect(Object.keys(ctx)).toEqual(expected.keys);
  for (const [key, value] of Object.entries(expected.changed)) {
    if (TIMINGS.has(key)) {
      expect(Object.keys(ctx[key])).toEqual(Object.keys(value as object));
      continue;
    }
    compareValue(ctx[key], value, key);
  }
  const arrays = Object.entries(expected.changed).filter(([, v]) => isRef(v)) as [string, any][];
  for (const [a, ra] of arrays) {
    for (const [b, rb] of arrays) {
      expect(ctx[a].data === ctx[b].data, `${a} and ${b} are one array`).toBe(ra.array === rb.array);
    }
  }
}

const p03Case = (name: string) => reference.p03.find((x: any) => x.name === name);

/** The upstream ctx of a P03 case: the spec without "materials", a stored image, _material_params, the paths. */
async function p03Ctx(c: any): Promise<Record<string, any>> {
  const { materials, ...rest } = c.input;
  const ctx: Record<string, any> = structuredClone(rest);
  ctx.image_path = await writeFile(read(rest.image_path), rest.image_path.slice(rest.image_path.lastIndexOf(".")));
  ctx._material_params = materials.map((i: number) => ALL[i]);
  for (const [key, entry] of Object.entries(c.paths) as [string, any][]) {
    ctx[`${key}_path`] = await writeFile(saveNpy(refArray(entry) as any), ".npy");
  }
  return ctx;
}

describe("P03 material-archive branch, dynamic layer counts", () => {
  test.each(reference.p03.map((c: any) => [c.name, c]) as [string, any][])("%s", { timeout: 300_000 }, async (_name, c: any) => {
    const ctx = await p03Ctx(c);
    expect(await runP03(ctx, { cv })).toBe(ctx);
    compareCtx(ctx, c);
  });
});

describe("S03 applyDynamicMaterialArchiveColorReplacements", () => {
  test.each(reference.s03_direct.map((c: any) => [c.name, c]) as [string, any][])("%s", { timeout: 300_000 }, async (_name, c: any) => {
    const base = p03Case(c.base);
    const matched = ctxArray(base.changed.matched_rgb) as any;
    const mask = ctxArray(base.changed.mask_solid) as any;
    const targetMap = c.target_map === "none" ? null : ctxArray(c.target_map);
    const matrix = refArray(c.matrix);
    const before = [matched.data.slice(), matrix.data.slice(), targetMap?.data.slice()];
    const jobs = colorReplacementJobs(normalizeColorReplacementsInput(c.replacements), matched, mask.data);
    const call = applyDynamicMaterialArchiveColorReplacements(
      cv, matched, matrix as any, mask, targetMap, jobs, base.input.materials.map((i: number) => ALL[i]), {
        backingMaterialIndex: 0, minLayerCount: 5, maxLayerCount: 6, deltaE00Tolerance: 0.5, layerHeightMm: 0.08,
        substrate: "white", dynamicLayerInfo: base.changed.material_dynamic_layer_info,
        materialSolverInfo: base.changed.material_solver_info,
      });
    if (c.error) {
      const error = await call.then(() => null, (e: Error) => e);
      expect([error?.constructor.name, error?.message]).toEqual(c.error);
      return;
    }
    const result: any[] = [...(await call)];
    const inputs: Record<string, any> = { "input:matched_rgb": matched, "input:matrix": matrix, "input:target_map": targetMap };
    expect(result.length).toBe(c.result.length);
    c.result.forEach((expected: any, i: number) => {
      if (isRef(expected) && expected.array.startsWith("input:")) {
        expect(result[i].data, `result[${i}] is ${expected.array}`).toBe(inputs[expected.array].data);
      } else {
        compareValue(result[i], expected, `result[${i}]`);
        if (isRef(expected)) {
          for (const input of Object.values(inputs)) expect(result[i].data === input?.data, `result[${i}]`).toBe(false);
        }
      }
    });
    // The inputs are not changed.
    expect([matched.data, matrix.data, targetMap?.data]).toEqual(before);
  });
});

describe("S03 run, dynamic layer counts", () => {
  test.each(reference.s03_run.map((c: any) => [c.name, c]) as [string, any][])("%s", { timeout: 300_000 }, async (_name, c: any) => {
    const base = p03Case("pixel_art_m3_5_6");
    const ctx: Record<string, any> = {};
    // Input arrays that upstream changed in place (see the header) and their state afterwards.
    const changedInPlace: [string, any][] = [];
    for (const key of c.keys_in as string[]) {
      if (key === "_material_params") {
        ctx[key] = base.input.materials.map((i: number) => ALL[i]);
      } else if (key === "recipe_override_masks_path") {
        const masks = new Map<string, NpyArray>(c.masks.map(([id, entry]: [string, any]) => [id, refArray(entry)]));
        ctx[key] = await writeFile(saveRecipeOverrideMasks(masks), ".npz");
      } else {
        const value = c.inputs[key];
        if (!isRef(value)) {
          ctx[key] = structuredClone(value);
          continue;
        }
        const original = base.changed[key];
        const stored = refArray(value);
        if (original === undefined || JSON.stringify(original.shape) !== JSON.stringify(value.shape)) {
          ctx[key] = ctxArray(value);
          continue;
        }
        ctx[key] = ctxArray(original);
        const before = Array.from(refArray(original).data, Number);
        if (Array.from(stored.data, Number).some((v, i) => v !== before[i])) changedInPlace.push([key, value]);
      }
    }
    if (c.error) {
      expect(changedInPlace).toEqual([]);
      const error = await runS03(ctx).then(() => null, (e: Error) => e);
      expect([error?.constructor.name, error?.message]).toEqual(c.error);
      return;
    }
    expect(await runS03(ctx)).toBe(ctx);
    compareCtx(ctx, c);
    for (const [key, value] of changedInPlace) {
      expect(c.changed[key], `${key} is the input object upstream`).toBeUndefined();
      compareValue(ctx[key], value, `${key} (changed in place)`);
    }
  });
});
