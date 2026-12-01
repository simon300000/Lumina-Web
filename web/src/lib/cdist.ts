// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from SciPy 1.18.1, scipy/spatial/src/distance_metrics.h (BSD-3-Clause, https://github.com/scipy/scipy).

/**
 * scipy.spatial.distance.cdist(a, b, metric="euclidean") of row-major (n, 3) points, as a row-major
 * (rows of a, rows of b) array. Unlike the KDTree, the reference wheel uses no fused multiply-add here.
 */
export function cdist(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  if (a.length % 3 || b.length % 3) throw new Error('cdist points must have three values');
  const out = new Float64Array((a.length / 3) * (b.length / 3));
  let k = 0;
  for (let i = 0; i < a.length; i += 3) {
    const x = a[i];
    const y = a[i + 1];
    const z = a[i + 2];
    for (let j = 0; j < b.length; j += 3) {
      const dx = x - b[j];
      const dy = y - b[j + 1];
      const dz = z - b[j + 2];
      out[k++] = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
  }
  return out;
}
