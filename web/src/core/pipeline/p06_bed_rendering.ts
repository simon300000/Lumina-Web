// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/p06_bed_rendering.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Not ported yet: compute_bed_model_rect (no caller found in core/ or api/) and _create_bed_mesh, which needs
// trimesh.

import { getLogger } from "../../api/structured_logging";
import { PrinterConfig } from "../../config/printer_config";
import { KeyError } from "../../engine/errors";
import { ImageDraw } from "../../lib/pillow_draw";
import { Image } from "../../lib/pillow_image";
import type { ImageArray } from "../../lib/types";
import { initGeos, type Polygon } from "../../wasm/geos";
import { INTER_NEAREST, loadOpenCV, type OpenCV } from "../../wasm/opencv";
import { keychainLoopFootprint } from "../geometry_utils";
import { previewDimensions } from "../preview_sizing";
import { toImage } from "./pipeline_context";

const log = getLogger("core.pipeline.p06_bed_rendering");
let cv: OpenCV | undefined;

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

/**
 * The display image: the RGBA preview reduced to the preview size limit with NEAREST, with a loop marker if
 * one is enabled. A 1x1 transparent image without a preview. Upstream dropped the bed canvas and rulers.
 */
export async function renderPreview(
  previewRgba: ImageArray | null,
  loopPos: readonly [number, number] | null,
  loopWidth: number,
  loopLength: number,
  loopHole: number,
  loopAngle: number,
  loopEnabled: boolean,
  targetWidthMm: number | null = null,
): Promise<ImageArray> {
  if (previewRgba === null) return { data: new Uint8Array(4), height: 1, width: 1, channels: 4 };
  const { height: h, width: w } = previewRgba;
  const modelWidthMm = targetWidthMm !== null && targetWidthMm > 0 && w > 0 ? targetWidthMm : w * PrinterConfig.NOZZLE_WIDTH;
  const [displayW, displayH] = previewDimensions(w, h);
  let display = previewRgba;
  if (displayW !== w || displayH !== h) {
    cv ??= await loadOpenCV();
    display = cv.resize(previewRgba, [displayW, displayH], INTER_NEAREST);
  }
  const image = Image.fromArray({ ...display, data: display.data.slice() });
  if (loopEnabled && loopPos !== null && w > 0 && modelWidthMm > 0) {
    await initGeos();
    const mmPerPx = modelWidthMm / displayW;
    drawLoopOnCanvas(
      image, [(loopPos[0] * displayW) / w, (loopPos[1] * displayH) / h], loopWidth, loopLength, loopHole, loopAngle,
      0, 1.0 / mmPerPx, [0, 0], mmPerPx,
    );
  }
  return image.toUint8Array();
}

/** P06: the display image and the status message of the preview. */
export async function run(ctx: Record<string, any>): Promise<Record<string, any>> {
  const started = performance.now();
  for (const key of ["preview_rgba", "cache", "color_conf", "target_width_mm"]) {
    if (!(key in ctx)) throw new KeyError(key);
  }
  const previewRgba = ctx.preview_rgba === null ? null : toImage(ctx.preview_rgba);
  const display = await renderPreview(previewRgba, null, 0, 0, 0, 0, false, ctx.target_width_mm);
  const cache = ctx.cache;
  const targetW = cache.target_w ?? 0;
  const targetH = cache.target_h ?? 0;
  const colors = (cache.color_palette ?? []).length;
  ctx.display_image = display;
  ctx.status_msg = `[OK] Preview (${targetW}x${targetH}px, ${colors} colors) | Click image to place loop`;
  const elapsed = (performance.now() - started) / 1000;
  ctx._preview_timings ??= {};
  ctx._preview_timings.p06_s = elapsed;
  log.debug(`bed_rendering done: ${elapsed.toFixed(3)}s`, {
    event: "p06_bed_rendering_done", duration_ms: Math.round(elapsed * 1e6) / 1000,
    width: targetW, height: targetH, count: colors,
  });
  return ctx;
}
