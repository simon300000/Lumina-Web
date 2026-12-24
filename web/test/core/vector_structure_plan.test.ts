// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The structure plan against upstream e31d78c8 with Shapely 2.2.0 / GEOS 3.14.1
 * (tools/oracle/gen_vector_structure_plan.py): _filter_backing_holes, _prepare_footprint,
 * VectorStructurePlan.in_units and resolve_structure_plan of core/vector_structure.py.
 *
 * These rules were committed before the reference data and before the functions were written.
 *
 * Inputs are the reference objects: geometries (with their precision grid), SvgCoordinateDomain,
 * VectorStructurePlan and plain values. The analysis is a plain object with the attribute names of upstream;
 * a missing attribute is a missing key.
 *
 * E (exact):
 * - whether the call raises, the error class (ValueError) and its text;
 * - whether the result is the same object as an input (Python `is` becomes `===`): the reused plan, the
 *   geometry returned by in_units and by _filter_backing_holes;
 * - outline_width_mm, mm_per_unit and precision_grid of the plan;
 * - for every geometry: null or not, type, emptiness, validity, the precision grid, the number and order of
 *   parts, and the number of rings (so the holes) of each part.
 *
 * N: geometry_defaults of tests/fixtures/tolerances.json, in mm. Each part is compared with the part at the
 * same position: nothing is summed, sorted or matched by distance. Boundaries are at most 1e-4 mm apart, the
 * areas differ by at most 1e-6 (relative) or 1e-6 mm2, and the symmetric difference is at most 1e-6 of the
 * reference area. Plans with an SVG coordinate domain are in working units: their coordinates are multiplied
 * by the plan's mm_per_unit. Other inputs are in mm.
 *
 * A failure is reported as a failure. It is never a reason to change this file or the reference data.
 */
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { loadNpz } from "../../src/lib/npy.ts";
import {
  BaseGeometry, type Geometry, type MaybeGeometry, decodeGeometries, getPrecision, initGeos,
} from "../../src/wasm/geos.ts";
import { ValueError } from "../../src/engine/errors.ts";
import { SvgCoordinateDomain } from "../../src/core/svg_coordinate_domain.ts";
import {
  VectorStructurePlan, filterBackingHoles, prepareFootprint, resolveStructurePlan,
} from "../../src/core/vector_structure.ts";
import { geometryDifference } from "./legacy_svg_compare.ts";

beforeAll(initGeos);

const root = new URL("../../../tests/fixtures/vector_structure_plan/", import.meta.url);
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
const data = JSON.parse(readFileSync(new URL("cases.json", root), "utf8")) as any;
const npz = loadNpz(new Uint8Array(readFileSync(new URL("geometry.npz", root))));
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
const array = (name: string): any => npz.get(`g_${name}`).data;
const pool = decodeGeometries({
  count: array("count")[0],
  ints: array("ints"),
  scales: (array("grids") as Float64Array).map((grid) => (grid === 0 ? 0 : 1 / grid)),
  coords: array("coords"),
});
const at = (index: number | null): MaybeGeometry => (index === null ? null : pool[index]!);

/** Non-finite numbers are {"$float": "nan" | "inf" | "-inf"}. */
const float = (value: unknown): number => {
  if (typeof value === "number") return value;
  const text = (value as { $float: string }).$float;
  return text === "nan" ? NaN : text === "inf" ? Infinity : -Infinity;
};

/** Rebuild a reference value: geometries, domains, plans and non-finite numbers are tagged objects. */
function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (value === null || typeof value !== "object") return value;
  const tagged = value as Record<string, unknown>;
  if ("$geometry" in tagged) return at(tagged.$geometry as number);
  if ("$float" in tagged) return float(tagged);
  if ("$domain" in tagged) {
    const d = tagged.$domain as Record<string, unknown>;
    return new SvgCoordinateDomain({
      sourceGridSize: d.source_grid_size as number,
      sourceMmPerUnit: d.source_mm_per_unit as number,
      sourceBbox: d.source_bbox as [number, number, number, number],
      version: d.version as number,
      frameOriginMm: d.frame_origin_mm as [number, number],
      frameExtentMm: d.frame_extent_mm as [number, number] | null,
      sourceViewportBounds: d.source_viewport_bounds as [number, number, number, number] | null,
    });
  }
  if ("$plan" in tagged) {
    const p = tagged.$plan as Record<string, unknown>;
    return new VectorStructurePlan(
      at(p.body as number) as Geometry, at(p.envelope as number) as Geometry, at(p.outline as number) as Geometry,
      float(p.outline_width_mm), float(p.mm_per_unit), float(p.precision_grid),
      p.inner_outline_width_mm === null ? null : float(p.inner_outline_width_mm),
    );
  }
  return Object.fromEntries(Object.entries(tagged).map(([key, item]) => [key, decode(item)]));
}

/** Null when the geometry follows the rules above, or else the first difference. */
function check(actual: MaybeGeometry, wanted: MaybeGeometry, mm: number, path: string): string | null {
  if (actual === null || wanted === null) return actual === wanted ? null : `${path}: ${actual} / ${wanted}`;
  if (getPrecision(actual) !== getPrecision(wanted)) {
    return `${path}: grid ${getPrecision(actual)} / ${getPrecision(wanted)}`;
  }
  const parts = (geometry: Geometry): readonly Geometry[] =>
    (geometry as unknown as { geoms?: readonly Geometry[] }).geoms ?? [geometry];
  const rings = (geometry: Geometry): number => (geometry as unknown as { rings?: unknown[] }).rings?.length ?? -1;
  const [left, right] = [parts(actual), parts(wanted)];
  if (left.length === right.length) {
    for (let i = 0; i < left.length; i += 1) {
      if (rings(left[i]!) !== rings(right[i]!)) return `${path}/part${i}: ${rings(left[i]!)} / ${rings(right[i]!)} rings`;
    }
  }
  return geometryDifference(actual, wanted, mm, path);
}

interface Outcome { error?: string; message?: string }

function expectError(run: () => unknown, wanted: Outcome): void {
  let caught: unknown = null;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught, "an error").not.toBeNull();
  expect(wanted.error).toBe("ValueError");
  expect(caught).toBeInstanceOf(ValueError);
  expect((caught as Error).message).toBe(wanted.message);
}

test("_filter_backing_holes", () => {
  expect(data.filter.length).toBeGreaterThan(0);
  for (const item of data.filter) {
    const input = at(item.input);
    const run = () => item.min_hole_area === null ? filterBackingHoles(input) : filterBackingHoles(input, item.min_hole_area);
    const result = run();
    expect(result === input, `${item.name}: same object`).toBe(item.same);
    expect(check(result, at(item.result), 1, item.name), item.name).toBeNull();
  }
});

test("_prepare_footprint", () => {
  expect(data.prepare.length).toBeGreaterThan(0);
  for (const item of data.prepare) {
    const result = prepareFootprint(at(item.source) as Geometry, item.scale, item.units, { returnWorking: item.working });
    expect(check(result, at(item.result), 1, item.name), item.name).toBeNull();
  }
});

const plans = new Map<string, VectorStructurePlan>();

test("resolve_structure_plan", () => {
  expect(data.resolve.length).toBeGreaterThan(0);
  const failures: string[] = [];
  for (const item of data.resolve) {
    const analysis = decode(item.analysis) as Record<string, unknown>;
    const width = item.outline === undefined ? undefined : float(item.outline);
    const inner = item.inner === undefined ? null : float(item.inner);
    const run = () => width === undefined ? resolveStructurePlan(analysis) : resolveStructurePlan(analysis, width, inner);
    if (item.result.error !== undefined) {
      expectError(run, item.result);
      continue;
    }
    const plan = run();
    const wanted = item.result;
    expect(plan, item.name).toBeInstanceOf(VectorStructurePlan);
    expect(plan === analysis.structure_plan, `${item.name}: reused`).toBe(wanted.reused);
    expect(plan.outlineWidthMm, item.name).toBe(float(wanted.outline_width_mm));
    expect(plan.mmPerUnit, item.name).toBe(float(wanted.mm_per_unit));
    expect(plan.precisionGrid, item.name).toBe(float(wanted.precision_grid));
    expect(plan.innerOutlineWidthMm, item.name).toBe(wanted.inner_outline_width_mm);
    const mm = plan.mmPerUnit;
    for (const field of ["body", "envelope", "outline"] as const) {
      const found = check(plan[field], at(wanted[field]), mm, `${item.name}/${field}`);
      if (found !== null) failures.push(found);
    }
    plans.set(item.name, plan);
    // Object identity (rule E, from the source: outline_envelope returns the body when both widths are 0, and the existing
    // plan's branch passes `existing.body` twice). prepare_print_slabs removes duplicates by object id.
    if (plan.outlineWidthMm === 0 && !plan.innerOutlineWidthMm && plan !== analysis.structure_plan) {
      expect(plan.envelope === plan.body, `${item.name}: envelope is body`).toBe(true);
      const existing = analysis.structure_plan;
      if (existing instanceof VectorStructurePlan) {
        expect(plan.body === existing.body, `${item.name}: body is existing.body`).toBe(true);
      }
    }
  }
  expect(failures).toEqual([]);
});

test("VectorStructurePlan.in_units", () => {
  expect(data.in_units.length).toBeGreaterThan(0);
  for (const item of data.in_units) {
    const plan = plans.get(item.plan);
    expect(plan, item.name).toBeDefined();
    const geometry = plan![item.field as "body" | "envelope" | "outline"];
    const result = plan!.inUnits(geometry, item.mm_per_unit);
    expect(result === geometry, `${item.name}: same object`).toBe(item.same);
    expect(check(result, at(item.result), item.mm_per_unit, item.name), item.name).toBeNull();
  }
});

test("VectorStructurePlan is immutable and has the upstream defaults", () => {
  const empty = at(data.empty) as Geometry;
  const plan = new VectorStructurePlan(empty, empty, empty, 0);
  expect(plan.mmPerUnit).toBe(1);
  expect(plan.precisionGrid).toBe(0);
  expect(Object.isFrozen(plan)).toBe(true);
  expect(empty).toBeInstanceOf(BaseGeometry);
});
