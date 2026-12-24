// SPDX-License-Identifier: AGPL-3.0-only
// Part of core/cloisonne.py of Lumina-Layers (Lumina Studio) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// To do: the cloisonné engine. Until it is ported, only the entry that S02 and P03 call is here, and it throws.
import type { ImageArray } from "../lib/types";
import { NotPortedError } from "./pipeline/not_ported";

/** `rasterize_cloisonne_svg()`: the SVG as RGBA, within the limits of the cloisonné geometry. */
export async function rasterizeCloisonneSvg(
  _path: string, _widthMm: number, _pixelsPerMm: number, _options: { svgBytes?: Uint8Array } = {},
): Promise<ImageArray> {
  throw new NotPortedError("Cloisonné generation from SVG files is not available yet.");
}
