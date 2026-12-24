// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/svg_rasterizer.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// SVG -> RGBA with resvg (wasm/resvg.ts, resvg 0.48.1 as in resvg-py 0.5.0). The SVG is a file in storage
// (its path is also the path resvg sees). resvg is always available, so the ImportError of upstream does not
// happen. A website cannot read system fonts: an SVG with <text> may render differently (a warning is logged).

import { getLogger } from "../../../api/structured_logging";
import {
  OSError, OverflowError, ParseError, PyTypeError, ValueError, registerError,
} from "../../../engine/errors";
import { readFile } from "../../../engine/storage";
import { pyFloatFromString, pyRound, pyRoundInt, pyStrip } from "../../../lib/py_builtins";
import type { ImageArray } from "../../../lib/types";
import { parseXml } from "../../../lib/xml_stream";
import { INTER_AREA, INTER_NEAREST, loadOpenCV } from "../../../wasm/opencv";
import { svgToRgba } from "../../../wasm/resvg";

const log = getLogger("core.pipeline.processing_ops.svg_rasterizer");

/** The SVG viewport cannot be sampled within the caller's limits. */
export class SvgRasterBudgetError extends ValueError {}
registerError("SvgRasterBudgetError", SvgRasterBudgetError);

const SVG_RASTER_CACHE = new Map<string, ImageArray>();
const SVG_RASTER_CACHE_MAX = 4;
/** resvg needs a non-zero DPI to resolve physical SVG units such as mm and in. */
const RESVG_DPI = 96;

/** Python's `\s` for str patterns. */
const WS = "\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const LENGTH = new RegExp(
  `^[${WS}]*((?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?)[${WS}]*(px|in|cm|mm|q|pt|pc)?[${WS}]*\\n?$`,
  "i",
);
const VIEW_BOX_SEPARATORS = new RegExp(`[${WS},]+`);

const PX_PER_UNIT: Record<string, number> = {
  px: 1.0,
  in: RESVG_DPI,
  cm: RESVG_DPI / 2.54,
  mm: RESVG_DPI / 25.4,
  q: RESVG_DPI / 101.6,
  pt: RESVG_DPI / 72.0,
  pc: 16.0,
};

/**
 * _parse_svg_length_to_px: one absolute SVG length in CSS pixels at the renderer's DPI. Percentages, unknown
 * units, and values that are not finite and positive give null.
 */
export function parseSvgLengthToPx(raw: string | null | undefined): number | null {
  const match = LENGTH.exec(raw || "");
  if (match === null) return null;
  const value = Number(match[1]) * PX_PER_UNIT[(match[2] ?? "px").toLowerCase()]!;
  return Number.isFinite(value) && value > 0 ? value : null;
}

const isFullPercentage = (raw: string | undefined): boolean => {
  const value = pyStrip(raw || "");
  if (!value.endsWith("%")) return false;
  let percentage: number;
  try {
    percentage = pyFloatFromString(value.slice(0, -1));
  } catch (error) {
    if (error instanceof ValueError) return false;
    throw error;
  }
  return Number.isFinite(percentage) && percentage === 100.0;
};

/** _svg_canvas_height_width_ratio: the height/width ratio of the SVG canvas, without rendering, or null. */
export function svgCanvasHeightWidthRatio(svg: Uint8Array): number | null {
  try {
    const root = parseXml(svg);
    let viewBoxRatio: number | null = null;
    const viewBox = root.attrib.get("viewBox") || root.attrib.get("viewbox");
    if (viewBox) {
      const values = pyStrip(viewBox).split(VIEW_BOX_SEPARATORS).filter((v) => v).map(pyFloatFromString);
      if (values.length === 4 && values[2]! > 0 && values[3]! > 0) {
        const ratio = values[3]! / values[2]!;
        if (Number.isFinite(ratio) && ratio > 0) viewBoxRatio = ratio;
      }
    }
    const rawWidth = root.attrib.get("width");
    const rawHeight = root.attrib.get("height");
    const width = parseSvgLengthToPx(rawWidth);
    const height = parseSvgLengthToPx(rawHeight);
    if (width !== null && height !== null) {
      const ratio = height / width;
      return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
    }
    if (viewBoxRatio !== null && isFullPercentage(rawWidth) && isFullPercentage(rawHeight)) return viewBoxRatio;
    // resvg may use an explicit viewport even when its unit cannot be resolved here: fail closed.
    if (rawWidth !== undefined || rawHeight !== undefined) return null;
    return viewBoxRatio;
  } catch (error) {
    if ([OSError, ParseError, PyTypeError, ValueError, OverflowError].some((type) => error instanceof type)) return null;
    throw error;
  }
}

export interface RasterizeSvgOptions {
  /** Alpha-crop to the content and scale back to the target width (default true). */
  cropToContent?: boolean;
  /**
   * Default true. False is for colour matching: shapes without anti-aliasing, and no blending when resizing.
   * Text and rendering hints written in the SVG keep resvg's behaviour.
   */
  antiAlias?: boolean;
  _minQualityPx?: number;
  _maxLongestPx?: number | null;
  _maxTotalPixels?: number | null;
  _cacheResult?: boolean;
  /** Reject a requested output grid that exceeds the limits, instead of rendering a smaller one. */
  _strictTargetBudget?: boolean;
  /**
   * The content of the file, when the caller has already read it (Web only). The result is then not cached,
   * because there is no modification time to key it by.
   */
  svgBytes?: Uint8Array;
}

const copyImage = (image: ImageArray): ImageArray => ({ ...image, data: image.data.slice() });

/** A part of an RGBA image (rows y0..y1, columns x0..x1, inclusive). */
function crop(image: ImageArray, y0: number, x0: number, y1: number, x1: number): ImageArray {
  const width = x1 - x0 + 1;
  const height = y1 - y0 + 1;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const start = ((y0 + y) * image.width + x0) * 4;
    data.set(image.data.subarray(start, start + width * 4), y * width * 4);
  }
  return { data, width, height, channels: 4 };
}

/**
 * rasterize_svg: the (H, W, 4) uint8 RGBA image of an SVG file in storage, rendered by resvg at
 * max(target width, _minQualityPx) pixels, then (by default) alpha-cropped with a 2-pixel border and scaled
 * back to the target width with INTER_AREA (INTER_NEAREST without anti-aliasing). Keeps up to 4 results, keyed by path and modification time.
 */
export async function rasterizeSvg(
  svgPath: string,
  targetWidthMm: number,
  pixelsPerMm = 20.0,
  {
    cropToContent = true, antiAlias = true, _minQualityPx = 800, _maxLongestPx = null, _maxTotalPixels = null,
    _cacheResult = true, _strictTargetBudget = false, svgBytes,
  }: RasterizeSvgOptions = {},
): Promise<ImageArray> {
  const minQualityPx = Math.max(1, Math.trunc(_minQualityPx));
  const maxLongestPx = _maxLongestPx !== null ? Math.max(1, Math.trunc(_maxLongestPx)) : null;
  const maxTotalPixels = _maxTotalPixels !== null ? Math.max(1, Math.trunc(_maxTotalPixels)) : null;

  const file = svgBytes === undefined ? await readFile(svgPath) : null;
  if (svgBytes === undefined && file === null) throw new OSError(`No such file or directory: '${svgPath}'`);
  let cacheKey: string | null = null;
  if (_cacheResult && file !== null) {
    cacheKey = JSON.stringify([
      svgPath, pyRound(targetWidthMm, 4), pyRound(pixelsPerMm, 2), file.lastModified, Boolean(cropToContent),
      Boolean(antiAlias), minQualityPx, maxLongestPx, maxTotalPixels, Boolean(_strictTargetBudget),
    ]);
    const cached = SVG_RASTER_CACHE.get(cacheKey);
    if (cached !== undefined) {
      log.debug(`Cache hit: ${svgPath.slice(svgPath.lastIndexOf("/") + 1)} @ ${pixelsPerMm}px/mm`);
      return copyImage(cached);
    }
  }
  const svg = svgBytes ?? new Uint8Array(await file!.arrayBuffer());

  log.debug(`Rasterizing (resvg): ${svgPath}`);
  const targetWidthPx = Math.max(1, Math.trunc(targetWidthMm * pixelsPerMm));
  let renderWidthPx = Math.max(targetWidthPx, minQualityPx);
  if (maxLongestPx !== null || maxTotalPixels !== null) {
    const canvasRatio = svgCanvasHeightWidthRatio(svg);
    if (canvasRatio === null) throw new SvgRasterBudgetError("SVG canvas ratio is required for bounded raster rendering");
    if (maxLongestPx !== null) {
      const longestBoundedWidthPx = Math.floor(maxLongestPx / Math.max(1.0, canvasRatio));
      if (longestBoundedWidthPx < 1) {
        throw new SvgRasterBudgetError("SVG canvas is too narrow to render safely as a thumbnail");
      }
      renderWidthPx = Math.min(renderWidthPx, longestBoundedWidthPx);
    }
    if (maxTotalPixels !== null) {
      const pixelBoundedWidthPx = Math.floor(Math.sqrt(maxTotalPixels / canvasRatio));
      if (pixelBoundedWidthPx < 1) {
        throw new SvgRasterBudgetError("SVG canvas aspect ratio exceeds the raster pixel budget");
      }
      renderWidthPx = Math.min(renderWidthPx, pixelBoundedWidthPx);
    }
    if (_strictTargetBudget && renderWidthPx < targetWidthPx) {
      throw new SvgRasterBudgetError("Requested SVG output dimensions exceed the raster budget");
    }
  }

  const rendered = await svgToRgba(svg, renderWidthPx, {
    path: svgPath, ...(antiAlias ? {} : { shapeRendering: "crisp_edges" as const }),
  });
  const resizeInterpolation = antiAlias ? INTER_AREA : INTER_NEAREST;
  if (rendered.hasText) {
    log.warning("SVG text is rendered without system fonts", { event: "svg_raster_text_without_system_fonts" });
  }
  if (maxTotalPixels !== null && rendered.width * rendered.height > maxTotalPixels) {
    throw new SvgRasterBudgetError("SVG renderer exceeded the declared pixel budget");
  }
  let image: ImageArray = { data: rendered.data, width: rendered.width, height: rendered.height, channels: 4 };
  if (maxLongestPx !== null && Math.max(image.height, image.width) > maxLongestPx) {
    const resizeScale = maxLongestPx / Math.max(image.height, image.width);
    const boundedWidth = Math.max(1, pyRoundInt(image.width * resizeScale));
    const boundedHeight = Math.max(1, pyRoundInt(image.height * resizeScale));
    image = (await loadOpenCV()).resize(image, [boundedWidth, boundedHeight], resizeInterpolation);
  }
  log.debug(`Rendered: ${image.width}x${image.height} px`);

  if (cropToContent) {
    const BORDER = 2;
    const { width: w, height: h, data } = image;
    let rowMin = -1, rowMax = -1, colMin = w, colMax = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3]! > 0) {
          if (rowMin < 0) rowMin = y;
          rowMax = y;
          if (x < colMin) colMin = x;
          if (x > colMax) colMax = x;
        }
      }
    }
    if (rowMin >= 0) {
      image = crop(image, Math.max(0, rowMin - BORDER), Math.max(0, colMin - BORDER),
        Math.min(h - 1, rowMax + BORDER), Math.min(w - 1, colMax + BORDER));
    }
    log.debug(`Content-aware crop: ${image.width}x${image.height} px`);
    if (renderWidthPx > targetWidthPx && targetWidthPx > 0) {
      const scaleBack = targetWidthPx / renderWidthPx;
      const outW = Math.max(1, pyRoundInt(image.width * scaleBack));
      const outH = Math.max(1, pyRoundInt(image.height * scaleBack));
      image = (await loadOpenCV()).resize(image, [outW, outH], resizeInterpolation);
      log.debug(`Scaled to target: ${outW}x${outH} px`);
    }
  } else {
    log.debug(`crop_to_content=False; returning full canvas ${image.width}x${image.height} px`);
  }
  log.debug(`Final resolution: ${image.width}x${image.height} px`);

  if (cacheKey !== null) {
    SVG_RASTER_CACHE.set(cacheKey, copyImage(image));
    while (SVG_RASTER_CACHE.size > SVG_RASTER_CACHE_MAX) SVG_RASTER_CACHE.delete(SVG_RASTER_CACHE.keys().next().value!);
  }
  return image;
}
