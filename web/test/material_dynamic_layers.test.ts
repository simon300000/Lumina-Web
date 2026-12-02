// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_dynamic_layers.py (core/pipeline/material_dynamic_layers.py,
// core/material_dynamic_replacement.py, api/workers/converter_workers.py worker_prepare_material_catalog), generated
// once. Upstream solved 14 sorted target colours on the production solver path (persistent catalog and match cache,
// default candidate budget) with two palettes, recomputed benefit curves on a 13x17 target map, rebuilt a 9x11
// replacement three times and prepared the catalog of three material archives of tests/fixtures/material_solver.
//
// Pass criteria, fixed before the implementation was written. Everything is level E (bit for bit): the selected
// recipes and colours are printed, and the ΔE values decide between them.
// - solve_dynamic_material_targets: matched RGB, Top-to-Bottom print recipes, ΔE00 values (with dtypes and shapes),
//   dynamic metadata and solver metadata equal; errors: same type and message.
// - recompute_dynamic_material_benefit_curve: with upstream's entries as input every point equal (masks as arrays,
//   broadcast rows and 0-d masks, a list mask that counts as no mask, junk entries and options); errors equal.
// - rebuild_dynamic_material_after_replacement: RGB, matrix (dtype kept), target map, dynamic and solver metadata
//   equal, with a manual region, a stale region over transparent pixels and none; errors equal, including the
//   checks of a substituted solver's output.
// - _record_dynamic_material_error: the recorded fields and ctx["error"] equal; the exception itself is kept.
// - worker_prepare_material_catalog: cache_hit is false then true; the catalog has upstream's digests; errors equal
//   (a message upstream wrote with a local path is replaced by "<local path>" and only the type is compared).
// ΔE00 known differences: the Web solver's ΔE00 values can differ from upstream in the last bits
// (material_dynamic_solver.test.ts: V8's sin/cos/exp against macOS libm). As there, the strict comparisons of
// results that come from the Web solver are skipped "known differences:" tests, and a normal test checks that
// exactly the listed JSON paths differ and that every listed path is a ΔE value or a value derived from ΔE values
// (sacrifice, benefit curve), never a choice.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { Sha256 } from "../src/api/feedback_sha256";
import { workerPrepareMaterialCatalog } from "../src/api/workers/converter_workers";
import type { MaterialParams } from "../src/core/material_color_solver";
import { rebuildDynamicMaterialAfterReplacement } from "../src/core/material_dynamic_replacement";
import {
  type DynamicCandidateCatalog, DynamicMaterialSolveConfig, prepareDynamicMaterialCatalog,
} from "../src/core/material_dynamic_solver";
import { loadMultipleMaterials } from "../src/core/material_lut_synthesis";
import { nativeOpenCV } from "../src/core/native_reference";
import type { NdArray } from "../src/core/ndarray";
import {
  type SolveDynamicMaterialTargetsArgs, recomputeDynamicMaterialBenefitCurve, recordDynamicMaterialError,
  solveDynamicMaterialTargets,
} from "../src/core/pipeline/material_dynamic_layers";
import { changeUserFiles } from "../src/engine/user_files";
import type { OpenCV } from "../src/wasm/opencv";
import { differingPaths, errorOf } from "./material_dynamic_support";

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_dynamic_layers/", import.meta.url));
const materialFixtures = fileURLToPath(new URL("../../tests/fixtures/material_solver/materials/", import.meta.url));
const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;

// Known differences (see the header): JSON paths of ΔE-derived values that differ from upstream in the last bits.
// Found by the first run: target (236, 186, 132) at cap 5 is 1 ulp lower (18.385694284993328 against
// 18.38569428499333), so its sacrifice differs by the same absolute amount (128 ulps of 0.204). No choice changes.
const KNOWN_SOLVES: Record<string, string[]> = {
  white_5_6_tol1: [
    ".delta.values[10]", ".info.colors[10].selected_delta_e00", ".info.colors[10].delta_e00_sacrifice",
    ".info.colors[10].layer_cap_options[0].delta_e00",
  ],
};
const KNOWN_REBUILDS: Record<string, string[]> = {};
/** Paths that hold ΔE values or values computed from them. */
const DELTA_PATH = /(delta_e00|sacrifice|weighted_mean|marginal|^\.delta\.values)/;

const materials: MaterialParams[] = expected.materials.map((m: any) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb),
  material_type: m.material_type,
}));
const pick = (indices: number[]) => indices.map((i) => materials[i]!);

const s = expected.solve;
const colors = { data: Uint8Array.from(s.colors), shape: [s.colors.length / 3, 3] };

function solveArgs(c: any, overrides: Partial<SolveDynamicMaterialTargetsArgs> = {}): SolveDynamicMaterialTargetsArgs {
  return {
    uniqueColors: colors, pixelCounts: s.counts, materials: pick(c.materials), backingMaterialIndex: c.backing,
    layerHeightMm: c.height, substrate: c.substrate, minLayerCount: c.min, maxLayerCount: c.max,
    deltaE00Tolerance: c.tolerance, ...overrides,
  };
}

const arrayJson = (a: NdArray) => ({ shape: [...a.shape], dtype: a.dtype, values: Array.from(a.data as ArrayLike<number>) });

function targetsJson(out: Awaited<ReturnType<typeof solveDynamicMaterialTargets>>): unknown {
  const [matched, recipes, delta, info, meta] = out;
  return { matched: arrayJson(matched), recipes: arrayJson(recipes), delta: arrayJson(delta), info, meta };
}

const bool = (values: number[], shape: number[]): NdArray => ({ dtype: "bool", shape, data: Uint8Array.from(values) });
const u8 = (values: number[], shape: number[]): NdArray => ({ dtype: "uint8", shape, data: Uint8Array.from(values) });

let cv: OpenCV;
beforeAll(async () => {
  cv = await nativeOpenCV();
});

describe("solve_dynamic_material_targets", () => {
  const cases = s.cases.map((c: any) => [c.name, c]) as [string, any][];

  it.skip.each(cases)("known differences: %s", async (_name, c) => {
    expect(targetsJson(await solveDynamicMaterialTargets(cv, solveArgs(c)))).toEqual(c.result);
  });

  it.each(cases)("%s: only the known ΔE values differ", async (name, c) => {
    const paths = differingPaths(targetsJson(await solveDynamicMaterialTargets(cv, solveArgs(c))), c.result);
    expect(paths).toEqual(KNOWN_SOLVES[name] ?? []);
    for (const path of paths) expect(path).toMatch(DELTA_PATH);
  });

  it("empty targets", async () => {
    const out = await solveDynamicMaterialTargets(cv, solveArgs(s.cases[0], {
      uniqueColors: { data: new Uint8Array(0), shape: [0, 3] }, pixelCounts: [],
    }));
    expect(targetsJson(out)).toEqual(s.empty);
  });

  it("errors", async () => {
    const first = s.cases[0];
    const zero = [...s.counts];
    zero[2] = 0;
    const cases: Record<string, Partial<SolveDynamicMaterialTargetsArgs>> = {
      backing_bool: { backingMaterialIndex: true as any },
      backing_str: { backingMaterialIndex: "1" as any },
      backing_range: { backingMaterialIndex: 3 },
      backing_negative: { backingMaterialIndex: -1 },
      config_min: { minLayerCount: 4 },
      config_order: { minLayerCount: 7 },
      config_tolerance: { deltaE00Tolerance: 6.0 },
      zero_count: { pixelCounts: zero },
      height_zero: { layerHeightMm: 0.0 },
      substrate: { substrate: "grey" },
      empty_backing: { uniqueColors: { data: new Uint8Array(0), shape: [0, 3] }, backingMaterialIndex: 5 },
    };
    for (const [label, overrides] of Object.entries(cases)) {
      expect(await errorOf(() => solveDynamicMaterialTargets(cv, solveArgs(first, overrides))), label)
        .toEqual(s.errors[label]);
    }
  });
});

describe("recompute_dynamic_material_benefit_curve", () => {
  const k = expected.curve;
  const [h, w] = k.shape as [number, number];
  const entries = s.cases[0].result.info.colors;
  const targetMap = { data: Uint8Array.from(k.target_map), height: h, width: w, channels: 3 };
  const mask = bool(k.mask, [h, w]);
  const curve = (items: unknown, map: unknown, solid: unknown) =>
    recomputeDynamicMaterialBenefitCurve(cv, items as any, map as any, solid);

  it("points", () => {
    const mixed = [...entries.slice(0, 5), ...k.junk, ...entries.slice(5)];
    expect(curve(entries, targetMap, mask)).toEqual(k.masked);
    expect(curve(entries, targetMap, null)).toEqual(k.unmasked);
    expect(curve(entries, targetMap, Array.from({ length: h }, () => new Array(w).fill(false)))).toEqual(k.list_mask);
    expect(curve(entries, targetMap, bool(k.row_mask, [1, w]))).toEqual(k.row_masked);
    expect(curve(entries, targetMap, bool([0], []))).toEqual(k.scalar_mask);
    expect(curve(mixed, targetMap, mask)).toEqual(k.mixed);
    expect(curve(k.junk, targetMap, mask)).toEqual(k.junk_only);
    expect(curve([], targetMap, mask)).toEqual(k.no_entries);
    expect(curve(entries, targetMap, bool(new Array(h * w).fill(0), [h, w]))).toEqual(k.no_pixels);
    expect(curve(entries, u8([], [0, 0, 3]), null)).toEqual(k.empty_map);
    // The same map as an array with a shape.
    expect(curve(entries, u8(k.target_map, [h, w, 3]), mask)).toEqual(k.masked);
  });

  it("errors", async () => {
    expect(await errorOf(() => curve(entries, targetMap, bool(new Array((h - 1) * w).fill(1), [h - 1, w]))))
      .toEqual(k.errors.mask_shape);
    expect(await errorOf(() => curve(
      [{ target_srgb: [256, 0, 0], layer_cap_options: [{ max_effective_layer_count: 5, delta_e00: 1.0 }] }],
      targetMap, null))).toEqual(k.errors.target_overflow);
  });
});

describe("rebuild_dynamic_material_after_replacement", () => {
  const r = expected.rebuild;
  const [h, w] = r.shape as [number, number];
  const L = r.layers as number;
  const c = s.cases[0];
  const int32 = (values: number[], shape: number[]): NdArray => ({ dtype: "int32", shape, data: Int32Array.from(values) });
  const common = () => ({
    updatedRgb: u8(r.updated, [h, w, 3]), diffMask: bool(r.diff, [h, w]), targetRgbMap: u8(r.target_map, [h, w, 3]),
    solidMask: bool(r.solid, [h, w]), materialMatrix: int32(r.matrix, [h, w, L]), materials: pick(c.materials),
    backingMaterialIndex: c.backing, layerHeightMm: c.height, substrate: c.substrate, minLayerCount: c.min,
    maxLayerCount: c.max, deltaE00Tolerance: c.tolerance,
  });
  const region = bool(r.region, [h, w]);
  const stale = bool(r.solid.map((v: number) => 1 - v), [h, w]);
  const uint8Matrix = u8(r.matrix.map((v: number) => (v < 0 ? 255 : v)), [h, w, L]);

  function rebuildJson(result: Awaited<ReturnType<typeof rebuildDynamicMaterialAfterReplacement>>): unknown {
    return {
      matched: Array.from(result.matched_rgb.data as Uint8Array), matched_dtype: result.matched_rgb.dtype,
      matrix: Array.from(result.material_matrix.data as ArrayLike<number>), matrix_dtype: result.material_matrix.dtype,
      matrix_shape: [...result.material_matrix.shape],
      target_map: Array.from(result.target_rgb_map.data as Uint8Array), target_dtype: result.target_rgb_map.dtype,
      info: result.dynamic_layer_info, solver_info: result.solver_info,
    };
  }

  const junkSolver = async (...args: Parameters<typeof solveDynamicMaterialTargets>) => {
    const out = await solveDynamicMaterialTargets(...args);
    return [out[0], out[1], out[2], { ...out[3], colors: ["x", { target_srgb: [1, 2] }, ...out[3].colors] }, out[4]] as
      Awaited<ReturnType<typeof solveDynamicMaterialTargets>>;
  };
  const runs: Record<string, () => ReturnType<typeof rebuildDynamicMaterialAfterReplacement>> = {
    with_override: () => rebuildDynamicMaterialAfterReplacement(cv, {
      ...common(), regionMasks: { r1: region }, recipeOverrides: r.overrides, existingSolverInfo: r.existing,
    }),
    stale_override: () => rebuildDynamicMaterialAfterReplacement(cv, {
      ...common(), materialMatrix: uint8Matrix, regionMasks: new Map([["r1", stale]]), recipeOverrides: r.overrides,
    }),
    plain: () => rebuildDynamicMaterialAfterReplacement(cv, common()),
    junk_solver: () => rebuildDynamicMaterialAfterReplacement(cv, { ...common(), solver: junkSolver }),
  };
  const names = Object.keys(runs).map((name) => [name]);

  it.skip.each(names)("known differences: %s", async (name) => {
    expect(rebuildJson(await runs[name]!())).toEqual(r[name]);
  });

  it.each(names)("%s: only the known ΔE values differ", async (name) => {
    const paths = differingPaths(rebuildJson(await runs[name]!()), r[name]);
    expect(paths).toEqual(KNOWN_REBUILDS[name] ?? []);
    for (const path of paths) expect(path).toMatch(DELTA_PATH);
  });

  it("does not change its inputs", async () => {
    const inputs = common();
    await rebuildDynamicMaterialAfterReplacement(cv, inputs);
    expect(Array.from(inputs.updatedRgb.data as Uint8Array)).toEqual(r.updated);
    expect(Array.from(inputs.targetRgbMap.data as Uint8Array)).toEqual(r.target_map);
    expect(Array.from(inputs.materialMatrix.data as Int32Array)).toEqual(r.matrix);
  });

  it("errors", async () => {
    const e = r.errors;
    const missingSolver = async (...args: Parameters<typeof solveDynamicMaterialTargets>) => {
      const out = await solveDynamicMaterialTargets(...args);
      return [out[0], out[1], out[2], { ...out[3], colors: out[3].colors.slice(1) }, out[4]] as
        Awaited<ReturnType<typeof solveDynamicMaterialTargets>>;
    };
    const badSolver = async (...args: Parameters<typeof solveDynamicMaterialTargets>) => {
      const out = await solveDynamicMaterialTargets(...args);
      const entries = out[3].colors.map((entry: any) => ({ ...entry }));
      entries.at(-1).print_recipe_top_to_bottom = entries.at(-1).print_recipe_top_to_bottom.slice(0, -1);
      return [out[0], out[1], out[2], { ...out[3], colors: entries }, out[4]] as
        Awaited<ReturnType<typeof solveDynamicMaterialTargets>>;
    };
    const rows = (values: number[], channels: number, keepRows: number) => values.slice(0, keepRows * w * channels);
    const dropColumn = (values: number[], channels: number) =>
      values.filter((_v, i) => Math.floor(i / channels) % w !== w - 1);
    const layer = (values: number[], keep: (l: number) => boolean) => values.filter((_v, i) => keep(i % L));
    const call = (overrides: Record<string, unknown>) =>
      () => rebuildDynamicMaterialAfterReplacement(cv, { ...common(), ...overrides } as any);
    const cases: Record<string, () => unknown> = {
      rgb_shape: call({ targetRgbMap: u8(rows(r.target_map, 3, h - 1), [h - 1, w, 3]) }),
      diff_shape: call({ diffMask: bool(dropColumn(r.diff, 1), [h, w - 1]) }),
      solid_shape: call({ solidMask: bool(rows(r.solid, 1, h - 1), [h - 1, w]) }),
      matrix_shape: call({ materialMatrix: int32(dropColumn(r.matrix, L), [h, w - 1, L]) }),
      matrix_ndim: call({ materialMatrix: int32(layer(r.matrix, (l) => l === 0), [h, w]) }),
      matrix_width: call({ materialMatrix: int32(layer(r.matrix, (l) => l < L - 1), [h, w, L - 1]) }),
      no_solid: call({ solidMask: bool(new Array(h * w).fill(0), [h, w]) }),
      override_type: call({ regionMasks: { r1: region }, recipeOverrides: ["x"] }),
      override_missing: call({ regionMasks: { r1: region }, recipeOverrides: [{ region_id: "r2" }] }),
      override_none_id: call({ regionMasks: { "": region }, recipeOverrides: [{ region_id: null }] }),
      override_shape: call({ regionMasks: { r1: bool(rows(r.region, 1, h - 1), [h - 1, w]) }, recipeOverrides: r.overrides }),
      override_list: call({ regionMasks: { r1: [...r.region] }, recipeOverrides: r.overrides }),
      override_empty: call({ regionMasks: { r1: bool(new Array(h * w).fill(0), [h, w]) }, recipeOverrides: r.overrides }),
      override_no_masks: call({ regionMasks: null, recipeOverrides: r.overrides }),
      solver_missing: call({ solver: missingSolver }),
      solver_bad: call({ solver: badSolver }),
      solver_config: call({ minLayerCount: 4 }),
    };
    for (const [label, run] of Object.entries(cases)) expect(await errorOf(run), label).toEqual(e[label]);
  });
});

describe("_record_dynamic_material_error", () => {
  it("records the error and keeps the exception", async () => {
    const { DynamicMaterialCandidateError, DynamicMaterialSolverError } = await import("../src/core/material_dynamic_errors");
    const { ValueError } = await import("../src/engine/errors");
    const errors: Record<string, Error> = {
      candidate: new DynamicMaterialCandidateError("boom", { layer_count: 6, phase: "exact_search", target_srgb: [1, 2, 3] }),
      solver: new DynamicMaterialSolverError("engines failed"),
      value: new ValueError("bad value"),
    };
    for (const [label, error] of Object.entries(errors)) {
      const ctx: Record<string, any> = { kept: 1 };
      expect(recordDynamicMaterialError(ctx, error)).toBe(ctx);
      const { exception, ...fields } = ctx.material_dynamic_layer_error;
      expect(exception, label).toBe(error);
      expect({ ...ctx, material_dynamic_layer_error: fields }, label).toEqual(expected.record[label]);
    }
  });
});

function fixtureFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? fixtureFiles(path) : [path];
  });
}

/** oracle_common.array_digest: SHA-256 of "dtype|shape|" and the little-endian C-order bytes. */
function digest(dtype: string, shape: number[], data: ArrayBufferView): string {
  return new Sha256().update(new TextEncoder().encode(`${dtype}|${shape.join(",")}|`))
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).hexdigest();
}

describe("worker_prepare_material_catalog", () => {
  const k = expected.worker;
  const payload = (overrides: Record<string, unknown> = {}) => ({
    names: k.names, backing_index: k.backing, layer_height_mm: k.height, min_layers: k.min, max_layers: k.max,
    materials_dir: "materials", ...overrides,
  });

  beforeAll(async () => {
    await changeUserFiles(async (changes) => {
      for (const file of fixtureFiles(materialFixtures)) {
        await changes.write(`materials/${relative(materialFixtures, file).split("\\").join("/")}`,
          new Uint8Array(readFileSync(file)));
      }
    });
  });

  it("builds the catalog once", async () => {
    const first = await workerPrepareMaterialCatalog(payload());
    const second = await workerPrepareMaterialCatalog(payload());
    expect([first, second]).toEqual(k.cached);
    expect(await workerPrepareMaterialCatalog(payload({ backing_index: 2 }))).toBe(k.other_backing);
    const loaded = await loadMultipleMaterials(k.names, { materialsDir: "materials" });
    const cached = await prepareDynamicMaterialCatalog(
      cv, loaded, k.backing, k.height, "white", new DynamicMaterialSolveConfig(k.min, k.max, 0.0));
    const catalog = cached.catalog as DynamicCandidateCatalog;
    const rows = catalog.score_srgb.length / 3;
    expect([cached.cache_hit, cached.candidate_count_before_dedup, rows]).toEqual([k.hit, k.before, k.rows]);
    expect({
      score_srgb: digest("|u1", [rows, 3], catalog.score_srgb),
      print_recipes: digest("<i4", [rows, catalog.recipe_width], catalog.print_recipes),
      minimum_actual_layer_counts: digest("<i2", [rows], catalog.minimum_actual_layer_counts),
    }).toEqual(k.digests);
  });

  it("errors", async () => {
    const cases: Record<string, Record<string, unknown>> = {
      missing: { names: ["PLA White", "No Such Material"] },
      order: { min_layers: 7 },
      backing: { backing_index: 3 },
    };
    for (const [label, overrides] of Object.entries(cases)) {
      const want = k.errors[label];
      const got = await errorOf(() => workerPrepareMaterialCatalog(payload(overrides)));
      if (want[1] === "<local path>") expect(got?.[0], label).toBe(want[0]);
      else expect(got, label).toEqual(want);
    }
  });
});
