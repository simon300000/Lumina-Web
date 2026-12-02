// SPDX-License-Identifier: AGPL-3.0-only
// References: tools/oracle/gen_material_cache.py (five small builds, saved by upstream as .npz files in
// tests/fixtures/material_cache/cache_root/_solver_cache) and tools/oracle/gen_material_cache_build.py (larger builds
// with several chunks, grid 2048 and a forced exact table, recorded by array_digest; build.json).
//
// Pass criteria, fixed before the implementation was written (level E: the cache tables choose recipes):
// - Every array of the built cache (lab_centers, recipes, achieved_srgb, achieved_lab, center_delta_e,
//   uniform_recipes, uniform_achieved_srgb) has upstream's dtype, shape and bytes (array_digest, or equal to the
//   arrays of the saved .npz files).
// - The metadata without cache_id, built_at and build_time_seconds is equal (with Python's int/float types:
//   compared through pyJsonDumps), and the progress calls without elapsed_seconds are equal.
// - Validation errors: same type and message.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { MaterialSolverCache, buildMaterialSolverCache } from "../src/core/material_cache";
import type { MaterialParams } from "../src/core/material_color_solver";
import { nativeOpenCV } from "../src/core/native_reference";
import { loadNpz } from "../src/lib/npy";
import { pyJsonDumps } from "../src/lib/python_json";
import type { OpenCV } from "../src/wasm/opencv";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_cache/", import.meta.url));
/* eslint-disable @typescript-eslint/no-explicit-any */
const small = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;
const large = JSON.parse(readFileSync(join(fixtures, "build.json"), "utf8")) as any;

const params = (m: any): MaterialParams => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb), material_type: null,
});
const smallMaterials: MaterialParams[] = small.materials.map(params);
const largeMaterials: MaterialParams[] = large.materials.map(params);

const DESCR: Record<string, string> = { uint8: "|u1", int8: "|i1", float32: "<f4" };
const ARRAYS = [
  "lab_centers", "recipes", "achieved_srgb", "achieved_lab", "center_delta_e", "uniform_recipes", "uniform_achieved_srgb",
] as const;

/** (dtype, shape, data) of each array of a built cache. */
function arraysOf(cache: MaterialSolverCache): Record<string, { dtype: string; shape: number[]; data: ArrayBufferView }> {
  const K = cache.validCellCount;
  const N = cache.layerCount;
  return {
    lab_centers: { dtype: "float32", shape: [K, 3], data: cache.labCenters },
    recipes: { dtype: cache.recipes instanceof Int8Array ? "int8" : "uint8", shape: [K, N], data: cache.recipes },
    achieved_srgb: { dtype: "uint8", shape: [K, 3], data: cache.achievedSrgb },
    achieved_lab: { dtype: "float32", shape: [K, 3], data: cache.achievedLab },
    center_delta_e: { dtype: "float32", shape: [K], data: cache.centerDeltaE },
    uniform_recipes: cache.uniformRecipes,
    uniform_achieved_srgb: cache.uniformAchievedSrgb,
  };
}

function digest({ dtype, shape, data }: { dtype: string; shape: number[]; data: ArrayBufferView }): string {
  return createHash("sha256").update(`${DESCR[dtype]}|${shape.join(",")}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

const withoutTimes = (metadata: Record<string, unknown>) => {
  const { cache_id: _id, built_at: _at, build_time_seconds: _time, ...rest } = metadata;
  return JSON.parse(pyJsonDumps(rest));
};

async function build(materials: MaterialParams[], b: any) {
  const calls: unknown[] = [];
  const cache = await buildMaterialSolverCache(cv, materials, b.layer_count, b.layer_height_mm, b.substrate, {
    gridResolution: b.kwargs.grid_resolution, mode: b.kwargs.mode,
    progressCallback: (fraction, info) => {
      const { elapsed_seconds: _elapsed, ...rest } = info;
      calls.push([fraction, rest]);
    },
  });
  return { cache, calls };
}

let cv: OpenCV;
beforeAll(async () => {
  cv = await nativeOpenCV();
});

describe("small builds against upstream's saved files", () => {
  it.each(Object.entries(small.builds) as [string, any][])("%s", async (_name, b) => {
    const { cache, calls } = await build(b.materials.map((i: number) => smallMaterials[i]), b);
    expect(calls).toEqual(b.progress);
    expect(withoutTimes(cache.metadata)).toEqual(b.metadata);
    const saved = loadNpz(new Uint8Array(readFileSync(join(fixtures, "cache_root", "_solver_cache", b.file))));
    const arrays = arraysOf(cache);
    for (const name of ARRAYS) {
      const expected = saved.get(name);
      expect(arrays[name]!.dtype, name).toBe(expected.dtype);
      expect(arrays[name]!.shape, name).toEqual(expected.shape);
      expect(Array.from(arrays[name]!.data as unknown as ArrayLike<number>), name)
        .toEqual(Array.from(expected.data as ArrayLike<number>));
    }
  });
});

describe("larger builds", () => {
  it.each(large.builds.map((b: any) => [b.name, b]) as [string, any][])("%s", async (_name, b) => {
    const { cache, calls } = await build(largeMaterials.slice(0, b.materials), b);
    expect(calls).toEqual(b.progress);
    expect(withoutTimes(cache.metadata)).toEqual(b.metadata);
    const arrays = arraysOf(cache);
    for (const name of ARRAYS) {
      const a = arrays[name]!;
      const width = a.shape.slice(1).reduce((x, y) => x * y, 1);
      expect(Array.from(a.data as unknown as ArrayLike<number>).slice(0, 5 * width), name)
        .toEqual(b.head[name].flat());
      expect(digest(a), name).toBe(b.digests[name]);
    }
  }, 120_000);

  it("validation errors", async () => {
    for (const [count, layers, height, substrate, kwargs, error] of large.errors) {
      let result: [string, string] | null = null;
      try {
        await buildMaterialSolverCache(cv, largeMaterials.slice(0, count), layers, height, substrate, {
          gridResolution: kwargs.grid_resolution, mode: kwargs.mode,
        });
      } catch (e) {
        result = [(e as Error).name.replace(/^Py/, ""), (e as Error).message];
      }
      expect(result, JSON.stringify([count, layers, height, substrate, kwargs])).toEqual(error);
    }
  });
});
