// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/heightmap_loader.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Load a grayscale heightmap and turn it into heights. Black (0) is the base thickness, white (255) is
 * the maximum relief height.
 *
 * Files that OpenCV cannot decode are opened like in Pillow. To do: HEIC/HEIF works once its plugin is in
 * main and registered (pillow_open.ts). Until then, such files are reported as unreadable.
 */

import { getLogger } from "../api/structured_logging.ts";
import { OSError, PyTypeError, ValueError, ZeroDivisionError } from "../engine/errors.ts";
import { readFileBytes } from "../engine/storage.ts";
import { mean, std } from "../lib/np_reduce.ts";
import { rint } from "../lib/np_round.ts";
import { initImageCodec, openImageAsync } from "../lib/pillow_open.ts";
import { formatFixed } from "../lib/py_builtins.ts";
import { floatRepr } from "../lib/python_json.ts";
import type { ImageArray, NumberArray } from "../lib/types.ts";
import {
  COLOR_BGR2GRAY, COLOR_RGB2BGR, COLOR_RGBA2BGR, Cv2Error, IMREAD_UNCHANGED, type OpenCV, loadOpenCV,
} from "../wasm/opencv.ts";

const log = getLogger("core.heightmap_loader");
const THUMBNAIL_MAX_SIZE = 200;

export interface HeightmapValidation {
  success: boolean;
  grayscale: ImageArray | null;
  original_size: [width: number, height: number] | null;
  thumbnail: ImageArray | null;
  warnings: string[];
  error: string | null;
}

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

/** `_resize_to_target()`: linear resize to the given pixels. */
export function resizeToTarget(cv: OpenCV, grayscale: ImageArray, targetW: number, targetH: number): ImageArray {
  return cv.resize(grayscale, [targetW, targetH]);
}

/** `_map_grayscale_to_height()`: base + (gray / 255) * (max - base), where the scalars are converted to float32 as in NumPy. */
export function mapGrayscaleToHeight(
  grayscale: ArrayLike<number>, maxReliefHeight: number, baseThickness: number,
): Float32Array {
  const base = Math.fround(baseThickness);
  const span = Math.fround(maxReliefHeight - baseThickness);
  return Float32Array.from(grayscale, (gray) => base + Math.fround(Math.fround(gray / 255) * span));
}

/**
 * `_check_aspect_ratio()`: warn when the aspect ratios differ by more than `maxDeviation`. Without it, the limit is
 * 20% with the original floating-point boundary. With it, whole pixel grids are compared without rounding.
 */
export function checkAspectRatio(
  heightmapW: number, heightmapH: number, targetW: number, targetH: number,
  { maxDeviation = null }: { maxDeviation?: number | null } = {},
): string | null {
  if (heightmapH === 0 || targetH === 0) {
    return "[WARNING] ⚠️ Invalid dimensions: height cannot be zero for aspect-ratio check.";
  }
  if (targetW === 0) {
    throw new ZeroDivisionError(maxDeviation === null ? "float division by zero" : "division by zero");
  }
  const ratio = targetW / targetH;
  const deviation = maxDeviation === null
    ? Math.abs(heightmapW / heightmapH - ratio) / ratio
    : Math.abs(heightmapW * targetH - targetW * heightmapH) / (targetW * heightmapH);
  if (deviation <= (maxDeviation ?? 0.2)) return null;
  return `⚠️ Aspect ratio deviation is ${formatPercent(deviation)}; this may distort relief details ` +
    `(heightmap: ${heightmapW}x${heightmapH}, target: ${targetW}x${targetH}).`;
}

/** `f"{value:.0%}"`: Python multiplies by 100 first and rounds half to even. */
function formatPercent(value: number): string {
  return `${rint(value * 100)}%`;
}

/** Warn when the standard deviation is below 1. */
function checkContrast(grayscale: ImageArray): string | null {
  const value = std(grayscale.data);
  if (value >= 1) return null;
  return `[WARNING] Heightmap contrast is very low (std=${formatFixed(value, 2)}); relief effect may be weak.`;
}

/** Image.open(path).convert("RGB") as BGR, or null for the errors that upstream ignores. */
async function decodeWithPillow(cv: OpenCV, bytes: Uint8Array, filename: string): Promise<ImageArray | null> {
  await initImageCodec();
  try {
    // Pillow opens the path, so it tries the plugin of its extension first (os.path.splitext()).
    const name = filename.slice(filename.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    const start = name.search(/[^.]/); // leading dots do not start an extension
    const extension = start >= 0 && dot > start ? name.slice(dot) : "";
    const image = await openImageAsync(bytes, { filename, extension });
    return cv.cvtColor(image.convert("RGB").toUint8Array(), COLOR_RGB2BGR);
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError) return null;
    throw error;
  }
}

/** Load a file as grayscale, with a thumbnail of at most 200 pixels. */
export async function loadAndValidate(heightmapPath: string, cv?: OpenCV): Promise<HeightmapValidation> {
  const failed = (details = ""): HeightmapValidation => ({
    success: false, grayscale: null, original_size: null, thumbnail: null, warnings: [],
    error: `无法读取高度图文件: ${heightmapPath}${details}`,
  });
  cv ??= await loadOpenCV();
  let bytes: Uint8Array;
  let image: ImageArray<NumberArray> | null;
  try {
    bytes = await readFileBytes(heightmapPath);
    image = cv.imdecode(bytes, IMREAD_UNCHANGED);
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError || error instanceof Cv2Error) {
      return failed(` (${error.message})`);
    }
    throw error;
  }
  image ??= await decodeWithPillow(cv, bytes, heightmapPath);
  if (image === null) return failed();

  const { width, height } = image;
  log.debug("Heightmap image decoded");
  const grayscale = toGrayscale(cv, image);
  const largest = Math.max(height, width);
  let thumbnail: ImageArray = { ...grayscale, data: grayscale.data.slice() };
  if (largest > THUMBNAIL_MAX_SIZE) {
    const scale = THUMBNAIL_MAX_SIZE / largest;
    thumbnail = cv.resize(grayscale, [Math.max(1, Math.trunc(width * scale)), Math.max(1, Math.trunc(height * scale))]);
  }
  return { success: true, grayscale, original_size: [width, height], thumbnail, warnings: [], error: null };
}

/** Load a file and map it to heights (float32, in mm). */
export async function loadAndProcess(options: HeightmapOptions, cv?: OpenCV): Promise<HeightmapResult> {
  const { heightmapPath, targetW, targetH, baseThickness } = options;
  let { maxReliefHeight } = options;
  cv ??= await loadOpenCV();
  const validated = await loadAndValidate(heightmapPath, cv);
  if (!validated.success) {
    return {
      success: false, height_matrix: null, stats: null, warnings: validated.warnings, error: validated.error,
    };
  }
  const warnings = [...validated.warnings];
  const [width, height] = validated.original_size!;
  const aspectWarning = checkAspectRatio(width, height, targetW, targetH);
  if (aspectWarning !== null) warnings.push(aspectWarning);
  const grayscale = resizeToTarget(cv, validated.grayscale!, targetW, targetH);
  const contrastWarning = checkContrast(grayscale);
  if (contrastWarning !== null) warnings.push(contrastWarning);
  if (maxReliefHeight < baseThickness) {
    warnings.push(
      `WARNING: max_relief_height (${floatRepr(maxReliefHeight)}mm) < base_thickness ` +
      `(${floatRepr(baseThickness)}mm), clamping to base_thickness`,
    );
    maxReliefHeight = baseThickness;
  }

  const heights = mapGrayscaleToHeight(grayscale.data, maxReliefHeight, baseThickness);
  const stats = { min_mm: Infinity, max_mm: -Infinity, avg_mm: mean(heights) };
  for (let index = 0; index < heights.length; index++) {
    stats.min_mm = Math.min(stats.min_mm, heights[index]);
    stats.max_mm = Math.max(stats.max_mm, heights[index]);
  }
  const [low, high, average] = [stats.min_mm, stats.max_mm, stats.avg_mm].map((value) => formatFixed(value, 2));
  log.info(`高度图映射完成: min=${low}mm, max=${high}mm, avg=${average}mm`);
  return { success: true, height_matrix: heights, stats, warnings, error: null };
}
