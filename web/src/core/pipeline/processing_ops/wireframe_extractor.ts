// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/wireframe_extractor.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Cloisonné wireframe mask extraction using Canny edge detection and dilation. */

import { getLogger } from "../../../api/structured_logging.ts";
import { rint } from "../../../lib/np_round.ts";
import type { ImageArray } from "../../../lib/types.ts";
import {
  COLOR_RGB2GRAY, MORPH_ELLIPSE, type OpenCV, THRESH_BINARY, THRESH_OTSU, loadOpenCV,
} from "../../../wasm/opencv.ts";

const log = getLogger("core.pipeline.processing_ops.wireframe_extractor");

/**
 * Mark the pixels that should become raised wire (0 or 1, in the size of the colour-matched image). The
 * dilation kernel makes the wire physically printable.
 */
export async function extractWireframeMask(
  rgb: ImageArray, pixelScale: number, wireWidthMm = 0.6, cv?: OpenCV,
): Promise<Uint8Array> {
  const start = performance.now();
  cv ??= await loadOpenCV();

  // Greyscale + light blur to suppress quantisation noise
  const gray = cv.GaussianBlur(cv.cvtColor(rgb, COLOR_RGB2GRAY), [3, 3], 0);

  // Adaptive Canny thresholds (Otsu-based)
  const [otsuThreshold] = cv.threshold(gray, 0, 255, THRESH_BINARY + THRESH_OTSU);
  const low = Math.max(10, Math.trunc(otsuThreshold * 0.4));
  const high = Math.max(30, Math.trunc(otsuThreshold * 0.8));
  const edges = cv.Canny(gray, low, high);

  // Dilate to physical wire width. The kernel size must be odd.
  let wirePx = Math.max(1, rint(wireWidthMm / pixelScale));
  if (wirePx % 2 === 0) wirePx += 1;
  const dilated = cv.dilate(edges, cv.getStructuringElement(MORPH_ELLIPSE, [wirePx, wirePx]));
  const mask = (dilated as ImageArray).data.map((value) => (value > 0 ? 1 : 0));

  const durationMs = performance.now() - start;
  const wirePixels = mask.reduce((total, value) => total + value, 0);
  log.debug(
    `Wireframe extracted: Canny(${low},${high}), dilate ${wirePx}px (${wireWidthMm}mm), ${wirePixels} wire pixels, ` +
      `${(durationMs / 1000).toFixed(2)}s`,
    {
      event: "cloisonne_wireframe_extracted",
      duration_ms: Math.round(durationMs * 1000) / 1000,
      low_threshold: low,
      high_threshold: high,
      wire_width_px: wirePx,
      wire_width_mm: wireWidthMm,
      count: wirePixels,
    },
  );
  return mask;
}
