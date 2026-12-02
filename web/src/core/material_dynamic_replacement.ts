// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_dynamic_replacement.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Pure dynamic-material rebuild service for post-preview colour edits.
//
// Arrays are NdArrays (`{ dtype, shape, data }`; masks may also be `{ shape, data }` or one-channel ImageArrays);
// the results are new NdArrays and the inputs are not changed. Region masks are a Map or a plain object keyed by
// region id. Difference: the RGB maps must have three channels (upstream would go on with other channel counts
// until the solver rejects the target rows).
import { ValueError } from "../engine/errors";
import type { TaskContext } from "../engine/tasks";
import { pyBool, pyIntNumber, pyStr } from "../lib/py_builtins";
import type { OpenCV } from "../wasm/opencv";
import type { MaterialParams } from "./material_color_solver";
import { DynamicMaterialCandidateError } from "./material_dynamic_solver";
import type { NdArray } from "./ndarray";
import {
  type DynamicMaterialTargets, type SolveDynamicMaterialTargetsArgs, isArrayValue, recomputeDynamicMaterialBenefitCurve,
  shapedOf, solveDynamicMaterialTargets, uint8Value,
} from "./pipeline/material_dynamic_layers";
import { isDict } from "./pipeline/pipeline_context";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Complete cache payload produced by one dynamic replacement rebuild. */
export interface DynamicMaterialReplacementResult {
  readonly matched_rgb: NdArray<"uint8">;
  readonly material_matrix: NdArray;
  readonly target_rgb_map: NdArray<"uint8">;
  readonly dynamic_layer_info: Record<string, any>;
  readonly solver_info: Record<string, any>;
}

export type DynamicTargetSolver = (
  cv: OpenCV, args: SolveDynamicMaterialTargetsArgs, context?: TaskContext,
) => Promise<DynamicMaterialTargets>;

/** The keyword arguments of `rebuild_dynamic_material_after_replacement()`. */
export interface RebuildDynamicMaterialArgs {
  /** Post-edit matched RGB image, H x W x 3. */
  updatedRgb: unknown;
  /** Pixels changed by the edit, H x W. */
  diffMask: unknown;
  /** Pre-edit target-ownership RGB map, H x W x 3. */
  targetRgbMap: unknown;
  /** Printable-pixel mask, H x W. */
  solidMask: unknown;
  /** Existing fixed-width print recipe matrix, H x W x max_layer_count. */
  materialMatrix: NdArray;
  materials: readonly MaterialParams[];
  backingMaterialIndex: number;
  layerHeightMm: number;
  substrate: string;
  minLayerCount: number;
  maxLayerCount: number;
  deltaE00Tolerance: number;
  /** Manual-region masks keyed by region id. */
  regionMasks?: Map<string, unknown> | Record<string, unknown> | null;
  /** Stored manual recipe overrides. */
  recipeOverrides?: readonly unknown[] | null;
  /** Solver metadata to preserve. */
  existingSolverInfo?: Record<string, any> | null;
  /** Exact target solver seam for tests. */
  solver?: DynamicTargetSolver;
}

const sameShape = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

function boolValues(data: ArrayLike<number | bigint>): Uint8Array {
  return Uint8Array.from({ length: data.length }, (_v, i) => (Number(data[i]) !== 0 ? 1 : 0));
}

/** `rebuild_dynamic_material_after_replacement()`: re-solve automatic targets while preserving manual region recipes. */
export async function rebuildDynamicMaterialAfterReplacement(
  cv: OpenCV, args: RebuildDynamicMaterialArgs, context?: TaskContext,
): Promise<DynamicMaterialReplacementResult> {
  const maxLayerCount = args.maxLayerCount;
  const fail = (message: string, phase: string, target?: number[]) =>
    new DynamicMaterialCandidateError(message, { layer_count: maxLayerCount, phase, target_srgb: target ?? null });
  const asShaped = (value: unknown, name: string) => {
    const shaped = shapedOf(value);
    if (shaped === null) throw new ValueError(`${name} must be an array`);
    return shaped;
  };
  const updated = asShaped(args.updatedRgb, "updated_rgb");
  const changedArray = asShaped(args.diffMask, "diff_mask");
  const targetsArray = asShaped(args.targetRgbMap, "target_rgb_map");
  const solidArray = asShaped(args.solidMask, "solid_mask");
  const matrix = args.materialMatrix;
  if (!sameShape(updated.shape, targetsArray.shape) || !sameShape(updated.shape.slice(0, 2), changedArray.shape)) {
    throw fail("dynamic replacement RGB maps are inconsistent", "target_map");
  }
  if (!sameShape(solidArray.shape, changedArray.shape) || !sameShape(matrix.shape.slice(0, 2), changedArray.shape)) {
    throw fail("dynamic replacement masks or material matrix are inconsistent", "target_map");
  }
  if (matrix.shape.length !== 3 || matrix.shape[2] !== maxLayerCount) {
    throw fail("dynamic material matrix width does not match configured maximum", "result_validation");
  }
  if (updated.shape.length !== 3 || updated.shape[2] !== 3) throw new ValueError("updated_rgb must be H x W x 3");

  const matched = Uint8Array.from(updated.data as ArrayLike<number>, (value) => Number(value) & 0xff);
  const changed = boolValues(changedArray.data);
  const targets = Uint8Array.from(targetsArray.data as ArrayLike<number>, (value) => Number(value) & 0xff);
  const solid = boolValues(solidArray.data);
  const pixels = solid.length;

  const updatedTargetMap = targets.slice();
  for (let p = 0; p < pixels; p++) {
    if (changed[p]) updatedTargetMap.set(matched.subarray(3 * p, 3 * p + 3), 3 * p);
  }
  const keyAt = (p: number) =>
    (updatedTargetMap[3 * p]! << 16) | (updatedTargetMap[3 * p + 1]! << 8) | updatedTargetMap[3 * p + 2]!;
  // np.unique(updated_target_map[solid], axis=0, return_counts=True)
  const countByKey = new Map<number, number>();
  for (let p = 0; p < pixels; p++) {
    if (solid[p]) countByKey.set(keyAt(p), (countByKey.get(keyAt(p)) ?? 0) + 1);
  }
  const targetKeys = [...countByKey.keys()].sort((a, b) => a - b);
  if (targetKeys.length === 0) throw fail("dynamic replacement target image contains no printable colours", "target_map");
  const targetRgbs = new Uint8Array(targetKeys.length * 3);
  targetKeys.forEach((key, i) => targetRgbs.set([key >> 16, (key >> 8) & 0xff, key & 0xff], 3 * i));

  const solver = args.solver ?? solveDynamicMaterialTargets;
  const [, , , newInfo, newSolverInfo] = await solver(cv, {
    uniqueColors: { data: targetRgbs, shape: [targetKeys.length, 3] },
    pixelCounts: targetKeys.map((key) => countByKey.get(key)!),
    materials: args.materials,
    backingMaterialIndex: args.backingMaterialIndex,
    layerHeightMm: args.layerHeightMm,
    substrate: args.substrate,
    minLayerCount: args.minLayerCount,
    maxLayerCount,
    deltaE00Tolerance: args.deltaE00Tolerance,
  }, context);
  const entriesByTarget = new Map<string, Record<string, any>>();
  const newColors: unknown = isDict(newInfo) ? newInfo.colors : null;
  for (const entry of Array.isArray(newColors) ? newColors : []) {
    if (!isDict(entry)) continue;
    const rawTarget = entry.target_srgb;
    if (!Array.isArray(rawTarget) || rawTarget.length !== 3) continue;
    entriesByTarget.set(rawTarget.map((value) => pyIntNumber(value)).join(","), entry);
  }

  const manual = new Uint8Array(pixels);
  const regionMasks = args.regionMasks;
  const masks: Map<string, unknown> = regionMasks instanceof Map ? regionMasks
    : isDict(regionMasks) ? new Map(Object.entries(regionMasks)) : new Map();
  for (const override of args.recipeOverrides || []) {
    if (!isDict(override)) throw fail("dynamic recipe override entry is invalid", "manual_mask");
    const regionId = pyStr(pyBool(override.region_id) ? override.region_id : "");
    const regionMask = masks.get(regionId);
    const shaped = isArrayValue(regionMask) ? shapedOf(regionMask)! : null;
    if (shaped === null || !sameShape(shaped.shape, solidArray.shape)) {
      throw fail("dynamic recipe override mask is missing or inconsistent", "manual_mask");
    }
    const normalized = boolValues(shaped.data);
    if (!normalized.some((value) => value !== 0)) throw fail("dynamic recipe override mask is empty", "manual_mask");
    for (let p = 0; p < pixels; p++) manual[p] |= normalized[p]!;
  }
  const automatic = Uint8Array.from(solid, (value, p) => (value && !manual[p] ? 1 : 0));

  const layers = matrix.shape[2]!;
  const rebuilt = (matrix.data as any).slice();
  const isBigInt = rebuilt instanceof BigInt64Array || rebuilt instanceof BigUint64Array;
  for (let index = 0; index < targetKeys.length; index++) {
    const key = targetKeys[index]!;
    const color = [key >> 16, (key >> 8) & 0xff, key & 0xff];
    const entry = entriesByTarget.get(color.join(","));
    if (entry === undefined) {
      throw fail("no dynamic metadata entry is available for a replacement target", "exact_search", color);
    }
    const matchedValues = entry.matched_srgb;
    const printValues = entry.print_recipe_top_to_bottom;
    if (!Array.isArray(matchedValues) || matchedValues.length !== 3 ||
      !Array.isArray(printValues) || printValues.length !== maxLayerCount) {
      throw fail("dynamic replacement metadata is inconsistent", "result_validation", color);
    }
    const pixelsOfColor: number[] = [];
    for (let p = 0; p < pixels; p++) if (automatic[p] && keyAt(p) === key) pixelsOfColor.push(p);
    if (pixelsOfColor.length === 0) continue;
    const rgb = matchedValues.map(uint8Value);
    // np.asarray(print_values).astype(rebuilt_matrix.dtype)
    const recipe = printValues.map((value: any) => {
      const number = Number(value);
      if (isBigInt) return BigInt(Math.trunc(number));
      return matrix.dtype === "bool" ? (number !== 0 ? 1 : 0) : number;
    });
    for (const p of pixelsOfColor) {
      matched.set(rgb, 3 * p);
      for (let l = 0; l < layers; l++) rebuilt[p * layers + l] = recipe[l];
    }
  }

  const dynamicInfo: Record<string, any> = { ...newInfo };
  dynamicInfo.benefit_curve = recomputeDynamicMaterialBenefitCurve(
    cv,
    Array.isArray(newColors) ? newColors : [],
    { dtype: "uint8", shape: [...targetsArray.shape], data: updatedTargetMap },
    { dtype: "bool", shape: [...solidArray.shape], data: automatic },
  );
  // A stale region mask may include transparent pixels. It should neither switch the curve label nor claim that
  // printable automatic coverage was reduced unless it actually intersects the printable preview.
  const hasManualCoverage = manual.some((value, p) => value !== 0 && solid[p] !== 0);
  dynamicInfo.benefit_curve_scope = hasManualCoverage ? "automatic_pixels" : "all_printable_pixels";
  dynamicInfo.benefit_curve_pixel_count = automatic.reduce((sum, value) => sum + value, 0);

  const solverInfo: Record<string, any> = { ...(args.existingSolverInfo || {}), ...newSolverInfo };
  return {
    matched_rgb: { dtype: "uint8", shape: [...updated.shape], data: matched },
    material_matrix: { dtype: matrix.dtype, shape: [...matrix.shape], data: rebuilt } as NdArray,
    target_rgb_map: { dtype: "uint8", shape: [...targetsArray.shape], data: updatedTargetMap },
    dynamic_layer_info: dynamicInfo,
    solver_info: solverInfo,
  };
}
