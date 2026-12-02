// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares vector_layer_geometry.ts and trimesh_ops.ts with upstream and trimesh 5.2.2.
 *
 * Acceptance, fixed before the first comparison:
 * - Same input geometry: the same vertices (as float64 bytes), triangle indices,
 *   metadata and errors. Triangle order is not required by the port plan, but
 *   both triangulators are the same code on integer coordinates.
 *   `mesh_array_bytes` is not compared: faces are uint32 here and int64 upstream.
 * - Whole chain with the WebAssembly kernel, whose polygon order may differ: for each
 *   material, the same normalized footprint, area, hole count, vertex set and face
 *   count; closed, consistently wound, every edge used exactly twice.
 * - Volume and surface area are summed in another order than NumPy's: 1e-12 relative.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PRINT_GRID_KEY, projectPrintRegions } from "../../src/core/svg_coordinate_domain.ts";
import {
  CapVertices, type VectorSlab, buildVectorLayeredVolume, expandWriterDegenerateCapFaces,
  resolveVectorWriterGridMm, snapVectorWriterCoordinateMm,
} from "../../src/core/vector_layer_geometry.ts";
import {
  type MaterialPayload, buildMaterialMesh, materializeMaterialMeshes,
} from "../../src/core/vector_material_meshing.ts";
import { transformLayeredMesh } from "../../src/core/vector_mesh_spill.ts";
import { Trimesh } from "../../src/lib/trimesh.ts";
import * as ops from "../../src/lib/trimesh_ops.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import * as g from "../../src/wasm/geos.ts";
import * as svgCore from "../../src/wasm/svg_core.ts";
import { readJson, readNpz, readPool } from "../wasm/geos_fixtures.ts";

const SUM_TOLERANCE = 1e-12;

interface MeshRecord {
  vertex_count: number; face_count: number; vertices: string; faces: string; sorted_vertices: string;
  watertight: boolean; winding: boolean; volume: number; area: number;
  metadata: Record<string, number> | null;
}
interface Outcome { mesh?: MeshRecord | null; error?: [string, string] }
interface Fixture {
  cases: ({ name: string; scale: number; grid: number | null; slabs: Record<string, unknown>[] } & Outcome)[];
  chain: {
    name: string; grid: number; input: number[]; projected: number[];
    materials: ({ area_mm2: number; holes: number } & Outcome)[];
  }[];
  repairs: { units: number[]; faces: number[]; grid: number; result?: number[]; error?: string }[];
  grids: [number, number, number | string][];
  snaps: [number, number, number][];
  extrusions: ({ geometry: number; height: number } & Outcome)[];
  helpers: Record<string, MeshRecord>;
  matrix: number[];
}

const root = "../vector_mesh/";
const fixture = readJson<Fixture>(`${root}cases.json`);
const arrays = readNpz(`${root}geometry.npz`);
const pool = readPool(arrays, "pool");

beforeAll(async () => {
  await Promise.all([g.initGeos(), initEarcut(), svgCore.initSvgCore({ threads: 1 })]);
});
afterAll(() => svgCore.disposeSvgCore());

/** oracle_common.array_digest for an (n, 3) array. */
function digest(dtype: string, data: Float64Array | Uint32Array): string {
  return createHash("sha256")
    .update(`${dtype}|${data.length / 3},3|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    .digest("hex");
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

function checkInvariants(mesh: Trimesh, expected: MeshRecord): void {
  expect([mesh.vertexCount, mesh.faceCount]).toEqual([expected.vertex_count, expected.face_count]);
  const { isWatertight, isWindingConsistent } = ops.checkWatertight(mesh);
  expect([isWatertight, isWindingConsistent]).toEqual([expected.watertight, expected.winding]);
  expectClose(ops.meshVolume(mesh), expected.volume);
  expectClose(ops.meshArea(mesh), expected.area);
  expect(digest("<f8", sortedUniqueVertices(positiveZero(mesh.vertices)))).toBe(expected.sorted_vertices);
}

function checkMesh(mesh: Trimesh, expected: MeshRecord): void {
  checkInvariants(mesh, expected);
  expect(digest("<f8", positiveZero(mesh.vertices))).toBe(expected.vertices);
  expect(digest("<u4", Uint32Array.from(mesh.faces))).toBe(expected.faces);
  expect(mesh.metadata.vector_layer_geometry ?? null).toEqual(expected.metadata);
}

function checkOutcome(action: () => Trimesh | null, expected: Outcome, check = checkMesh): void {
  let mesh: Trimesh | null = null;
  let error: unknown;
  try {
    mesh = action();
  } catch (reason) {
    error = [(reason as Error).name, (reason as Error).message];
  }
  expect(error).toEqual(expected.error);
  expect(mesh === null).toBe(!expected.mesh);
  if (mesh && expected.mesh) check(mesh, expected.mesh);
}

describe("build_vector_layered_volume", () => {
  test.each(fixture.cases)("$name", (c) => {
    const slabs = c.slabs.map((slab): VectorSlab => ({
      ...slab, geometry: pool[slab.geometry as number]!,
      height: slab.height === "inf" ? Infinity : slab.height,
    }));
    checkOutcome(
      () => buildVectorLayeredVolume(slabs, {
        scaleMmPerSvgUnit: c.scale, policy: c.grid === null ? null : { gridMm: c.grid },
      }),
      c,
    );
  });
});

describe("projection to closed material meshes", () => {
  test.each(fixture.chain)("$name", async ({ grid, input, projected, materials }) => {
    const regions = projectPrintRegions(input.map((index) => pool[index]!), {
      kernel: svgCore, mmPerUnit: 1, gridMm: grid,
    });
    expect(g.encodeGeometries(g.normalize(regions))).toEqual(
      g.encodeGeometries(g.normalize(projected.map((index) => pool[index]!))),
    );
    const union = g.unionAll(regions, 1);
    expect(regions.reduce((total, geometry) => total + geometry.area, 0)).toBe(union.area);
    regions.forEach((geometry, index) => {
      expect(geometry.area * grid ** 2).toBe(materials[index]!.area_mm2);
      const holes = g.getParts(geometry).reduce((total, part) => total + (part as g.Polygon).interiors.length, 0);
      expect(holes).toBe(materials[index]!.holes);
      for (const other of regions.slice(index + 1)) {
        expect(geometry.intersection(other).area).toBe(0);
        // Two materials that share a wall share all of its points: no T-junctions or gaps.
        expect(sharedWallGaps(geometry, other)).toBe(0);
      }
    });

    const run = (context?: ReturnType<typeof helperContext>): ReturnType<typeof materializeMaterialMeshes> =>
      materializeMaterialMeshes(
        new Map(regions.map((geometry, index) => [`slot${index}`, {
          mat_id: index, slabs: [{ geometry, height: 0.08, z_offset: 0.08 * index, [PRINT_GRID_KEY]: grid }],
        }])),
        { scaleFactor: 1, geometryPolicy: { gridMm: grid }, context },
      );
    const serial = await run();
    const parallel = await run(helperContext(4));
    expect([...serial.keys()]).toEqual(materials.flatMap((material, index) => (material.mesh ? [`slot${index}`] : [])));
    expect([...parallel.keys()]).toEqual([...serial.keys()]);
    for (const [name, { meshes: [mesh], mat_id }] of serial) {
      const { area_mm2, mesh: record } = materials[mat_id]!;
      const [copy] = parallel.get(name)!.meshes;
      expect([copy.vertices, copy.faces, copy.metadata]).toEqual([mesh.vertices, mesh.faces, mesh.metadata]);
      checkInvariants(mesh, record!);
      expect(mesh.metadata.vector_layer_geometry).toEqual(record!.metadata);
      ops.forEachEdgeGroup(ops.sortFaceEdges(mesh.faces, mesh.vertexCount), (start, end) => {
        if (end - start !== 2) throw new Error(`an edge is used ${end - start} times`);
      });
      expectClose(ops.meshVolume(mesh), area_mm2 * 0.08);
    }
  });
});

/** Like a compute task: payloads and results are copied as between Workers. */
function helperContext(threads: number) {
  return {
    threads,
    checkCancelled: () => undefined,
    map: (async (_name: string, payloads: readonly MaterialPayload[]) =>
      Promise.all(payloads.map(async (payload) => structuredClone(await buildMaterialMesh(structuredClone(payload)))))
    ) as never,
  };
}

/** Length of the shared boundary that is not covered by equal segments of both polygons. */
function sharedWallGaps(a: g.Geometry, b: g.Geometry): number {
  if (a.isEmpty || b.isEmpty) return 0; // a fully covered region has no walls
  const shared = g.boundary(a)!.intersection(g.boundary(b)!).length;
  const segments = (geometry: g.Geometry): Map<string, number> => {
    const out = new Map<string, number>();
    for (const part of g.getParts(geometry)) {
      for (const ring of (part as g.Polygon).rings) {
        for (let i = 2; i < ring.length; i += 2) {
          const ends = [`${ring[i - 2]},${ring[i - 1]}`, `${ring[i]},${ring[i + 1]}`].sort().join(" ");
          out.set(ends, Math.hypot(ring[i]! - ring[i - 2]!, ring[i + 1]! - ring[i - 1]!));
        }
      }
    }
    return out;
  };
  const other = segments(b);
  let equal = 0;
  for (const [key, length] of segments(a)) if (other.has(key)) equal += length;
  return Math.abs(shared - equal) <= SUM_TOLERANCE * shared ? 0 : shared - equal;
}

test("degenerate ear repair", () => {
  for (const { units, faces, grid, result, error } of fixture.repairs) {
    const run = (): number[] =>
      [...expandWriterDegenerateCapFaces(new CapVertices(Float64Array.from(units), grid), Uint32Array.from(faces))];
    if (error) expect(run).toThrow(error);
    else expect(run()).toEqual(result);
  }
});

test("writer grid", () => {
  for (const [maximum, minimumMm, expected] of fixture.grids) {
    const run = (): number => resolveVectorWriterGridMm(maximum, { minimumMm });
    if (typeof expected === "string") expect(run).toThrow(expected);
    else expect(run()).toBe(expected);
  }
  for (const [coordinate, gridMm, expected] of fixture.snaps) {
    expect(snapVectorWriterCoordinateMm(coordinate, { gridMm })).toBe(expected);
  }
});

describe("trimesh", () => {
  const soup = (): Trimesh => new Trimesh(arrays("soup_vertices").slice(), arrays("soup_faces").slice());

  test.each(fixture.extrusions)("extrude_polygon $geometry $height", (c) => {
    checkOutcome(() => ops.extrudePolygon(pool[c.geometry] as g.Polygon, c.height), c);
  });

  test("mesh helpers", () => {
    const expected = fixture.helpers;
    const meshes: Record<string, Trimesh> = {
      soup: soup(),
      merged: ops.mergeVertices(soup()),
      unique: ops.keepUniqueFaces(soup()),
      used: ops.removeUnreferencedVertices(ops.updateFaces(soup(), (face) => face % 7 === 0)),
      moved: ops.applyTransform(soup(), fixture.matrix),
      shifted: ops.applyTranslation(soup(), 1.5, -2, 0.25),
      joined: ops.concatenate([soup(), ops.mergeVertices(soup())]),
      reflected: transformLayeredMesh(
        buildVectorLayeredVolume([{ geometry: g.box(0, 0, 4, 3), height: 0.2 }], { scaleMmPerSvgUnit: 1 })!,
        [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      ),
    };
    expect(Object.keys(meshes)).toEqual(Object.keys(expected));
    for (const [name, mesh] of Object.entries(meshes)) {
      const record = expected[name]!;
      expect(digest("<f8", positiveZero(mesh.vertices)), name).toBe(record.vertices);
      expect(digest("<u4", Uint32Array.from(mesh.faces)), name).toBe(record.faces);
      const { isWatertight, isWindingConsistent } = ops.checkWatertight(mesh);
      expect([isWatertight, isWindingConsistent], name).toEqual([record.watertight, record.winding]);
      expectClose(ops.meshArea(mesh), record.area);
    }
  });
});
