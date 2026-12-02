// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// The singular value decomposition that least_squares.ts needs: a matrix with 2 columns and at least 3 rows.
//
// Ported from LAPACK 3.2 and its reference BLAS, in the version that NumPy 2.5.5 includes
// (https://github.com/numpy/numpy, numpy/linalg/lapack_lite/{f2c_d_lapack,f2c_blas}.c): the path of dgesdd with
// JOBZ='S' for matrices with many more rows than columns. BSD-3-Clause, see THIRD_PARTY_NOTICES.md.
// With 2 columns, the calls below dgesdd become:
// - dgeqrf and dorgqr: their unblocked versions, dgeqr2 and dorg2r.
// - dgebrd and dormbr of the 2x2 factor R: nothing. R is already bidiagonal, so every reflector is the identity.
// - dbdsdc: dlasdq and dbdsqr. dbdsqr either treats the element above the diagonal as 0 or calls dlasv2 once.
//   It cannot fail to converge, so there is no "SVD did not converge" error.
//
// The macOS wheel of SciPy is built with Apple's Accelerate, whose code is not public. Results agree with it only
// up to rounding errors and the signs of the singular vectors.

import { ValueError } from '../engine/errors.ts';

/** dlamch: "Epsilon", "Precision" and "Safe minimum" */
const EPSILON = 2 ** -53;
const PRECISION = 2 ** -52;
const SAFE_MINIMUM = 2 ** -1022;

const sign = (a: number, b: number): number => (b > 0 || Object.is(b, 0) ? Math.abs(a) : -Math.abs(a));

/** dnrm2 of x[start], x[start + 1], ... */
function dnrm2(x: Float64Array, start: number): number {
  const n = x.length - start;
  if (n < 1) return 0;
  if (n === 1) return Math.abs(x[start]);
  let scale = 0;
  let ssq = 1;
  for (let i = start; i < x.length; i++) {
    if (x[i] === 0) continue;
    const a = Math.abs(x[i]);
    if (scale < a) {
      const ratio = scale / a;
      ssq = ssq * (ratio * ratio) + 1;
      scale = a;
    } else {
      const ratio = a / scale;
      ssq += ratio * ratio;
    }
  }
  return scale * Math.sqrt(ssq);
}

function dlapy2(x: number, y: number): number {
  const w = Math.max(Math.abs(x), Math.abs(y));
  const z = Math.min(Math.abs(x), Math.abs(y));
  if (z === 0) return w;
  const ratio = z / w;
  return w * Math.sqrt(ratio * ratio + 1);
}

function scaleFrom(x: Float64Array, start: number, factor: number): void {
  for (let i = start; i < x.length; i++) x[i] *= factor;
}

/** dlarfg for column[k...]. Stores the reflector and beta in the column and returns tau. */
function dlarfg(column: Float64Array, k: number): number {
  let xnorm = dnrm2(column, k + 1);
  if (xnorm === 0) return 0;
  let alpha = column[k];
  let beta = -sign(dlapy2(alpha, xnorm), alpha);
  const safmin = SAFE_MINIMUM / EPSILON;
  let count = 0;
  if (Math.abs(beta) < safmin) {
    const rsafmn = 1 / safmin;
    do {
      count++;
      scaleFrom(column, k + 1, rsafmn);
      beta *= rsafmn;
      alpha *= rsafmn;
    } while (Math.abs(beta) < safmin);
    xnorm = dnrm2(column, k + 1);
    beta = -sign(dlapy2(alpha, xnorm), alpha);
  }
  const tau = (beta - alpha) / beta;
  scaleFrom(column, k + 1, 1 / (alpha - beta));
  for (let i = 0; i < count; i++) beta *= safmin;
  column[k] = beta;
  return tau;
}

/** dlarf: applies the reflector v[k...] (whose first element counts as 1) to c[k...]. */
function dlarf(v: Float64Array, k: number, tau: number, c: Float64Array): void {
  if (tau === 0) return;
  let w = c[k];
  for (let i = k + 1; i < v.length; i++) w += c[i] * v[i];
  if (w === 0) return;
  const factor = -tau * w;
  c[k] += factor;
  for (let i = k + 1; i < v.length; i++) c[i] += v[i] * factor;
}

/** dlascl for a general matrix: multiplies by to / from without overflow or underflow. */
function dlascl(from: number, to: number, ...arrays: Float64Array[]): void {
  const bignum = 1 / SAFE_MINIMUM;
  for (let done = false; !done;) {
    const from1 = from * SAFE_MINIMUM;
    const to1 = to / bignum;
    let factor: number;
    if (Math.abs(from1) > Math.abs(to) && to !== 0) {
      factor = SAFE_MINIMUM;
      from = from1;
    } else if (Math.abs(to1) > Math.abs(from)) {
      factor = bignum;
      to = to1;
    } else {
      factor = to / from;
      done = true;
    }
    for (const array of arrays) scaleFrom(array, 0, factor);
  }
}

/** dlasv2: the SVD of [[f, g], [0, h]]. */
function dlasv2(f: number, g: number, h: number) {
  let ft = f;
  let fa = Math.abs(f);
  let ht = h;
  let ha = Math.abs(h);
  let pmax = 1;
  const swap = ha > fa;
  if (swap) {
    pmax = 3;
    [ft, ht] = [ht, ft];
    [fa, ha] = [ha, fa];
  }
  const ga = Math.abs(g);
  let ssmin: number;
  let ssmax: number;
  let clt: number;
  let crt: number;
  let slt: number;
  let srt: number;
  if (ga === 0) {
    ssmin = ha;
    ssmax = fa;
    clt = 1;
    crt = 1;
    slt = 0;
    srt = 0;
  } else {
    if (ga > fa) pmax = 2;
    if (ga > fa && fa / ga < EPSILON) {
      ssmax = ga;
      ssmin = ha > 1 ? fa / (ga / ha) : (fa / ga) * ha;
      clt = 1;
      slt = ht / g;
      srt = 1;
      crt = ft / g;
    } else {
      const d = fa - ha;
      let l = d === fa ? 1 : d / fa;
      const m = g / ft;
      let t = 2 - l;
      const mm = m * m;
      const s = Math.sqrt(t * t + mm);
      const r = l === 0 ? Math.abs(m) : Math.sqrt(l * l + mm);
      const a = (s + r) * 0.5;
      ssmin = ha / a;
      ssmax = fa * a;
      if (mm !== 0) t = (m / (s + t) + m / (r + l)) * (a + 1);
      else if (l === 0) t = sign(2, ft) * sign(1, g);
      else t = g / sign(d, ft) + m / t;
      l = Math.sqrt(t * t + 4);
      crt = 2 / l;
      srt = t / l;
      clt = (crt + srt * m) / a;
      slt = ((ht / ft) * srt) / a;
    }
  }
  const [csl, snl, csr, snr] = swap ? [srt, crt, slt, clt] : [clt, slt, crt, srt];
  const tsign =
    pmax === 1 ? sign(1, csr) * sign(1, csl) * sign(1, f)
      : pmax === 2 ? sign(1, snr) * sign(1, csl) * sign(1, g)
        : sign(1, snr) * sign(1, snl) * sign(1, h);
  return { ssmax: sign(ssmax, tsign), ssmin: sign(ssmin, tsign * sign(1, f) * sign(1, h)), csl, snl, csr, snr };
}

export interface Svd2 {
  /** The two columns of U */
  u: [Float64Array, Float64Array];
  /** Singular values, the largest first */
  s: [number, number];
  /** V (not its transpose), row by row */
  v: [number, number, number, number];
}

/** scipy.linalg.svd(a, full_matrices=False) of a matrix given by its two columns, with at least 3 rows. */
export function svd2(first: Float64Array, second: Float64Array): Svd2 {
  const q1 = first.slice();
  const q2 = second.slice();
  const m = q1.length;
  if (m < 3 || q2.length !== m) throw new Error('the matrix must have 2 columns and at least 3 rows');
  let norm = 0;
  for (const column of [q1, q2]) {
    for (const value of column) {
      if (!Number.isFinite(value)) throw new ValueError('array must not contain infs or NaNs');
      norm = Math.max(norm, Math.abs(value));
    }
  }
  const smlnum = Math.sqrt(SAFE_MINIMUM) / PRECISION;
  const bignum = 1 / smlnum;
  const target = norm > 0 && norm < smlnum ? smlnum : norm > bignum ? bignum : undefined;
  if (target !== undefined) dlascl(norm, target, q1, q2);

  // dgeqr2: A = QR
  const tau1 = dlarfg(q1, 0);
  dlarf(q1, 0, tau1, q2);
  const tau2 = dlarfg(q2, 1);
  const d = [q1[0], q2[1]];
  let e = q2[0];

  // dorg2r: Q in place of the reflectors
  scaleFrom(q2, 2, -tau2);
  q2[1] = 1 - tau2;
  q2[0] = 0;
  dlarf(q1, 0, tau1, q2);
  scaleFrom(q1, 1, -tau1);
  q1[0] = 1 - tau1;

  // dbdsqr of [[d0, e], [0, d1]]. The rows of vt and the columns of u start as the identity.
  let vt = [[1, 0], [0, 1]];
  let u = [[1, 0], [0, 1]];
  const tolerance = Math.max(10, Math.min(100, EPSILON ** -0.125)) * EPSILON;
  let smallest = Math.abs(d[0]);
  if (smallest !== 0) smallest = Math.min(smallest, Math.abs(d[1]) * (smallest / (smallest + Math.abs(e))));
  const threshold = Math.max(tolerance * (smallest / Math.sqrt(2)), 24 * SAFE_MINIMUM);
  if (Math.abs(e) <= threshold) e = 0;
  else {
    const r = dlasv2(d[0], e, d[1]);
    d[0] = r.ssmax;
    d[1] = r.ssmin;
    // drot of the identity
    vt = [[r.csr, r.snr], [-r.snr, r.csr]];
    u = [[r.csl, r.snl], [-r.snl, r.csl]];
  }
  for (let i = 0; i < 2; i++) {
    if (d[i] < 0) {
      d[i] = -d[i];
      vt[i] = [-vt[i][0], -vt[i][1]];
    }
  }
  if (d[0] < d[1]) {
    d.reverse();
    vt.reverse();
    u.reverse();
  }

  // dgemm: U = Q u
  const columns = u.map(([a, b]) => {
    const out = new Float64Array(m);
    if (a !== 0) for (let i = 0; i < m; i++) out[i] += a * q1[i];
    if (b !== 0) for (let i = 0; i < m; i++) out[i] += b * q2[i];
    return out;
  }) as [Float64Array, Float64Array];
  const s = Float64Array.from(d);
  if (target !== undefined) dlascl(target, norm, s);
  return { u: columns, s: [s[0], s[1]], v: [vt[0][0], vt[1][0], vt[0][1], vt[1][1]] };
}
