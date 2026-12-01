// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/layered_z.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Explicit physical layer boundaries for compact raster label planes. */

import { ValueError } from "../engine/errors.ts";

const MAXIMUM = (2n ** 63n - 1n) / 2n;

/** Validate integer layer coordinates without silently rounding a schedule. */
export function validateLayerZEdges(
  zEdges: ArrayLike<number | bigint | boolean>, planeCount: number,
): BigInt64Array {
  // NumPy compares floats with the limit as a float, so Number(MAXIMUM) itself passes this check.
  const isValid = (value: number | bigint | boolean): boolean => typeof value === "bigint"
    ? value >= 0n && value <= MAXIMUM
    : typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Number(MAXIMUM);
  const values = Array.from(zEdges);
  if (values.length !== planeCount + 1 || !values.every(isValid)) {
    throw new ValueError("Z edges must contain one finite integer boundary per label plane plus one.");
  }
  const edges = BigInt64Array.from(values, (value) => BigInt(value));
  if (edges[0] !== 0n || edges.some((edge, index) => (index > 0 && edge <= edges[index - 1]) || edge > MAXIMUM)) {
    throw new ValueError("Z edges must start at zero and strictly increase.");
  }
  return edges;
}

/** Map exact integer/half-integer indices before float32 materialization. */
export function mapDoubledLayerZ(doubledPositions: ArrayLike<number>, zEdges: BigInt64Array): BigInt64Array {
  const result = new BigInt64Array(doubledPositions.length);
  for (let index = 0; index < result.length; index++) {
    const position = doubledPositions[index];
    if (position < 0 || position > 2 * (zEdges.length - 1)) {
      throw new ValueError("Mesh vertices left the compact Z layer lattice.");
    }
    const lower = Math.floor(position / 2);
    result[index] = position % 2 === 1 ? zEdges[lower] + zEdges[lower + 1] : 2n * zEdges[lower];
  }
  return result;
}
