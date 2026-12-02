// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_gamut.py (core/material_gamut_coverage.py, core/material_cache_overview.py,
// core/material_cache_visualization.py and api/workers/material_workbench_workers.py), generated once. Materials are
// the three valid archives of tests/fixtures/material_solver/materials; upstream wrote its caches into a new
// directory of the oracle data directory, the Web code writes the same steps into its own large-file prefixes.
//
// Pass criteria, fixed before the implementation was written. Everything is level E (bit for bit): coverage counts,
// rounded means and chart values are what the workbench shows.
// - srgb_reference_cell_keys (5.0 and 12.5): count, array digest, first and last keys equal; invalid cell sizes give
//   the same error type and message.
// - color_group_masks: every mask equal. measure_srgb_coverage (both cell sizes, with percent) and
//   measure_match_accuracy: every field equal on six colour sets (fewer than eight colours, one, none, repeated
//   colours, greys).
// - The blockwise Lab hull (_compute_lab_hull, several block sizes, collinear, duplicate, two and no points): equal.
// - build_color_set_chart_details (downsampling, metadata coercion, total cells, empty set) and
//   build_material_runtime_details: every field equal (the runtime's palette_hash is a random cache id and is not
//   compared).
// - describe_fixed_layer_caches and compute_fixed_layer_gamut with no cache, a saved smart cache and an exhaustive
//   cache (the Web code builds and saves them with the same settings), and a quick sample in another order and
//   substrate: every field equal.
// - Dynamic: describe before and after compute_dynamic_layer_gamut, the cold and warm gamut (with per-cap coverage),
//   prepare twice, delete twice, a wide range's per-layer budget, layer errors: every field equal. A saved file's
//   size and time are not compared (the .npz bytes differ by design, see core/material_cache.ts), only whether there
//   is one; the elapsed time is compared only when nothing was built (0).
// - compute_material_contributions (three, two and one material): every field equal.
// - The four worker functions with material archives in the user's library: results (and the missing-material
//   error) equal.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { Sha256 } from "../src/api/feedback_sha256";
import {
  workerMaterialCacheDelete, workerMaterialCachePrepare, workerMaterialGamutContributions, workerMaterialGamutCoverage,
  type MaterialWorkbenchParams,
} from "../src/api/workers/material_workbench_workers";
import { buildMaterialSolverCache, saveMaterialSolverCache } from "../src/core/material_cache";
import {
  deleteDynamicLayerCache, describeDynamicLayerCaches, describeFixedLayerCaches, dynamicOverviewIsReady,
  prepareDynamicLayerCache,
} from "../src/core/material_cache_overview";
import {
  buildColorSetChartDetails, buildMaterialRuntimeDetails, computeLabHull,
} from "../src/core/material_cache_visualization";
import {
  MaterialCandidateCacheConfig, PREVIEW_SAFE_CANDIDATE_BUDGET, buildMaterialCandidateRuntime,
  saveMaterialCandidateRuntime,
} from "../src/core/material_candidate_cache";
import { type MaterialParams, rgbToLab } from "../src/core/material_color_solver";
import {
  COLOR_GROUPS, colorGroupMasks, computeDynamicLayerGamut, computeFixedLayerGamut, computeMaterialContributions,
  measureMatchAccuracy, measureSrgbCoverage, srgbCoveragePercent, srgbReferenceCellKeys,
} from "../src/core/material_gamut_coverage";
import { nativeOpenCV } from "../src/core/native_reference";
import { TASKS } from "../src/engine/tasks";
import { changeUserFiles } from "../src/engine/user_files";
import type { OpenCV } from "../src/wasm/opencv";

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_gamut/", import.meta.url));
const archives = fileURLToPath(new URL("../../tests/fixtures/material_solver/materials/", import.meta.url));
const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;
const materials: MaterialParams[] = expected.materials.map((m: any) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb),
  material_type: m.material_type,
}));
const LONG = 300_000;

/** The generator's plain(): JSON form, with every coverage's percent and a saved file reduced to its presence. */
function plain(value: unknown): any {
  const visit = (item: any): any => {
    if (Array.isArray(item)) return item.map(visit);
    if (item === null || typeof item !== "object") return item;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(item)) out[key] = visit(entry);
    if ("reached_cell_count" in item && "reference_cell_count" in item) out.percent = srgbCoveragePercent(item);
    if ("saved_layer_counts" in item) {
      out.catalog = item.catalog === null ? null : { present: true };
      out.is_ready = dynamicOverviewIsReady(item);
    }
    return out;
  };
  return JSON.parse(JSON.stringify(visit(value)));
}

async function errorOf(call: () => unknown): Promise<[string, string] | null> {
  try {
    await call();
    return null;
  } catch (error) {
    const { name, message } = error as Error;
    return [name.replace(/^Py/, ""), message];
  }
}

/** oracle_common.array_digest of an int64 array. */
function int64Digest(values: Float64Array): string {
  const data = BigInt64Array.from(values, (v) => BigInt(v));
  return new Sha256().update(new TextEncoder().encode(`<i8|${data.length}|`))
    .update(new Uint8Array(data.buffer)).hexdigest();
}

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

let cv: OpenCV;
beforeAll(async () => {
  cv = await nativeOpenCV();
  await changeUserFiles(async (changes) => {
    for (const file of files(archives)) {
      await changes.write(`materials/${relative(archives, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)));
    }
  });
}, LONG);

describe("coverage and accuracy", () => {
  it("srgb_reference_cell_keys", async () => {
    for (const cell of ["5.0", "12.5"]) {
      const keys = srgbReferenceCellKeys(cv, Number(cell));
      const want = expected.reference_keys[cell];
      expect([keys.length, int64Digest(keys), [...keys.slice(0, 5)], [...keys.slice(-5)]])
        .toEqual([want.count, want.digest, want.head, want.tail]);
    }
    const errors = [];
    for (const cell of [0.4, NaN, Infinity]) errors.push(await errorOf(() => srgbReferenceCellKeys(cv, cell)));
    expect(errors).toEqual(expected.reference_keys.errors);
  }, LONG);

  it("color_group_masks", () => {
    const { lab, masks } = expected.group_masks;
    const result = colorGroupMasks(Float64Array.from(lab));
    expect(Object.keys(result)).toEqual([...COLOR_GROUPS]);
    expect(Object.fromEntries(COLOR_GROUPS.map((g) => [g, [...result[g]!]]))).toEqual(masks);
  });

  it.each(Object.keys(expected.sets))("measure_srgb_coverage and measure_match_accuracy: %s", (name) => {
    const set = expected.sets[name];
    const srgb = Uint8Array.from(set.srgb);
    expect(plain(measureSrgbCoverage(cv, srgb))).toEqual(set.coverage);
    expect(plain(measureSrgbCoverage(cv, srgb, { cellSize: 12.5 }))).toEqual(set.coverage_12_5);
    expect(plain(measureMatchAccuracy(cv, srgb))).toEqual(set.accuracy);
  }, LONG);
});

describe("chart payloads", () => {
  it.each(Object.keys(expected.hulls))("Lab hull: %s", (name) => {
    const c = expected.hulls[name];
    expect(plain(computeLabHull(Float32Array.from(c.lab), { blockRows: c.block_rows }))).toEqual(c.hull);
  });

  it("build_color_set_chart_details", () => {
    const c = expected.charts;
    const srgb = Uint8Array.from(c.srgb);
    const lab = rgbToLab(cv, srgb);
    const cases: [Record<string, unknown>, number, number][] = [
      [{ layer_count: 6, layer_height_mm: 0.08, substrate: "black" }, 20, 64],
      [{ layer_count: 6.7, layer_height_mm: 1, substrate: 3 }, 0, 32],
      [{ layer_count: "6", total_cell_count: 1000 }, 8000, 64],
      [{ total_cell_count: 0.5, layer_count: true }, 56, 0],
      [{ total_cell_count: -3 }, 19, 0],
    ];
    const results = cases.map(([metadata, maxPoints, gridResolution]) =>
      plain(buildColorSetChartDetails(srgb, lab, { metadata: metadata as any, maxPoints, gridResolution })));
    expect(results).toEqual(c.color_set);
    expect(plain(buildColorSetChartDetails(new Uint8Array(0), new Float32Array(0), { metadata: {}, maxPoints: 10 })))
      .toEqual(c.empty);
  });

  it("build_material_runtime_details", async () => {
    const runtime = await buildMaterialCandidateRuntime(cv, {
      materials, layerCount: 5, layerHeightMm: 0.08, substrate: "white", config: MaterialCandidateCacheConfig.previewSafe(),
    });
    expect({ ...plain(buildMaterialRuntimeDetails(runtime, { maxPoints: 30 })), palette_hash: null })
      .toEqual(expected.charts.runtime);
  }, LONG);
});

describe("fixed-layer gamut", () => {
  it("cold, saved smart cache, exhaustive cache", async () => {
    const cacheRoot = "gamut-fixed";
    const steps: unknown[] = [];
    const step = async (name: string) => steps.push({
      step: name,
      overview: plain(await describeFixedLayerCaches(materials, 5, 0.08, "white", { cacheRoot })),
      gamut: plain(await computeFixedLayerGamut(cv, materials, 5, 0.08, "white", { maxPoints: 40, cacheRoot })),
    });
    await step("cold");
    const runtime = await buildMaterialCandidateRuntime(cv, {
      materials, layerCount: 5, layerHeightMm: 0.08, substrate: "white",
      config: MaterialCandidateCacheConfig.persistedForBudget(PREVIEW_SAFE_CANDIDATE_BUDGET),
    });
    await saveMaterialCandidateRuntime(runtime, { cacheRoot });
    await step("smart_cache");
    await saveMaterialSolverCache(
      await buildMaterialSolverCache(cv, materials, 5, 0.08, "white", { gridResolution: 64 }), { cacheRoot });
    await step("exhaustive");
    expect(steps).toEqual(expected.fixed.steps);
    expect(plain(await computeFixedLayerGamut(cv, [...materials].reverse(), 6, 0.04, "black", {
      maxPoints: 25, cacheRoot: "gamut-fixed-black",
    }))).toEqual(expected.fixed.black_6);
  }, LONG);
});

describe("dynamic-layer gamut and cache overview", () => {
  const d = expected.dynamic;
  const palette = d.order.map((i: number) => materials[i]!) as MaterialParams[];
  const args = [palette, 1, 0.08, "white", 5, 6] as const;

  it("describe, cold and warm gamut", async () => {
    const cacheRoot = "gamut-dynamic";
    expect(plain(await describeDynamicLayerCaches(...args, { cacheRoot }))).toEqual(d.describe_cold);
    expect(plain(await computeDynamicLayerGamut(cv, ...args, { maxPoints: 40, cacheRoot }))).toEqual(d.gamut_cold);
    expect(plain(await describeDynamicLayerCaches(...args, { cacheRoot }))).toEqual(d.describe_after);
    expect(plain(await computeDynamicLayerGamut(cv, ...args, { maxPoints: 40, cacheRoot }))).toEqual(d.gamut_warm);
  }, LONG);

  it("prepare, delete, wide range, errors", async () => {
    const cacheRoot = "gamut-prepare";
    const prepared = [];
    for (let i = 0; i < 2; i++) {
      const result = await prepareDynamicLayerCache(cv, ...args, { cacheRoot });
      prepared.push({ ...plain(result), elapsed_seconds: result.built ? null : result.elapsed_seconds });
    }
    expect(prepared).toEqual(d.prepare);
    const deleted = [];
    for (let i = 0; i < 2; i++) {
      const removed = await deleteDynamicLayerCache(...args, { cacheRoot });
      deleted.push({ removed, overview: plain(await describeDynamicLayerCaches(...args, { cacheRoot })) });
    }
    expect(deleted).toEqual(d.delete);
    expect(plain(await describeDynamicLayerCaches(palette, 0, 0.08, "black", 5, 12, { cacheRoot }))).toEqual(d.wide);
    expect([
      await errorOf(() => describeDynamicLayerCaches(palette, 0, 0.08, "white", 4, 6, { cacheRoot })),
      await errorOf(() => describeDynamicLayerCaches(palette, 0, 0.08, "white", 7, 6, { cacheRoot })),
      await errorOf(() => computeDynamicLayerGamut(cv, palette, 0, 0.08, "white", 5, 31, { cacheRoot })),
    ]).toEqual(d.errors);
  }, LONG);
});

describe("material contributions", () => {
  it("three, two and one material", async () => {
    const c = expected.contributions;
    expect(plain(await computeMaterialContributions(cv, materials, 5, 0.08, "white"))).toEqual(c.three_5);
    expect(plain(await computeMaterialContributions(cv, materials.slice(1), 6, 0.04, "black"))).toEqual(c.two_6_black);
    expect(plain(await computeMaterialContributions(cv, materials.slice(0, 1), 5, 0.08, "white"))).toEqual(c.one_5);
  }, LONG);
});

describe("material_workbench workers", () => {
  const params = (root: string, changes: Partial<MaterialWorkbenchParams> = {}): MaterialWorkbenchParams => ({
    directory_names: [...expected.names], materials_dir: "materials", cache_root: root, layer_mode: "fixed",
    layer_count: 5, min_layer_count: null, backing_index: null, layer_height_mm: 0.08, substrate: "white",
    max_points: 30, ...changes,
  });

  it("the task table has the four entries", async () => {
    expect(await TASKS["material_workbench.material_gamut_coverage"]()).toBe(workerMaterialGamutCoverage);
    expect(await TASKS["material_workbench.material_gamut_contributions"]()).toBe(workerMaterialGamutContributions);
    expect(await TASKS["material_workbench.material_cache_prepare"]()).toBe(workerMaterialCachePrepare);
    expect(await TASKS["material_workbench.material_cache_delete"]()).toBe(workerMaterialCacheDelete);
  });

  it("coverage, contributions, prepare, delete, missing material", async () => {
    const w = expected.workers;
    const dynamic = params("gamut-w-dynamic", { layer_mode: "dynamic", layer_count: 6, min_layer_count: 5, backing_index: 2 });
    const prepared = await workerMaterialCachePrepare(dynamic);
    expect({ ...plain(prepared), elapsed_seconds: null }).toEqual(w.prepare);
    expect(plain(await workerMaterialGamutCoverage(params("gamut-w-fixed")))).toEqual(w.fixed);
    expect(plain(await workerMaterialGamutContributions(params("gamut-w-contrib")))).toEqual(w.contributions);
    expect(plain(await workerMaterialGamutCoverage(dynamic))).toEqual(w.dynamic);
    expect(await workerMaterialCacheDelete(dynamic)).toBe(w.delete);
    expect(await errorOf(() => workerMaterialGamutCoverage({ ...params("gamut-w-missing"), directory_names: ["missing dir"] })))
      .toEqual(w.missing);
  }, LONG);
});
