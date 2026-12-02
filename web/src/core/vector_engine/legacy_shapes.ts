// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Normalization of raw shapes and the step from raw to final shapes, which both parsers share. */

import { OverflowError } from "../../engine/errors.ts";
import { type Geometry, makeValidIfNeeded, translate } from "../../wasm/geos.ts";
import { max } from "../../lib/svgelements/index.ts";
import { isVectorHandledError, normalizeContoursMany } from "./legacy_normalize.ts";
import { pyMax, pyMin } from "./legacy_support.ts";
import type { Rgb } from "./legacy_style.ts";

/** A shape in draw order. The names and the order of the fields are those of upstream. */
export interface LegacyShape {
  poly: Geometry;
  color: Rgb;
  source_kind?: "fill" | "stroke_only";
  same_color_stroke?: boolean;
  same_color_stroke_double_buffer?: boolean;
  stroke_width_svg?: number;
  geometry_normalized?: true;
}

/** A shape of the parsers. `_needs_contour_normalize` is removed after the normalization. */
export interface RawShape extends LegacyShape {
  _needs_contour_normalize?: true;
}

export type LegacyBox = readonly [x: number, y: number, width: number, height: number];
export type ParsedSvg = readonly [shapes: LegacyShape[], scaleFactor: number, bbox: LegacyBox];

/** Normalizes the shapes that need it. Shapes that become empty are left out and counted. */
export function normalizeRawShapes(shapes: readonly RawShape[]): { shapes: LegacyShape[]; dropped: number } {
  const pending = shapes.filter((item) => item._needs_contour_normalize);
  const normalized = new Map(
    normalizeContoursMany(pending.map((item) => item.poly)).map((geometry, index) => [pending[index]!, geometry]),
  );
  const result: LegacyShape[] = [];
  for (const item of shapes) {
    if (!item._needs_contour_normalize) {
      result.push(item);
      continue;
    }
    const geometry = normalized.get(item);
    if (!geometry || geometry.isEmpty) continue;
    const { _needs_contour_normalize, ...rest } = item;
    result.push({ ...rest, poly: geometry, geometry_normalized: true });
  }
  return { shapes: result, dropped: shapes.length - result.length };
}

/** The smallest and largest coordinates of all shapes: [min x, min y, max x, max y]. */
export function boundsOf(shapes: readonly LegacyShape[]): [number, number, number, number] {
  const bounds = shapes.map((item) => item.poly.bounds);
  return [
    pyMin(bounds.map((b) => b[0])), pyMin(bounds.map((b) => b[1])),
    pyMax(bounds.map((b) => b[2])), pyMax(bounds.map((b) => b[3])),
  ];
}

/**
 * `value ** 2` for a float. The `pow` of macOS differs from `value * value` in the last bit for about one value
 * in 1,000. The results only decide which shapes are too small.
 */
function square(value: number): number {
  const result = value * value;
  if (result === Infinity && Number.isFinite(value)) throw new OverflowError("(34, 'Result too large')");
  return result;
}

/** Moves the shapes to the origin, simplifies them and leaves out the smallest ones. */
export function finalizeShapes(
  rawShapes: readonly LegacyShape[],
  [minX, minY]: readonly [number, number],
  width: number,
  targetWidthMm: number,
  precision: number,
): { shapes: LegacyShape[]; scaleFactor: number } {
  const scaleFactor = targetWidthMm / width;
  const minArea = max(0, square(precision) / max(square(scaleFactor), 1e-12) * 0.25);
  const tolerance = max(0, precision / max(scaleFactor, 1e-9) * 0.5);

  const shapes: LegacyShape[] = [];
  for (const item of rawShapes) {
    let poly: Geometry = translate(item.poly, -minX, -minY);
    let normalized = item.geometry_normalized === true;
    if (tolerance > 0) {
      const before = poly;
      try {
        poly = poly.simplify(tolerance, true);
        if (normalized && !poly.equalsExact(before, 0)) normalized = false;
      } catch (error) {
        if (!isVectorHandledError(error)) throw error;
        normalized = false;
      }
    }
    if (!poly.isValid) {
      poly = makeValidIfNeeded(poly);
      normalized = false;
    }
    if (poly.isEmpty || poly.area <= minArea) continue;
    const { source_kind, same_color_stroke, same_color_stroke_double_buffer, stroke_width_svg } = item;
    shapes.push({
      poly,
      color: item.color,
      ...(source_kind !== undefined && { source_kind }),
      ...(same_color_stroke !== undefined && { same_color_stroke }),
      ...(same_color_stroke_double_buffer !== undefined && { same_color_stroke_double_buffer }),
      ...(stroke_width_svg !== undefined && { stroke_width_svg }),
      ...(normalized && { geometry_normalized: true as const }),
    });
  }
  return { shapes, scaleFactor };
}
