// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares geos.ts with Shapely 2.2.0 / GEOS 3.14.1 (macOS arm64 wheel).
 *
 * Acceptance, fixed before the first comparison:
 * - Everything except buffers: exact. Same types, nesting, part, ring and point
 *   order, coordinates (===, NaN equal to NaN), SRIDs, precision grids, booleans,
 *   index order, error type and error text. GEOS is the same source built without
 *   FMA on both sides, and these operations only use + - * / sqrt and rounding.
 * - Buffers use libm (sin, cos, atan2), which differs between platforms:
 *   same type, part, hole and validity; bounds within BOUNDS_ULPS ulps of the
 *   largest coordinate; symmetric difference at most that distance times the
 *   perimeter.
 */
import { beforeAll, expect, test } from "vitest";
import * as g from "../../src/wasm/geos.ts";
import { readJson, readNpz, readPool } from "./geos_fixtures.ts";

const BOUNDS_ULPS = 16;
/** tests/fixtures/tolerances.json was added after the first comparison; its limits are checked too. */
const tolerances = readJson<{
  N: { geometry_defaults: Record<
    "max_hausdorff" | "max_area_rel" | "max_area_abs_mm2" | "max_symmetric_difference_area_ratio", number
  > };
}>("../tolerances.json");

interface Case {
  op: string;
  a?: number;
  b?: number;
  group?: number[];
  grid?: number | null;
  mode?: g.SetPrecisionMode;
  name?: string;
  tolerance?: number;
  preserve?: boolean;
  distance?: number;
  quad_segs?: number;
  cap_style?: "round" | "flat" | "square";
  join_style?: "round" | "mitre" | "bevel";
  mitre_limit?: number;
  single_sided?: boolean;
  result?: number;
  value?: unknown;
  error?: [string, string];
}

const { names, cases } = readJson<{ names: string[]; cases: Case[] }>("geometry.json");
const arrays = readNpz("geometry.npz");
const source = readPool(arrays, "source");
const expected = readPool(arrays, "result");

beforeAll(async () => {
  await g.initGeos();
});

function number(value: number): number | string {
  return Number.isFinite(value) ? value : Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
}

function measure(a: g.Geometry): unknown {
  return {
    type: a.geomType, area: number(a.area), length: number(a.length), bounds: a.bounds.map(number),
    empty: a.isEmpty, valid: a.isValid, simple: a.isSimple, reason: g.explainValidity(a),
    precision: number(g.getPrecision(a)), srid: g.getSrid(a),
    coordinates: g.getNumCoordinates(a), parts: g.getParts(a).length,
    closed: a instanceof g.LineString ? a.isClosed : a instanceof g.MultiLineString ? a.geoms.every((p) => p.isClosed) : false,
    ring: a instanceof g.LineString ? a.isRing : false,
    wkb: g.toWkbHex(a), wkb_be: g.toWkbHex(a, { byteOrder: 0, outputDimension: 2, includeSrid: true }),
  };
}

function run(c: Case): unknown {
  const a = c.a === undefined ? null : source[c.a]!;
  const b = c.b === undefined ? null : source[c.b]!;
  const group = (c.group ?? []).map((index) => source[index]!);
  const grid = c.grid ?? undefined;
  switch (c.op) {
    case "boundary": return g.boundary(a);
    case "envelope": return a && a.envelope;
    case "convex_hull": return g.convexHull(a);
    case "centroid": return a && a.centroid;
    case "point_on_surface": return g.pointOnSurface(a);
    case "normalize": return g.normalize(a);
    case "orient": return g.orientPolygons([a])[0];
    case "orient_cw": return g.orientPolygons([a], { exteriorCw: true })[0];
    case "make_valid": return g.makeValid([a])[0];
    case "make_valid_structure": return g.makeValid([a], { method: "structure" })[0];
    case "make_valid_structure_drop": return g.makeValid([a], { method: "structure", keepCollapsed: false })[0];
    case "minimum_rotated_rectangle": return a && a.minimumRotatedRectangle;
    case "constrained_delaunay": return g.constrainedDelaunayTriangles(a);
    case "unary_union": return g.unionAll(a);
    case "simplify": return g.simplify(a, c.tolerance!, c.preserve);
    case "set_precision": return g.setPrecision(a, c.grid!, c.mode);
    case "measure": return measure(a!);
    case "buffer":
      return g.buffer(a, c.distance!, {
        quadSegs: c.quad_segs, capStyle: c.cap_style, joinStyle: c.join_style,
        mitreLimit: c.mitre_limit, singleSided: c.single_sided,
      });
    case "intersection": return g.intersection(a, b, grid);
    case "difference": return g.difference(a, b, grid);
    case "union": return g.union(a, b, grid);
    case "symmetric_difference": return g.symmetricDifference(a, b, grid);
    case "predicate": return g.predicate(c.name as g.PredicateName, a, b);
    case "prepared": return g.withPrepared(a!, (prepared) => prepared.test(c.name as g.PredicateName, b));
    case "equals_exact": return g.predicate("equals_exact", a, b, 1e-6);
    case "dwithin": return g.predicate("dwithin", a, b, 2);
    case "distance": return number(g.distance(a, b));
    case "nearest_points": return new g.MultiPoint(g.nearestPoints(a!, b!));
    case "union_all": return g.unionAll(group, grid);
    case "disjoint_subset_union_all": return g.disjointSubsetUnionAll(group);
    case "symmetric_difference_all": return g.symmetricDifferenceAll(group);
    case "intersection_all": return g.intersectionAll(group);
    case "polygonize": return g.polygonize(group);
    case "polygonize_cells": return g.polygonize(g.getParts(g.unionAll(g.boundary(group), 1)));
    case "scale": return g.scale(a!, 2.5, -0.3);
    case "scale_origin": return g.scale(a!, 0.1, 0.1, [0, 0]);
    case "translate": return g.translate(a!, 1.1, -2.2);
    case "rotate_origin": return g.rotate(a!, 90, [0, 0]);
    case "affine": return g.affineTransform(a!, [1.5, 0.2, -0.1, 0.7, 3.3, 4.4]);
    default: throw new Error(`unknown case ${c.op}`);
  }
}

function sameLine(actual: Float64Array, wanted: Float64Array): boolean {
  return actual.length === wanted.length
    && actual.every((value, index) => value === wanted[index] || (Number.isNaN(value) && Number.isNaN(wanted[index]!)));
}

function same(actual: unknown, wanted: g.MaybeGeometry): boolean {
  if (wanted === null || !(actual instanceof g.BaseGeometry)) return actual === wanted;
  if (actual.typeId !== wanted.typeId || actual.srid !== wanted.srid) return false;
  if (g.getPrecision(actual as g.Geometry) !== g.getPrecision(wanted)) return false;
  if (wanted instanceof g.Polygon) {
    const { rings } = actual as unknown as g.Polygon;
    return rings.length === wanted.rings.length && rings.every((ring, index) => sameLine(ring, wanted.rings[index]!));
  }
  if (wanted instanceof g.BaseMultipartGeometry) {
    const { geoms } = actual as unknown as g.GeometryCollection;
    return geoms.length === wanted.geoms.length && geoms.every((part, index) => same(part, wanted.geoms[index]!));
  }
  return sameLine((actual as unknown as g.Point).xy, wanted.xy);
}

function structure(geometry: g.Geometry): unknown {
  return [geometry.geomType, geometry.isValid, g.getParts(geometry).map((part) => (part as g.Polygon).rings.length).sort()];
}

function bufferProblem(actual: g.Geometry, wanted: g.Geometry): string | null {
  const [left, right] = [structure(actual), structure(wanted)].map((value) => JSON.stringify(value));
  if (left !== right) return `structure ${left} instead of ${right}`;
  if (wanted.isEmpty) return null;
  const largest = Math.max(...wanted.bounds.map(Math.abs));
  const limit = BOUNDS_ULPS * 2 ** (Math.floor(Math.log2(largest)) - 52);
  if (!actual.bounds.every((value, index) => Math.abs(value - wanted.bounds[index]!) <= limit)) {
    return `bounds ${actual.bounds.join()} instead of ${wanted.bounds.join()}`;
  }
  const difference = actual.symmetricDifference(wanted).area;
  if (difference > limit * wanted.length) return `symmetric difference ${difference}`;

  // The shared limits for geometry must hold as well.
  const shared = tolerances.N.geometry_defaults;
  if (difference > shared.max_symmetric_difference_area_ratio * wanted.area) {
    return `symmetric difference ratio ${difference / wanted.area}`;
  }
  const areaDifference = Math.abs(actual.area - wanted.area);
  if (areaDifference > Math.max(shared.max_area_rel * wanted.area, shared.max_area_abs_mm2)) {
    return `area difference ${areaDifference}`;
  }
  // The largest distance from a vertex of one boundary to the other boundary.
  const vertexDistance = (from: g.Geometry, to: g.Geometry): number =>
    Math.max(...g.distance(g.points(g.getCoordinates(from)), g.boundary(to)!));
  const hausdorff = Math.max(vertexDistance(actual, wanted), vertexDistance(wanted, actual));
  return hausdorff <= shared.max_hausdorff ? null : `boundary distance ${hausdorff}`;
}

const groups = new Map<string, Case[]>();
for (const c of cases) groups.set(c.op, [...(groups.get(c.op) ?? []), c]);

for (const [op, items] of groups) {
  test(`${op} (${items.length} cases)`, () => {
    const problems: string[] = [];
    let exact = 0;
    for (const c of items) {
      const { result, value, error, ...input } = c;
      const label = `${[c.a, c.b].filter((i) => i !== undefined).map((i) => names[i]).join(" ")} ${JSON.stringify(input)}`;
      let actual: unknown;
      let thrown: Error | undefined;
      try {
        actual = run(c);
      } catch (reason) {
        thrown = reason as Error;
      }
      if (error || thrown) {
        const got = thrown && [thrown.name, thrown.message];
        if (JSON.stringify(got) !== JSON.stringify(error)) {
          problems.push(`${label}: ${JSON.stringify(got)} instead of ${JSON.stringify(error ?? "a result")}`);
        } else exact += 1;
      } else if (result === undefined) {
        if (JSON.stringify(actual) !== JSON.stringify(value)) {
          problems.push(`${label}: ${JSON.stringify(actual)} instead of ${JSON.stringify(value)}`);
        } else exact += 1;
      } else if (same(actual, expected[result]!)) exact += 1;
      else if (op !== "buffer" || !actual) problems.push(`${label}: different geometry`);
      else {
        const problem = bufferProblem(actual as g.Geometry, expected[result]!);
        if (problem) problems.push(`${label}: ${problem}`);
      }
    }
    if (op === "buffer") console.log(`buffer: ${exact} of ${items.length} identical`);
    expect(problems.slice(0, 20), `${problems.length} problems`).toEqual([]);
  });
}
