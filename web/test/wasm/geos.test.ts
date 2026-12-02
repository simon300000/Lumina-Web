// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Construction rules, errors and memory. Expected values were printed by Shapely 2.2.0.
 *
 * Allocation failures, fixed before the binding was changed for them (2026-12-02):
 * - A failed allocation that the binding or GEOS's C API can detect raises MemoryError,
 *   never a ShapelyError. It must not look like None, an empty result or a shorter result.
 * - A null result means None only when no allocation failed.
 * - Every native buffer is freed exactly once, also when copying it fails.
 * - Results and error texts do not change when no allocation fails.
 * Failures cannot be caused reliably here, so the first three rules are checked by code
 * review only. The tests check the last rule and repeated calls.
 */
import { beforeAll, expect, test } from "vitest";
import {
  MemoryError, PyTypeError, RuntimeError, ValueError, deserializeError, serializeError,
} from "../../src/engine/errors.ts";
import * as g from "../../src/wasm/geos.ts";

beforeAll(() => g.initGeos());

function thrown(action: () => unknown): [string, string] {
  try {
    action();
  } catch (error) {
    return [(error as Error).name, (error as Error).message];
  }
  throw new Error("did not throw");
}

test("module version", () => {
  expect(g.geosVersionString()).toBe("3.14.1");
});

test("lines and rings", () => {
  expect(thrown(() => new g.LineString([[0, 0]]))).toEqual([
    "GEOSException", "IllegalArgumentException: point array must contain 0 or >1 elements\n",
  ]);
  expect(thrown(() => new g.LinearRing([[0, 0], [1, 1]]))).toEqual([
    "ValueError", "A linearring requires at least 4 coordinates.",
  ]);
  expect(thrown(() => new g.Polygon([[NaN, 0], [1, 0], [1, 1]]))).toEqual([
    "GEOSException", "IllegalArgumentException: Points of LinearRing do not form a closed linestring",
  ]);
  expect(thrown(() => new g.Polygon([], [[[0, 0], [1, 0], [1, 1]]]))).toEqual([
    "GEOSException", "IllegalArgumentException: shell is empty but holes are not",
  ]);
  // Three points are always closed, even when the ends are already equal.
  expect([...new g.Polygon([[0, 0], [1, 0], [0, 0]]).rings[0]!]).toEqual([0, 0, 1, 0, 0, 0, 0, 0]);
  expect(new g.Polygon(Float64Array.of(0, 0, 1, 0, 1, 1), []).exterior.coords).toEqual([[0, 0], [1, 0], [1, 1], [0, 0]]);
  const polygon = g.box(0, 0, 1, 1);
  expect(new g.Polygon(polygon)).toBe(polygon);
  expect(new g.LinearRing(polygon.exterior)).toBeInstanceOf(g.LinearRing);
  expect(thrown(() => new g.LinearRing(new g.LineString([[0, 0], [0, 0]])))).toEqual([
    "TopologicalError", "An input LineString must be valid.",
  ]);
});

test("constructed geometries own their coordinates", () => {
  const xy = Float64Array.of(0, 0, 1, 0, 1, 1, 0, 0);
  const line = new g.LineString(xy);
  xy[0] = 99;
  expect(line.xy[0]).toBe(0);
});

test("empty geometries", () => {
  const empty = new g.Polygon();
  expect([empty.isEmpty, empty.area, empty.bounds, empty.exterior.geomType]).toEqual([
    true, 0, [NaN, NaN, NaN, NaN], "LinearRing",
  ]);
  expect(new g.Polygon([]).isEmpty).toBe(true);
  expect(new g.Point().x).toBeNaN();
  expect(g.getParts(empty)).toEqual([empty]);
  expect(g.getParts([null, new g.Point(1, 2), new g.MultiPoint()])).toEqual([new g.Point(1, 2)]);
  expect(g.unionAll([]).geomType).toBe("GeometryCollection");
  expect(g.boundary(new g.GeometryCollection())).toBeNull();
  expect(g.getPrecision(null)).toBeNaN();
  expect(g.translate(empty, 1)).toBe(empty);
});

test("collections", () => {
  const unit = g.box(0, 0, 1, 1);
  expect(new g.MultiPolygon([unit, new g.Polygon(), null]).geoms).toEqual([unit]);
  expect(g.multipolygons([unit, null, new g.Polygon()]).geoms).toHaveLength(2);
  expect(new g.GeometryCollection([null, unit, new g.Polygon()]).geoms).toHaveLength(2);
  expect(new g.GeometryCollection(new g.MultiPolygon([unit])).geoms).toEqual([unit]);
  expect(new g.MultiPolygon([unit])).not.toBeInstanceOf(g.GeometryCollection);
  expect(thrown(() => new g.MultiPolygon([new g.MultiPolygon([unit])]))).toEqual([
    "ValueError", "Sequences of multi-polygons are not valid arguments",
  ]);
  expect(thrown(() => new g.MultiPolygon([new g.Point(0, 0)]))).toEqual([
    "ValueError", "Input must be valid Polygon objects or sequences of (shell, holes) tuples, got a Point",
  ]);
  expect(thrown(() => g.multipolygons([unit, new g.Point(0, 0)]))).toEqual([
    "TypeError", "One of the Geometry inputs is of incorrect geometry type.",
  ]);
});

test("precision models stay with each part", () => {
  const fixed = g.setPrecision(g.box(0, 0, 5.3, 5.3), 0.5);
  expect(g.getPrecision(fixed)).toBe(0.5);
  expect(g.getPrecision((fixed as g.Polygon).exterior)).toBe(0.5);
  const multi = new g.MultiPolygon([fixed]);
  expect([g.getPrecision(multi), g.getPrecision(multi.geoms[0]!)]).toEqual([0, 0.5]);
  expect(g.getPrecision(g.scale(fixed, 2, 2))).toBe(0);
  expect(g.getPrecision(fixed.buffer(1))).toBe(0.5);
  expect(g.getPrecision(g.unionAll([fixed, fixed]))).toBe(0.5);
});

test("argument errors", () => {
  const unit = g.box(0, 0, 1, 1);
  expect(thrown(() => unit.buffer(Infinity))).toEqual(["ValueError", "buffer distance must be finite"]);
  expect(thrown(() => unit.buffer(1, { mitreLimit: 0 }))).toEqual([
    "ValueError", "Cannot compute offset from zero-length line segment",
  ]);
  expect(thrown(() => g.buffer(unit, 1, { capStyle: "x" as "flat" }))[1]).toMatch(/^'x' is not a valid option/);
  expect(thrown(() => g.setPrecision(unit, 1, "x" as "pointwise"))[1]).toMatch(/^'x' is not a valid option/);
  expect(thrown(() => g.makeValid(unit, { method: "x" as "linework" }))).toEqual(["ValueError", "Unknown method: x"]);
  expect(thrown(() => g.makeValid(unit, { keepCollapsed: false }))).toEqual([
    "ValueError", "The 'linework' method does not support 'keep_collapsed=False'",
  ]);
  expect(thrown(() => g.nearestPoints(new g.Point(), unit))).toEqual(["ValueError", "The first input geometry is empty"]);
  expect(thrown(() => g.fromWkb(new TextEncoder().encode("abc")))).toEqual([
    "GEOSException", "ParseException: Unexpected EOF parsing WKB",
  ]);
  expect(thrown(() => g.fromWkt("zz"))).toEqual(["GEOSException", "ParseException: Unknown type: 'ZZ'"]);
  expect(thrown(() => g.intersection([unit, unit], [unit, unit, unit]))[0]).toBe("ValueError");
  expect(thrown(() => g.shape({ type: "X", coordinates: [[1]] }))).toEqual([
    "GeometryTypeError", "Unknown geometry type: 'x'",
  ]);
  expect(thrown(() => g.fromWkt("POINT Z (1 2 3)"))).toEqual(["Error", "Only 2D geometries are supported"]);
});

test("arrays keep None and broadcast scalars", () => {
  const unit = g.box(0, 0, 1, 1);
  expect(g.intersection([unit, null], unit).map((part) => part?.area)).toEqual([1, undefined]);
  expect(g.buffer(unit, [0, NaN, 1]).map((part) => part === null)).toEqual([false, true, false]);
  expect(g.predicate("intersects", [unit, null], unit)).toEqual([true, false]);
  expect(g.predicate("intersects", unit, null)).toBe(false);
  expect(g.intersection(unit, unit, NaN)).toBeNull();
  expect([...g.area([null, unit])]).toEqual([NaN, 1]);
  expect(g.isValid([null, unit])).toEqual([false, true]);
  expect([...g.distance([unit, null], new g.Point(2, 0))]).toEqual([1, NaN]);
  expect(g.intersection([], [])).toEqual([]);
});

test("ragged arrays, GeoJSON, WKB and WKT", () => {
  const [multi, empty] = g.multipolygonsFromRaggedArray(Float64Array.of(0, 0, 1, 0, 1, 1), [[0, 3], [0, 1], [0, 1, 1]]);
  expect(multi!.geoms[0]!.exterior.coords).toEqual([[0, 0], [1, 0], [1, 1], [0, 0]]);
  expect(empty!.isEmpty).toBe(true);
  expect(thrown(() => g.multipolygonsFromRaggedArray(Float64Array.of(0, 0, 1, 1), [[0, 2], [0, 1], [0, 1]]))).toEqual([
    "ValueError", "A linearring requires at least 4 coordinates.",
  ]);
  expect(g.shape({ type: "Polygon", coordinates: [] }).isEmpty).toBe(true);
  expect(g.shape({ type: "MultiPolygon", coordinates: [[[[0, 0], [1, 0], [1, 1]]]] }).area).toBe(0.5);
  const wkt = g.fromWkt("GEOMETRYCOLLECTION (POLYGON ((0 0, 1 0, 1 1, 0 0)), POINT (1 2))");
  expect(g.equalsIdentical(g.fromWkb(g.toWkbHex(wkt)), wkt)).toBe(true);
  expect(g.equalsIdentical(wkt, g.normalize(wkt))).toBe(false);
  expect(g.explainValidity(g.fromWkt("POLYGON ((0 0, 1 1, 1 0, 0 1, 0 0))"))).toBe("Self-intersection[0.5 0.5]");
});

test("batches survive structured cloning with precision and SRID", () => {
  const input = [g.setPrecision(g.box(0, 0, 2, 2), 0.5), null, g.fromWkb("0103000020E610000000000000")];
  const [first, missing, last] = g.decodeGeometries(structuredClone(g.encodeGeometries(input)));
  expect([g.getPrecision(first!), missing, last!.srid]).toEqual([0.5, null, 4326]);
  expect(g.equalsIdentical(first!, input[0]!)).toBe(true);
});

test("every call frees its native memory, also after errors", () => {
  const ring = Float64Array.from({ length: 20_000 }, (_, index) => {
    const angle = (Math.floor(index / 2) / 10_000) * 2 * Math.PI;
    return index % 2 === 0 ? 100 * Math.cos(angle) : 100 * Math.sin(angle);
  });
  const shape = new g.Polygon(ring);
  const bowtie = new g.Polygon([[0, 0], [1, 1], [1, 0], [0, 1]]);
  const work = (): void => {
    g.unionAll([shape, g.box(0, 0, 150, 150)]);
    g.withSTRtree([shape, bowtie], (tree) => tree.query([shape], "intersects"));
    g.withSTRtree([shape], (tree) => tree.queryNearest([bowtie]));
    g.containsXY(shape, [0, 1], [0, 1]);
    g.fromWkb(g.toWkb(shape));
    g.explainValidity(bowtie);
    g.setPrecision(shape, 0.001);
    expect(() => g.intersection(bowtie, g.box(0, 0, 1, 1))).toThrow("TopologyException");
    expect(() => g.fromWkb(new Uint8Array(40_000))).toThrow(g.GEOSException);
  };
  for (let round = 0; round < 5; round += 1) work();
  const before = g.geosMemoryBytes();
  for (let round = 0; round < 60; round += 1) work();
  expect(g.geosMemoryBytes()).toBe(before);
});

test("except clauses also work after an error crossed a Worker boundary", () => {
  const caught = (action: () => unknown): Error => {
    try {
      action();
    } catch (error) {
      return error as Error;
    }
    throw new Error("did not throw");
  };
  const bowtie = new g.Polygon([[0, 0], [1, 1], [1, 0], [0, 1]]);
  const shapely = [g.GEOSException, g.GeometryTypeError, g.TopologicalError];
  // [error, its class]. Shapely 2.2.0: each class directly extends ShapelyError, which extends Exception.
  const cases = [
    [caught(() => g.intersection(bowtie, g.box(0, 0, 1, 1))), g.GEOSException],
    [caught(() => g.shape({ type: "X", coordinates: [[1]] })), g.GeometryTypeError],
    [caught(() => new g.LinearRing(new g.LineString([[0, 0], [0, 0]]))), g.TopologicalError],
    [caught(() => bowtie.buffer(Infinity)), ValueError],
    [caught(() => g.multipolygons([bowtie, new g.Point(0, 0)])), PyTypeError],
    [caught(() => g.multipoints([bowtie])), PyTypeError],
    [caught(() => g.unionAll([{} as g.Geometry])), PyTypeError],
    [caught(() => (null as unknown as g.Point).x), TypeError], // a bug
  ] as const;
  expect(caught(() => g.unionAll([{} as g.Geometry])).message).toBe(
    "One of the arguments is of incorrect type. Please provide only Geometry objects.",
  );
  for (const [error, type] of cases) {
    for (const item of [error, deserializeError(structuredClone(serializeError(error)))]) {
      expect([item.name, item.message]).toEqual([error.name, error.message]);
      for (const other of shapely) expect(item instanceof other).toBe(other === type);
      expect(item instanceof g.ShapelyError).toBe((shapely as readonly unknown[]).includes(type));
      expect(item instanceof ValueError).toBe(type === ValueError);
      expect(item instanceof PyTypeError).toBe(type === PyTypeError);
      expect(item instanceof RuntimeError || item instanceof MemoryError).toBe(false);
      if (type !== TypeError) expect(item instanceof TypeError).toBe(false);
    }
  }
});
