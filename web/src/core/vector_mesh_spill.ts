// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_mesh_spill.py (copy_mesh_array) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import type { FaceArray, VertexArray } from "../lib/trimesh.ts";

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
