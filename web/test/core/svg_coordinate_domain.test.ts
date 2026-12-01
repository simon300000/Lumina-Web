// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares svg_coordinate_domain.ts with upstream (Shapely 2.2.0, lumina-svg-core 0.3.5).
 *
 * Acceptance, fixed before the first comparison:
 * - With the recorded desktop kernel results: the arguments of every kernel call, the
 *   returned geometries, the metrics and the errors are exactly the same.
 *   No tolerance is applied.
 * The tests with the WebAssembly kernel belong to svg-core and are not here.
 */
import { beforeAll, describe, expect, test } from "vitest";
import {
  type PrintGridKernel, PRINT_GRID_KEY, SvgCoordinateDomain, ownershipQueryView,
  projectPrintRegions, shouldMirrorVectorExport,
} from "../../src/core/svg_coordinate_domain.ts";
import { ValueError } from "../../src/engine/errors.ts";
import * as g from "../../src/wasm/geos.ts";
import { readJson, readNpz, readPool } from "../wasm/geos_fixtures.ts";

type NativeRegions = ReturnType<PrintGridKernel["canonicalizeGridRegions"]>;
interface Call {
  name: string;
  units: number | null;
  input: number[][][];
  output?: [number[], number[][]][][];
  error?: [string, string];
}
interface Case {
  name: string;
  mode: "metrics" | "owned" | "overlapping";
  mm_per_unit: number;
  grid_mm: number;
  input: number[];
  output?: number[];
  metrics?: Record<string, number>;
  error?: [string, string];
  calls: Call[];
}
interface Fields {
  source_grid_size: number; source_mm_per_unit: number; source_bbox: g.Bounds; version?: number;
  frame_origin_mm?: [number, number]; frame_extent_mm?: [number, number];
}

const root = "../vector_projection/";
const fixture = readJson<{
  cases: Case[];
  domains: { fields: Fields; value?: unknown; error?: [string, string] }[];
  mirrors: [string, string, boolean, boolean][];
}>(`${root}cases.json`);
const pool = readPool(readNpz(`${root}geometry.npz`), "pool");

beforeAll(() => g.initGeos());

function replay(calls: readonly Call[]): { kernel: PrintGridKernel; used: () => number } {
  let next = 0;
  const answer = (name: string, regions: readonly (readonly Float64Array[])[], units: number | null): NativeRegions => {
    const call = calls[next++]!;
    expect([name, units, regions.map((rings) => rings.map((ring) => [...ring]))]).toEqual([
      call.name, call.units, call.input,
    ]);
    if (call.error) {
      expect(call.error[0]).toBe("ValueError");
      throw new ValueError(call.error[1]);
    }
    return call.output!.map((region) =>
      region.map(([shell, holes]) => [Float64Array.from(shell), holes.map((hole) => Float64Array.from(hole))]));
  };
  return {
    kernel: {
      projectRegionsToGrid: (regions, units) => answer("project", regions, units),
      canonicalizeGridRegions: (regions) => answer("canonicalize", regions, null),
    },
    used: () => next,
  };
}

function run(c: Case, kernel: PrintGridKernel): { output?: g.Geometry[]; metrics: Record<string, number>; error?: unknown } {
  const metrics: Record<string, number> = {};
  try {
    const output = projectPrintRegions(c.input.map((index) => pool[index]!), {
      kernel, mmPerUnit: c.mm_per_unit, gridMm: c.grid_mm,
      metrics: c.mode === "metrics" ? metrics : null, resolveOwnership: c.mode !== "overlapping",
    });
    return { output, metrics };
  } catch (error) {
    return { metrics, error: [(error as Error).name, (error as Error).message] };
  }
}

describe.each(fixture.cases)("$name ($mode)", (c) => {
  const expected = c.output?.map((index) => pool[index]!);

  test("recorded kernel", () => {
    const { kernel, used } = replay(c.calls);
    const result = run(c, kernel);
    expect(result.error).toEqual(c.error);
    expect(used()).toBe(c.calls.length);
    expect(result.metrics).toEqual(c.metrics ?? {});
    expect(result.output && g.encodeGeometries(result.output)).toEqual(expected && g.encodeGeometries(expected));
  });
});

test("coordinate domains", () => {
  for (const { fields, value, error } of fixture.domains) {
    let actual: unknown;
    let thrown: unknown;
    try {
      const domain = new SvgCoordinateDomain({
        sourceGridSize: fields.source_grid_size, sourceMmPerUnit: fields.source_mm_per_unit,
        sourceBbox: fields.source_bbox, version: fields.version,
        frameOriginMm: fields.frame_origin_mm, frameExtentMm: fields.frame_extent_mm,
      });
      actual = [domain.gridSize, domain.sourceUnitsPerUnit, domain.mmPerUnit, [...domain.bbox]];
    } catch (reason) {
      thrown = [(reason as Error).name, (reason as Error).message];
    }
    expect([actual, thrown]).toEqual([value, error]);
  }
});

test("mirror rule", () => {
  for (const [structure, color, enableRelief, expected] of fixture.mirrors) {
    expect(shouldMirrorVectorExport(structure, color, { enableRelief })).toBe(expected);
  }
});

test("restorePrecision keeps vertices and rejects off-grid geometry", () => {
  const domain = new SvgCoordinateDomain({
    sourceGridSize: 9.728e-9, sourceMmPerUnit: 190 / 9728, sourceBbox: [0, 0, 9728, 6376],
  });
  const source = g.scale(g.box(0, 0, 10, 10), domain.gridSize, domain.gridSize, [0, 0]);
  const restored = domain.restorePrecision(g.fromWkb(g.toWkb(source)));
  expect(g.getPrecision(restored)).toBe(domain.gridSize);
  expect(g.getCoordinates(restored)).toEqual(g.getCoordinates(source));
  expect(domain.restorePrecision(restored)).toBe(restored);
  expect(domain.restorePrecision(null)).toBeNull();
  expect(() => domain.restorePrecision(new g.Polygon([[0, 0], [0.3, 0], [0, 0.3]]))).toThrow(
    "SVG topology is not on its declared coordinate grid",
  );
  const record = { geometry: source, print_geometry: g.box(0, 0, 2, 2), [PRINT_GRID_KEY]: 0.0001 };
  const [copy] = domain.restoreRecords([record]);
  expect([g.getPrecision(copy!.geometry), g.getPrecision(copy!.print_geometry)]).toEqual([domain.gridSize, 1]);
  expect(g.getPrecision(record.print_geometry)).toBe(0);
  expect(() => domain.restoreRecords([{ ...record, print_geometry: g.box(0, 0, 0.5, 1) }])).toThrow(
    "Cached print geometry is not on its integer grid",
  );
});

test("the ownership probe is strictly inside a one-grid-wide cell", () => {
  const cells = [g.setPrecision(g.box(0, 0, 1, 3), 1)];
  const view = ownershipQueryView(cells);
  expect(g.getPrecision(view[0]!)).toBe(0);
  expect(g.getCoordinates(view)).toEqual(g.getCoordinates(cells));
  expect(g.predicate("within", g.pointOnSurface(view), view)).toEqual([true]);
});
