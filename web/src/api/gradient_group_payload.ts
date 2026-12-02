// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/gradient_group_payload.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// core/gradient_group_analyzer.py is not ported yet. Until it is, the analysis raises NotImplementedError,
// which is a RuntimeError: both callers treat that as a non-fatal analysis failure, as the original does.
import type { NdArray } from "../core/ndarray";
import { NotImplementedError } from "../engine/errors";

/** Compute gradient groups and the matching per-pixel uint32 region id map. */
export async function computeGradientGroupPayload(
  cacheData: Record<string, unknown> | null,
): Promise<[Record<string, unknown>[], NdArray<"uint32">] | null> {
  if (cacheData === null) return null;
  const matchedRgb = cacheData.matched_rgb ?? null;
  const quantizedImage = cacheData.quantized_image ?? null;
  const maskSolid = cacheData.mask_solid ?? null;
  if (matchedRgb === null || quantizedImage === null || maskSolid === null) return null;
  throw new NotImplementedError("core/gradient_group_analyzer.py is not ported yet");
}
