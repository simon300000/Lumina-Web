// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The rules and references of tests/fixtures/vector_grid, checked with the functions that the
 * product uses. Everything is E (see `rules` in cases.json). The rules, the references and
 * this file were committed before the functions were changed. An error that upstream reports
 * before the mesh code, such as the kernel's coordinate limit, only tests that error.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PRINT_GRID_KEY, projectPrintRegions } from "../../src/core/svg_coordinate_domain.ts";
import {
  CapVertices, buildVectorLayeredVolume, expandWriterDegenerateCapFaces, indexedPolygonAreaMm2,
  restoreNodedCapBoundary, signedTwiceTriangle, splitCoincidentCapFans, straightRingChain, validateCapIndices,
} from "../../src/core/vector_layer_geometry.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import * as g from "../../src/wasm/geos.ts";
import * as svgCore from "../../src/wasm/svg_core.ts";
import { readJson } from "../wasm/geos_fixtures.ts";

interface Outcome<T> { value?: T; error?: [string, string] }
type Group<T, I = { units: number[] }> = { cases: ({ grid: string } & I & Outcome<T>)[] };
interface MeshRecord { vertex_count: number; face_count: number; vertices: string; faces: string; metadata: object }

const { groups } = readJson<{
  groups: {
    units: Group<number[]>;
    triangle_area: Group<string>;
    straight_chain: Group<number[] | null>;
    cap_ears: Group<number[]>;
    restored_boundary: Group<number[]>;
    cap_check: Group<{ area: string; faces: number[]; edges: number[] }>;
    cap_fans_0: Group<number[]>;
    cap_fans_1: Group<number[]>;
    meshes: Group<MeshRecord, { shape: string; size: number; rings: number[][] }>;
    projected: Group<{ rings: number[][]; mesh: Outcome<MeshRecord> }, { coordinate: number }>;
  };
}>("../vector_grid/cases.json");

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

function run<T>(action: () => T): Outcome<T> {
  try {
    return { value: action() };
  } catch (error) {
    return { error: [(error as Error).name, (error as Error).message] };
  }
}
const expected = <T>({ value, error }: Outcome<T>): Outcome<T> => (error ? { error } : { value });
const list = (values: ArrayLike<number>): number[] => Array.from(values);

/** Each case is a test. `call` gets the case and its grid, and returns what upstream returned. */
function each<T, I>(name: string, { cases }: Group<T, I>, call: (c: I, grid: number) => T): void {
  describe(name, () => {
    cases.forEach((c, index) => test(`${name} ${index}`, () => {
      expect(run(() => call(c, fromF64(c.grid)))).toEqual(expected(c));
    }));
  });
}
const cap = (units: readonly number[], grid: number): CapVertices => new CapVertices(Float64Array.from(units), grid);

each("units", groups.units, ({ units }, grid) =>
  list(cap(units.flatMap((value) => [value, -value]), grid).units).filter((_, index) => index % 2 === 0));
each("triangle_area", groups.triangle_area, ({ units }, grid) =>
  String(BigInt(signedTwiceTriangle(cap(units, grid).units, [0, 1, 2], 0))));
each("straight_chain", groups.straight_chain, ({ units }, grid) => straightRingChain(cap(units, grid), [4], 0, 2));
each("cap_ears", groups.cap_ears, ({ units }, grid) =>
  list(expandWriterDegenerateCapFaces(cap(units, grid), Uint32Array.of(0, 1, 2, 0, 2, 3))));
each("restored_boundary", groups.restored_boundary, ({ units }, grid) =>
  list(restoreNodedCapBoundary(cap(units, grid), Uint32Array.of(0, 2, 3), [4])));
each("cap_check", groups.cap_check, ({ units }, grid) => {
  const ring = Float64Array.from(units);
  const area = indexedPolygonAreaMm2({ exteriorUnits: ring, holeUnits: [], coordinateAliasCount: 0 }, grid);
  const result = validateCapIndices(cap(units, grid), Uint32Array.of(0, 1, 3, 1, 2, 3), [4], area, 0);
  return { area: toF64(area), faces: list(result.faces), edges: list(result.boundaryEdges) };
});
each("cap_fans_0", groups.cap_fans_0, ({ units }, grid) =>
  list(splitCoincidentCapFans(cap(units, grid), Uint32Array.of(0, 2, 3, 1, 2, 3), 0)));
each("cap_fans_1", groups.cap_fans_1, ({ units }, grid) =>
  list(splitCoincidentCapFans(cap(units, grid), Uint32Array.of(0, 2, 3, 1, 2, 3), 1)));

/** oracle_common.array_digest for an (n, 3) array. */
function digest(dtype: string, data: Float64Array | Uint32Array): string {
  return createHash("sha256").update(`${dtype}|${data.length / 3},3|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

function build(geometry: g.Geometry, grid: number): MeshRecord {
  const mesh = buildVectorLayeredVolume(
    [{ geometry, height: 0.2, z_offset: 0, [PRINT_GRID_KEY]: grid }],
    { scaleMmPerSvgUnit: 1, policy: { gridMm: grid } },
  )!;
  return {
    vertex_count: mesh.vertexCount, face_count: mesh.faceCount,
    vertices: digest("<f8", Float64Array.from(mesh.vertices)), faces: digest("<u4", Uint32Array.from(mesh.faces)),
    metadata: mesh.metadata.vector_layer_geometry as object,
  };
}

/** Adds the closing point that Shapely adds to an open ring. */
function polygon(rings: readonly (readonly number[])[]): g.Polygon {
  const [shell, ...holes] = rings.map((ring) =>
    Float64Array.from(ring[0] === ring.at(-2) && ring[1] === ring.at(-1) ? ring : [...ring, ring[0]!, ring[1]!]));
  return new g.Polygon(shell!, holes);
}

each("meshes", groups.meshes, ({ rings }, grid) => build(polygon(rings), grid));
each("projected", groups.projected, ({ coordinate }, grid) => {
  const shape = g.box(Math.min(coordinate, 0), 0, Math.max(coordinate, 0), 64);
  const [region] = projectPrintRegions([shape], { kernel: svgCore, mmPerUnit: grid, gridMm: grid });
  const rings = g.getParts(region!).flatMap((part) =>
    (part as g.Polygon).rings.map((ring) => Array.from(ring, (value) => value + 0)));
  return { rings, mesh: expected(run(() => build(polygon(rings), grid))) };
});
