// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** The direct parser for simple generated SVGs: only filled paths directly in the root. */

import { ValueError } from "../../engine/errors.ts";
import { type Element, fromstring } from "../../lib/element_tree.ts";
import { pyFloatFromString, pyLower, pyStrip } from "../../lib/py_builtins.ts";
import { max, type Path } from "../../lib/svgelements/index.ts";
import { type Geometry, makeValidIfNeeded } from "../../wasm/geos.ts";
import { parseSvgPath } from "../svg_arc_geometry.ts";
import { bytesToText, fastFilteredPayload, hasUnsupportedTag, isReferenceTag } from "./legacy_filter.ts";
import { type SubpathItem, combineEvenodd, singleSubpathItem, subpathItems } from "./legacy_geometry.ts";
import { isVectorHandledError } from "./legacy_normalize.ts";
import { type LegacyBox, type ParsedSvg, type RawShape, boundsOf, finalizeShapes, normalizeRawShapes } from "./legacy_shapes.ts";
import { directFill, localName, needsFullParse } from "./legacy_style.ts";
import { pyMax, pyMin, splitSpaces } from "./legacy_support.ts";

/** `_SVG_ARC_APPROXIMATION_BUDGET_RATIO`. */
export const ARC_BUDGET_RATIO = 0.01;

/** The flattening tolerance in SVG units. */
export const samplingTolerance = (precision: number, targetWidthMm: number): number =>
  precision / max(targetWidthMm / 100, 0.01);

/** `_direct_top_level_path_viewbox`. */
function viewBoxOf(root: Element): LegacyBox | null {
  const raw = splitSpaces((root.get("viewBox") ?? "").replaceAll(",", " "));
  if (raw.length !== 4) return null;
  let box: LegacyBox;
  try {
    box = raw.map(pyFloatFromString) as unknown as LegacyBox;
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
  return box[2] <= 0 || box[3] <= 0 ? null : box;
}

/** `_is_strict_top_level_path_svg`. */
function isStrict(root: Element): boolean {
  if (root.get("data-lumina-origin") !== null || root.get("transform") !== null || needsFullParse(root)) return false;
  for (const element of root.iter()) {
    if (element === root) continue;
    const tag = localName(element);
    if (isReferenceTag(tag) || tag !== "path" || element.get("transform") !== null || needsFullParse(element)) {
      return false;
    }
  }
  return true;
}

/** `_direct_subpath_items_for_path`. */
function itemsOf(path: Path, tolerance: number): SubpathItem[] {
  const single = singleSubpathItem(path, tolerance);
  return single === null ? subpathItems(path, tolerance) : [single];
}

/**
 * `_try_parse_strict_top_level_path_svg`: the result and the number of skipped elements, or null when the
 * document needs the full parser. It does not handle ParseError.
 */
export function parseDirect(
  svg: Uint8Array, targetWidthMm: number, precision: number,
): { result: ParsedSvg; skipped: number } | null {
  let root: Element;
  try {
    const text = bytesToText(svg);
    if (hasUnsupportedTag(text)) return null;
    root = fromstring(fastFilteredPayload(svg, text) ?? svg);
  } catch (error) {
    if (isVectorHandledError(error)) return null;
    throw error;
  }
  if (!isStrict(root)) return null;
  const viewBox = viewBoxOf(root);
  if (viewBox === null) return null;

  const tolerance = samplingTolerance(precision, targetWidthMm);
  const rawShapes: RawShape[] = [];
  let skipped = 0;
  for (const element of root) {
    const color = directFill(element.get("fill"));
    if (color === null) continue;
    const stroke = pyLower(pyStrip(element.get("stroke") ?? ""));
    if (stroke !== "" && stroke !== "none") return null;
    const data = element.get("d");
    if (!data) continue;
    let path: Path;
    try {
      path = parseSvgPath(data, tolerance * ARC_BUDGET_RATIO);
    } catch (error) {
      if (isVectorHandledError(error)) return null;
      throw error;
    }
    const rawRule = element.get("fill-rule");
    if (rawRule === null) return null;

    const items = itemsOf(path, tolerance);
    let poly: Geometry | null = null;
    if (items.length === 1) {
      poly = items[0]!.poly;
    } else if (items.length > 1) {
      if (pyLower(pyStrip(rawRule)) !== "evenodd") return null;
      poly = combineEvenodd(items.map((item) => item.poly));
      if (poly !== null && !poly.isEmpty) poly = makeValidIfNeeded(poly);
    }
    if (poly === null || poly.isEmpty) {
      skipped += 1;
      continue;
    }
    rawShapes.push({
      poly,
      color,
      source_kind: "fill",
      same_color_stroke: false,
      same_color_stroke_double_buffer: false,
      stroke_width_svg: 0,
      _needs_contour_normalize: true,
    });
  }

  const { shapes, dropped } = normalizeRawShapes(rawShapes);
  skipped += dropped;
  if (shapes.length === 0) return null;
  const [minX, minY, maxX, maxY] = boundsOf(shapes);
  const [x, y, width, height] = viewBox;
  const left = pyMin([minX, x]);
  const top = pyMin([minY, y]);
  const realWidth = pyMax([maxX, x + width]) - left;
  const realHeight = pyMax([maxY, y + height]) - top;
  if (realWidth === 0) throw new ValueError("Invalid geometry width (0)");
  const { shapes: final, scaleFactor } = finalizeShapes(shapes, [left, top], realWidth, targetWidthMm, precision);
  if (final.length === 0) return null;
  return { result: [final, scaleFactor, [left, top, realWidth, realHeight]], skipped };
}
