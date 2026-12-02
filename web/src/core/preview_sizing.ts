// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/preview_sizing.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { pyRoundInt } from "../lib/py_builtins";

/** config.IMAGE_PREVIEW_MAX_EDGE. To do: import it once config is in main. */
const IMAGE_PREVIEW_MAX_EDGE = 1600;

/** Fits an image to the display budget and keeps its aspect ratio. */
export function previewDimensions(
  width: number,
  height: number,
  maxEdge: number | null = null,
): [width: number, height: number] {
  const limit = Math.trunc(maxEdge ?? IMAGE_PREVIEW_MAX_EDGE);
  const longest = Math.max(width, height);
  if (limit <= 0 || longest <= limit) return [Math.trunc(width), Math.trunc(height)];
  const scale = limit / longest;
  return [Math.max(1, pyRoundInt(width * scale)), Math.max(1, pyRoundInt(height * scale))];
}
