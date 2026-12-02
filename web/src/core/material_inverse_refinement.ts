// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_inverse_refinement.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Target-aware inverse refinement for bounded material candidates. It uses the affine structure of the
 * Beer-Lambert model on a bounded material subset with bounded prefix and suffix tables, and never scans
 * the whole M ** N recipe space.
 *
 * Arrays are flat and row-major: colours (C, 3), recipes (C, N), bottom layer first.
 */

import { ValueError } from "../engine/errors.ts";
import { KDTree } from "../lib/kdtree.ts";
import { norm } from "../lib/np_reduce.ts";
import { argsort } from "../lib/np_sort.ts";
import type { OpenCV } from "../wasm/opencv.ts";
import { generateCandidateRecipes } from "./material_candidate_sampling.ts";
import {
  type MaterialParams, computeMaterialAffines, linearToSrgbUint8, rgbToLab, srgbToLinear,
} from "./material_color_solver.ts";

/** Bounded inverse-refinement settings, with upstream's field names. */
export interface MaterialInverseRefinementConfig {
  enabled: boolean;
  max_refine_materials: number;
  max_refine_bottom_prefixes: number;
  max_refine_top_suffixes: number;
  refine_bottom_neighbors: number;
  required_color_tolerance: number;
  seed: number;
}

export const DEFAULT_INVERSE_REFINEMENT_CONFIG: Readonly<MaterialInverseRefinementConfig> = Object.freeze({
  enabled: true,
  max_refine_materials: 8,
  max_refine_bottom_prefixes: 65_536,
  max_refine_top_suffixes: 32_768,
  refine_bottom_neighbors: 2,
  required_color_tolerance: 0.03,
  seed: 0,
});

export interface MaterialInverseRefinementResult {
  /** (C, 3) verified predicted sRGB. */
  matchedSrgb: Uint8Array;
  /** (C, N) bottom-to-top recipes in canonical order. */
  recipes: Int32Array;
  /** (C,) CIE76 ΔE to the targets. */
  deltaE: Float64Array;
  /** (C,) 1 where the row improved on the baseline. */
  improvedMask: Uint8Array;
}

interface WorkspaceKey {
  subset: readonly number[];
  bottomDepth: number;
  topDepth: number;
  bottomBudget: number;
  topBudget: number;
  bottomSeed: number;
  topSeed: number;
}

interface Workspace {
  bottomRecipes: Int32Array;
  topRecipes: Int32Array;
  bottomDepth: number;
  topDepth: number;
  bottomLinear: Float64Array;
  topAlpha: Float64Array;
  topBeta: Float64Array;
  bottomTree: KDTree;
}

/** (target - beta) / alpha for each top suffix: the bottom colour it needs. */
export function computeRequiredBottomColors(targetLinear: Float64Array, topAlpha: Float64Array, topBeta: Float64Array): Float64Array {
  return topAlpha.map((alpha, index) => (targetLinear[index % 3] - topBeta[index]) / alpha);
}

/** Rows whose required bottom colour is finite and within [-tolerance, 1 + tolerance]. */
export function requiredBottomColorMask(required: Float64Array, tolerance: number): Uint8Array {
  const mask = new Uint8Array(required.length / 3);
  for (let row = 0; row < mask.length; row++) {
    let ok = true;
    for (let channel = 0; channel < 3; channel++) {
      const value = required[row * 3 + channel];
      if (!Number.isFinite(value) || !(value >= -tolerance) || !(value <= 1 + tolerance)) ok = false;
    }
    mask[row] = ok ? 1 : 0;
  }
  return mask;
}

function substrateLinear(substrate: string): number {
  const normalized = substrate.toLowerCase();
  if (normalized === "white") return 1;
  if (normalized === "black") return 0;
  throw new ValueError("substrate must be 'white' or 'black'");
}

/** The cumulative alpha and beta (K, 3) of (K, depth) recipes. */
function cumulativeAffines(
  recipes: Int32Array, depth: number, materials: readonly MaterialParams[], layerHeightMm: number,
): [Float64Array, Float64Array] {
  const affines = computeMaterialAffines(materials, layerHeightMm);
  const count = depth === 0 ? recipes.length : recipes.length / depth;
  const alpha = new Float64Array(count * 3).fill(1);
  const beta = new Float64Array(count * 3);
  for (let layer = 0; layer < depth; layer++) {
    for (let row = 0; row < count; row++) {
      const material = recipes[row * depth + layer];
      for (let channel = 0; channel < 3; channel++) {
        const a = affines.a[material * 3 + channel];
        alpha[row * 3 + channel] = a * alpha[row * 3 + channel];
        beta[row * 3 + channel] = a * beta[row * 3 + channel] + affines.b[material * 3 + channel];
      }
    }
  }
  return [alpha, beta];
}

/** Predicted linear RGB of (K, depth) recipes, clipped to [0, 1]. */
function predictLinear(
  recipes: Int32Array, depth: number, materials: readonly MaterialParams[], layerHeightMm: number, substrate: string,
): Float64Array {
  const [alpha, beta] = cumulativeAffines(recipes, depth, materials, layerHeightMm);
  const background = substrateLinear(substrate);
  return alpha.map((value, index) => Math.min(1, Math.max(0, value * background + beta[index])));
}

/** ΔE (CIE76) between Lab rows and one Lab colour. */
const deltaE = (lab: Float64Array, target: Float64Array): Float64Array =>
  norm({ data: lab.map((value, index) => value - target[index % 3]), shape: [lab.length / 3, 3] }, 1) as Float64Array;

/** The materials of the baseline, then the nearest others by estimated colour, up to `maxMaterials`. */
export function selectMaterialSubset(
  cv: OpenCV, targetSrgb: Uint8Array, baselineRecipe: Int32Array, materials: readonly MaterialParams[], maxMaterials: number,
): Int32Array {
  const count = materials.length;
  if (count <= maxMaterials) return Int32Array.from({ length: count }, (_, index) => index);
  const selected = [...new Set(baselineRecipe)].sort((a, b) => a - b).filter((index) => index >= 0 && index < count);
  const estimated = Uint8Array.from(materials.flatMap((material) => [...material.estimated_rgb]));
  const order = argsort(deltaE(rgbToLab(cv, estimated), rgbToLab(cv, targetSrgb)));
  for (const index of order) {
    if (!selected.includes(index)) selected.push(index);
    if (selected.length >= maxMaterials) break;
  }
  return Int32Array.from(selected.slice(0, maxMaterials));
}

/** A small cache of recipe-index templates, like upstream's lru_cache(maxsize=16). */
const templates = new Map<string, { recipes: Uint16Array }>();

function recipeIndexTemplate(materialCount: number, layerCount: number, budget: number, seed: number): Uint16Array {
  const key = `${materialCount},${layerCount},${budget},${seed}`;
  let entry = templates.get(key);
  if (entry === undefined) {
    entry = { recipes: generateCandidateRecipes({ materialCount, layerCount, candidateBudget: budget, seed }).recipes };
    if (templates.size >= 16) templates.delete(templates.keys().next().value!);
  } else {
    templates.delete(key);
  }
  templates.set(key, entry);
  return entry.recipes;
}

/** Recipes of `depth` layers made of the subset's materials. */
function boundedSubsetRecipes(subset: readonly number[], depth: number, budget: number, seed: number): Int32Array {
  if (depth <= 0) return new Int32Array(0); // one empty recipe
  const template = recipeIndexTemplate(subset.length, depth, Math.max(1, budget), seed);
  return Int32Array.from(template, (index) => subset[index]);
}

function workspaceKey(subset: Int32Array, layerCount: number, config: MaterialInverseRefinementConfig): WorkspaceKey {
  const bottomDepth = Math.floor(layerCount / 2);
  return {
    subset: [...subset], bottomDepth, topDepth: layerCount - bottomDepth,
    bottomBudget: config.max_refine_bottom_prefixes, topBudget: config.max_refine_top_suffixes,
    bottomSeed: config.seed, topSeed: config.seed + 17,
  };
}

function buildWorkspace(key: WorkspaceKey, materials: readonly MaterialParams[], layerHeightMm: number, substrate: string): Workspace {
  const bottomRecipes = boundedSubsetRecipes(key.subset, key.bottomDepth, key.bottomBudget, key.bottomSeed);
  const topRecipes = boundedSubsetRecipes(key.subset, key.topDepth, key.topBudget, key.topSeed);
  // A depth of 0 has one empty recipe.
  const bottomLinear = key.bottomDepth === 0
    ? Float64Array.of(1, 1, 1).map(() => Math.min(1, Math.max(0, substrateLinear(substrate))))
    : predictLinear(bottomRecipes, key.bottomDepth, materials, layerHeightMm, substrate);
  const [topAlpha, topBeta] = key.topDepth === 0 ? [Float64Array.of(1, 1, 1), new Float64Array(3)]
    : cumulativeAffines(topRecipes, key.topDepth, materials, layerHeightMm);
  return {
    bottomRecipes, topRecipes, bottomDepth: key.bottomDepth, topDepth: key.topDepth, bottomLinear, topAlpha, topBeta,
    bottomTree: new KDTree(bottomLinear, 16), // cKDTree's leafsize
  };
}

type RowResult = [srgb: Uint8Array, recipe: Int32Array, deltaE: number, improved: boolean];

function refineRow(
  cv: OpenCV, target: Uint8Array, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number,
  substrate: string, baselineRecipe: Int32Array, baselineDeltaE: number, config: MaterialInverseRefinementConfig,
  workspace: Workspace,
): RowResult {
  const baseline = (): RowResult => [
    linearToSrgbUint8(predictLinear(baselineRecipe, layerCount, materials, layerHeightMm, substrate)),
    baselineRecipe.slice(), baselineDeltaE, false,
  ];
  const { bottomRecipes, topRecipes, bottomLinear, topAlpha, topBeta, bottomDepth, topDepth } = workspace;
  const required = computeRequiredBottomColors(srgbToLinear(target), topAlpha, topBeta);
  const valid = requiredBottomColorMask(required, config.required_color_tolerance);
  const validRows: number[] = [];
  valid.forEach((ok, row) => {
    if (ok) validRows.push(row);
  });
  if (validRows.length === 0) return baseline();

  const bottomCount = bottomLinear.length / 3;
  const neighbors = Math.min(Math.max(1, config.refine_bottom_neighbors), bottomCount);
  const query = Float64Array.from(validRows.flatMap((row) => [required[row * 3], required[row * 3 + 1], required[row * 3 + 2]]));
  const { indices } = workspace.bottomTree.query(query, neighbors);
  const finalLinear = new Float64Array(validRows.length * neighbors * 3);
  validRows.forEach((row, at) => {
    for (let neighbor = 0; neighbor < neighbors; neighbor++) {
      const bottom = indices[at * neighbors + neighbor];
      for (let channel = 0; channel < 3; channel++) {
        finalLinear[(at * neighbors + neighbor) * 3 + channel] =
          topAlpha[row * 3 + channel] * bottomLinear[bottom * 3 + channel] + topBeta[row * 3 + channel];
      }
    }
  });
  const targetLab = rgbToLab(cv, target);
  const delta = deltaE(rgbToLab(cv, linearToSrgbUint8(finalLinear)), targetLab);
  let best = 0;
  for (let index = 1; index < delta.length; index++) if (delta[index] < delta[best]) best = index;
  if (delta[best] >= baselineDeltaE - 1e-12) return baseline();

  const topRow = validRows[Math.floor(best / neighbors)];
  const bottomIndex = indices[best];
  const recipe = new Int32Array(layerCount);
  recipe.set(bottomRecipes.subarray(bottomIndex * bottomDepth, (bottomIndex + 1) * bottomDepth), 0);
  recipe.set(topRecipes.subarray(topRow * topDepth, (topRow + 1) * topDepth), bottomDepth);
  const verifiedSrgb = linearToSrgbUint8(predictLinear(recipe, layerCount, materials, layerHeightMm, substrate));
  const verifiedDelta = deltaE(rgbToLab(cv, verifiedSrgb), targetLab)[0];
  if (verifiedDelta >= baselineDeltaE - 1e-12) return baseline();
  return [verifiedSrgb, recipe, verifiedDelta, true];
}

export interface RefineInput {
  /** (C, 3) target colours. */
  targetSrgb: Uint8Array;
  /** (C, 3) baseline matched colours. */
  baselineMatchedSrgb: Uint8Array;
  /** (C, N) baseline recipes. */
  baselineRecipes: Int32Array;
  /** (C,) baseline ΔE. */
  baselineDeltaE: Float64Array;
  /** Canonical material parameters. */
  materials: readonly MaterialParams[];
  layerCount: number;
  layerHeightMm: number;
  /** "white" or "black". */
  substrate: string;
  config?: MaterialInverseRefinementConfig | null;
  /** Upstream's thread count. The groups run one after the other here, which gives the same result. */
  parallelism?: number;
}

/** Improve material matches with a bounded affine inverse search. Rows never get worse than the baseline. */
export function refineMaterialMatches(cv: OpenCV, input: RefineInput): MaterialInverseRefinementResult {
  const config = input.config ?? DEFAULT_INVERSE_REFINEMENT_CONFIG;
  const { targetSrgb, materials, layerCount, layerHeightMm, substrate } = input;
  const matchedSrgb = Uint8Array.from(input.baselineMatchedSrgb);
  const recipes = Int32Array.from(input.baselineRecipes);
  const deltaE = Float64Array.from(input.baselineDeltaE);
  const rows = targetSrgb.length / 3;
  const improvedMask = new Uint8Array(rows);
  if (!config.enabled || rows === 0) return { matchedSrgb, recipes, deltaE, improvedMask };
  if (!Number.isInteger(rows)) throw new ValueError("target_srgb must have shape (C, 3)");
  if (recipes.length !== rows * layerCount) {
    throw new ValueError("baseline_recipes shape does not match targets/layer_count");
  }

  const recipeOf = (row: number): Int32Array => recipes.subarray(row * layerCount, (row + 1) * layerCount);
  const groups = new Map<string, { key: WorkspaceKey; rows: number[] }>();
  const maxMaterials = Math.min(config.max_refine_materials, materials.length);
  for (let row = 0; row < rows; row++) {
    const subset = selectMaterialSubset(cv, targetSrgb.subarray(row * 3, row * 3 + 3), recipeOf(row), materials, maxMaterials);
    const key = workspaceKey(subset, layerCount, config);
    const name = JSON.stringify(key);
    const group = groups.get(name);
    if (group === undefined) groups.set(name, { key, rows: [row] });
    else group.rows.push(row);
  }

  const results: [number, RowResult][] = [];
  for (const { key, rows: groupRows } of groups.values()) {
    const workspace = buildWorkspace(key, materials, layerHeightMm, substrate);
    for (const row of groupRows) {
      results.push([row, refineRow(
        cv, targetSrgb.subarray(row * 3, row * 3 + 3), materials, layerCount, layerHeightMm, substrate,
        recipeOf(row).slice(), input.baselineDeltaE[row], config, workspace,
      )]);
    }
  }
  for (const [row, [srgb, recipe, delta, improved]] of results) {
    if (!improved) continue;
    matchedSrgb.set(srgb, row * 3);
    recipes.set(recipe, row * layerCount);
    deltaE[row] = delta;
    improvedMask[row] = 1;
  }
  return { matchedSrgb, recipes, deltaE, improvedMask };
}
