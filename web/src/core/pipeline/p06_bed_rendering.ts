// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/p06_bed_rendering.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Only draw_keychain_footprint and _draw_loop_on_canvas so far. The bed preview, its mesh and run are not
// ported yet, so P06 is not complete.

import { PrinterConfig } from "../../config/printer_config";
import { ImageDraw } from "../../lib/pillow_draw";
import { Image } from "../../lib/pillow_image";
import type { Polygon } from "../../wasm/geos";
import { keychainLoopFootprint } from "../geometry_utils";

/** config.PREVIEW_SCALE of upstream ec3df716. To do: import it once config is in main. */
const PREVIEW_SCALE = 2;

type Rgba = readonly [number, number, number, number];

/**
 * Composites a loop outline with Y pointing up over the image, without clearing what is under its hole.
 * `origin` is where (0, 0) of the outline goes, in pixels.
 */
export function drawKeychainFootprint(
  image: Image,
  footprint: Polygon,
  [x, y]: readonly [number, number],
  pixelsPerMm: number,
  color: Rgba,
): void {
  const [minX, minY, maxX, maxY] = footprint.bounds;
  const left = Math.max(0, Math.floor(x + minX * pixelsPerMm));
  const right = Math.min(image.width, Math.ceil(x + maxX * pixelsPerMm) + 1);
  const top = Math.max(0, Math.floor(y - maxY * pixelsPerMm));
  const bottom = Math.min(image.height, Math.ceil(y - minY * pixelsPerMm) + 1);
  if (left >= right || top >= bottom) return;

  const pixels = (ring: Float64Array): [number, number][] => {
    const points: [number, number][] = [];
    for (let i = 0; i < ring.length; i += 2) {
      points.push([x + ring[i] * pixelsPerMm - left, y - ring[i + 1] * pixelsPerMm - top]);
    }
    return points;
  };
  const alpha = Image.new("L", right - left, bottom - top);
  const draw = new ImageDraw(alpha);
  const [exterior, ...holes] = footprint.rings;
  draw.polygon(pixels(exterior), color[3]);
  for (const hole of holes) draw.polygon(pixels(hole), 0);
  const overlay = Image.new("RGBA", alpha.width, alpha.height, [...color]);
  overlay.putAlpha(alpha);
  image.alphaCompositeInPlace(overlay, left, top);
}

/**
 * Draws a loop marker on the bed canvas. `loopPos` is in pixels of the original image. Returns the canvas.
 */
export function drawLoopOnCanvas(
  image: Image,
  loopPos: readonly [number, number],
  loopWidth: number,
  loopLength: number,
  loopHole: number,
  loopAngle: number,
  margin: number,
  ppm: number | null = null,
  imgOffset: readonly [number, number] | null = null,
  mmPerPx: number | null = null,
): Image {
  const scale = ppm ?? PREVIEW_SCALE / PrinterConfig.NOZZLE_WIDTH;
  const [offsetX, offsetY] = imgOffset ?? [margin, 0];
  const mm = mmPerPx ?? PrinterConfig.NOZZLE_WIDTH;
  const origin = [offsetX + loopPos[0] * mm * scale, offsetY + loopPos[1] * mm * scale] as const;
  const footprint = keychainLoopFootprint(loopWidth, loopLength, loopHole, 0, 0, loopAngle);
  drawKeychainFootprint(image, footprint, origin, scale, [220, 60, 60, 200]);
  return image;
}
