// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Derived mesh values that the model-surface code reads many times. trimesh caches them in the mesh, and
// upstream caches its own results in the metadata with a digest of the geometry. Shared arrays are never
// changed here (lib/trimesh.ts), so the arrays themselves are the key, and copies of a mesh share the entry.

import type { FaceArray, Trimesh, VertexArray } from "../../lib/trimesh.ts";
import { areaFaces, checkWatertight, faceNormals, isVolume, sortFaceEdges } from "../../lib/trimesh_ops.ts";

const caches = new WeakMap<FaceArray, { vertices: VertexArray; values: Map<unknown, unknown> }>();

function valuesOf(mesh: Trimesh): Map<unknown, unknown> {
  let entry = caches.get(mesh.faces);
  if (entry === undefined || entry.vertices !== mesh.vertices) {
    entry = { vertices: mesh.vertices, values: new Map() };
    caches.set(mesh.faces, entry);
  }
  return entry.values;
}

/** The value of `compute(mesh)`, computed once for these vertices and faces. */
export function cachedFor<T>(mesh: Trimesh, compute: (mesh: Trimesh) => T): T {
  const values = valuesOf(mesh);
  if (!values.has(compute)) values.set(compute, compute(mesh));
  return values.get(compute) as T;
}

/** Store a value that is already known, as if `compute(mesh)` had returned it. */
export function setCachedFor<T>(mesh: Trimesh, compute: (mesh: Trimesh) => T, value: T): void {
  valuesOf(mesh).set(compute, value);
}

/** `mesh.face_normals`. Do not change the array. */
export const meshFaceNormals = (mesh: Trimesh): Float64Array => cachedFor(mesh, faceNormals);
/** `mesh.area_faces`. Do not change the array. */
export const meshAreaFaces = (mesh: Trimesh): Float64Array => cachedFor(mesh, areaFaces);
/** `mesh.is_watertight` and `mesh.is_winding_consistent`. */
export const meshWatertight = (mesh: Trimesh): { isWatertight: boolean; isWindingConsistent: boolean } =>
  cachedFor(mesh, checkWatertight);
/** `mesh.is_volume`. */
export const meshIsVolume = (mesh: Trimesh): boolean => cachedFor(mesh, isVolume);

export interface UnitNormals {
  normals: Float64Array;
  /** 1 for faces whose normal is finite and longer than 1e-12. */
  valid: Uint8Array;
}

function unitFaceNormals(mesh: Trimesh): UnitNormals {
  const source = meshFaceNormals(mesh);
  const normals = new Float64Array(source.length);
  const valid = new Uint8Array(source.length / 3);
  for (let face = 0; face < valid.length; face += 1) {
    const x = source[3 * face]!;
    const y = source[3 * face + 1]!;
    const z = source[3 * face + 2]!;
    const length = Math.sqrt((x * x + y * y) + z * z);
    if (!(Number.isFinite(length) && length > 1e-12)) continue;
    valid[face] = 1;
    normals[3 * face] = x / length;
    normals[3 * face + 1] = y / length;
    normals[3 * face + 2] = z / length;
  }
  return { normals, valid };
}

/** `_normalize_face_normals(mesh.face_normals)`; invalid normals are zero. Do not change the arrays. */
export const meshUnitNormals = (mesh: Trimesh): UnitNormals => cachedFor(mesh, unitFaceNormals);

/** The undirected edges of the faces, each with its faces: upstream's `edge_to_faces` as flat arrays. */
export interface EdgeFaces {
  edgeCount: number;
  /** Edge of each corner (`0-1`, `1-2`, `2-0`) of each face, or -1 if the face was left out. */
  edgeOf: Int32Array;
  /** The faces of edge `e` are `faces[start[e]] .. faces[start[e + 1] - 1]`, in increasing order. */
  start: Int32Array;
  faces: Int32Array;
}

/** With `skipCollapsed`, faces that use a vertex twice are left out. */
export function edgeFaces(faces: FaceArray, vertexCount: number, { skipCollapsed }: { skipCollapsed: boolean }): EdgeFaces {
  const { order, low, high } = sortFaceEdges(faces, vertexCount);
  const edgeOf = new Int32Array(faces.length).fill(-1);
  const incident = new Int32Array(faces.length);
  const start = new Int32Array(faces.length + 1);
  let edgeCount = 0;
  let used = 0;
  let lastLow = -1;
  let lastHigh = -1;
  for (const corner of order) {
    const face = Math.floor(corner / 3);
    if (skipCollapsed) {
      const a = faces[3 * face]!;
      const b = faces[3 * face + 1]!;
      const c = faces[3 * face + 2]!;
      if (a === b || b === c || c === a) continue;
    }
    if (low[corner] !== lastLow || high[corner] !== lastHigh) {
      lastLow = low[corner]!;
      lastHigh = high[corner]!;
      start[edgeCount] = used;
      edgeCount += 1;
    }
    edgeOf[corner] = edgeCount - 1;
    incident[used] = face;
    used += 1;
  }
  start[edgeCount] = used;
  return { edgeCount, edgeOf, start: start.slice(0, edgeCount + 1), faces: incident.slice(0, used) };
}

/** Takes parts of a mesh, each with only its own vertices in index order. */
export class PartExtractor {
  private readonly inverse: Uint32Array;

  constructor(private readonly vertices: ArrayLike<number>, vertexCount: number) {
    this.inverse = new Uint32Array(vertexCount);
  }

  /** `np.unique(faces, return_inverse=True)` and `vertices[referenced]`. */
  extract(faces: FaceArray): { vertices: Float64Array; faces: Uint32Array; referenced: Uint32Array } {
    const sorted = Uint32Array.from(faces).sort();
    let count = 0;
    for (let index = 0; index < sorted.length; index += 1) {
      if (count === 0 || sorted[index] !== sorted[count - 1]) sorted[count++] = sorted[index]!;
    }
    const referenced = sorted.slice(0, count);
    const vertices = new Float64Array(count * 3);
    for (let index = 0; index < count; index += 1) {
      const vertex = referenced[index]!;
      this.inverse[vertex] = index;
      for (let axis = 0; axis < 3; axis += 1) vertices[3 * index + axis] = this.vertices[3 * vertex + axis]!;
    }
    const local = new Uint32Array(faces.length);
    for (let index = 0; index < faces.length; index += 1) local[index] = this.inverse[faces[index]!]!;
    return { vertices, faces: local, referenced };
  }
}

/** `faces[indices]`. */
export function takeFaces(faces: FaceArray, indices: ArrayLike<number>): Uint32Array {
  const out = new Uint32Array(indices.length * 3);
  for (let index = 0; index < indices.length; index += 1) {
    const face = 3 * indices[index]!;
    out[3 * index] = faces[face]!;
    out[3 * index + 1] = faces[face + 1]!;
    out[3 * index + 2] = faces[face + 2]!;
  }
  return out;
}

/**
 * `rows @ vector` for rows of three. Accelerate's matrix-vector product, which NumPy uses here, adds in order
 * and is not fused; `matmul()` of lib/np_reduce.ts is the order of a matrix-matrix product.
 */
export function rowsTimesVector(rows: Float64Array, vector: readonly [number, number, number] | Float64Array): Float64Array {
  const out = new Float64Array(rows.length / 3);
  for (let row = 0; row < out.length; row += 1) {
    out[row] = (rows[3 * row]! * vector[0]! + rows[3 * row + 1]! * vector[1]!) + rows[3 * row + 2]! * vector[2]!;
  }
  return out;
}
