// SPDX-License-Identifier: AGPL-3.0-only
// Reads the fixtures of tools/oracle/gen_rastermesh.py and compares results with them.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { getMeshExportPartRanges, meshExportPartsAreConditional } from "../../src/core/mesh_export_parts.ts";
import type { Scene, Trimesh } from "../../src/lib/trimesh.ts";
import type { NdArray, SurfaceMesh } from "../../src/core/layered_meshing.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import type { TypedArray } from "../../src/lib/types.ts";

const root = new URL("../../../tests/fixtures/rastermesh/", import.meta.url);

/** Fixtures are loosely typed. */
export type Json = any;

export const readFixture = (name: string): Json => JSON.parse(readFileSync(new URL(name, root), "utf8"));

const TYPES: Record<string, [code: string, type: new (length: number) => TypedArray]> = {
  bool: ["|b1", Uint8Array], int8: ["|i1", Int8Array], uint8: ["|u1", Uint8Array],
  int16: ["<i2", Int16Array], uint16: ["<u2", Uint16Array], int32: ["<i4", Int32Array], uint32: ["<u4", Uint32Array],
  int64: ["<i8", BigInt64Array], uint64: ["<u8", BigUint64Array],
  float32: ["<f4", Float32Array], float64: ["<f8", Float64Array],
};

/** SHA-256 of dtype, shape and values, like `array_digest` in oracle_common.py, after conversion to `dtype`. */
export function digest(data: ArrayLike<number | bigint>, shape: readonly number[], dtype: string): string {
  const [code, type] = TYPES[dtype];
  const values = new type(data.length);
  const isBig = values instanceof BigInt64Array || values instanceof BigUint64Array;
  for (let index = 0; index < data.length; index++) {
    const value = data[index];
    // -0 equals 0.
    values[index] = isBig ? BigInt(value) : dtype.startsWith("float") && value === 0 ? 0 : Number(value);
    const isExact = isBig || dtype.startsWith("float") ||
      (values[index] as number | bigint) == (value as number | bigint);
    if (!isExact) throw new Error(`${value} does not fit in ${dtype}`);
  }
  return createHash("sha256").update(`${code}|${shape.join(",")}|`)
    .update(new Uint8Array(values.buffer)).digest("hex");
}

/** Adds up what reserve() is told. */
export class MemoryTracker {
  used = 0;
  peak = 0;

  readonly reserve = (bytes: number): void => {
    this.used += bytes;
    this.peak = Math.max(this.peak, this.used);
  };
}

export class Fixture {
  readonly index: Json;
  private readonly arrays: ReturnType<typeof loadNpz>;

  constructor(name: string) {
    this.index = readFixture(`${name}.json`);
    this.arrays = loadNpz(new Uint8Array(readFileSync(new URL(`${name}.npz`, root))));
  }

  array(entry: Json): NdArray {
    const { data, shape } = this.arrays.get(entry.array) as Json;
    return { data, shape, dtype: entry.dtype };
  }

  /** Decode numbers that JSON cannot hold, and arrays. */
  value(entry: Json): Json {
    if (entry === null || typeof entry !== "object") return entry;
    if (Array.isArray(entry)) return entry.map((item) => this.value(item));
    if ("sha256" in entry) return this.array(entry);
    if ("float" in entry) return Number(String(entry.float).replace("inf", "Infinity"));
    if ("int" in entry) return BigInt(entry.int);
    return Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, this.value(value)]));
  }

  /** Compare values with an entry of the fixture. Shows the values if the fixture has them. */
  expectArray(data: ArrayLike<number | bigint>, shape: readonly number[], entry: Json, dtype: string = entry.dtype): void {
    expect([dtype, [...shape]]).toEqual([entry.dtype, entry.shape]);
    expect(data.length).toBe(shape.reduce((a, b) => a * b, 1));
    if (digest(data, shape, entry.dtype) === entry.sha256) return;
    if ("array" in entry) {
      expect(Array.from(data, String)).toEqual(Array.from(this.array(entry).data as ArrayLike<number>, String));
    }
    // Reached for -0 as well as for real differences without saved values.
    expect(digest(data, shape, entry.dtype)).toBe(entry.sha256);
  }

  expectMesh(mesh: SurfaceMesh | null, entry: Json): void {
    if (entry === null) {
      expect(mesh).toBeNull();
      return;
    }
    expect(mesh).not.toBeNull();
    const { vertices, faces, metadata, exportPartRanges: ranges } = mesh!;
    expect(metadata).toEqual(this.value(entry.metadata));
    this.expectArray(vertices, [vertices.length / 3, 3], entry.vertices);
    this.expectArray(faces, [faces.length / 3, 3], entry.faces);
    this.expectArray(ranges, [ranges.length / 4, 4], entry.ranges);
    expect(mesh!.exportPartsOnlyWhenUnsafe).toBe(entry.conditional);
  }

  /** A mesh of a scene, with its export parts and the first face colour. */
  expectTrimesh(mesh: Trimesh, entry: Json, faceColor?: Json): void {
    const ranges = getMeshExportPartRanges(mesh).flatMap((part) =>
      [part.vertexStart, part.vertexStop, part.faceStart, part.faceStop]);
    if (ranges.length === 0) {
      // Upstream records no ranges as shape (0,).
      expect(entry.ranges.shape).toEqual([0]);
      entry = { ...entry, ranges: { dtype: "int64", shape: [0, 4], sha256: digest([], [0, 4], "int64") } };
    }
    this.expectMesh({
      vertices: mesh.vertices as Float64Array, faces: mesh.faces as Uint32Array, metadata: mesh.metadata,
      exportPartRanges: Float64Array.from(ranges), exportPartsOnlyWhenUnsafe: meshExportPartsAreConditional(mesh),
    }, entry);
    if (faceColor !== undefined) expect([...mesh.visual.faceColors.subarray(0, 4)]).toEqual(faceColor);
  }
}

/** The registered bytes of the meshes of a scene. */
export const sceneBytes = (scene: Scene): number =>
  [...scene.geometry.values()].reduce((total, mesh) => total + mesh.vertices.byteLength + mesh.faces.byteLength, 0);

/** Run a case that returns a result, or fails with a Python error of this class and message. */
export function expectResult(entry: Json, run: () => Json, check: (result: Json) => void): void {
  if (!("error" in entry)) {
    check(run());
    return;
  }
  let error: unknown = null;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect([(error as Error).name, (error as Error).message]).toEqual([entry.error, entry.message]);
}

/** Closed, consistently oriented, without repeated faces, and with this volume. */
export function expectClosed(mesh: SurfaceMesh, volume: number): void {
  const { vertices, faces } = mesh;
  const edges = new Set<string>();
  const triangles = new Set<string>();
  let sixVolumes = 0;
  for (let face = 0; face < faces.length; face += 3) {
    const corners = [faces[face], faces[face + 1], faces[face + 2]];
    for (let side = 0; side < 3; side++) {
      const edge = `${corners[side]},${corners[(side + 1) % 3]}`;
      expect(edges.has(edge)).toBe(false);
      edges.add(edge);
    }
    const triangle = [...corners].sort((a, b) => a - b).join(",");
    expect(triangles.has(triangle)).toBe(false);
    triangles.add(triangle);
    const [a, b, c] = corners.map((corner) => vertices.subarray(corner * 3, corner * 3 + 3));
    sixVolumes += a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) +
      a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  for (const edge of edges) expect(edges.has(edge.split(",").reverse().join(","))).toBe(true);
  expect(sixVolumes / 6).toBe(volume);
}
