// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/api.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// `calibrate` for an image array or a stored file path. Not ported: the data URL properties and
// CalibrationResult.save (no caller in the routes).
// Difference: a path whose name does not look like RAW is decoded with decode_uploaded_file (the file version of
// decode_uploaded_bytes on its bytes; they differ only in the Pillow plugin order and the truncated-JPEG fallback).
import { guessMime } from "../../api/feedback_mime";
import { ValueError } from "../../engine/errors";
import { readFileBytes } from "../../engine/storage";
import { pyFloatValue } from "../../lib/py_builtins";
import type { ImageArray, NumberArray } from "../../lib/types";
import { COLOR_BGRA2BGR, COLOR_RGB2BGR, COLOR_RGBA2RGB } from "../../wasm/opencv";
import type { NdArray } from "../ndarray";
import { EXPOSURE_ANCHOR_TARGET_SRGB } from "./calibration_core";
import { decodeUploadedFile, looksLikeRawInput, sharedOpenCV } from "./image_io";
import {
  DEFAULT_PREVIEW_HEIGHT, DEFAULT_PREVIEW_WIDTH, type Detail, type Point, calibrateImageBgr, generatePatchPoints,
} from "./pipeline";
import { type Brand, resolveReference } from "./reference";
import { calibrateStrictRaw } from "./strict_pipeline";

export type PointInput = Point | readonly number[];

export interface CalibrationResult {
  calibrated_image: ImageArray;
  preview_image: ImageArray<NumberArray>;
  preview_overlay_image: ImageArray;
  calibrated_png: Uint8Array | null;
  preview_png: Uint8Array;
  preview_overlay_png: Uint8Array;
  report: Detail;
  ccm: Float32Array;
  corners: Point[];
  patch_points: Point[];
  source_type: string;
}

/** encode_png_bytes (image_io.py): image_to_uint8_display, then cv2.imencode(".png"). */
export async function encodePngBytes(image: ImageArray<NumberArray>): Promise<Uint8Array> {
  const display = image.data instanceof Uint8Array ? image : toUint8(image);
  const [ok, buffer] = (await sharedOpenCV()).imencode(".png", display);
  if (!ok) throw new ValueError("Failed to encode image.");
  return buffer;
}

function toUint8(image: ImageArray<NumberArray>): ImageArray {
  const out = new Uint8Array(image.data.length);
  if (image.data instanceof Uint16Array) for (let i = 0; i < out.length; i++) out[i] = image.data[i]! >>> 8;
  else for (let i = 0; i < out.length; i++) {
    const v = Number(image.data[i]);
    out[i] = Number.isNaN(v) ? 0 : Math.trunc(Math.min(Math.max(v, 0), 255));
  }
  return { ...image, data: out };
}

/** An NdArray (H, W, C) as an ImageArray. */
export const ndToImage = (array: NdArray): ImageArray<NumberArray> => ({
  data: array.data as NumberArray, height: array.shape[0]!, width: array.shape[1]!, channels: array.shape[2] ?? 1,
});

export interface CalibrateOptions {
  patchPoints?: readonly PointInput[] | null;
  fileName?: string;
  mimeType?: string;
  inputColor?: "bgr" | "rgb";
  previewWidth?: number;
  previewHeight?: number;
  sampleRadius?: number;
  method?: string;
  calibrationMode?: string;
  grayAffineMode?: string;
  samplingFilter?: unknown;
  blurRadius?: number;
  brand?: string | null;
  referenceId?: string | null;
  referencePatches?: unknown;
  referenceSource?: unknown;
  patchLayout?: string;
  autoArrange?: boolean;
  exposureAnchorTargetSrgb?: number;
  encodeCalibratedPng?: boolean;
}

/** calibrate: `image` is a BGR/RGB array, or the path of a stored file. */
export async function calibrate(
  image: NdArray | string, corners: readonly PointInput[], options: CalibrateOptions = {},
): Promise<CalibrationResult> {
  const {
    patchPoints = null, fileName = "", mimeType = "application/octet-stream", inputColor = "bgr",
    previewWidth = DEFAULT_PREVIEW_WIDTH, previewHeight = DEFAULT_PREVIEW_HEIGHT, sampleRadius = 12, method = "mean",
    calibrationMode = "matrix_3x3", grayAffineMode = "auto", samplingFilter = null, blurRadius = 0.0, brand = null,
    referenceId = null, referencePatches = null, referenceSource = null, patchLayout = "4x6", autoArrange = true,
    exposureAnchorTargetSrgb = EXPOSURE_ANCHOR_TARGET_SRGB, encodeCalibratedPng = true,
  } = options;
  if (method !== "mean" && method !== "median") throw new ValueError("method must be 'mean' or 'median'.");
  if (inputColor !== "bgr" && inputColor !== "rgb") throw new ValueError("input_color must be 'bgr' or 'rgb'.");

  const rawPayload = await rawInputPayload(image, fileName, mimeType);
  const brandData: Brand = await resolveReference({
    referenceId: referenceId || brand, referencePatches, referenceSource, exposureAnchorTargetSrgb,
  });
  const patches = brandData.patches;
  const colorMap = brandData.color_map;
  const source = brandReferenceSource(brandData);
  const normalizedCorners = normalizePoints(corners, 4, "corners");
  let normalizedPatchPoints: Point[];
  if (patchPoints === null) {
    if (!autoArrange) throw new ValueError("patch_points is required when auto_arrange is False.");
    normalizedPatchPoints = generatePatchPoints(Math.trunc(previewWidth), Math.trunc(previewHeight), {
      patchLayout, patchCount: patches.length,
    });
  } else {
    normalizedPatchPoints = normalizePoints(patchPoints, patches.length, "patch_points");
  }

  if (rawPayload !== null) {
    const [rawBytes, rawFileName] = rawPayload;
    const run = await calibrateStrictRaw(rawBytes, {
      fileName: rawFileName, corners: normalizedCorners, patchPoints: normalizedPatchPoints, referencePatches: patches,
      referenceSource: source, previewWidth: Math.trunc(previewWidth), previewHeight: Math.trunc(previewHeight),
      sampleRadius: Math.trunc(sampleRadius), samplingFilter, calibrationMode, grayAffineMode,
      blurRadius: pyFloatValue(blurRadius), targetWhitePoint: "D50",
    });
    if (!Object.hasOwn(run.report, "reference_source")) run.report.reference_source = source;
    const coefficients = run.model.coefficients;
    return {
      calibrated_image: run.calibrated_image,
      preview_image: run.preview_image,
      preview_overlay_image: run.preview_overlay_image,
      calibrated_png: encodeCalibratedPng ? await encodePngBytes(run.calibrated_image) : null,
      preview_png: await encodePngBytes(run.preview_image),
      preview_overlay_png: await encodePngBytes(run.preview_overlay_image),
      report: run.report,
      ccm: Float32Array.from(coefficients ? coefficients.flat() : []),
      corners: normalizedCorners,
      patch_points: normalizedPatchPoints,
      source_type: "raw",
    };
  }

  const [imageBgr, sourceType] = await loadImage(image, fileName, mimeType, inputColor);
  const run = await calibrateImageBgr(imageBgr, normalizedCorners, normalizedPatchPoints, patches, colorMap, {
    previewWidth: Math.trunc(previewWidth), previewHeight: Math.trunc(previewHeight), sampleRadius: Math.trunc(sampleRadius),
    method, calibrationMode, grayAffineMode, samplingFilter, blurRadius: pyFloatValue(blurRadius),
  });
  if (!Object.hasOwn(run.report, "reference_source")) run.report.reference_source = source;
  return {
    calibrated_image: run.calibrated_image,
    preview_image: run.preview_image,
    preview_overlay_image: run.preview_overlay_image,
    calibrated_png: encodeCalibratedPng ? await encodePngBytes(run.calibrated_image) : null,
    preview_png: await encodePngBytes(run.preview_image),
    preview_overlay_png: await encodePngBytes(run.preview_overlay_image),
    report: run.report,
    ccm: run.ccm,
    corners: normalizedCorners,
    patch_points: normalizedPatchPoints,
    source_type: sourceType,
  };
}

/** _raw_input_payload, for an array (null) or a stored file. */
async function rawInputPayload(image: NdArray | string, fileName: string, mimeType: string): Promise<[Uint8Array, string] | null> {
  if (typeof image !== "string") return null;
  const detectedFileName = fileName || image.slice(image.lastIndexOf("/") + 1);
  let detectedMimeType = mimeType;
  if (detectedMimeType === "application/octet-stream") detectedMimeType = guessMime(detectedFileName);
  if (!looksLikeRawInput(detectedMimeType, detectedFileName)) return null;
  return [await readFileBytes(image), detectedFileName];
}

function brandReferenceSource(brand: Brand): Record<string, unknown> {
  const source = brand.reference_source as unknown;
  if (source && typeof source === "object" && !Array.isArray(source)) return source as Record<string, unknown>;
  return {
    source_type: "built_in",
    source_name: brand.name ?? null,
    serial_number: null,
    patch_count: (brand.patches || []).length,
    lab_white_point: "D50",
  };
}

async function loadImage(
  image: NdArray | string, fileName: string, mimeType: string, inputColor: "bgr" | "rgb",
): Promise<[ImageArray<NumberArray>, string]> {
  if (typeof image !== "string") {
    if (image.shape.length !== 3 || image.shape[2]! < 3) throw new ValueError("image ndarray must have shape HxWx3 or HxWx4.");
    let array = ndToImage({ ...image, data: image.data.slice() } as NdArray);
    const cv = await sharedOpenCV();
    if (array.channels === 4) array = cv.cvtColor(array, inputColor === "rgb" ? COLOR_RGBA2RGB : COLOR_BGRA2BGR);
    if (inputColor === "rgb") array = cv.cvtColor(array, COLOR_RGB2BGR);
    return [array, "ndarray"];
  }
  const detectedFileName = fileName || image.slice(image.lastIndexOf("/") + 1);
  let detectedMimeType = mimeType;
  if (detectedMimeType === "application/octet-stream") detectedMimeType = guessMime(detectedFileName);
  const [decoded, sourceType] = await decodeUploadedFile(image, detectedFileName, detectedMimeType);
  return [ndToImage(decoded), sourceType];
}

function normalizePoints(points: readonly PointInput[], expectedCount: number, name: string): Point[] {
  const normalized: Point[] = [];
  for (const point of points) {
    if (!Array.isArray(point)) {
      const mapping = point as Point;
      if (!("x" in mapping) || !("y" in mapping)) throw new ValueError(`${name} item must contain x and y.`);
      normalized.push({ x: pyFloatValue(mapping.x), y: pyFloatValue(mapping.y) });
    } else {
      if (point.length < 2) throw new ValueError(`${name} item must contain at least 2 values.`);
      normalized.push({ x: pyFloatValue(point[0]), y: pyFloatValue(point[1]) });
    }
  }
  if (normalized.length !== expectedCount) throw new ValueError(`${name} must contain exactly ${expectedCount} points.`);
  return normalized;
}
