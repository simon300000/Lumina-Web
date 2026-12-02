// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/bilateral_filter.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { getLogger } from "../../../api/structured_logging";
import type { ImageArray } from "../../../lib/types";
import type { OpenCV } from "../../../wasm/opencv";

const log = getLogger("core.pipeline.processing_ops.bilateral_filter");

/** Edge-preserving smoothing. `sigma` is used for color and space; 0 disables the filter. */
export function applyBilateralFilter(cv: OpenCV, rgb: ImageArray, sigma: number, d = 9): ImageArray {
  const started = performance.now();
  let result: ImageArray;
  if (sigma > 0) {
    log.debug(`Applying bilateral filter (sigma=${sigma})...`);
    result = cv.bilateralFilter(rgb, d, sigma, sigma);
  } else {
    log.debug("Bilateral filter disabled (sigma=0)");
    result = { ...rgb, data: rgb.data.slice() };
  }
  log.debug(`⏱️ Bilateral filter: ${((performance.now() - started) / 1000).toFixed(2)}s`);
  return result;
}
