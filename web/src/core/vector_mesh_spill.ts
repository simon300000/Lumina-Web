// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_mesh_spill.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { PyError } from "../lib/types.ts";
import { Trimesh } from "../lib/trimesh.ts";
import { type Matrix4, applyTransform, flipFaces, flipsWinding } from "../lib/trimesh_ops.ts";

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
    if (this.componentCount === 0) throw new PyError("ValueError", "Vector layered-volume has no component meshes");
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
  if (flipsWinding(matrix)) flipFaces(faces);
  return new Trimesh(vertices, faces, mesh.metadata);
}
