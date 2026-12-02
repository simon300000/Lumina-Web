// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/selection.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Candidate lists need `await initGeos()` first (footprints).

import { ValueError } from "../../engine/errors.ts";
import { matmul, norm, pairwiseSum } from "../../lib/np_reduce.ts";
import { pyInt } from "../../lib/py_builtins.ts";
import { cos, radians } from "../../lib/py_math.ts";
import type { Trimesh } from "../../lib/trimesh.ts";
import { areaFaces, faceAdjacency, faceNormals } from "../../lib/trimesh_ops.ts";
import { buildSurfaceFootprint } from "./footprint.ts";
import { ModelSurfaceError, type SurfaceCandidate, type SurfaceSelection, type Vec3 } from "./types.ts";

export const SLICER_SURFACE_PICK_LIMIT = 254;

export interface PlanarOptions {
  angleToleranceDeg?: number;
  planeToleranceMm?: number;
}

interface MeshArrays {
  normals: Float64Array;
  faces: ArrayLike<number>;
  vertices: ArrayLike<number>;
  areaFaces: Float64Array;
  adjacency: Map<number, number[]>;
  faceCount: number;
}

function meshArrays(mesh: Trimesh): MeshArrays {
  return {
    normals: faceNormals(mesh),
    faces: mesh.faces,
    vertices: mesh.vertices,
    areaFaces: areaFaces(mesh),
    adjacency: buildFaceAdjacency(mesh),
    faceCount: mesh.faceCount,
  };
}

/** Select connected faces that stay on the seed face's plane. */
export function selectPlanarComponent(
  mesh: Trimesh, faceIndex: number, { angleToleranceDeg = 1.0, planeToleranceMm = 0.05 }: PlanarOptions = {},
): SurfaceSelection {
  return selectFromArrays(meshArrays(mesh), faceIndex, angleToleranceDeg, planeToleranceMm);
}

/** List large planar candidates suitable for slicer-style face picking. */
export function listPlanarSurfaceCandidates(
  mesh: Trimesh,
  {
    angleToleranceDeg = 1.0, planeToleranceMm = 0.05, minAreaMm2 = 5.0, maxCandidates = SLICER_SURFACE_PICK_LIMIT,
  }: PlanarOptions & { minAreaMm2?: number; maxCandidates?: number } = {},
): SurfaceCandidate[] {
  const arrays = meshArrays(mesh);
  const visited = new Set<number>();
  const candidates: SurfaceCandidate[] = [];
  for (let faceIndex = 0; faceIndex < arrays.faceCount; faceIndex += 1) {
    if (visited.has(faceIndex)) continue;
    let selection: SurfaceSelection;
    try {
      selection = selectFromArrays(arrays, faceIndex, angleToleranceDeg, planeToleranceMm);
    } catch (error) {
      if (!(error instanceof ModelSurfaceError)) throw error;
      visited.add(faceIndex);
      continue;
    }
    for (const face of selection.face_indices) visited.add(face);
    if (selection.area_mm2 < minAreaMm2) continue;
    let footprint;
    try {
      footprint = buildSurfaceFootprint(mesh, selection.face_indices);
    } catch (error) {
      if (!(error instanceof ModelSurfaceError)) throw error;
      continue;
    }
    const seedFace = selection.face_indices[0]!;
    candidates.push({
      id: surfaceCandidateId(seedFace),
      face_index: seedFace,
      face_indices: selection.face_indices,
      normal: selection.normal,
      plane_origin: selection.plane_origin,
      area_mm2: selection.area_mm2,
      face_count: selection.face_count,
      footprint,
    });
  }
  // list.sort(key=area, reverse=True) is stable.
  candidates.sort((a, b) => (a.area_mm2 < b.area_mm2 ? 1 : a.area_mm2 > b.area_mm2 ? -1 : 0));
  return candidates.slice(0, Math.max(0, maxCandidates));
}

/** Return the stable public id for a surface candidate seed face. */
export function surfaceCandidateId(faceIndex: number): string {
  return `surface-${Math.trunc(faceIndex)}`;
}

/** Decode a public surface candidate id into its seed face index. */
export function faceIndexFromSurfaceCandidateId(candidateId: string): number {
  const prefix = "surface-";
  if (!candidateId.startsWith(prefix)) throw new ModelSurfaceError("Selected surface candidate is invalid.");
  let faceIndex: bigint;
  try {
    faceIndex = pyInt(candidateId.slice(prefix.length));
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    throw new ModelSurfaceError("Selected surface candidate is invalid.");
  }
  if (faceIndex < 0n) throw new ModelSurfaceError("Selected surface candidate is invalid.");
  return Number(faceIndex);
}

const unit = (values: Float64Array, row: number): [Float64Array, number] => {
  const vector = values.subarray(3 * row, 3 * row + 3);
  const length = norm(vector);
  return [vector.map((value) => value / length), length];
};

function selectFromArrays(
  arrays: MeshArrays, faceIndex: number, angleToleranceDeg: number, planeToleranceMm: number,
): SurfaceSelection {
  const { normals, faces, vertices, adjacency, faceCount } = arrays;
  if (faceIndex < 0 || faceIndex >= faceCount) {
    throw new ModelSurfaceError("Selected face index is outside the model.");
  }
  const [seedNormal, normalLength] = unit(normals, faceIndex);
  if (!(normalLength > 0.0)) throw new ModelSurfaceError("Selected face has invalid normal.");
  const corner = (face: number, index: number, axis: number): number => vertices[3 * faces[3 * face + index]! + axis]!;
  // vertices[faces[face_index]].mean(axis=0)
  const seedOrigin = Float64Array.from([0, 1, 2], (axis) =>
    ((corner(faceIndex, 0, axis) + corner(faceIndex, 1, axis)) + corner(faceIndex, 2, axis)) / 3);
  const minDot = cos(radians(angleToleranceDeg));

  const selected = new Set<number>();
  const pending = [faceIndex];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (selected.has(current)) continue;
    const [currentNormal, currentLength] = unit(normals, current);
    if (!(currentLength > 0.0)) continue;
    const alignment = currentNormal[0]! * seedNormal[0]! + currentNormal[1]! * seedNormal[1]! + currentNormal[2]! * seedNormal[2]!;
    if (alignment < minDot) continue;
    const relative = new Float64Array(9);
    for (let index = 0; index < 3; index += 1) {
      for (let axis = 0; axis < 3; axis += 1) relative[3 * index + axis] = corner(current, index, axis) - seedOrigin[axis]!;
    }
    const distances = matmul(relative, seedNormal, 3).map(Math.abs);
    // float(np.max(...)): NaN wins.
    const largest = distances.some(Number.isNaN) ? NaN : Math.max(...distances);
    if (largest > planeToleranceMm) continue;
    selected.add(current);
    pending.push(...(adjacency.get(current) ?? []));
  }
  if (selected.size === 0) throw new ModelSurfaceError("No planar surface could be selected.");

  const selectedIndices = [...selected].sort((a, b) => a - b);
  const area = pairwiseSum(Float64Array.from(selectedIndices, (face) => arrays.areaFaces[face]!));
  return {
    face_indices: selectedIndices,
    normal: [seedNormal[0]!, seedNormal[1]!, seedNormal[2]!] as Vec3,
    plane_origin: [seedOrigin[0]!, seedOrigin[1]!, seedOrigin[2]!] as Vec3,
    area_mm2: area,
    face_count: selectedIndices.length,
  };
}

function buildFaceAdjacency(mesh: Trimesh): Map<number, number[]> {
  const adjacency = new Map<number, number[]>();
  const pairs = faceAdjacency(mesh);
  for (let index = 0; index < pairs.length; index += 2) {
    const left = pairs[index]!;
    const right = pairs[index + 1]!;
    if (!adjacency.has(left)) adjacency.set(left, []);
    adjacency.get(left)!.push(right);
    if (!adjacency.has(right)) adjacency.set(right, []);
    adjacency.get(right)!.push(left);
  }
  return adjacency;
}
