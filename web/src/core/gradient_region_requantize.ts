// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/gradient_region_requantize.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Re-quantise the pixels of selected gradient regions from the original source image: a local K-Means of each
// region, then the material solver cache's colour for each local colour.
import { REGION_ID_ENCODING_MULTIPLIER } from "./gradient_group_analyzer";
import type { MaterialSolverCache } from "./material_cache";
import type { MaterialParams } from "./material_color_solver";
import type { NdArray } from "./ndarray";
import { quantizeColors } from "./pipeline/processing_ops/kmeans_quantizer";
import { PyTypeError, ValueError } from "../engine/errors";
import type { OpenCV } from "../wasm/opencv";

export const MIN_LOCAL_QUANTIZE_COLORS = 12;
export const MAX_LOCAL_QUANTIZE_COLORS = 256;

function validateLocalQuantizeColors(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new PyTypeError(`local_quantize_colors must be int, got ${typeof value === "number" ? "float" : typeof value}`);
  }
  if (value < MIN_LOCAL_QUANTIZE_COLORS || value > MAX_LOCAL_QUANTIZE_COLORS) {
    throw new ValueError(
      `local_quantize_colors must be in [${MIN_LOCAL_QUANTIZE_COLORS}, ${MAX_LOCAL_QUANTIZE_COLORS}], got ${value}`,
    );
  }
  return value;
}

const shapeText = (shape: readonly number[]) => `(${shape.join(", ")}${shape.length === 1 ? "," : ""})`;

/**
 * requantize_gradient_regions: the new matched RGB (H, W, 3) and the number of pixels that changed. Pixels outside
 * the targets keep their colour.
 */
export async function requantizeGradientRegions(
  cv: OpenCV,
  {
    matchedRgb, originalSourceRgb, regionIdMap, targets, materials, materialSolverCache, localQuantizeColors,
  }: {
    matchedRgb: NdArray; originalSourceRgb: NdArray; regionIdMap: NdArray; targets: readonly (readonly [number, number])[];
    materials: readonly MaterialParams[]; materialSolverCache: MaterialSolverCache; localQuantizeColors: number;
  },
): Promise<[NdArray<"uint8">, number]> {
  const colors = validateLocalQuantizeColors(localQuantizeColors);
  if (!targets.length) throw new ValueError("targets must contain at least one (group, region) pair");
  if (matchedRgb.shape.length !== 3 || matchedRgb.shape[2] !== 3) {
    throw new ValueError(`matched_rgb must have shape (H, W, 3); got ${shapeText(matchedRgb.shape)}`);
  }
  const [h, w] = matchedRgb.shape as [number, number];
  if (originalSourceRgb.shape[0] !== h || originalSourceRgb.shape[1] !== w || originalSourceRgb.shape.at(-1) !== 3) {
    throw new ValueError(
      `original_source_rgb shape ${shapeText(originalSourceRgb.shape)} must match matched_rgb at (H, W, 3) = (${h}, ${w}, 3)`,
    );
  }
  if (regionIdMap.shape.length !== 2 || regionIdMap.shape[0] !== h || regionIdMap.shape[1] !== w) {
    throw new ValueError(`region_id_map shape ${shapeText(regionIdMap.shape)} must match matched_rgb (H, W) = (${h}, ${w})`);
  }
  if (matchedRgb.dtype !== "uint8" || originalSourceRgb.dtype !== "uint8") {
    throw new PyTypeError("matched_rgb and original_source_rgb must be uint8");
  }
  const seen = new Set<string>();
  const unique: [number, number][] = [];
  for (const [g, r] of targets) {
    const key = `${Math.trunc(g)},${Math.trunc(r)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push([Math.trunc(g), Math.trunc(r)]);
  }
  const matched = matchedRgb.data as Uint8Array;
  const original = originalSourceRgb.data as Uint8Array;
  const out = matched.slice();
  for (const [group, region] of unique) {
    if (group < 1 || region < 1) {
      throw new ValueError(`group_index and region_index must be >= 1, got group=${group}, region=${region}`);
    }
    const encoded = (group * REGION_ID_ENCODING_MULTIPLIER + region) >>> 0;
    const pixels: number[] = [];
    for (let p = 0; p < h * w; p++) if (Number(regionIdMap.data[p]) >>> 0 === encoded) pixels.push(p);
    if (!pixels.length) continue;
    const patch = new Uint8Array(pixels.length * 3);
    pixels.forEach((p, i) => patch.set(original.subarray(3 * p, 3 * p + 3), 3 * i));
    const quantised = quantizeColors(cv, { data: patch, height: pixels.length, width: 1, channels: 3 }, colors).data as Uint8Array;
    // np.unique(axis=0, return_inverse=True): sorted rows and the index of each pixel's row
    const codes = Array.from({ length: pixels.length }, (_, i) =>
      (quantised[3 * i]! << 16) | (quantised[3 * i + 1]! << 8) | quantised[3 * i + 2]!);
    const sorted = [...new Set(codes)].sort((a, b) => a - b);
    const index = new Map(sorted.map((code, i) => [code, i]));
    const uniqueColours = new Uint8Array(sorted.length * 3);
    sorted.forEach((code, i) => uniqueColours.set([code >> 16, (code >> 8) & 0xff, code & 0xff], 3 * i));
    const [matchedUnique] = await materialSolverCache.lookup(cv, { data: uniqueColours, shape: [sorted.length, 3] }, materials);
    pixels.forEach((p, i) => {
      const at = 3 * index.get(codes[i]!)!;
      out.set(matchedUnique.subarray(at, at + 3), 3 * p);
    });
  }
  let rewritten = 0;
  for (let p = 0; p < h * w; p++) {
    if (out[3 * p] !== matched[3 * p] || out[3 * p + 1] !== matched[3 * p + 1] || out[3 * p + 2] !== matched[3 * p + 2]) rewritten++;
  }
  return [{ dtype: "uint8", shape: [h, w, 3], data: out }, rewritten];
}
