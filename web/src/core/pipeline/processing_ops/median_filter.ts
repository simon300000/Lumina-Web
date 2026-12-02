// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/median_filter.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { getLogger } from "../../../api/structured_logging";
import type { ImageArray } from "../../../lib/types";
import type { OpenCV } from "../../../wasm/opencv";

const log = getLogger("core.pipeline.processing_ops.median_filter");

/** Removes salt-and-pepper noise. 0 disables the filter and returns `rgb` itself; even sizes are raised by 1. */
export function applyMedianFilter(cv: OpenCV, rgb: ImageArray, kernelSize: number): ImageArray {
  const started = performance.now();
  let result = rgb;
  if (kernelSize > 0) {
    const size = kernelSize % 2 === 1 ? kernelSize : kernelSize + 1;
    log.debug(`Applying median blur (kernel=${size})...`);
    result = cv.medianBlur(rgb, size);
  } else {
    log.debug("Median blur disabled (kernel=0)");
  }
  log.debug(`⏱️ Median blur: ${((performance.now() - started) / 1000).toFixed(2)}s`);
  return result;
}
