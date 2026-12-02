// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/gradient_group_payload.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import {
  GradientGroupAnalysisParams, analyzeGradientGroupsWithRegionIdMap, gradientGroupsToJson,
} from "../core/gradient_group_analyzer";
import { type NdArray, isNdArray } from "../core/ndarray";
import { ValueError } from "../engine/errors";
import type { ImageArray } from "../lib/types";

/**
 * `np.asarray(value, dtype=np.uint8 | bool)` of a cache image, as the analyzer's (height, width, channels) view.
 * Cache values are NumPy arrays (NdArray) or, in the pipeline, ImageArray.
 */
function asImage(value: unknown, name: string, bool: boolean): ImageArray {
  let data: ArrayLike<number | bigint>;
  let height: number;
  let width: number;
  let channels: number;
  if (isNdArray(value)) {
    [height, width, channels = 1] = value.shape;
    data = value.data as ArrayLike<number | bigint>;
  } else if (value !== null && typeof value === "object" && ArrayBuffer.isView((value as ImageArray).data)) {
    ({ height, width, channels } = value as ImageArray);
    data = (value as ImageArray).data as ArrayLike<number | bigint>;
  } else {
    throw new ValueError(`${name} is not an array`);
  }
  if (data instanceof Uint8Array && !bool) return { data, height, width, channels };
  const out = new Uint8Array(data.length);
  for (let index = 0; index < data.length; index++) {
    const item = Number(data[index]);
    // astype(bool) is "not zero"; astype(uint8) wraps like C.
    out[index] = bool ? (item !== 0 ? 1 : 0) : item & 0xff;
  }
  return { data: out, height, width, channels };
}

/** Compute gradient groups and the matching per-pixel uint32 region id map. */
export async function computeGradientGroupPayload(
  cacheData: Record<string, unknown> | null,
): Promise<[Record<string, unknown>[], NdArray<"uint32">] | null> {
  if (cacheData === null) return null;
  const matchedRgb = cacheData.matched_rgb ?? null;
  const quantizedImage = cacheData.quantized_image ?? null;
  const maskSolid = cacheData.mask_solid ?? null;
  if (matchedRgb === null || quantizedImage === null || maskSolid === null) return null;

  const matched = asImage(matchedRgb, "matched_rgb", false);
  const analysis = await analyzeGradientGroupsWithRegionIdMap({
    matchedRgb: matched,
    quantizedRgb: asImage(quantizedImage, "quantized_image", false),
    maskSolid: asImage(maskSolid, "mask_solid", true),
    params: new GradientGroupAnalysisParams(),
  });
  const payload = gradientGroupsToJson(analysis.groups);
  const regionIdMap = { dtype: "uint32", shape: [matched.height, matched.width], data: analysis.regionIdMap };
  return [payload, regionIdMap as NdArray<"uint32">];
}
