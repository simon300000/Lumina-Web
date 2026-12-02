// SPDX-License-Identifier: AGPL-3.0-only

/** Applies the rules of legacy_svg.test.ts. This has no access to files, so browser tests can use it too. */
import {
  type Geometry, type MaybeGeometry, MultiLineString, MultiPolygon, Point, Polygon, distance, symmetricDifference,
} from "../../src/wasm/geos.ts";

/** geometry_defaults and float64_math_functions of tests/fixtures/tolerances.json. */
export const MAX_HAUSDORFF_MM = 1e-4;
export const MAX_AREA_REL = 1e-6;
export const MAX_AREA_ABS_MM2 = 1e-6;
export const MAX_SYMMETRIC_DIFFERENCE = 1e-6;
export const MAX_MATH = 1e-12;

/** Numbers of the references: NaN and infinity are strings. */
export const num = (value: unknown): number =>
  value === "nan" ? NaN : value === "inf" ? Infinity : value === "-inf" ? -Infinity : value as number;

export const sameNumber = (a: number, b: number): boolean => a === b || (Number.isNaN(a) && Number.isNaN(b));

export function closeNumber(a: number, b: number): boolean {
  if (sameNumber(a, b)) return true;
  const error = Math.abs(a - b);
  return error <= MAX_MATH || error <= MAX_MATH * Math.abs(b);
}

const lines = (geometry: Geometry): readonly Float64Array[] =>
  geometry instanceof Polygon ? geometry.rings : [(geometry as unknown as { xy: Float64Array }).xy];
const partsOf = (geometry: Geometry): readonly Geometry[] | undefined =>
  (geometry as unknown as { geoms?: readonly Geometry[] }).geoms;

/** Whether the structure and all coordinates are identical. */
export function identical(a: MaybeGeometry, b: MaybeGeometry): boolean {
  if (a === null || b === null) return a === b;
  if (a.geomType !== b.geomType) return false;
  const [left, right] = [partsOf(a), partsOf(b)];
  if (left && right) return left.length === right.length && left.every((part, i) => identical(part, right[i]!));
  const [x, y] = [lines(a), lines(b)];
  return x.length === y.length && x.every((line, i) =>
    line.length === y[i]!.length && line.every((value, k) => sameNumber(value, y[i]![k]!)));
}

/** The largest movement of a vertex when both parts have the same vertices in the same order. */
function largestMovement(a: Geometry, b: Geometry): number {
  const [x, y] = [lines(a), lines(b)];
  if (x.length !== y.length) return Infinity;
  let result = 0;
  for (let i = 0; i < x.length; i += 1) {
    if (x[i]!.length !== y[i]!.length) return Infinity;
    for (let k = 0; k < x[i]!.length; k += 2) {
      if (sameNumber(x[i]![k]!, y[i]![k]!) && sameNumber(x[i]![k + 1]!, y[i]![k + 1]!)) continue;
      const moved = Math.hypot(x[i]![k]! - y[i]![k]!, x[i]![k + 1]! - y[i]![k + 1]!);
      if (!(moved <= result)) result = moved;
    }
  }
  return result;
}

/** The largest distance from a vertex or the middle of an edge of `a` to the boundary of `b`. */
/**
 * The largest distance between the boundaries of two polygonal geometries (also multi-part), sampled at vertices
 * and segment midpoints, in both directions.
 */
export function boundaryDistance(a: Geometry, b: Geometry): number {
  const rings = (geometry: Geometry): Float64Array[] =>
    partsOf(geometry)?.flatMap(rings) ?? (geometry.isEmpty ? [] : [...lines(geometry)]);
  const directed = (from: Geometry, to: Geometry): number => {
    const samples: Point[] = [];
    for (const line of rings(from)) {
      for (let k = 0; k < line.length; k += 2) {
        samples.push(new Point(line[k]!, line[k + 1]!));
        if (k > 0) samples.push(new Point((line[k]! + line[k - 2]!) / 2, (line[k + 1]! + line[k - 1]!) / 2));
      }
    }
    return samples.length === 0 ? 0 : Math.max(...distance(samples, new MultiLineString(rings(to))));
  };
  return Math.max(directed(a, b), directed(b, a));
}

function directedDistance(a: Geometry, b: Geometry): number {
  const samples: Point[] = [];
  for (const line of lines(a)) {
    for (let k = 0; k < line.length; k += 2) {
      samples.push(new Point(line[k]!, line[k + 1]!));
      if (k > 0) samples.push(new Point((line[k]! + line[k - 2]!) / 2, (line[k + 1]! + line[k - 1]!) / 2));
    }
  }
  const boundary = b instanceof Polygon ? new MultiLineString([...b.rings]) : b;
  return samples.length === 0 ? 0 : Math.max(...distance(samples, boundary));
}

/** The first rule that a geometry breaks, or null. `mm` is the number of millimetres per unit. */
export function geometryDifference(
  actual: MaybeGeometry, wanted: MaybeGeometry, mm: number, path = "",
): string | null {
  if (actual === null || wanted === null) {
    return actual === wanted ? null : `${path} ${actual?.geomType ?? null} / ${wanted?.geomType ?? null}`;
  }
  if (actual === wanted || identical(actual, wanted)) return null;
  if (actual.geomType !== wanted.geomType) return `${path} type ${actual.geomType} / ${wanted.geomType}`;
  if (actual.isEmpty !== wanted.isEmpty) return `${path} empty ${actual.isEmpty} / ${wanted.isEmpty}`;
  if (actual.isValid !== wanted.isValid) return `${path} valid ${actual.isValid} / ${wanted.isValid}`;
  const [left, right] = [partsOf(actual), partsOf(wanted)];
  if (left && right) {
    if (left.length !== right.length) return `${path} ${left.length} / ${right.length} parts`;
    for (let i = 0; i < left.length; i += 1) {
      const found = geometryDifference(left[i]!, right[i]!, mm, `${path}/part${i}`);
      if (found !== null) return found;
    }
    return null;
  }
  if (lines(actual).length !== lines(wanted).length) {
    return `${path} ${lines(actual).length} / ${lines(wanted).length} rings`;
  }
  const area = wanted.area * mm * mm;
  const areaError = Math.abs(actual.area - wanted.area) * mm * mm;
  if (!(areaError <= MAX_AREA_ABS_MM2 || areaError <= MAX_AREA_REL * area || sameNumber(actual.area, wanted.area))) {
    return `${path} area differs by ${areaError} mm2 of ${area}`;
  }
  let moved = largestMovement(actual, wanted) * mm;
  const bound = 2 * moved * (wanted.length * mm + moved);
  if (!(moved <= MAX_HAUSDORFF_MM)) {
    moved = Math.max(directedDistance(actual, wanted), directedDistance(wanted, actual)) * mm;
    if (!(moved <= MAX_HAUSDORFF_MM)) return `${path} distance ${moved} mm`;
  }
  if (wanted instanceof Polygon && wanted.isValid && !(bound <= MAX_SYMMETRIC_DIFFERENCE * area)) {
    const difference = symmetricDifference(actual, wanted).area * mm * mm;
    if (!(difference <= MAX_SYMMETRIC_DIFFERENCE * area)) {
      return `${path} symmetric difference ${difference} mm2 of ${area}`;
    }
  }
  return null;
}

/**
 * The first difference in ownership between two lists of clipped shapes, or null. Shapes overlap only by rounding, so
 * a point further than the limit from every boundary has at most one owner in the reference.
 */
export function ownershipDifference(
  actual: readonly Geometry[], wanted: readonly Geometry[], mm: number, grid = 16,
): string | null {
  const limit = MAX_HAUSDORFF_MM / mm;
  const inside = (shape: Geometry, point: Point): boolean => {
    const [minx, miny, maxx, maxy] = shape.bounds;
    return point.x >= minx && point.x <= maxx && point.y >= miny && point.y <= maxy && shape.intersects(point);
  };
  const edge = (shapes: readonly Geometry[], point: Point): boolean => shapes.some((shape) => {
    const [minx, miny, maxx, maxy] = shape.bounds;
    if (!(point.x >= minx - limit && point.x <= maxx + limit && point.y >= miny - limit && point.y <= maxy + limit)) {
      return false;
    }
    const boundary = shape.boundary;
    return boundary !== null && !boundary.isEmpty && boundary.distance(point) <= limit;
  });
  const owners = (shapes: readonly Geometry[], point: Point): string =>
    shapes.flatMap((shape, index) => (inside(shape, point) ? [index] : [])).join();
  const check = (point: Point): string | null => {
    if (edge(wanted, point)) return null;
    const [a, b] = [owners(actual, point), owners(wanted, point)];
    return a === b ? null : `point ${point.x},${point.y} belongs to [${a}] / [${b}]`;
  };

  const areas = wanted.filter((shape) => shape.area > 0 && shape.isValid);
  if (areas.length === 0) return null;
  for (const shape of areas) {
    const found = shape instanceof Polygon || shape instanceof MultiPolygon ? check(shape.representativePoint()) : null;
    if (found !== null) return found;
  }
  const bounds = areas.map((shape) => shape.bounds);
  const [minx, miny, maxx, maxy] = [0, 1, 2, 3].map((k) =>
    bounds.reduce((value, item) => (k < 2 ? Math.min(value, item[k]!) : Math.max(value, item[k]!)), bounds[0]![k]!)) as
    [number, number, number, number];
  for (let i = 0; i < grid; i += 1) {
    for (let k = 0; k < grid; k += 1) {
      const found = check(new Point(minx + (maxx - minx) * (i + 0.5) / grid, miny + (maxy - miny) * (k + 0.5) / grid));
      if (found !== null) return found;
    }
  }
  return null;
}
