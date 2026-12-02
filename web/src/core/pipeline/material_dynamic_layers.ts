// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/material_dynamic_layers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Dynamic material solver adapter for the P03 pipeline boundary.
//
// Arrays: inputs are NumPy-like arrays, either `{ shape, data }` (NdArray, ShapedArray) or ImageArrays
// (`{ height, width, channels, data }`; a mask has one channel). Results are NdArrays. The ctx is a plain object
// with upstream's keys, as in the other pipeline steps. The three public functions take OpenCV first, like the
// solver; recomputeDynamicMaterialBenefitCurve does not use it.
//
// Differences: the target map of recompute_dynamic_material_benefit_curve must be H x W x 3 (upstream reshapes
// other channel counts to rows of three values). _count_target_keys_in_chunks counts the pixels of each target
// in one pass instead of 32768-pixel chunks; the counts are the same. Python's distinction between 5 and 5.0 does
// not exist in JavaScript, so an integral number is accepted as the backing material index.
import { KeyError, OverflowError, PyTypeError, ValueError } from "../../engine/errors";
import type { TaskContext } from "../../engine/tasks";
import { pyFloatValue, pyInt, pyIntNumber, pyRound, pyStr } from "../../lib/py_builtins";
import type { OpenCV } from "../../wasm/opencv";
import type { MaterialParams } from "../material_color_solver";
import {
  DynamicMaterialCandidateError, type DynamicMaterialLayerOption, DynamicMaterialSolveConfig, type ShapedArray,
  buildMaterialLayerBenefitCurve, solveDynamicMaterialColors,
} from "../material_dynamic_solver";
import type { NdArray } from "../ndarray";
import { isDict, setItem } from "./pipeline_context";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** An array with its NumPy shape (C order). */
interface Shaped {
  readonly data: ArrayLike<number | bigint>;
  readonly shape: readonly number[];
}

/** `{ shape, data }` of an NdArray, a ShapedArray or an ImageArray (one channel: H x W), or null. */
export function shapedOf(value: unknown): Shaped | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as any;
  const data = v.data;
  if (data === null || typeof data !== "object" || typeof data.length !== "number") return null;
  if (Array.isArray(v.shape)) return { data, shape: v.shape };
  if (typeof v.height === "number" && typeof v.width === "number") {
    const channels = typeof v.channels === "number" ? v.channels : 1;
    return { data, shape: channels === 1 ? [v.height, v.width] : [v.height, v.width, channels] };
  }
  return null;
}

/** `isinstance(value, np.ndarray)`: an array with a shape whose data is a typed array. */
export function isArrayValue(value: unknown): boolean {
  const shaped = shapedOf(value);
  return shaped !== null && ArrayBuffer.isView(shaped.data);
}

const shapeText = (shape: readonly number[]) => (shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(",")})`);

/** `np.broadcast_to(np.asarray(mask, dtype=bool), (height, width))` as 0/1 values in C order. */
function broadcastMask(mask: Shaped, height: number, width: number): Uint8Array {
  const shape = mask.shape;
  if (shape.length > 2) {
    throw new ValueError("input operand has more dimensions than allowed by the axis remapping");
  }
  const rows = shape.length === 2 ? shape[0]! : 1;
  const columns = shape.length >= 1 ? shape[shape.length - 1]! : 1;
  if ((rows !== height && rows !== 1) || (columns !== width && columns !== 1)) {
    throw new ValueError(
      "operands could not be broadcast together with remapped shapes [original->remapped]: " +
        `${shapeText(shape)}  and requested shape ${shapeText([height, width])}`,
    );
  }
  const out = new Uint8Array(height * width);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (rows === 1 ? 0 : y) * columns + (columns === 1 ? 0 : x);
      out[y * width + x] = Number(mask.data[at]) !== 0 ? 1 : 0;
    }
  }
  return out;
}

/** One value of `np.asarray(values, dtype=np.uint8)`. */
export function uint8Value(value: unknown): number {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" && !Number.isInteger(value)) {
    // A float is cast like C: truncated (NaN becomes 0).
    return Number.isFinite(value) ? Math.trunc(value) & 0xff : 0;
  }
  const integer = typeof value === "number" ? value : pyIntNumber(value);
  if (integer < 0 || integer > 255) throw new OverflowError(`Python integer ${integer} out of bounds for uint8`);
  return integer;
}

/** `_count_target_keys_in_chunks()`: solid pixels whose RGB key equals each sorted unique key. */
function countTargetKeys(rgb: ArrayLike<number | bigint>, solid: Uint8Array, targetKeys: number[]): number[] {
  const position = new Map(targetKeys.map((key, index) => [key, index]));
  const counts = new Array<number>(targetKeys.length).fill(0);
  if (targetKeys.length === 0 || rgb.length === 0) return counts;
  for (let p = 0; p < solid.length; p++) {
    if (!solid[p]) continue;
    const o = 3 * p;
    // `astype(np.uint32)` of the uint8 map.
    const key = ((Number(rgb[o]) & 0xff) << 16) | ((Number(rgb[o + 1]) & 0xff) << 8) | (Number(rgb[o + 2]) & 0xff);
    const index = position.get(key);
    if (index !== undefined) counts[index]! += 1;
  }
  return counts;
}

export interface BenefitCurvePoint {
  max_effective_layer_count: number;
  weighted_mean_delta_e00: number;
  marginal_delta_e00_reduction: number;
}

/**
 * `recompute_dynamic_material_benefit_curve()`: reweight saved exact layer results for the final target
 * ownership map. `maskSolid` that is not an array (null, a list) treats every pixel as solid.
 */
export function recomputeDynamicMaterialBenefitCurve(
  _cv: OpenCV | null, colorEntries: Iterable<unknown>, targetRgbMap: unknown, maskSolid: unknown,
): BenefitCurvePoint[] {
  const rgb = shapedOf(targetRgbMap);
  if (rgb === null || rgb.shape.length !== 3 || rgb.shape[2] !== 3) {
    throw new ValueError("target_rgb_map must be an H x W x 3 array");
  }
  const [height, width] = rgb.shape as [number, number];
  const mask = isArrayValue(maskSolid) ? shapedOf(maskSolid)! : null;
  const solid = mask === null ? new Uint8Array(height * width).fill(1) : broadcastMask(mask, height, width);

  const parsedEntries: [number, Map<number, number>][] = [];
  for (const entry of colorEntries) {
    if (!isDict(entry)) continue;
    const target = entry.target_srgb;
    const options = entry.layer_cap_options;
    if (!Array.isArray(target) || target.length !== 3 || !Array.isArray(options) || options.length === 0) continue;
    const optionMap = new Map<number, number>();
    for (const option of options) {
      if (!isDict(option)) continue;
      let layerCap: number;
      let deltaE00: number;
      try {
        if (!("max_effective_layer_count" in option)) throw new KeyError("max_effective_layer_count");
        layerCap = Number(pyInt(option.max_effective_layer_count));
        if (!("delta_e00" in option)) throw new KeyError("delta_e00");
        deltaE00 = pyFloatValue(option.delta_e00);
      } catch (error) {
        if (error instanceof KeyError || error instanceof PyTypeError || error instanceof ValueError) continue;
        throw error;
      }
      optionMap.set(layerCap, deltaE00);
    }
    if (optionMap.size === 0) continue;
    const [r, g, b] = target.map(uint8Value) as [number, number, number];
    parsedEntries.push([(r << 16) | (g << 8) | b, optionMap]);
  }
  if (parsedEntries.length === 0) return [];

  const targetKeys = [...new Set(parsedEntries.map(([key]) => key))].sort((a, b) => a - b);
  const targetCounts = countTargetKeys(rgb.data, solid, targetKeys);
  const countOf = new Map(targetKeys.map((key, index) => [key, targetCounts[index]!]));
  const entryCounts = parsedEntries.map(([key]) => countOf.get(key)!);

  const allLayerCaps = new Set<number>();
  parsedEntries.forEach(([, optionMap], index) => {
    if (entryCounts[index]! > 0) for (const cap of optionMap.keys()) allLayerCaps.add(cap);
  });
  if (allLayerCaps.size === 0) return [];

  const benefitCurve: BenefitCurvePoint[] = [];
  let previousMean: number | null = null;
  for (const layerCap of [...allLayerCaps].sort((a, b) => a - b)) {
    let totalPixels = 0;
    let weightedSum = 0;
    parsedEntries.forEach(([, options], index) => {
      const count = entryCounts[index]!;
      if (count > 0 && options.has(layerCap)) totalPixels += count;
    });
    parsedEntries.forEach(([, options], index) => {
      const count = entryCounts[index]!;
      if (count > 0 && options.has(layerCap)) weightedSum += count * options.get(layerCap)!;
    });
    const weightedMean = weightedSum / totalPixels;
    const reduction = previousMean === null ? 0.0 : previousMean - weightedMean;
    // max(0.0, reduction)
    const marginal = reduction > 0.0 ? reduction : 0.0;
    benefitCurve.push({
      max_effective_layer_count: layerCap,
      weighted_mean_delta_e00: pyRound(weightedMean, 12),
      marginal_delta_e00_reduction: pyRound(marginal, 12),
    });
    previousMean = weightedMean;
  }
  return benefitCurve;
}

/** `_dynamic_option_metadata()`: one solver option in the pipeline Top-to-Bottom convention. */
function dynamicOptionMetadata(option: DynamicMaterialLayerOption): Record<string, any> {
  return {
    max_effective_layer_count: Math.trunc(option.max_effective_layer_count),
    actual_layer_count: Math.trunc(option.actual_layer_count),
    matched_srgb: option.matched_srgb.map(Math.trunc),
    actual_recipe_top_to_bottom: [...option.actual_recipe_bottom_to_top].reverse().map(Math.trunc),
    print_recipe_top_to_bottom: [...option.print_recipe_bottom_to_top].reverse().map(Math.trunc),
    delta_e00: option.delta_e00,
  };
}

/** The keyword arguments of `solve_dynamic_material_targets()`. */
export interface SolveDynamicMaterialTargetsArgs {
  /** Sorted unique target RGB rows, (T, 3). */
  uniqueColors: ShapedArray;
  /** Pixel ownership count for every target row. */
  pixelCounts: ArrayLike<number | bigint>;
  materials: readonly MaterialParams[];
  backingMaterialIndex: number;
  layerHeightMm: number;
  substrate: string;
  minLayerCount: number;
  maxLayerCount: number;
  deltaE00Tolerance: number;
}

/** Matched RGB (T, 3), padded Top-to-Bottom print recipes (T, max), selected ΔE00 (T,), dynamic and solver metadata. */
export type DynamicMaterialTargets = [
  matchedRgb: NdArray<"uint8">, printRecipes: NdArray<"int32">, selectedDeltaE00: NdArray<"float64">,
  dynamicInfo: Record<string, any>, solverMeta: Record<string, any>,
];

/**
 * `solve_dynamic_material_targets()`: solve dynamic material targets and build serializable pipeline metadata.
 * The exact solver owns Bottom-to-Top recipes; this boundary reverses each selected recipe once.
 */
export async function solveDynamicMaterialTargets(
  cv: OpenCV, args: SolveDynamicMaterialTargetsArgs, context?: TaskContext,
): Promise<DynamicMaterialTargets> {
  const config = new DynamicMaterialSolveConfig(args.minLayerCount, args.maxLayerCount, args.deltaE00Tolerance);
  const backing: unknown = args.backingMaterialIndex;
  if (typeof backing === "boolean" ||
    !(typeof backing === "bigint" || (typeof backing === "number" && Number.isInteger(backing)))) {
    throw new DynamicMaterialCandidateError("backing material index must be an integer", {
      layer_count: config.max_layer_count, phase: "backing_material",
    });
  }
  const backingIndex = Number(backing);
  const materials = args.materials;
  if (!(backingIndex >= 0 && backingIndex < materials.length)) {
    throw new DynamicMaterialCandidateError("backing material index is outside the material palette", {
      layer_count: config.max_layer_count, phase: "backing_material",
    });
  }

  const targetCount = args.uniqueColors.shape[0]!;
  if (targetCount === 0) {
    const dynamicInfo = {
      enabled: true,
      min_layer_count: config.min_layer_count,
      max_layer_count: config.max_layer_count,
      delta_e00_tolerance: config.delta_e00_tolerance,
      engine: "none",
      candidate_count_before_dedup: 0,
      candidate_count_after_dedup: 0,
      colors: [],
      benefit_curve: [],
      benefit_curve_scope: "all_printable_pixels",
      benefit_curve_pixel_count: 0,
    };
    const solverMeta = {
      dynamic_engine: "none",
      dynamic_min_layer_count: config.min_layer_count,
      dynamic_max_layer_count: config.max_layer_count,
      dynamic_delta_e00_tolerance: config.delta_e00_tolerance,
      dynamic_candidate_count_before_dedup: 0,
      dynamic_candidate_count_after_dedup: 0,
    };
    return [
      { dtype: "uint8", shape: [0, 3], data: new Uint8Array(0) },
      { dtype: "int32", shape: [0, config.max_layer_count], data: new Int32Array(0) },
      { dtype: "float64", shape: [0], data: new Float64Array(0) },
      dynamicInfo,
      solverMeta,
    ];
  }

  const solveResult = await solveDynamicMaterialColors(
    cv, args.uniqueColors, materials, backingIndex, args.layerHeightMm, args.substrate, config, null, { context });
  const resultError = (message: string) => new DynamicMaterialCandidateError(message, {
    layer_count: config.max_layer_count, phase: "result_validation",
  });
  if (solveResult.matches.length !== targetCount) throw resultError("solver result count does not match target count");

  const maxLayers = config.max_layer_count;
  const matched = new Uint8Array(targetCount * 3);
  const printRows = new Int32Array(targetCount * maxLayers);
  const selectedDeltaE00 = new Float64Array(targetCount);
  const colorEntries: Record<string, any>[] = [];
  const width = args.uniqueColors.shape[1] ?? 1;
  solveResult.matches.forEach((match, row) => {
    const target = Array.from({ length: width }, (_v, c) => pyIntNumber(args.uniqueColors.data[row * width + c]));
    if (match.target_srgb.length !== target.length || match.target_srgb.some((value, c) => value !== target[c])) {
      throw resultError("solver target order does not match sorted unique colors");
    }
    const selected = match.selected;
    const actualCount = Math.trunc(selected.actual_layer_count);
    const paddingCount = maxLayers - actualCount;
    const actualBottomToTop = selected.actual_recipe_bottom_to_top.map(Math.trunc);
    const printBottomToTop = selected.print_recipe_bottom_to_top.map(Math.trunc);
    // Python slices: a negative padding counts from the end, as with Array.slice.
    const tail = printBottomToTop.slice(paddingCount);
    if (
      actualBottomToTop.length !== actualCount ||
      printBottomToTop.length !== maxLayers ||
      tail.length !== actualBottomToTop.length || tail.some((value, i) => value !== actualBottomToTop[i]) ||
      printBottomToTop.slice(0, paddingCount).some((value) => value !== backingIndex)
    ) {
      throw resultError("solver returned an invalid padded print recipe");
    }
    const selectedMeta = dynamicOptionMetadata(selected);
    const capOptions = match.layer_cap_options.map(dynamicOptionMetadata);
    matched.set(selectedMeta.matched_srgb, row * 3);
    printRows.set(selectedMeta.print_recipe_top_to_bottom, row * maxLayers);
    selectedDeltaE00[row] = selected.delta_e00;
    colorEntries.push({
      target_srgb: target,
      matched_srgb: selectedMeta.matched_srgb,
      actual_layer_count: actualCount,
      padding_layer_count: paddingCount,
      actual_recipe_top_to_bottom: selectedMeta.actual_recipe_top_to_bottom,
      print_recipe_top_to_bottom: selectedMeta.print_recipe_top_to_bottom,
      selected_delta_e00: selected.delta_e00,
      best_range_delta_e00: match.best_range.delta_e00,
      fixed_max_delta_e00: match.fixed_max_delta_e00,
      delta_e00_sacrifice: match.delta_e00_sacrifice,
      layer_cap_options: capOptions,
    });
  });

  const pixelCounts = Array.from(args.pixelCounts, (value) => pyIntNumber(value));
  const benefitPoints = buildMaterialLayerBenefitCurve(solveResult.matches, pixelCounts);
  const benefitCurve = benefitPoints.map((point) => ({
    max_effective_layer_count: Math.trunc(point.max_effective_layer_count),
    weighted_mean_delta_e00: point.weighted_mean_delta_e00,
    marginal_delta_e00_reduction: point.marginal_delta_e00_reduction,
  }));
  const dynamicInfo = {
    enabled: true,
    min_layer_count: config.min_layer_count,
    max_layer_count: config.max_layer_count,
    delta_e00_tolerance: config.delta_e00_tolerance,
    engine: pyStr(solveResult.engine),
    candidate_count_before_dedup: Math.trunc(solveResult.candidate_count_before_dedup),
    candidate_count_after_dedup: Math.trunc(solveResult.candidate_count_after_dedup),
    colors: colorEntries,
    benefit_curve: benefitCurve,
    benefit_curve_scope: "all_printable_pixels",
    benefit_curve_pixel_count: pixelCounts.reduce((sum, value) => sum + value, 0),
  };
  const solverMeta = {
    dynamic_engine: pyStr(solveResult.engine),
    dynamic_min_layer_count: config.min_layer_count,
    dynamic_max_layer_count: config.max_layer_count,
    dynamic_delta_e00_tolerance: config.delta_e00_tolerance,
    dynamic_candidate_count_before_dedup: Math.trunc(solveResult.candidate_count_before_dedup),
    dynamic_candidate_count_after_dedup: Math.trunc(solveResult.candidate_count_after_dedup),
  };
  return [
    { dtype: "uint8", shape: [targetCount, 3], data: matched },
    { dtype: "int32", shape: [targetCount, maxLayers], data: printRows },
    { dtype: "float64", shape: [targetCount], data: selectedDeltaE00 },
    dynamicInfo,
    solverMeta,
  ];
}

/** Upstream's internal alias, kept for staged pipeline modules. */
export const _solveDynamicMaterialTargets = solveDynamicMaterialTargets;

/**
 * `_record_dynamic_material_error()`: record a typed dynamic failure in the ctx (without partial solve output) and
 * set ctx["error"]. Returns the ctx.
 */
export function recordDynamicMaterialError<T extends Record<string, any>>(ctx: T, exc: unknown): T {
  const error = exc as any;
  const isObject = error !== null && typeof error === "object";
  const phase = isObject && "phase" in error ? pyStr(error.phase) : "dynamic_solve";
  const layerCount = isObject && "layer_count" in error ? error.layer_count : null;
  setItem(ctx, "material_dynamic_layer_error", {
    exception: exc,
    error_type: exc instanceof Error ? exc.name : typeof exc,
    message: exc instanceof Error ? exc.message : String(exc),
    layer_count: layerCount !== null && layerCount !== undefined ? pyIntNumber(layerCount) : null,
    phase,
  });
  setItem(ctx, "error", "[P03] 动态耗材层数求解失败。 / Dynamic material layer solve failed.");
  return ctx;
}
