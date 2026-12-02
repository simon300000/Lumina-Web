// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_layer_geometry.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Only resolveVectorWriterGridMm, which core/vector_structure.ts needs. The text is the same as in the
 * geos branch (c00f84af), which owns this file and has the full port; take its version when merging.
 */

import { ValueError } from "../engine/errors.ts";

/** Physical-grid and fidelity policy for one Vector run group. */
export interface VectorLayerGeometryPolicy {
  gridMm: number;
}

export const DEFAULT_VECTOR_LAYER_GEOMETRY_POLICY: VectorLayerGeometryPolicy = { gridMm: 0.0001 };

/** `np.spacing` for a non-negative float32. */
function float32Spacing(value: number): number {
  const float = new Float32Array([value]);
  if (!Number.isFinite(float[0]!)) return NaN;
  const start = float[0]!;
  new Uint32Array(float.buffer)[0]! += 1;
  return Math.fround(float[0]! - start);
}

/**
 * Resolve a binary grid whose coordinates are exact in float32 output.
 *
 * Distinct decimal-grid points can still become collinear after independent
 * float32 rounding. A power-of-two grid avoids that second projection. Four
 * ULPs also bound integer coordinates below the float32 significand limit.
 */
export function resolveVectorWriterGridMm(
  maximumAbsCoordinateMm: number,
  options: { minimumMm?: number } = {},
): number {
  const minimumGrid = options.minimumMm ?? DEFAULT_VECTOR_LAYER_GEOMETRY_POLICY.gridMm;
  if (
    !Number.isFinite(maximumAbsCoordinateMm) || maximumAbsCoordinateMm < 0
    || !Number.isFinite(minimumGrid) || minimumGrid <= 0
  ) {
    throw new ValueError("Vector writer grid inputs must be finite and positive");
  }
  const writerUlp = Math.abs(float32Spacing(Math.fround(maximumAbsCoordinateMm)));
  if (!Number.isFinite(writerUlp)) throw new ValueError("Vector physical coordinates exceed float32 writer range");
  const requiredGrid = Math.max(minimumGrid, writerUlp * 4);
  let exponent = Math.ceil(Math.log2(requiredGrid));
  while (2 ** exponent < requiredGrid) exponent += 1;
  while (2 ** (exponent - 1) >= requiredGrid) exponent -= 1;
  return 2 ** exponent;
}
