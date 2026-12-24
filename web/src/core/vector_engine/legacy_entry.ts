// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The entry points of the legacy SVG parser: the legacy part of `VectorProcessor.analyze_svg` (lines 5458-5554)
 * and of `parse_svg_geometry` (lines 10233-10273). Call them only when `analyzeNativeSvg` returns
 * `NativeSvgFallback`. Every other error of the native adapter must be raised.
 */

import { ValueError } from "../../engine/errors.ts";
import { initElementTree } from "../../lib/element_tree.ts";
import { type Geometry, type Polygon, initGeos } from "../../wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../wasm/opencv.ts";
import { surfaceSource } from "./legacy_filter.ts";
import { splitDisconnectedShapes } from "./legacy_geometry.ts";
import { OpenCvRequired } from "./legacy_gradient.ts";
import { type ClippedShape, clipOcclusion, postprocessClippedShapes } from "./legacy_occlusion.ts";
import { type LegacyProcessor, type ParseOptions, parseSvg } from "./legacy_parse.ts";
import type { LegacyBox, LegacyShape, ParsedSvg } from "./legacy_shapes.ts";
import { log } from "./legacy_support.ts";

export interface LegacySvgOptions {
  targetWidthMm: number;
  /** In millimetres. Default 0.02. */
  samplingPrecision?: number;
  /** The main vector flow normally passes false. The model surface always expands strokes. */
  expandStrokeToFill: boolean;
  /** `gradient_color_bands`. Absent unless a material archive sets it. */
  gradientColorBands?: unknown;
  /** `_parse_single_subpath_fast_path`. Default true. */
  singleSubpathFastPath?: boolean;
  /** `_parse_direct_top_level_paths_fast_path`. Default true. */
  directTopLevelPathsFastPath?: boolean;
  /** The number of active Python functions where upstream calls `_parse_svg`. Default 1. */
  callerDepth?: number;
}

/** The same values as upstream stores in its parse and clip cache. */
export interface LegacySvgGeometry {
  shapeData: LegacyShape[];
  /** After the split, the regions only have these fields. */
  clippedShapes: Pick<ClippedShape, "geometry" | "color" | "draw_order">[];
  silhouette: Geometry | null;
  imageVectorizerBounds: Polygon | null;
  scaleFactor: number;
  bbox: LegacyBox;
  parseWarnings: string[];
  /**
   * Always null. Only svg-core gives its regions as integers on a print grid, which a `SvgCoordinateDomain`
   * needs. These regions have floating-point coordinates, so the later steps must use their branches for None.
   */
  svgCoordinateDomain: null;
  stageTimings: { parse_s: number; occlusion_s: number; contour_normalize_s: number };
}

/** Loads what every document needs. OpenCV is only loaded for a document with a gradient. */
export async function initLegacySvg(): Promise<void> {
  await Promise.all([initGeos(), initElementTree()]);
}

const seconds = (since: number): number => (performance.now() - since) / 1000;
const totalArea = (geometries: readonly Geometry[]): number => geometries.reduce((sum, item) => sum + item.area, 0);

/** The legacy part of `analyze_svg`. Synchronous: call `initLegacySvg()` first. */
export function analyzeLegacySvg(
  svg: Uint8Array, options: LegacySvgOptions, cv: ParseOptions["cv"] = null,
): LegacySvgGeometry {
  const processor: LegacyProcessor = {
    sampling_precision: options.samplingPrecision ?? 0.02,
    gradient_color_bands: options.gradientColorBands,
    _parse_expand_stroke_to_fill: options.expandStrokeToFill,
    _parse_single_subpath_fast_path: options.singleSubpathFastPath,
    _parse_direct_top_level_paths_fast_path: options.directTopLevelPathsFastPath,
    parse_warnings: [],
  };
  let started = performance.now();
  const [shapeData, scaleFactor, bbox] = parseSvg(processor, svg, options.targetWidthMm, {
    cv, callerDepth: options.callerDepth,
  });
  if (shapeData.length === 0) throw new ValueError("No valid filled shapes found in SVG.");
  const parseSeconds = seconds(started);
  log.debug(`Parsed ${shapeData.length} shapes. Scale: ${scaleFactor.toFixed(4)}`);

  started = performance.now();
  const { clipped, silhouette } = clipOcclusion(shapeData, true);
  const normalizeStarted = performance.now();
  const post = postprocessClippedShapes(clipped);
  const normalizeSeconds = seconds(normalizeStarted);
  const clippedShapes = splitDisconnectedShapes(post.map(({ geometry, color }) => ({ poly: geometry, color })))
    .map(({ poly, color }, index) => ({ geometry: poly, color, draw_order: index }));
  log.debug(
    `Occlusion: ${shapeData.length} -> ${clipped.length} -> ${post.length} -> ${clippedShapes.length} shapes, area ` +
      [shapeData.map((item) => item.poly), clipped.map((item) => item.geometry), post.map((item) => item.geometry)]
        .map((geometries) => totalArea(geometries).toFixed(1)).join(" -> "),
  );
  return {
    shapeData,
    clippedShapes,
    silhouette,
    imageVectorizerBounds: processor._last_image_vectorizer_bounds ?? null,
    scaleFactor,
    bbox,
    parseWarnings: processor.parse_warnings,
    svgCoordinateDomain: null,
    stageTimings: {
      parse_s: parseSeconds,
      occlusion_s: seconds(started),
      contour_normalize_s: normalizeSeconds,
    },
  };
}

/**
 * The legacy part of `parse_svg_geometry`, for artwork on a model surface. `source` is the result of
 * `surfaceArtworkSource`, which is also the input of the native adapter. Strokes are always expanded.
 */
export function parseSurfaceLegacySvg(
  source: Uint8Array, targetWidthMm: number, { cv = null, callerDepth = 1 }: ParseOptions = {},
): ParsedSvg {
  const processor: LegacyProcessor = {
    sampling_precision: 0.02, _parse_expand_stroke_to_fill: true, parse_warnings: [],
  };
  return parseSvg(processor, source, targetWidthMm, { cv, callerDepth: callerDepth + 1 });
}

/** The start of `parse_svg_geometry`: checks the width and removes the gap lines that Lumina generates. */
export function surfaceArtworkSource(svg: Uint8Array, targetWidthMm: number, callerDepth = 1): Uint8Array {
  if (!(Number.isFinite(targetWidthMm) && targetWidthMm > 0)) {
    throw new ValueError("target_width_mm must be positive and finite.");
  }
  return surfaceSource(svg, callerDepth + 1);
}

let opencv: Promise<OpenCV> | undefined;

/** Runs a function, and once more with OpenCV when the document has a gradient. */
export async function withOpenCv<T>(run: (cv: OpenCV | null) => T): Promise<T> {
  await initLegacySvg();
  try {
    return run(opencv ? await opencv : null);
  } catch (error) {
    if (!(error instanceof OpenCvRequired)) throw error;
  }
  opencv ??= loadOpenCV();
  try {
    return run(await opencv);
  } catch (error) {
    if (await opencv.then(() => false, () => true)) opencv = undefined; // try to load it again next time
    throw error;
  }
}
