// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_layer_fallback_policy.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// When the cross-layer ("not worse than a smaller N") fallback has full coverage. A runtime is a
// MaterialSolverCache or a MaterialCandidateRuntime: `mode` and `validCellCount` stand for upstream's
// `mode` and `valid_cell_count`. The recipe space M**N is a bigint, because it can exceed 2**53.

/** recipe_space_size: the complete material_count ** layer_count recipe space (0 when either is not positive). */
export function recipeSpaceSize(materialCount: number, layerCount: number): bigint {
  if (materialCount <= 0 || layerCount <= 0) return 0n;
  let total = 1n;
  for (let i = 0; i < Math.trunc(layerCount); i++) total *= BigInt(Math.trunc(materialCount));
  return total;
}

export interface FallbackRuntime {
  readonly mode?: unknown;
  readonly validCellCount?: unknown;
}

/** runtime_covers_full_recipe_space: whether a solver runtime represents every recipe for M materials. */
export function runtimeCoversFullRecipeSpace(
  runtime: FallbackRuntime | null | undefined,
  { materialCount, layerCount }: { materialCount: number; layerCount: number },
): boolean {
  if (runtime === null || runtime === undefined) return false;
  const total = recipeSpaceSize(materialCount, layerCount);
  if (total <= 0n) return false;
  const mode = String(runtime.mode || "").toLowerCase();
  if (mode === "exact") return true;
  if (mode !== "candidate_hybrid") return false;
  const count = Number(runtime.validCellCount ?? 0);
  if (!Number.isFinite(count)) return false;
  return BigInt(Math.trunc(count)) >= total;
}

/** should_run_cross_n_fallback: whether it is safe and useful to run the not-worse fallback. */
export function shouldRunCrossNFallback({ solverPath, runtime, uniqueColorCount, materialCount, layerCount }: {
  solverPath: string;
  runtime: FallbackRuntime | null | undefined;
  uniqueColorCount: number;
  materialCount: number;
  layerCount: number;
}): boolean {
  if (uniqueColorCount <= 0 || layerCount <= 5) return false;
  if (solverPath !== "cache" && solverPath !== "cache_built_on_the_fly") return true;
  return runtimeCoversFullRecipeSpace(runtime, { materialCount, layerCount });
}
