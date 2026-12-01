// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/heightmap_loader.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Load a grayscale heightmap and turn it into heights. Black (0) is the base thickness, white (255) is
 * the maximum relief height.
 *
 * Unfinished: the contrast check and the average height need NumPy's std() and mean(), and HEIC/HEIF
 * files need Pillow's decoder. None of these are in main yet, so loading a file fails explicitly.
 */

import { rint } from "../lib/np_round.ts";
import type { ImageArray, NumberArray } from "../lib/types.ts";
import { COLOR_BGR2GRAY, COLOR_RGBA2BGR, type OpenCV } from "../wasm/opencv.ts";

export interface HeightmapStats {
  min_mm: number;
  max_mm: number;
  avg_mm: number;
}

export interface HeightmapResult {
  success: boolean;
  height_matrix: Float32Array | null;
  stats: HeightmapStats | null;
  warnings: string[];
  error: string | null;
}

export interface HeightmapOptions {
  heightmapPath: string;
  targetW: number;
  targetH: number;
  maxReliefHeight: number;
  baseThickness: number;
}

/** Convert a decoded image (grayscale, BGR or RGBA) to uint8 grayscale. */
export function toGrayscale(cv: OpenCV, image: ImageArray<NumberArray>): ImageArray {
  let gray = image;
  if (image.channels === 4) gray = cv.cvtColor(cv.cvtColor(image, COLOR_RGBA2BGR), COLOR_BGR2GRAY);
  else if (image.channels === 3) gray = cv.cvtColor(image, COLOR_BGR2GRAY);
  else if (image.channels !== 1) throw new Error(`Unexpected number of image channels: ${image.channels}`);
  const { height, width } = gray;
  // Preserve absolute brightness: use the full encoding range, never the image's own minimum and maximum.
  const data = gray.data instanceof Uint16Array
    ? Uint8Array.from(gray.data, (value) => rint(Math.fround(value / 257)))
    : Uint8Array.from(gray.data);
  return { data, height, width, channels: 1 };
}

export function resizeToTarget(cv: OpenCV, grayscale: ImageArray, targetW: number, targetH: number): ImageArray {
  return cv.resize(grayscale, [targetW, targetH]);
}

/** base + (gray / 255) * (max - base), where the scalars are converted to float32 as in NumPy. */
export function mapGrayscaleToHeight(
  grayscale: ArrayLike<number>, maxReliefHeight: number, baseThickness: number,
): Float32Array {
  const base = Math.fround(baseThickness);
  const span = Math.fround(maxReliefHeight - baseThickness);
  return Float32Array.from(grayscale, (gray) => base + Math.fround(Math.fround(gray / 255) * span));
}

/** Warn when the aspect ratio of the heightmap differs by more than 20%. */
export function checkAspectRatio(
  heightmapW: number, heightmapH: number, targetW: number, targetH: number,
): string | null {
  if (heightmapH === 0 || targetH === 0) {
    return "[WARNING] ⚠️ Invalid dimensions: height cannot be zero for aspect-ratio check.";
  }
  const ratio = targetW / targetH;
  // Upstream divides by zero here. Every caller checks the target size first.
  if (ratio === 0) throw new Error("The target width must not be zero");
  const deviation = Math.abs(heightmapW / heightmapH - ratio) / ratio;
  if (deviation <= 0.2) return null;
  return `⚠️ Aspect ratio deviation is ${formatPercent(deviation)}; this may distort relief details ` +
    `(heightmap: ${heightmapW}x${heightmapH}, target: ${targetW}x${targetH}).`;
}

/** `f"{value:.0%}"`: Python multiplies by 100 first and rounds half to even. */
function formatPercent(value: number): string {
  return `${rint(value * 100)}%`;
}

/** Load a file and map it to heights (float32, in mm). */
export async function loadAndProcess(_options: HeightmapOptions): Promise<HeightmapResult> {
  // To do: decode with OpenCV (and Pillow for HEIC/HEIF), then use np_reduce for std() and mean().
  throw new Error("Height maps need the shared NumPy reductions and image decoding, which are not in main yet");
}
