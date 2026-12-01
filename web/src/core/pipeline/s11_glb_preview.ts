// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s11_glb_preview.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Only the parts that do not need trimesh. Meshes, generate_segmented_glb, generate_realtime_glb and run
// are not ported yet, so S11 is not complete.

import { PrinterConfig } from "../../config/printer_config";
import { PyTypeError, ValueError } from "../../engine/errors";
import { pyFloatValue } from "../../lib/py_builtins";
import { argsort, negative, unique } from "../../lib/np_sort";
import type { ImageArray } from "../../lib/types";
import { type Geometry, MultiPolygon, Polygon, box, unionAll } from "../../wasm/geos";
import { CHAIN_APPROX_SIMPLE, INTER_NEAREST, RETR_EXTERNAL, type OpenCV } from "../../wasm/opencv";
import { checkTaskCancelled } from "../task_cancellation";

const GLB_SIMPLIFY_THRESHOLD_PIXELS = 500_000;
const GLB_TARGET_PIXELS = 300_000;

/** Millimetres per pixel; the nozzle width if there is no usable width. */
export function resolveGlbPixelScale(targetWidthMm: unknown, pixelWidth: number): number {
  if (pixelWidth > 0) {
    let widthMm = 0.0;
    try {
      widthMm = pyFloatValue(targetWidthMm);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    }
    if (Number.isFinite(widthMm) && widthMm > 0) return widthMm / pixelWidth;
  }
  return PrinterConfig.NOZZLE_WIDTH;
}

/** How much to reduce a large preview in each direction; 1 means not at all. */
export function resolveGlbDownsampleFactor(totalPixels: number): number {
  if (totalPixels <= GLB_SIMPLIFY_THRESHOLD_PIXELS) return 1;
  return Math.max(2, Math.min(Math.trunc(Math.sqrt(totalPixels / GLB_TARGET_PIXELS)), 16));
}

/** A list of contours, each a list of [x, y] points. */
export type Contours = number[][][];

/** The outer contours of a mask in millimetres, with the origin at the bottom left of the canvas. */
function extractMaskContours(cv: OpenCV, mask: ImageArray, pixelScale: number): Contours {
  const result: Contours = [];
  for (const contour of cv.findContours(mask, RETR_EXTERNAL, CHAIN_APPROX_SIMPLE)[0]) {
    if (contour.length < 3 * 2) continue;
    const points: number[][] = [];
    for (let i = 0; i < contour.length; i += 2) {
      points.push([contour[i] * pixelScale, (mask.height - contour[i + 1]) * pixelScale]);
    }
    result.push(points);
  }
  return result;
}

/**
 * The contours of each color ("rrggbb"), in the order of the colors. They use the same downsampling, scale
 * and origin as the segmented GLB. Empty if the input is missing or the sizes are different.
 *
 * This is a Map because an object moves keys such as "500000" to the front. Use Object.fromEntries() for a
 * response. JSON.parse() in the frontend moves these keys in upstream too.
 */
export function extractColorContours(
  cv: OpenCV,
  matchedRgb: ImageArray | null,
  maskSolid: ImageArray | null,
  targetWidthMm: unknown,
): Map<string, Contours> {
  const result = new Map<string, Contours>();
  if (matchedRgb === null || maskSolid === null || matchedRgb.channels < 3) return result;
  if (maskSolid.height !== matchedRgb.height || maskSolid.width !== matchedRgb.width) return result;

  let rgb = matchedRgb;
  let solid = maskSolid;
  const factor = resolveGlbDownsampleFactor(solid.width * solid.height);
  if (factor > 1) {
    const size = [Math.floor(solid.width / factor), Math.floor(solid.height / factor)] as const;
    rgb = cv.resize(rgb, size, INTER_NEAREST);
    solid = cv.resize(solid, size, INTER_NEAREST);
  }
  const { height, width } = solid;
  const pixelScale = resolveGlbPixelScale(targetWidthMm, width);

  const codes = new Uint32Array(height * width);
  let visible = 0;
  const visibleCodes = new Uint32Array(height * width);
  for (let i = 0, p = 0; i < codes.length; i++, p += rgb.channels) {
    codes[i] = (rgb.data[p] << 16) | (rgb.data[p + 1] << 8) | rgb.data[p + 2];
    if (solid.data[i]) visibleCodes[visible++] = codes[i];
  }

  for (const code of unique(visibleCodes.subarray(0, visible)).values) {
    checkTaskCancelled();
    const mask = new Uint8Array(codes.length);
    for (let i = 0; i < codes.length; i++) if (solid.data[i] && codes[i] === code) mask[i] = 255;
    const contours = extractMaskContours(cv, { data: mask, height, width, channels: 1 }, pixelScale);
    if (contours.length) result.set(code.toString(16).padStart(6, "0"), contours);
  }
  return result;
}

/**
 * The valid polygons of a Polygon or MultiPolygon with at least `minArea`. Other types have none. Invalid
 * polygons are repaired with buffer(0).
 */
export function iterValidPolygons(geometry: Geometry | null, minArea = 1e-4): Polygon[] {
  const result: Polygon[] = [];
  const polygons = geometry instanceof Polygon ? [geometry] : geometry instanceof MultiPolygon ? geometry.geoms : [];
  for (const polygon of polygons) {
    // Upstream skips polygons whose buffer(0) raises ValueError, TypeError or RuntimeError. GEOS errors
    // are none of these.
    const valid: Geometry = polygon.isValid ? polygon : polygon.buffer(0);
    if (valid.isEmpty || valid.area < minArea) continue;
    if (valid instanceof Polygon) result.push(valid);
    else if (valid instanceof MultiPolygon) {
      result.push(...valid.geoms.filter((part) => !part.isEmpty && part.area >= minArea));
    }
  }
  return result;
}

/**
 * The polygons of the nonzero pixels, which the Shapely v1 kernel extrudes. They follow the edges of the
 * pixels and include holes. `height` is the image height; Y points up. Call initGeos() first.
 */
export function colorRegionPolygons(mask: ImageArray, height: number): Polygon[] {
  const boxes: Polygon[] = [];
  for (let y = 0; y < mask.height; y++) {
    checkTaskCancelled();
    const row = y * mask.width;
    for (let x = 0; x < mask.width; x++) {
      if (!mask.data[row + x]) continue;
      const start = x;
      while (x < mask.width && mask.data[row + x]) x++;
      boxes.push(box(start, height - y - 1, x, height - y));
    }
  }
  return boxes.length ? iterValidPolygons(unionAll(boxes)) : [];
}

/**
 * Keeps the most common colors and replaces each other one with the nearest of them. Equal counts depend on
 * NumPy's unstable argsort. `uniqueColors` has three values per color.
 */
export function mergeLowFrequencyColors(
  uniqueColors: Uint8Array,
  pixelCounts: Float64Array,
  maxMeshes: number,
): Uint8Array {
  const merged = uniqueColors.slice();
  if (pixelCounts.length <= maxMeshes) return merged;
  const order = argsort(negative(pixelCounts));
  for (let t = maxMeshes; t < order.length; t++) {
    const tail = order[t] * 3;
    let nearest = 0;
    let best = Infinity;
    for (let k = 0; k < maxMeshes; k++) {
      const kept = order[k] * 3;
      const r = uniqueColors[tail] - uniqueColors[kept];
      const g = uniqueColors[tail + 1] - uniqueColors[kept + 1];
      const b = uniqueColors[tail + 2] - uniqueColors[kept + 2];
      // Exact integers in upstream's float64 too. The first of equal distances is used.
      const distance = r * r + g * g + b * b;
      if (distance < best) {
        best = distance;
        nearest = kept;
      }
    }
    for (let c = 0; c < 3; c++) merged[tail + c] = uniqueColors[nearest + c];
  }
  return merged;
}

/**
 * The kernel that is requested, which is part of cache keys. It is not the one that is used: a standard
 * installation has no rasterio and uses shapely_v1. The browser has no LUMINA_GLB_KERNEL setting.
 */
export function resolveKernelChoice(): "rasterio_manifold3d" {
  return "rasterio_manifold3d";
}
