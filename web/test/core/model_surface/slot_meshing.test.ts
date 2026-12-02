// SPDX-License-Identifier: AGPL-3.0-only
/**
 * core/model_surface/slot_meshing.ts against upstream core/model_surface/slot_meshing.py
 * (tests/fixtures/model_surface/artwork/slot_meshing.*, tools/oracle/gen_model_surface_artwork.py).
 *
 * Levels, fixed before any Web result was seen (see rules.ts):
 * - Scenes, level N for every material mesh: is_watertight and is_volume equal; volume within RELATIVE_VOLUME;
 *   bounds within BOUNDS_MM; the vertex-connected components (count equal, each signed volume within
 *   RELATIVE_VOLUME, so cavities match, and each bounding box within BOUNDS_MM) and the Euler number equal
 *   (with the components this fixes the genus). Material ownership exactly: geometry names in order, the node
 *   to geometry map, metadata name and model_surface_physical_z_schedule, and the face colours. The distinct Z
 *   levels within BOUNDS_MM.
 * - Printable footprint, level N: area within RELATIVE_VOLUME (relative), bounds within BOUNDS_MM; exactly:
 *   geometry type, emptiness, polygon count and interior ring count.
 * - Level E: error classes and messages.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { ValueError } from "../../../src/engine/errors.ts";
import type { NdArray } from "../../../src/core/layered_meshing.ts";
import { loadNpz } from "../../../src/lib/npy.ts";
import type { Scene, Trimesh } from "../../../src/lib/trimesh.ts";
import { checkWatertight, meshVolume } from "../../../src/lib/trimesh_ops.ts";
import { type Geometry, MultiPolygon, Polygon, initGeos } from "../../../src/wasm/geos.ts";
import {
  buildPrintableFootprintFromVoxels, buildSlotSurfaceSceneFromVoxels,
} from "../../../src/core/model_surface/slot_meshing.ts";
import { BOUNDS_MM, boundsMatch, volumeMatches } from "./rules.ts";

const root = new URL("../../../../tests/fixtures/model_surface/artwork/", import.meta.url);
type Outcome<T> = { value?: T; error?: [string, string] };
interface MeshRecord {
  name: string; metadata_name: string; physical_z_schedule: boolean; is_watertight: boolean; is_volume: boolean;
  volume: number; bounds: number[]; components: { volume: number; bounds: number[] }[]; euler_number: number;
  face_colors: number[][]; z_levels: number[];
}
interface SceneRecord { nodes: Record<string, string>; geometry: MeshRecord[] }
interface GeometryRecord {
  geom_type: string; is_empty: boolean; area: number; bounds: number[] | null; polygon_count: number;
  interior_count: number;
}
const fixture = JSON.parse(readFileSync(new URL("slot_meshing.json", root), "utf8")) as {
  scenes: {
    name: string; matrix: string; preview_ndarray_keys: string[]; result: Outcome<SceneRecord>;
    args: {
      slot_names: string[]; preview_colors: Record<string, number[]>; target_h: number; pixel_scale: number;
      layer_heights_mm: number[];
    };
  }[];
  scene_errors: Record<string, Outcome<never>>;
  footprints: {
    matrix: string; material_count: number; target_h: number; pixel_scale: number; result: Outcome<GeometryRecord>;
  }[];
  footprint_errors: Record<string, Outcome<never>>;
};
const npz = loadNpz(new Uint8Array(readFileSync(new URL("slot_meshing.npz", root))));
const matrix = (name: string): NdArray => npz.get(name) as unknown as NdArray;
const plane = (volume: NdArray): NdArray => ({
  data: volume.data.slice(0, volume.shape[1]! * volume.shape[2]!), shape: volume.shape.slice(1), dtype: volume.dtype,
});

beforeAll(() => initGeos());

function expectError(run: () => unknown, [type, message]: [string, string]): void {
  expect(type).toBe("ValueError");
  let error: unknown = null;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(ValueError);
  expect((error as Error).constructor).toBe(ValueError);
  expect((error as Error).message).toBe(message);
}

/** Vertex-connected groups of faces, in the order of their first face (as the generator computes them). */
function components(mesh: Trimesh): number[][] {
  const parent = Int32Array.from({ length: mesh.vertexCount }, (_, index) => index);
  const find = (a: number): number => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]!]!;
      a = parent[a]!;
    }
    return a;
  };
  const { faces } = mesh;
  for (let face = 0; face < faces.length; face += 3) {
    for (const other of [faces[face + 1]!, faces[face + 2]!]) {
      const ru = find(faces[face]!);
      const rv = find(other);
      if (ru !== rv) parent[Math.max(ru, rv)] = Math.min(ru, rv);
    }
  }
  const groups = new Map<number, number[]>();
  for (let face = 0; face < faces.length / 3; face += 1) {
    const key = find(faces[face * 3]!);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(face);
  }
  return [...groups.values()];
}

function componentRecord(mesh: Trimesh, group: number[]): { volume: number; bounds: number[] } {
  const { vertices, faces } = mesh;
  let volume = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const face of group) {
    const [a, b, c] = [0, 1, 2].map((k) => faces[face * 3 + k]! * 3);
    const v = (i: number, axis: number) => vertices[i + axis]!;
    volume += v(a!, 0) * (v(b!, 1) * v(c!, 2) - v(b!, 2) * v(c!, 1))
      + v(a!, 1) * (v(b!, 2) * v(c!, 0) - v(b!, 0) * v(c!, 2))
      + v(a!, 2) * (v(b!, 0) * v(c!, 1) - v(b!, 1) * v(c!, 0));
    for (const corner of [a!, b!, c!]) {
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis]!, v(corner, axis));
        max[axis] = Math.max(max[axis]!, v(corner, axis));
      }
    }
  }
  return { volume: volume / 6, bounds: [...min, ...max] };
}

function eulerNumber(mesh: Trimesh): number {
  const { faces } = mesh;
  const referenced = new Set(faces);
  const edges = new Set<string>();
  for (let face = 0; face < faces.length; face += 3) {
    for (const [p, q] of [[0, 1], [1, 2], [2, 0]] as const) {
      const a = faces[face + p]!;
      const b = faces[face + q]!;
      edges.add(a < b ? `${a},${b}` : `${b},${a}`);
    }
  }
  return referenced.size - edges.size + faces.length / 3;
}

function uniqueRows(colors: Uint8Array): number[][] {
  const rows = new Map<string, number[]>();
  for (let index = 0; index < colors.length; index += 4) {
    const row = Array.from(colors.subarray(index, index + 4));
    rows.set(row.join(","), row);
  }
  return [...rows.values()].sort((a, b) => a.reduce((d, v, i) => d || v - b[i]!, 0));
}

function expectMesh(mesh: Trimesh, expected: MeshRecord): void {
  const where = expected.name;
  const { isWatertight, isWindingConsistent } = checkWatertight(mesh);
  const volume = meshVolume(mesh);
  expect(isWatertight, `${where}: is_watertight`).toBe(expected.is_watertight);
  expect(isWatertight && isWindingConsistent && Number.isFinite(volume) && volume > 0, `${where}: is_volume`)
    .toBe(expected.is_volume);
  expect(volumeMatches(volume, expected.volume), `${where}: volume ${volume} vs ${expected.volume}`).toBe(true);
  expect(boundsMatch(mesh.bounds!, expected.bounds), `${where}: bounds`).toBe(true);
  const groups = components(mesh);
  expect(groups.length, `${where}: components`).toBe(expected.components.length);
  groups.forEach((group, index) => {
    const actual = componentRecord(mesh, group);
    expect(volumeMatches(actual.volume, expected.components[index]!.volume), `${where}: component ${index} volume`)
      .toBe(true);
    expect(boundsMatch(actual.bounds, expected.components[index]!.bounds), `${where}: component ${index} bounds`)
      .toBe(true);
  });
  expect(eulerNumber(mesh), `${where}: Euler number`).toBe(expected.euler_number);
  expect(uniqueRows(mesh.visual.faceColors), `${where}: face colours`).toEqual(expected.face_colors);
  expect(mesh.metadata.name, `${where}: metadata name`).toBe(expected.metadata_name);
  expect(mesh.metadata.model_surface_physical_z_schedule, `${where}: z schedule flag`)
    .toBe(expected.physical_z_schedule);
  const levels = [...new Set(Array.from({ length: mesh.vertexCount }, (_, i) => mesh.vertices[i * 3 + 2]!))]
    .sort((a, b) => a - b);
  expect(levels.length, `${where}: Z levels`).toBe(expected.z_levels.length);
  levels.forEach((z, index) => expect(Math.abs(z - expected.z_levels[index]!)).toBeLessThanOrEqual(BOUNDS_MM));
}

function expectScene(scene: Scene, expected: SceneRecord): void {
  expect(Object.fromEntries(scene.nodes)).toEqual(expected.nodes);
  expect([...scene.geometry.keys()]).toEqual(expected.geometry.map((item) => item.name));
  for (const item of expected.geometry) expectMesh(scene.geometry.get(item.name)!, item);
}

describe("build_slot_surface_scene_from_voxels", () => {
  for (const item of fixture.scenes) {
    test(item.name, () => {
      const { slot_names, preview_colors, target_h, pixel_scale, layer_heights_mm } = item.args;
      const colors = new Map<number, unknown>(Object.entries(preview_colors).map(([key, value]) => [
        Number(key), item.preview_ndarray_keys.includes(key) ? Uint8Array.from(value) : value,
      ]));
      const scene = buildSlotSurfaceSceneFromVoxels({
        fullMatrix: matrix(item.matrix), slotNames: slot_names, previewColors: colors, targetH: target_h,
        pixelScale: pixel_scale, layerHeightsMm: layer_heights_mm,
      });
      expectScene(scene, item.result.value!);
    });
  }

  test("errors", () => {
    const base = {
      fullMatrix: matrix("adjacent"), slotNames: ["A"], previewColors: new Map(), targetH: 3, pixelScale: 0.4,
      layerHeightsMm: [0.08, 0.08],
    };
    const cases: Record<string, Partial<typeof base>> = {
      ndim2: { fullMatrix: plane(matrix("adjacent")) },
      target_h_zero: { targetH: 0 },
      pixel_scale_negative: { pixelScale: -1 },
      heights_length: { layerHeightsMm: [0.08] },
      heights_zero: { layerHeightsMm: [0.08, 0] },
      heights_nan: { layerHeightsMm: [0.08, NaN] },
      height_mismatch: { targetH: 2 },
    };
    expect(Object.keys(cases)).toEqual(Object.keys(fixture.scene_errors));
    for (const [name, overrides] of Object.entries(cases)) {
      expectError(() => buildSlotSurfaceSceneFromVoxels({ ...base, ...overrides }), fixture.scene_errors[name]!.error!);
    }
  });
});

function polygonsOf(geometry: Geometry): Polygon[] {
  if (geometry.isEmpty) return [];
  if (geometry instanceof Polygon) return [geometry];
  if (geometry instanceof MultiPolygon) return [...geometry.geoms];
  return (geometry as unknown as { geoms: Geometry[] }).geoms.flatMap(polygonsOf);
}

describe("build_printable_footprint_from_voxels", () => {
  for (const item of fixture.footprints) {
    test(`${item.matrix} ${item.material_count} ${item.pixel_scale}`, () => {
      const geometry = buildPrintableFootprintFromVoxels({
        fullMatrix: matrix(item.matrix), materialCount: item.material_count, targetH: item.target_h,
        pixelScale: item.pixel_scale,
      });
      const expected = item.result.value!;
      const polygons = polygonsOf(geometry);
      expect([geometry.geomType, geometry.isEmpty, polygons.length, polygons.reduce((n, p) => n + p.interiors.length, 0)])
        .toEqual([expected.geom_type, expected.is_empty, expected.polygon_count, expected.interior_count]);
      expect(volumeMatches(geometry.area, expected.area), `area ${geometry.area} vs ${expected.area}`).toBe(true);
      if (expected.bounds === null) expect(geometry.isEmpty).toBe(true);
      else expect(boundsMatch(geometry.bounds, expected.bounds), "bounds").toBe(true);
    });
  }

  test("errors", () => {
    const adjacent = matrix("adjacent");
    const cases: Record<string, [NdArray, number, number, number]> = {
      ndim2: [plane(adjacent), 2, 3, 0.4],
      material_count_zero: [adjacent, 0, 3, 0.4],
      target_h_zero: [adjacent, 2, 0, 0.4],
      pixel_scale_zero: [adjacent, 2, 3, 0],
    };
    expect(Object.keys(cases)).toEqual(Object.keys(fixture.footprint_errors));
    for (const [name, [fullMatrix, materialCount, targetH, pixelScale]] of Object.entries(cases)) {
      expectError(
        () => buildPrintableFootprintFromVoxels({ fullMatrix, materialCount, targetH, pixelScale }),
        fixture.footprint_errors[name]!.error!,
      );
    }
  });
});
