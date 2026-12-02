// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_mesh_spill.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { ValueError } from "../engine/errors.ts";
import { type FaceArray, Trimesh, type VertexArray } from "../lib/trimesh.ts";
import { type Matrix4, applyTransform, flipFaces } from "../lib/trimesh_ops.ts";

/**
 * Convert a flat Nx3 mesh array to the 3MF writer's element type, subtracting
 * `offset` (a validated face-index origin). The source itself is returned when no
 * change is needed, so callers must treat the result as read-only.
 *
 * Typed-array conversion matches NumPy: float64 rounds to the nearest float32 and
 * integers wrap. The disk spill of the original has no counterpart here; the result
 * is always an in-memory array.
 */
export function copyMeshArray(source: VertexArray, dtype: Float32ArrayConstructor): Float32Array;
export function copyMeshArray(
  source: FaceArray,
  dtype: Uint32ArrayConstructor,
  options?: { offset?: number },
): Uint32Array;
export function copyMeshArray(
  source: VertexArray | FaceArray,
  dtype: Float32ArrayConstructor | Uint32ArrayConstructor,
  options: { offset?: number } = {},
): Float32Array | Uint32Array {
  const offset = options.offset ?? 0;
  if (offset === 0) {
    if (source instanceof dtype) return source as Float32Array | Uint32Array;
    return new dtype(source);
  }
  const result = new dtype(source.length);
  for (let index = 0; index < source.length; index += 1) result[index] = source[index]! - offset;
  return result;
}

/**
 * Concatenate component meshes in order, without merging vertices.
 *
 * Upstream spills large results to memory-mapped temporary files. Browsers
 * cannot map files, so everything stays in memory. Each component is released
 * as soon as it is copied into the result.
 */
export class AdaptiveMeshAccumulator {
  #meshes: (Trimesh | undefined)[] = [];
  #vertexCount = 0;
  #faceCount = 0;
  componentCount = 0;

  add(mesh: Trimesh): void {
    this.#meshes.push(mesh);
    this.#vertexCount += mesh.vertexCount;
    this.#faceCount += mesh.faceCount;
    this.componentCount += 1;
  }

  /** Can only be called once. */
  finish(): Trimesh {
    if (this.componentCount === 0) throw new ValueError("Vector layered-volume has no component meshes");
    const meshes = this.#meshes;
    this.#meshes = [];
    const vertices = new Float64Array(3 * this.#vertexCount);
    const faces = new Uint32Array(3 * this.#faceCount);
    let vertexCursor = 0;
    let faceCursor = 0;
    for (let index = 0; index < meshes.length; index += 1) {
      const mesh = meshes[index]!;
      meshes[index] = undefined;
      vertices.set(mesh.vertices, 3 * vertexCursor);
      for (let i = 0; i < mesh.faces.length; i += 1) faces[faceCursor + i] = mesh.faces[i]! + vertexCursor;
      vertexCursor += mesh.vertexCount;
      faceCursor += mesh.faces.length;
    }
    return new Trimesh(vertices, faces);
  }
}

/**
 * Reflect a canonical mesh in place, without a second copy of its arrays.
 * Use the returned mesh afterwards, not the input. Other matrices and meshes
 * use the normal transform, which copies.
 */
export function transformLayeredMesh(mesh: Trimesh, matrix: Matrix4): Trimesh {
  const isReflection = matrix.length === 16 && matrix.every((value, index) =>
    index % 5 !== 0 ? value === 0 : index === 15 ? value === 1 : Math.abs(value) === 1);
  if (!("vector_layer_geometry" in mesh.metadata) || !isReflection) return applyTransform(mesh, matrix);
  const { vertices, faces } = mesh;
  const signs = [matrix[0]!, matrix[5]!, matrix[10]!];
  for (let i = 0; i < vertices.length; i += 1) {
    vertices[i] = vertices[i]! * signs[i % 3]! + 0; // never -0, as after a matrix product
  }
  if (signs[0]! * signs[1]! * signs[2]! < 0) flipFaces(faces);
  return new Trimesh(vertices, faces, mesh.metadata);
}
