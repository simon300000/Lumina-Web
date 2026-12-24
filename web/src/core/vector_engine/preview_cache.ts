// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (VectorProcessor.build_preview_cache) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Rasterises a vector analysis into the preview-cache arrays. Arrays are NumPy-like { dtype, shape, data } in C
// order, like the arrays of LuminaImageProcessor. Membership masks (mask_solid, material_matrix, ...) use the
// pixel centres of a 4x supersampled fill; preview_rgba is filled at 2x and box-filtered with INTER_AREA.

import { rint } from "../../lib/np_round.ts";
import type { NpyArray } from "../../lib/npy.ts";
import { type Geometry, type MaybeGeometry, MultiPolygon, Polygon } from "../../wasm/geos.ts";
import { INTER_AREA, type OpenCV } from "../../wasm/opencv.ts";
import { resolveStructurePlan } from "../vector_structure.ts";
import { type Rgb, type SignedDtype, type VectorAnalysis, materialMatrixDtypeForVectorAnalysis } from "./analysis.ts";

/** `_MASK_SUPERSAMPLE`; also the maskSupersample of edit projections, so that they see the pixels of the cache. */
export const MASK_SUPERSAMPLE = 4;

type IntArray = Int8Array | Int16Array | Int32Array | BigInt64Array;
const SIGNED: Record<SignedDtype, new (n: number) => IntArray> = {
  int8: Int8Array, int16: Int16Array, int32: Int32Array, int64: BigInt64Array,
};

export interface PreviewCache {
  target_w: number;
  target_h: number;
  target_width_mm: number;
  pixel_scale: number;
  matched_rgb: NpyArray;
  original_matched_rgb: NpyArray;
  height_identity_rgb: NpyArray;
  quantized_image: NpyArray;
  mask_solid: NpyArray;
  backing_mask: NpyArray;
  material_matrix: NpyArray;
  original_material_matrix: NpyArray;
  preview_rgba: NpyArray;
}

/** A local mask: rows y0..y1, columns x0..x1, and one 0/1 byte per pixel. */
interface LocalMask {
  y0: number; y1: number; x0: number; x1: number;
  local: Uint8Array;
}

const uint8 = (shape: number[], fill = 0): NpyArray => {
  const data = new Uint8Array(shape.reduce((a, b) => a * b, 1));
  if (fill) data.fill(fill);
  return { dtype: "uint8", shape, data } as NpyArray;
};

function polygonsOf(geometry: MaybeGeometry): Polygon[] {
  if (geometry === null || geometry.isEmpty) return [];
  if (geometry instanceof Polygon) return [geometry];
  if (geometry instanceof MultiPolygon) return [...geometry.geoms];
  return [];
}

/** `.astype(np.int32)` of a float: truncation toward zero (C), within int32. */
const toInt32 = (value: number): number => {
  if (Number.isNaN(value)) return -2147483648;
  const t = Math.trunc(value);
  return t > 2147483647 || t < -2147483648 ? -2147483648 : t;
};

/** `_coords_to_pts`: ring coordinates times `scale`, truncated to int32; null for fewer than 3 points. */
function ringPoints(ring: Float64Array, scale: number, map: (v: number) => number = (v) => v): Int32Array | null {
  if (ring.length / 2 < 3) return null;
  const out = new Int32Array(ring.length);
  for (let i = 0; i < ring.length; i += 1) out[i] = map(ring[i]! * scale);
  return out;
}

function anyMask(mask: LocalMask | null): mask is LocalMask {
  return mask !== null && mask.local.some((v) => v !== 0);
}

/** `_polygon_mask_plain`: int-truncated fill at one resolution, as a local mask. */
function polygonMaskPlain(cv: OpenCV, polygon: Polygon, height: number, width: number, scale: number): LocalMask | null {
  const exterior = ringPoints(polygon.rings[0]!, scale, toInt32);
  if (exterior === null) return null;
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < exterior.length; i += 2) {
    minX = Math.min(minX, exterior[i]!); maxX = Math.max(maxX, exterior[i]!);
    minY = Math.min(minY, exterior[i + 1]!); maxY = Math.max(maxY, exterior[i + 1]!);
  }
  const x0 = Math.max(0, minX);
  const y0 = Math.max(0, minY);
  const x1 = Math.min(width, maxX + 1);
  const y1 = Math.min(height, maxY + 1);
  if (x1 <= x0 || y1 <= y0) return null;
  const region = { data: new Uint8Array((y1 - y0) * (x1 - x0)), height: y1 - y0, width: x1 - x0, channels: 1 };
  const shift = (points: Int32Array) => points.map((v, i) => v - (i % 2 === 0 ? x0 : y0));
  cv.fillPoly(region, [shift(exterior)], 255);
  for (const ring of polygon.rings.slice(1)) {
    const hole = ringPoints(ring, scale, toInt32);
    if (hole !== null) cv.fillPoly(region, [shift(hole)], 0);
  }
  const local = region.data.map((v) => (v ? 1 : 0));
  const mask = { y0, y1, x0, x1, local };
  return anyMask(mask) ? mask : null;
}

/** `_polygon_mask`: membership by the centre sub-cell of a 4x supersampled fill, in the polygon's bounding box. */
function polygonMask(cv: OpenCV, polygon: Polygon, height: number, width: number, scale: number): LocalMask | null {
  const ring = polygon.rings[0]!;
  if (ring.length / 2 < 3) return null;
  const ss = MASK_SUPERSAMPLE;
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < ring.length; i += 2) {
    const [x, y] = [ring[i]! * scale, ring[i + 1]! * scale];
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const x0 = Math.max(0, Math.floor(minX) - 1);
  const y0 = Math.max(0, Math.floor(minY) - 1);
  const x1 = Math.min(width, Math.ceil(maxX) + 1);
  const y1 = Math.min(height, Math.ceil(maxY) + 1);
  if (x1 <= x0 || y1 <= y0) return null;
  const [bw, bh] = [x1 - x0, y1 - y0];
  const sub = { data: new Uint8Array(bh * ss * bw * ss), height: bh * ss, width: bw * ss, channels: 1 };
  // (coords * scale - origin) * ss, rounded half to even, as np.round.
  const subPoints = (coords: Float64Array): Int32Array | null => {
    if (coords.length / 2 < 3) return null;
    const out = new Int32Array(coords.length);
    for (let i = 0; i < coords.length; i += 1) {
      out[i] = toInt32(rint((coords[i]! * scale - (i % 2 === 0 ? x0 : y0)) * ss));
    }
    return out;
  };
  const exterior = subPoints(ring);
  if (exterior === null) return null;
  cv.fillPoly(sub, [exterior], 255);
  for (const hole of polygon.rings.slice(1)) {
    const points = subPoints(hole);
    if (points !== null) cv.fillPoly(sub, [points], 0);
  }
  const off = Math.floor(ss / 2);
  const local = new Uint8Array(bh * bw);
  for (let y = 0; y < bh; y += 1) {
    for (let x = 0; x < bw; x += 1) local[y * bw + x] = sub.data[(y * ss + off) * sub.width + x * ss + off] ? 1 : 0;
  }
  const mask = { y0, y1, x0, x1, local };
  return anyMask(mask) ? mask : null;
}

/** `_assign_local_mask` for an (H, W, C) array: every masked pixel gets `values` (C values). */
function assignMask(target: NpyArray, width: number, channels: number, mask: LocalMask, values: ArrayLike<number | bigint>): void {
  const data = target.data as unknown as { [i: number]: number | bigint };
  const bw = mask.x1 - mask.x0;
  for (let y = mask.y0; y < mask.y1; y += 1) {
    for (let x = mask.x0; x < mask.x1; x += 1) {
      if (!mask.local[(y - mask.y0) * bw + (x - mask.x0)]) continue;
      const base = (y * width + x) * channels;
      for (let c = 0; c < channels; c += 1) data[base + c] = values[c]!;
    }
  }
}

/** `a or b or c` for colours (lists or tuples, which are truthy when not empty). */
const firstColor = (...values: unknown[]): Rgb => {
  for (const value of values) if (Array.isArray(value) && value.length) return value as Rgb;
  return [0, 0, 0];
};

/** np.array(color, dtype=np.uint8): integers keep their low 8 bits. */
const asUint8Color = (color: readonly number[]): number[] => color.map((v) => Math.trunc(v) & 255);

const sameData = (a: NpyArray, b: NpyArray): boolean => {
  const [x, y] = [a.data as ArrayLike<unknown>, b.data as ArrayLike<unknown>];
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return false;
  return true;
};

/** `VectorProcessor.build_preview_cache(analysis, pixels_per_mm, max_width_px, supersample_preview)` */
export function buildPreviewCache(
  cv: OpenCV, analysis: VectorAnalysis, pixelsPerMm = 10.0, maxWidthPx = 1600, supersamplePreview = 2,
): PreviewCache {
  const [, , realW, realH] = analysis.bbox;
  const sf = analysis.scale_factor;
  const wMm = realW * sf;
  const hMm = realH * sf;
  let ppm = pixelsPerMm;
  let wPx = Math.max(1, rint(wMm * ppm));
  let hPx = Math.max(1, rint(hMm * ppm));
  if (wPx > maxWidthPx) {
    const ratio = maxWidthPx / wPx;
    wPx = maxWidthPx;
    hPx = Math.max(1, rint(hPx * ratio));
    ppm = wPx / wMm;
  }
  const coordScale = sf * ppm;
  const layers = analysis.num_layers;

  let matchedRgb = uint8([hPx, wPx, 3], 255);
  const heightIdentityRgb = uint8([hPx, wPx, 3], 255);
  const quantizedImage = uint8([hPx, wPx, 3], 255);
  const maskSolid = { dtype: "bool", shape: [hPx, wPx], data: new Uint8Array(hPx * wPx) } as NpyArray;
  const dtype = materialMatrixDtypeForVectorAnalysis(analysis);
  const newMatrix = (): NpyArray => {
    const data = new SIGNED[dtype](hPx * wPx * layers);
    if (data instanceof BigInt64Array) data.fill(-1n);
    else data.fill(-1);
    return { dtype, shape: [hPx, wPx, layers], data } as NpyArray;
  };
  let materialMatrix = newMatrix();
  const originalMaterialMatrix = newMatrix();

  const ss = Math.max(1, Math.trunc(supersamplePreview));
  const [ssH, ssW] = [hPx * ss, wPx * ss];
  const ssCoordScale = coordScale * ss;
  const previewSs = ss > 1 ? uint8([ssH, ssW, 4]) : null;

  const structure = resolveStructurePlan(analysis);
  const backingGeometry = structure.inUnits(structure.body, sf) as Geometry;
  const backingMask = { dtype: "bool", shape: [hPx, wPx], data: new Uint8Array(hPx * wPx) } as NpyArray;
  for (const polygon of polygonsOf(backingGeometry)) {
    const mask = polygonMask(cv, polygon, hPx, wPx, coordScale);
    if (anyMask(mask)) assignMask(backingMask, wPx, 1, mask, [1]);
  }

  const toDtype = (v: number) => (dtype === "int64" ? BigInt(v) : v);
  for (const shape of analysis.matched_shapes) {
    const geometry = shape.geometry ?? null;
    if (geometry === null || geometry.isEmpty) continue;
    const matchedColor = asUint8Color(firstColor(shape.matched_rgb, shape.color));
    const sourceColor = asUint8Color(firstColor(shape.color, shape.matched_rgb));
    const heightColor = asUint8Color(firstColor(shape.height_identity_rgb, shape.matched_rgb, shape.color));
    const recipe = shape.recipe?.length ? shape.recipe : [];
    const recipeFull = Array.from({ length: layers }, (_, i) => toDtype(i < recipe.length ? Math.trunc(recipe[i]!) : -1));
    const original = shape.original_recipe?.length ? shape.original_recipe : recipe;
    const originalFull = Array.from({ length: layers }, (_, i) =>
      toDtype(i < original.length ? Math.trunc(original[i]!) : -1));

    for (const polygon of polygonsOf(geometry)) {
      if (polygon.isEmpty) continue;
      const mask = polygonMask(cv, polygon, hPx, wPx, coordScale);
      if (!anyMask(mask)) continue;
      assignMask(matchedRgb, wPx, 3, mask, matchedColor);
      assignMask(heightIdentityRgb, wPx, 3, mask, heightColor);
      assignMask(quantizedImage, wPx, 3, mask, sourceColor);
      assignMask(maskSolid, wPx, 1, mask, [1]);
      assignMask(materialMatrix, wPx, layers, mask, recipeFull);
      assignMask(originalMaterialMatrix, wPx, layers, mask, originalFull);
      if (previewSs !== null) {
        const ssMask = polygonMaskPlain(cv, polygon, ssH, ssW, ssCoordScale);
        if (anyMask(ssMask)) assignMask(previewSs, ssW, 4, ssMask, [...matchedColor, 255]);
      }
    }
  }

  let previewRgba: NpyArray;
  const solid = maskSolid.data as Uint8Array;
  const rgb = matchedRgb.data as Uint8Array;
  if (previewSs !== null) {
    const resized = cv.resize({ data: previewSs.data as Uint8Array, height: ssH, width: ssW, channels: 4 }, [wPx, hPx], INTER_AREA);
    previewRgba = { dtype: "uint8", shape: [hPx, wPx, 4], data: resized.data } as NpyArray;
    // Seams between shapes and the borders of carved holes come out half transparent: solid pixels are opaque.
    const out = resized.data as Uint8Array;
    for (let i = 0; i < solid.length; i += 1) {
      if (solid[i] && out[4 * i + 3]! < 255) {
        out.set(rgb.subarray(3 * i, 3 * i + 3), 4 * i);
        out[4 * i + 3] = 255;
      }
    }
  } else {
    previewRgba = uint8([hPx, wPx, 4]);
    const out = previewRgba.data as Uint8Array;
    for (let i = 0; i < solid.length; i += 1) {
      if (!solid[i]) continue;
      out.set(rgb.subarray(3 * i, 3 * i + 3), 4 * i);
      out[4 * i + 3] = 255;
    }
  }

  // Keep one object for unchanged snapshots, as upstream (its artifact writer deduplicates by identity).
  if (sameData(matchedRgb, heightIdentityRgb)) matchedRgb = heightIdentityRgb;
  if (sameData(materialMatrix, originalMaterialMatrix)) materialMatrix = originalMaterialMatrix;

  const anyBacking = (backingMask.data as Uint8Array).some((v) => v !== 0);
  return {
    target_w: wPx,
    target_h: hPx,
    target_width_mm: wMm,
    pixel_scale: wPx > 0 ? wMm / wPx : 0.0,
    matched_rgb: matchedRgb,
    original_matched_rgb: heightIdentityRgb,
    height_identity_rgb: heightIdentityRgb,
    quantized_image: quantizedImage,
    mask_solid: maskSolid,
    backing_mask: anyBacking ? backingMask
      : { dtype: "bool", shape: [hPx, wPx], data: new Uint8Array(solid) } as NpyArray,
    material_matrix: materialMatrix,
    original_material_matrix: originalMaterialMatrix,
    preview_rgba: previewRgba,
  };
}
