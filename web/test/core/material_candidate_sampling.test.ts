// SPDX-License-Identifier: AGPL-3.0-only
// core/material_candidate_sampling.py against upstream (tests/fixtures/material_sampling, gen_material_sampling.py).
//
// Rules, written before the port: every recipe, pinned mask, count and error text is E, including the
// Sobol points (lib/sobol.ts, SciPy's scrambled Sobol) and the fallback to numpy's default_rng.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  generateCandidateRecipes, lowDiscrepancyRecipes, pairRampRecipes, recipeSpaceChunk, safeTotalCount,
  uniqueRowsPreserveOrder,
} from "../../src/core/material_candidate_sampling.ts";
import { loadNpz } from "../../src/lib/npy.ts";

type Json = any;

const root = new URL("../../../tests/fixtures/material_sampling/", import.meta.url);
const index: Json = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));

/** Rows of a (K, N) array as plain number lists. */
function rows(name: string): number[][] {
  const { data, shape } = arrays.get(name) as Json;
  const columns = shape[1] ?? 1;
  return Array.from({ length: shape[0] }, (_, row) => Array.from(data.subarray(row * columns, (row + 1) * columns) as ArrayLike<number>));
}

const asRows = (data: Uint16Array, columns: number): number[][] =>
  Array.from({ length: columns === 0 ? 0 : data.length / columns }, (_, row) => Array.from(data.subarray(row * columns, (row + 1) * columns)));

function outcome(run: () => unknown): Json {
  try {
    return { result: run() };
  } catch (error) {
    return { error: { type: (error as Error).name, message: (error as Error).message } };
  }
}

describe("candidate recipe sampling", () => {
  const cases = (kind: string) => index.cases.filter((entry: Json) => entry.kind === kind)
    .map((entry: Json) => [JSON.stringify(entry.args), entry]) as [string, Json][];

  it.each(cases("generate"))("generates %s", (_, entry) => {
    const { material_count: materialCount, layer_count: layerCount, candidate_budget: candidateBudget, seed } = entry.args;
    const { result, error } = outcome(() => generateCandidateRecipes({ materialCount, layerCount, candidateBudget, seed }));
    if (entry.error) {
      expect(error).toEqual(entry.error);
      return;
    }
    expect(result.recipes).toBeInstanceOf(Uint16Array);
    expect(asRows(result.recipes, layerCount)).toEqual(rows(entry.recipes));
    expect(Array.from(result.pinnedMask, Boolean)).toEqual(Array.from((arrays.get(entry.pinned_mask) as Json).data, Boolean));
  });

  it.each(cases("low_discrepancy"))("samples %s", (_, entry) => {
    const { material_count: materialCount, layer_count: layerCount, count, seed, block_rows: blockRows } = entry.args;
    const { result } = outcome(() => lowDiscrepancyRecipes({ materialCount, layerCount, count, seed, blockRows }));
    expect(asRows(result, layerCount)).toEqual(rows(entry.result));
  });

  it.each(cases("pair_ramp"))("makes pair ramps %s", (_, entry) => {
    const { material_count: materialCount, layer_count: layerCount, limit } = entry.args;
    expect(asRows(pairRampRecipes({ materialCount, layerCount, limit }), layerCount)).toEqual(rows(entry.result));
  });

  it.each(cases("space_chunk"))("enumerates %s", (_, entry) => {
    const { material_count: materialCount, layer_count: layerCount, start, count } = entry.args;
    expect(asRows(recipeSpaceChunk(materialCount, layerCount, start, count), layerCount)).toEqual(rows(entry.result));
  });

  it.each(cases("safe_total"))("counts %s", (_, entry) => {
    const { material_count: materialCount, layer_count: layerCount, limit } = entry.args;
    expect(safeTotalCount({ materialCount, layerCount, limit })).toBe(entry.result);
  });

  it("keeps the first of equal rows", () => {
    const [entry] = cases("unique_rows").map(([, item]) => item);
    const input = arrays.get("unique_rows_input") as Json;
    expect(asRows(uniqueRowsPreserveOrder(input.data as Uint16Array, 2), 2)).toEqual(rows(entry.result));
  });
});
