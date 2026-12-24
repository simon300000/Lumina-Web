// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/wireframe_extractor.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Compatibility mask for callers that still request a raster wire overlay. */

import type { ImageArray } from "../../../lib/types.ts";
import type { OpenCV } from "../../../wasm/opencv.ts";
import { buildDesign } from "../../cloisonne.ts";
import { CloisonneChamberError } from "../../errors.ts";

/** Sample the same closed cells and physical rim used by the exporter: 0 or 1, in the size of the image. */
export async function extractWireframeMask(
  rgb: ImageArray, pixelScale: number, wireWidthMm = 0.6, cv?: OpenCV,
): Promise<Uint8Array> {
  const { height, width } = rgb;
  const size = height * width;
  try {
    const design = await buildDesign({
      rgb, solid: { data: new Uint8Array(size).fill(1), height, width },
      stacks: { data: new Int8Array(size), height, width, channels: 1 },
      pitch: pixelScale, requestedWidth: wireWidthMm, nozzle: Math.min(0.4, wireWidthMm / 1.125),
    }, { cv });
    return design.wireMask(height, width, pixelScale).data;
  } catch (error) {
    if (error instanceof CloisonneChamberError) return new Uint8Array(size);
    throw error;
  }
}
