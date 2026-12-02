// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_layer_fallback_policy.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Helpers for deciding when the cross-layer fallback has full coverage. Upstream reads `runtime.mode` and
// `runtime.valid_cell_count`; the Web runtimes (MaterialSolverCache, MaterialCandidateRuntime) name the latter
// `validCellCount`.

/** `recipe_space_size()`: the complete `materialCount ** layerCount` recipe space (a Python int). */
export function recipeSpaceSize(materialCount: number, layerCount: number): bigint {
  if (materialCount <= 0 || layerCount <= 0) return 0n;
  let total = 1n;
  for (let i = 0; i < Math.trunc(layerCount); i++) total *= BigInt(Math.trunc(materialCount));
  return total;
}

interface RuntimeLike {
  readonly mode?: unknown;
  readonly validCellCount?: unknown;
}

/** `int(value)` for the runtime's candidate count; null where Python raises TypeError or ValueError. */
function intOrNull(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "boolean") return BigInt(value);
  if (typeof value === "number") return Number.isFinite(value) ? BigInt(Math.trunc(value)) : null;
  if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) return BigInt(value.trim());
  return null;
}

/** `runtime_covers_full_recipe_space()`: whether a solver runtime represents every recipe for M materials. */
export function runtimeCoversFullRecipeSpace(
  runtime: RuntimeLike | null | undefined, { materialCount, layerCount }: { materialCount: number; layerCount: number },
): boolean {
  if (runtime === null || runtime === undefined) return false;
  const total = recipeSpaceSize(materialCount, layerCount);
  if (total <= 0n) return false;
  const mode = String(runtime.mode || "").toLowerCase();
  if (mode === "exact") return true;
  if (mode !== "candidate_hybrid") return false;
  const candidateCount = intOrNull(runtime.validCellCount ?? 0);
  if (candidateCount === null) return false;
  return candidateCount >= total;
}

/** `should_run_cross_n_fallback()`: whether it is safe and useful to run the not-worse fallback. */
export function shouldRunCrossNFallback({ solverPath, runtime, uniqueColorCount, materialCount, layerCount }: {
  solverPath: string; runtime: RuntimeLike | null | undefined; uniqueColorCount: number; materialCount: number;
  layerCount: number;
}): boolean {
  if (uniqueColorCount <= 0 || layerCount <= 5) return false;
  if (solverPath !== "cache" && solverPath !== "cache_built_on_the_fly") return true;
  return runtimeCoversFullRecipeSpace(runtime, { materialCount, layerCount });
}
