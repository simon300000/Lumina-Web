// SPDX-License-Identifier: AGPL-3.0-only
// Tests of the material-archive branch with a fixed layer count against upstream ec3df716
// (tools/oracle/gen_rasterpipe_archive.py, tests/fixtures/rasterpipe/archive):
// - P03 runMaterialArchiveBranch (through run): photo, pixel art, partial alpha, fully transparent and SVG inputs;
//   high-fidelity and pixel modes; a persisted exact cache, candidate runtimes built during the call (3, 4 and 2
//   materials; 5, 6 and 11 layers); auto dynamic range; cleanup on and off; replayed preview replacements (cache,
//   MITM and runtime solves, an invalid source and an invalid target).
// - S02 run in a material archive: without reuse (P03 without replacements, which stay in the ctx) and with reuse
//   of the preview arrays.
// - S03 applyMaterialArchiveColorReplacements directly (MITM, cache, runtime, a trimmed matrix) and through run.
// Rules (level E, no tolerance), fixed before the Web results were seen:
// - Every key in the ctx afterwards, in upstream's order, and every value that upstream changed: arrays with
//   their shape, dtype (a bool mask is 0/1 bytes here) and every element; numbers and strings exactly.
// - Arrays that are one object upstream are one object here, and different objects are different.
// - Not compared: elapsed times (material_solver_info.elapsed_seconds, not_worse_fallback.elapsed_seconds and the
//   values of _preview_timings and _hifi_timings), and palette_hash of a candidate runtime built during the call
//   (a new random cache id). built_at and the palette_hash of persisted caches are compared.
// - The materials are the synthetic ones of tests/fixtures/material_cache; its persisted caches are copied to the
//   cache store (solver_cache/), as material_cache.test.ts does.
// No known differences. Reference data must not be changed to make a test pass.
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import type { MaterialParams } from "../../src/core/material_color_solver.ts";
import { NotPortedError } from "../../src/core/pipeline/not_ported.ts";
import { run as runP03 } from "../../src/core/pipeline/p03_core_processing.ts";
import { run as runS02 } from "../../src/core/pipeline/s02_image_processing.ts";
import {
  applyMaterialArchiveColorReplacements, colorReplacementJobs, normalizeColorReplacementsInput, run as runS03,
} from "../../src/core/pipeline/s03_color_replacement.ts";
import { publishLargeFile } from "../../src/engine/large_files.ts";
import { writeFile } from "../../src/engine/storage.ts";
import { loadNpz, saveNpy } from "../../src/lib/npy.ts";
import { initImageCodec } from "../../src/lib/pillow_open.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const read = (name: string) => new Uint8Array(readFileSync(new URL(name, fixtures)));
const reference = JSON.parse(readFileSync(new URL("rasterpipe/archive/cases.json", fixtures), "utf8"));
const npz = loadNpz(read("rasterpipe/archive/arrays.npz"));
const materialsJson = JSON.parse(readFileSync(new URL("material_cache/expected.json", fixtures), "utf8")).materials;
const ALL: MaterialParams[] = materialsJson.map((m: any) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb),
  material_type: m.material_type,
}));
const cv = await loadOpenCV();
await initImageCodec();

beforeAll(async () => {
  const dir = new URL("material_cache/cache_root/_solver_cache/", fixtures);
  for (const name of readdirSync(dir).sort()) {
    await publishLargeFile(`solver_cache/${name}`, await writeFile(new Uint8Array(readFileSync(new URL(name, dir)))));
  }
});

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
  return { data: array.data, height, width, channels };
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

/** Compares a changed value; `path` names it in failures. */
function compareValue(web: any, expected: any, path: string, runtimeBuilt: boolean): void {
  if (isRef(expected)) {
    const array = refArray(expected);
    const [dtype, shape, data] = webArray(web, expected.dtype === "bool");
    expect([dtype, shape], path).toEqual([array.dtype, array.shape]);
    const want = Array.from(array.data, Number);
    const firstDiff = data.findIndex((v, i) => v !== want[i]);
    expect(firstDiff, `${path}: first differing element`).toBe(-1);
    return;
  }
  if (expected !== null && typeof expected === "object" && !Array.isArray(expected)) {
    expect(web !== null && typeof web === "object", path).toBe(true);
    const skip = new Set(["elapsed_seconds"]);
    if (runtimeBuilt && path.endsWith("material_solver_info")) skip.add("palette_hash");
    const webKeys = Object.keys(web);
    expect(webKeys, `${path} keys`).toEqual(Object.keys(expected));
    for (const key of webKeys) if (!skip.has(key)) compareValue(web[key], expected[key], `${path}.${key}`, runtimeBuilt);
    return;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(web), path).toBe(true);
    expect(web.length, path).toBe(expected.length);
    expected.forEach((item, i) => compareValue(web[i], item, `${path}[${i}]`, runtimeBuilt));
    return;
  }
  expect(web, path).toEqual(expected);
}

/** Keys and changed values of a ctx, and which top-level arrays are the same object. */
function compareCtx(ctx: Record<string, any>, expected: { keys: string[]; changed: Record<string, any> }): void {
  expect(Object.keys(ctx)).toEqual(expected.keys);
  const solverInfo = expected.changed.material_solver_info;
  const runtimeBuilt = solverInfo?.cache_mode === "candidate_hybrid";
  for (const [key, value] of Object.entries(expected.changed)) {
    if (TIMINGS.has(key)) {
      expect(Object.keys(ctx[key])).toEqual(Object.keys(value as object));
      continue;
    }
    compareValue(ctx[key], value, key, runtimeBuilt);
  }
  const arrays = Object.entries(expected.changed).filter(([, v]) => isRef(v)) as [string, any][];
  for (const [a, ra] of arrays) {
    for (const [b, rb] of arrays) {
      expect(ctx[a].data === ctx[b].data, `${a} and ${b} are one array`).toBe(ra.array === rb.array);
    }
  }
}

async function storedImage(path: string): Promise<string> {
  return writeFile(read(path), path.slice(path.lastIndexOf(".")));
}

/** The upstream ctx of a case: the spec without "materials", with a stored image and _material_params. */
async function caseCtx(spec: Record<string, any>): Promise<Record<string, any>> {
  const { materials, ...rest } = spec;
  const ctx: Record<string, any> = structuredClone(rest);
  ctx.image_path = await storedImage(spec.image_path);
  ctx._material_params = materials.map((i: number) => ALL[i]);
  return ctx;
}

describe("P03 material-archive branch", () => {
  test.each(reference.p03.map((c: any) => [c.name, c]) as [string, any][])("%s", { timeout: 300_000 }, async (_name, c: any) => {
    const ctx = await caseCtx(c.input);
    expect(await runP03(ctx, { cv })).toBe(ctx);
    compareCtx(ctx, c);
  });

  test("dynamic layer counts are not ported", async () => {
    const ctx = {
      material_source: "material_archive", image_path: "x.png", target_width_mm: 1, modeling_mode: "pixel",
      quantize_colors: 4, _material_params: [ALL[0]], material_dynamic_layer_count_enabled: true,
    };
    await expect(runP03(ctx, { cv })).rejects.toThrow(NotPortedError);
  });
});

describe("S02 material-archive branch", () => {
  test("without reuse", { timeout: 300_000 }, async () => {
    const c = reference.s02.find((x: any) => x.name === "s02_pixel_art");
    const ctx = await caseCtx(c.input);
    expect(await runS02(ctx, { cv })).toBe(ctx);
    compareCtx(ctx, c);
  });

  test("reusing the preview arrays", { timeout: 300_000 }, async () => {
    const c = reference.s02.find((x: any) => x.name === "s02_reuse");
    const base = reference.p03.find((x: any) => x.name === c.input.reuse_from).changed;
    const ctx = await caseCtx(c.input);
    for (const key of ["matched_rgb", "mask_solid", "material_matrix"]) {
      ctx[`${key}_path`] = await writeFile(saveNpy(refArray(base[key]) as any), ".npy");
    }
    // Upstream's keys: the paths were added after the spec's keys.
    expect(await runS02(ctx, { cv })).toBe(ctx);
    compareCtx(ctx, c);
  });
});

describe("S03 material-archive replacements", () => {
  const cases = reference.s03.filter((c: any) => !c.run);
  test.each(cases.map((c: any) => [c.name, c]) as [string, any][])("%s", { timeout: 300_000 }, async (_name, c: any) => {
    const base = reference.p03.find((x: any) => x.name === c.base);
    const matched = ctxArray(base.changed.matched_rgb) as any;
    const matrix = refArray(base.changed.original_material_matrix);
    const mask = ctxArray(base.changed.mask_solid) as any;
    const before = [matched.data.slice(), matrix.data.slice()];
    const jobs = colorReplacementJobs(normalizeColorReplacementsInput(c.replacements), matched, mask.data);
    const result = await applyMaterialArchiveColorReplacements(cv, matched, matrix, mask, jobs, {
      materials: base.input.materials.map((i: number) => ALL[i]), layerCount: c.layer_count, layerHeightMm: 0.08,
      substrate: "white", gridResolution: c.grid_resolution,
    });
    compareValue([...result], c.result, "result", false);
    // The inputs are not changed.
    expect([matched.data, matrix.data]).toEqual(before);
  });

  test("through run", { timeout: 300_000 }, async () => {
    const c = reference.s03.find((x: any) => x.run);
    const base = reference.p03.find((x: any) => x.name === c.base);
    const ctx: Record<string, any> = {
      material_source: "material_archive", _material_params: base.input.materials.map((i: number) => ALL[i]),
      color_layers: 6, layer_height_mm: 0.08, material_substrate: "white",
      matched_rgb: ctxArray(base.changed.matched_rgb), material_matrix: refArray(base.changed.original_material_matrix),
      mask_solid: ctxArray(base.changed.mask_solid), quantized_image: ctxArray(base.changed.quantized_image),
      color_replacements: c.replacements,
    };
    expect(await runS03(ctx)).toBe(ctx);
    compareCtx(ctx, c);
  });
});
