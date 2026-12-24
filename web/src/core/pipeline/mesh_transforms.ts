// SPDX-License-Identifier: AGPL-3.0-only
// Web only: what trimesh's Trimesh and apply_transform() do in core/pipeline/s07_mesh_generation.py and
// core/pipeline/s08_auxiliary_meshes.py of Lumina-Layers (Lumina Studio) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import type { ReserveMemory } from "../../lib/reserve.ts";
import { Trimesh } from "../../lib/trimesh.ts";
import { type Matrix4, applyTransform } from "../../lib/trimesh_ops.ts";
import type { SurfaceMesh } from "../layered_meshing.ts";
import { copyMeshExportPartRanges, setMeshExportPartRanges } from "../mesh_export_parts.ts";
/** Rows of four values. */
function* rowsOfFour(values: Float64Array): Generator<Float64Array> {
  for (let at = 0; at < values.length; at += 4) yield values.subarray(at, at + 4);
}

/**
 * The `Trimesh` of a mesh from the builder, with its export parts. It uses the arrays of `surface` (and its
 * metadata) without copying them. The array of ranges is not needed afterwards.
 */
export function toTrimesh(surface: SurfaceMesh): Trimesh {
  const mesh = new Trimesh(surface.vertices, surface.faces, surface.metadata);
  if (surface.exportPartRanges.length > 0) {
    setMeshExportPartRanges(mesh, rowsOfFour(surface.exportPartRanges), {
      onlyWhenCombinedUnsafe: surface.exportPartsOnlyWhenUnsafe,
    });
  }
  return mesh;
}

/** The registered bytes of a mesh in a scene: its vertices and faces. */
export const meshBytes = (mesh: Trimesh): number => mesh.vertices.byteLength + mesh.faces.byteLength;

/** The 4x4 matrix with this diagonal and translation. */
export const diagonalMatrix = (
  [sx, sy, sz]: readonly number[], [tx, ty, tz]: readonly number[] = [0, 0, 0],
): Matrix4 => [sx, 0, 0, tx, 0, sy, 0, ty, 0, 0, sz, tz, 0, 0, 0, 1];

/**
 * `mesh.apply_transform(matrix)`. The shared function returns a new mesh, so its export parts and face
 * colours are copied, as they stay on the mesh in upstream. A new mesh is registered and the old one is
 * released; both are reported to `reserve`, which the caller of the old mesh must not do again.
 */
export function transformMesh(mesh: Trimesh, matrix: Matrix4, reserve?: ReserveMemory): Trimesh {
  const result = applyTransform(mesh, matrix);
  if (result === mesh) return mesh;
  copyMeshExportPartRanges(mesh, result);
  result.visual.copyFrom(mesh.visual);
  reserve?.(meshBytes(result));
  reserve?.(-meshBytes(mesh));
  return result;
}

/** The Trimesh of a mesh from the builder. Its array of ranges is released. */
export function surfaceToTrimesh(surface: SurfaceMesh, reserve?: ReserveMemory): Trimesh {
  const mesh = toTrimesh(surface);
  if (surface.exportPartRanges.byteLength > 0) reserve?.(-surface.exportPartRanges.byteLength);
  return mesh;
}
