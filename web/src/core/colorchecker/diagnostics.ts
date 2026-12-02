// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/diagnostics.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Colours are flat float64 (N, 3) rows.
import { ValueError, registerError } from "../../engine/errors";
import { fma } from "../../lib/fma";
import { mean } from "../../lib/np_reduce";
import { median, medianRows } from "../../lib/np_stats";
import { formatFixed, formatGeneral, pyFloatValue, pyRound, pyStr } from "../../lib/py_builtins";
import { deltaE2000Pair, grayPatchMetrics, linearSrgbToLab } from "./color_metrics";
import { type ColorModel, applyColorModel } from "./color_models";
import { type GrayAffine, type PatchDetail, detailIndex } from "./gray_normalization";
import type { PatchSample } from "./sampling";

type Detail = Record<string, any>;

/** InsufficientValidPatchesError (a ValueError) with the diagnostics. */
export class InsufficientValidPatchesError extends ValueError {
  diagnostics: Record<string, unknown>;

  constructor(diagnostics: Record<string, any>) {
    const validCount = Math.trunc(Number(diagnostics.valid_patch_count || 0));
    const patchCount = Math.trunc(Number(diagnostics.patch_count || 0));
    const required = Math.trunc(Number(diagnostics.minimum_valid_patch_count || 6));
    const pipeline = pyStr(diagnostics.pipeline || diagnostics.source_type || "");
    const exposureAction = pipeline === "raw_strict" || pipeline === "raw" ? "提高 RAW 曝光" : "提高曝光";
    super(
      `可用于拟合的有效色块不足：有效 ${validCount}/${patchCount}，至少需要 ${required} 个。`
      + `请检查采样点是否落在色块中心、减小采样半径，或${exposureAction}。`,
    );
    this.diagnostics = diagnostics;
  }
}
registerError("InsufficientValidPatchesError", InsufficientValidPatchesError);

/** round_list */
export const roundList = (values: ArrayLike<number>, digits = 6): number[] => Array.from(values, (v) => pyRound(v, digits));

const isTruthy = (value: unknown) => (Array.isArray(value) ? value.length > 0 : Boolean(value));

/** clipping_reasons */
export function clippingReasons(sample: PatchSample, { blackMode = "channel" }: { blackMode?: string } = {}): string[] {
  const reasons: string[] = [];
  const p99 = sample.percentile_99_rgb;
  if (Array.isArray(p99) && p99.length >= 3) {
    const rgb = p99.slice(0, 3);
    if (blackMode === "luminance") {
      if ((sample.percentile_99_luminance || 0.0) <= 0.000001) reasons.push("black_clipped");
    } else if (rgb.some((v) => v <= 0.000001)) {
      reasons.push("black_clipped");
    }
    if (rgb.some((v) => v >= 0.995)) reasons.push("white_clipped");
  }
  return reasons;
}

/** is_nonuniform */
export function isNonuniform(sample: PatchSample): boolean {
  const luminance = mean(Float64Array.from(sample.mean_rgb));
  if (luminance < 1e-5) return true;
  return mean(Float64Array.from(sample.std_rgb)) / luminance > 0.35;
}

const PATCH_DIAGNOSTIC_KEYS = [
  "point", "measured_linear_rgb", "measured_linear_camera_rgb", "sample_mean_rgb", "sample_min_rgb", "sample_max_rgb",
  "sample_percentile_1_rgb", "sample_percentile_99_rgb", "sample_mean_linear_camera_rgb",
  "sample_min_linear_camera_rgb", "sample_max_linear_camera_rgb", "sample_percentile_1_linear_camera_rgb",
  "sample_percentile_99_linear_camera_rgb", "sample_percentile_1_luminance", "sample_percentile_99_luminance",
  "sample_black_clipped_ratio", "sample_white_clipped_ratio", "sample_std_rgb", "sample_std_linear_camera_rgb",
  "sample_bounds", "sample_pixel_count",
];

/** patch_diagnostic: `detail.get(key)` gives None for a missing key. */
export function patchDiagnostic(detail: Detail): Detail {
  const out: Detail = {
    index: detail.index ?? null,
    label: detail.label ?? null,
    fit_used: Boolean(detail.fit_used),
    exclude_reasons: [...(detail.exclude_reasons || [])],
  };
  for (const key of PATCH_DIAGNOSTIC_KEYS) out[key] = detail[key] ?? null;
  return out;
}

/** patch_validity_report */
export function patchValidityReport(details: readonly Detail[]): Detail {
  const valid = details.filter((d) => !isTruthy(d.exclude_reasons)).map(patchDiagnostic);
  const invalid = details.filter((d) => isTruthy(d.exclude_reasons)).map(patchDiagnostic);
  const reasonCounts: Record<string, number> = {};
  for (const detail of invalid) {
    for (const reason of detail.exclude_reasons || []) reasonCounts[pyStr(reason)] = (reasonCounts[pyStr(reason)] ?? 0) + 1;
  }
  let riskLevel = "none";
  if (invalid.length) riskLevel = invalid.length >= Math.max(1, Math.floor(details.length / 4)) ? "high" : "warning";
  return {
    patch_count: details.length,
    valid_patch_count: valid.length,
    invalid_patch_count: invalid.length,
    risk_level: riskLevel,
    reason_counts: reasonCounts,
    valid_patches: valid,
    invalid_patches: invalid,
  };
}

/** fit_patch_diagnostics */
export function fitPatchDiagnostics(details: readonly Detail[], { minimumValidPatchCount }: { minimumValidPatchCount: number }): Detail {
  return { reason: "insufficient_valid_patches", minimum_valid_patch_count: minimumValidPatchCount, ...patchValidityReport(details) };
}

/** patch_validity_warning */
export function patchValidityWarning(validity: Detail, { exposureLabel = "exposure" }: { exposureLabel?: string } = {}): string | null {
  const invalidCount = Math.trunc(Number(validity.invalid_patch_count || 0));
  const patchCount = Math.trunc(Number(validity.patch_count || 0));
  if (invalidCount <= 0 || patchCount <= 0) return null;
  const counts = validity.reason_counts;
  let reasonText = "";
  if (counts && typeof counts === "object" && Object.keys(counts).length) {
    // sorted(reason_counts.items()): by reason (code point order)
    reasonText = Object.entries(counts as Record<string, number>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([reason, count]) => `${reason}=${count}`)
      .join(", ");
  }
  const detail = reasonText ? ` (${reasonText})` : "";
  return `Patch validity risk: ${invalidCount}/${patchCount} patches were excluded from fitting${detail}. `
    + "The PNG was generated from the remaining patches only; check patch placement, orientation, "
    + `sample radius, and ${exposureLabel} before trusting the result.`;
}

/** gray_reference_delta_metrics of (N, 3) Lab rows */
export function grayReferenceDeltaMetrics(
  corrected: ArrayLike<number>, reference: ArrayLike<number>, patchIndices: readonly number[], patchLabels: readonly string[] | null = null,
): Detail {
  if (corrected.length === 0 || reference.length === 0) {
    return { patches: [], a_delta_abs_max: null, b_delta_abs_max: null, a_delta_worst: null, b_delta_worst: null };
  }
  if (corrected.length !== reference.length) {
    throw new ValueError("corrected_lab_values and reference_lab_values must be matching Lab arrays.");
  }
  const labels = [...(patchLabels || [])];
  const patches = patchIndices.map((patchIndex, row) => {
    const label = row < labels.length ? labels[row]! : pyStr(patchIndex);
    const ca = corrected[row * 3 + 1]!;
    const cb = corrected[row * 3 + 2]!;
    const ra = reference[row * 3 + 1]!;
    const rb = reference[row * 3 + 2]!;
    return {
      index: Math.trunc(patchIndex),
      label: pyStr(label),
      delta_a: pyRound(ca - ra, 4),
      delta_b: pyRound(cb - rb, 4),
      corrected_a: pyRound(ca, 4),
      corrected_b: pyRound(cb, 4),
      reference_a: pyRound(ra, 4),
      reference_b: pyRound(rb, 4),
    };
  });
  // max(..., key=abs): the first of equal keys
  const worst = (key: "delta_a" | "delta_b") => {
    if (!patches.length) return null;
    let best = patches[0]!;
    for (const item of patches.slice(1)) if (Math.abs(item[key]) > Math.abs(best[key])) best = item;
    return best;
  };
  const aWorst = worst("delta_a");
  const bWorst = worst("delta_b");
  return {
    patches,
    a_delta_abs_max: aWorst === null ? null : pyRound(Math.abs(aWorst.delta_a), 4),
    b_delta_abs_max: bWorst === null ? null : pyRound(Math.abs(bWorst.delta_b), 4),
    a_delta_worst: aWorst,
    b_delta_worst: bWorst,
  };
}

/** gray_reference_delta_warnings */
export function grayReferenceDeltaWarnings(metrics: Detail, { threshold = 1.5 }: { threshold?: number } = {}): string[] {
  const warnings: string[] = [];
  for (const axis of ["a", "b"]) {
    const worst = metrics[`${axis}_delta_worst`];
    if (!worst || typeof worst !== "object" || Array.isArray(worst)) continue;
    const delta = pyFloatValue(worst[`delta_${axis}`] || 0.0);
    if (Math.abs(delta) <= threshold) continue;
    const patchIndex = Math.trunc(Number(worst.index || 0));
    const label = pyStr(worst.label || patchIndex);
    const corrected = pyFloatValue(worst[`corrected_${axis}`] || 0.0);
    const reference = pyFloatValue(worst[`reference_${axis}`] || 0.0);
    warnings.push(
      `Neutral gray Δ${axis}* patch ${patchIndex} (${label}) is ${formatFixed(delta, 4)} `
      + `(corrected ${formatFixed(corrected, 4)} vs reference ${formatFixed(reference, 4)}), `
      + `exceeds suggested ${formatGeneral(threshold)} threshold.`,
    );
  }
  return warnings;
}

function relativeLuminanceY(rows: ArrayLike<number>): Float64Array {
  const n = rows.length / 3;
  const out = new Float64Array(n);
  // rows @ [0.2126, 0.7152, 0.0722]
  for (let i = 0; i < n; i++) out[i] = dot3(rows[i * 3]!, rows[i * 3 + 1]!, rows[i * 3 + 2]!);
  return out;
}

const dot3 = (r: number, g: number, b: number) => fma(b, 0.0722, fma(g, 0.7152, r * 0.2126));

const safeRatio = (numerator: number, denominator: number): number | null =>
  Math.abs(denominator) <= 1e-12 ? null : numerator / denominator;

function safePearsonR(xValues: ArrayLike<number>, yValues: ArrayLike<number>): number | null {
  const x: number[] = [];
  const y: number[] = [];
  for (let i = 0; i < xValues.length; i++) {
    if (Number.isFinite(xValues[i]!) && Number.isFinite(yValues[i]!)) {
      x.push(xValues[i]!);
      y.push(yValues[i]!);
    }
  }
  if (x.length < 2) return null;
  const mx = mean(Float64Array.from(x));
  const my = mean(Float64Array.from(y));
  const xc = Float64Array.from(x, (v) => v - mx);
  const yc = Float64Array.from(y, (v) => v - my);
  const norm = (a: Float64Array) => Math.sqrt(a.reduce((s, v) => s + v * v, 0));
  const denominator = norm(xc) * norm(yc);
  if (denominator <= 1e-14) return null;
  return xc.reduce((s, v, i) => s + v * yc[i]!, 0) / denominator;
}

const roundOptional = (value: number | null, digits = 6): number | null =>
  value === null || !Number.isFinite(value) ? null : pyRound(value, digits);

function luminanceCorrelations(
  reference: Float64Array, captured: Float64Array, normalized: Float64Array, corrected: Float64Array, rows: readonly number[],
): Detail {
  if (!rows.length) {
    return { patch_count: 0, reference_vs_captured_r: null, reference_vs_normalized_r: null, reference_vs_corrected_r: null };
  }
  const pick = (a: Float64Array) => rows.map((r) => a[r]!);
  const ref = pick(reference);
  return {
    patch_count: rows.length,
    reference_vs_captured_r: roundOptional(safePearsonR(ref, pick(captured)), 6),
    reference_vs_normalized_r: roundOptional(safePearsonR(ref, pick(normalized)), 6),
    reference_vs_corrected_r: roundOptional(safePearsonR(ref, pick(corrected)), 6),
  };
}

/** build_luminance_diagnostics */
export function buildLuminanceDiagnostics({
  patchDetails, referenceLinear, measuredWb, measuredModelInput, correctedPatches, fitMask, grayRows, grayAffine,
  capturedLevelSource = "neutral-axis coordinate in white-balanced camera RGB",
  normalizedLevelSource = "neutral-axis coordinate after gray affine normalization",
}: {
  patchDetails: readonly Detail[]; referenceLinear: ArrayLike<number>; measuredWb: ArrayLike<number>;
  measuredModelInput: ArrayLike<number>; correctedPatches: ArrayLike<number>; fitMask: readonly boolean[];
  grayRows: readonly number[]; grayAffine: GrayAffine; capturedLevelSource?: string; normalizedLevelSource?: string;
}): Detail {
  const referenceLevel = relativeLuminanceY(referenceLinear);
  const capturedLevel = medianRows(Float64Array.from(measuredWb), measuredWb.length / 3, 3) as Float64Array;
  const normalizedLevel = medianRows(Float64Array.from(measuredModelInput), measuredModelInput.length / 3, 3) as Float64Array;
  const correctedLevel = relativeLuminanceY(correctedPatches);
  const validRows = fitMask.flatMap((used, row) => (used ? [row] : []));
  const validGrayRows = grayRows.filter((row) => row >= 0 && row < fitMask.length && fitMask[row]);
  const grayX = validGrayRows.map((r) => capturedLevel[r]!);
  const xMin = grayX.length ? Math.min(...grayX) : Math.min(...capturedLevel);
  let xMax = grayX.length ? Math.max(...grayX) : Math.max(...capturedLevel);
  if (Math.abs(xMax - xMin) <= 1e-12) xMax = xMin + 1e-6;
  const scale = pyFloatValue(grayAffine.scale || 1.0);
  const offset = pyFloatValue(grayAffine.offset || 0.0);

  const grayRowSet = new Set(validGrayRows);
  const patches = patchDetails.map((detail, row) => {
    const refValue = referenceLevel[row]!;
    const capturedValue = capturedLevel[row]!;
    const normalizedValue = normalizedLevel[row]!;
    const correctedValue = correctedLevel[row]!;
    return {
      index: detailIndex(detail as PatchDetail, row + 1),
      label: pyStr(detail.label || row + 1),
      fit_used: Boolean(fitMask[row]),
      is_gray_patch: grayRowSet.has(row),
      reference_level: roundOptional(refValue, 8),
      captured_level: roundOptional(capturedValue, 8),
      normalized_level: roundOptional(normalizedValue, 8),
      corrected_level: roundOptional(correctedValue, 8),
      reference_over_captured_ratio: roundOptional(safeRatio(refValue, capturedValue), 8),
      reference_over_normalized_ratio: roundOptional(safeRatio(refValue, normalizedValue), 8),
      reference_over_corrected_ratio: roundOptional(safeRatio(refValue, correctedValue), 8),
    };
  });

  return {
    reference_level_source: "linear_srgb_relative_luminance_y",
    captured_level_source: capturedLevelSource,
    normalized_level_source: normalizedLevelSource,
    corrected_level_source: "linear_srgb_relative_luminance_y_after_color_model",
    plot_axes: { x: "captured_or_corrected_level", y: "reference_level" },
    gray_fit: {
      enabled: Boolean(grayAffine.enabled),
      scale: roundOptional(scale, 8),
      offset: roundOptional(offset, 8),
      intercept: roundOptional(pyFloatValue(grayAffine.intercept || 0.0), 8),
      line_points: [
        { captured_level: roundOptional(xMin, 8), fitted_reference_level: roundOptional(scale * (xMin - offset), 8) },
        { captured_level: roundOptional(xMax, 8), fitted_reference_level: roundOptional(scale * (xMax - offset), 8) },
      ],
    },
    correlation: {
      all_patches: luminanceCorrelations(referenceLevel, capturedLevel, normalizedLevel, correctedLevel, validRows),
      gray_patches: luminanceCorrelations(referenceLevel, capturedLevel, normalizedLevel, correctedLevel, validGrayRows),
    },
    patches,
  };
}

const pickRows = (rows: ArrayLike<number>, indices: readonly number[]) => {
  const out = new Float64Array(indices.length * 3);
  indices.forEach((r, i) => {
    out[i * 3] = rows[r * 3]!;
    out[i * 3 + 1] = rows[r * 3 + 1]!;
    out[i * 3 + 2] = rows[r * 3 + 2]!;
  });
  return out;
};

const clip01 = (rows: ArrayLike<number>) => Float64Array.from(rows, (v) => Math.min(Math.max(v, 0.0), 1.0));

/** gray_affine_post_fit_failures */
export function grayAffinePostFitFailures({
  legacyModelInput, affineModelInput, referenceLinear, referenceLab, fitMask, usedGrayIndices, legacyModel, affineModel,
  targetWhitePoint,
}: {
  legacyModelInput: ArrayLike<number>; affineModelInput: ArrayLike<number>; referenceLinear: ArrayLike<number>;
  referenceLab: ArrayLike<number>; fitMask: readonly boolean[]; usedGrayIndices: readonly number[];
  legacyModel: ColorModel; affineModel: ColorModel; targetWhitePoint: string;
}): string[] {
  const grayRows = usedGrayIndices.filter((idx) => idx > 0 && idx <= fitMask.length && fitMask[idx - 1]).map((idx) => idx - 1);
  if (!grayRows.length) return [];

  const legacyLab = linearSrgbToLab(clip01(applyColorModel(legacyModelInput, legacyModel)), targetWhitePoint);
  const affineLab = linearSrgbToLab(clip01(applyColorModel(affineModelInput, affineModel)), targetWhitePoint);
  const indices = grayRows.map((row) => row + 1);
  const legacyGray = grayPatchMetrics(pickRows(legacyLab, grayRows), indices);
  const affineGray = grayPatchMetrics(pickRows(affineLab, grayRows), indices);

  const failures: string[] = [];
  // min(gray_rows, key=median(reference_linear[row])): the first of equal keys
  let blackRow = grayRows[0]!;
  const rowMedian = (row: number) => median(Float64Array.from([referenceLinear[row * 3]!, referenceLinear[row * 3 + 1]!, referenceLinear[row * 3 + 2]!]));
  for (const row of grayRows.slice(1)) if (rowMedian(row) < rowMedian(blackRow)) blackRow = row;
  const de = (lab: Float64Array, row: number) => deltaE2000Pair(
    lab[row * 3]!, lab[row * 3 + 1]!, lab[row * 3 + 2]!, referenceLab[row * 3]!, referenceLab[row * 3 + 1]!, referenceLab[row * 3 + 2]!,
  );
  const legacyBlack = de(legacyLab, blackRow);
  const affineBlack = de(affineLab, blackRow);
  if (affineBlack > legacyBlack + 0.5) {
    failures.push(`gray affine black patch DeltaE00 ${formatFixed(affineBlack, 4)} is worse than legacy 3x3 ${formatFixed(legacyBlack, 4)}`);
  }
  if (legacyGray.l_monotonic === true && affineGray.l_monotonic === false) {
    failures.push("gray affine makes gray patch L* monotonicity worse than legacy 3x3");
  }
  for (const [key, label] of [["a_abs_max", "|a*|"], ["b_abs_max", "|b*|"]] as const) {
    const legacyValue = legacyGray[key];
    const affineValue = affineGray[key];
    if (legacyValue === null || legacyValue === undefined || affineValue === null || affineValue === undefined) continue;
    if (Number(affineValue) > Math.max(2.5, Number(legacyValue) + 0.75)) {
      failures.push(`gray affine makes neutral gray ${label} worse: ${formatFixed(Number(affineValue), 4)} vs legacy ${formatFixed(Number(legacyValue), 4)}`);
    }
  }
  return failures;
}
