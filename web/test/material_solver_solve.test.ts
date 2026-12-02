// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_solver_solve.py (core/material_color_solver.py, solver part):
// tests/fixtures/material_solver_solve/expected.json and mapping_large_rows.bin.
//
// Pass criteria, fixed before the implementation was written (level E):
// - Every choice is equal: recipes, matched sRGB, the number and order of suggestions, the deduplicated indices,
//   splits, chunk sizes, padded recipes, the pixel mapping (SHA-256 of the result bytes for the large image) and the
//   integer statistics (white_material_index, applied, improved_pixels, per_k_improved). Recipe dtypes as upstream
//   (int32 results, int8 enumerated recipes, with int8 wrap-around above 127 materials).
// - delta_e (beam, MITM, suggestions, not-worse) and the mean/max statistics are equal as float64: they are square
//   roots of sums of squared differences of OpenCV's float32 Lab values (bit-identical, see
//   material_solver_basics.test.ts), added in NumPy's order, so nothing is left to libm.
// - _compute_material_affines: `a` (one exp) at most 2 ulp from the reference (Math.exp is not the same libm);
//   `b` and the enumerated alpha/beta (products of up to 3 layers, values in [0, 1]) within 1e-15 absolute.
// - _resolve_alpha_cutoff: equal values.
// - Errors: the same Python error type and message.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type MaterialParams, computeMaterialAffines, ensureNotWorseThanSmallerN, enumerateCumulativeAffines,
  greedyLabSpacingDedup, mapPixelsToMaterials, mitmChunkSizeFor, padWithWhiteBottom, pickMitmSplit,
  resolveAlphaCutoff, solveImageColors, solveImageColorsOptimal, suggestColorsForTarget,
} from "../src/core/material_color_solver";
import { nativeOpenCV } from "../src/core/native_reference";
import type { OpenCV } from "../src/wasm/opencv";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_solver_solve/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;
const H = expected.helpers;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const palettes: Record<string, MaterialParams[]> = Object.fromEntries(Object.entries(expected.palettes).map(([name, list]: [string, any]) => [
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  name, list.map((m: any) => ({
    name: m.name, directory_name: m.name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
    C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb), material_type: null,
  })),
]));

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
  const bad = reference.map((value, i) => i).filter((i) => ulps(actual[i]!, reference[i]!) > max);
  expect(bad.slice(0, 5).map((i) => [i, actual[i], reference[i]])).toEqual([]);
}

function expectAbs(actual: ArrayLike<number>, reference: number[], max: number): void {
  expect(actual.length).toBe(reference.length);
  const bad = reference.map((value, i) => i).filter((i) => !(Math.abs(actual[i]! - reference[i]!) <= max));
  expect(bad.slice(0, 5).map((i) => [i, actual[i], reference[i]])).toEqual([]);
}

type Outcome = { value: unknown } | { error: [string, string] };

async function outcome(fn: () => unknown): Promise<Outcome> {
  try {
    return { value: await fn() };
  } catch (error) {
    const { name, message } = error as Error;
    return { error: [name.replace(/^Py/, ""), message] };
  }
}

/** The error part of a reference case, or the value. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const reference = (c: any): Outcome => ("error" in c ? { error: c.error } : { value: c.value });

function triple([matched, recipes, deltaE]: [Uint8Array, Int32Array, Float64Array], layers: number): unknown {
  return {
    matched: [...matched], matched_dtype: matched instanceof Uint8Array ? "uint8" : "?",
    recipes: [...recipes], recipes_shape: [recipes.length / layers, layers],
    recipes_dtype: recipes instanceof Int32Array ? "int32" : "?", delta_e: [...deltaE],
  };
}

const sha256 = (array: ArrayBufferView) =>
  createHash("sha256").update(new Uint8Array(array.buffer, array.byteOffset, array.byteLength)).digest("hex");

let cv: OpenCV;
beforeAll(async () => {
  cv = await nativeOpenCV();
});

describe("material_color_solver: beam search", () => {
  it("solve_image_colors", async () => {
    for (const c of expected.beam) {
      if (c.label !== undefined) continue;
      const result = await outcome(() => triple(solveImageColors(
        cv, Uint8Array.from(c.colors), palettes[c.palette]!, c.layer_count, c.h, c.substrate, c.beam_width,
      ), c.layer_count));
      expect([c.palette, c.layer_count, result]).toEqual([c.palette, c.layer_count, reference(c)]);
    }
  }, 120_000);

  it("solve_image_colors: empty input and errors", async () => {
    const p4 = palettes.p4!;
    const empty = new Uint8Array(0);
    const calls: Record<string, () => unknown> = {
      empty: () => triple(solveImageColors(cv, empty, p4, 6), 6),
      layers_4: () => triple(solveImageColors(cv, empty, p4, 4), 4),
      layers_31: () => triple(solveImageColors(cv, empty, p4, 31), 31),
      no_materials: () => triple(solveImageColors(cv, empty, [], 5), 5),
      height: () => triple(solveImageColors(cv, empty, p4, 5, 0.05), 5),
    };
    for (const c of expected.beam.filter((x: { label?: string }) => x.label !== undefined)) {
      expect([c.label, await outcome(calls[c.label]!)]).toEqual([c.label, reference(c)]);
    }
  });
});

describe("material_color_solver: MITM", () => {
  it("helpers", async () => {
    const affines = computeMaterialAffines(palettes.p4!, 0.08);
    expectUlps(affines.a, H.affines_p4.a, 2);
    expectAbs(affines.b, H.affines_p4.b, 1e-15);
    for (const c of H.enumerate_p4) {
      const [alpha, beta, recipes] = enumerateCumulativeAffines(affines, c.depth);
      expectAbs(alpha, c.alpha, 1e-15);
      expectAbs(beta, c.beta, 1e-15);
      expect([[...recipes], recipes instanceof Int8Array ? "int8" : "?", recipes.length / Math.max(c.depth, 1)])
        .toEqual([c.recipes, c.recipes_dtype, c.depth === 0 ? 0 : c.recipes_shape[0]]);
      expect(alpha.length / 3).toBe(c.recipes_shape[0]);
    }
    expect(await outcome(() => enumerateCumulativeAffines(affines, -1) && null)).toEqual(H.enumerate_negative);
    const wide = { a: new Float64Array(130 * 3).fill(0.5), b: new Float64Array(130 * 3).fill(0.1) };
    expect(await outcome(() => [...enumerateCumulativeAffines(wide, 1)[2]])).toEqual(H.enumerate_130);
    expect(Array.from({ length: 13 }, (_, i) => pickMitmSplit(i - 1, 4))).toEqual(H.pick_split);
    for (const c of H.resolve_cutoff) {
      expect(await outcome(() => resolveAlphaCutoff(affines, c.alpha_cutoff, c.buffer_layers)))
        .toEqual(reference(c));
    }
    for (const c of H.chunk_size_for) expect(mitmChunkSizeFor(c.k_bot, c.budget)).toBe(c.value);
  });

  it("solve_image_colors_optimal", async () => {
    for (const c of expected.optimal) {
      if (c.label !== undefined) continue;
      const options = { alphaCutoff: c.options.alpha_cutoff ?? null, bufferLayers: c.options.buffer_layers ?? 0 };
      const result = await outcome(() => triple(solveImageColorsOptimal(
        cv, Uint8Array.from(c.colors), palettes[c.palette]!, c.layer_count, c.h, c.substrate, options,
      ), c.layer_count));
      expect([c.palette, c.layer_count, c.options, result]).toEqual([c.palette, c.layer_count, c.options, reference(c)]);
    }
  }, 300_000);

  it("solve_image_colors_optimal: empty input and errors", async () => {
    const p4 = palettes.p4!;
    const one = Uint8Array.of(10, 20, 30);
    const calls: Record<string, () => unknown> = {
      empty: () => triple(solveImageColorsOptimal(cv, new Uint8Array(0), p4, 6), 6),
      layers_4: () => triple(solveImageColorsOptimal(cv, one, p4, 4), 4),
      layers_11: () => triple(solveImageColorsOptimal(cv, one, p4, 11), 11),
      no_materials: () => triple(solveImageColorsOptimal(cv, one, [], 5), 5),
      height: () => triple(solveImageColorsOptimal(cv, one, p4, 5, 0.12), 5),
      negative_cutoff: () => triple(solveImageColorsOptimal(cv, one, p4, 5, 0.08, "white", { alphaCutoff: -0.5 }), 5),
    };
    for (const c of expected.optimal.filter((x: { label?: string }) => x.label !== undefined)) {
      expect([c.label, await outcome(calls[c.label]!)]).toEqual([c.label, reference(c)]);
    }
  });
});

describe("material_color_solver: suggestions", () => {
  it("_greedy_lab_spacing_dedup", () => {
    const labs = Float64Array.from(H.dedup_labs);
    for (const c of H.dedup) {
      expect([c.min_spacing, c.limit, [...greedyLabSpacingDedup(labs, c.min_spacing, c.limit)]])
        .toEqual([c.min_spacing, c.limit, c.value]);
    }
    expect([...greedyLabSpacingDedup(new Float64Array(0), 1.0, 5)]).toEqual(H.dedup_empty);
  });

  it("suggest_colors_for_target", async () => {
    for (const c of expected.suggest) {
      if (c.label !== undefined) continue;
      const options = { topK: c.options.top_k ?? 20, minSpacing: c.options.min_spacing ?? 1.5 };
      const result = await outcome(() => suggestColorsForTarget(
        cv, c.target, palettes[c.palette]!, c.layer_count, c.h, c.substrate, options,
      ).map((s) => ({
        matched_rgb: [...s.matched_rgb], matched_dtype: s.matched_rgb instanceof Uint8Array ? "uint8" : "?",
        recipe: [...s.recipe], recipe_dtype: s.recipe instanceof Int32Array ? "int32" : "?", delta_e: s.delta_e,
      })));
      expect([c.palette, c.target, result]).toEqual([c.palette, c.target, reference(c)]);
    }
  }, 300_000);

  it("suggest_colors_for_target: errors", async () => {
    const p4 = palettes.p4!;
    const calls: Record<string, () => unknown> = {
      shape: () => suggestColorsForTarget(cv, [1, 2, 3, 4], p4, 5),
      layers_4: () => suggestColorsForTarget(cv, [1, 2, 3], p4, 4),
      layers_11: () => suggestColorsForTarget(cv, [1, 2, 3], p4, 11),
      no_materials: () => suggestColorsForTarget(cv, [1, 2, 3], [], 5),
      height: () => suggestColorsForTarget(cv, [1, 2, 3], p4, 5, 0.2),
      substrate: () => suggestColorsForTarget(cv, [1, 2, 3], p4, 5, 0.08, "grey"),
      top_k: () => suggestColorsForTarget(cv, [1, 2, 3], p4, 5, 0.08, "white", { topK: 0 }),
      min_spacing: () => suggestColorsForTarget(cv, [1, 2, 3], p4, 5, 0.08, "white", { minSpacing: -1.0 }),
    };
    for (const c of expected.suggest.filter((x: { label?: string }) => x.label !== undefined)) {
      expect([c.label, await outcome(() => calls[c.label]!() && null)]).toEqual([c.label, reference(c)]);
    }
  });
});

describe("material_color_solver: pixel mapping and padding", () => {
  it("map_pixels_to_materials", async () => {
    for (const c of expected.mapping) {
      const unique = Uint8Array.from(c.unique);
      const recipes = { shape: [unique.length / 3, c.layers], data: Int32Array.from(c.recipes) };
      let image: Uint8Array;
      if (typeof c.image === "string") {
        const rows = readFileSync(join(fixtures, c.image));
        image = new Uint8Array(rows.length * 3);
        rows.forEach((row, i) => image.set(unique.subarray(row * 3, row * 3 + 3), i * 3));
      } else {
        image = Uint8Array.from(c.image);
      }
      const result = await outcome(() => {
        const [matched, matrix] = mapPixelsToMaterials(image, unique, Uint8Array.from(c.matched), recipes, c.h, c.w);
        if (typeof c.image === "string") return { matched_digest: sha256(matched), matrix_digest: sha256(matrix) };
        return {
          matched: [...matched], matrix: [...matrix],
          dtypes: [matched instanceof Uint8Array ? "uint8" : "?", matrix instanceof Int32Array ? "int32" : "?"],
        };
      });
      expect([c.h, c.w, result]).toEqual([c.h, c.w, reference(c)]);
    }
  });

  it("_pad_with_white_bottom", async () => {
    const short = { shape: [2, 3], data: Int32Array.of(0, 1, 2, 3, 3, 1) };
    for (const c of H.pad) {
      const result = await outcome(() => {
        const padded = padWithWhiteBottom(short, c.target, c.white);
        return { value: [...padded], shape: [2, padded.length / 2], dtype: padded instanceof Int32Array ? "int32" : "?" };
      });
      expect([c.target, c.white, result]).toEqual([c.target, c.white, reference(c)]);
    }
    expect(await outcome(() => padWithWhiteBottom({ shape: [3], data: new Int32Array(3) }, 5, 0) && null))
      .toEqual(H.pad_1d);
    // (0, 4) upstream: no values.
    expect(padWithWhiteBottom({ shape: [0, 2], data: new Int32Array(0) }, 4, 1).length)
      .toBe(H.pad_empty.value[0] * H.pad_empty.value[1]);
  });
});

describe("material_color_solver: ensure_not_worse_than_smaller_N", () => {
  it("results and statistics", async () => {
    for (const c of expected.not_worse) {
      if (c.label !== undefined || !("value" in c) || c.colors === undefined) continue;
      const materials = palettes[c.palette]!;
      const colors = Uint8Array.from(c.colors);
      const result = await outcome(() => {
        const base = solveImageColors(cv, colors, materials, c.layer_count, c.h, c.substrate);
        const [matched, recipes, deltaE, stats] = ensureNotWorseThanSmallerN(cv, colors, materials, ...base, {
          targetLayerCount: c.layer_count, layerHeightMm: c.h, substrate: c.substrate,
          minLayerCount: c.options.min_layer_count ?? 5, whiteMaterialIndex: c.options.white_material_index ?? null,
        });
        return {
          baseline: triple(base, c.layer_count), result: triple([matched, recipes, deltaE], c.layer_count),
          stats: JSON.parse(JSON.stringify(stats)),
        };
      });
      expect([c.palette, c.layer_count, c.options, result]).toEqual([c.palette, c.layer_count, c.options, reference(c)]);
    }
  }, 300_000);

  it("empty input and errors", async () => {
    const p4 = palettes.p4!;
    const one = Uint8Array.of(10, 20, 30);
    const m1 = Uint8Array.of(1, 2, 3);
    const r1 = new Int32Array(6);
    const d1 = Float64Array.of(4.0);
    const run = (options: Partial<Parameters<typeof ensureNotWorseThanSmallerN>[6]>) =>
      ensureNotWorseThanSmallerN(cv, one, p4, m1, r1, d1, { targetLayerCount: 6, ...options }) && null;
    const calls: Record<string, () => unknown> = {
      empty: () => JSON.parse(JSON.stringify(ensureNotWorseThanSmallerN(
        cv, new Uint8Array(0), p4, new Uint8Array(0), new Int32Array(0), new Float64Array(0), { targetLayerCount: 6 },
      )[3])),
      target_31: () => run({ targetLayerCount: 31 }),
      min_4: () => run({ minLayerCount: 4 }),
      height: () => run({ layerHeightMm: 0.3 }),
      substrate: () => run({ substrate: "grey" }),
      shape: () => run({ targetLayerCount: 7 }),
      white_index: () => run({ whiteMaterialIndex: 4 }),
      white_index_negative: () => run({ whiteMaterialIndex: -1 }),
    };
    for (const c of expected.not_worse.filter((x: { label?: string }) => x.label !== undefined)) {
      expect([c.label, await outcome(calls[c.label]!)]).toEqual([c.label, reference(c)]);
    }
  });
});
