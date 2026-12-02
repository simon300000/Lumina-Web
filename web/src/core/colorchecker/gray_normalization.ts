// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/gray_normalization.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Colours are flat float64 (N, 3) rows.
import { PyTypeError, ValueError } from "../../engine/errors";
import { lstsq } from "../../lib/lstsq";
import { linspace } from "../../lib/np_math";
import { average, mean, sum } from "../../lib/np_reduce";
import { medianRows } from "../../lib/np_stats";
import { formatGeneral, pyFloatValue, pyLower, pyRound, pyStrip } from "../../lib/py_builtins";
import { strOr } from "./color_models";

export const GRAY_PATCH_MIN_INDEX = 19;
export const GRAY_PATCH_MAX_INDEX = 24;
export type GrayAffineMode = "auto" | "enabled" | "fallback";
export type GrayAffine = Record<string, any>;
export interface PatchDetail { index?: unknown; exclude_reasons?: unknown; [key: string]: unknown }

const roundFloat = (value: number | null, digits = 8) => (value === null ? null : pyRound(value, digits));

function neutralAxisLevel(rows: Float64Array, method: string): Float64Array {
  const n = rows.length / 3;
  if (method === "mean") return mean({ data: rows, shape: [n, 3] }, 1) as Float64Array;
  if (method === "median") return medianRows(rows, n, 3) as Float64Array;
  throw new ValueError("neutral_axis_method must be median or mean.");
}

function weightedRmse(actual: Float64Array, predicted: Float64Array, weights: Float64Array): number {
  const squares = actual.map((a, i) => (a - predicted[i]!) * (a - predicted[i]!));
  return Math.sqrt(average(squares, weights));
}

function weightedR2(actual: Float64Array, predicted: Float64Array, weights: Float64Array): number {
  const m = average(actual, weights);
  const ssTot = sum(weights.map((w, i) => w * ((actual[i]! - m) * (actual[i]! - m))));
  const ssRes = sum(weights.map((w, i) => w * ((actual[i]! - predicted[i]!) * (actual[i]! - predicted[i]!))));
  if (ssTot <= 1e-14) return ssRes <= 1e-14 ? 1.0 : 0.0;
  return 1.0 - ssRes / ssTot;
}

function ratioSpan(reference: Float64Array, measured: Float64Array): number | null {
  if (measured.some((v) => v <= 1e-10)) return null;
  const ratios = reference.map((r, i) => r / measured[i]!);
  if (ratios.length === 0 || !ratios.every(Number.isFinite)) return null;
  return Math.max(...ratios) - Math.min(...ratios);
}

const MODE_ALIASES: Record<string, GrayAffineMode> = {
  "": "auto",
  default: "auto",
  on: "enabled",
  enable: "enabled",
  force_enabled: "enabled",
  forced_enabled: "enabled",
  true: "enabled",
  开启: "enabled",
  off: "fallback",
  disable: "fallback",
  disabled: "fallback",
  force_fallback: "fallback",
  forced_fallback: "fallback",
  false: "fallback",
  回退: "fallback",
};

export function normalizeGrayAffineMode(mode: unknown): GrayAffineMode {
  let value: string = pyLower(pyStrip(strOr(mode, "auto"))).replaceAll("-", "_");
  value = Object.hasOwn(MODE_ALIASES, value) ? MODE_ALIASES[value]! : value;
  if (!["auto", "enabled", "fallback"].includes(value)) throw new ValueError("gray_affine_mode must be auto, enabled, or fallback.");
  return value as GrayAffineMode;
}

/** `float(value)` if finite, else the fallback (also for values float() refuses). */
function finiteFloat(value: unknown, fallback: number): number {
  let parsed: number;
  try {
    parsed = pyFloatValue(value);
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError) return fallback;
    throw error;
  }
  return Number.isFinite(parsed) ? parsed : fallback;
}

function fitThroughOrigin(measured: Float64Array, reference: Float64Array, weights: Float64Array): number {
  const denominator = sum(weights.map((w, i) => w * measured[i]! * measured[i]!));
  if (denominator <= 1e-14) return 1.0;
  const value = sum(weights.map((w, i) => w * measured[i]! * reference[i]!)) / denominator;
  return Math.min(Math.max(value, 0.05), 20.0);
}

function fitAffine(measured: Float64Array, reference: Float64Array, weights: Float64Array): [number, number] {
  const n = measured.length;
  const design = new Float64Array(n * 2);
  const rhs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const w = Math.sqrt(weights[i]!);
    design[i * 2] = measured[i]! * w;
    design[i * 2 + 1] = 1.0 * w;
    rhs[i] = reference[i]! * w;
  }
  const coefficients = lstsq(design, n, 2, rhs, 1);
  return [coefficients[0]!, coefficients[1]!];
}

/** `int(detail.get("index") or 0)` */
export const detailIndex = (detail: PatchDetail, fallback = 0): number => {
  const value = detail.index;
  return value === null || value === undefined || value === 0 || value === false || value === "" ? fallback : Math.trunc(Number(value));
};

const hasReasons = (detail: PatchDetail) => Array.isArray(detail.exclude_reasons) ? detail.exclude_reasons.length > 0 : Boolean(detail.exclude_reasons);

function rowsFromPatchDetails(details: readonly PatchDetail[] | null): number[] {
  if (!details || details.length === 0) return [];
  const rows: number[] = [];
  details.forEach((detail, row) => {
    const index = detailIndex(detail);
    if (index < GRAY_PATCH_MIN_INDEX || index > GRAY_PATCH_MAX_INDEX) return;
    if (hasReasons(detail)) return;
    rows.push(row);
  });
  return rows;
}

function patchIndicesForRows(rows: readonly number[], details: readonly PatchDetail[] | null): number[] {
  return rows.map((row) => (details && details.length && row >= 0 && row < details.length
    ? detailIndex(details[row]!, row + 1)
    : row + 1));
}

function isMonotonicLikeReference(values: Float64Array, reference: Float64Array, tolerance = 1e-8): boolean {
  const valueDiff = values.slice(1).map((v, i) => v - values[i]!);
  const referenceDiff = reference.slice(1).map((v, i) => v - reference[i]!);
  const direction = sum(referenceDiff);
  if (Math.abs(direction) <= tolerance) return true;
  if (direction < 0.0) return valueDiff.every((d) => d <= tolerance);
  return valueDiff.every((d) => d >= -tolerance);
}

export function disableGrayAffineNormalization(normalization: GrayAffine, failures: readonly string[]): GrayAffine {
  const updated: GrayAffine = { ...normalization };
  const legacyScale = pyFloatValue(updated.legacy_exposure_scale || updated.scale || 1.0);
  let existing: string[] = [];
  const gates = updated.gates;
  if (gates && typeof gates === "object" && !Array.isArray(gates)) existing = (gates.failures || []).map(String);
  const merged = [...existing];
  for (const failure of failures) if (!merged.includes(failure)) merged.push(failure);
  updated.enabled = false;
  updated.scale = legacyScale;
  updated.offset = 0.0;
  updated.intercept = 0.0;
  updated.gates = { passed: false, failures: merged };
  updated.fallback_reason = merged.length ? merged.join("; ") : "gray_affine_disabled";
  return updated;
}

export function applyGrayAffineMode(normalization: GrayAffine, mode: GrayAffineMode): GrayAffine {
  if (mode === "auto") return { ...normalization, mode: "auto", requested_mode: "auto", forced: false };
  if (mode === "fallback") {
    const updated = disableGrayAffineNormalization(normalization, ["gray affine fallback forced by user mode"]);
    return { ...updated, mode: "fallback", requested_mode: "fallback", forced: true };
  }
  const updated: GrayAffine = { ...normalization };
  const fallbackScale = finiteFloat(updated.scale, finiteFloat(updated.legacy_exposure_scale, 1.0));
  const scale = finiteFloat(updated.estimated_scale, fallbackScale);
  const offset = finiteFloat(updated.estimated_offset, finiteFloat(updated.offset, 0.0));
  const intercept = finiteFloat(updated.estimated_intercept, -scale * offset);
  const gates = updated.gates;
  let failures: string[] = [];
  if (gates && typeof gates === "object" && !Array.isArray(gates)) failures = (gates.failures || []).map(String);
  Object.assign(updated, {
    mode: "enabled",
    requested_mode: "enabled",
    forced: true,
    enabled: true,
    scale,
    offset,
    intercept,
    fallback_reason: null,
    gates: { passed: failures.length === 0, failures, overridden_by_mode: failures.length > 0 },
  });
  return updated;
}

export function estimateGrayAffineNormalization(
  measuredWb: Float64Array,
  referenceLinearRgb: Float64Array,
  {
    patchDetails = null, usedGrayRows = null, minValidGrayPatches = 4, neutralAxisMethod = "median",
    maxOffsetBlackLevelRatio = 0.85,
  }: {
    patchDetails?: readonly PatchDetail[] | null; usedGrayRows?: readonly number[] | null; minValidGrayPatches?: number;
    neutralAxisMethod?: string; maxOffsetBlackLevelRatio?: number;
  } = {},
): GrayAffine {
  const n = measuredWb.length / 3;
  if (!Number.isInteger(n)) throw new ValueError("measured_wb must have shape Nx3.");
  if (referenceLinearRgb.length !== measuredWb.length) throw new ValueError("reference_linear_rgb must have the same Nx3 shape.");

  // `list(used_gray_rows or _rows_from_patch_details(...))`
  let rows = usedGrayRows && usedGrayRows.length ? [...usedGrayRows] : rowsFromPatchDetails(patchDetails);
  rows = rows.filter((row) => row >= 0 && row < n);
  const patchIndices = patchIndicesForRows(rows, patchDetails);
  const failures: string[] = [];
  if (rows.length < minValidGrayPatches) failures.push(`insufficient valid gray patches: ${rows.length}/${minValidGrayPatches}`);

  if (rows.length === 0) {
    return {
      mode: "auto",
      enabled: false,
      method: "neutral_gray_affine",
      scale: 1.0,
      offset: 0.0,
      intercept: 0.0,
      legacy_exposure_scale: 1.0,
      input_space: "white_balanced_linear_camera_rgb",
      input_coordinate: "neutral-axis coordinate in white-balanced camera RGB",
      neutral_axis_method: neutralAxisMethod,
      reference_gray_level_source: "reference_linear_rgb_neutral_axis",
      applied_before: "color_model",
      used_gray_patches: patchIndices,
      min_valid_gray_patches: minValidGrayPatches,
      fit: {
        affine_r2: null, through_origin_r2_before: null, pure_gain_rmse: null, affine_rmse: null,
        affine_vs_gain_improvement: null, ratio_span_before: null, ratio_span_after: null,
      },
      gates: { passed: false, failures },
      fallback_reason: failures.length ? failures.join("; ") : "no_valid_gray_patches",
    };
  }

  const pick = (source: Float64Array) => {
    const out = new Float64Array(rows.length * 3);
    rows.forEach((row, i) => out.set(source.subarray(row * 3, row * 3 + 3), i * 3));
    return out;
  };
  const measuredLevel = neutralAxisLevel(pick(measuredWb), neutralAxisMethod);
  const referenceLevel = neutralAxisLevel(pick(referenceLinearRgb), neutralAxisMethod).map((v) => Math.max(v, 1e-10));
  const weights = new Float64Array(referenceLevel.length).fill(1.0);

  const pureGain = fitThroughOrigin(measuredLevel, referenceLevel, weights);
  const purePredicted = measuredLevel.map((v) => pureGain * v);
  const [estimatedScale, estimatedIntercept] = fitAffine(measuredLevel, referenceLevel, weights);
  const estimatedOffset = Math.abs(estimatedScale) > 1e-14 ? -estimatedIntercept / estimatedScale : 0.0;

  const blackLevel = measuredLevel.length ? Math.min(...measuredLevel) : 0.0;
  const maxOffset = blackLevel * maxOffsetBlackLevelRatio;
  const offsetCapped = Number.isFinite(estimatedOffset) && estimatedOffset > maxOffset;

  type Candidate = [offset: number, scale: number, intercept: number, rmse: number, span: number | null];
  const candidates: Candidate[] = [];
  const addCandidate = (offsetValue: number) => {
    const shifted = measuredLevel.map((v) => v - offsetValue);
    if (shifted.some((v) => v <= 1e-10)) return;
    const scaleValue = fitThroughOrigin(shifted, referenceLevel, weights);
    const interceptValue = -scaleValue * offsetValue;
    const predicted = shifted.map((v) => scaleValue * v);
    candidates.push([offsetValue, scaleValue, interceptValue, weightedRmse(referenceLevel, predicted, weights),
      ratioSpan(referenceLevel, predicted)]);
  };
  addCandidate(0.0);
  if (Number.isFinite(estimatedOffset) && estimatedOffset >= 0.0 && estimatedOffset <= maxOffset) addCandidate(estimatedOffset);
  if (maxOffset > 0.0) for (const offsetValue of linspace(0.0, maxOffset, 81)) addCandidate(offsetValue);

  let affineOffset: number;
  let affineScale: number;
  let affineIntercept: number;
  if (candidates.length) {
    // min() keeps the first of equal keys
    let best = candidates[0]!;
    const key = (c: Candidate): [number, number] => [c[4] === null ? Infinity : c[4], c[3]];
    for (const candidate of candidates.slice(1)) {
      const [a0, a1] = key(candidate);
      const [b0, b1] = key(best);
      if (a0 < b0 || (a0 === b0 && a1 < b1)) best = candidate;
    }
    [affineOffset, affineScale, affineIntercept] = best;
  } else {
    affineOffset = 0.0;
    affineScale = pureGain;
    affineIntercept = 0.0;
  }
  const affinePredicted = measuredLevel.map((v) => affineScale * v + affineIntercept);
  const normalizedLevel = measuredLevel.map((v) => affineScale * (v - affineOffset));

  const pureRmse = weightedRmse(referenceLevel, purePredicted, weights);
  const affineRmse = weightedRmse(referenceLevel, affinePredicted, weights);
  const improvement = pureRmse <= 1e-14 ? 0.0 : (pureRmse - affineRmse) / pureRmse;
  const ratioBefore = ratioSpan(referenceLevel, measuredLevel);
  const ratioAfter = ratioSpan(referenceLevel, normalizedLevel);

  if (!Number.isFinite(estimatedScale) || estimatedScale <= 0.0) {
    failures.push(`affine scale must be positive; got ${formatGeneral(estimatedScale, 6)}`);
  }
  if (!Number.isFinite(estimatedOffset)) failures.push("affine offset is not finite");
  else if (estimatedOffset < -1e-6) failures.push(`affine offset must be non-negative; got ${formatGeneral(estimatedOffset, 6)}`);
  if (offsetCapped && !measuredLevel.every((v) => v - affineOffset > 1e-10)) {
    failures.push(`bounded affine offset ${formatGeneral(affineOffset, 6)} leaves non-positive measured gray levels`);
  }
  if (!isMonotonicLikeReference(normalizedLevel, referenceLevel)) {
    failures.push("normalized gray levels are not monotonic with reference gray levels");
  }
  if (normalizedLevel.some((v) => v <= 1e-8)) failures.push("normalized gray levels include non-positive values");
  if (affineRmse > pureRmse + 1e-8) failures.push("affine gray fit is worse than pure gain baseline");

  const enabled = failures.length === 0;
  return {
    mode: "auto",
    enabled,
    method: "neutral_gray_affine",
    scale: enabled ? affineScale : pureGain,
    offset: enabled ? affineOffset : 0.0,
    intercept: enabled ? affineIntercept : 0.0,
    estimated_scale: affineScale,
    estimated_offset: affineOffset,
    estimated_intercept: affineIntercept,
    unbounded_estimated_scale: estimatedScale,
    unbounded_estimated_offset: estimatedOffset,
    unbounded_estimated_intercept: estimatedIntercept,
    legacy_exposure_scale: pureGain,
    input_space: "white_balanced_linear_camera_rgb",
    input_coordinate: "neutral-axis coordinate in white-balanced camera RGB",
    neutral_axis_method: neutralAxisMethod,
    reference_gray_level_source: "reference_linear_rgb_neutral_axis",
    applied_before: "color_model",
    used_gray_patches: patchIndices,
    min_valid_gray_patches: minValidGrayPatches,
    constraints: {
      max_offset_black_level_ratio: maxOffsetBlackLevelRatio,
      measured_black_gray_level: blackLevel,
      max_offset: maxOffset,
      offset_capped: offsetCapped,
    },
    fit: {
      affine_r2: roundFloat(weightedR2(referenceLevel, affinePredicted, weights), 8),
      through_origin_r2_before: roundFloat(weightedR2(referenceLevel, purePredicted, weights), 8),
      pure_gain_rmse: roundFloat(pureRmse, 8),
      affine_rmse: roundFloat(affineRmse, 8),
      affine_vs_gain_improvement: roundFloat(improvement, 8),
      ratio_span_before: roundFloat(ratioBefore, 8),
      ratio_span_after: roundFloat(ratioAfter, 8),
    },
    gates: { passed: enabled, failures },
    fallback_reason: enabled ? null : failures.join("; "),
  };
}

/** apply_gray_affine_normalization: scale * (rgb - offset), float64. */
export function applyGrayAffineNormalization(linearRgb: ArrayLike<number>, normalization: GrayAffine): Float64Array {
  const scale = pyFloatValue(normalization.scale || 1.0);
  const offset = pyFloatValue(normalization.offset || 0.0);
  return Float64Array.from(linearRgb, (v) => scale * (v - offset));
}
