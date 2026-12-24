// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker_adapter.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Decoding (rules: tests/fixtures/colorchecker_io/rules.json), chart detection, the warped preview, calibration and
// the display summary (rules: tests/fixtures/colorchecker/rules.json). Not ported: decode_colorchecker_upload and
// is_colorchecker_available (no caller; uploads go through api/preview_resources).
//
// Difference: upstream raises ColorCheckerUnavailableError when `import core.colorchecker` fails. There is no
// such import here; a WASM module that cannot be downloaded is a ResourceLoadError, as everywhere else. The
// class exists for the callers and is never raised.
import type { ColorCheckerPorts } from "../api/preview_resources";
import { getLogger } from "../api/structured_logging";
import { KeyError, PyTypeError, RuntimeError, ValueError, registerError } from "../engine/errors";
import { pyFloatValue, pyIntNumber, pyLower, pyStr, pyStrip } from "../lib/py_builtins";
import type { ImageArray, NumberArray } from "../lib/types";
import { SourceImageTooLargeError } from "./errors";
import { previewDimensions } from "./preview_sizing";
import type { NdArray } from "./ndarray";
import { calibrate, encodePngBytes, ndToImage } from "./colorchecker/api";
import { detectColorcheckerChart as detectChart } from "./colorchecker/detection";
import {
  RAW_EXTENSIONS, decodeUploadedFile, encodeJpegBytes, imageToUint8Display,
} from "./colorchecker/image_io";
import {
  DEFAULT_PREVIEW_HEIGHT, DEFAULT_PREVIEW_WIDTH, generatePatchPoints, orientPatchPoints,
  warpColorcheckerPreview as warpPreview,
} from "./colorchecker/pipeline";
import { resolveReference } from "./colorchecker/reference";

const log = getLogger("core.colorchecker_adapter");

/** Raised when the local ColorChecker core cannot be imported. */
export class ColorCheckerUnavailableError extends RuntimeError {}

/** Raised when ColorChecker processing fails. */
export class ColorCheckerCalibrationError extends RuntimeError {}
registerError("ColorCheckerUnavailableError", ColorCheckerUnavailableError);
registerError("ColorCheckerCalibrationError", ColorCheckerCalibrationError);

export interface DecodedColorCheckerImage {
  /** BGR, as OpenCV orders the channels. */
  image_bgr: NdArray;
  source_type: string;
}

function validateImage(image: NdArray): void {
  if (image.shape.length !== 3 || image.shape[2]! < 3) {
    throw new ColorCheckerCalibrationError("Image must have shape (H, W, 3) or (H, W, 4).");
  }
}

/** decode_colorchecker_file: decode a stored ColorChecker source file as BGR. */
export async function decodeColorcheckerFile(
  path: string,
  { file_name = "", mime_type = "application/octet-stream" }: { file_name?: string; mime_type?: string } = {},
): Promise<DecodedColorCheckerImage> {
  let image: NdArray;
  let sourceType: string;
  try {
    [image, sourceType] = await decodeUploadedFile(path, file_name, mime_type);
  } catch (error) {
    if (error instanceof SourceImageTooLargeError) throw error; // also a ValueError
    if (error instanceof ValueError) throw new ColorCheckerCalibrationError(error.message, { cause: error });
    throw error;
  }
  validateImage(image);
  return { image_bgr: image, source_type: sourceType };
}

// ---------------------------------------------------------------- detection, warp and calibration

export type PointDict = { x: number; y: number };
export type PointInput = PointDict | readonly unknown[] | Record<string, unknown>;

export interface ChartDetectionResult {
  detected: boolean;
  corners: PointDict[];
  patch_orientation: string;
  confidence: number;
  score: number | null;
  mode: string;
  reason: string;
  candidate_count: number;
}

/** ChartDetectionResult.to_response */
export function chartDetectionResponse(result: ChartDetectionResult): Record<string, unknown> {
  return {
    detected: result.detected,
    corners: result.corners,
    patchOrientation: result.patch_orientation,
    confidence: result.confidence,
    score: result.score,
    mode: result.mode,
    reason: result.reason,
    candidateCount: result.candidate_count,
  };
}

export interface WarpPreviewResult {
  preview_png: Uint8Array;
  preview_width: number;
  preview_height: number;
  auto_patch_points: PointDict[];
}

export interface CalibrationResult {
  calibrated_image: ImageArray;
  overlay_image: ImageArray;
  overlay_png: Uint8Array;
  patch_points: PointDict[];
  report: Record<string, any>;
  display_summary: Record<string, unknown>;
}

/** The errors the adapter turns into ColorCheckerCalibrationError: ValueError, TypeError, RuntimeError, KeyError. */
const isCoreError = (error: unknown): error is Error =>
  error instanceof ValueError || error instanceof PyTypeError || error instanceof RuntimeError || error instanceof KeyError;

/** detect_colorchecker_chart: corners in original-image coordinates. */
export async function detectColorcheckerChart(
  image: NdArray,
  {
    patchLayout = "4x6", assistPoint = null, referenceId = null, referencePatches = null, referenceSource = null,
  }: {
    patchLayout?: string; assistPoint?: PointInput | null; referenceId?: string | null; referencePatches?: unknown;
    referenceSource?: unknown;
  } = {},
): Promise<ChartDetectionResult> {
  validateImage(image);
  let payload: Record<string, unknown>;
  try {
    const brand = await resolveReference({ referenceId, referencePatches, referenceSource });
    const result = await detectChart(ndToImage(image), brand.patches, {
      patchLayout: validatePatchLayout(patchLayout),
      assistPoint: assistPoint ? toPointDict(assistPoint, "assist_point") : null,
    });
    payload = result.toDict();
  } catch (error) {
    if (isCoreError(error)) {
      throw new ColorCheckerCalibrationError(`ColorChecker auto detection failed: ${error.message}`, { cause: error });
    }
    throw error;
  }
  const score = payload.score;
  return {
    detected: Boolean(payload.detected),
    corners: normalizeResponsePoints(payload.corners),
    patch_orientation: pyStr(payload.patchOrientation || "normal"),
    confidence: pyFloatValue(payload.confidence || 0.0),
    score: score === null || score === undefined ? null : pyFloatValue(score),
    mode: pyStr(payload.mode || "auto"),
    reason: pyStr(payload.reason || ""),
    candidate_count: Math.trunc(Number(payload.candidateCount || 0)),
  };
}

/** warp_colorchecker_preview: the warped 720x480 PNG and the 24 default sampling points. */
export async function warpColorcheckerPreview(
  image: NdArray, cornerPoints: readonly PointInput[], patchLayout = "4x6", patchOrientation = "normal",
): Promise<WarpPreviewResult> {
  validateImage(image);
  validateCorners(cornerPoints);
  const corners = normalizePoints(cornerPoints, 4, "corner_points");
  const pw = DEFAULT_PREVIEW_WIDTH;
  const ph = DEFAULT_PREVIEW_HEIGHT;
  const layout = validatePatchLayout(patchLayout);
  const orientation = validatePatchOrientation(patchOrientation);
  let preview: ImageArray<NumberArray>;
  let autoPoints: PointDict[];
  try {
    [preview] = await warpPreview(ndToImage(image), corners, pw, ph);
    autoPoints = orientPatchPoints(generatePatchPoints(pw, ph, { patchLayout: layout }), { patchLayout: layout, orientation });
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof RuntimeError) {
      throw new ColorCheckerCalibrationError(`Warp preview failed: ${error.message}`, { cause: error });
    }
    throw error;
  }
  log.info("ColorChecker warp preview generated", {
    event: "colorchecker_warp_preview_done", preview_size: [pw, ph], patch_count: autoPoints.length,
  });
  return { preview_png: await encodePngBytes(preview), preview_width: pw, preview_height: ph, auto_patch_points: autoPoints };
}

/** apply_colorchecker_calibration: `image` is a BGR array or the path of a stored file (RAW). */
export async function applyColorcheckerCalibration(
  image: NdArray | string,
  cornerPoints: readonly PointInput[],
  {
    patchPoints = null, patchLayout = "4x6", fileName = "", mimeType = "application/octet-stream", inputColor = "bgr",
    sampleRadius = 12, method = "mean", calibrationMode = "matrix_3x3", grayAffineMode = "auto", blurRadius = 0.0,
    patchOrientation = "normal", referenceId = null, referencePatches = null, referenceSource = null,
  }: {
    patchPoints?: readonly PointInput[] | null; patchLayout?: string; fileName?: string; mimeType?: string;
    inputColor?: "bgr" | "rgb"; sampleRadius?: unknown; method?: string; calibrationMode?: string;
    grayAffineMode?: string; blurRadius?: unknown; patchOrientation?: string; referenceId?: string | null;
    referencePatches?: unknown; referenceSource?: unknown;
  } = {},
): Promise<CalibrationResult> {
  if (typeof image !== "string") validateImage(image);
  validateCorners(cornerPoints);
  const corners = normalizePoints(cornerPoints, 4, "corner_points");
  const layout = validatePatchLayout(patchLayout);
  const orientation = validatePatchOrientation(patchOrientation);
  let pp = patchPoints !== null ? normalizePoints(patchPoints, 24, "patch_points") : null;
  if (pp === null && orientation !== "normal") {
    pp = orientPatchPoints(generatePatchPoints(DEFAULT_PREVIEW_WIDTH, DEFAULT_PREVIEW_HEIGHT, { patchLayout: layout }), {
      patchLayout: layout, orientation,
    });
  }
  let result;
  try {
    result = await calibrate(image, corners, {
      patchPoints: pp, fileName, mimeType, inputColor, patchLayout: layout,
      sampleRadius: validateSampleRadius(sampleRadius), method: validateMethod(method),
      calibrationMode: validateCalibrationMode(calibrationMode), grayAffineMode: validateGrayAffineMode(grayAffineMode),
      blurRadius: validateBlurRadius(blurRadius), referenceId, referencePatches, referenceSource,
      encodeCalibratedPng: false,
    });
  } catch (error) {
    if (isCoreError(error)) {
      throw new ColorCheckerCalibrationError(`ColorChecker calibration failed: ${error.message}`, { cause: error });
    }
    throw error;
  }
  const displaySummary = buildDisplaySummary(result.report);
  log.info("ColorChecker calibration applied", {
    event: "colorchecker_calibration_done",
    output_shape: [result.calibrated_image.height, result.calibrated_image.width, result.calibrated_image.channels],
    patch_count: result.patch_points.length,
  });
  return {
    calibrated_image: result.calibrated_image,
    overlay_image: result.preview_overlay_image,
    overlay_png: result.preview_overlay_png,
    patch_points: result.patch_points,
    report: result.report,
    display_summary: displaySummary,
  };
}

/** build_display_summary */
export function buildDisplaySummary(report: Record<string, any>): Record<string, unknown> {
  const patches = Array.isArray(report.patches) ? report.patches : [];
  const luminance = report.luminance_diagnostics;
  return {
    deltaE00: findDeltaE00Summary(report),
    worstPatch: findWorstPatch(patches),
    luminanceCurve: extractLuminanceCurve(isDict(luminance) ? luminance : {}),
    reference: extractReferenceSummary(report),
    settings: {
      method: report.method ?? null,
      calibrationMode: report.selected_model ?? null,
      grayAffineMode: report.gray_affine_mode ?? null,
      sampleRadius: report.sample_radius ?? null,
      blurRadius: report.blur_radius ?? null,
    },
    warnings: Array.isArray(report.warnings) ? report.warnings.filter((item: unknown) => item !== null && item !== undefined).map(pyStr) : [],
  };
}

const isDict = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

function validateCorners(cornerPoints: readonly unknown[]): void {
  if (cornerPoints.length !== 4) throw new ColorCheckerCalibrationError(`Exactly 4 corner points required, got ${cornerPoints.length}.`);
}

function validatePatchLayout(patchLayout: string): "4x6" | "3x8" {
  if (patchLayout !== "4x6" && patchLayout !== "3x8") throw new ColorCheckerCalibrationError(`Unsupported patch_layout '${patchLayout}'.`);
  return patchLayout;
}

function validatePatchOrientation(patchOrientation: string): string {
  const value = pyLower(pyStrip(patchOrientation || "normal"));
  if (!["normal", "rotate_180", "flip_horizontal", "flip_vertical"].includes(value)) {
    throw new ColorCheckerCalibrationError(`Unsupported ColorChecker patch_orientation '${patchOrientation}'.`);
  }
  return value;
}

function validateMethod(method: string): string {
  if (method !== "mean" && method !== "median") throw new ColorCheckerCalibrationError(`Unsupported ColorChecker sampling method '${method}'.`);
  return method;
}

function validateCalibrationMode(mode: string): string {
  if (!["matrix_3x3", "matrix_3x4", "root_polynomial", "auto"].includes(mode)) {
    throw new ColorCheckerCalibrationError(`Unsupported ColorChecker calibration_mode '${mode}'.`);
  }
  return mode;
}

function validateGrayAffineMode(mode: string): string {
  if (!["auto", "enabled", "fallback"].includes(mode)) {
    throw new ColorCheckerCalibrationError(`Unsupported ColorChecker gray_affine_mode '${mode}'.`);
  }
  return mode;
}

function validateSampleRadius(sampleRadius: unknown): number {
  let value: number;
  try {
    value = pyIntNumber(sampleRadius);
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError) {
      throw new ColorCheckerCalibrationError("sample_radius must be an integer.", { cause: error });
    }
    throw error;
  }
  if (!(value >= 2 && value <= 64)) throw new ColorCheckerCalibrationError("sample_radius must be between 2 and 64.");
  return value;
}

function validateBlurRadius(blurRadius: unknown): number {
  let value: number;
  try {
    value = pyFloatValue(blurRadius);
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError) {
      throw new ColorCheckerCalibrationError("blur_radius must be a number.", { cause: error });
    }
    throw error;
  }
  if (!Number.isFinite(value) || value < 0.0 || value > 10.0) throw new ColorCheckerCalibrationError("blur_radius must be between 0 and 10.");
  return value;
}

function pointCoordinate(value: unknown, name: string): number {
  let coordinate: number;
  try {
    coordinate = pyFloatValue(value);
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError) {
      throw new ColorCheckerCalibrationError(`${name} items must contain finite numeric x and y values.`, { cause: error });
    }
    throw error;
  }
  if (!Number.isFinite(coordinate)) throw new ColorCheckerCalibrationError(`${name} items must contain finite numeric x and y values.`);
  return coordinate;
}

function toPointDict(input: PointInput, name: string): PointDict {
  const point: unknown = input;
  let x: unknown;
  let y: unknown;
  if (isDict(point)) {
    if (!Object.hasOwn(point, "x") || !Object.hasOwn(point, "y")) {
      throw new ColorCheckerCalibrationError(`${name} items must contain x and y coordinates.`);
    }
    x = point.x;
    y = point.y;
  } else if (Array.isArray(point) && point.length >= 2) {
    x = point[0];
    y = point[1];
  } else {
    throw new ColorCheckerCalibrationError(`${name} items must contain x and y coordinates.`);
  }
  return { x: pointCoordinate(x, name), y: pointCoordinate(y, name) };
}

function normalizePoints(points: readonly PointInput[], expectedCount: number, name: string): PointDict[] {
  if (points.length !== expectedCount) {
    throw new ColorCheckerCalibrationError(`${name} must contain exactly ${expectedCount} points, got ${points.length}.`);
  }
  return points.map((point) => toPointDict(point, name));
}

function normalizeResponsePoints(raw: unknown): PointDict[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => isDict(item) && "x" in item && "y" in item).map((item) => ({ x: pyFloatValue(item.x), y: pyFloatValue(item.y) }));
}

function optionalFloat(value: unknown): number | null {
  let result: number;
  try {
    result = pyFloatValue(value);
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError) return null;
    throw error;
  }
  return Number.isFinite(result) ? result : null;
}

const copyMetricSummary = (raw: Record<string, unknown>) => ({
  mean: optionalFloat(raw.mean), median: optionalFloat(raw.median), p95: optionalFloat(raw.p95), max: optionalFloat(raw.max),
});

function findDeltaE00Summary(report: Record<string, any>): Record<string, number | null> {
  const fitMetrics = report.fit_metrics;
  if (isDict(fitMetrics) && isDict(fitMetrics.delta_e00)) return copyMetricSummary(fitMetrics.delta_e00);
  const stats = report.stats;
  if (isDict(stats) && isDict(stats.delta_e00)) return copyMetricSummary(stats.delta_e00);
  if (isDict(stats)) {
    return {
      mean: optionalFloat(stats.mean_delta_e), median: optionalFloat(stats.median_delta_e),
      p95: optionalFloat(stats.p95_delta_e), max: optionalFloat(stats.max_delta_e),
    };
  }
  return { mean: null, median: null, p95: null, max: null };
}

const intOr0 = (value: unknown) => (value ? Math.trunc(pyFloatValue(value)) : 0);

function findWorstPatch(patches: unknown[]): Record<string, unknown> | null {
  let best: Record<string, unknown> | null = null;
  let bestDelta = -Infinity;
  for (const patch of patches) {
    if (!isDict(patch)) continue;
    const value = optionalFloat(patch.deltaE00);
    if (value === null || value <= bestDelta) continue;
    bestDelta = value;
    best = {
      index: intOr0(patch.index),
      label: pyStr(patch.label || ""),
      deltaE00: value,
      referenceSrgb: patch.reference_sRGB ?? null,
      correctedSrgb: patch.corrected_sRGB ?? null,
    };
  }
  return best;
}

function extractLuminanceCurve(luminance: Record<string, any>): Record<string, unknown>[] {
  const patches = luminance.patches;
  if (!Array.isArray(patches)) return [];
  return patches.filter(isDict).map((item) => ({
    index: intOr0(item.index),
    label: pyStr(item.label || ""),
    reference: optionalFloat(item.reference_level),
    captured: optionalFloat(item.captured_level),
    normalized: optionalFloat(item.normalized_level),
    corrected: optionalFloat(item.corrected_level),
    fitUsed: Boolean(item.fit_used),
    grayPatch: Boolean(item.is_gray_patch),
  }));
}

function extractReferenceSummary(report: Record<string, any>): Record<string, unknown> {
  const source = report.reference_source;
  if (!isDict(source)) {
    return {
      sourceType: "built_in", sourceName: "core/colorchecker/data/desc.txt", serialNumber: null, patchCount: 24,
      labWhitePoint: "D50",
    };
  }
  return {
    sourceType: source.source_type ?? null,
    sourceName: source.source_name ?? null,
    serialNumber: source.serial_number ?? null,
    patchCount: source.patch_count ?? null,
    labWhitePoint: source.lab_white_point ?? null,
  };
}

/**
 * The calibration functions of `ColorCheckerPorts`. converterapi connects them with `setColorCheckerPorts` (in
 * api/ports_wiring.ts), together with rasterpipe's preview_dimensions.
 */
export const colorCheckerPorts: ColorCheckerPorts = {
  ColorCheckerUnavailableError,
  ColorCheckerCalibrationError,
  decodeColorcheckerFile,
  RAW_EXTENSIONS,
  imageToUint8Display,
  encodeJpegBytes: (image, { quality }) => encodeJpegBytes(image, { quality }),
  previewDimensions: (width, height, { maxEdge }) => previewDimensions(width, height, maxEdge),
};
