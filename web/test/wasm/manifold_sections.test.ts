// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Repeats the manifold3d 3.5.5 calls recorded by tools/oracle/gen_manifold_sections.py, among them
 * those of upstream core/cloisonne_mesh.py (make_print_parts, fit_keychain_loop) and
 * core/cloisonne_optics.py (pixel_fills), and compares every result:
 * - always: ring, vertex and triangle counts, flags, status and components are equal; area and volume
 *   differ by at most 1e-9 relative, ring coordinates by at most one Clipper2 step (1e-8);
 * - "identical": all coordinates, triangles, areas and volumes are the same numbers in the same order. 0 and -0 count
 *   as the same. One vertex of one mitered offset is one Clipper2 step away: the arm64 wheel compiles
 *   Clipper2 with fused multiply-add, which WebAssembly does not have.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { loadNpz } from "../../src/lib/npy.ts";
import { CrossSection, type FillRule, Manifold, initManifold } from "../../src/wasm/manifold.ts";

type Op = [string, number, ...unknown[]];
const root = new URL("../../../tests/fixtures/manifold_sections/", import.meta.url);
const programs = JSON.parse(readFileSync(new URL("programs.json", root), "utf8")) as { name: string; ops: Op[] }[];
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const cache = new Map<unknown, Float64Array | Uint32Array>();
function get(key: unknown): Float64Array | Uint32Array {
  let data = cache.get(key);
  if (!data) cache.set(key, (data = npz.get(key as string).data as Float64Array | Uint32Array));
  return data;
}

function rings(points: unknown, ends: unknown): Float64Array[] {
  let start = 0;
  return Array.from(get(ends), (end) => (get(points) as Float64Array).slice(2 * start, 2 * (start = end)));
}

const same = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
};

/** Returns the calls whose results are close but not identical. */
function run(ops: Op[]): string[] {
  const objects = new Map<number, Manifold | CrossSection>();
  const pieces = new Map<number, CrossSection[]>();
  const solid = (id: unknown) => objects.get(id as number) as Manifold;
  const section = (id: unknown) => objects.get(id as number) as CrossSection;
  const different: string[] = [];
  const number = (at: string, actual: number, expected: number) => {
    expect(Math.abs(actual - expected), at).toBeLessThanOrEqual(1e-9 * Math.abs(expected));
    if (!Object.is(actual, expected)) different.push(at);
  };
  const create: Record<string, (id: number, ...args: unknown[]) => Manifold | CrossSection> = {
    section: (_, points, ends, rule) => new CrossSection(rings(points, ends), rule as FillRule),
    section_batch: (_, ids) => CrossSection.batchBoolean((ids as number[]).map(section), "Add"),
    section_compose: (_, ids) => CrossSection.compose((ids as number[]).map(section)),
    section_subtract: (_, a, b) => section(a).subtract(section(b)),
    section_intersect: (_, a, b) => section(a).intersect(section(b)),
    section_offset: (_, a, delta) => section(a).offset(delta as number, "Miter"),
    section_simplify: (_, a, epsilon) => section(a).simplify(epsilon as number),
    section_piece: (_, a, index, count) => {
      if (index === 0) pieces.set(a as number, section(a).decompose());
      expect(pieces.get(a as number)!.length).toBe(count);
      return pieces.get(a as number)![index as number]!;
    },
    extrude: (_, a, height) => section(a).extrude(height as number),
    empty: () => Manifold.empty(),
    mesh64: (_, vertices, faces) => Manifold.fromMesh64(get(vertices) as Float64Array, get(faces) as Uint32Array),
    batch: (_, ids) => Manifold.batchBoolean((ids as number[]).map(solid), "Add"),
    subtract: (_, a, b) => solid(a).subtract(solid(b)),
    intersect: (_, a, b) => solid(a).intersect(solid(b)),
    translate: (_, a, v) => solid(a).translate(v as [number, number, number]),
    scale: (_, a, v) => solid(a).scale(v as [number, number, number]),
    transform: (_, a, matrix) => solid(a).transform(matrix as number[]),
    simplify: (_, a, tolerance) => solid(a).simplify(tolerance as number),
    slice: (_, a, z) => solid(a).slice(z as number),
  };
  ops.forEach(([op, id, ...args], index) => {
    const at = `${index} ${op}`;
    if (create[op]) objects.set(id, create[op](id, ...args));
    else if (op === "area") number(at, section(id).area(), args[0] as number);
    else if (op === "volume") number(at, solid(id).volume(), args[0] as number);
    else if (op === "section_is_empty") expect(section(id).isEmpty(), at).toBe(args[0]);
    else if (op === "is_empty") expect(solid(id).isEmpty(), at).toBe(args[0]);
    else if (op === "status") expect(solid(id).status(), at).toBe(args[0]);
    else if (op === "components") expect(solid(id).numComponents(), at).toBe(args[0]);
    else if (op === "to_polygons") {
      const actual = section(id).toPolygons();
      const expected = rings(args[0], args[1]);
      expect(actual.map((ring) => ring.length), at).toEqual(expected.map((ring) => ring.length));
      actual.forEach((ring, i) => ring.forEach((value, j) => {
        if (Math.abs(value - expected[i]![j]!) > 1.01e-8) expect(value, `${at} ring ${i} value ${j}`).toBe(expected[i]![j]);
      }));
      if (!actual.every((ring, i) => same(ring, expected[i]!))) different.push(at);
    } else if (op === "to_mesh64") {
      const { vertProperties, triVerts } = solid(id).toMesh64();
      expect([vertProperties.length, triVerts.length], at).toEqual([get(args[0]).length, get(args[1]).length]);
      if (!same(vertProperties, get(args[0])) || !same(triVerts, get(args[1]))) different.push(at);
    } else throw new Error(`unknown call ${op}`);
  });
  for (const object of objects.values()) object.delete();
  return different;
}

beforeAll(initManifold);

/** One vertex of the five-sided island in the offset section, whole and as a piece of decompose(). */
const KNOWN: Record<string, string[]> = { section_calls: ["123 to_polygons", "131 to_polygons"] };

describe.each(programs.map(({ name, ops }) => [name, ops] as const))("%s", (name, ops) => {
  const known = KNOWN[name];
  test.skipIf(known)(known ? "known differences: one offset vertex, 1e-8" : "identical", () => expect(run(ops)).toEqual([]));
  if (known) test("only the known differences", () => expect(run(ops)).toEqual(known));
});

test("a deleted section cannot be used, and extrusions outlive their section", () => {
  const section = new CrossSection([[0, 0, 2, 0, 2, 1, 0, 1]]);
  const solid = section.extrude(3);
  section.delete();
  section.delete();
  expect(() => section.area()).toThrow("CrossSection was deleted");
  expect(solid.volume()).toBe(6);
  solid.delete();
});
