// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/p06_bed_rendering.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// createBedMesh needs `await initEarcut()` first.

import { getLogger } from "../../api/structured_logging";
import { BedManager, PREVIEW_SCALE } from "../../config/bed_manager";
import { PrinterConfig } from "../../config/printer_config";
import { KeyError } from "../../engine/errors";
import { ImageDraw } from "../../lib/pillow_draw";
import { Image } from "../../lib/pillow_image";
import { linspace } from "../../lib/np_math";
import { SimpleMaterial, TextureVisuals, Trimesh } from "../../lib/trimesh";
import type { ImageArray } from "../../lib/types";
import { triangulateFloat64 } from "../../wasm/earcut";
import { initGeos, type Polygon } from "../../wasm/geos";
import { INTER_NEAREST, loadOpenCV, type OpenCV } from "../../wasm/opencv";
import { keychainLoopFootprint } from "../geometry_utils";
import { previewDimensions } from "../preview_sizing";
import { toImage } from "./pipeline_context";

const log = getLogger("core.pipeline.p06_bed_rendering");
let cv: OpenCV | undefined;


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

export interface BedModelRect {
  bed_total_w: number;
  bed_total_h: number;
  model_x: number;
  model_y: number;
  model_w: number;
  model_h: number;
}

const floorDiv = (a: number, b: number): number => Math.floor(a / b);

/**
 * compute_bed_model_rect: the model's pixel box in a bed canvas, as render_preview placed it, so that the
 * frontend can map raw-image pixels to bed-canvas pixels.
 */
export function computeBedModelRect(
  rawH: number,
  rawW: number,
  targetWidthMm: number | null = null,
  bedLabel: string | null = null,
): BedModelRect {
  const [bedWMm, bedHMm] = BedManager.getBedSize(bedLabel ?? BedManager.DEFAULT_BED);
  const ppm = BedManager.computeScale(bedWMm, bedHMm);
  const canvasW = Math.trunc(bedWMm * ppm);
  const canvasH = Math.trunc(bedHMm * ppm);
  const margin = Math.trunc((30 * ppm) / 3);
  let modelWMm: number;
  let modelHMm: number;
  if (targetWidthMm !== null && targetWidthMm > 0) {
    modelWMm = targetWidthMm;
    modelHMm = (targetWidthMm * rawH) / rawW;
  } else {
    modelWMm = rawW * PrinterConfig.NOZZLE_WIDTH;
    modelHMm = rawH * PrinterConfig.NOZZLE_WIDTH;
  }
  const newW = Math.max(1, Math.trunc(modelWMm * ppm));
  const newH = Math.max(1, Math.trunc(modelHMm * ppm));
  return {
    bed_total_w: canvasW + margin,
    bed_total_h: canvasH + margin,
    model_x: margin + floorDiv(canvasW - newW, 2),
    model_y: floorDiv(canvasH - newH, 2),
    model_w: newW,
    model_h: newH,
  };
}

/**
 * _create_bed_mesh: a rounded-corner bed (Z = 0, in mm) with a UV-mapped grid texture (4 pixels per mm).
 * Returns null on error, as upstream does (for example a bed too small for its rounded border).
 */
export function createBedMesh(bedWMm: number, bedHMm: number, isDark = true): Trimesh | null {
  try {
    const texScale = 4;
    const texW = Math.trunc(bedWMm * texScale);
    const texH = Math.trunc(bedHMm * texScale);
    const cornerR = Math.trunc(8 * texScale);
    const margin = Math.max(2, floorDiv(cornerR, 4));
    // Corner radius in world mm (matches the texture margin and radius).
    const rMm = margin / texScale + cornerR / texScale;

    const [baseColor, fineColor, boldColor, borderColor] = isDark
      ? [[58, 58, 66], [42, 42, 48], [90, 90, 100], [45, 45, 52]]
      : [[242, 242, 245], [225, 225, 230], [180, 180, 190], [195, 195, 205]];

    const img = Image.new("RGB", texW, texH, baseColor);
    const draw = new ImageDraw(img);
    const step10 = Math.trunc(10 * texScale);
    for (let x = 0; x < texW; x += step10) draw.line([[x, 0], [x, texH]], fineColor, 1);
    for (let y = 0; y < texH; y += step10) draw.line([[0, y], [texW, y]], fineColor, 1);
    const step50 = Math.trunc(50 * texScale);
    for (let x = 0; x < texW; x += step50) draw.line([[x, 0], [x, texH]], boldColor, 3);
    for (let y = 0; y < texH; y += step50) draw.line([[0, y], [texW, y]], boldColor, 3);
    draw.roundedRectangle([margin, margin, texW - margin, texH - margin], cornerR, { outline: borderColor, width: 3 });

    // Rounded-rectangle outline (world coordinates, mm).
    const arcSegs = 16;
    const angles = linspace(0, Math.PI / 2, arcSegs + 1);
    const cosA = angles.map(Math.cos);
    const sinA = angles.map(Math.sin);
    const outline: number[] = [];
    for (let i = 0; i <= arcSegs; i++) outline.push(rMm - rMm * cosA[i]!, rMm - rMm * sinA[i]!);
    for (let i = 0; i <= arcSegs; i++) outline.push(bedWMm - rMm + rMm * sinA[i]!, rMm - rMm * cosA[i]!);
    for (let i = 0; i <= arcSegs; i++) outline.push(bedWMm - rMm + rMm * cosA[i]!, bedHMm - rMm + rMm * sinA[i]!);
    for (let i = 0; i <= arcSegs; i++) outline.push(rMm - rMm * sinA[i]!, bedHMm - rMm + rMm * cosA[i]!);
    const outlinePts = Float64Array.from(outline);
    const nPts = outlinePts.length / 2;
    const faces = triangulateFloat64(outlinePts, [nPts]);

    const vertices = new Float64Array(nPts * 3);
    const uv = new Float64Array(nPts * 2);
    for (let i = 0; i < nPts; i++) {
      const x = outlinePts[i * 2]!;
      const y = outlinePts[i * 2 + 1]!;
      vertices[i * 3] = x;
      vertices[i * 3 + 1] = y;
      uv[i * 2] = x / bedWMm;
      uv[i * 2 + 1] = 1.0 - y / bedHMm;
    }
    const mesh = new Trimesh(vertices, faces);
    mesh.visual = new TextureVisuals(new SimpleMaterial({ image: img }), uv);

    const themeName = isDark ? "dark" : "light";
    log.debug(`Created ${themeName} ${bedWMm}x${bedHMm}mm rounded bed (${nPts} verts)`, {
      event: "bed_mesh_created", width_mm: bedWMm, height_mm: bedHMm, theme: themeName, vertex_count: nPts,
    });
    return mesh;
  } catch (error) {
    log.error(`Failed to create bed mesh: ${error instanceof Error ? error.message : String(error)}`, {
      event: "bed_mesh_create_failed",
      error_type: error instanceof Error ? error.name : typeof error,
      error_message: error instanceof Error ? error.message : String(error),
      width_mm: bedWMm,
      height_mm: bedHMm,
      error,
    });
    return null;
  }
}
