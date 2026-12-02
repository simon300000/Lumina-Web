// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares trimesh_ops.ts with trimesh 5.2.2. The cases are copied from the geos branch
 * (web/test/core/vector_layer_geometry.test.ts and vector_edges.test.ts), with the same references
 * (tests/fixtures/vector_mesh, vector_edges and vector_limits) and limits:
 * - vertices (as float64 bytes, with -0 as 0 where the geos tests did so), faces, metadata and errors
 *   are the same; volume and surface area are summed in another order: 1e-12 relative.
 * - After np.dot, coordinates use tolerances.json float64_math_functions (1e-12, absolute or
 *   relative); NaN, infinities and the signs of zeros must be in the same places. Everything else is E.
 * Not here: the "reflected" helper case and all other cases of the vector modules, which stay on the
 * geos branch.
 *
 * Known differences (decided by main, 2026-12-02; see handoff-geos.md). The references and limits are
 * unchanged. These cases are skipped with names that start with "known differences:", so they do not
 * count as passed. The last test requires that exactly these cases still differ.
 * - The sign of det < 0 for 21 synthetic, almost singular matrices: lib/det3.ts ports the public
 *   LAPACK 3.2, and Accelerate rounds differently.
 * - The sign of a zero after np.dot ("negative_zero"). It only changes "-0" or "0" in written text.
 */
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test } from "vitest";
import { Trimesh } from "../../src/lib/trimesh.ts";
import * as ops from "../../src/lib/trimesh_ops.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import * as g from "../../src/wasm/geos.ts";
import { readJson, readNpz, readPool } from "../wasm/geos_fixtures.ts";

const SUM_TOLERANCE = 1e-12;

interface MeshRecord {
  vertex_count: number; face_count: number; vertices: string; faces: string; sorted_vertices: string;
  watertight: boolean; winding: boolean; volume: number; area: number;
  metadata: Record<string, number> | null;
}
interface Outcome { mesh?: MeshRecord | null; error?: [string, string] }
type Group<T> = { cases: T[] };

const mesh = readJson<{
  extrusions: ({ geometry: number; height: number } & Outcome)[];
  helpers: Record<string, MeshRecord>;
  matrix: number[];
}>("../vector_mesh/cases.json");
const meshArrays = readNpz("../vector_mesh/geometry.npz");
const pool = readPool(meshArrays, "pool");
const { groups } = readJson<{
  groups: {
    extrude_direction: Group<{ vertices: string[]; height: number; faces: string[] }>;
    identity_points: { points: string[] };
    identity_checks: Group<{ matrix: string[]; unchanged: boolean; points_copied: boolean; faces: string[] }>;
    flips_winding: Group<{ matrix: string[]; flips: boolean }>;
    transform_points: Group<{ matrix: string[]; points: string }>;
  };
}>("../vector_edges/cases.json");
const edgeArrays = readNpz("../vector_edges/arrays.npz");
const limits = readJson<{
  identity: {
    points: string[]; faces: number[]; wrong_shapes: { shape: number[]; error?: [string, string] }[];
    cases: { name: string; matrix: string[]; early_return: boolean; points_copied: boolean;
      value?: { vertices: string[]; faces: number[] }; error?: [string, string] }[];
  };
}>("../vector_limits/cases.json");

beforeAll(async () => {
  await Promise.all([g.initGeos(), initEarcut()]);
});

// ---------------------------------------------------------------- helpers

/** oracle_common.array_digest for an (n, 3) array. */
function digest(dtype: string, data: Float64Array | Uint32Array): string {
  return createHash("sha256").update(`${dtype}|${data.length / 3},3|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

function sortedUniqueVertices(vertices: ArrayLike<number>): Float64Array {
  const rows = Array.from({ length: vertices.length / 3 }, (_, i) =>
    [vertices[3 * i]!, vertices[3 * i + 1]!, vertices[3 * i + 2]!] as const);
  rows.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return Float64Array.from(rows.filter((row, i) => i === 0 || row.join() !== rows[i - 1]!.join()).flat());
}

const positiveZero = (values: ArrayLike<number>): Float64Array => Float64Array.from(values, (value) => value + 0);

function expectClose(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(SUM_TOLERANCE * Math.abs(expected));
}

function checkMesh(result: Trimesh, expected: MeshRecord): void {
  expect([result.vertexCount, result.faceCount]).toEqual([expected.vertex_count, expected.face_count]);
  const { isWatertight, isWindingConsistent } = ops.checkWatertight(result);
  expect([isWatertight, isWindingConsistent]).toEqual([expected.watertight, expected.winding]);
  expectClose(ops.meshVolume(result), expected.volume);
  expectClose(ops.meshArea(result), expected.area);
  expect(digest("<f8", sortedUniqueVertices(positiveZero(result.vertices)))).toBe(expected.sorted_vertices);
  expect(digest("<f8", positiveZero(result.vertices))).toBe(expected.vertices);
  expect(digest("<u4", Uint32Array.from(result.faces))).toBe(expected.faces);
  expect(result.metadata.vector_layer_geometry ?? null).toEqual(expected.metadata);
}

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
const text = (values: Iterable<number>): string[] => Array.from(values, (value) => String(value));

function run<T>(action: () => T): { value?: T; error?: [string, string] } {
  try {
    return { value: action() };
  } catch (error) {
    return { error: [(error as Error).name, (error as Error).message] };
  }
}

/** tolerances.json float64_math_functions; NaN, infinities and the signs of zeros must match. */
function coordinateProblems(actual: ArrayLike<number>, reference: ArrayLike<number>): unknown[] {
  if (actual.length !== reference.length) return ["length", actual.length, reference.length];
  return Array.from(reference, (value, index) => [index, actual[index]!, value] as const).filter(([, a, b]) => {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return !Object.is(a, b);
    if (a === 0 && b === 0) return !Object.is(a, b);
    return Math.abs(a - b) > 1e-12 * Math.max(1, Math.abs(b));
  });
}

const KNOWN_DIFFERENCES: Record<string, readonly (number | string)[]> = {
  flips_winding: [24, 25, 62, 75, 82, 84, 85, 87, 96, 98, 100, 101, 103, 105, 108, 109, 110, 112, 113, 114, 118],
  identity: ["negative_zero"],
};
const known = (group: string, key: number | string): boolean => KNOWN_DIFFERENCES[group]?.includes(key) ?? false;
/** Every check of the groups with known differences, to find the cases that differ. */
const checks: Record<string, [key: number | string, check: () => void][]> = { flips_winding: [], identity: [] };

function caseTest(group: string, key: number | string, title: string, check: () => void): void {
  checks[group]?.push([key, check]);
  if (known(group, key)) test.skip(`known differences: ${title}`, check);
  else test(title, check);
}

function each<T>(name: string, { cases }: Group<T>, check: (c: T) => void): void {
  describe(name, () => cases.forEach((c, index) => caseTest(name, index, `${name} ${index}`, () => check(c))));
}

// ------------------------------------------------------------------ tests

describe("extrude_polygon", () => {
  test.each(mesh.extrusions)("$geometry $height", (c) => {
    const result = run(() => ops.extrudePolygon(pool[c.geometry] as g.Polygon, c.height));
    expect(result.error).toEqual(c.error);
    expect(!result.value).toBe(!c.mesh);
    if (result.value && c.mesh) checkMesh(result.value, c.mesh);
  });
});

test("mesh helpers", () => {
  const soup = (): Trimesh => new Trimesh(meshArrays("soup_vertices").slice(), meshArrays("soup_faces").slice());
  const meshes: Record<string, Trimesh> = {
    soup: soup(),
    merged: ops.mergeVertices(soup()),
    unique: ops.keepUniqueFaces(soup()),
    used: ops.removeUnreferencedVertices(ops.updateFaces(soup(), (face) => face % 7 === 0)),
    moved: ops.applyTransform(soup(), mesh.matrix),
    shifted: ops.applyTranslation(soup(), 1.5, -2, 0.25),
    joined: ops.concatenate([soup(), ops.mergeVertices(soup())]),
  };
  // "reflected" checks transformLayeredMesh of the vector modules, so it is on the geos branch.
  expect(Object.keys(meshes)).toEqual(Object.keys(mesh.helpers).filter((name) => name !== "reflected"));
  for (const [name, result] of Object.entries(meshes)) {
    const record = mesh.helpers[name]!;
    expect(digest("<f8", positiveZero(result.vertices)), name).toBe(record.vertices);
    expect(digest("<u4", Uint32Array.from(result.faces)), name).toBe(record.faces);
    const { isWatertight, isWindingConsistent } = ops.checkWatertight(result);
    expect([isWatertight, isWindingConsistent], name).toEqual([record.watertight, record.winding]);
    expectClose(ops.meshArea(result), record.area);
  }
});

each("extrude_direction", groups.extrude_direction, ({ vertices, height, faces }) => {
  const flat = floats(vertices);
  const input = new Uint32Array(flat.length / 2).map((_, index) => index);
  expect(text(ops.extrudeTriangulation(flat, input, height).faces)).toEqual(faces);
});

each("identity_checks", groups.identity_checks, (c) => {
  const points = floats(groups.identity_points.points);
  const source = new Trimesh(points.slice(), Uint32Array.of(0, 1, 2));
  const result = ops.applyTransform(source, Array.from(floats(c.matrix)));
  expect(text(result.faces)).toEqual(c.faces);
  if (c.unchanged) expect(result).toBe(source);
  if (c.unchanged || c.points_copied) expect(bits(result.vertices)).toEqual(bits(points));
});

describe("identity", () => {
  const { points, faces, cases, wrong_shapes } = limits.identity;
  cases.forEach((c) => caseTest("identity", c.name, `identity ${c.name}`, () => {
    const source = new Trimesh(floats(points), Uint32Array.from(faces));
    const result = run(() => ops.applyTransform(source, Array.from(floats(c.matrix))));
    expect(result.error).toEqual(c.error);
    if (!result.value || !c.value) return;
    expect(Array.from(result.value.faces)).toEqual(c.value.faces);
    if (c.early_return) expect(result.value).toBe(source);
    if (c.early_return || c.points_copied) expect(bits(result.value.vertices)).toEqual(c.value.vertices);
    else expect(coordinateProblems(result.value.vertices, floats(c.value.vertices))).toEqual([]);
  }));
  // A flat array of 16 numbers is the only form of a 4x4 matrix here.
  test.each(wrong_shapes.filter(({ shape }) => shape.length === 2))("shape $shape", ({ shape, error }) => {
    const source = new Trimesh(floats(points), Uint32Array.from(faces));
    expect(run(() => ops.applyTransform(source, new Array<number>(shape[0]! * shape[1]!).fill(1)))).toEqual({ error });
  });
});

each("flips_winding", groups.flips_winding, ({ matrix, flips }) => {
  const m = floats(matrix);
  expect(ops.flipsWinding([m[0]!, m[1]!, m[2]!, 0, m[3]!, m[4]!, m[5]!, 0, m[6]!, m[7]!, m[8]!, 0, 0, 0, 0, 1]))
    .toBe(flips);
});

each("transform_points", groups.transform_points, ({ matrix, points }) => {
  const source = new Trimesh((edgeArrays(`${points}_in`) as Float64Array).slice(), Uint32Array.of(0, 0, 0));
  const result = ops.applyTransform(source, Array.from(floats(matrix)));
  expect(coordinateProblems(result.vertices, edgeArrays(`${points}_out`) as Float64Array)).toEqual([]);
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
