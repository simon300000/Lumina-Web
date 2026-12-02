// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The trimesh 5.2.2 (MIT, https://github.com/mikedh/trimesh) operations that the
 * vector, keychain and kit code needs. Meshes are never changed in place;
 * every function returns a new one. Visuals and attributes are not handled.
 */

import { triangulateFloat64 } from "../wasm/earcut.ts";
import type { Polygon } from "../wasm/geos.ts";
import { ValueError } from "../engine/errors.ts";
import { det3 } from "./det3.ts";
import { mean } from "./np_reduce.ts";
import { type FaceArray, Trimesh } from "./trimesh.ts";

/**
 * Directed edges `0-1, 1-2, 2-0` of each face, ordered by their undirected
 * `(low, high)` vertex pair. Edges with the same pair keep their face order.
 */
export interface SortedEdges {
  /** `order[i]` is an edge index `3 * face + corner`. */
  order: Uint32Array;
  low: Uint32Array;
  high: Uint32Array;
}

export function sortFaceEdges(faces: FaceArray, vertexCount: number): SortedEdges {
  const n = faces.length;
  const low = new Uint32Array(n);
  const high = new Uint32Array(n);
  for (let edge = 0; edge < n; edge += 1) {
    const a = faces[edge]!;
    const b = faces[edge % 3 === 2 ? edge - 2 : edge + 1]!;
    low[edge] = Math.min(a, b);
    high[edge] = Math.max(a, b);
  }
  // Two stable counting sorts: by the high vertex, then by the low vertex.
  let order = new Uint32Array(n).map((_, index) => index);
  for (const keys of [high, low]) {
    const starts = new Uint32Array(vertexCount + 1);
    for (const key of keys) starts[key + 1]! += 1;
    for (let vertex = 0; vertex < vertexCount; vertex += 1) starts[vertex + 1]! += starts[vertex]!;
    const next = new Uint32Array(n);
    for (const edge of order) next[starts[keys[edge]!]++] = edge;
    order = next;
  }
  return { order, low, high };
}

/** Calls `visit` with each group of edges that share the same two vertices. */
export function forEachEdgeGroup(edges: SortedEdges, visit: (start: number, end: number) => void): void {
  const { order, low, high } = edges;
  for (let start = 0; start < order.length;) {
    const first = order[start]!;
    let end = start + 1;
    while (end < order.length && low[order[end]!] === low[first] && high[order[end]!] === high[first]) end += 1;
    visit(start, end);
    start = end;
  }
}

/** `graph.is_watertight`. Both values are false for an empty mesh. */
export function checkWatertight(mesh: Trimesh): { isWatertight: boolean; isWindingConsistent: boolean } {
  const { faces } = mesh;
  if (faces.length === 0 || mesh.vertices.length === 0) return { isWatertight: false, isWindingConsistent: false };
  const edges = sortFaceEdges(faces, mesh.vertexCount);
  let paired = 0;
  let isWindingConsistent = true;
  forEachEdgeGroup(edges, (start, end) => {
    if (end - start !== 2) return;
    paired += 2;
    // The second vertex of one edge must be the first vertex of the other.
    const first = edges.order[start]!;
    const firstEnd = faces[first % 3 === 2 ? first - 2 : first + 1]!;
    if (firstEnd !== faces[edges.order[start + 1]!]) isWindingConsistent = false;
  });
  return { isWatertight: paired === faces.length, isWindingConsistent };
}

function forEachFaceCross(
  mesh: Trimesh, visit: (x: number, y: number, z: number, a: number, b: number, c: number) => void,
): void {
  const { vertices: v, faces } = mesh;
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i]! * 3;
    const b = faces[i + 1]! * 3;
    const c = faces[i + 2]! * 3;
    const ux = v[b]! - v[a]!;
    const uy = v[b + 1]! - v[a + 1]!;
    const uz = v[b + 2]! - v[a + 2]!;
    const wx = v[c]! - v[b]!;
    const wy = v[c + 1]! - v[b + 1]!;
    const wz = v[c + 2]! - v[b + 2]!;
    visit(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx, a, b, c);
  }
}

/** `Trimesh.area_faces`. */
export function areaFaces(mesh: Trimesh): Float64Array {
  const out = new Float64Array(mesh.faceCount);
  let face = 0;
  forEachFaceCross(mesh, (x, y, z) => {
    out[face] = Math.sqrt(x * x + y * y + z * z) / 2;
    face += 1;
  });
  return out;
}

/** `Trimesh.area`. The last digits can differ from NumPy's pairwise sum. */
export function meshArea(mesh: Trimesh): number {
  return areaFaces(mesh).reduce((total, value) => total + value, 0);
}

/** `Trimesh.volume`. The last digits can differ from NumPy's pairwise sum. */
export function meshVolume(mesh: Trimesh): number {
  const { vertices: v } = mesh;
  let total = 0;
  forEachFaceCross(mesh, (x, _y, _z, a, b, c) => {
    total += x * (v[a]! + v[b]! + v[c]!);
  });
  return total / 6;
}

/** Row-major 4x4 matrix. */
export type Matrix4 = readonly number[];

function checkMatrix(matrix: Matrix4): void {
  if (matrix.length !== 16) throw new ValueError("Transformation matrix must be (4, 4)!");
}

/** `np.ptp`, as in `util.allclose`. NaN and `inf - inf` give NaN. */
const peakToPeak = (values: readonly number[]): number => Math.max(...values) - Math.min(...values);

/**
 * `transformations.flips_winding`. Almost singular matrices can give the other sign than
 * NumPy with Accelerate (a known difference, see lib/det3.ts).
 */
export function flipsWinding(m: Matrix4): boolean {
  return det3([m[0]!, m[1]!, m[2]!, m[4]!, m[5]!, m[6]!, m[8]!, m[9]!, m[10]!]) < 0;
}

/** Reverses the winding of every face in place. */
export function flipFaces(faces: FaceArray): void {
  for (let i = 0; i < faces.length; i += 3) {
    const first = faces[i]!;
    faces[i] = faces[i + 2]!;
    faces[i + 2] = first;
  }
}

/**
 * `Trimesh.apply_transform`, including the winding flip for reflections. It has three different
 * identity checks, and NaN makes each of them false. The product is not NumPy's `np.dot` yet.
 */
export function applyTransform(mesh: Trimesh, matrix: Matrix4): Trimesh {
  checkMatrix(matrix);
  const difference = matrix.map((value, index) => value - (index % 5 === 0 ? 1 : 0));
  if (peakToPeak(difference) < 1e-8) return mesh;
  const vertices = Float64Array.from(mesh.vertices);
  if (!(Math.max(...difference.map(Math.abs)) < 1e-8)) {
    const m = matrix;
    for (let i = 0; i < vertices.length; i += 3) {
      const x = vertices[i]!;
      const y = vertices[i + 1]!;
      const z = vertices[i + 2]!;
      for (let row = 0; row < 3; row += 1) {
        vertices[i + row] = m[4 * row]! * x + m[4 * row + 1]! * y + m[4 * row + 2]! * z + m[4 * row + 3]!;
      }
    }
  }
  const faces = mesh.faces.slice();
  const hasRotation = !(peakToPeak(difference.filter((_, index) => index < 12 && index % 4 < 3)) < 1e-6);
  if (hasRotation && flipsWinding(matrix)) flipFaces(faces);
  return new Trimesh(vertices, faces, mesh.metadata);
}

/** `Trimesh.apply_translation`. */
export function applyTranslation(mesh: Trimesh, x: number, y: number, z: number): Trimesh {
  return applyTransform(mesh, [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z, 0, 0, 0, 1]);
}

function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

function selectVertices(mesh: Trimesh, kept: readonly number[], inverse: Uint32Array): Trimesh {
  const vertices = new Float64Array(kept.length * 3);
  kept.forEach((vertex, index) => {
    for (let axis = 0; axis < 3; axis += 1) vertices[3 * index + axis] = mesh.vertices[3 * vertex + axis]!;
  });
  return new Trimesh(vertices, mesh.faces.slice().map((vertex) => inverse[vertex]!), mesh.metadata);
}

function referencedVertices(mesh: Trimesh): Uint8Array {
  const referenced = new Uint8Array(mesh.vertexCount);
  if (mesh.faces.length === 0) referenced.fill(1);
  for (const vertex of mesh.faces) referenced[vertex] = 1;
  return referenced;
}

/**
 * `Trimesh.merge_vertices` with the default 8 digits and without textures or
 * cached normals. Keeps first occurrences in order and drops unreferenced vertices.
 */
export function mergeVertices(mesh: Trimesh): Trimesh {
  if (mesh.vertexCount === 0) return mesh;
  const referenced = referencedVertices(mesh);
  const inverse = new Uint32Array(mesh.vertexCount);
  const kept: number[] = [];
  const seen = new Map<string, number>();
  for (let vertex = 0; vertex < mesh.vertexCount; vertex += 1) {
    if (!referenced[vertex]) continue;
    const key = [0, 1, 2].map((axis) => roundHalfEven(mesh.vertices[3 * vertex + axis]! * 10 ** 8)).join();
    let index = seen.get(key);
    if (index === undefined) {
      index = kept.length;
      seen.set(key, index);
      kept.push(vertex);
    }
    inverse[vertex] = index;
  }
  return selectVertices(mesh, kept, inverse);
}

/** `Trimesh.remove_unreferenced_vertices`. */
export function removeUnreferencedVertices(mesh: Trimesh): Trimesh {
  if (mesh.vertexCount === 0 || mesh.faceCount === 0) return mesh;
  const inverse = new Uint32Array(mesh.vertexCount);
  const kept: number[] = [];
  referencedVertices(mesh).forEach((isReferenced, vertex) => {
    if (!isReferenced) return;
    inverse[vertex] = kept.length;
    kept.push(vertex);
  });
  return selectVertices(mesh, kept, inverse);
}

/** `Trimesh.update_faces` with a boolean mask. */
export function updateFaces(mesh: Trimesh, keep: (face: number) => boolean): Trimesh {
  const faces = mesh.faces.filter((_, index) => keep(Math.floor(index / 3)));
  return new Trimesh(mesh.vertices, faces, mesh.metadata);
}

/** `mesh.update_faces(mesh.unique_faces())`: keeps the first of each repeated face. */
export function keepUniqueFaces(mesh: Trimesh): Trimesh {
  const seen = new Set<string>();
  const keep = new Uint8Array(mesh.faceCount);
  for (let face = 0; face < keep.length; face += 1) {
    const key = mesh.faces.slice(3 * face, 3 * face + 3).sort().join();
    if (seen.has(key)) continue;
    seen.add(key);
    keep[face] = 1;
  }
  return updateFaces(mesh, (face) => keep[face] === 1);
}

/** `trimesh.util.concatenate` without visuals. Later metadata keys win. */
export function concatenate(meshes: readonly Trimesh[]): Trimesh {
  const vertices = new Float64Array(meshes.reduce((total, mesh) => total + mesh.vertices.length, 0));
  const faces = new Uint32Array(meshes.reduce((total, mesh) => total + mesh.faces.length, 0));
  const metadata: Record<string, unknown> = {};
  let vertexCursor = 0;
  let faceCursor = 0;
  for (const mesh of meshes) {
    vertices.set(mesh.vertices, vertexCursor * 3);
    mesh.faces.forEach((vertex, index) => {
      faces[faceCursor + index] = vertex + vertexCursor;
    });
    vertexCursor += mesh.vertexCount;
    faceCursor += mesh.faces.length;
    Object.assign(metadata, structuredClone(mesh.metadata));
  }
  return new Trimesh(vertices, faces, metadata);
}

/** `trimesh.creation.extrude_polygon` with its default engine, earcut. */
export function extrudePolygon(polygon: Polygon | null, height: number): Trimesh {
  // NumPy cannot read the empty triangulation as (n, 2) vertices.
  if (polygon === null || polygon.isEmpty) throw new ValueError("Vertices must be (n,2)");
  const flat = new Float64Array(polygon.rings.reduce((total, ring) => total + ring.length, 0));
  const ringEnds: number[] = [];
  let cursor = 0;
  for (const ring of polygon.rings) {
    flat.set(ring, cursor);
    cursor += ring.length;
    ringEnds.push(cursor / 2);
  }
  const prism = extrudeTriangulation(flat, triangulateFloat64(flat, ringEnds), height);
  // Trimesh(process=True) merges vertices and records it in the metadata.
  return mergeVertices(new Trimesh(prism.vertices, prism.faces, { processed: true }));
}

/** `trimesh.creation.extrude_triangulation` with `process=False`. Can reverse `faces` in place. */
export function extrudeTriangulation(flat: Float64Array, faces: Uint32Array, height: number): Trimesh {
  if (Math.abs(height) < 1e-8) throw new ValueError("Height must be nonzero!");

  // Make the first faces agree with the extrusion direction.
  const signs = new Float64Array(Math.min(10, faces.length / 3));
  for (let face = 0; face < signs.length; face += 1) {
    const [a, b, c] = [faces[3 * face]! * 2, faces[3 * face + 1]! * 2, faces[3 * face + 2]! * 2];
    signs[face] = (flat[a]! - flat[b]!) * (flat[b + 1]! - flat[c + 1]!) - (flat[a + 1]! - flat[b + 1]!) * (flat[b]! - flat[c]!);
  }
  if (signs.length > 0 && Math.sign(mean(signs)) !== Math.sign(height)) flipFaces(faces);

  const count = flat.length / 2;
  // trimesh sorts boundary edges by a hash: the high vertex first, then the low one.
  const edges = sortFaceEdges(faces, count);
  const boundary: number[] = [];
  forEachEdgeGroup(edges, (start, end) => {
    if (end - start === 1) boundary.push(edges.order[start]!);
  });
  boundary.sort((a, b) => edges.high[a]! - edges.high[b]! || edges.low[a]! - edges.low[b]!);

  const vertices = new Float64Array(3 * (2 * count + 4 * boundary.length));
  for (let i = 0; i < count; i += 1) {
    for (const [index, z] of [[i, 0], [count + i, height]] as const) {
      vertices.set([flat[2 * i]!, flat[2 * i + 1]!, z], 3 * index);
    }
  }
  const allFaces = new Uint32Array(2 * faces.length + 6 * boundary.length);
  for (let i = 0; i < faces.length; i += 3) {
    allFaces.set([faces[i + 2]!, faces[i + 1]!, faces[i]!], i);
  }
  for (let i = 0; i < faces.length; i += 1) allFaces[faces.length + i] = faces[i]! + count;
  boundary.forEach((edge, index) => {
    const start = faces[edge]! * 2;
    const end = faces[edge % 3 === 2 ? edge - 2 : edge + 1]! * 2;
    const base = 2 * count + 4 * index;
    vertices.set([
      flat[start]!, flat[start + 1]!, 0, flat[start]!, flat[start + 1]!, height,
      flat[end]!, flat[end + 1]!, 0, flat[end]!, flat[end + 1]!, height,
    ], 3 * base);
    allFaces.set([3, 1, 2, 2, 1, 0].map((corner) => base + corner), 2 * faces.length + 6 * index);
  });
  return new Trimesh(vertices, allFaces);
}
