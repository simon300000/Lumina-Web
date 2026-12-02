// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/pipeline.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Images are ImageArray in OpenCV's BGR order (uint8 or uint16). Colour rows are flat float64 (N, 3) arrays.
// Not ported: enrich_patch_details and apply_ccm_to_image_bgr (no caller in the routes' path).
import { ValueError } from "../../engine/errors";
import { fma } from "../../lib/fma";
import { pyFloatValue, pyRound, pyRoundInt, pyStr, formatFixed } from "../../lib/py_builtins";
import type { ImageArray, NumberArray } from "../../lib/types";
import { BORDER_REFLECT_101, FONT_HERSHEY_SIMPLEX, LINE_AA } from "../../wasm/opencv";
import { linearToSrgb32Value, srgbToLinear, srgbToLinear32Value } from "./calibration_core";
import {
  deltaE2000Rows, deltaE76, deltaE94, deltaLch, grayPatchMetrics, linearSrgbToLab, summarizeValues, type ValueSummary,
} from "./color_metrics";
import {
  type ColorModel, applyColorModel, checkAffineBiasGate, checkExposureInvariance, fitColorModel,
  normalizeCalibrationMode,
} from "./color_models";
import {
  InsufficientValidPatchesError, buildLuminanceDiagnostics, clippingReasons, fitPatchDiagnostics, grayAffinePostFitFailures,
  grayReferenceDeltaMetrics, grayReferenceDeltaWarnings, isNonuniform, patchValidityReport, patchValidityWarning, roundList,
} from "./diagnostics";
import {
  type GrayAffine, applyGrayAffineMode, applyGrayAffineNormalization, detailIndex, disableGrayAffineNormalization,
  estimateGrayAffineNormalization, normalizeGrayAffineMode,
} from "./gray_normalization";
import { sharedOpenCV } from "./image_io";
import type { ReferencePatch } from "./reference";
import { type SamplingFilter, normalizeSamplingFilter, samplePatch } from "./sampling";

export const DEFAULT_PREVIEW_WIDTH = 720;
export const DEFAULT_PREVIEW_HEIGHT = 480;

export type Point = { x: number; y: number };
export type Detail = Record<string, any>;
type ColorMap = Record<string, { sRGB: number[]; Lab_d50: number[]; Lab_d65: number[] }>;

export interface CalibrationRun {
  calibrated_image: ImageArray;
  preview_image: ImageArray<NumberArray>;
  preview_overlay_image: ImageArray;
  report: Detail;
  ccm: Float32Array;
  ordered_corners: Point[];
  patch_details: Detail[];
}

const f = Math.fround;
const clip = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);

/** order_quad: float32 (4, 2) in, float32 (4, 2) out (top-left, top-right, bottom-right, bottom-left). */
export function orderQuad(points: ArrayLike<number>): Float32Array {
  const pts = Float32Array.from({ length: 8 }, (_, i) => points[i]!);
  const s = [0, 1, 2, 3].map((i) => f(pts[i * 2]! + pts[i * 2 + 1]!));
  const diff = [0, 1, 2, 3].map((i) => f(pts[i * 2 + 1]! - pts[i * 2]!));
  // np.argmin/argmax: the first extreme (NaN counts as the extreme)
  const arg = (values: number[], better: (a: number, b: number) => boolean) => {
    let best = 0;
    for (let i = 1; i < values.length; i++) {
      if (Number.isNaN(values[best]!)) break;
      if (Number.isNaN(values[i]!) || better(values[i]!, values[best]!)) best = i;
    }
    return best;
  };
  const ordered = new Float32Array(8);
  const put = (slot: number, from: number) => ordered.set([pts[from * 2]!, pts[from * 2 + 1]!], slot * 2);
  put(0, arg(s, (a, b) => a < b));
  put(2, arg(s, (a, b) => a > b));
  put(1, arg(diff, (a, b) => a < b));
  put(3, arg(diff, (a, b) => a > b));
  return ordered;
}

function layoutSpec(patchLayout: string): [number, number] {
  if (patchLayout === "3x8") return [3, 8];
  if (patchLayout === "4x6") return [4, 6];
  throw new ValueError("patch_layout must be '4x6' or '3x8'.");
}

/** generate_patch_points */
export function generatePatchPoints(
  previewWidth = DEFAULT_PREVIEW_WIDTH, previewHeight = DEFAULT_PREVIEW_HEIGHT,
  { patchLayout = "4x6", patchCount = 24 }: { patchLayout?: string; patchCount?: number } = {},
): Point[] {
  const [rows, cols] = layoutSpec(patchLayout);
  const stepX = previewWidth / cols;
  const stepY = previewHeight / rows;
  const points: Point[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) points.push({ x: pyRound((col + 0.5) * stepX, 2), y: pyRound((row + 0.5) * stepY, 2) });
  }
  return points.slice(0, Math.max(0, patchCount));
}

/** orient_patch_points */
export function orientPatchPoints(
  patchPoints: readonly Point[], { patchLayout = "4x6", orientation = "normal" }: { patchLayout?: string; orientation?: string } = {},
): Point[] {
  const [rows, cols] = layoutSpec(patchLayout);
  if (patchPoints.length !== rows * cols) return patchPoints as Point[];
  const value = (orientation || "normal").trim().toLowerCase();
  if (!["normal", "rotate_180", "flip_horizontal", "flip_vertical"].includes(value)) {
    throw new ValueError("patchOrientation must be normal, rotate_180, flip_horizontal, or flip_vertical.");
  }
  const physicalIndex = (row: number, col: number) => {
    if (value === "rotate_180") return (rows - 1 - row) * cols + (cols - 1 - col);
    if (value === "flip_horizontal") return row * cols + (cols - 1 - col);
    if (value === "flip_vertical") return (rows - 1 - row) * cols + col;
    return row * cols + col;
  };
  const oriented: Point[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) oriented.push({ ...patchPoints[physicalIndex(r, c)]! });
  return oriented;
}

/** warp_colorchecker_preview: the warped image, the homography (row major) and the ordered float32 corners. */
export async function warpColorcheckerPreview<T extends NumberArray>(
  image: ImageArray<T>, corners: readonly Point[], width: number, height: number,
): Promise<[ImageArray<T>, Float64Array, Float32Array]> {
  const ordered = orderQuad(corners.flatMap((p) => [p.x, p.y]));
  const target = Float32Array.from([0, 0, width - 1, 0, width - 1, height - 1, 0, height - 1]);
  const cv = await sharedOpenCV();
  const homography = cv.getPerspectiveTransform(ordered, target);
  const warped = cv.warpPerspective(image, homography, [width, height]);
  return [warped, homography, ordered];
}

const maxValueOf = (image: ImageArray<NumberArray>) => (image.data instanceof Uint16Array ? 65535.0 : 255.0);

/** `preview[..., ::-1].astype(np.float32) / max_val`, clipped to 0..1: float32 RGB. */
function normalizedRgb(preview: ImageArray<NumberArray>): ImageArray<Float32Array> {
  const maxVal = f(maxValueOf(preview));
  const { width, height, channels } = preview;
  const out = new Float32Array(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    for (let c = 0; c < 3; c++) out[p * 3 + c] = clip(f(f(preview.data[p * channels + 2 - c]!) / maxVal), 0, 1);
  }
  return { data: out, width, height, channels: 3 };
}

const toU8 = (v: number) => pyRoundInt(clip(v * 255.0, 0.0, 255.0));

/** build_patch_measurements */
export async function buildPatchMeasurements(
  preview: ImageArray<NumberArray>, patchPoints: readonly Point[], radius: number, method: string,
  referencePatches: readonly ReferencePatch[], samplingFilter: unknown = null,
): Promise<[Record<string, Detail>, Detail[]]> {
  const samplingConfig = normalizeSamplingFilter(samplingFilter ?? { strategy: method === "median" ? "median" : "none" });
  const previewRgb = normalizedRgb(preview);
  const patchColors: Record<string, Detail> = {};
  const details: Detail[] = [];
  const count = Math.min(patchPoints.length, referencePatches.length);
  for (let i = 0; i < count; i++) {
    const point = patchPoints[i]!;
    const reference = referencePatches[i]!;
    const label = pyStr(reference.label);
    const sample = await samplePatch(previewRgb, point, radius, samplingConfig);
    const rgbNorm = Float32Array.from(sample.rgb.slice(0, 3), (v) => clip(f(v), 0, 1));
    const reasons = clippingReasons(sample, { blackMode: "luminance" });
    if (isNonuniform(sample)) reasons.push("nonuniform_or_too_dark");
    const rgbLinear = srgbToLinear(rgbNorm);
    const rgbU8 = Array.from(rgbNorm, toU8);
    patchColors[label] = {
      index: Math.trunc(reference.index),
      sRGB: rgbU8,
      linear_rgb: Array.from(rgbLinear),
      exclude_reasons: reasons,
      fit_used: reasons.length === 0,
    };
    details.push({
      index: Math.trunc(reference.index),
      label,
      point: { x: pyFloatValue(point.x), y: pyFloatValue(point.y) },
      measured_sRGB: rgbU8,
      measured_linear_rgb: Array.from(rgbLinear, (v) => pyRound(v, 6)),
      sample_mean_rgb: roundList(sample.mean_rgb),
      sample_min_rgb: roundList(sample.min_rgb),
      sample_max_rgb: roundList(sample.max_rgb),
      sample_percentile_1_rgb: roundList(sample.percentile_1_rgb),
      sample_percentile_99_rgb: roundList(sample.percentile_99_rgb),
      sample_percentile_1_luminance: pyRound(sample.percentile_1_luminance, 8),
      sample_percentile_99_luminance: pyRound(sample.percentile_99_luminance, 8),
      sample_black_clipped_ratio: pyRound(sample.black_clipped_ratio, 8),
      sample_white_clipped_ratio: pyRound(sample.white_clipped_ratio, 8),
      sample_std_rgb: roundList(sample.std_rgb),
      sample_bounds: sample.bounds,
      sample_pixel_count: sample.pixel_count,
      sample_rejected_pixel_count: sample.rejected_pixel_count,
      reference_sRGB: [...reference.sRGB],
      reference_Lab_d65: [...reference.Lab_d65],
      exclude_reasons: reasons,
      fit_used: reasons.length === 0,
    });
  }
  return [patchColors, details];
}

const clip01 = (rows: ArrayLike<number>) => Float64Array.from(rows, (v) => clip(v, 0.0, 1.0));
const maskRows = (rows: ArrayLike<number>, mask: readonly boolean[]) => {
  const out: number[] = [];
  mask.forEach((used, r) => {
    if (used) out.push(rows[r * 3]!, rows[r * 3 + 1]!, rows[r * 3 + 2]!);
  });
  return Float64Array.from(out);
};
const pickRows = (rows: ArrayLike<number>, indices: readonly number[]) => {
  const out = new Float64Array(indices.length * 3);
  indices.forEach((r, i) => out.set([rows[r * 3]!, rows[r * 3 + 1]!, rows[r * 3 + 2]!], i * 3));
  return out;
};
const maskValues = (values: ArrayLike<number>, mask: readonly boolean[]) => Array.from(values).filter((_, i) => mask[i]);

/** enrich_patch_details_with_model */
export function enrichPatchDetailsWithModel(
  details: readonly Detail[], correctedLinear: ArrayLike<number>, referenceLab: ArrayLike<number>,
  { metricMask = null }: { metricMask?: readonly boolean[] | null } = {},
): [Detail[], Record<string, ValueSummary>] {
  const correctedClipped = clip01(correctedLinear);
  const correctedLab = linearSrgbToLab(correctedClipped, "D65");
  const de00 = deltaE2000Rows(correctedLab, referenceLab);
  const de76 = deltaE76(correctedLab, referenceLab);
  const de94 = deltaE94(referenceLab, correctedLab);
  const deD65 = deltaE76(correctedLab, referenceLab);
  const lch = deltaLch(referenceLab, correctedLab);
  const mask = metricMask ?? Array.from(de00, () => true);
  const enriched = details.map((item, row) => ({
    ...item,
    corrected_sRGB: [0, 1, 2].map((c) => toU8(linearToSrgb32Value(correctedClipped[row * 3 + c]!))),
    corrected_Lab_d65: [0, 1, 2].map((c) => pyRound(correctedLab[row * 3 + c]!, 2)),
    deltaE00: pyRound(de00[row]!, 4),
    deltaE76: pyRound(de76[row]!, 4),
    deltaE94: pyRound(de94[row]!, 4),
    deltaE_d65: pyRound(deD65[row]!, 4),
    deltaL: pyRound(lch.delta_l[row]!, 4),
    deltaC: pyRound(lch.delta_c[row]!, 4),
    deltaH: pyRound(lch.delta_h[row]!, 4),
  }));
  return [enriched, {
    delta_e00: summarizeValues(maskValues(de00, mask)),
    delta_e76: summarizeValues(maskValues(de76, mask)),
    delta_e94: summarizeValues(maskValues(de94, mask)),
    delta_e_d65: summarizeValues(maskValues(deD65, mask)),
  }];
}

const legacyDeltaEStats = (patchCount: number, summary: ValueSummary): Detail => ({
  patch_count: patchCount,
  mean_delta_e: summary.mean,
  median_delta_e: summary.median,
  p95_delta_e: summary.p95,
  max_delta_e: summary.max,
});

/**
 * apply_color_model to every pixel (features @ coefficients, in lib/np_reduce matmul's order), for (N, 3) linear
 * rows. Returns float64 rows.
 */
export function applyModelToPixels(linear: ArrayLike<number>, model: ColorModel): Float64Array {
  const modelType = pyStr(model.model_type || "matrix_3x3");
  // Validates the model like apply_color_model.
  applyColorModel([0, 0, 0], model);
  const coefficients = model.coefficients.flat();
  const width = model.coefficients.length;
  const n = linear.length / 3;
  const out = new Float64Array(n * 3);
  const features = new Float64Array(width);
  for (let i = 0; i < n; i++) {
    const R = linear[i * 3]!;
    const G = linear[i * 3 + 1]!;
    const B = linear[i * 3 + 2]!;
    if (modelType === "matrix_3x3") {
      features[0] = R; features[1] = G; features[2] = B;
    } else if (modelType === "matrix_3x4") {
      features[0] = R; features[1] = G; features[2] = B; features[3] = 1.0;
    } else {
      // root_polynomial_features
      const r = Math.max(R, 0.0);
      const g = Math.max(G, 0.0);
      const b = Math.max(B, 0.0);
      features[0] = r; features[1] = g; features[2] = b;
      features[3] = Math.sqrt(r * g); features[4] = Math.sqrt(r * b); features[5] = Math.sqrt(g * b);
    }
    for (let c = 0; c < 3; c++) {
      let total = features[0]! * coefficients[c]!;
      for (let k = 1; k < width; k++) total = fma(features[k]!, coefficients[k * 3 + c]!, total);
      out[i * 3 + c] = total;
    }
  }
  return out;
}

/** srgb_to_linear(value / max_val) for every integer input value. */
function linearTable(maxValue: number): Float32Array {
  const size = maxValue + 1;
  const table = new Float32Array(size);
  const divisor = f(maxValue);
  for (let v = 0; v < size; v++) table[v] = srgbToLinear32Value(f(v / divisor));
  return table;
}
let table8: Float32Array | null = null;
let table16: Float32Array | null = null;

/** BGR image to float32 linear RGB rows (srgb_to_linear of calibration_core). */
export function imageToLinearRgb(image: ImageArray<NumberArray>): Float32Array {
  const sixteen = image.data instanceof Uint16Array;
  const table = sixteen ? (table16 ??= linearTable(65535)) : (table8 ??= linearTable(255));
  const { width, height, channels } = image;
  const out = new Float32Array(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    for (let c = 0; c < 3; c++) out[p * 3 + c] = table[image.data[p * channels + 2 - c]!]!;
  }
  return out;
}

/** Float linear RGB rows (clipped 0..1 first) to BGR uint8: `np.clip(linear_to_srgb(x)[..., ::-1] * 255.0, 0, 255).astype(np.uint8)`. */
function linearRgbToBgr8Truncated(linear: ArrayLike<number>, width: number, height: number): ImageArray {
  const out = new Uint8Array(width * height * 3);
  const k255 = f(255.0);
  for (let p = 0; p < width * height; p++) {
    for (let c = 0; c < 3; c++) {
      const srgb = linearToSrgb32Value(clip(linear[p * 3 + c]!, 0.0, 1.0));
      const value = f(srgb * k255);
      out[p * 3 + 2 - c] = Number.isNaN(value) ? 0 : Math.trunc(clip(value, 0, 255));
    }
  }
  return { data: out, width, height, channels: 3 };
}

/** apply_color_model_to_image_bgr */
export async function applyColorModelToImageBgr(
  imageBgr: ImageArray<NumberArray>, model: ColorModel,
  { grayAffineNormalization = null, blurRadius = 0.0 }: { grayAffineNormalization?: GrayAffine | null; blurRadius?: number } = {},
): Promise<ImageArray> {
  const { width, height } = imageBgr;
  let linear: ArrayLike<number> = imageToLinearRgb(imageBgr);
  if (grayAffineNormalization !== null) linear = applyGrayAffineNormalization(linear, grayAffineNormalization);
  let corrected: ArrayLike<number> = applyModelToPixels(linear, model).map((v) => clip(v, 0.0, 1.0));
  if (blurRadius > 0.0) {
    const blurred = (await sharedOpenCV()).GaussianBlur(
      { data: Float32Array.from(corrected), width, height, channels: 3 }, [0, 0], blurRadius, blurRadius, BORDER_REFLECT_101,
    );
    corrected = blurred.data;
  }
  return linearRgbToBgr8Truncated(corrected, width, height);
}

function rgbToBgr(rgb: readonly number[]): [number, number, number] {
  const [r, g, b] = rgb.slice(0, 3).map((v) => Math.trunc(clip(v, 0, 255)));
  return [b!, g!, r!];
}

/** render_preview_overlay */
export async function renderPreviewOverlay(preview: ImageArray<NumberArray>, details: readonly Detail[], radius: number): Promise<ImageArray> {
  const cv = await sharedOpenCV();
  const display = imageToUint8(preview);
  const overlay = cv.mat({ ...display, data: display.data.slice() });
  try {
    const { height, width } = display;
    const sampleHalf = Math.max(Math.trunc(radius), 4);
    const referenceHalf = Math.max(pyRoundInt(radius * 0.25), 3);
    const correctedHalf = Math.max(pyRoundInt(radius * 0.33), 4);
    const swatchGap = Math.max(pyRoundInt(radius * 0.17), 2);
    for (const item of details) {
      const x = pyRoundInt(pyFloatValue(item.point.x));
      const y = pyRoundInt(pyFloatValue(item.point.y));
      const outerLeft = Math.max(0, x - sampleHalf);
      const outerTop = Math.max(0, y - sampleHalf);
      const outerRight = Math.min(width - 1, x + sampleHalf);
      const outerBottom = Math.min(height - 1, y + sampleHalf);
      cv.rectangle(overlay, [outerLeft, outerTop], [outerRight, outerBottom], [0, 0, 0], 3, LINE_AA);
      cv.rectangle(overlay, [outerLeft, outerTop], [outerRight, outerBottom], [0, 255, 255], 1, LINE_AA);
      const drawSwatch = (rgb: unknown, centerX: number, half: number) => {
        if (!Array.isArray(rgb)) return;
        const left = Math.max(0, centerX - half);
        const top = Math.max(0, y - half);
        const right = Math.min(width - 1, centerX + half);
        const bottom = Math.min(height - 1, y + half);
        if (left >= right || top >= bottom) return;
        cv.rectangle(overlay, [left, top], [right, bottom], rgbToBgr(rgb), -1, LINE_AA);
      };
      drawSwatch(item.reference_sRGB, x - referenceHalf - swatchGap, referenceHalf);
      drawSwatch(item.corrected_sRGB, x + correctedHalf + swatchGap, correctedHalf);
      const labelX = outerLeft + 4;
      let labelY = outerTop - 8;
      if (labelY < 16) labelY = Math.min(height - 6, outerBottom + 18);
      cv.putText(overlay, pyStr(item.index), [labelX, labelY], FONT_HERSHEY_SIMPLEX, 0.45, [0, 0, 0], 3, LINE_AA);
      cv.putText(overlay, pyStr(item.index), [labelX, labelY], FONT_HERSHEY_SIMPLEX, 0.45, [255, 255, 255], 1, LINE_AA);
    }
    return overlay.toImage<Uint8Array>();
  } finally {
    overlay.free();
  }
}

/** image_to_uint8_display for an ImageArray */
export function imageToUint8(image: ImageArray<NumberArray>): ImageArray {
  if (image.data instanceof Uint8Array) return image as ImageArray;
  const out = new Uint8Array(image.data.length);
  if (image.data instanceof Uint16Array) for (let i = 0; i < out.length; i++) out[i] = image.data[i]! >>> 8;
  else {
    for (let i = 0; i < out.length; i++) {
      const v = Number(image.data[i]);
      out[i] = Number.isNaN(v) ? 0 : Math.trunc(clip(v, 0, 255));
    }
  }
  return { ...image, data: out };
}

/** build_report */
export function buildReport(
  patchDetails: Detail[], stats: Detail, ccm: Float32Array, ccmRows: number, corners: Point[], sampleRadius: number, method: string,
): Detail {
  const matrix = Array.from({ length: ccmRows }, (_, r) => [0, 1, 2].map((c) => pyRound(ccm[r * 3 + c]!, 8)));
  return {
    patch_count: patchDetails.length,
    sample_radius: sampleRadius,
    method,
    corners,
    stats,
    ccm: matrix,
    profile: {
      model: "linear",
      wb_gain: [1.0, 1.0, 1.0],
      black_level: [0.0, 0.0, 0.0],
      matrix,
      offset: [0.0, 0.0, 0.0],
      output_gain: 1.0,
    },
    patches: patchDetails,
  };
}

function profileFromColorModel(model: ColorModel): Detail {
  const profile: Detail = {
    model: model.model_type ?? null,
    model_type: model.model_type ?? null,
    display_name: model.display_name ?? null,
    coefficients: model.coefficients ?? null,
    feature_definition: model.feature_definition ?? null,
    regularization: model.regularization ?? null,
  };
  for (const key of ["matrix", "bias", "affine_matrix"]) {
    const value = model[key];
    if (value !== null && value !== undefined) profile[key] = value;
  }
  return profile;
}

/** `f"{x:.4%}"` */
export const formatPercent4 = (x: number) => `${formatFixed(x * 100, 4)}%`;

/** calibrate_image_bgr */
export async function calibrateImageBgr(
  imageBgr: ImageArray<NumberArray>, corners: Point[], patchPoints: Point[], referencePatches: ReferencePatch[],
  referenceColorMap: ColorMap,
  {
    previewWidth = DEFAULT_PREVIEW_WIDTH, previewHeight = DEFAULT_PREVIEW_HEIGHT, sampleRadius = 12, method = "mean",
    calibrationMode = "matrix_3x3", grayAffineMode = "auto", samplingFilter = null, blurRadius = 0.0,
  }: {
    previewWidth?: number; previewHeight?: number; sampleRadius?: number; method?: string; calibrationMode?: unknown;
    grayAffineMode?: unknown; samplingFilter?: unknown; blurRadius?: number;
  } = {},
): Promise<CalibrationRun> {
  if (method !== "mean" && method !== "median") throw new ValueError("不支持的采样方式。");
  if (corners.length !== 4) throw new ValueError("请先点击 4 个角点。");
  if (patchPoints.length !== referencePatches.length) throw new ValueError(`请按顺序完成 ${referencePatches.length} 个色块点击。`);

  const [preview, , ordered] = await warpColorcheckerPreview(imageBgr, corners, Math.trunc(previewWidth), Math.trunc(previewHeight));
  const samplingConfig: SamplingFilter = normalizeSamplingFilter(samplingFilter ?? { strategy: method === "median" ? "median" : "none" });
  let [patchColors, patchDetails] = await buildPatchMeasurements(
    preview, patchPoints, Math.trunc(sampleRadius), method, referencePatches, samplingConfig,
  );
  let mode = normalizeCalibrationMode(calibrationMode);
  const grayAffineModeValue = normalizeGrayAffineMode(grayAffineMode);
  if (mode === "auto") mode = "matrix_3x3";

  const labels = referencePatches.map((patch) => pyStr(patch.label));
  const measuredArr = Float64Array.from(labels.flatMap((label) => patchColors[label]!.linear_rgb as number[]));
  const referenceArr = Float64Array.from(labels.flatMap((label) =>
    Array.from(srgbToLinear(referenceColorMap[label]!.sRGB.slice(0, 3).map((v) => v / 255.0)))));
  const referenceLab = Float64Array.from(labels.flatMap((label) => referenceColorMap[label]!.Lab_d65.slice(0, 3)));
  const fitMask = patchDetails.map((detail) => !(detail.exclude_reasons as string[]).length);
  const patchValidity = patchValidityReport(patchDetails);
  const minimumValidPatchCount = 6;
  if (fitMask.filter(Boolean).length < minimumValidPatchCount) {
    const diagnostics = fitPatchDiagnostics(patchDetails, { minimumValidPatchCount });
    diagnostics.pipeline = "standard";
    diagnostics.sampling_filter = samplingConfig;
    diagnostics.sample_radius = Math.trunc(sampleRadius);
    throw new InsufficientValidPatchesError(diagnostics);
  }

  const measuredWb = measuredArr.map((v) => v * 1.0);
  const isGray = (detail: Detail) => {
    const index = detailIndex(detail);
    return index >= 19 && index <= 24;
  };
  const grayRows = patchDetails.flatMap((detail, row) => (isGray(detail) && fitMask[row] ? [row] : []));
  const usedGrayIndices = grayRows.map((row) => Math.trunc(patchDetails[row]!.index));
  const excludedGray = patchDetails
    .filter((detail) => isGray(detail) && (detail.exclude_reasons as string[]).length)
    .map((detail) => ({ index: detailIndex(detail), label: detail.label ?? null, reasons: [...detail.exclude_reasons] }));
  let grayAffine = estimateGrayAffineNormalization(measuredWb, referenceArr, {
    patchDetails, usedGrayRows: grayRows, minValidGrayPatches: 4,
  });
  grayAffine = applyGrayAffineMode(grayAffine, grayAffineModeValue);
  grayAffine.input_space = "linear_srgb_no_white_balance";
  grayAffine.input_coordinate = "neutral-axis coordinate in linear sRGB without white balance";
  const legacyExposureScale = pyFloatValue(grayAffine.legacy_exposure_scale || 1.0);
  const legacyModelInput = measuredWb.map((v) => v * legacyExposureScale);
  let measuredModelInput = applyGrayAffineNormalization(measuredWb, grayAffine);
  const grayValues = Array.from(pickRows(measuredModelInput, grayRows));
  const grayNegativeRatio = grayRows.length ? grayValues.filter((v) => v < -1e-8).length / grayValues.length : 0.0;
  grayAffine.gray_patch_negative_channel_ratio = pyRound(grayNegativeRatio, 8);
  if (grayAffine.enabled && grayNegativeRatio > 0.0) {
    const failure = `gray affine creates negative channels in gray patches ratio=${formatPercent4(grayNegativeRatio)}`;
    if (grayAffineModeValue === "auto") {
      grayAffine = disableGrayAffineNormalization(grayAffine, [failure]);
      measuredModelInput = legacyModelInput;
    } else {
      grayAffine.forced_negative_channel_failures = [failure];
    }
  }

  const referenceFit = maskRows(referenceArr, fitMask);
  const legacyBaseModel = fitColorModel(maskRows(legacyModelInput, fitMask), referenceFit, {
    modelType: "matrix_3x3", weights: "perceptual", regularization: 0.0,
  });
  let baseModel = fitColorModel(maskRows(measuredModelInput, fitMask), referenceFit, {
    modelType: "matrix_3x3", weights: "perceptual", regularization: 0.0,
  });
  if (grayAffine.enabled) {
    const postFitFailures = grayAffinePostFitFailures({
      legacyModelInput, affineModelInput: measuredModelInput, referenceLinear: referenceArr, referenceLab, fitMask,
      usedGrayIndices, legacyModel: legacyBaseModel, affineModel: baseModel, targetWhitePoint: "D65",
    });
    if (postFitFailures.length) {
      if (grayAffineModeValue === "auto") {
        grayAffine = disableGrayAffineNormalization(grayAffine, postFitFailures);
        measuredModelInput = legacyModelInput;
        baseModel = legacyBaseModel;
      } else {
        grayAffine.forced_post_fit_failures = postFitFailures;
      }
    }
  }

  let modelReport: ColorModel;
  if (mode === "matrix_3x3") {
    modelReport = baseModel;
  } else {
    const fitInput = maskRows(measuredModelInput, fitMask);
    modelReport = fitColorModel(fitInput, referenceFit, { modelType: mode, weights: "perceptual", regularization: 1e-3 });
    const gateFailures: string[] = [];
    if (mode === "matrix_3x4") {
      const biasThreshold = grayAffine.enabled ? 0.01 : 0.025;
      gateFailures.push(...checkAffineBiasGate(modelReport, { threshold: biasThreshold }));
      if (grayAffine.enabled && gateFailures.length) {
        gateFailures.push("3x4 affine bias remains active after gray affine normalization; treat this expert result as untrusted unless the bias gate is resolved.");
      }
      gateFailures.push(...checkExposureInvariance(fitInput, modelReport));
    } else if (mode === "root_polynomial") {
      gateFailures.push(...checkExposureInvariance(fitInput, modelReport, { threshold: 0.04 }));
    }
    const warnings = [...(modelReport.warnings || [])];
    if (gateFailures.length) warnings.push(...gateFailures);
    modelReport.warnings = warnings;
    modelReport.gate_failures = gateFailures;
  }

  const correctedPatches = applyColorModel(measuredModelInput, modelReport);
  const correctedLab = linearSrgbToLab(clip01(correctedPatches), "D65");
  let metricReport: Record<string, ValueSummary>;
  [patchDetails, metricReport] = enrichPatchDetailsWithModel(patchDetails, correctedPatches, referenceLab, { metricMask: fitMask });
  patchDetails.forEach((detail, row) => {
    const values = roundList(measuredModelInput.subarray(row * 3, row * 3 + 3));
    detail.exposure_normalized_linear_rgb = values;
    detail.gray_affine_normalized_linear_rgb = [...values];
  });
  const fitCount = fitMask.filter(Boolean).length;
  const stats = legacyDeltaEStats(fitCount, metricReport.delta_e_d65!);
  stats.delta_e00 = metricReport.delta_e00;
  stats.delta_e76 = metricReport.delta_e76;
  stats.delta_e94 = metricReport.delta_e94;
  const modelFitMetrics: Detail = { ...(modelReport.fit_metrics || {}) };
  modelFitMetrics.delta_e00 = metricReport.delta_e00;
  modelFitMetrics.delta_e76 = metricReport.delta_e76;
  modelFitMetrics.delta_e94 = metricReport.delta_e94;
  modelFitMetrics.patch_count = fitCount;
  modelReport.fit_metrics = modelFitMetrics;
  const ccm = Float32Array.from(modelReport.coefficients.flat());
  const grayLab = pickRows(correctedLab, grayRows);
  const grayMetrics: Detail = grayPatchMetrics(grayLab, usedGrayIndices);
  const luminanceDiagnostics = buildLuminanceDiagnostics({
    patchDetails, referenceLinear: referenceArr, measuredWb, measuredModelInput, correctedPatches, fitMask, grayRows,
    grayAffine,
    capturedLevelSource: "neutral-axis coordinate in linear sRGB without white balance",
    normalizedLevelSource: "neutral-axis coordinate after gray affine normalization",
  });
  const warnings = [...(modelReport.warnings || [])];
  const validityWarning = patchValidityWarning(patchValidity);
  if (validityWarning) warnings.push(validityWarning);
  if (grayMetrics.l_monotonic === false) warnings.push("Neutral gray L* values are not monotonic.");
  const grayDeltaMetrics = grayReferenceDeltaMetrics(
    grayLab, pickRows(referenceLab, grayRows), usedGrayIndices,
    grayRows.map((row, pos) => pyStr(patchDetails[row]!.label || usedGrayIndices[pos])),
  );
  grayMetrics.reference_delta = grayDeltaMetrics;
  warnings.push(...grayReferenceDeltaWarnings(grayDeltaMetrics));
  modelReport.warnings = warnings;
  const calibrated = await applyColorModelToImageBgr(imageBgr, modelReport, {
    grayAffineNormalization: grayAffine, blurRadius: pyFloatValue(blurRadius),
  });
  const [calibratedPreview] = await warpColorcheckerPreview(calibrated, corners, Math.trunc(previewWidth), Math.trunc(previewHeight));
  const overlay = await renderPreviewOverlay(calibratedPreview, patchDetails, Math.trunc(sampleRadius));
  const orderedCorners = [0, 1, 2, 3].map((i) => ({ x: pyRound(ordered[i * 2]!, 2), y: pyRound(ordered[i * 2 + 1]!, 2) }));
  const report = buildReport(patchDetails, stats, ccm, modelReport.coefficients.length, orderedCorners, Math.trunc(sampleRadius), method);
  const scaleOr = pyFloatValue(grayAffine.scale || legacyExposureScale);
  const grayAffineSummary = () => ({
    enabled: Boolean(grayAffine.enabled),
    mode: grayAffineModeValue,
    scale: scaleOr,
    offset: pyFloatValue(grayAffine.offset || 0.0),
  });
  Object.assign(report, {
    selected_model: modelReport.model_type ?? null,
    model: modelReport,
    model_coefficients: modelReport.coefficients ?? null,
    feature_definition: modelReport.feature_definition ?? null,
    fit_metrics: modelReport.fit_metrics ?? {},
    pipeline: "standard",
    gray_affine_mode: grayAffineModeValue,
    gray_affine_normalization: grayAffine,
    patch_validity: patchValidity,
    white_balance: {
      multipliers: [1.0, 1.0, 1.0],
      used_gray_patches: [],
      excluded_gray_patches: excludedGray,
      applied: false,
      reason: "standard image pipeline preserves uploaded white balance",
    },
    wb_multipliers: [1.0, 1.0, 1.0],
    exposure_scale: pyRound(scaleOr, 8),
    legacy_exposure_scale: pyRound(legacyExposureScale, 8),
    combined_transform: {
      wb_multipliers: [1.0, 1.0, 1.0],
      exposure_scale: pyRound(scaleOr, 8),
      gray_affine_normalization: grayAffineSummary(),
      model_type: modelReport.model_type ?? null,
      coefficients: modelReport.coefficients ?? null,
      affine_matrix: modelReport.affine_matrix ?? null,
    },
    gray_patch_metrics: grayMetrics,
    luminance_diagnostics: luminanceDiagnostics,
  });
  if (modelReport.model_type !== "matrix_3x3") report.profile = profileFromColorModel(modelReport);
  if (report.profile && typeof report.profile === "object") report.profile.gray_affine_normalization = grayAffineSummary();
  report.warnings = [...(modelReport.warnings || [])];
  if (samplingFilter !== null && samplingFilter !== undefined) report.sampling_filter = samplingConfig;
  report.blur_radius = pyFloatValue(blurRadius);
  report.output_generated = true;
  return {
    calibrated_image: calibrated,
    preview_image: preview,
    preview_overlay_image: overlay,
    report,
    ccm,
    ordered_corners: orderedCorners,
    patch_details: patchDetails,
  };
}
