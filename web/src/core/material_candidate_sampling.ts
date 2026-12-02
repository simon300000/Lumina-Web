// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_candidate_sampling.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Bounded recipe sampling for material candidate runtimes. It only generates finite recipe candidates, and
 * avoids the exhaustive enumerators of the legacy solver-cache builder.
 *
 * Recipes are row-major (K, N) Uint16Arrays of material indices, from the bottom layer to the top.
 */

import { ValueError } from "../engine/errors.ts";
import { defaultRng } from "../lib/np_random.ts";
import { uniqueRows } from "../lib/np_sort.ts";
import { Sobol } from "../lib/sobol.ts";

/** The most dimensions of lib/sobol.ts, which is also the most layers a recipe can have (MAX_LAYER_COUNT). */
const SOBOL_MAX_DIMENSIONS = 30;

export interface CandidateRecipeBatch {
  /** (K, N) bottom-to-top material indices. */
  recipes: Uint16Array;
  /** (K,) rows that came from deterministic anchors, which later selection should keep. */
  pinnedMask: Uint8Array;
}

/** Each material on every layer. */
export function uniformRecipes(materialCount: number, layerCount: number): Uint16Array {
  const recipes = new Uint16Array(materialCount * layerCount);
  for (let material = 0; material < materialCount; material++) recipes.fill(material, material * layerCount, (material + 1) * layerCount);
  return recipes;
}

/** materialCount ** layerCount, or `limit` once it is reached. */
export function safeTotalCount(
  { materialCount, layerCount, limit }: { materialCount: number; layerCount: number; limit: number },
): number {
  let total = 1;
  for (let layer = 0; layer < layerCount; layer++) {
    total *= materialCount;
    if (total >= limit) return limit;
  }
  return total;
}

/** Recipes `start` to `start + count - 1` of the whole recipe space, the first layer changing fastest. */
export function recipeSpaceChunk(materialCount: number, layerCount: number, start: number, count: number): Uint16Array {
  if (count <= 0) return new Uint16Array(0);
  const recipes = new Uint16Array(count * layerCount);
  const isExact = start + count <= Number.MAX_SAFE_INTEGER;
  for (let row = 0; row < count; row++) {
    if (isExact) {
      let work = start + row;
      for (let layer = 0; layer < layerCount; layer++) {
        recipes[row * layerCount + layer] = work % materialCount;
        work = Math.floor(work / materialCount);
      }
    } else {
      let work = BigInt(start) + BigInt(row);
      const base = BigInt(materialCount);
      for (let layer = 0; layer < layerCount; layer++) {
        recipes[row * layerCount + layer] = Number(work % base);
        work /= base;
      }
    }
  }
  return recipes;
}

/** Two-material anchors: the top 1, 2, 3 and N/2 layers of another material, and alternating layers. */
export function pairRampRecipes(
  { materialCount, layerCount, limit }: { materialCount: number; layerCount: number; limit: number },
): Uint16Array {
  if (limit <= 0 || materialCount < 2) return new Uint16Array(0);
  const recipes: number[][] = [];
  const done = (): Uint16Array => Uint16Array.from(recipes.flat());
  for (let bottom = 0; bottom < materialCount; bottom++) {
    for (let top = 0; top < materialCount; top++) {
      if (bottom === top) continue;
      const depths = [1, ...[2, 3, Math.max(1, Math.floor(layerCount / 2))].filter((depth) => depth <= layerCount)];
      const seen = new Set<number>();
      for (const depth of depths) {
        if (seen.has(depth)) continue;
        seen.add(depth);
        const topHeavy = Array.from({ length: layerCount }, (_, layer) => (layer >= layerCount - depth ? top : bottom));
        recipes.push(topHeavy);
        if (recipes.length >= limit) return done();
      }
      recipes.push(Array.from({ length: layerCount }, (_, layer) => (layer % 2 === 0 ? bottom : top)));
      if (recipes.length >= limit) return done();
    }
  }
  return done();
}

/** Python's int.bit_length() of a positive integer. */
const bitLength = (value: number): number => Math.floor(Math.log2(value)) + 1;

function checkSobolDimensions(layerCount: number): void {
  // Upstream's SciPy also has more dimensions. The product never uses more than 30 layers.
  if (layerCount > SOBOL_MAX_DIMENSIONS) {
    throw new Error(`Sobol sampling supports at most ${SOBOL_MAX_DIMENSIONS} layers here`);
  }
}

/** `qmc.Sobol(d, scramble=True, seed).random_base2(ceil(log2(count)))[:count]`. */
function sobolPoints(count: number, layerCount: number, seed: number): Float64Array {
  const power = Math.ceil(Math.log2(Math.max(1, count)));
  return new Sobol(layerCount, seed).randomBase2(power).subarray(0, count * layerCount);
}

/** `default_rng(seed).random((count, layerCount))`. */
const rngPoints = (count: number, layerCount: number, seed: number): Float64Array =>
  defaultRng(seed).random(count * layerCount);

/** Points must be finite, within [0, 1), and vary in every column. */
function validateSamplePoints(points: Float64Array, count: number, layerCount: number, checkVariation = true): Float64Array {
  if (points.length !== count * layerCount) throw new ValueError("sample points must have the requested numeric shape");
  if (points.some((value) => !Number.isFinite(value) || value < 0 || value >= 1)) {
    throw new ValueError("sample points must be finite and within [0, 1)");
  }
  if (checkVariation && count > 1 && collapses(columnRange(points, layerCount))) {
    throw new ValueError("sample points must not collapse any dimension");
  }
  return points;
}

function columnRange(points: Float64Array, layerCount: number, range?: [Float64Array, Float64Array]): [Float64Array, Float64Array] {
  const [minimum, maximum] = range ?? [new Float64Array(layerCount).fill(Infinity), new Float64Array(layerCount).fill(-Infinity)];
  for (let index = 0; index < points.length; index++) {
    const column = index % layerCount;
    minimum[column] = Math.min(minimum[column], points[index]);
    maximum[column] = Math.max(maximum[column], points[index]);
  }
  return [minimum, maximum];
}

const collapses = ([minimum, maximum]: [Float64Array, Float64Array]): boolean =>
  minimum.some((value, column) => value === maximum[column]);

/** floor(points * materialCount), clipped to the materials. */
function quantize(points: Float64Array, materialCount: number, out: Uint16Array, offset: number): void {
  for (let index = 0; index < points.length; index++) {
    out[offset + index] = Math.min(materialCount - 1, Math.floor(points[index] * materialCount));
  }
}

/** Draw the points in blocks of a power of two, from one stream. */
function quantizeSampleBlocks(
  draw: (size: number) => Float64Array,
  { materialCount, layerCount, count, blockRows }: { materialCount: number; layerCount: number; count: number; blockRows: number },
): Uint16Array {
  const recipes = new Uint16Array(count * layerCount);
  const range: [Float64Array, Float64Array] = [
    new Float64Array(layerCount).fill(Infinity), new Float64Array(layerCount).fill(-Infinity),
  ];
  // Sobol's first draw must be a power of two to avoid a balance warning.
  const rowsPerBlock = 2 ** (bitLength(Math.min(blockRows, Math.max(1, count))) - 1);
  for (let start = 0; start < count; start += rowsPerBlock) {
    const size = Math.min(rowsPerBlock, count - start);
    const points = validateSamplePoints(draw(size), size, layerCount, false);
    columnRange(points, layerCount, range);
    quantize(points, materialCount, recipes, start * layerCount);
  }
  if (count > 1 && collapses(range)) throw new ValueError("sample points must not collapse any dimension");
  return recipes;
}

/** Scrambled Sobol recipes, or random ones if Sobol fails, as in upstream. */
export function lowDiscrepancyRecipes(
  { materialCount, layerCount, count, seed, blockRows = null }:
  { materialCount: number; layerCount: number; count: number; seed: number; blockRows?: number | null },
): Uint16Array {
  checkSobolDimensions(layerCount);
  const options = { materialCount, layerCount, count, blockRows: blockRows ?? 0 };
  if (blockRows !== null) {
    try {
      const sampler = new Sobol(layerCount, seed);
      return quantizeSampleBlocks((size) => sampler.random(size), options);
    } catch {
      // `except Exception`: fall back to random numbers.
      const rng = defaultRng(seed);
      return quantizeSampleBlocks((size) => rng.random(size * layerCount), options);
    }
  }
  let points: Float64Array;
  try {
    points = validateSamplePoints(sobolPoints(count, layerCount, seed), count, layerCount);
  } catch {
    points = validateSamplePoints(rngPoints(count, layerCount, seed), count, layerCount);
  }
  const recipes = new Uint16Array(count * layerCount);
  quantize(points, materialCount, recipes, 0);
  return recipes;
}

/** Rows without repeats, each kept where it first occurs. */
export function uniqueRowsPreserveOrder(rows: Uint16Array, layerCount: number): Uint16Array {
  if (rows.length === 0) return new Uint16Array(0);
  const indices = Array.from(uniqueRows(rows, layerCount, { index: true }).index).sort((a, b) => a - b);
  const out = new Uint16Array(indices.length * layerCount);
  indices.forEach((row, at) => out.set(rows.subarray(row * layerCount, (row + 1) * layerCount), at * layerCount));
  return out;
}

const concat = (...parts: Uint16Array[]): Uint16Array => {
  const out = new Uint16Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** Generate deterministic, bounded recipes for a material palette. */
export function generateCandidateRecipes(
  { materialCount, layerCount, candidateBudget, seed = 0 }:
  { materialCount: number; layerCount: number; candidateBudget: number; seed?: number },
): CandidateRecipeBatch {
  if (materialCount <= 0) throw new ValueError("material_count must be positive");
  if (layerCount <= 0) throw new ValueError("layer_count must be positive");
  if (candidateBudget <= 0) throw new ValueError("candidate_budget must be positive");
  if (materialCount > 65536) throw new ValueError("material_count exceeds uint16 recipe capacity");

  const totalCount = safeTotalCount({ materialCount, layerCount, limit: candidateBudget + 1 });
  const budget = Math.min(candidateBudget, totalCount);
  const rowsOf = (recipes: Uint16Array): number => recipes.length / layerCount;
  const head = (recipes: Uint16Array, rows: number): Uint16Array => recipes.subarray(0, Math.min(rows, rowsOf(recipes)) * layerCount);
  const pinned = head(uniformRecipes(materialCount, layerCount), budget);

  if (totalCount <= budget) {
    const combined = uniqueRowsPreserveOrder(concat(pinned, recipeSpaceChunk(materialCount, layerCount, 0, totalCount)), layerCount);
    const pinnedMask = new Uint8Array(rowsOf(combined));
    pinnedMask.fill(1, 0, Math.min(materialCount, pinnedMask.length));
    return { recipes: combined, pinnedMask };
  }

  const ramps = pairRampRecipes({ materialCount, layerCount, limit: Math.max(0, budget - rowsOf(pinned)) });
  const anchors = head(uniqueRowsPreserveOrder(concat(pinned, ramps), layerCount), budget);
  const sampled = lowDiscrepancyRecipes({ materialCount, layerCount, count: Math.max(0, budget - rowsOf(anchors)), seed });
  let combined = head(uniqueRowsPreserveOrder(concat(anchors, sampled), layerCount), budget);
  while (rowsOf(combined) < budget) {
    const missing = budget - rowsOf(combined);
    const extra = lowDiscrepancyRecipes({
      materialCount, layerCount, count: Math.max(missing, 1), seed: seed + rowsOf(combined) + 1,
    });
    const next = head(uniqueRowsPreserveOrder(concat(combined, extra), layerCount), budget);
    if (rowsOf(next) === rowsOf(combined)) break;
    combined = next;
  }
  const pinnedMask = new Uint8Array(rowsOf(combined));
  pinnedMask.fill(1, 0, Math.min(rowsOf(anchors), pinnedMask.length));
  return { recipes: combined.slice(), pinnedMask };
}
