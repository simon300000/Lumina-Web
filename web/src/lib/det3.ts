// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// numpy.linalg.det of a 3x3 matrix, for trimesh's flips_winding(), which only uses the sign.
//
// det is ported from NumPy 2.5.5 (https://github.com/numpy/numpy), numpy/linalg/umath_linalg.cpp. The LU
// factorization is ported from LAPACK 3.2 and its reference BLAS, in the version that NumPy 2.5.5 includes
// (numpy/linalg/lapack_lite/{f2c_d_lapack,f2c_blas}.c): dgetrf of a 3x3 matrix is dgetf2, with idamax, dswap,
// dscal and dger. Both are BSD-3-Clause, see THIRD_PARTY_NOTICES.md. The macOS wheel of NumPy is built with
// Apple's Accelerate instead, whose code is not public, so almost singular matrices can give another sign.

/** dlamch('S') */
const SAFE_MINIMUM = 2 ** -1022;

/** numpy.linalg.det of a 3x3 matrix with float64 values, given row by row. */
export function det3(matrix: ArrayLike<number>): number {
  if (matrix.length !== 9) throw new Error('the matrix must have 9 values');
  const a = Float64Array.from(matrix);
  let sign = 1;
  for (let j = 0; j < 3; j++) {
    // idamax: NaN is never <= anything
    let pivot = j;
    let largest = Math.abs(a[3 * j + j]);
    for (let i = j + 1; i < 3; i++) {
      const value = Math.abs(a[3 * i + j]);
      if (value <= largest) continue;
      pivot = i;
      largest = value;
    }
    // info > 0: the sign is 0 and the logarithm -Infinity, and 0 * exp(-Infinity) is 0. dgetf2 continues,
    // but neither its other results nor info change the determinant any more.
    if (a[3 * pivot + j] === 0) return 0;
    if (pivot !== j) {
      sign = -sign;
      for (let k = 0; k < 3; k++) [a[3 * j + k], a[3 * pivot + k]] = [a[3 * pivot + k], a[3 * j + k]];
    }
    const value = a[3 * j + j];
    if (Math.abs(value) >= SAFE_MINIMUM) {
      const reciprocal = 1 / value;
      for (let i = j + 1; i < 3; i++) a[3 * i + j] *= reciprocal;
    } else {
      for (let i = j + 1; i < 3; i++) a[3 * i + j] /= value;
    }
    // dger with alpha = -1
    for (let k = j + 1; k < 3; k++) {
      if (a[3 * j + k] === 0) continue;
      const factor = -a[3 * j + k];
      for (let i = j + 1; i < 3; i++) a[3 * i + k] += a[3 * i + j] * factor;
    }
  }
  let logdet = 0;
  for (let i = 0; i < 3; i++) {
    let element = a[4 * i];
    if (element < 0) {
      sign = -sign;
      element = -element;
    }
    logdet += Math.log(element);
  }
  return sign * Math.exp(logdet);
}
