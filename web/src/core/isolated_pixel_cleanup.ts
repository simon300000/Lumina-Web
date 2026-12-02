// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/isolated_pixel_cleanup.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Upstream gives every stack a number, tile by tile, and only checks whether these numbers are equal.
// Equal numbers always mean equal stacks, so the stacks are compared directly here. Every decision reads
// the original arrays, so upstream's tiles do not change the result either.

import { getLogger } from "../api/structured_logging";
import { ValueError } from "../engine/errors";
import { pyRound } from "../lib/py_builtins";
import type { ImageArray, NumberArray } from "../lib/types";
import { checkTaskCancelled } from "./task_cancellation";

const log = getLogger("core.isolated_pixel_cleanup");

/** In upstream's order, which decides ties. */
const NEIGHBOURS = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]] as const;

export interface CleanedPixels<T extends NumberArray> {
  rgb: ImageArray;
  /** (height, width, layers) */
  materialMatrix: ImageArray<T>;
}

/**
 * Replaces pixels whose stack differs from all 8 neighbours with the stack and color of the most common
 * neighbour. The input never changes; if there is nothing to clean, it is returned without copying.
 */
export function cleanupIsolatedPixels<T extends NumberArray>(
  materialMatrix: ImageArray<T>,
  matchedRgb: ImageArray,
): CleanedPixels<T> {
  const { rgb, materialMatrix: material } = cleanup(materialMatrix, matchedRgb, null);
  return { rgb, materialMatrix: material };
}

/** Also copies which target color each pixel belongs to. */
export function cleanupIsolatedPixelsWithTargetMap<T extends NumberArray>(
  materialMatrix: ImageArray<T>,
  matchedRgb: ImageArray,
  targetRgbMap: ImageArray,
): CleanedPixels<T> & { targetRgbMap: ImageArray } {
  if (
    targetRgbMap.height !== matchedRgb.height ||
    targetRgbMap.width !== matchedRgb.width ||
    targetRgbMap.channels !== matchedRgb.channels
  ) {
    throw new ValueError("target_rgb_map must have the same shape as matched_rgb");
  }
  const result = cleanup(materialMatrix, matchedRgb, targetRgbMap);
  return { ...result, targetRgbMap: result.targetRgbMap! };
}

const copy = <T extends NumberArray>(image: ImageArray<T>): ImageArray<T> => ({
  ...image,
  data: image.data.slice() as T,
});

function cleanup<T extends NumberArray>(
  material: ImageArray<T>,
  rgb: ImageArray,
  target: ImageArray | null,
): CleanedPixels<T> & { targetRgbMap: ImageArray | null } {
  const started = performance.now();
  const { height, width, channels: layers, data } = material;
  let cleanedMaterial = material;
  let cleanedRgb = rgb;
  let cleanedTarget = target;
  let replaced = 0;

  const same = (a: number, b: number): boolean => {
    for (let layer = 0, i = a * layers, j = b * layers; layer < layers; layer++) {
      if (data[i + layer] !== data[j + layer]) return false;
    }
    return true;
  };
  const copyPixel = (from: ImageArray<NumberArray>, to: ImageArray<NumberArray>, source: number, dest: number) => {
    const n = from.channels;
    for (let c = 0; c < n; c++) to.data[dest * n + c] = from.data[source * n + c];
  };

  const neighbours = new Float64Array(8);
  for (let y = 0; y < height; y++) {
    checkTaskCancelled();
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      // Most pixels equal the one on their left.
      if (x > 0 && same(pixel, pixel - 1)) continue;
      let count = 0;
      let isolated = true;
      for (const [dy, dx] of NEIGHBOURS) {
        const ny = y + dy;
        const nx = x + dx;
        if (ny < 0 || ny >= height || nx < 0 || nx >= width) continue;
        const neighbour = ny * width + nx;
        if (same(pixel, neighbour)) {
          isolated = false;
          break;
        }
        neighbours[count++] = neighbour;
      }
      if (!isolated || count === 0) continue;

      // Like Counter.most_common(1): the first of the most common stacks, copied from where it occurs first.
      let source = 0;
      let most = 0;
      for (let i = 0; i < count; i++) {
        let equal = 1;
        for (let j = i + 1; j < count; j++) if (same(neighbours[i], neighbours[j])) equal++;
        if (equal > most) {
          most = equal;
          source = neighbours[i];
        }
      }
      if (cleanedMaterial === material) {
        cleanedMaterial = copy(material);
        cleanedRgb = copy(rgb);
        cleanedTarget = target && copy(target);
      }
      copyPixel(material, cleanedMaterial, source, pixel);
      copyPixel(rgb, cleanedRgb, source, pixel);
      if (target && cleanedTarget) copyPixel(target, cleanedTarget, source, pixel);
      replaced++;
    }
  }

  const total = height * width;
  log.info("Isolated pixels cleaned", {
    event: "isolated_pixels_cleaned",
    isolated_count: replaced,
    merge_ratio_percent: total > 0 ? pyRound((replaced / total) * 100, 3) : 0.0,
    duration_ms: pyRound(performance.now() - started, 3),
  });
  return { rgb: cleanedRgb, materialMatrix: cleanedMaterial, targetRgbMap: cleanedTarget };
}
