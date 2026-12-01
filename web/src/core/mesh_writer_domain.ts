// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/mesh_writer_domain.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Bounded float32 preparation for canonical indexed shell meshes. */

import { ValueError } from "../engine/errors.ts";
import type { FaceArray, Trimesh, VertexArray } from "../lib/trimesh.ts";
import type { MeshExportPartRange } from "./mesh_export_parts.ts";
import { copyMeshArray } from "./vector_mesh_spill.ts";

const FACE_CHUNK_SIZE = 65_536;
const CONTACT_SHIFT_STEPS_MM = [0.0001, 0.0002, 0.0004];
const DIRECTION_EPSILON = 1e-12;
const FRAME_NORMAL_TOLERANCE = 1e-6;

type Vector3 = [number, number, number];

/** Encode a normal in the mesh's own orthogonal frame, independent of rotation. */
function orthogonalNormalBit(x: number, y: number, z: number, frameAxes: Vector3[]): number {
  for (let axisIndex = 0; axisIndex < frameAxes.length; axisIndex += 1) {
    const axis = frameAxes[axisIndex]!;
    const projection = x * axis[0] + y * axis[1] + z * axis[2];
    if (
      Math.abs(Math.abs(projection) - 1.0) <= FRAME_NORMAL_TOLERANCE
      && Math.max(
        Math.abs(x - projection * axis[0]),
        Math.abs(y - projection * axis[1]),
        Math.abs(z - projection * axis[2]),
      ) <= FRAME_NORMAL_TOLERANCE
    ) {
      return 1 << (axisIndex * 2 + (projection < 0.0 ? 1 : 0));
    }
  }
  if (
    frameAxes.length >= 3
    || frameAxes.some((axis) =>
      Math.abs(x * axis[0] + y * axis[1] + z * axis[2]) > FRAME_NORMAL_TOLERANCE)
  ) {
    throw new ValueError("Canonical contact faces do not share an orthogonal frame");
  }
  frameAxes.push([x, y, z]);
  // The axis now matches itself, as in the next pass of the original loop.
  return orthogonalNormalBit(x, y, z, frameAxes);
}

/** Write one face's cross product into `output` and return its length. */
function faceNormal(
  vertices: VertexArray,
  faces: Uint32Array,
  face: number,
  output: Float64Array,
  outputOffset: number,
): number {
  const a = faces[face * 3]! * 3;
  const b = faces[face * 3 + 1]! * 3;
  const c = faces[face * 3 + 2]! * 3;
  const ux = vertices[b]! - vertices[a]!;
  const uy = vertices[b + 1]! - vertices[a + 1]!;
  const uz = vertices[b + 2]! - vertices[a + 2]!;
  const vx = vertices[c]! - vertices[a]!;
  const vy = vertices[c + 1]! - vertices[a + 1]!;
  const vz = vertices[c + 2]! - vertices[a + 2]!;
  const x = uy * vz - uz * vy;
  const y = uz * vx - ux * vz;
  const z = ux * vy - uy * vx;
  output[outputOffset] = x;
  output[outputOffset + 1] = y;
  output[outputOffset + 2] = z;
  return Math.sqrt(x * x + y * y + z * z);
}

/** Inward unit directions, as a flat array in `duplicateVertices` order. */
function duplicateVertexDirections(
  writerVertices: Float32Array,
  sourceVertices: VertexArray,
  faces: Uint32Array,
  duplicateMask: Uint8Array,
  duplicateVertices: Uint32Array,
): Float64Array {
  const faceCount = faces.length / 3;
  // Indexed by vertex instead of by duplicate, so no local index is needed.
  const normalMasks = new Uint8Array(duplicateMask.length);
  const frameAxes: Vector3[] = [];
  const selectedFaces = new Uint32Array(Math.min(FACE_CHUNK_SIZE, faceCount));
  const normals = new Float64Array(selectedFaces.length * 3);

  for (let start = 0; start < faceCount; start += FACE_CHUNK_SIZE) {
    const stop = Math.min(start + FACE_CHUNK_SIZE, faceCount);
    let selectedCount = 0;
    for (let face = start; face < stop; face += 1) {
      if (
        duplicateMask[faces[face * 3]!]
        || duplicateMask[faces[face * 3 + 1]!]
        || duplicateMask[faces[face * 3 + 2]!]
      ) {
        selectedFaces[selectedCount] = face;
        selectedCount += 1;
      }
    }
    // Each check covers the whole chunk before the next one, which decides the error.
    for (let index = 0; index < selectedCount; index += 1) {
      if (faceNormal(writerVertices, faces, selectedFaces[index]!, normals, index * 3) <= 0.0) {
        throw new ValueError("Canonical mesh contains a degenerate contact face");
      }
    }
    for (let index = 0; index < selectedCount; index += 1) {
      const offset = index * 3;
      const length = faceNormal(sourceVertices, faces, selectedFaces[index]!, normals, offset);
      if (length <= 0.0) {
        throw new ValueError("Canonical mesh contains a degenerate contact face");
      }
      normals[offset] = normals[offset]! / length;
      normals[offset + 1] = normals[offset + 1]! / length;
      normals[offset + 2] = normals[offset + 2]! / length;
    }
    for (let index = 0; index < selectedCount; index += 1) {
      const offset = index * 3;
      const bit = orthogonalNormalBit(
        normals[offset]!, normals[offset + 1]!, normals[offset + 2]!, frameAxes,
      );
      const faceOffset = selectedFaces[index]! * 3;
      for (let corner = 0; corner < 3; corner += 1) {
        normalMasks[faces[faceOffset + corner]!]! |= bit;
      }
    }
  }

  const directions = new Float64Array(duplicateVertices.length * 3);
  for (let index = 0; index < duplicateVertices.length; index += 1) {
    const mask = normalMasks[duplicateVertices[index]!]!;
    let x = 0.0;
    let y = 0.0;
    let z = 0.0;
    for (let axisIndex = 0; axisIndex < frameAxes.length; axisIndex += 1) {
      const axis = frameAxes[axisIndex]!;
      // A positive outward normal requires an inward negative displacement,
      // and vice versa. Opposing incident faces cancel on that axis.
      const positive = (mask >> (axisIndex * 2)) & 1;
      const negative = (mask >> (axisIndex * 2 + 1)) & 1;
      const coefficient = negative - positive;
      x += coefficient * axis[0];
      y += coefficient * axis[1];
      z += coefficient * axis[2];
    }
    const length = Math.sqrt(x * x + y * y + z * z);
    if (length <= DIRECTION_EPSILON) {
      throw new ValueError("Canonical mesh contact has no bounded inward direction");
    }
    directions[index * 3] = x / length;
    directions[index * 3 + 1] = y / length;
    directions[index * 3 + 2] = z / length;
  }
  return directions;
}

function validatePartRanges(
  vertexCount: number,
  faces: FaceArray,
  partRanges: readonly MeshExportPartRange[],
): void {
  for (const part of partRanges) {
    let valid = part.vertexStart >= 0
      && part.faceStart >= 0
      && part.vertexStop <= vertexCount
      && part.faceStop * 3 <= faces.length
      && part.vertexStop > part.vertexStart
      && part.faceStop > part.faceStart;
    for (let index = part.faceStart * 3; valid && index < part.faceStop * 3; index += 1) {
      valid = faces[index]! >= part.vertexStart && faces[index]! < part.vertexStop;
    }
    if (!valid) throw new ValueError("Canonical mesh export part range is invalid");
  }
}

/**
 * Mark the vertices that share their exact position with another vertex, like
 * `np.unique(vertices, axis=0)` with counts (0.0 equals -0.0; input is finite).
 * Returns null when all positions are unique.
 */
function findDuplicateVertices(vertices: Float32Array): Uint8Array | null {
  const count = vertices.length / 3;
  let capacity = 16;
  while (capacity < count * 2) capacity *= 2;
  const table = new Uint32Array(capacity); // vertex index + 1, or 0 when empty
  const bits = new Uint32Array(vertices.buffer, vertices.byteOffset, vertices.length);
  let duplicates: Uint8Array | null = null;
  for (let vertex = 0; vertex < count; vertex += 1) {
    const offset = vertex * 3;
    let hash = 0;
    for (let axis = 0; axis < 3; axis += 1) {
      const value = bits[offset + axis]!;
      hash = Math.imul(hash ^ (value === 0x80000000 ? 0 : value), 0x9e3779b1);
      hash ^= hash >>> 15;
    }
    let slot = hash & (capacity - 1);
    for (;;) {
      const entry = table[slot]!;
      if (entry === 0) {
        table[slot] = vertex + 1;
        break;
      }
      const other = (entry - 1) * 3;
      if (
        vertices[other] === vertices[offset]
        && vertices[other + 1] === vertices[offset + 1]
        && vertices[other + 2] === vertices[offset + 2]
      ) {
        duplicates ??= new Uint8Array(count);
        duplicates[entry - 1] = 1;
        duplicates[vertex] = 1;
        break;
      }
      slot = (slot + 1) & (capacity - 1);
    }
  }
  return duplicates;
}

/**
 * Prepare canonical indexed shells without changing their triangles.
 *
 * The labeled mesher can represent edge/point contacts with separate vertex
 * indices at the same exact coordinate. 3MF stores float32 coordinates, so
 * this function separates only those coincident writer-domain vertices by at
 * most 0.0004 mm. The caller performs the one final array-domain triangle
 * check immediately before handing these arrays to the native writer.
 *
 * `mesh` is in final millimetre coordinates; `partRanges` are its independently
 * closed shells. The result can share the mesh's own arrays: treat it as read-only.
 */
export function prepareIndexedShellsForFloat32Export(
  mesh: Pick<Trimesh, "vertices" | "faces">,
  partRanges: readonly MeshExportPartRange[],
): { vertices: Float32Array; faces: Uint32Array } {
  if (!mesh.vertices.length || !mesh.faces.length || !partRanges.length) {
    throw new ValueError("Canonical mesh export arrays are invalid");
  }

  const vertices = copyMeshArray(mesh.vertices, Float32Array);
  const faces = copyMeshArray(mesh.faces, Uint32Array);
  if (!vertices.every(Number.isFinite)) {
    throw new ValueError("Canonical mesh export coordinates are not finite");
  }
  validatePartRanges(vertices.length / 3, faces, partRanges);

  const duplicateMask = findDuplicateVertices(vertices);
  if (!duplicateMask) return { vertices, faces };

  let duplicateCount = 0;
  for (const marked of duplicateMask) duplicateCount += marked;
  const duplicateVertices = new Uint32Array(duplicateCount);
  let cursor = 0;
  for (let vertex = 0; vertex < duplicateMask.length; vertex += 1) {
    if (duplicateMask[vertex]) duplicateVertices[cursor++] = vertex;
  }
  const directions = duplicateVertexDirections(
    vertices, mesh.vertices, faces, duplicateMask, duplicateVertices,
  );
  const candidate = vertices.slice();
  for (const shiftMm of CONTACT_SHIFT_STEPS_MM) {
    for (let index = 0; index < duplicateCount; index += 1) {
      const offset = duplicateVertices[index]! * 3;
      for (let axis = 0; axis < 3; axis += 1) {
        candidate[offset + axis] = vertices[offset + axis]! + directions[index * 3 + axis]! * shiftMm;
      }
    }
    if (!findDuplicateVertices(candidate)) return { vertices: candidate, faces };
  }
  throw new ValueError("Canonical mesh contacts exceed the bounded repair grid");
}
