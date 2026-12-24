// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/outline_geometry.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Grow the two sides of a silhouette without changing its original topology. Masks hold one byte per pixel, row by
 * row, where every value except 0 is solid; results hold 0 and 1.
 */

import { pyBool, pyFloatValue } from "../lib/py_builtins.ts";
import { type BufferOptions, type Geometry, Polygon, polygonize, unionAll } from "../wasm/geos.ts";

export interface RasterMask {
  readonly data: Uint8Array;
  readonly height: number;
  readonly width: number;
}

const widthOr2 = (value: unknown): number => (pyBool(value) ? pyFloatValue(value) : 2.0);

/** Resolve physical widths. Older clients used one width for both sides. `params` has the snake_case keys. */
export function outlineWidths(params: object): [outer: number, inner: number] {
  const values = params as Record<string, unknown>;
  const outer = pyBool(values.enable_outline) ? widthOr2(values.outline_width) : 0.0;
  const enabled = values.enable_inner_outline;
  if (enabled === null || enabled === undefined) return [outer, outer];
  return [outer, pyBool(enabled) ? widthOr2(values.inner_outline_width) : 0.0];
}

/** Classify bounded background faces before buffering, including nested islands. */
export function expandOutline(body: Geometry, outer: number, inner: number, options: BufferOptions = {}): Geometry {
  const expanded = outer ? body.buffer(outer, options) : body;
  if (outer === inner || body.isEmpty || (body instanceof Polygon && body.interiors.length === 0)) return expanded;
  // Node the edges at shared vertices before polygonizing. Four point-touching
  // polygons can bound a face even when none has its own interior ring.
  const edges = unionAll(body.boundary);
  const lines = (edges as { geoms?: readonly Geometry[] }).geoms ?? [edges];
  const voids = unionAll(polygonize([...lines]).geoms).difference(body);
  if (voids.isEmpty) return expanded;
  const exterior = expanded.difference(voids);
  if (!inner) return exterior;
  return exterior.union(body.buffer(inner, options).intersection(voids));
}

/**
 * The mask with a border of `pad` pixels, grown by `radius` pixels: `cv2.dilate()` with a 3x3 kernel, `radius` times,
 * which marks every pixel within that Chebyshev distance. `pad` must be larger than `radius`.
 */
function dilatePadded({ data, height, width }: RasterMask, radius: number, pad: number): RasterMask {
  const paddedHeight = height + 2 * pad;
  const paddedWidth = width + 2 * pad;
  const rows = new Uint8Array(paddedHeight * paddedWidth);
  for (let y = 0; y < height; y += 1) {
    const target = (y + pad) * paddedWidth + pad;
    let end = -radius; // First pixel that is not marked yet.
    for (let x = 0; x < width; x += 1) {
      if (data[y * width + x] === 0) continue;
      rows.fill(1, target + Math.max(end, x - radius), target + x + radius + 1);
      end = x + radius + 1;
    }
  }
  if (radius === 0) return { data: rows, height: paddedHeight, width: paddedWidth };
  // Per column, the number of further rows that the last solid pixel above still reaches; then the same upwards.
  const result = rows.slice();
  const reach = new Int32Array(paddedWidth);
  const spread = (y: number): void => {
    const start = y * paddedWidth;
    for (let x = 0; x < paddedWidth; x += 1) {
      if (rows[start + x] !== 0) reach[x] = radius;
      else if (reach[x]! > 0) {
        result[start + x] = 1;
        reach[x]! -= 1;
      }
    }
  };
  for (let y = 0; y < paddedHeight; y += 1) spread(y);
  reach.fill(0);
  for (let y = paddedHeight - 1; y >= 0; y -= 1) spread(y);
  return { data: result, height: paddedHeight, width: paddedWidth };
}

/** Background pixels that no 4-connected path of background links to the top left pixel, which must be background. */
function enclosedBackground({ data, height, width }: RasterMask): Uint8Array {
  const holes = Uint8Array.from(data, (value) => (value === 0 ? 1 : 0));
  // One entry per run of background in a row.
  const stack = [0];
  while (stack.length > 0) {
    const seed = stack.pop()!;
    if (holes[seed] === 0) continue;
    const row = Math.floor(seed / width) * width;
    let start = seed;
    while (start > row && holes[start - 1] !== 0) start -= 1;
    let stop = seed + 1;
    while (stop < row + width && holes[stop] !== 0) stop += 1;
    holes.fill(0, start, stop);
    for (const offset of [-width, width]) {
      if (row + offset < 0 || row + offset >= height * width) continue;
      for (let at = start + offset; at < stop + offset; at += 1) {
        if (holes[at] !== 0 && (at === start + offset || holes[at - 1] === 0)) stack.push(at);
      }
    }
  }
  return holes;
}

/** The mask with an empty border of `pad` pixels. */
const padMask = (mask: RasterMask, pad: number): RasterMask => dilatePadded(mask, 0, pad);

/**
 * Dilate a mask without clipping expansion at image boundaries. Returns the padded mask and the padding.
 * `innerWidthPx` is the width inside enclosed background; null means the same width.
 */
export function dilateRasterOutline(
  solid: RasterMask, outlineWidthPx: number, innerWidthPx: number | null = null,
): RasterMask & { readonly pad: number } {
  const pad = Math.max(outlineWidthPx, innerWidthPx ?? 0) + 1;
  const dilated = dilatePadded(solid, outlineWidthPx, pad);
  if (innerWidthPx === null || innerWidthPx === outlineWidthPx) return { ...dilated, pad };
  // Four-connected background matches diagonal contact between solid pixels.
  // Classify before growing so a narrow open notch stays exterior.
  const holes = enclosedBackground(padMask(solid, pad));
  if (holes.includes(1)) {
    const inner = dilatePadded(solid, innerWidthPx, pad).data;
    for (let index = 0; index < holes.length; index += 1) {
      if (holes[index] !== 0) dilated.data[index] = inner[index]!;
    }
  }
  return { ...dilated, pad };
}

/** The width in pixels, rounded half up; at least 1 for a positive width. */
export function outlinePixels(width: number, pixelScale: number): number {
  return width > 0 ? Math.max(1, Math.floor(width / pixelScale + 0.5)) : 0;
}

/** Classify the full source on its original grid, without resampling the canvas: 1 in enclosed background. */
export function rasterOutlineHoles(solid: RasterMask): Uint8Array {
  const holes = enclosedBackground(padMask(solid, 1));
  const { height, width } = solid;
  const result = new Uint8Array(height * width);
  for (let y = 0; y < height; y += 1) {
    const start = (y + 1) * (width + 2) + 1;
    result.set(holes.subarray(start, start + width), y * width);
  }
  return result;
}
