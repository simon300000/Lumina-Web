// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/color_histogram.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { union1d, unique } from "../../../lib/np_sort";
import type { ImageArray } from "../../../lib/types";
import { checkTaskCancelled } from "../../task_cancellation";

const COUNT_TILE_EDGE = 512;
const MAX_SPARSE_COLORS = 65_536;
export const RGB_LOOKUP_BLOCK_PIXELS = COUNT_TILE_EDGE ** 2;

/** Pack rows of RGB channels into unsigned 24-bit lookup keys. */
export function packRgb24(pixels: Uint8Array): Uint32Array {
  const packed = new Uint32Array(pixels.length / 3);
  for (let i = 0, p = 0; i < packed.length; i++, p += 3) {
    packed[i] = (pixels[p] << 16) | (pixels[p + 1] << 8) | pixels[p + 2];
  }
  return packed;
}

/**
 * Lexicographically sorted RGB colors and their exact counts. Counts are int64 in upstream; each pixel is
 * counted once, so they fit a Float64Array. `mask` is nonzero for visible pixels.
 */
export function countVisibleRgb(
  rgb: ImageArray,
  mask: ImageArray,
): { colors: Uint8Array; counts: Float64Array } {
  const { height, width } = mask;
  let histogram: Float64Array | null = null;
  let keys = new Uint32Array(0);
  let counts = new Float64Array(0);
  const block = new Uint32Array(Math.min(height, COUNT_TILE_EDGE) * Math.min(width, COUNT_TILE_EDGE));
  for (let top = 0; top < height; top += COUNT_TILE_EDGE) {
    for (let left = 0; left < width; left += COUNT_TILE_EDGE) {
      checkTaskCancelled();
      const bottom = Math.min(height, top + COUNT_TILE_EDGE);
      const right = Math.min(width, left + COUNT_TILE_EDGE);
      let selected = 0;
      for (let y = top; y < bottom; y++) {
        for (let x = left, i = y * width + left; x < right; x++, i++) {
          if (!mask.data[i]) continue;
          const p = i * rgb.channels;
          block[selected++] = (rgb.data[p] << 16) | (rgb.data[p + 1] << 8) | rgb.data[p + 2];
        }
      }
      if (selected === 0) continue;
      const tile = unique(block.subarray(0, selected), { counts: true });
      if (histogram !== null) {
        for (let i = 0; i < tile.values.length; i++) histogram[tile.values[i]] += tile.counts[i];
        continue;
      }
      const mergedKeys = union1d(keys, tile.values) as Uint32Array<ArrayBuffer>;
      const mergedCounts = new Float64Array(mergedKeys.length);
      for (let i = 0, a = 0, b = 0; i < mergedKeys.length; i++) {
        if (a < keys.length && keys[a] === mergedKeys[i]) mergedCounts[i] += counts[a++];
        if (b < tile.values.length && tile.values[b] === mergedKeys[i]) mergedCounts[i] += tile.counts[b++];
      }
      keys = mergedKeys;
      counts = mergedCounts;
      if (keys.length > MAX_SPARSE_COLORS) {
        histogram = new Float64Array(1 << 24);
        for (let i = 0; i < keys.length; i++) histogram[keys[i]] = counts[i];
      }
    }
  }
  if (histogram !== null) {
    let used = 0;
    for (let key = 0; key < histogram.length; key++) if (histogram[key]) used++;
    keys = new Uint32Array(used);
    counts = new Float64Array(used);
    for (let key = 0, i = 0; key < histogram.length; key++) {
      if (!histogram[key]) continue;
      keys[i] = key;
      counts[i++] = histogram[key];
    }
  }
  const colors = new Uint8Array(keys.length * 3);
  for (let i = 0, p = 0; i < keys.length; i++, p += 3) {
    colors[p] = keys[i] >> 16;
    colors[p + 1] = keys[i] >> 8;
    colors[p + 2] = keys[i];
  }
  return { colors, counts };
}
