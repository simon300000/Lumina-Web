// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** `_parse_svg`: the legacy SVG parser. */

import { ValueError } from "../../engine/errors.ts";
import { type Element, parse } from "../../lib/element_tree.ts";
import { pyLower, pyStrip } from "../../lib/py_builtins.ts";
import { Path, type SVG, Shape, pyFloat, pyTypeName } from "../../lib/svgelements/index.ts";
import { type Geometry, type Polygon, box, makeValidIfNeeded } from "../../wasm/geos.ts";
import { parseSvgDocument } from "../svg_arc_geometry.ts";
import { normalizeContours } from "../vector_structure.ts";
import { ARC_BUDGET_RATIO, parseDirect, samplingTolerance } from "./legacy_direct.ts";
import { filteredSource } from "./legacy_filter.ts";
import {
  combineEvenodd, combineNonzero, extractPolygonal, polygonFromCoords, samplePath, singleSubpathItem, strokeGeometry,
  subpathItems,
} from "./legacy_geometry.ts";
import { type GradientCv, flattenGradient, parseGradientDefs } from "./legacy_gradient.ts";
import { isVectorHandledError } from "./legacy_normalize.ts";
import { type ParsedSvg, type RawShape, boundsOf, finalizeShapes, normalizeRawShapes } from "./legacy_shapes.ts";
import {
  type Rgb, VISIBLE_OPACITY_THRESHOLD, colorRgb, colorToHex, elementOpacity, isHidden, paintOpacity, rgbToHex, valueOf,
} from "./legacy_style.ts";
import { isException, log, pyMax, pyMin } from "./legacy_support.ts";
import { ElementContexts } from "./legacy_viewport.ts";

/**
 * The fields of `VectorProcessor` that the parser reads and writes. As upstream, the parser assigns
 * `parse_warnings` and `_last_image_vectorizer_bounds` before some errors.
 */
export interface LegacyProcessor {
  sampling_precision: number;
  /** 16 to 32 for material archives. Otherwise absent: the colors of the stops are used. */
  gradient_color_bands?: unknown;
  /** Absent means true. The main vector flow always sets it, normally to false. */
  _parse_expand_stroke_to_fill?: boolean;
  _parse_single_subpath_fast_path?: boolean;
  _parse_direct_top_level_paths_fast_path?: boolean;
  parse_warnings: string[];
  /** The image area of an image-vectorizer SVG, in the coordinates of the result. */
  _last_image_vectorizer_bounds?: Polygon | null;
}

export interface ParseOptions {
  /** OpenCV for gradients. Without it, a document that needs it raises OpenCvRequired. */
  cv?: GradientCv | null;
  /** The number of active Python functions where upstream calls `_parse_svg`. 1 is a call from a script. */
  callerDepth?: number;
}

/** Parses the filtered document, or the original one when that fails. */
function parseDocument(
  svg: Uint8Array, filtered: Uint8Array | null, arcTolerance: number, depth: number,
): { document: SVG; usedOriginal: boolean } {
  let document: SVG | null;
  let usedOriginal = filtered === null;
  try {
    document = parseSvgDocument(filtered ?? svg, arcTolerance, { callerDepth: depth });
  } catch (error) {
    if (!isVectorHandledError(error)) throw error;
    if (filtered === null) throw new ValueError(`Failed to parse SVG: ${error.message}`);
    usedOriginal = true;
    try {
      document = parseSvgDocument(svg, arcTolerance, { callerDepth: depth });
    } catch (fallbackError) {
      if (!isVectorHandledError(fallbackError)) throw fallbackError;
      throw new ValueError(`Failed to parse SVG: ${fallbackError.message}`);
    }
  }
  if (document === null) throw new ValueError("No valid shapes found in SVG");
  return { document, usedOriginal };
}

/** Parse SVG and return shapes in draw order, the scale factor and the bounding box. */
export function parseSvg(
  processor: LegacyProcessor, svg: Uint8Array, targetWidthMm: number, { cv = null, callerDepth = 1 }: ParseOptions = {},
): ParsedSvg {
  const expand = processor._parse_expand_stroke_to_fill ?? true;
  const precision = processor.sampling_precision;
  if ((processor._parse_direct_top_level_paths_fast_path ?? true) && !expand) {
    try {
      const direct = parseDirect(svg, targetWidthMm, precision);
      if (direct !== null) {
        processor.parse_warnings = direct.skipped > 0
          ? [`${direct.skipped} elements produced invalid geometry and were skipped`]
          : [];
        processor._last_image_vectorizer_bounds = null;
        return direct.result;
      }
    } catch (error) {
      if (!isVectorHandledError(error)) throw error;
    }
  }

  const depth = callerDepth + 1;
  const filtered = filteredSource(svg, expand, depth);
  const tolerance = samplingTolerance(precision, targetWidthMm);
  const arcTolerance = tolerance * ARC_BUDGET_RATIO;
  const { document, usedOriginal } = parseDocument(svg, filtered.source, arcTolerance, depth);

  let root: Element | null = filtered.source !== null && usedOriginal ? null : filtered.root;
  if (root === null && filtered.source === null) {
    try {
      root = parse(svg);
    } catch (error) {
      if (!isVectorHandledError(error)) throw error;
    }
  }
  const fromVectorizer = root?.get("data-lumina-origin") === "image-vectorizer";
  processor._last_image_vectorizer_bounds = null;
  const gradients = root === null ? null : parseGradientDefs(root, depth);
  const contexts = new ElementContexts(document, { root, tolerance, arcTolerance, depth });

  const rawShapes: RawShape[] = [];
  const skippedTypes: Record<string, number> = {};
  let skippedGradients = 0;
  let skippedPolygons = 0;
  log.debug("Parsing SVG geometry...");

  for (const element of document.elements()) {
    if (!(element instanceof Shape)) {
      const name = pyTypeName(element);
      skippedTypes[name] = (skippedTypes[name] ?? 0) + 1;
      continue;
    }
    if (isHidden(element) || elementOpacity(element) < VISIBLE_OPACITY_THRESHOLD) continue;

    const { fill, stroke } = element;
    // Either paint can be nearly transparent; the other one is still used.
    const hasFill = fill !== null && fill.value !== null
      && paintOpacity(element, fill, "fill") >= VISIBLE_OPACITY_THRESHOLD;
    const hasStroke = stroke !== null && stroke.value !== null
      && paintOpacity(element, stroke, "stroke") >= VISIBLE_OPACITY_THRESHOLD;
    let strokeRgb: Rgb | null = null;
    let strokeHex: string | null = null;
    let strokeWidth = 0;
    const readStrokeWidth = (shape: Shape): void => {
      try {
        strokeWidth = pyFloat(shape.stroke_width ?? 0);
      } catch (error) {
        if (!isException(error)) throw error;
        strokeWidth = 0;
      }
    };
    if (hasStroke && expand) {
      strokeHex = colorToHex(stroke);
      strokeRgb = colorRgb(stroke);
      readStrokeWidth(element);
    }
    const place = (geometry: Geometry | null): Geometry | null =>
      contexts.clip(contexts.correct(geometry, element), element);
    /** Adds the stroke as a shape of its own. */
    const addStroke = (path: Path): void => {
      if (strokeRgb === null || !(strokeWidth > 0)) return;
      const poly = place(strokeGeometry(path, strokeWidth, tolerance));
      if (poly === null || poly.isEmpty) return;
      rawShapes.push({ poly, color: strokeRgb, source_kind: "stroke_only", stroke_width_svg: strokeWidth });
    };

    if (!hasFill && !(hasStroke && expand)) continue;
    let path: Path;
    try {
      path = element instanceof Path ? element : new Path(element);
    } catch (error) {
      if (isException(error)) continue;
      throw error;
    }
    if (!hasFill) {
      addStroke(path);
      continue;
    }

    const reference = gradients?.size ? /^url\(#([^)]+)\)/.exec(valueOf(path, "fill") ?? "") : null;
    const gradient = reference ? gradients!.get(reference[1]!) ?? null : null;
    let rgb: Rgb | null = null;
    if (gradient === null) {
      // A transparent fill is no fill, but the element can still have a visible stroke.
      const { fill: pathFill } = path;
      rgb = elementOpacity(element) * (pathFill!.alpha! / 255) < VISIBLE_OPACITY_THRESHOLD ? null : colorRgb(pathFill!);
      if (rgb === null) {
        if (hasStroke && expand) addStroke(path);
        log.debug(`Skipping '${path.id || `element#${skippedGradients}`}' — unresolvable fill: ${pathFill!.value}`);
        skippedGradients += 1;
        continue;
      }
    }
    const fillHex = rgbToHex(rgb);

    const single = processor._parse_single_subpath_fast_path ?? true ? singleSubpathItem(path, tolerance) : null;
    const items = single === null ? subpathItems(path, tolerance) : [single];
    const polygons = items.map((item) => item.poly);

    if (gradient !== null) {
      const shapes = flattenGradient(gradient, polygons, processor.gradient_color_bands, cv);
      for (const { poly: part, color } of shapes) {
        if (part.isEmpty) continue;
        const poly = contexts.clip(normalizeContours(contexts.correct(part, element)), element);
        if (poly !== null && !poly.isEmpty) rawShapes.push({ poly, color, geometry_normalized: true });
      }
      if (shapes.length === 0) skippedGradients += 1;
      continue;
    }

    let poly: Geometry | null = null;
    if (items.length === 1) {
      poly = polygons[0]!;
    } else if (items.length > 1) {
      const rule = pyLower(pyStrip(valueOf(path, "fill-rule") ?? ""));
      const combined = rule === "evenodd" ? combineEvenodd(polygons) : combineNonzero(items);
      if (combined !== null && !combined.isEmpty) {
        const valid = makeValidIfNeeded(combined);
        if (!valid.isEmpty) poly = valid;
      }
    }
    if (poly === null) {
      try {
        poly = polygonFromCoords(samplePath(path, tolerance));
      } catch (error) {
        if (!isException(error)) throw error;
      }
    }
    if (poly === null) {
      skippedPolygons += 1;
      continue;
    }

    let doubleBuffer = false;
    if (expand && hasStroke && fillHex !== null) {
      strokeHex = colorToHex(path.stroke);
      readStrokeWidth(path);
      if (strokeHex === fillHex && strokeWidth > 0) {
        // A stroke with the color of the fill is a larger fill. Without it, there can be small gaps between
        // neighboring paths.
        try {
          const buffered = poly.buffer(strokeWidth * 0.5, { joinStyle: "mitre", mitreLimit: 2 });
          const expanded = extractPolygonal(makeValidIfNeeded(buffered));
          if (expanded !== null && !expanded.isEmpty) {
            poly = expanded;
            doubleBuffer = true;
          }
        } catch (error) {
          if (!isVectorHandledError(error)) throw error;
        }
      }
    }
    poly = place(poly);
    if (poly === null || poly.isEmpty) {
      skippedPolygons += 1;
      continue;
    }
    rawShapes.push({
      poly,
      color: rgb!,
      source_kind: "fill",
      same_color_stroke: hasStroke && strokeHex === fillHex && strokeWidth > 0,
      same_color_stroke_double_buffer: doubleBuffer,
      stroke_width_svg: hasStroke ? strokeWidth : 0,
      _needs_contour_normalize: true,
    });
  }

  const { shapes, dropped } = normalizeRawShapes(rawShapes);
  skippedPolygons += dropped;
  if (Object.keys(skippedTypes).length > 0) log.debug(`Skipped non-path elements: ${JSON.stringify(skippedTypes)}`);
  if (skippedGradients > 0) log.debug(`${skippedGradients} gradient fills could not be fully resolved`);
  if (skippedPolygons > 0) log.debug(`Skipped ${skippedPolygons} elements (invalid polygon after sampling)`);
  log.debug(`Successfully parsed ${shapes.length} shapes from SVG`);

  processor.parse_warnings = [
    ...(skippedGradients > 0 ? [`${skippedGradients} gradient/pattern fills could not be fully resolved`] : []),
    ...(skippedPolygons > 0 ? [`${skippedPolygons} elements produced invalid geometry and were skipped`] : []),
  ];
  if (shapes.length === 0) throw new ValueError("No valid shapes found in SVG");

  // The bounding box of all shapes and the viewport.
  let [left, top, right, bottom] = boundsOf(shapes);
  const viewport = document.viewbox !== null && contexts.rootViewport !== null ? contexts.rootViewport.bounds : null;
  if (viewport !== null) {
    left = pyMin([left, viewport[0]]);
    top = pyMin([top, viewport[1]]);
    right = pyMax([right, viewport[2]]);
    bottom = pyMax([bottom, viewport[3]]);
  }
  const width = right - left;
  const height = bottom - top;
  log.debug(`Global bounds: x=${left}, y=${top}, w=${width}, h=${height}`);
  if (width === 0) throw new ValueError("Invalid geometry width (0)");
  if (fromVectorizer && viewport !== null) {
    const [x, y, maxX, maxY] = viewport;
    processor._last_image_vectorizer_bounds = box(x - left, y - top, x + (maxX - x) - left, y + (maxY - y) - top);
  }
  const { shapes: final, scaleFactor } = finalizeShapes(shapes, [left, top], width, targetWidthMm, precision);
  return [final, scaleFactor, [left, top, width, height]];
}
