// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s03_color_replacement.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Only three region functions so far. _apply_regions_to_raster_outputs, the replacements, the replay of
// edits and run are not ported yet, so S03 is not complete.

import { ValueError } from "../../engine/errors";
import type { NpyArray } from "../../lib/npy";
import type { ImageArray, TypedArray } from "../../lib/types";
import { Cv2Error, type OpenCV } from "../../wasm/opencv";
import { checkTaskCancelled } from "../task_cancellation";

type SpatialArray = Extract<NpyArray, { data: TypedArray }>;

/**
 * Resizes the first two axes to the nearest pixels, and keeps the dtype and the other axes. Returns the
 * input itself if the size is the same.
 */
export function resizeSpatialNearest<T extends SpatialArray>(values: T, targetHeight: number, targetWidth: number): T {
  if (values.shape.length < 2) throw new ValueError("Authoritative recipe artifact must have spatial axes");
  const [height, width, ...rest] = values.shape;
  if (height <= 0 || width <= 0 || targetHeight <= 0 || targetWidth <= 0) {
    throw new ValueError("Authoritative recipe artifact has an empty spatial grid");
  }
  if (height === targetHeight && width === targetWidth) return values;

  const sourceIndex = (i: number, source: number, target: number): number =>
    Math.min(Math.trunc(((i + 0.5) * source) / target), source - 1);
  const size = rest.reduce((product, n) => product * n, 1);
  const columns = Float64Array.from({ length: targetWidth }, (_, x) => sourceIndex(x, width, targetWidth) * size);
  const source = values.data as unknown as { [index: number]: number };
  const data = new (values.data.constructor as new (length: number) => typeof source)(
    targetHeight * targetWidth * size,
  );
  for (let y = 0, to = 0; y < targetHeight; y++) {
    checkTaskCancelled();
    const row = sourceIndex(y, height, targetHeight) * width * size;
    for (let x = 0; x < targetWidth; x++) {
      for (let i = 0, from = row + columns[x]; i < size; i++) data[to++] = source[from++];
    }
  }
  return { dtype: values.dtype, shape: [targetHeight, targetWidth, ...rest], data } as unknown as T;
}

/** A copy of the image with a new color where the mask is not zero. */
export function applyRegionReplacement(
  imageRgb: ImageArray,
  regionMask: ImageArray,
  replacementRgb: readonly [number, number, number],
): ImageArray {
  const data = imageRgb.data.slice();
  for (let i = 0; i < regionMask.data.length; i++) if (regionMask.data[i]) data.set(replacementRgb, i * 3);
  return { ...imageRgb, data };
}

/**
 * The solid pixels with the same color that are connected to (x, y) through their 4 direct neighbours, as 0 or 1.
 * Empty if the point is outside the image or not solid.
 */
export function computeConnectedRegionMask4n(
  cv: OpenCV,
  quantizedImage: ImageArray,
  maskSolid: ImageArray,
  x: number,
  y: number,
): ImageArray {
  const { data, height, width, channels } = quantizedImage;
  const result = { data: new Uint8Array(height * width), height, width, channels: 1 };
  if (!(x >= 0 && x < width && y >= 0 && y < height) || !maskSolid.data[y * width + x]) return result;

  const target = data.subarray((y * width + x) * channels, (y * width + x + 1) * channels);
  const eligible = new Uint8Array(height * width);
  for (let i = 0; i < eligible.length; i++) {
    let same = maskSolid.data[i] !== 0;
    for (let c = 0; same && c < channels; c++) same = data[i * channels + c] === target[c];
    if (same) eligible[i] = 1;
  }

  try {
    const fill = { ...result, data: eligible.slice() };
    cv.floodFill(fill, null, [x, y], 2, 4);
    for (let i = 0; i < eligible.length; i++) if (fill.data[i] === 2) result.data[i] = 1;
    return result;
  } catch (error) {
    // Upstream then searches the pixels itself.
    if (!(error instanceof Cv2Error)) throw error;
  }

  const queue = [y * width + x];
  result.data[queue[0]] = 1;
  const visit = (pixel: number) => {
    if (!eligible[pixel] || result.data[pixel]) return;
    result.data[pixel] = 1;
    queue.push(pixel);
  };
  for (let next = 0; next < queue.length; next++) {
    const pixel = queue[next];
    const column = pixel % width;
    if (column > 0) visit(pixel - 1);
    if (column < width - 1) visit(pixel + 1);
    if (pixel >= width) visit(pixel - width);
    if (pixel < eligible.length - width) visit(pixel + width);
  }
  return result;
}
