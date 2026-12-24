// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** The geometry functions of the legacy SVG parser: flattened paths, polygons, fill rules and strokes. */

import { AttributeError } from "../../engine/errors.ts";
import { atan2, cos, sin, sqrt } from "../../lib/py_math.ts";
import {
  Arc, Close, CubicBezier, Line, Move, type Num, Path, type PathSegment, type Point as SvgPoint, QuadraticBezier,
  Subpath, abs, add, eq, le, max, mul, pointsEqual, pyFloat, sub, toReal,
} from "../../lib/svgelements/index.ts";
import {
  type Geometry, GeometryCollection, LineString, type MaybeGeometry, MultiPolygon, Polygon, getParts,
  makeValidIfNeeded, pointOnSurface, polygonize, predicate, symmetricDifferenceAll, unionAll, withPrepared,
  withSTRtree,
} from "../../wasm/geos.ts";
import { safeUnionGeometries } from "../vector_structure.ts";
import { isVectorHandledError } from "./legacy_normalize.ts";
import { isException, linspace01, truncate } from "./legacy_support.ts";

const MAX_BEZIER_DEPTH = 16;
/** `np.linspace(0.1, 1.0, 10)`. */
const ARC_SAMPLE_POSITIONS = Array.from({ length: 10 }, (_, index) => index === 9 ? 1 : 0.1 + index * (0.9 / 9));

/** A point of a flattened path. Like the points of svgelements, it can hold a Length or None. */
export type Coordinate = readonly [x: Num, y: Num];
/** A subpath with the orientation that nonzero winding needs. */
export interface SubpathItem {
  poly: Geometry;
  signed_area: number;
}

const exists = (geometry: MaybeGeometry | undefined): geometry is Geometry =>
  geometry !== null && geometry !== undefined && !geometry.isEmpty;

// ---------------------------------------------------------------- unions and fill rules

/** `_union_occluder_geometries`. */
export function unionOccluders(geometries: readonly Geometry[]): Geometry {
  return safeUnionGeometries(geometries, { context: "occluder", allowDisjointFastPath: true, polygonalOnly: true });
}

/** `_geometries_have_pairwise_intersections`: also true after an error. */
export function havePairwiseIntersections(items: readonly Geometry[]): boolean {
  try {
    return withSTRtree(items, (tree) => {
      // In pieces, because many overlapping items give many pairs.
      for (let start = 0; start < items.length; start += 64) {
        const [source, found] = tree.query(items.slice(start, start + 64), "intersects");
        if (source.some((index, k) => found[k]! > start + index)) return true;
      }
      return false;
    });
  } catch (error) {
    if (isVectorHandledError(error)) return true;
    throw error;
  }
}

/** `_polygonal_union_for_disjoint_items`. */
export function unionDisjoint(items: readonly Geometry[]): Geometry | null {
  const polygons: Polygon[] = [];
  for (const geometry of items) {
    if (geometry instanceof Polygon) polygons.push(geometry);
    else if (geometry instanceof MultiPolygon) polygons.push(...geometry.geoms.filter((part) => !part.isEmpty));
    else {
      const merged = safeUnionGeometries(items, { context: "disjoint_polygonal_items", polygonalOnly: true });
      return merged.isEmpty ? null : merged;
    }
  }
  if (polygons.length === 0) return null;
  return polygons.length === 1 ? polygons[0]! : new MultiPolygon(polygons);
}

/** `_combine_evenodd_contained_disjoint_holes`: one outer contour that contains disjoint holes. */
function combineContainedHoles(items: readonly Geometry[]): Geometry | null {
  if (items.length <= 2) return null;
  try {
    const areas = items.map((item) => item.area);
    let largest = 0;
    areas.forEach((area, index) => {
      if (area > areas[largest]!) largest = index;
    });
    const container = items[largest]!;
    const children = items.filter((_, index) => index !== largest);
    if (!withPrepared(container, (prepared) => prepared.test("contains", children)).every(Boolean)) return null;
    if (havePairwiseIntersections(children)) return null;
    const holes = unionDisjoint(children);
    if (!exists(holes)) return null;
    const result = container.difference(holes);
    return exists(result) ? result : null;
  } catch (error) {
    if (isVectorHandledError(error)) return null;
    throw error;
  }
}

/** `_combine_evenodd_polygons`. */
export function combineEvenodd(polygons: readonly MaybeGeometry[]): Geometry | null {
  const items = polygons.filter(exists);
  if (items.length === 0) return null;
  if (items.length === 1) return items[0]!;
  if (!havePairwiseIntersections(items)) return unionDisjoint(items);

  if (items.length === 2) {
    const [first, second] = items as [Geometry, Geometry];
    try {
      if (first.contains(second)) {
        const result = first.difference(second);
        if (exists(result)) return result;
      }
      if (second.contains(first)) {
        const result = second.difference(first);
        if (exists(result)) return result;
      }
    } catch (error) {
      if (!isVectorHandledError(error)) throw error;
    }
  }

  const contained = combineContainedHoles(items);
  if (exists(contained)) return contained;
  try {
    return symmetricDifferenceAll(items);
  } catch (error) {
    if (!isVectorHandledError(error)) throw error;
  }
  let combined = items[0]!;
  for (const item of items.slice(1)) {
    try {
      combined = combined.symmetricDifference(item);
    } catch (error) {
      if (!isVectorHandledError(error)) throw error;
    }
  }
  return combined;
}

const signOf = (item: SubpathItem): 1 | -1 => (item.signed_area >= 0 ? 1 : -1);

/** The faces between all boundaries whose winding number is not zero, or null when there are none. */
function combineByFaces(items: readonly SubpathItem[]): Geometry | null {
  if (items.length === 0) return null;
  // `poly.boundary` is only None for geometry collections, which cannot be here.
  const lines = unionAll(items.map((item) => item.poly.boundary));
  const faces = polygonize((lines as { geoms?: readonly Geometry[] }).geoms?.length ? getParts(lines) : [lines]).geoms;
  if (faces.length === 0) return null;
  const probes = pointOnSurface(faces);
  const winding = new Int32Array(faces.length);
  for (const item of items) {
    const sign = signOf(item);
    predicate("contains", item.poly, probes).forEach((contains, index) => {
      if (contains) winding[index]! += sign;
    });
  }
  const filled = faces.filter((_, index) => winding[index] !== 0);
  if (filled.length === 0) return null;
  const result = extractPolygonal(makeValidIfNeeded(unionAll(filled)));
  return exists(result) ? result : null;
}

/** `_combine_nonzero_subpaths`: merge subpaths with the nonzero winding rule. */
export function combineNonzero(items: readonly SubpathItem[]): Geometry | null {
  if (items.length === 0) return null;
  if (items.length === 1) return items[0]!.poly;
  const valid = items.filter((item) => exists(item.poly));
  const polygons = valid.map((item) => item.poly);
  if (polygons.length > 0 && !havePairwiseIntersections(polygons)) return unionDisjoint(polygons);
  try {
    const result = combineByFaces(valid);
    if (result !== null) return result;
  } catch (error) {
    if (!isVectorHandledError(error)) throw error;
  }

  // Use the orientation of the largest ring as the main paint direction. Rings with the other orientation
  // inside it become holes, and disjoint ones are still filled.
  let dominant = items[0]!;
  for (const item of items) if (Math.abs(item.signed_area) > Math.abs(dominant.signed_area)) dominant = item;
  const same = valid.filter((item) => signOf(item) === signOf(dominant)).map((item) => item.poly);
  const opposite = valid.filter((item) => signOf(item) !== signOf(dominant)).map((item) => item.poly);

  const orElse = (run: () => Geometry, fallback: Geometry): Geometry => {
    try {
      return run();
    } catch (error) {
      if (isVectorHandledError(error)) return fallback;
      throw error;
    }
  };
  let combined = same.length > 0 ? orElse(() => unionAll(same), same[0]!) : null;
  const disjoint: Geometry[] = [];
  for (const hole of opposite) {
    if (!exists(combined)) {
      disjoint.push(hole);
      continue;
    }
    try {
      if (combined.intersects(hole) || combined.contains(hole)) combined = combined.difference(hole);
      else disjoint.push(hole);
    } catch (error) {
      if (!isVectorHandledError(error)) throw error;
      disjoint.push(hole);
    }
  }
  const pieces = [...(exists(combined) ? [combined] : []), ...disjoint];
  if (pieces.length === 0) return null;
  const result = extractPolygonal(makeValidIfNeeded(orElse(() => unionAll(pieces), pieces[0]!)));
  return exists(result) ? result : null;
}

// ---------------------------------------------------------------- polygonal parts

/** `_extract_polygonal_geometry`: only the polygonal parts. */
export function extractPolygonal(geometry: MaybeGeometry): Geometry | null {
  if (!exists(geometry)) return null;
  if (geometry instanceof Polygon || geometry instanceof MultiPolygon) return geometry;
  if (!(geometry instanceof GeometryCollection)) return null;
  const parts: Polygon[] = [];
  for (const child of geometry.geoms) {
    const extracted = extractPolygonal(child);
    if (extracted instanceof Polygon) parts.push(extracted);
    else if (extracted instanceof MultiPolygon) parts.push(...extracted.geoms.filter((part) => !part.isEmpty));
  }
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0]!;
  try {
    const merged = unionAll(parts);
    return merged.isEmpty ? new MultiPolygon(parts) : merged;
  } catch (error) {
    if (!isException(error)) throw error;
    return new MultiPolygon(parts);
  }
}

function* polygonParts(geometry: MaybeGeometry): Generator<Polygon> {
  if (!exists(geometry)) return;
  if (geometry instanceof Polygon) {
    if (geometry.area > 0) yield geometry;
  } else if (geometry instanceof MultiPolygon || geometry instanceof GeometryCollection) {
    for (const child of geometry.geoms) yield* polygonParts(child);
  }
}

/** `_split_disconnected_shapes`: one shape for each polygon. A shape that is one polygon is returned as it is. */
export function splitDisconnectedShapes<T extends { poly: MaybeGeometry }>(shapes: readonly T[]): T[] {
  const result: T[] = [];
  for (const item of shapes) {
    const parts = [...polygonParts(item.poly)];
    if (parts.length === 1 && parts[0] === item.poly) result.push(item);
    else for (const poly of parts) result.push({ ...item, poly });
  }
  return result;
}

/** `_signed_ring_area`. */
export function signedRingArea(coords: readonly Coordinate[]): number {
  if (coords.length < 3) return 0;
  let area = 0;
  for (let i = 0; i < coords.length; i += 1) {
    const [x1, y1] = coords[i]!;
    const [x2, y2] = coords[i + 1 === coords.length ? 0 : i + 1]!;
    area += pyFloat(x1) * pyFloat(y2) - pyFloat(x2) * pyFloat(y1);
  }
  return area * 0.5;
}

const toFloats = (coords: readonly Coordinate[]): Float64Array => {
  const out = new Float64Array(coords.length * 2);
  coords.forEach(([x, y], index) => {
    out[2 * index] = pyFloat(x);
    out[2 * index + 1] = pyFloat(y);
  });
  return out;
};

/** `_polygon_from_coords`. */
export function polygonFromCoords(coords: readonly Coordinate[]): Geometry | null {
  if (coords.length < 3) return null;
  const poly = extractPolygonal(makeValidIfNeeded(new Polygon(toFloats(coords))));
  return exists(poly) ? poly : null;
}

/** The end of `_sample_path_to_stroke_geometry`. */
export function strokeFromCoords(coords: readonly Coordinate[], strokeWidth: number): Geometry | null {
  if (coords.length < 2) return null;
  let buffered: Geometry;
  try {
    buffered = new LineString(toFloats(coords)).buffer(max(strokeWidth * 0.5, 1e-6), {
      capStyle: "round", joinStyle: "round", mitreLimit: 2,
    });
  } catch (error) {
    if (isException(error)) return null;
    throw error;
  }
  const stroke = extractPolygonal(makeValidIfNeeded(buffered));
  return exists(stroke) ? stroke : null;
}

// ---------------------------------------------------------------- flattening

/** A point of a segment; None fails when upstream reads its x. */
function xy(point: SvgPoint | null): Coordinate {
  if (point === null) throw new AttributeError("'NoneType' object has no attribute 'x'");
  return [point.x, point.y];
}

const half = (a: Num, b: Num): Num => mul(add(a, b), 0.5);

/** The doubled area of the triangle from `end` in the direction (bx, by) to a control point. */
const deviation = (x: Num, y: Num, end: Coordinate, bx: Num, by: Num): Num =>
  abs(sub(mul(sub(x, end[0]), by), mul(sub(y, end[1]), bx)));

/** `_flatten_cubic`: adaptive de Casteljau subdivision. */
function flattenCubic(
  x0: Num, y0: Num, x1: Num, y1: Num, x2: Num, y2: Num, x3: Num, y3: Num,
  tolerance: number, out: Coordinate[], depth: number,
): void {
  const end: Coordinate = [x3, y3];
  const bx = sub(x3, x0);
  const by = sub(y3, y0);
  const total = add(deviation(x1, y1, end, bx, by), deviation(x2, y2, end, bx, by));
  const limit = mul(tolerance * tolerance, add(mul(bx, bx), mul(by, by)));
  if (le(mul(total, total), limit) || depth >= MAX_BEZIER_DEPTH) {
    out.push(end);
    return;
  }
  const m01x = half(x0, x1);
  const m01y = half(y0, y1);
  const m12x = half(x1, x2);
  const m12y = half(y1, y2);
  const m23x = half(x2, x3);
  const m23y = half(y2, y3);
  const m012x = half(m01x, m12x);
  const m012y = half(m01y, m12y);
  const m123x = half(m12x, m23x);
  const m123y = half(m12y, m23y);
  const mx = half(m012x, m123x);
  const my = half(m012y, m123y);
  flattenCubic(x0, y0, m01x, m01y, m012x, m012y, mx, my, tolerance, out, depth + 1);
  flattenCubic(mx, my, m123x, m123y, m23x, m23y, x3, y3, tolerance, out, depth + 1);
}

/** `_flatten_quadratic`. */
function flattenQuadratic(
  x0: Num, y0: Num, x1: Num, y1: Num, x2: Num, y2: Num, tolerance: number, out: Coordinate[], depth: number,
): void {
  const end: Coordinate = [x2, y2];
  const bx = sub(x2, x0);
  const by = sub(y2, y0);
  const d = deviation(x1, y1, end, bx, by);
  const limit = mul(tolerance * tolerance, add(mul(bx, bx), mul(by, by)));
  if (le(mul(d, d), limit) || depth >= MAX_BEZIER_DEPTH) {
    out.push(end);
    return;
  }
  const m01x = half(x0, x1);
  const m01y = half(y0, y1);
  const m12x = half(x1, x2);
  const m12y = half(y1, y2);
  const mx = half(m01x, m12x);
  const my = half(m01y, m12y);
  flattenQuadratic(x0, y0, m01x, m01y, mx, my, tolerance, out, depth + 1);
  flattenQuadratic(mx, my, m12x, m12y, x2, y2, tolerance, out, depth + 1);
}

function arcPoints(segment: Arc): Coordinate[] {
  if (pointsEqual(segment.start, segment.end) && segment.sweep === 0) {
    const [x, y] = xy(segment.start);
    const point: Coordinate = [pyFloat(x), pyFloat(y)];
    return ARC_SAMPLE_POSITIONS.map(() => point);
  }
  const startT = segment.getStartT();
  const { sweep, center: { x: cx, y: cy }, prx, pry } = segment;
  const distance = (x: Num, y: Num): number =>
    sqrt(toReal(add(mul(sub(cx, x), sub(cx, x)), mul(sub(cy, y), sub(cy, y)))));
  const rx = distance(prx.x, prx.y);
  const ry = distance(pry.x, pry.y);
  const dy = toReal(sub(prx.y, cy));
  const rotation = atan2(dy, toReal(sub(prx.x, cx)));
  const cosRotation = cos(rotation);
  const sinRotation = sin(rotation);
  const [endX, endY] = xy(segment.end);
  const end: Coordinate = [pyFloat(endX), pyFloat(endY)];
  return ARC_SAMPLE_POSITIONS.map((position) => {
    if (position === 1) return end;
    const t = startT + sweep * position;
    const cosT = cos(t);
    const sinT = sin(t);
    return [
      pyFloat(sub(add(cx, rx * cosT * cosRotation), ry * sinT * sinRotation)),
      pyFloat(add(add(cy, rx * cosT * sinRotation), ry * sinT * cosRotation)),
    ];
  });
}

/** `_sample_arc_segment_points`: ten points, or only the end after an error. */
function sampleArc(segment: Arc): Coordinate[] {
  try {
    return arcPoints(segment);
  } catch (error) {
    if (!isVectorHandledError(error)) throw error;
  }
  try {
    const [x, y] = xy(segment.end);
    return [[pyFloat(x), pyFloat(y)]];
  } catch (error) {
    if (!isVectorHandledError(error)) throw error;
    return [];
  }
}

const sameCoordinate = (a: Coordinate, b: Coordinate): boolean => eq(a[0], b[0]) && eq(a[1], b[1]);

/** `_flatten_segments`. There are no other types of segments. */
function flattenSegments(segments: readonly PathSegment[], tolerance: number): Coordinate[] {
  const coords: Coordinate[] = [];
  for (const segment of segments) {
    if (segment instanceof Move) continue;
    const start = xy(segment.start);
    if (segment instanceof Line || segment instanceof Close) {
      coords.push(start);
      continue;
    }
    if (coords.length === 0 || !sameCoordinate(coords[coords.length - 1]!, start)) coords.push(start);
    if (segment instanceof CubicBezier) {
      const [x1, y1] = xy(segment.control1);
      const [x2, y2] = xy(segment.control2);
      const [x3, y3] = xy(segment.end);
      flattenCubic(start[0], start[1], x1, y1, x2, y2, x3, y3, tolerance, coords, 0);
    } else if (segment instanceof QuadraticBezier) {
      const [x1, y1] = xy(segment.control);
      const [x2, y2] = xy(segment.end);
      flattenQuadratic(start[0], start[1], x1, y1, x2, y2, tolerance, coords, 0);
    } else if (segment instanceof Arc) {
      for (const point of sampleArc(segment)) coords.push(point);
    }
  }
  return coords;
}

/** `_flatten_segments_fallback`, for paths with one segment. */
function flattenByLength(path: Path, tolerance: number): Coordinate[] {
  let length: number;
  try {
    length = path.length();
  } catch (error) {
    if (isException(error)) return [];
    throw error;
  }
  if (length === 0) return [];
  const count = Math.max(10, Math.min(truncate(length / max(tolerance, 0.01)), 8000));
  return linspace01(count).map((position) => path.point(position)).map(xy);
}

function sample(path: Path, segments: readonly PathSegment[] | null, tolerance: number): Coordinate[] {
  return segments !== null && segments.length > 1
    ? flattenSegments(segments, tolerance)
    : flattenByLength(path, tolerance);
}

/**
 * `_sample_segments_coords`. A stroke also gets the end point when there are no other points. Upstream has two
 * versions of these functions: the direct parser handles VECTOR_HANDLED_ERRORS and the full parser all
 * exceptions except MemoryError. Nothing here can raise an exception that only one of them handles.
 */
export function sampleSegments(
  path: Path, segments: readonly PathSegment[] | null, tolerance: number, forStroke = false,
): Coordinate[] {
  const coords = sample(path, segments, tolerance);
  if (segments !== null && segments.length > 0) {
    try {
      const last = xy(segments[segments.length - 1]!.end);
      if (coords.length === 0 ? forStroke : !sameCoordinate(coords[coords.length - 1]!, last)) coords.push(last);
    } catch (error) {
      if (!isException(error)) throw error;
    }
  }
  return coords;
}

/** `list(path.segments())`, or null after an error. */
function segmentsOf(path: Path): PathSegment[] | null {
  try {
    return path.segments();
  } catch (error) {
    if (isException(error)) return null;
    throw error;
  }
}

/** `_sample_path_coords`. */
export const samplePath = (path: Path, tolerance: number): Coordinate[] =>
  sampleSegments(path, segmentsOf(path), tolerance);

/** `_sample_path_to_stroke_geometry`. */
export const strokeGeometry = (path: Path, strokeWidth: number, tolerance: number): Geometry | null =>
  strokeFromCoords(sampleSegments(path, segmentsOf(path), tolerance, true), strokeWidth);

/** `_single_subpath_item`. */
export function singleSubpathItem(path: Path, tolerance: number): SubpathItem | null {
  const segments = segmentsOf(path);
  if (segments === null || segments.length === 0) return null;
  let moves = 0;
  for (const segment of segments) {
    if (segment instanceof Move) moves += 1;
    if (moves > 1) return null;
  }
  const coords = sampleSegments(path, segments, tolerance);
  const poly = polygonFromCoords(coords);
  return poly && { poly, signed_area: signedRingArea(coords) };
}

/** The subpaths of a path, or none after an error. */
export function subpathsOf(path: Path): Subpath[] {
  try {
    return [...path.asSubpaths()];
  } catch (error) {
    if (isException(error)) return [];
    throw error;
  }
}

/** The polygon of each subpath. Subpaths that raise an error or have no area are left out. */
export function subpathItems(path: Path, tolerance: number): SubpathItem[] {
  const items: SubpathItem[] = [];
  for (const subpath of subpathsOf(path)) {
    let coords: Coordinate[];
    let poly: Geometry | null;
    try {
      coords = samplePath(new Path(subpath), tolerance);
      poly = polygonFromCoords(coords);
    } catch (error) {
      if (isException(error)) continue;
      throw error;
    }
    if (poly !== null) items.push({ poly, signed_area: signedRingArea(coords) });
  }
  return items;
}
