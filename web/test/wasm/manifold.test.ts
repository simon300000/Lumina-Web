// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares with manifold3d 3.5.5 (PyPI wheel) and trimesh 5.2.2, references from
 * tools/oracle/gen_manifold.py. Acceptance, fixed before the first comparison:
 * - Level N (every case): vertex count, triangle count, status, is_empty, genus and component
 *   count (len(decompose())) are equal; volume differs by at most 1e-9 relative (exactly 0 when
 *   the reference is 0).
 * - Level E (recorded separately): every vertex coordinate is bitwise equal and the triangles
 *   are the same in the same order. A difference here is investigated, not tolerated.
 */
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { PyTypeError } from "../../src/engine/errors.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { CrossSection, Manifold, initManifold } from "../../src/wasm/manifold.ts";

const RELATIVE_VOLUME = 1e-9;

interface Expected {
  status: string;
  is_empty: boolean;
  genus: number;
  components: number;
  volume: number;
}
interface Case {
  name: string;
  op: "mesh64" | "extrude" | "difference" | "union";
  height?: number;
  parts?: number;
  expected: Expected;
}

const root = new URL("../../../tests/fixtures/manifold/", import.meta.url);
const cases = JSON.parse(readFileSync(new URL("manifold.json", root), "utf8")) as Case[];
const npz = loadNpz(new Uint8Array(readFileSync(new URL("manifold.npz", root))));
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
const get = (key: string): any => npz.get(key).data;

function contours(name: string): Float64Array[] {
  const points: Float64Array = get(`${name}_contour_points`);
  const ends: Uint32Array = get(`${name}_contour_ends`);
  const out: Float64Array[] = [];
  let start = 0;
  for (const end of ends) {
    out.push(points.slice(2 * start, 2 * end));
    start = end;
  }
  return out;
}

/** trimesh.iteration.reduce_cascade */
function reduceCascade<T>(operation: (a: T, b: T) => T, items: T[]): T {
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return operation(items[0]!, items[1]!);
  let results: T[] = [];
  const rounds = Math.floor(1 + Math.log2(items.length)); // range() is evaluated once
  for (let round = 0; round < rounds; round += 1) {
    results = [];
    const odd = items.length % 2;
    for (let i = 0; i < items.length - odd; i += 2) results.push(operation(items[i]!, items[i + 1]!));
    if (odd !== 0) results.push(items[items.length - 1]!);
    items = results;
  }
  expect(results.length).toBe(1);
  return results[0]!;
}

interface Result {
  solid: Manifold;
  vertices: Float64Array | Float32Array;
  triangles: Uint32Array;
}

function run(item: Case): Result {
  const { name } = item;
  if (item.op === "mesh64") {
    const solid = Manifold.fromMesh64(get(`${name}_in_verts`), get(`${name}_in_tris`));
    const mesh = solid.toMesh64();
    return { solid, vertices: mesh.vertProperties, triangles: mesh.triVerts };
  }
  if (item.op === "extrude") {
    const solid = new CrossSection(contours(name), "EvenOdd").extrude(item.height!);
    const mesh = solid.toMesh64();
    return { solid, vertices: mesh.vertProperties, triangles: mesh.triVerts };
  }
  if (item.op === "difference") {
    const base = Manifold.fromMesh64(get(`${name}_in_verts`), get(`${name}_in_tris`));
    const cutter = new CrossSection(contours(name), "EvenOdd").extrude(item.height!);
    const moved = cutter.transform(get(`${name}_transform`));
    const solid = base.subtract(moved);
    for (const temporary of [base, cutter, moved]) temporary.delete();
    const mesh = solid.toMesh64();
    return { solid, vertices: mesh.vertProperties, triangles: mesh.triVerts };
  }
  const parts: Manifold[] = [];
  for (let i = 0; i < item.parts!; i += 1) {
    parts.push(Manifold.fromMesh(get(`${name}_part${i}_verts`), get(`${name}_part${i}_tris`)));
  }
  const created: Manifold[] = [];
  const solid = reduceCascade((a, b) => {
    const sum = a.add(b);
    created.push(sum);
    return sum;
  }, parts);
  for (const temporary of [...parts, ...created]) if (temporary !== solid) temporary.delete();
  const mesh = solid.toMesh();
  return { solid, vertices: mesh.vertProperties, triangles: mesh.triVerts };
}

const results = new Map<string, Result>();

beforeAll(async () => {
  await initManifold();
  // Run in the reference order, as one Python process did.
  for (const item of cases) results.set(item.name, run(item));
});

test.each(cases.map((item) => [item.name, item] as const))("N: %s", (name, item) => {
  const { solid, vertices, triangles } = results.get(name)!;
  const expected = item.expected;
  const actual = {
    status: solid.status(),
    is_empty: solid.isEmpty(),
    genus: solid.genus(),
    components: solid.numComponents(),
    vertices: vertices.length / 3,
    triangles: triangles.length / 3,
  };
  expect(actual).toEqual({
    status: expected.status,
    is_empty: expected.is_empty,
    genus: expected.genus,
    components: expected.components,
    vertices: get(`${name}_verts`).length / 3,
    triangles: get(`${name}_tris`).length / 3,
  });
  const volume = solid.volume();
  if (expected.volume === 0) expect(volume).toBe(0);
  else expect(Math.abs(volume - expected.volume) / Math.abs(expected.volume)).toBeLessThanOrEqual(RELATIVE_VOLUME);
});

test("E: identical vertices and triangle order", () => {
  const different: string[] = [];
  for (const item of cases) {
    const { vertices, triangles } = results.get(item.name)!;
    const expectedVertices: Float64Array | Float32Array = get(`${item.name}_verts`);
    const expectedTriangles: Uint32Array = get(`${item.name}_tris`);
    const sameVertices =
      vertices.constructor === expectedVertices.constructor &&
      vertices.length === expectedVertices.length &&
      vertices.every((value, i) => Object.is(value, expectedVertices[i]));
    const sameTriangles = triangles.join() === expectedTriangles.join();
    if (!sameVertices || !sameTriangles) different.push(item.name);
  }
  expect(different).toEqual([]);
});

test("near-coincident vertex keeps its float64 coordinates", () => {
  const input: Float64Array = get("near_vertex_cube_in_verts");
  const { vertices } = results.get("near_vertex_cube")!;
  const sorted = (values: ArrayLike<number>) =>
    Array.from({ length: values.length / 3 }, (_, i) => `${values[3 * i]},${values[3 * i + 1]},${values[3 * i + 2]}`).sort();
  expect(sorted(vertices)).toEqual(sorted(input));
});

test("argument errors", () => {
  expect(() => Manifold.fromMesh64(new Float64Array(9), new Uint32Array(4))).toThrow(PyTypeError);
  expect(() => Manifold.fromMesh64(new Float64Array(8), new Uint32Array(3))).toThrow(PyTypeError);
  const cube = results.get("near_vertex_cube")!.solid;
  expect(() => cube.transform(new Float64Array(9))).toThrow(PyTypeError);
  expect(new CrossSection([], "EvenOdd").extrude(1).isEmpty()).toBe(true);
});
