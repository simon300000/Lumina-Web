// SPDX-License-Identifier: AGPL-3.0-only
// load_solver_cache, load_solver_runtime and load_dynamic_candidate_runtime of core/material_lut_provider.py.
// Behaviour from the source (as upstream's tests/test_material_lut_provider_candidate_runtime_unit.py, no oracle
// run: these functions only choose which cache to load or build; the caches themselves are compared with upstream in
// material_cache*.test.ts and material_candidate_cache.test.ts). Criteria, fixed before the implementation:
// - load_solver_runtime: a persisted solver cache wins (with its grid); otherwise a persisted candidate runtime of the
//   probe budgets, largest first; otherwise a preview-safe runtime is built and not saved. With an explicit budget,
//   only that budget's persisted runtime is loaded, else one is built with persisted_for_budget(budget).
// - load_dynamic_candidate_runtime: never uses a solver cache; loads a persisted runtime of the budget, then one from
//   dynamic_layer_runtime_root; else builds it (build_worker_count 2 when the memory is unknown or large, 1 below
//   512 MiB) and saves it there only with persist=true. Fixed-layer lookups never see the dynamic root.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { listCachedEntries, loadMaterialSolverCache } from "../src/core/material_cache";
import {
  LEGACY_PERSISTED_CANDIDATE_BUDGET, MAX_PERSISTED_CANDIDATE_BUDGET, MaterialCandidateCacheConfig,
  PREVIEW_SAFE_CANDIDATE_BUDGET, buildMaterialCandidateRuntime, saveMaterialCandidateRuntime,
} from "../src/core/material_candidate_cache";
import type { MaterialParams } from "../src/core/material_color_solver";
import {
  dynamicLayerRuntimeRoot, loadDynamicCandidateRuntime, loadSolverCache, loadSolverRuntime,
} from "../src/core/material_lut_provider";
import { nativeOpenCV } from "../src/core/native_reference";
import { listLargeFiles, publishLargeFile } from "../src/engine/large_files";
import { writeFile } from "../src/engine/storage";
import type { OpenCV } from "../src/wasm/opencv";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_cache/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const materials: MaterialParams[] = expected.materials.map((m: any) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb), material_type: null,
}));
const exact = expected.builds.exact4x5;
const palette = () => exact.materials.map((i: number) => materials[i]!) as MaterialParams[];
const args = () => [palette(), 5, 0.08, "white"] as const;

let cv: OpenCV;
beforeAll(async () => {
  cv = await nativeOpenCV();
});

async function copySolverCache(root: string): Promise<void> {
  const dir = join(fixtures, "cache_root", "_solver_cache");
  for (const name of readdirSync(dir)) {
    await publishLargeFile(`${root}/_solver_cache/${name}`, await writeFile(new Uint8Array(readFileSync(join(dir, name)))));
  }
}

async function saveRuntime(budget: number, root: string | null) {
  const runtime = await buildMaterialCandidateRuntime(cv, {
    materials: palette(), layerCount: 5, layerHeightMm: 0.08, substrate: "white",
    config: MaterialCandidateCacheConfig.persistedForBudget(budget),
  });
  await saveMaterialCandidateRuntime(runtime, { cacheRoot: root });
  return runtime;
}

describe("load_solver_runtime", () => {
  it("prefers a persisted solver cache", async () => {
    await copySolverCache("with-solver");
    const [cache, grid] = await loadSolverRuntime(cv, ...args(), { cacheRoot: "with-solver" });
    expect(grid).toBe(0);
    expect(cache!.mode).toBe("exact");
    const [same, sameGrid] = await loadSolverCache(...args(), { cacheRoot: "with-solver" });
    expect(sameGrid).toBe(0);
    expect(same!.paletteHash).toBe(cache!.paletteHash);
  });

  it("loads the largest persisted candidate budget, then builds a preview runtime", async () => {
    const root = "with-candidates";
    expect(await loadSolverCache(...args(), { cacheRoot: root })).toEqual([null, null]);
    const built = await loadSolverRuntime(cv, ...args(), { cacheRoot: root });
    expect(built[0]!.mode).toBe("candidate_hybrid");
    expect(built[0]!.metadata.candidate_budget).toBe(PREVIEW_SAFE_CANDIDATE_BUDGET);
    expect(await listLargeFiles(`${root}/`)).toEqual([]);

    const legacy = await saveRuntime(LEGACY_PERSISTED_CANDIDATE_BUDGET, root);
    let [runtime, grid] = await loadSolverRuntime(cv, ...args(), { cacheRoot: root });
    expect(runtime!.paletteHash).toBe(legacy.paletteHash);
    expect(grid).toBe(runtime!.gridResolution);
    const largest = await saveRuntime(MAX_PERSISTED_CANDIDATE_BUDGET, root);
    [runtime] = await loadSolverRuntime(cv, ...args(), { cacheRoot: root });
    expect(runtime!.paletteHash).toBe(largest.paletteHash);
    // An explicit budget only loads that budget.
    [runtime] = await loadSolverRuntime(cv, ...args(), { cacheRoot: root, candidateBudget: LEGACY_PERSISTED_CANDIDATE_BUDGET });
    expect(runtime!.paletteHash).toBe(legacy.paletteHash);
    [runtime] = await loadSolverRuntime(cv, ...args(), { cacheRoot: root, candidateBudget: 4096 });
    expect(runtime!.metadata.candidate_budget).toBe(4096);
    expect(runtime!.metadata.candidate_pool_multiplier).toBe(8);
    expect([largest.paletteHash, legacy.paletteHash]).not.toContain(runtime!.paletteHash);
  });
});

describe("load_dynamic_candidate_runtime", () => {
  it("ignores solver caches, persists to the dynamic root and loads from there", async () => {
    const root = "dynamic";
    await copySolverCache(root);
    expect(dynamicLayerRuntimeRoot(root)).toBe("dynamic/_solver_cache/dynamic-layer-runtimes");
    const [first] = await loadDynamicCandidateRuntime(cv, ...args(), { cacheRoot: root, candidateBudget: 4096 });
    expect(first.mode).toBe("candidate_hybrid");
    expect(first.metadata.build_worker_count).toBe(2);
    expect(await listLargeFiles(`${dynamicLayerRuntimeRoot(root)}/`)).toEqual([]);

    const [saved] = await loadDynamicCandidateRuntime(cv, ...args(), {
      cacheRoot: root, candidateBudget: 4096, persist: true, availableBytes: 256 * 1024 ** 2,
    });
    expect(saved.metadata.build_worker_count).toBe(1);
    const [again] = await loadDynamicCandidateRuntime(cv, ...args(), { cacheRoot: root, candidateBudget: 4096 });
    expect(again.paletteHash).toBe(saved.paletteHash);
    // Fixed-layer lookups do not see it.
    const [fixed] = await loadSolverRuntime(cv, ...args(), { cacheRoot: root, candidateBudget: 4096 });
    expect(fixed!.mode).toBe("exact");
    expect((await listCachedEntries(root)).every((entry) => String(entry.cache_file_path).split("/").length === 3)).toBe(true);
    expect(await loadMaterialSolverCache(...args(), { gridResolution: 0, cacheRoot: root })).not.toBeNull();

    // A persisted runtime in the main directory wins over the dynamic one.
    const main = await saveRuntime(4096, root);
    const [preferred] = await loadDynamicCandidateRuntime(cv, ...args(), { cacheRoot: root, candidateBudget: 4096 });
    expect(preferred.paletteHash).toBe(main.paletteHash);
  });
});
