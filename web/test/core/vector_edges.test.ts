// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The rules and references of tests/fixtures/vector_edges and vector_limits, checked with the
 * functions that the product uses. The rules are in `rules` of both cases.json files. They,
 * the references and this file were committed before the functions were changed.
 *
 * Everything is E, except the coordinates after np.dot (1e-12, absolute or relative).
 *
 * Skipped: int64 inputs that are not doubles. Upstream gets its units from rint() of a double,
 * so they cannot occur, and the functions here take a Float64Array. `int64Dot`, `int64Cross`
 * and `int64Abs` accept any int64 value, so their group has no skipped cases.
 *
 * Not compared: `told_apart_from` (a check of the references), `reach.overlay` (no stored
 * results), `reach.tiles` (vector_large_format.py is not ported) and
 * `reach.outside_int64_macos_arm64_only` (not a requirement).
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PRINT_GRID_KEY, type PrintGridKernel, projectPrintRegions } from "../../src/core/svg_coordinate_domain.ts";
import {
  CapVertices, buildVectorLayeredVolume, expandWriterDegenerateCapFaces, indexedPolygonAreaMm2, int64Abs,
  int64Cross, int64Dot, orientedPolygonRings, removeRedundantRingUnits, ringWithContactNodes, signedTwiceRingArea,
  signedTwiceTriangle, straightRingChain, validateCapIndices,
} from "../../src/core/vector_layer_geometry.ts";
import { Trimesh } from "../../src/lib/trimesh.ts";
import { applyTransform, extrudeTriangulation, flipsWinding } from "../../src/lib/trimesh_ops.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import * as g from "../../src/wasm/geos.ts";
import * as svgCore from "../../src/wasm/svg_core.ts";
import { readJson, readNpz, readPool } from "../wasm/geos_fixtures.ts";

type Outcome<T> = { value?: T; error?: [string, string] };
type Group<T> = { cases: T[] };
interface Call { name: string; units: number | null; input: number[][][]; output: [number[], number[][]][][] }
interface MeshRecord { vertex_count: number; face_count: number; vertices: string; faces: string; metadata: object }

const { groups } = readJson<{
  groups: {
    ring_area: Group<{ ring: string; area: string; oriented?: Outcome<string[]> }>;
    polygon_area: Group<{ shell: string[]; holes: string[][]; grid: number; result: Outcome<string> }>;
    cap_area: Group<{ units: string[]; faces: string[]; largest_accepted: string; rejected: string }>;
    overlap_sum: Group<{ input: number[]; grid: number; area_mm2: string; overlaps: string[]; calls: Call[] }>;
    int64: Group<{
      abcd: string[]; previous: string; dot: string; cross: string; abs_dot: string; decisions: boolean[];
    }> & { comparisons: { a: string; b: string; eq: boolean; gt: boolean; le: boolean }[] };
    triangle_area: Group<{ units: string[]; area: string }>;
    straight_chain: Group<{ units: string[]; start: number; end: number; chain: number[] | null }>;
    cap_ears: Group<{ units: string[]; faces: string[]; grid: number; result: Outcome<string[]> }>;
    redundant_nodes: Group<{ units: string[]; result: string[] }>;
    contact_nodes: Group<{ ring: string[]; contacts: string[]; result: string[] }>;
    extrude_direction: Group<{ vertices: string[]; height: number; faces: string[] }>;
    identity_points: { points: string[] };
    identity_checks: Group<{ matrix: string[]; unchanged: boolean; points_copied: boolean; faces: string[] }>;
    flips_winding: Group<{ matrix: string[]; flips: boolean }>;
    transform_points: Group<{ matrix: string[]; points: string }>;
  };
}>("../vector_edges/cases.json");
const limits = readJson<{
  identity: {
    points: string[]; faces: number[]; wrong_shapes: ({ shape: number[] } & Outcome<never>)[];
    cases: ({ name: string; matrix: string[]; early_return: boolean; points_copied: boolean }
      & Outcome<{ vertices: string[]; faces: number[] }>)[];
  };
  reach: {
    without_key: ({ size: string; scale: string } & Outcome<MeshRecord>)[];
    with_key: ({ exponent: number; shape: string; rings: string[][] } & Outcome<MeshRecord>)[];
    not_finite: {
      value: string; place: string;
      without_key: Outcome<MeshRecord>; with_key: Outcome<MeshRecord>; projection: Outcome<number>;
    }[];
    kernel_limit: ({ coordinate: string; resolve_ownership: boolean } & Outcome<string[]>)[];
  };
}>("../vector_limits/cases.json");
const arrays = readNpz("../vector_edges/arrays.npz");
const pool = readPool(arrays, "pool");

beforeAll(async () => {
  await Promise.all([g.initGeos(), initEarcut(), svgCore.initSvgCore({ threads: 1 })]);
});
afterAll(() => svgCore.disposeSvgCore());

const view = new DataView(new ArrayBuffer(8));
function toF64(value: number): string {
  view.setFloat64(0, value);
  return `f64:${view.getBigUint64(0).toString(16).padStart(16, "0")}`;
}
function fromF64(text: string): number {
  view.setBigUint64(0, BigInt(`0x${text.slice(4)}`));
  return view.getFloat64(0);
}
const floats = (values: readonly string[]): Float64Array => Float64Array.from(values, fromF64);
const bits = (values: ArrayLike<number>): string[] => Array.from(values, toF64);
const units = (values: readonly string[]): Float64Array => Float64Array.from(values, Number);
const indices = (values: readonly string[]): Uint32Array => Uint32Array.from(values, Number);
const text = (values: Iterable<number>): string[] => Array.from(values, (value) => String(BigInt(value)));
const areDoubles = (values: readonly string[]): boolean => values.every((value) => BigInt(Number(value)) === BigInt(value));
/** An int64 value as the functions take it. */
const int = (value: string): number | bigint => (Number.isSafeInteger(Number(value)) ? Number(value) : BigInt(value));

function run<T>(action: () => T): Outcome<T> {
  try {
    return { value: action() };
  } catch (error) {
    return { error: [(error as Error).name, (error as Error).message] };
  }
}
const expected = <T>({ value, error }: Outcome<T>): Outcome<T> => (error ? { error } : { value });

/**
 * Known differences (decided by main, 2026-12-02; see handoff-geos.md). The references and limits are
 * unchanged. These cases are skipped with names that start with "known differences:", so they do not
 * count as passed. The test at the end requires that exactly these cases still differ.
 * - The sign of det < 0 for 21 synthetic, almost singular matrices: lib/det3.ts ports the public
 *   LAPACK 3.2, and Accelerate rounds differently.
 * - The sign of a zero after np.dot ("negative_zero"). It only changes "-0" or "0" in written text.
 */
const KNOWN_DIFFERENCES: Record<string, readonly (number | string)[]> = {
  flips_winding: [24, 25, 62, 75, 82, 84, 85, 87, 96, 98, 100, 101, 103, 105, 108, 109, 110, 112, 113, 114, 118],
  identity: ["negative_zero"],
};
const known = (group: string, key: number | string): boolean => KNOWN_DIFFERENCES[group]?.includes(key) ?? false;
/** Every check of the groups with known differences, to find the cases that differ. */
const checks: Record<string, [key: number | string, check: () => void][]> = { flips_winding: [], identity: [] };

function caseTest(group: string, key: number | string, title: string, check: () => void, applies = true): void {
  checks[group]?.push([key, check]);
  if (known(group, key)) test.skip(`known differences: ${title}`, check);
  else test.skipIf(!applies)(title, check);
}

/** Each case is a test, named by its group and index. */
function each<T>(name: string, { cases }: Group<T>, check: (c: T) => void, applies: (c: T) => boolean = () => true): void {
  describe(name, () => {
    cases.forEach((c, index) => caseTest(name, index, `${name} ${index}`, () => check(c), applies(c)));
  });
}

// ------------------------------------------------------------------------ sums

each("ring_area", groups.ring_area, ({ ring, area, oriented }) => {
  const exteriorUnits = arrays(ring) as Float64Array;
  expect(toF64(signedTwiceRingArea(exteriorUnits))).toBe(area);
  if (oriented) {
    expect(run(() => text(orientedPolygonRings({ exteriorUnits, holeUnits: [], coordinateAliasCount: 0 })[0]!)))
      .toEqual(expected(oriented));
  }
});

each("polygon_area", groups.polygon_area, ({ shell, holes, grid, result }) => {
  const polygon = { exteriorUnits: units(shell), holeUnits: holes.map(units), coordinateAliasCount: 0 };
  expect(run(() => toF64(indexedPolygonAreaMm2(polygon, grid)))).toEqual(expected(result));
}, ({ shell, holes }) => areDoubles([...shell, ...holes.flat()]));

each("cap_area", groups.cap_area, (c) => {
  const vertices = new CapVertices(units(c.units), 1);
  const validate = (area: string): unknown =>
    validateCapIndices(vertices, indices(c.faces), [vertices.count], fromF64(area), 0);
  expect(run(() => validate(c.largest_accepted)).error).toBeUndefined();
  expect(run(() => validate(c.rejected)))
    .toEqual({ error: ["ValueError", "Vector canonical cap triangulation changed coverage"] });
}, (c) => areDoubles(c.units));

each("overlap_sum", groups.overlap_sum, ({ input, grid, area_mm2, overlaps, calls }) => {
  const replayed = [...calls];
  const replay = (name: string) => (regions: readonly (readonly Float64Array[])[], unitsPerCoordinate?: number) => {
    const call = replayed.shift()!;
    expect(call.name).toBe(name);
    expect(unitsPerCoordinate ?? null).toBe(call.units);
    expect(regions.map((region) => region.map((ring) => Array.from(ring)))).toEqual(call.input);
    return call.output.map((region) => region.map(([shell, holes]): [Float64Array, Float64Array[]] =>
      [Float64Array.from(shell), holes.map((hole) => Float64Array.from(hole))]));
  };
  const kernel: PrintGridKernel = {
    projectRegionsToGrid: replay("project"), canonicalizeGridRegions: replay("canonicalize"),
  };
  const metrics: Record<string, unknown> = {};
  projectPrintRegions(input.map((index) => pool[index]!), { kernel, mmPerUnit: grid, gridMm: grid, metrics });
  expect(replayed).toEqual([]);
  expect(toF64(metrics.print_projection_overlap_area_mm2 as number)).toBe(area_mm2);
  expect(metrics.print_projection_overlap_pairs).toBe(overlaps.filter((value) => fromF64(value) > 0).length);
});

// -------------------------------------------------------------------- integers

each("int64", groups.int64, (c) => {
  const [a, b, x, d] = c.abcd.map(int) as [number | bigint, number | bigint, number | bigint, number | bigint];
  const dot = int64Dot(a, x, b, d); // a * b + x * d
  const cross = int64Cross(a, x, d, b); // a * b - x * d
  const previous = int64Dot(int(c.previous), 0, 1, 0);
  expect([dot, cross, int64Abs(dot)].map((value) => String(BigInt(value)))).toEqual([c.dot, c.cross, c.abs_dot]);
  expect([dot > 0, dot <= 0, cross === 0, dot > previous, dot <= previous, dot === previous]).toEqual(c.decisions);
});

each("int64 comparisons", { cases: groups.int64.comparisons }, ({ a, b, eq, gt, le }) => {
  const first = int64Dot(int(a), 0, 1, 0);
  const second = int64Dot(int(b), 0, 1, 0);
  expect([first === second, first > second, first <= second]).toEqual([eq, gt, le]);
});

each("triangle_area", groups.triangle_area, (c) => {
  expect(String(BigInt(signedTwiceTriangle(units(c.units), [0, 1, 2], 0)))).toBe(c.area);
}, (c) => areDoubles(c.units));

each("straight_chain", groups.straight_chain, (c) => {
  const vertices = new CapVertices(units(c.units), 1);
  expect(straightRingChain(vertices, [vertices.count], c.start, c.end)).toEqual(c.chain);
}, (c) => areDoubles(c.units));

each("cap_ears", groups.cap_ears, (c) => {
  const vertices = new CapVertices(units(c.units), c.grid);
  expect(run(() => text(expandWriterDegenerateCapFaces(vertices, indices(c.faces))))).toEqual(expected(c.result));
}, (c) => areDoubles(c.units));

each("redundant_nodes", groups.redundant_nodes, (c) => {
  expect(text(removeRedundantRingUnits(units(c.units)))).toEqual(c.result);
}, (c) => areDoubles(c.units));

each("contact_nodes", groups.contact_nodes, (c) => {
  const contacts = new Map<string, readonly [number, number]>();
  for (let i = 0; i < c.contacts.length; i += 2) {
    const point = [Number(c.contacts[i]), Number(c.contacts[i + 1])] as const;
    contacts.set(point.join(), point);
  }
  expect(text(ringWithContactNodes(units(c.ring), contacts))).toEqual(c.result);
}, (c) => areDoubles([...c.ring, ...c.contacts]));

// --------------------------------------------------------------------- trimesh

each("extrude_direction", groups.extrude_direction, ({ vertices, height, faces }) => {
  const flat = floats(vertices);
  const input = new Uint32Array(flat.length / 2).map((_, index) => index);
  expect(text(extrudeTriangulation(flat, input, height).faces)).toEqual(faces);
});

/** tolerances.json float64_math_functions; NaN, infinities and the signs of zeros must match. */
function coordinateProblems(actual: ArrayLike<number>, reference: ArrayLike<number>): unknown[] {
  if (actual.length !== reference.length) return ["length", actual.length, reference.length];
  return Array.from(reference, (value, index) => [index, actual[index]!, value] as const).filter(([, a, b]) => {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return !Object.is(a, b);
    if (a === 0 && b === 0) return !Object.is(a, b);
    return Math.abs(a - b) > 1e-12 * Math.max(1, Math.abs(b));
  });
}

each("identity_checks", groups.identity_checks, (c) => {
  const points = floats(groups.identity_points.points);
  const mesh = new Trimesh(points.slice(), Uint32Array.of(0, 1, 2));
  const result = applyTransform(mesh, Array.from(floats(c.matrix)));
  expect(text(result.faces)).toEqual(c.faces);
  if (c.unchanged) expect(result).toBe(mesh);
  if (c.unchanged || c.points_copied) expect(bits(result.vertices)).toEqual(bits(points));
});

describe("identity", () => {
  const { points, faces, cases, wrong_shapes } = limits.identity;
  cases.forEach((c) => caseTest("identity", c.name, `identity ${c.name}`, () => {
    const mesh = new Trimesh(floats(points), Uint32Array.from(faces));
    const result = run(() => applyTransform(mesh, Array.from(floats(c.matrix))));
    expect(result.error).toEqual(c.error);
    if (!result.value || !c.value) return;
    expect(Array.from(result.value.faces)).toEqual(c.value.faces);
    if (c.early_return) expect(result.value).toBe(mesh);
    if (c.early_return || c.points_copied) expect(bits(result.value.vertices)).toEqual(c.value.vertices);
    else expect(coordinateProblems(result.value.vertices, floats(c.value.vertices))).toEqual([]);
  }));
  // A flat array of 16 numbers is the only form of a 4x4 matrix here.
  test.each(wrong_shapes.filter(({ shape }) => shape.length === 2))("shape $shape", ({ shape, error }) => {
    const mesh = new Trimesh(floats(points), Uint32Array.from(faces));
    expect(run(() => applyTransform(mesh, new Array<number>(shape[0]! * shape[1]!).fill(1)))).toEqual({ error });
  });
});

each("flips_winding", groups.flips_winding, ({ matrix, flips }) => {
  const m = floats(matrix);
  expect(flipsWinding([m[0]!, m[1]!, m[2]!, 0, m[3]!, m[4]!, m[5]!, 0, m[6]!, m[7]!, m[8]!, 0, 0, 0, 0, 1])).toBe(flips);
});

each("transform_points", groups.transform_points, ({ matrix, points }) => {
  const mesh = new Trimesh((arrays(`${points}_in`) as Float64Array).slice(), Uint32Array.of(0, 0, 0));
  const result = applyTransform(mesh, Array.from(floats(matrix)));
  expect(coordinateProblems(result.vertices, arrays(`${points}_out`) as Float64Array)).toEqual([]);
});

// ----------------------------------------------------------------------- reach

/** oracle_common.array_digest for an (n, 3) array. */
function digest(dtype: string, data: Float64Array | Uint32Array): string {
  return createHash("sha256").update(`${dtype}|${data.length / 3},3|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

function build(geometry: g.Geometry, grid: number | null, scale = 1): Outcome<MeshRecord | null> {
  return run(() => {
    const mesh = buildVectorLayeredVolume(
      [{ geometry, height: 0.2, z_offset: 0, ...(grid === null ? {} : { [PRINT_GRID_KEY]: grid }) }],
      { scaleMmPerSvgUnit: scale, policy: grid === null ? null : { gridMm: grid } },
    );
    return mesh && {
      vertex_count: mesh.vertexCount, face_count: mesh.faceCount,
      vertices: digest("<f8", Float64Array.from(mesh.vertices)), faces: digest("<u4", Uint32Array.from(mesh.faces)),
      metadata: mesh.metadata.vector_layer_geometry as object,
    };
  });
}

describe("reach", () => {
  test.each(limits.reach.without_key)("without a print grid: size $size, scale $scale", (c) => {
    const size = fromF64(c.size);
    expect(build(g.box(0, 0, size, size), null, fromF64(c.scale))).toEqual(expected(c));
  });

  test.each(limits.reach.with_key)("with a print grid: 2**$exponent $shape", (c) => {
    const [shell, ...holes] = c.rings.map(floats);
    expect(build(new g.Polygon(shell!, holes), 1)).toEqual(expected(c));
  });

  test.each(limits.reach.not_finite)("$value in $place", (c) => {
    const bad = { nan: NaN, inf: Infinity, "-inf": -Infinity }[c.value]!;
    const point = c.place === "x" ? [bad, 4] : [4, bad];
    const shape = new g.Polygon(Float64Array.from([0, 0, 4, 0, ...point, 0, 4, 0, 0]));
    expect(build(shape, null)).toEqual(expected(c.without_key));
    expect(build(shape, 1)).toEqual(expected(c.with_key));
    expect(run(() => projectPrintRegions([shape], { kernel: svgCore, mmPerUnit: 1, gridMm: 1 }).length))
      .toEqual(expected(c.projection));
  });

  test.each(limits.reach.kernel_limit)("kernel limit $coordinate, $resolve_ownership", (c) => {
    const value = fromF64(c.coordinate);
    const shape = g.box(Math.min(value, 0), 0, Math.max(value, 0), 5);
    expect(run(() => bits(projectPrintRegions([shape], {
      kernel: svgCore, mmPerUnit: 1, gridMm: 1, resolveOwnership: c.resolve_ownership,
    })[0]!.bounds))).toEqual(expected(c));
  });
});

test("the known differences are exactly the cases that differ", () => {
  const differing = Object.fromEntries(Object.entries(checks).map(([group, items]) => [group, items.flatMap(([key, check]) => {
    try {
      check();
      return [];
    } catch {
      return [key];
    }
  })]));
  expect(differing).toEqual(KNOWN_DIFFERENCES);
});
