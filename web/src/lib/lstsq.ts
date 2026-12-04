// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

// numpy.linalg.lstsq(a, b, rcond=None)[0] for small dense float64 problems: the minimum-norm least-squares
// solution, with singular values at or below eps * max(m, n) * s_max treated as zero, as NumPy does. NumPy calls
// LAPACK dgelsd (Accelerate on macOS); this solves the same problem with a one-sided Jacobi SVD, so the results
// agree to rounding, not bit for bit (tests/fixtures/numerics/lstsq.json, web/test/lib/lstsq.test.ts).
//
// Non-finite input, as the original (measured, not from Accelerate's source):
// - NaN or ±inf anywhere in `a`: LinAlgError("SVD did not converge in Linear Least Squares").
// - NaN in `b` only: the columns of x for those columns of b are NaN; the others are solved.
// - ±inf in `b`: every value of x is NaN. dgelsd scales b by its largest absolute value, which is then inf.
//
// Known limit: a singular value within about eps * s_max of the cutoff can be kept by one SVD and dropped by the
// other, and a kept value that small makes x ill-conditioned (differences of several percent between any two
// SVDs). Neither can be made identical without Accelerate's exact SVD.
import { LinAlgError } from "../engine/errors";

const EPS = 2 ** -52;

/**
 * One-sided Jacobi SVD of `a` ((m, n), C order): columns u[j] = sigma_j * (left singular vector j) and the right
 * singular vectors v[j]. The singular values are not sorted.
 */
export function jacobiSvd(a: ArrayLike<number>, m: number, n: number): { u: Float64Array[]; v: Float64Array[]; sigma: number[] } {
  // Column-major copy of a: u[j] is column j. After the sweeps, a = u * v^T with orthogonal columns in u.
  const u = Array.from({ length: n }, (_, j) => {
    const column = new Float64Array(m);
    for (let i = 0; i < m; i++) column[i] = a[i * n + j]!;
    return column;
  });
  const v = Array.from({ length: n }, (_, j) => {
    const column = new Float64Array(n);
    column[j] = 1;
    return column;
  });
  for (let sweep = 0; sweep < 100; sweep++) {
    let rotated = false;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const up = u[p]!;
        const uq = u[q]!;
        let alpha = 0;
        let beta = 0;
        let gamma = 0;
        for (let i = 0; i < m; i++) {
          alpha += up[i]! * up[i]!;
          beta += uq[i]! * uq[i]!;
          gamma += up[i]! * uq[i]!;
        }
        if (gamma === 0 || Math.abs(gamma) <= EPS * Math.sqrt(alpha * beta)) continue;
        rotated = true;
        const zeta = (beta - alpha) / (2 * gamma);
        const t = Math.sign(zeta || 1) / (Math.abs(zeta) + Math.sqrt(1 + zeta * zeta));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = c * t;
        for (let i = 0; i < m; i++) {
          const x = up[i]!;
          const y = uq[i]!;
          up[i] = c * x - s * y;
          uq[i] = s * x + c * y;
        }
        const vp = v[p]!;
        const vq = v[q]!;
        for (let i = 0; i < n; i++) {
          const x = vp[i]!;
          const y = vq[i]!;
          vp[i] = c * x - s * y;
          vq[i] = s * x + c * y;
        }
      }
    }
    if (!rotated) break;
  }
  return { u, v, sigma: u.map((column) => Math.hypot(...column)) };
}

/**
 * `a` is (m, n) and `b` is (m, k), both in C order. Returns x, (n, k) in C order. (A 1-D `b` is k = 1.)
 */
export function lstsq(a: ArrayLike<number>, m: number, n: number, b: ArrayLike<number>, k: number): Float64Array {
  for (let i = 0; i < m * n; i++) {
    if (!Number.isFinite(a[i]!)) throw new LinAlgError("SVD did not converge in Linear Least Squares");
  }
  const x = new Float64Array(n * k);
  for (let i = 0; i < m * k; i++) {
    if (b[i] === Infinity || b[i] === -Infinity) return x.fill(NaN);
  }
  const { u, v, sigma } = jacobiSvd(a, m, n);
  const cutoff = EPS * Math.max(m, n) * Math.max(0, ...sigma);
  for (let j = 0; j < n; j++) {
    const s = sigma[j]!;
    if (!(s > cutoff)) continue;
    const column = u[j]!;
    for (let c = 0; c < k; c++) {
      // (u_j . b_c) / s_j^2, since u_j = s_j * (unit left singular vector)
      let projection = 0;
      for (let i = 0; i < m; i++) projection += column[i]! * b[i * k + c]!;
      const coefficient = projection / (s * s);
      for (let r = 0; r < n; r++) x[r * k + c]! += v[j]![r]! * coefficient;
    }
  }
  return x;
}
