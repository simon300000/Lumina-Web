// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_cache.py (core/material_cache.py). Upstream built five small caches and saved
// them with save_material_solver_cache into tests/fixtures/material_cache/cache_root/_solver_cache; this test copies
// those exact files into the Web cache store (large files "solver_cache/<name>", see core/material_cache.ts) and
// loads them with the Web code.
//
// Pass criteria, fixed before the implementation was written (level E: these values choose recipes):
// - describe_palette, canonical_palette_order and the legacy enumeration keys: equal (floats bit for bit).
// - exhaustive_cache_build_policy and the exact-mode eligibility: equal.
// - load_material_solver_cache_with_fallback: the same grid for every build.
// - lookup (every hue_weight / neighbor_coherence case), lookup_top_k and lookup_candidates: matched sRGB, recipes
//   and their dtype, Lab and ΔE equal bit for bit; errors: same type and message.
// - list_cached_entries: the same entries (metadata, file names, sizes) in the same order.
// - Saving a loaded cache again finds the existing record, keeps its cache_id, and writes a .meta.json whose text is
//   byte-identical to upstream's file (json.dumps(indent=2, ensure_ascii=False)); the arrays read back are equal.
// Behaviour from the source (no reference): load misses (missing npz or meta, wrong color_precision, wrong shapes,
// other parameters, missing achieved_lab), fallback order, delete (also the exact record), removing every file.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  MaterialSolverCache, canonicalPaletteOrder, cacheFilePath, clearMaterialSolverCaches, deleteCachedEntry,
  describePalette, exhaustiveCacheBuildPolicy, isExactModeEligible, legacyMaterialEnumerationKey,
  listCachedEntries, loadMaterialSolverCache, loadMaterialSolverCacheWithFallback, saveMaterialSolverCache,
} from "../src/core/material_cache";
import type { MaterialParams } from "../src/core/material_color_solver";
import { nativeOpenCV } from "../src/core/native_reference";
import { listLargeFiles, publishLargeFile, readLargeFile } from "../src/engine/large_files";
import { writeFile } from "../src/engine/storage";
import { saveNpz, loadNpz } from "../src/lib/npy";
// Python floats (PyFloat) as JSON numbers, for comparing with the reference JSON.
import { pyJsonDumps } from "../src/lib/python_json";
import type { OpenCV } from "../src/wasm/opencv";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_cache/", import.meta.url));
const cacheFiles = join(fixtures, "cache_root", "_solver_cache");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const materials: MaterialParams[] = expected.materials.map((m: any) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb),
  material_type: m.material_type,
}));
const pick = (indices: number[]) => indices.map((i) => materials[i]!);

async function errorOf(call: () => unknown): Promise<[string, string] | null> {
  try {
    await call();
    return null;
  } catch (error) {
    const { name, message } = error as Error;
    return [name.replace(/^Py/, ""), message];
  }
}

async function copyUpstreamFiles(): Promise<void> {
  for (const name of readdirSync(cacheFiles).sort()) {
    await publishLargeFile(`solver_cache/${name}`, await writeFile(new Uint8Array(readFileSync(join(cacheFiles, name)))));
  }
}

let cv: OpenCV;
beforeAll(async () => {
  cv = await nativeOpenCV();
  await copyUpstreamFiles();
});

describe("descriptors", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  it.each(expected.descriptors.map((c: any, i: number) => [i, c]) as [number, any][])("palette %i", async (_i, c) => {
    const palette = pick(c.materials);
    expect(await canonicalPaletteOrder(palette)).toEqual(c.canonical_palette_order);
    expect(JSON.parse(pyJsonDumps(await describePalette(palette)))).toEqual(c.describe_palette);
    expect(await Promise.all(palette.map((m) => legacyMaterialEnumerationKey(m)))).toEqual(c.legacy_keys);
  });

  it("build policy and exact eligibility", () => {
    for (const [m, n, policy] of expected.policy) expect(exhaustiveCacheBuildPolicy(m, n)).toEqual(policy);
    for (const [m, n, eligible] of expected.exact_eligible) expect(isExactModeEligible(m, n)).toBe(eligible);
  });
});

const builds = Object.entries(expected.builds) as [string, any][]; // eslint-disable-line @typescript-eslint/no-explicit-any

describe.each(builds)("%s", (_name, b) => {
  const own = () => pick(b.materials);
  const permuted = () => pick(b.permuted);
  const grid = (): number => b.metadata.grid_resolution;
  const targets = () => ({ data: Uint8Array.from(b.targets), shape: [b.targets.length / 3, 3] });
  let cache: MaterialSolverCache;

  beforeAll(async () => {
    const loaded = await loadMaterialSolverCache(own(), b.layer_count, b.layer_height_mm, b.substrate, {
      gridResolution: grid(),
    });
    expect(loaded).not.toBeNull();
    cache = loaded!;
  });

  it("loads the upstream file", async () => {
    expect(cache.mode).toBe(b.mode);
    expect(cache.validCellCount).toBe(b.valid_cell_count);
    const [, actualGrid] = await loadMaterialSolverCacheWithFallback(
      own(), b.layer_count, b.layer_height_mm, b.substrate, { gridResolution: 64 },
    );
    expect(actualGrid).toBe(b.fallback_grid);
  });

  it("lookup", async () => {
    for (const c of b.lookup) {
      const [rgb, recipes, de] = await cache.lookup(cv, targets(), c.permuted ? permuted() : own(), {
        hueWeight: c.hue_weight, neighborCoherence: c.neighbor_coherence,
      });
      const label = `hue ${c.hue_weight} coherence ${c.neighbor_coherence} permuted ${c.permuted}`;
      expect([...rgb], label).toEqual(c.matched_rgb);
      expect([...recipes], label).toEqual(c.recipes);
      expect(recipes).toBeInstanceOf(Int32Array);
      expect(c.recipes_dtype).toBe("int32");
      expect([...de], label).toEqual(c.delta_e);
    }
  });

  it("lookup_top_k", async () => {
    const t = targets().data;
    for (const c of b.lookup_top_k) {
      const suggestions = await cache.lookupTopK(cv, { data: t.subarray(c.target * 3, c.target * 3 + 3), shape: [3] },
        permuted(), { topK: c.top_k, minSpacing: c.min_spacing });
      expect(suggestions.map((s) => [[...s.matched_rgb], [...s.recipe], s.delta_e])).toEqual(c.suggestions);
    }
  });

  it("lookup_candidates", async () => {
    const t = targets().data.subarray(0, 12 * 3);
    for (const c of b.lookup_candidates) {
      const r = await cache.lookupCandidates(cv, { data: t, shape: [12, 3] }, permuted(), { k: c.k });
      expect([12, r.k, 3]).toEqual(c.shape);
      expect([...r.rgb]).toEqual(c.rgb);
      expect([...r.lab]).toEqual(c.lab);
      expect([...r.recipes]).toEqual(c.recipes);
      expect([...r.deltaE]).toEqual(c.delta_e);
    }
  });

  it("errors and empty lookups", async () => {
    const t = targets();
    const m = own();
    const twoColumns = { data: t.data.filter((_v, i) => i % 3 !== 2), shape: [t.shape[0]!, 2] };
    const calls: Record<string, () => unknown> = {
      lookup_bad_shape: () => cache.lookup(cv, twoColumns, m),
      lookup_wrong_palette: () => cache.lookup(cv, t, m.slice(0, -1)),
      top_k_bad_shape: () => cache.lookupTopK(cv, { data: t.data.subarray(0, 6), shape: [2, 3] }, m),
      top_k_zero: () => cache.lookupTopK(cv, { data: t.data.subarray(0, 3), shape: [3] }, m, { topK: 0 }),
      top_k_negative_spacing: () =>
        cache.lookupTopK(cv, { data: t.data.subarray(0, 3), shape: [3] }, m, { minSpacing: -1.0 }),
      candidates_wrong_palette: () => cache.lookupCandidates(cv, t, [...m].reverse().slice(0, -1)),
    };
    for (const [label, call] of Object.entries(calls)) expect(await errorOf(call), label).toEqual(b.errors[label]);
    const empty = await cache.lookup(cv, { data: new Uint8Array(0), shape: [0, 3] }, m);
    expect(empty.map((a) => [a.length, a.constructor.name])).toEqual(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      b.empty_lookup.map((s: any[]) => [0, { uint8: "Uint8Array", int32: "Int32Array", float64: "Float64Array" }[s.at(-1) as string]]),
    );
  });
});

describe("files", () => {
  it("list_cached_entries", async () => {
    const entries = await listCachedEntries();
    expect(entries.map(({ cache_file_path: p, cache_meta_path: q, ...rest }) => {
      expect(p).toMatch(/^solver_cache\/solver-[0-9a-f]{32}\.npz$/);
      expect(q).toBe(String(p).replace(/\.npz$/, ".meta.json"));
      return JSON.parse(pyJsonDumps(rest));
    })).toEqual(expected.listing);
  });

  it("saving a loaded cache keeps the record, the cache_id and upstream's metadata text", async () => {
    for (const [, b] of builds) {
      const m = pick(b.materials);
      const loaded = (await loadMaterialSolverCache(m, b.layer_count, b.layer_height_mm, b.substrate, {
        gridResolution: b.metadata.grid_resolution,
      }))!;
      const originalMeta = readFileSync(join(cacheFiles, b.file.replace(/\.npz$/, ".meta.json")), "utf8");
      const originalNpz = loadNpz(new Uint8Array(readFileSync(join(cacheFiles, b.file))));
      const key = await saveMaterialSolverCache(loaded);
      expect(key).toBe(`solver_cache/${b.file}`);
      const meta = await readLargeFile(key.replace(/\.npz$/, ".meta.json"));
      expect(await meta!.file.text()).toBe(originalMeta);
      const written = loadNpz(new Uint8Array(await (await readLargeFile(key))!.file.arrayBuffer()));
      for (const name of originalNpz.files) {
        const a = originalNpz.get(name);
        const w = written.get(name);
        // Recipes are saved with their in-memory dtype; loading turns them into uint8 either way.
        if (name !== "recipes") expect(w.dtype, name).toBe(a.dtype);
        expect(w.shape, name).toEqual(a.shape);
        expect(Array.from(w.data as ArrayLike<number>), name).toEqual(Array.from(a.data as ArrayLike<number>));
      }
    }
  });

  it("load misses and fallback", async () => {
    const root = "misses";
    const [, b] = builds.find(([n]) => n === "bucket3x6black")!;
    const m = pick(b.materials);
    const args = [m, b.layer_count, b.layer_height_mm, b.substrate] as const;
    const source = (await loadMaterialSolverCache(...args, { gridResolution: 64 }))!;
    const options = { gridResolution: 64, cacheRoot: root };
    expect(await loadMaterialSolverCache(...args, options)).toBeNull();
    const key = await saveMaterialSolverCache(source, { cacheRoot: root });
    expect(key.startsWith(`${root}/_solver_cache/solver-`)).toBe(true);
    expect(await cacheFilePath(...args, options)).toBe(key);
    expect((await loadMaterialSolverCache(...args, options))!.cacheId).toBe(source.cacheId);
    // Other parameters: no record, so a new opaque path; another grid falls back to the one on disk.
    expect(await loadMaterialSolverCache(...args, { ...options, gridResolution: 128 })).toBeNull();
    expect(await cacheFilePath(...args, { ...options, gridResolution: 128 })).not.toBe(key);
    const [fallback, grid] = await loadMaterialSolverCacheWithFallback(...args, { ...options, gridResolution: 256 });
    expect(grid).toBe(64);
    expect(fallback!.cacheId).toBe(source.cacheId);
    expect(await loadMaterialSolverCache(m, b.layer_count, 0.08, b.substrate, options)).toBeNull();

    const metaKey = key.replace(/\.npz$/, ".meta.json");
    const metaText = await (await readLargeFile(metaKey))!.file.text();
    const putMeta = async (text: string) => publishLargeFile(metaKey, await writeFile(text));
    const putNpz = async (arrays: Parameters<typeof saveNpz>[0]) => publishLargeFile(key, await writeFile(saveNpz(arrays)));
    await putMeta(metaText.replace('"continuous_lab"', '"quantized"'));
    expect(await loadMaterialSolverCache(...args, options)).toBeNull();
    await putMeta(metaText);
    const npzBytes = new Uint8Array(await (await readLargeFile(key))!.file.arrayBuffer());
    const npz = loadNpz(npzBytes);
    const arrays = Object.fromEntries(npz.files.map((name) => [name, npz.get(name)]));
    const { achieved_lab: _lab, ...withoutLab } = arrays;
    await putNpz(withoutLab);
    expect(await loadMaterialSolverCache(...args, options)).toBeNull();
    const centers = arrays.center_delta_e!;
    await putNpz({ ...arrays, center_delta_e: { ...centers, shape: [1, centers.shape[0]!] } as typeof centers });
    expect(await loadMaterialSolverCache(...args, options)).toBeNull();
    await putNpz(arrays);
    expect(await loadMaterialSolverCache(...args, options)).not.toBeNull();

    expect(await deleteCachedEntry(...args, options)).toBe(true);
    expect(await loadMaterialSolverCache(...args, options)).toBeNull();
    expect(await deleteCachedEntry(...args, options)).toBe(false);
  });

  it("delete also removes the exact record, and clearing removes every file", async () => {
    const root = "deletes";
    const [, exact] = builds.find(([n]) => n === "exact4x5")!;
    const [, bucket] = builds.find(([n]) => n === "bucket4x5g16")!;
    const m = pick(exact.materials);
    const args = [m, exact.layer_count, exact.layer_height_mm, exact.substrate] as const;
    for (const grid of [0, 16]) {
      const c = (await loadMaterialSolverCache(...args, { gridResolution: grid }))!;
      await saveMaterialSolverCache(c, { cacheRoot: root });
    }
    expect(bucket.metadata.grid_resolution).toBe(16);
    expect((await listCachedEntries(root)).length).toBe(2);
    expect(await deleteCachedEntry(...args, { gridResolution: 16, cacheRoot: root })).toBe(true);
    expect(await listCachedEntries(root)).toEqual([]);
    expect(await clearMaterialSolverCaches()).toBeGreaterThan(0);
    expect(await listLargeFiles("solver_cache/")).toEqual([]);
  });
});
