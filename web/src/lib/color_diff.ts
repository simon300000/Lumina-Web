// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Follows colormath 3.0.0 (BSD-3-Clause, https://github.com/gtaylor/python-colormath): color_conversions.py
// (RGB_to_XYZ, XYZ_to_Lab, Lab_to_XYZ, XYZ_to_RGB), chromatic_adaptation.py, color_objects.py (sRGBColor,
// LabColor), color_constants.py and color_diff_matrix.py (delta_e_cie2000), with NumPy 2.5.5 semantics.
//
// Only what Lumina-Layers calls is ported:
//   convert_color(sRGBColor(r, g, b), LabColor)   srgbToLab   (a Lab with the D65 white point of the sRGB space)
//   convert_color(LabColor(l, a, b), sRGBColor)   labToSrgb   (a Lab with the default D50 white point, 2 degrees)
//   srgb.clamped_rgb_r                            clampRgb
//   delta_e_cie2000(color1, color2)               deltaE2000
// Each module's own colour formulas (core/color_similarity.py and the like) belong to that module.

import { OverflowError, ValueError } from '../engine/errors.ts';

export type Vec3 = [number, number, number];

const CIE_E = 216.0 / 24389.0;
const D65: Vec3 = [0.95047, 1.0, 1.08883];
const D50: Vec3 = [0.96422, 1.0, 0.82521];

/** colormath's sRGBColor.conversion_matrices */
const RGB_TO_XYZ = [
  [0.412424, 0.357579, 0.180464],
  [0.212656, 0.715158, 0.0721856],
  [0.0193324, 0.119193, 0.950444],
];
const XYZ_TO_RGB = [
  [3.24071, -1.53726, -0.498571],
  [-0.969258, 1.87599, 0.0415557],
  [0.0556352, -0.203996, 1.05707],
];
const BRADFORD = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
];

type Matrix = number[][];

/** numpy.dot of a 3x3 matrix and a vector: each row is summed from left to right. */
function dot(m: Matrix, v: Vec3): Vec3 {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

function matmul(a: Matrix, b: Matrix): Matrix {
  return a.map((row) => [0, 1, 2].map((j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]));
}

function inverse(m: Matrix): Matrix {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

/** _get_adaptation_matrix(wp_src, wp_dst, '2', 'bradford'); numpy's pinv of an invertible matrix is its inverse. */
function adaptationMatrix(source: Vec3, target: Vec3): Matrix {
  const rgbSource = dot(BRADFORD, source);
  const rgbTarget = dot(BRADFORD, target);
  const ratio = [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? rgbTarget[i] / rgbSource[i] : 0)));
  return matmul(matmul(inverse(BRADFORD), ratio), BRADFORD);
}

const D50_TO_D65 = adaptationMatrix(D50, D65);

/**
 * Python's `math.pow` for finite arguments: an infinite result is an OverflowError and an undefined one a
 * ValueError, where JavaScript returns Infinity or NaN. Infinities and NaN go through as in C.
 */
function pow(x: number, y: number): number {
  const result = Math.pow(x, y);
  if (!Number.isFinite(result) && Number.isFinite(x) && Number.isFinite(y)) {
    if (Number.isNaN(result) || (x === 0 && y < 0)) throw new ValueError('math domain error');
    throw new OverflowError('math range error');
  }
  return result;
}

/** Python's max(value, 0.0): the first argument wins unless the second is greater, so NaN stays NaN. */
const atLeastZero = (v: number) => (0.0 > v ? 0.0 : v);

/** `sRGBColor.clamped_rgb_r`: min(max(coord, 0.0), 1.0) */
export function clampRgb(coord: number): number {
  const lower = 0.0 > coord ? 0.0 : coord;
  return 1.0 < lower ? 1.0 : lower;
}

/** convert_color(sRGBColor(r, g, b), LabColor) for r, g, b nominally in 0..1. The Lab has the D65 white point. */
export function srgbToLab(r: number, g: number, b: number): Vec3 {
  const linear = [r, g, b].map((v) => (v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4))) as Vec3;
  const xyz = dot(RGB_TO_XYZ, linear).map(atLeastZero) as Vec3;
  const f = xyz.map((value, i) => {
    const t = value / D65[i];
    return t > CIE_E ? pow(t, 1.0 / 3.0) : 7.787 * t + 16.0 / 116.0;
  });
  return [116.0 * f[1] - 16.0, 500.0 * (f[0] - f[1]), 200.0 * (f[1] - f[2])];
}

/**
 * convert_color(LabColor(l, a, b), sRGBColor) for a Lab with the default D50 white point and the 2 degree
 * observer. Returns rgb_r, rgb_g, rgb_b before clamping; `clampRgb` gives the clamped values.
 */
export function labToSrgb(l: number, a: number, b: number): Vec3 {
  let y = (l + 16.0) / 116.0;
  let x = a / 500.0 + y;
  let z = y - b / 200.0;
  y = pow(y, 3) > CIE_E ? pow(y, 3) : (y - 16.0 / 116.0) / 7.787;
  x = pow(x, 3) > CIE_E ? pow(x, 3) : (x - 16.0 / 116.0) / 7.787;
  z = pow(z, 3) > CIE_E ? pow(z, 3) : (z - 16.0 / 116.0) / 7.787;
  const adapted = dot(D50_TO_D65, [D50[0] * x, D50[1] * y, D50[2] * z]);
  const linear = dot(XYZ_TO_RGB, adapted).map(atLeastZero) as Vec3;
  return linear.map((v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * pow(v, 1 / 2.4) - 0.055)) as Vec3;
}

const PI_HI = 3.141592653589793;
const PI_LO = 1.2246467991473532e-16;

/**
 * atan2 as the C library of the reference computes it. V8 (fdlibm) is up to 1 ulp off for x < 0, which can
 * flip the "hue differs by more than 180 degrees" test at exact antipodes, so there the result is
 * +-(pi - atan(|y/x|)) summed with a double-double pi.
 */
function atan2(y: number, x: number): number {
  if (!(x < 0) || y === 0 || !Number.isFinite(x) || !Number.isFinite(y)) return Math.atan2(y, x);
  const t = Math.atan(Math.abs(y / x));
  const hi = PI_HI - t;
  const sum = hi + ((PI_HI - hi - t) + PI_LO);
  return y < 0 ? -sum : sum;
}

const DEGREES = 180.0 / Math.PI;
const RADIANS = Math.PI / 180.0;
const POW25_7 = Math.pow(25.0, 7.0);

/** delta_e_cie2000(LabColor, LabColor, Kl, Kc, Kh), as colormath's color_diff_matrix evaluates it. */
export function deltaE2000(color1: Readonly<Vec3>, color2: Readonly<Vec3>, Kl = 1, Kc = 1, Kh = 1): number {
  const [L, a, b] = color1;
  const [L2, a2, b2] = color2;
  const avgLp = (L + L2) / 2.0;
  const C1 = Math.sqrt(a * a + b * b);
  const C2 = Math.sqrt(a2 * a2 + b2 * b2);
  const avgC1C2 = (C1 + C2) / 2.0;
  const G = 0.5 * (1 - Math.sqrt(Math.pow(avgC1C2, 7.0) / (Math.pow(avgC1C2, 7.0) + POW25_7)));
  const a1p = (1.0 + G) * a;
  const a2p = (1.0 + G) * a2;
  const C1p = Math.sqrt(a1p * a1p + b * b);
  const C2p = Math.sqrt(a2p * a2p + b2 * b2);
  const avgC1pC2p = (C1p + C2p) / 2.0;

  let h1p = atan2(b, a1p) * DEGREES;
  h1p += (h1p < 0 ? 1 : 0) * 360;
  let h2p = atan2(b2, a2p) * DEGREES;
  h2p += (h2p < 0 ? 1 : 0) * 360;

  const avgHp = ((Math.abs(h1p - h2p) > 180 ? 1 : 0) * 360 + h1p + h2p) / 2.0;
  const T =
    1 -
    0.17 * Math.cos((avgHp - 30) * RADIANS) +
    0.24 * Math.cos(2 * avgHp * RADIANS) +
    0.32 * Math.cos((3 * avgHp + 6) * RADIANS) -
    0.2 * Math.cos((4 * avgHp - 63) * RADIANS);

  const diffH = h2p - h1p;
  let deltaHp = diffH + (Math.abs(diffH) > 180 ? 1 : 0) * 360;
  deltaHp -= (h2p > h1p ? 1 : 0) * 720;

  const deltaLp = L2 - L;
  const deltaCp = C2p - C1p;
  const deltaHpSin = 2 * Math.sqrt(C2p * C1p) * Math.sin((deltaHp * RADIANS) / 2.0);

  const dL = avgLp - 50;
  const S_L = 1 + (0.015 * (dL * dL)) / Math.sqrt(20 + dL * dL);
  const S_C = 1 + 0.045 * avgC1pC2p;
  const S_H = 1 + 0.015 * avgC1pC2p * T;

  const hue = (avgHp - 275) / 25;
  const deltaRo = 30 * Math.exp(-(hue * hue));
  const R_C = Math.sqrt(Math.pow(avgC1pC2p, 7.0) / (Math.pow(avgC1pC2p, 7.0) + POW25_7));
  const R_T = -2 * R_C * Math.sin(2 * (deltaRo * RADIANS));

  const lightness = deltaLp / (S_L * Kl);
  const chroma = deltaCp / (S_C * Kc);
  const hueTerm = deltaHpSin / (S_H * Kh);
  return Math.sqrt(lightness * lightness + chroma * chroma + hueTerm * hueTerm + R_T * chroma * hueTerm);
}
