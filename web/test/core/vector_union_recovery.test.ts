// SPDX-License-Identifier: AGPL-3.0-only
// safeUnionGeometries: ports the tests of upstream/tests/test_vector_union_geos_recovery_unit.py that only use
// core/vector_structure.py. The tests of its callers belong to vector_engine and vector_glb_preview.
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { MemoryError } from "../../src/engine/errors.ts";
import {
  GEOSException, type Geometry, GeometryCollection, LineString, Point, Polygon, box, initGeos, setPrecision, unionAll,
} from "../../src/wasm/geos.ts";
import { safeUnionGeometries } from "../../src/core/vector_structure.ts";

const warnings = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("../../src/api/structured_logging.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/api/structured_logging.ts")>();
  const logger = { debug() {}, info() {}, error() {}, warning: (_: string, extra: Record<string, unknown>) => warnings.push(extra) };
  return { ...original, getLogger: () => logger };
});

beforeAll(initGeos);
beforeEach(() => {
  warnings.length = 0;
});

const bowties = (): Geometry[] => [0, 0.5].map((x) => new Polygon([[x, 0], [x + 2, 2], [x + 2, 0], [x, 2]]));
const topologyError = (): never => {
  throw new GEOSException("TopologyException: found non-noded intersection");
};

test("recovers from a real topology exception", () => {
  expect(() => unionAll(bowties())).toThrow(GEOSException);
  const result = safeUnionGeometries(bowties(), { context: "test", polygonalOnly: true });
  expect(result.isValid && result.area > 0).toBe(true);
  expect(warnings).toMatchObject([{
    event: "vector_geometry_union_geos_fallback", error_type: "GEOSException", geometry_count: 2, context: "test",
  }]);
});

test("a fixed grid is used when repaired shapes still fail", () => {
  const grids: number[] = [];
  const result = safeUnionGeometries([box(0, 0, 1, 1), box(1, 0, 2, 1)], {
    context: "test", disjointUnionFn: null, unaryUnionFn: topologyError,
    unionAllFn: (items, grid) => {
      grids.push(grid);
      return unionAll(items, grid);
    },
  });
  expect(result.area).toBeCloseTo(2, 4);
  expect(grids).toEqual([1e-7]);
});

test("valid geometry is exact and logs nothing, also on the disjoint path", () => {
  const items = [box(0, 0, 1.123456789, 1), null, new Polygon(), box(2, 0, 3, 1)];
  for (const allowDisjointFastPath of [false, true]) {
    const result = safeUnionGeometries(items, { context: "test", allowDisjointFastPath });
    expect(result.area).toBeCloseTo(2.123456789, 9);
  }
  expect(warnings).toEqual([]);
  expect(safeUnionGeometries([null], { context: "test" }).isEmpty).toBe(true);
});

test("other errors are not caught", () => {
  expect(() => safeUnionGeometries([box(0, 0, 1, 1)], {
    context: "test",
    unaryUnionFn: () => {
      throw new MemoryError("out of memory");
    },
  })).toThrow(MemoryError);
});

test("integer grids become coarser, and buffer(0) comes last", () => {
  const items = [box(0, 0, 10, 10), box(10, 0, 20, 10)].map((item) => setPrecision(item, 1));
  const grids: number[] = [];
  const result = safeUnionGeometries(items, {
    context: "test", respectUniformPrecision: true,
    unionAllFn: (parts, grid) => {
      grids.push(grid);
      return grid === 1 ? topologyError() : unionAll(parts, grid);
    },
  });
  expect(result.area).toBeCloseTo(200, 0);
  expect(grids).toEqual([1, 1, 1, 2]);

  let calls = 0;
  const buffered = safeUnionGeometries(items, {
    context: "test", respectUniformPrecision: true,
    unionAllFn: (parts, grid) => {
      calls += 1;
      return calls <= 6 ? topologyError() : unionAll(parts, grid);
    },
  });
  expect(buffered.isValid && !buffered.isEmpty).toBe(true);
  expect(calls).toBe(7);

  calls = 0;
  expect(() => safeUnionGeometries(items, {
    context: "test", respectUniformPrecision: true,
    unionAllFn: () => {
      calls += 1;
      return topologyError();
    },
  })).toThrow(GEOSException);
  expect(calls).toBe(1 + 5 + 5);
});

test("polygonalOnly drops points and lines", () => {
  const line = new LineString([[0, 0], [10, 0]]);
  const point = new Point(5, 5);
  const options = { context: "test", polygonalOnly: true };
  expect(safeUnionGeometries([line, point], options).isEmpty).toBe(true);
  const cleaned = safeUnionGeometries([new GeometryCollection([box(0, 0, 4, 4), line, point]), line], options);
  expect(cleaned.geomType).toMatch(/Polygon$/);
  expect(cleaned.area).toBeCloseTo(16, 6);
});
