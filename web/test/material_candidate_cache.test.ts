// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_candidate_cache.py (core/material_candidate_cache.py), generated once. Upstream
// built seven small candidate runtimes (exact enumeration with and without execution blocks, the streaming
// replacement branch with and without a pool multiplier, a budget below the material count, the layer DP branch,
// and a deep stack that is still enumerated exactly) and saved them with save_material_candidate_runtime into
// tests/fixtures/material_candidate_cache/cache_root/_solver_cache.
//
// Pass criteria, fixed before the implementation was written (level E: these arrays choose recipes):
// - Constants, MaterialCandidateCacheConfig (every factory, the derived pool multiplier, uses_layer_dp) and
//   _candidate_cache_parameters: equal.
// - _chunk_counts, _lab_cell_keys, _anchor_candidate_recipes and _coverage_selected_recipes: equal.
// - build_material_candidate_runtime: candidate_recipes, achieved_srgb, achieved_lab (float32 bits) and pinned_mask
//   equal to the arrays in upstream's saved .npz, bit for bit; the same with a TaskContext that runs the prediction
//   chunks as tasks. Metadata saved by the Web code: the same .meta.json text as upstream's, without cache_id,
//   built_at, build_worker_count and layer_dp_build.elapsed_seconds (ids, times and the worker count differ).
// - Loading upstream's files with the build parameters finds them (and not with the default persisted config);
//   lookup (hue 0/>0, coherence 0/>0, inverse refinement on/off, permuted user order) and lookup_top_k: matched
//   sRGB, recipes (int32) and ΔE equal bit for bit; errors: same type and message; empty lookup shapes.
// Behaviour from the source (no reference): save then load gives the same arrays; saving the same parameters
// again reuses the record and its cache_id; other parameters, wrong shapes or a missing file load as null;
// metadata-only load; delete removes both files. A build with a TaskContext reserves memory and releases all of it.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  HYBRID_CANDIDATE_ALGORITHM_VERSION, HYBRID_CANDIDATE_SCHEMA_VERSION, LEGACY_PERSISTED_CANDIDATE_BUDGET,
  MAX_PERSISTED_CANDIDATE_BUDGET, DEFAULT_PERSISTED_CANDIDATE_BUDGET, MaterialCandidateCacheConfig,
  MaterialCandidateRuntime, PREVIEW_SAFE_CANDIDATE_BUDGET, QUALITY_8M_CANDIDATE_BUDGET,
  RECOMMENDED_PERSISTED_CANDIDATE_BUDGET, anchorCandidateRecipes, buildMaterialCandidateRuntime,
  candidateCacheFilePath, candidateCacheParameters, candidatePoolMultiplierForBudget, chunkCounts,
  coverageSelectedRecipes, deleteMaterialCandidateRuntime, labCellKeys, loadMaterialCandidateRuntime,
  loadMaterialCandidateRuntimeMetadata, saveMaterialCandidateRuntime,
} from "../src/core/material_candidate_cache";
import type { MaterialParams } from "../src/core/material_color_solver";
import { nativeOpenCV } from "../src/core/native_reference";
import { publishLargeFile, readLargeFile } from "../src/engine/large_files";
import { writeFile } from "../src/engine/storage";
import { type TaskContext, loadTask } from "../src/engine/tasks";
import { type NpzFile, loadNpz, saveNpz } from "../src/lib/npy";
import { type JsonValue, pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";
import type { OpenCV } from "../src/wasm/opencv";

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_candidate_cache/", import.meta.url));
const cacheFiles = join(fixtures, "cache_root", "_solver_cache");
const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;
const UPSTREAM_ROOT = "upstream_candidates";

const materials: MaterialParams[] = expected.materials.map((m: any) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb),
  material_type: m.material_type,
}));
const pick = (indices: number[]) => indices.map((i) => materials[i]!);
const configOf = (json: any) => new MaterialCandidateCacheConfig(json);
const plain = (value: unknown) => JSON.parse(pyJsonDumps(value));

async function errorOf(call: () => unknown): Promise<[string, string] | null> {
  try {
    await call();
    return null;
  } catch (error) {
    const { name, message } = error as Error;
    return [name.replace(/^Py/, ""), message];
  }
}

function upstreamNpz(file: string): NpzFile {
  return loadNpz(new Uint8Array(readFileSync(join(cacheFiles, file))));
}

/** Upstream's metadata text without the values that differ between runs. */
function stableMetadata(metadata: JsonValue): string {
  const { cache_id: _id, built_at: _at, build_worker_count: _workers, ...rest } = metadata as Record<string, JsonValue>;
  if (rest.layer_dp_build !== undefined) {
    const { elapsed_seconds: _seconds, ...build } = rest.layer_dp_build as Record<string, JsonValue>;
    rest.layer_dp_build = build;
  }
  return pyJsonDumps(rest, { ensureAscii: false, indent: 2 });
}

function expectRuntimeArrays(runtime: MaterialCandidateRuntime, file: string, label: string): void {
  const npz = upstreamNpz(file);
  const recipes = npz.get("candidate_recipes");
  expect(recipes.dtype, label).toBe("uint8");
  expect(runtime.candidateRecipes.length / runtime.layerCount, label).toBe(recipes.shape[0]);
  expect([...runtime.candidateRecipes], label).toEqual([...(recipes.data as Uint8Array)]);
  expect([...runtime.achievedSrgb], label).toEqual([...(npz.get("achieved_srgb").data as Uint8Array)]);
  const lab = npz.get("achieved_lab").data as Float32Array;
  expect(runtime.achievedLab).toBeInstanceOf(Float32Array);
  expect([...new Uint32Array(runtime.achievedLab.slice().buffer)], label).toEqual([...new Uint32Array(lab.slice().buffer)]);
  expect([...runtime.pinnedMask], label).toEqual([...(npz.get("pinned_mask").data as Uint8Array)]);
}

let cv: OpenCV;
beforeAll(async () => {
  cv = await nativeOpenCV();
  for (const name of readdirSync(cacheFiles).sort()) {
    await publishLargeFile(
      `${UPSTREAM_ROOT}/_solver_cache/${name}`, await writeFile(new Uint8Array(readFileSync(join(cacheFiles, name)))),
    );
  }
});

describe("configuration", () => {
  it("constants", () => {
    expect({
      PREVIEW_SAFE_CANDIDATE_BUDGET, LEGACY_PERSISTED_CANDIDATE_BUDGET, QUALITY_8M_CANDIDATE_BUDGET,
      RECOMMENDED_PERSISTED_CANDIDATE_BUDGET, MAX_PERSISTED_CANDIDATE_BUDGET, DEFAULT_PERSISTED_CANDIDATE_BUDGET,
      HYBRID_CANDIDATE_SCHEMA_VERSION, HYBRID_CANDIDATE_ALGORITHM_VERSION,
    }).toEqual(expected.configs.constants);
  });

  it("factories, derived multipliers and uses_layer_dp", () => {
    const c = expected.configs;
    expect({ ...MaterialCandidateCacheConfig.previewSafe() }).toEqual(c.named.preview_safe);
    expect({ ...MaterialCandidateCacheConfig.defaultPersisted() }).toEqual(c.named.default_persisted);
    expect({ ...MaterialCandidateCacheConfig.quality8m() }).toEqual(c.named.quality_8m);
    expect({ ...MaterialCandidateCacheConfig.recommendedPersisted() }).toEqual(c.named.recommended_persisted);
    expect({ ...MaterialCandidateCacheConfig.maxPersisted() }).toEqual(c.named.max_persisted);
    for (const [budget, json] of c.persisted_for_budget) {
      expect({ ...MaterialCandidateCacheConfig.persistedForBudget(budget) }).toEqual(json);
    }
    for (const [budget, json] of c.plain) {
      expect({ ...new MaterialCandidateCacheConfig({ candidate_budget: budget }) }).toEqual(json);
    }
    for (const [multiplier, json] of c.explicit_multiplier) {
      expect({ ...new MaterialCandidateCacheConfig({ candidate_budget: 1000, candidate_pool_multiplier: multiplier }) })
        .toEqual(json);
    }
    for (const [threshold, layers, uses] of c.uses_layer_dp) {
      expect(new MaterialCandidateCacheConfig({ candidate_budget: 10, layer_dp_min_layer_count: threshold })
        .usesLayerDp(layers)).toBe(uses);
    }
    for (const [budget, multiplier] of expected.helpers.pool_multiplier) {
      expect(candidatePoolMultiplierForBudget(budget)).toBe(multiplier);
    }
  });

  it("cache parameters", async () => {
    for (const p of expected.parameters) {
      const config = p.config === null ? null : configOf(p.config);
      const actual = await candidateCacheParameters(
        pick(p.materials), p.layer_count, p.layer_height_mm, p.substrate, p.candidate_budget, config,
      );
      expect(plain(actual)).toEqual(p.parameters);
    }
    // Python floats stay floats: layer_height_mm 1.0 and the DP cell.
    const last = expected.parameters.at(-1);
    const text = pyJsonDumps(await candidateCacheParameters(
      pick(last.materials), last.layer_count, last.layer_height_mm, last.substrate, last.candidate_budget,
      configOf(last.config),
    ));
    expect(text).toContain('"layer_height_mm": 1.0');
  });
});

describe("helpers", () => {
  it("chunk counts, Lab cell keys and anchors", () => {
    const h = expected.helpers;
    for (const [total, size, counts] of h.chunk_counts) expect(chunkCounts(total, size)).toEqual(counts);
    const lab = Float32Array.from(h.lab);
    for (const [grid, keys] of h.lab_cell_keys) expect([...labCellKeys(lab, grid)]).toEqual(keys);
    for (const a of h.anchors) {
      const anchors = anchorCandidateRecipes({ materialCount: a.m, layerCount: a.n, budget: a.budget, recipeDtype: "uint8" });
      expect(anchors).toBeInstanceOf(Uint8Array);
      expect([anchors.length / a.n, a.n]).toEqual(a.shape);
      expect([...anchors]).toEqual(a.recipes);
    }
  });

  it("coverage selection", () => {
    for (const c of expected.coverage) {
      const result = coverageSelectedRecipes(cv, {
        initial: { recipes: Uint16Array.from(c.initial_recipes), pinnedMask: Uint8Array.from(c.initial_pinned) },
        materials: pick(c.materials), layerHeightMm: c.layer_height_mm, substrate: c.substrate,
        config: configOf(c.config),
      });
      expect(result.recipes).toBeInstanceOf(Uint16Array);
      expect(c.recipes_dtype).toBe("uint16");
      expect([...result.recipes]).toEqual(c.recipes);
      expect([...result.pinnedMask]).toEqual(c.pinned);
    }
  });
});

const builds = Object.entries(expected.builds) as [string, any][];

/** A TaskContext that runs the tasks here, one after the other, and checks the memory registrations. */
function fakeContext(threads: number): TaskContext & { reserved: number; peak: number; calls: number } {
  const context = {
    threads, reserved: 0, peak: 0, calls: 0,
    checkCancelled() {},
    reserve(bytes: number) {
      context.reserved += bytes;
      context.peak = Math.max(context.peak, context.reserved);
      expect(context.reserved).toBeGreaterThanOrEqual(0);
    },
    async map(name: string, payloads: readonly unknown[]) {
      const task = await loadTask(name);
      const results = [];
      for (const payload of payloads) {
        context.calls += 1;
        results.push(await task(structuredClone(payload), context as unknown as TaskContext));
      }
      return results;
    },
  };
  return context as unknown as TaskContext & { reserved: number; peak: number; calls: number };
}

describe.each(builds)("build %s", (name, b) => {
  const own = () => pick(b.materials);
  const config = () => configOf(b.config);
  const buildArgs = () => ({
    materials: own(), layerCount: b.layer_count, layerHeightMm: b.layer_height_mm, substrate: b.substrate,
    config: config(),
  });

  it("matches upstream's arrays and metadata", async () => {
    const runtime = await buildMaterialCandidateRuntime(cv, buildArgs());
    expect(runtime.validCellCount).toBe(b.candidate_count);
    expectRuntimeArrays(runtime, b.file, name);
    expect(Number.isInteger(runtime.metadata.build_worker_count)).toBe(true);
    expect(runtime.metadata.build_worker_count as number).toBeGreaterThan(0);
    const key = await saveMaterialCandidateRuntime(runtime, { cacheRoot: `web_${name}` });
    const webMeta = await (await readLargeFile(key.replace(/\.npz$/, ".meta.json")))!.file.text();
    const upstreamMeta = readFileSync(join(cacheFiles, b.file.replace(/\.npz$/, ".meta.json")), "utf8");
    expect(Object.keys(JSON.parse(webMeta))).toEqual(b.metadata_keys);
    expect(stableMetadata(pyJsonLoads(webMeta))).toBe(stableMetadata(pyJsonLoads(upstreamMeta)));
    expect(plain(pyJsonLoads(stableMetadata(pyJsonLoads(webMeta))))).toEqual(b.metadata);
  });

  it("gives the same result with a TaskContext", async () => {
    const context = fakeContext(3);
    const runtime = await buildMaterialCandidateRuntime(cv, buildArgs(), context);
    expectRuntimeArrays(runtime, b.file, `${name} (context)`);
    // dp3x11 streams a single chunk, which runs here rather than as a task.
    if (name !== "dp3x11") expect(context.calls).toBeGreaterThan(0);
    expect(context.peak).toBeGreaterThan(0);
    // The returned arrays stay registered until the task ends (recipes, sRGB, Lab and the pinned mask per row).
    const N = runtime.layerCount;
    const rows = runtime.candidateRecipes.length / N;
    const recipeBytes = runtime.candidateRecipes.BYTES_PER_ELEMENT;
    expect(context.reserved).toBeGreaterThanOrEqual(rows * (N * recipeBytes + 3 + 12 + 1));
    expect(context.reserved).toBeLessThanOrEqual(context.peak);
  });

  it("loads upstream's file", async () => {
    const args = [own(), b.layer_count, b.layer_height_mm, b.substrate] as const;
    const options = { candidateBudget: b.config.candidate_budget, cacheRoot: UPSTREAM_ROOT, config: config() };
    const loaded = await loadMaterialCandidateRuntime(...args, options);
    expect(loaded !== null).toBe(b.loaded);
    expect(loaded!.cacheId).toBe(b.file.slice("candidate-".length, -".npz".length));
    expectRuntimeArrays(loaded!, b.file, `${name} (loaded)`);
    expect(loaded!.metadata.candidate_count).toBe(b.candidate_count);
    const { config: _config, ...defaultOptions } = options;
    expect((await loadMaterialCandidateRuntime(...args, defaultOptions)) !== null).toBe(b.load_default_config);
    expect(await candidateCacheFilePath(...args, options)).toBe(`${UPSTREAM_ROOT}/_solver_cache/${b.file}`);
    const meta = await loadMaterialCandidateRuntimeMetadata(...args, options);
    expect(meta!.cacheFilePath).toBe(`${UPSTREAM_ROOT}/_solver_cache/${b.file}`);
    expect(meta!.cacheFileSizeBytes).toBe(readFileSync(join(cacheFiles, b.file)).length);
    expect(stableMetadata(meta!.metadata)).toBe(
      stableMetadata(pyJsonLoads(readFileSync(join(cacheFiles, b.file.replace(/\.npz$/, ".meta.json")), "utf8"))),
    );
  });
});

describe.each(builds.filter(([, b]) => b.lookup !== undefined))("lookups %s", (_name, b) => {
  const own = () => pick(b.materials);
  const permuted = () => pick(b.permuted);
  const targets = () => ({ data: Uint8Array.from(b.targets), shape: [b.targets.length / 3, 3] });
  let runtime: MaterialCandidateRuntime;

  beforeAll(async () => {
    runtime = (await loadMaterialCandidateRuntime(own(), b.layer_count, b.layer_height_mm, b.substrate, {
      candidateBudget: b.config.candidate_budget, cacheRoot: UPSTREAM_ROOT, config: configOf(b.config),
    }))!;
  });

  it("lookup", async () => {
    const metadata = runtime.metadata;
    for (const c of b.lookup) {
      runtime.metadata = {
        ...metadata,
        inverse_refinement: { ...(metadata.inverse_refinement as Record<string, JsonValue>), enabled: c.refine },
      };
      const [rgb, recipes, de] = await runtime.lookup(cv, targets(), c.permuted ? permuted() : own(), {
        hueWeight: c.hue_weight, neighborCoherence: c.neighbor_coherence,
      });
      const label = `refine ${c.refine} hue ${c.hue_weight} coherence ${c.neighbor_coherence} permuted ${c.permuted}`;
      expect([...rgb], label).toEqual(c.matched_rgb);
      expect(recipes).toBeInstanceOf(Int32Array);
      expect(c.recipes_dtype).toBe("int32");
      expect([...recipes], label).toEqual(c.recipes);
      expect([...de], label).toEqual(c.delta_e);
    }
    runtime.metadata = metadata;
    const one = await runtime.lookup(cv, { data: targets().data.subarray(0, 3), shape: [1, 3] }, permuted(), {
      hueWeight: 0.2,
    });
    expect(one.map((a) => [...a])).toEqual(b.lookup_single);
  });

  it("lookup_top_k", async () => {
    const t = targets().data;
    for (const c of b.lookup_top_k) {
      const suggestions = await runtime.lookupTopK(cv, { data: t.subarray(c.target * 3, c.target * 3 + 3), shape: [3] },
        permuted(), { topK: c.top_k, minSpacing: c.min_spacing });
      expect(suggestions.map((s) => [[...s.matched_rgb], [...s.recipe], s.delta_e])).toEqual(c.suggestions);
    }
  });

  it("errors and empty lookups", async () => {
    const t = targets();
    const m = own();
    const one = { data: t.data.subarray(0, 3), shape: [3] };
    const calls: Record<string, () => unknown> = {
      lookup_bad_shape: () => runtime.lookup(cv, { data: t.data.filter((_v, i) => i % 3 !== 2), shape: [t.shape[0]!, 2] }, m),
      lookup_1d: () => runtime.lookup(cv, one, m),
      lookup_wrong_palette: () => runtime.lookup(cv, t, m.slice(0, -1)),
      top_k_bad_shape: () => runtime.lookupTopK(cv, { data: t.data.subarray(0, 6), shape: [2, 3] }, m, { topK: 3, minSpacing: 1.0 }),
      top_k_zero: () => runtime.lookupTopK(cv, one, m, { topK: 0, minSpacing: 1.0 }),
      top_k_negative_spacing: () => runtime.lookupTopK(cv, one, m, { topK: 3, minSpacing: -1.0 }),
      top_k_wrong_palette: () => runtime.lookupTopK(cv, one, m.slice(0, -1), { topK: 3, minSpacing: 1.0 }),
    };
    for (const [label, call] of Object.entries(calls)) expect(await errorOf(call), label).toEqual(b.errors[label]);
    const empty = await runtime.lookup(cv, { data: new Uint8Array(0), shape: [0, 3] }, m);
    expect(empty.map((a) => [a.length, a.constructor.name])).toEqual(
      b.empty_lookup.map((s: any[]) => [0, { uint8: "Uint8Array", int32: "Int32Array", float64: "Float64Array" }[s.at(-1) as string]]),
    );
  });
});

describe("files", () => {
  const [, b] = builds.find(([n]) => n === "stream4x6_pool")!;
  const args = () => [pick(b.materials), b.layer_count, b.layer_height_mm, b.substrate] as const;
  const buildArgs = () => ({
    materials: pick(b.materials), layerCount: b.layer_count, layerHeightMm: b.layer_height_mm, substrate: b.substrate,
    config: configOf(b.config),
  });

  it("save, reload, reuse the record, misses and delete", async () => {
    const root = "candidate_files";
    const options = { candidateBudget: b.config.candidate_budget, cacheRoot: root, config: configOf(b.config) };
    expect(await loadMaterialCandidateRuntime(...args(), options)).toBeNull();
    expect(await loadMaterialCandidateRuntimeMetadata(...args(), options)).toBeNull();
    expect(await deleteMaterialCandidateRuntime(...args(), options)).toBe(false);

    const first = await buildMaterialCandidateRuntime(cv, buildArgs());
    const key = await saveMaterialCandidateRuntime(first, { cacheRoot: root });
    expect(key).toBe(`${root}/_solver_cache/candidate-${first.cacheId}.npz`);
    expect(first.metadata.candidate_count).toBe(first.validCellCount);
    const loaded = (await loadMaterialCandidateRuntime(...args(), options))!;
    expect(loaded.cacheId).toBe(first.cacheId);
    expect([...loaded.candidateRecipes]).toEqual([...first.candidateRecipes]);
    expect([...loaded.achievedSrgb]).toEqual([...first.achievedSrgb]);
    expect([...loaded.achievedLab]).toEqual([...first.achievedLab]);
    expect([...loaded.pinnedMask]).toEqual([...first.pinnedMask]);

    // The same parameters again: the existing record and its cache_id.
    const second = await buildMaterialCandidateRuntime(cv, buildArgs());
    expect(second.cacheId).not.toBe(first.cacheId);
    expect(await saveMaterialCandidateRuntime(second, { cacheRoot: root })).toBe(key);
    expect(second.cacheId).toBe(first.cacheId);

    // Other parameters: no record.
    expect(await loadMaterialCandidateRuntime(pick(b.materials), b.layer_count, 0.04, b.substrate, options)).toBeNull();
    expect(await loadMaterialCandidateRuntime(...args(), { ...options, candidateBudget: 501 })).toBeNull();

    // Wrong shapes and a missing array.
    const npzBytes = new Uint8Array(await (await readLargeFile(key))!.file.arrayBuffer());
    const npz = loadNpz(npzBytes);
    const arrays = Object.fromEntries(npz.files.map((n) => [n, npz.get(n)]));
    const putNpz = async (a: Parameters<typeof saveNpz>[0]) => publishLargeFile(key, await writeFile(saveNpz(a)));
    const pinned = arrays.pinned_mask!;
    await putNpz({ ...arrays, pinned_mask: { ...pinned, shape: [1, pinned.shape[0]!] } as typeof pinned });
    expect(await loadMaterialCandidateRuntime(...args(), options)).toBeNull();
    const { achieved_lab: _lab, ...withoutLab } = arrays;
    await putNpz(withoutLab);
    expect(await loadMaterialCandidateRuntime(...args(), options)).toBeNull();
    await putNpz(arrays);
    expect(await loadMaterialCandidateRuntime(...args(), options)).not.toBeNull();
    const meta = (await loadMaterialCandidateRuntimeMetadata(...args(), options))!;
    expect(meta.cacheFilePath).toBe(key);
    expect(meta.cacheFileSizeBytes).toBe((await readLargeFile(key))!.record.size);

    expect(await deleteMaterialCandidateRuntime(...args(), options)).toBe(true);
    expect(await readLargeFile(key)).toBeNull();
    expect(await readLargeFile(key.replace(/\.npz$/, ".meta.json"))).toBeNull();
    expect(await loadMaterialCandidateRuntime(...args(), options)).toBeNull();
    expect(await deleteMaterialCandidateRuntime(...args(), options)).toBe(false);
  });
});
