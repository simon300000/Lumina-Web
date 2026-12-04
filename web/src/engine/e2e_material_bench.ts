// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Measurements of large material candidate runtimes and the dynamic solver in a compute Worker, for
 * tests/e2e/material_budget_bench.spec.ts. tools/oracle/bench_material_budget.py does the same with upstream.
 * Both use the same 8 materials and targets, and report SHA-256 digests of the results, so the two can be compared.
 */
import {
  MaterialCandidateCacheConfig, buildMaterialCandidateRuntime, loadMaterialCandidateRuntime,
  saveMaterialCandidateRuntime,
} from "../core/material_candidate_cache";
import { type MaterialParams, linearToSrgbUint8 } from "../core/material_color_solver";
import {
  DynamicCandidateCatalog, DynamicMaterialSolveConfig, prepareDynamicMaterialCatalog, solveDynamicMaterialColors,
} from "../core/material_dynamic_solver";
import { readLargeFile } from "./large_files";
import { loadOpenCV } from "../wasm/opencv";
import type { TaskContext } from "./tasks";

/** name, E (linear RGB), k. Same list as tools/oracle/bench_material_budget.py. */
const MATERIALS: [string, number[], number[]][] = [
  ["PLA White", [0.92, 0.91, 0.90], [9.0, 9.2, 9.4]],
  ["PLA Red", [0.70, 0.04, 0.03], [6.0, 14.0, 15.0]],
  ["PLA Blue", [0.03, 0.10, 0.65], [12.0, 9.0, 5.0]],
  ["PLA Yellow", [0.85, 0.70, 0.02], [5.0, 6.0, 16.0]],
  ["PLA Black", [0.01, 0.01, 0.012], [20.0, 20.0, 20.0]],
  ["PLA Cyan", [0.02, 0.45, 0.60], [11.0, 6.5, 5.5]],
  ["PLA Magenta", [0.62, 0.05, 0.40], [6.5, 13.0, 7.0]],
  ["PLA Green", [0.05, 0.55, 0.12], [12.0, 5.5, 11.0]],
];

function benchMaterials(count: number): MaterialParams[] {
  return MATERIALS.slice(0, count).map(([name, E, k]) => ({
    name, directory_name: `Brand/${name}`, E: Float64Array.from(E), k: Float64Array.from(k),
    C0_white: Float64Array.from([0.9, 0.9, 0.9]), estimated_rgb: linearToSrgbUint8(E), material_type: null,
  }));
}

/** `side` ** 3 targets on an even sRGB grid, red slowest. */
function benchTargets(side: number): Uint8Array {
  const step = 256 / side;
  const out = new Uint8Array(side ** 3 * 3);
  let o = 0;
  for (let r = 0; r < side; r++) {
    for (let g = 0; g < side; g++) {
      for (let b = 0; b < side; b++) {
        out[o++] = Math.floor(r * step + step / 2);
        out[o++] = Math.floor(g * step + step / 2);
        out[o++] = Math.floor(b * step + step / 2);
      }
    }
  }
  return out;
}

async function sha256(data: ArrayBufferView): Promise<string> {
  // Copy only when the view is not a whole plain ArrayBuffer (digest refuses shared memory).
  const bytes = data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
    ? data : new Uint8Array(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)), (byte) =>
    byte.toString(16).padStart(2, "0")).join("");
}

const seconds = (start: number) => +((performance.now() - start) / 1000).toFixed(3);

export interface MaterialBenchPayload {
  kind: "candidate" | "dynamic";
  materialCount: number;
  candidateBudget: number;
  /** candidate: the layer count; dynamic: the range. */
  layerCount?: number;
  minLayerCount?: number;
  maxLayerCount?: number;
  /** dynamic: side of the target grid (side ** 3 targets). */
  targetSide?: number;
  /** A separate cache root for each run, so that nothing is reused from an earlier run. */
  cacheRoot: string;
  /** Replaces the task's estimate, like a device with less memory. */
  availableBytes?: number;
}

export async function runMaterialBench(payload: MaterialBenchPayload, context: TaskContext): Promise<Record<string, unknown>> {
  const cv = await loadOpenCV();
  const materials = benchMaterials(payload.materialCount);
  const availableBytes = payload.availableBytes ?? context.availableBytes;
  const taskContext: TaskContext = {
    threads: context.threads, availableBytes, reserve: context.reserve, map: context.map,
    checkCancelled: () => context.checkCancelled(),
  };
  const result: Record<string, unknown> = {
    threads: context.threads, available_bytes_task: context.availableBytes ?? null, available_bytes_used: availableBytes ?? null,
    hardware_concurrency: navigator.hardwareConcurrency,
  };
  if (payload.kind === "candidate") {
    const layerCount = payload.layerCount!;
    const config = MaterialCandidateCacheConfig.persistedForBudget(payload.candidateBudget);
    let start = performance.now();
    const runtime = await buildMaterialCandidateRuntime(cv, {
      materials, layerCount, layerHeightMm: 0.08, substrate: "white", config,
    }, taskContext);
    result.build_s = seconds(start);
    result.available_bytes_after_build = context.availableBytes ?? null;
    result.candidate_count = runtime.validCellCount;
    result.build_worker_count = runtime.metadata.build_worker_count;
    result.layer_dp_build = runtime.metadata.layer_dp_build ?? null;
    result.digest = {
      recipes: await sha256(runtime.candidateRecipes), srgb: await sha256(runtime.achievedSrgb),
      lab: await sha256(runtime.achievedLab), pinned: await sha256(runtime.pinnedMask),
    };
    start = performance.now();
    const key = await saveMaterialCandidateRuntime(runtime, { cacheRoot: payload.cacheRoot });
    result.save_s = seconds(start);
    result.npz_bytes = (await readLargeFile(key))?.record.size ?? null;
    start = performance.now();
    const loaded = await loadMaterialCandidateRuntime(materials, layerCount, 0.08, "white", {
      candidateBudget: payload.candidateBudget, cacheRoot: payload.cacheRoot,
    });
    result.load_s = seconds(start);
    result.loaded_same = loaded !== null
      && await sha256(loaded.candidateRecipes) === (result.digest as Record<string, string>).recipes
      && await sha256(loaded.achievedLab) === (result.digest as Record<string, string>).lab;
    return result;
  }

  const minimum = payload.minLayerCount!;
  const maximum = payload.maxLayerCount!;
  const config = new DynamicMaterialSolveConfig(minimum, maximum, 0.0);
  const targets = benchTargets(payload.targetSide!);
  const options = { materialCandidateBudget: payload.candidateBudget, catalogCacheRoot: payload.cacheRoot, context: taskContext };
  let start = performance.now();
  const built = await prepareDynamicMaterialCatalog(cv, materials, 0, 0.08, "white", config, options);
  result.catalog_build_s = seconds(start);
  const catalog = built.catalog as DynamicCandidateCatalog;
  result.catalog_cache_hit = built.cache_hit;
  result.catalog_rows_before_dedup = built.candidate_count_before_dedup;
  result.catalog_rows = catalog.score_srgb.length / 3;
  result.catalog_digest = { srgb: await sha256(catalog.score_srgb), recipes: await sha256(catalog.print_recipes) };
  start = performance.now();
  const again = await prepareDynamicMaterialCatalog(cv, materials, 0, 0.08, "white", config, options);
  result.catalog_load_s = seconds(start);
  result.catalog_load_hit = again.cache_hit;
  start = performance.now();
  const solved = await solveDynamicMaterialColors(
    cv, { data: targets, shape: [targets.length / 3, 3] }, materials, 0, 0.08, "white", config, null, options);
  result.solve_s = seconds(start);
  result.target_count = targets.length / 3;
  result.engine = solved.engine;
  const width = 4 + maximum;
  const selected = new Int32Array(solved.matches.length * width);
  const deltas = new Float64Array(solved.matches.length);
  solved.matches.forEach((match, i) => {
    const s = match.selected;
    selected.set([...s.matched_srgb, s.actual_layer_count, ...s.print_recipe_bottom_to_top], i * width);
    deltas[i] = s.delta_e00;
  });
  result.selected_digest = await sha256(selected);
  result.mean_delta_e00 = deltas.reduce((a, b) => a + b, 0) / Math.max(1, deltas.length);
  return result;
}
