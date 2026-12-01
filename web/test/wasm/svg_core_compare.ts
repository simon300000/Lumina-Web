// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Comparison rules for svg-core results. Fixed on 2026-12-02, before the first WebAssembly result
 * was compared. Do not loosen them to make a test pass.
 *
 * E (exact, in order):
 *   - status, reason code, schema, image-vectorizer flag, paint count, Python error type + message;
 *   - paint order: rgba bytes, draw/source indices, source kinds, contributor offsets and ids;
 *   - every unprintable fragment (reason, color bytes, indices);
 *   - per paint: number of polygons, and holes per polygon;
 *   - print-grid output of project/canonicalize: every coordinate, and which region owns it;
 *   - number of holes and coverage polygons found by compensation, and their rings.
 *
 * N (floating point; `mm` values are physical millimetres):
 *   - colors and contributor weights: 1e-12 absolute (the tolerance of native_svg_adapter.py);
 *   - bbox, viewport, scale and grid size: 1e-12 relative to the largest bbox/viewport extent or value;
 *   - reported error bounds: 1e-6 relative + 1e-9 mm;
 *   - SVG coordinates: rings have the same points, each within 1e-6 mm (1/20 of the
 *     default 0.02 mm tolerance is 1e-3 mm; float32 output of a 100 mm model resolves 7.6e-6 mm);
 *   - compensation coordinates: 1e-9 mm (input grid is 1e-5 mm).
 *
 * Order that carries no meaning, and that depends on the standard library of each native platform
 * (iteration order of std::unordered_map): the first point of a ring, the order of holes in a
 * polygon, and the order of polygons in one paint or region. These are normalized before the
 * comparison. Differences in this order are still counted and reported, because the order of
 * polygons decides the order of some later lists. Ring direction and all collinear points are kept.
 *
 * A case outside these rules fails, unless it is listed with its measured cause in
 * svg_core_exceptions.ts. An entry is only allowed when the two native platforms themselves
 * disagree with each other by the same rules, and WebAssembly matches one of them or lies
 * between them, or when the cause was proven by another measurement given in the entry.
 */
export const TOLERANCE = {
  color: 1e-12,
  scaleRelative: 1e-12,
  errorRelative: 1e-6,
  errorMm: 1e-9,
  coordinateMm: 1e-6,
  compensationMm: 1e-9,
} as const;
