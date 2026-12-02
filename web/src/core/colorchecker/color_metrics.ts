// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/color_metrics.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Element-wise, in the order of the NumPy expressions; `x ** 2` is x * x as in NumPy, `x ** 7` is pow7() (correctly
// rounded, like the reference libm) and np.arctan2 is the correctly rounded atan2() of lib/atan2.
// The calibration functions (below deltaE2000) take colours as flat float64 rows of 3 values ((N, 3) in C order).
// `ciede2000_sample_pairs` (test data) is not ported.
import { IndexError, ValueError } from "../../engine/errors";
import { atan2 } from "../../lib/atan2";
import { matmul, mean } from "../../lib/np_reduce";
import { median, percentile } from "../../lib/np_stats";
import { pow7 } from "../../lib/pow7";
import { pyRound } from "../../lib/py_builtins";
import { degrees, floatMod, hypot, radians } from "../../lib/py_math";

const POW25_7 = Math.pow(25.0, 7);

/** delta_e_2000(lab1, lab2) for one pair of (L, a, b) values. */
export function deltaE2000Pair(
  L1: number, a1: number, b1: number, L2: number, a2: number, b2: number, kL = 1.0, kC = 1.0, kH = 1.0,
): number {
  const C1 = Math.sqrt(a1 * a1 + b1 * b1);
  const C2 = Math.sqrt(a2 * a2 + b2 * b2);
  const C_bar = (C1 + C2) / 2.0;
  const C_bar_7 = pow7(C_bar);
  const G = 0.5 * (1.0 - Math.sqrt(C_bar_7 / (C_bar_7 + POW25_7)));

  const a1p = a1 * (1.0 + G);
  const a2p = a2 * (1.0 + G);
  const C1p = Math.sqrt(a1p * a1p + b1 * b1);
  const C2p = Math.sqrt(a2p * a2p + b2 * b2);
  const h1p = floatMod(degrees(atan2(b1, a1p)), 360.0);
  const h2p = floatMod(degrees(atan2(b2, a2p)), 360.0);

  const dLp = L2 - L1;
  const dCp = C2p - C1p;

  const dhRaw = h2p - h1p;
  let dhp = dhRaw > 180.0 ? dhRaw - 360.0 : dhRaw;
  if (dhRaw < -180.0) dhp = dhRaw + 360.0;
  const zero = C1p * C2p === 0.0;
  if (zero) dhp = 0.0;
  const dHp = 2.0 * Math.sqrt(Math.max(C1p * C2p, 0.0)) * Math.sin(radians(dhp / 2.0));

  const Lbp = (L1 + L2) / 2.0;
  const Cbp = (C1p + C2p) / 2.0;
  const hSum = h1p + h2p;
  const hDiffAbs = Math.abs(h1p - h2p);
  const Hbp = zero ? hSum
    : hDiffAbs <= 180.0 ? hSum / 2.0
      : hSum < 360.0 ? (hSum + 360.0) / 2.0 : (hSum - 360.0) / 2.0;

  const T = 1.0
    - 0.17 * Math.cos(radians(Hbp - 30.0))
    + 0.24 * Math.cos(radians(2.0 * Hbp))
    + 0.32 * Math.cos(radians(3.0 * Hbp + 6.0))
    - 0.20 * Math.cos(radians(4.0 * Hbp - 63.0));

  const l50 = (Lbp - 50.0) * (Lbp - 50.0);
  const SL = 1.0 + 0.015 * l50 / Math.sqrt(20.0 + l50);
  const SC = 1.0 + 0.045 * Cbp;
  const SH = 1.0 + 0.015 * Cbp * T;

  const Cbp_7 = pow7(Cbp);
  const RC = 2.0 * Math.sqrt(Cbp_7 / (Cbp_7 + POW25_7));
  const theta = (Hbp - 275.0) / 25.0;
  const dTheta = 30.0 * Math.exp(-(theta * theta));
  const RT = -Math.sin(radians(2.0 * dTheta)) * RC;

  const termL = dLp / (kL * SL);
  const termC = dCp / (kC * SC);
  const termH = dHp / (kH * SH);
  return Math.sqrt(termL * termL + termC * termC + termH * termH + RT * termC * termH);
}

/** An array of Lab colours with its NumPy shape (…, 3), in C order. */
export interface LabArray {
  readonly data: ArrayLike<number>;
  readonly shape: readonly number[];
}

function shapeText(shape: readonly number[]): string {
  return `(${shape.join(",")}${shape.length === 1 ? "," : ""})`;
}

/**
 * `delta_e_2000(lab1, lab2, kL, kC, kH)` on arrays (deltaE2000Pair for each pair): the leading axes broadcast like
 * NumPy; channels 0–2 of the last axis are L, a and b. Returns the values and the shape ([] for two single colours).
 */
export function deltaE2000(
  lab1: LabArray, lab2: LabArray, kL = 1.0, kC = 1.0, kH = 1.0,
): { data: Float64Array; shape: number[] } {
  for (const lab of [lab1, lab2]) {
    const last = lab.shape[lab.shape.length - 1];
    if (last === undefined) throw new IndexError("too many indices for array: array is 0-dimensional, but 1 were indexed");
    if (last < 3) throw new IndexError(`index ${last} is out of bounds for axis ${lab.shape.length - 1} with size ${last}`);
  }
  const lead1 = lab1.shape.slice(0, -1);
  const lead2 = lab2.shape.slice(0, -1);
  const ndim = Math.max(lead1.length, lead2.length);
  const pad = (shape: number[]) => [...new Array<number>(ndim - shape.length).fill(1), ...shape];
  const s1 = pad(lead1);
  const s2 = pad(lead2);
  const shape = s1.map((n, i) => {
    const m = s2[i]!;
    if (n !== m && n !== 1 && m !== 1) {
      throw new ValueError(`operands could not be broadcast together with shapes ${shapeText(lead1)} ${shapeText(lead2)} `);
    }
    return n === 1 ? m : n;
  });
  // Element strides of the leading axes (0 where an axis is broadcast).
  const strides = (s: number[], channels: number) => {
    const out = new Array<number>(ndim).fill(0);
    let stride = channels;
    for (let i = ndim - 1; i >= 0; i--) {
      out[i] = s[i] === 1 ? 0 : stride;
      stride *= s[i]!;
    }
    return out;
  };
  const st1 = strides(s1, lab1.shape[lab1.shape.length - 1]!);
  const st2 = strides(s2, lab2.shape[lab2.shape.length - 1]!);
  const count = shape.reduce((a, b) => a * b, 1);
  const out = new Float64Array(count);
  const index = new Array<number>(ndim).fill(0);
  const d1 = lab1.data;
  const d2 = lab2.data;
  let o1 = 0;
  let o2 = 0;
  for (let n = 0; n < count; n++) {
    out[n] = deltaE2000Pair(d1[o1]!, d1[o1 + 1]!, d1[o1 + 2]!, d2[o2]!, d2[o2 + 1]!, d2[o2 + 2]!, kL, kC, kH);
    for (let axis = ndim - 1; axis >= 0; axis--) {
      index[axis]! += 1;
      o1 += st1[axis]!;
      o2 += st2[axis]!;
      if (index[axis]! < shape[axis]!) break;
      o1 -= st1[axis]! * shape[axis]!;
      o2 -= st2[axis]! * shape[axis]!;
      index[axis] = 0;
    }
  }
  return { data: out, shape };
}

// ---------------------------------------------------------------- calibration functions (flat (N, 3) rows)

export const WHITE_D50 = [0.96422, 1.0, 0.82521] as const;
export const WHITE_D65 = [0.95047, 1.0, 1.08883] as const;
const RGB_TO_XYZ_D65 = [
  0.4124564, 0.3575761, 0.1804375,
  0.2126729, 0.7151522, 0.0721750,
  0.0193339, 0.1191920, 0.9503041,
];
const XYZ_D65_TO_RGB = [
  3.2404542, -1.5371385, -0.4985314,
  -0.9692660, 1.8760108, 0.0415560,
  0.0556434, -0.2040259, 1.0572252,
];
const BRADFORD = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
const BRADFORD_INV = inverse3(BRADFORD);
const LAB_DELTA = 6.0 / 29.0;
const LAB_DELTA_CUBED = LAB_DELTA * LAB_DELTA * LAB_DELTA;
const LAB_SCALE = 1.0 / (3.0 * LAB_DELTA * LAB_DELTA);

/** np.linalg.inv of a 3x3 matrix (row major): LU with partial pivoting, like LAPACK dgesv. */
function inverse3(m: readonly number[]): number[] {
  const a = [...m];
  const inv = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(a[r * 3 + col]!) > Math.abs(a[pivot * 3 + col]!)) pivot = r;
    for (let c = 0; c < 3; c++) {
      [a[col * 3 + c], a[pivot * 3 + c]] = [a[pivot * 3 + c]!, a[col * 3 + c]!];
      [inv[col * 3 + c], inv[pivot * 3 + c]] = [inv[pivot * 3 + c]!, inv[col * 3 + c]!];
    }
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const factor = a[r * 3 + col]! / a[col * 3 + col]!;
      for (let c = 0; c < 3; c++) {
        a[r * 3 + c]! -= factor * a[col * 3 + c]!;
        inv[r * 3 + c]! -= factor * inv[col * 3 + c]!;
      }
    }
  }
  for (let r = 0; r < 3; r++) {
    const d = a[r * 3 + r]!;
    for (let c = 0; c < 3; c++) inv[r * 3 + c]! /= d;
  }
  return inv;
}

const asF64 = (values: ArrayLike<number>) => Float64Array.from(values);
const transpose3 = (m: readonly number[]) => [m[0]!, m[3]!, m[6]!, m[1]!, m[4]!, m[7]!, m[2]!, m[5]!, m[8]!];
/** rows @ m.T for flat (N, 3) rows and a 3x3 row-major m. */
const timesTransposed = (rows: ArrayLike<number>, m: readonly number[]) =>
  matmul(asF64(rows), Float64Array.from(transpose3(m)), 3) as Float64Array;

/** srgb_to_linear (float64) */
export function srgbToLinear(rgb: ArrayLike<number>): Float64Array {
  return Float64Array.from(rgb, (x) => (x <= 0.04045 ? x / 12.92 : Math.pow((Math.max(x, 0.0) + 0.055) / 1.055, 2.4)));
}

/** linear_to_srgb (float64) */
export function linearToSrgb(rgb: ArrayLike<number>): Float64Array {
  return Float64Array.from(rgb, (x) => (x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(Math.max(x, 0.0), 1.0 / 2.4) - 0.055));
}

function whitePoint(name: string): readonly number[] {
  const normalized = name.toLowerCase().replaceAll("_", "");
  if (normalized === "d50") return WHITE_D50;
  if (normalized === "d65") return WHITE_D65;
  throw new ValueError("white point must be D50 or D65");
}

/** adapt_xyz_white (Bradford) */
export function adaptXyzWhite(xyz: ArrayLike<number>, sourceWhite: string, targetWhite: string): Float64Array {
  const source = whitePoint(sourceWhite);
  const target = whitePoint(targetWhite);
  // np.allclose(source, target) with the default tolerances
  if (source.every((v, i) => Math.abs(v - target[i]!) <= 1e-8 + 1e-5 * Math.abs(target[i]!))) return asF64(xyz);
  const sourceCone = matmul(Float64Array.from(BRADFORD), Float64Array.from(source), 3);
  const targetCone = matmul(Float64Array.from(BRADFORD), Float64Array.from(target), 3);
  const diagonal = [targetCone[0]! / sourceCone[0]!, 0, 0, 0, targetCone[1]! / sourceCone[1]!, 0, 0, 0, targetCone[2]! / sourceCone[2]!];
  const left = matmul(Float64Array.from(BRADFORD_INV), Float64Array.from(diagonal), 3);
  const matrix = [...matmul(left, Float64Array.from(BRADFORD), 3)];
  return timesTransposed(xyz, matrix);
}

/** xyz_to_lab */
export function xyzToLab(xyz: ArrayLike<number>, white = "D65"): Float64Array {
  const w = whitePoint(white);
  const out = new Float64Array(xyz.length);
  for (let i = 0; i < xyz.length; i += 3) {
    const f = [0, 1, 2].map((c) => {
      const n = xyz[i + c]! / w[c]!;
      return n > LAB_DELTA_CUBED ? Math.cbrt(Math.max(n, 0.0)) : n * LAB_SCALE + 4.0 / 29.0;
    });
    out[i] = 116.0 * f[1]! - 16.0;
    out[i + 1] = 500.0 * (f[0]! - f[1]!);
    out[i + 2] = 200.0 * (f[1]! - f[2]!);
  }
  return out;
}

/** lab_to_xyz */
export function labToXyz(lab: ArrayLike<number>, white = "D65"): Float64Array {
  const w = whitePoint(white);
  const out = new Float64Array(lab.length);
  for (let i = 0; i < lab.length; i += 3) {
    const fy = (lab[i]! + 16.0) / 116.0;
    const fx = fy + lab[i + 1]! / 500.0;
    const fz = fy - lab[i + 2]! / 200.0;
    [fx, fy, fz].forEach((f, c) => {
      out[i + c] = (f > LAB_DELTA ? f * f * f : (f - 4.0 / 29.0) / LAB_SCALE) * w[c]!;
    });
  }
  return out;
}

export const linearSrgbToXyz = (rgb: ArrayLike<number>): Float64Array => timesTransposed(rgb, RGB_TO_XYZ_D65);
export const xyzToLinearSrgb = (xyz: ArrayLike<number>): Float64Array => timesTransposed(xyz, XYZ_D65_TO_RGB);

/** linear_srgb_to_lab: negative values are clipped to 0 first. */
export function linearSrgbToLab(rgb: ArrayLike<number>, white = "D65"): Float64Array {
  const xyzD65 = linearSrgbToXyz(Float64Array.from(rgb, (x) => (x < 0.0 ? 0.0 : x)));
  if (white.toLowerCase() === "d50") return xyzToLab(adaptXyzWhite(xyzD65, "D65", "D50"), "D50");
  return xyzToLab(xyzD65, "D65");
}

/** lab_to_linear_srgb */
export function labToLinearSrgb(lab: ArrayLike<number>, white = "D65"): Float64Array {
  let xyz = labToXyz(lab, white);
  if (white.toLowerCase() === "d50") xyz = adaptXyzWhite(xyz, "D50", "D65");
  return xyzToLinearSrgb(xyz);
}

/** delta_e_76 of (N, 3) rows: np.linalg.norm(lab1 - lab2, axis=-1) */
export function deltaE76(lab1: ArrayLike<number>, lab2: ArrayLike<number>): Float64Array {
  const out = new Float64Array(lab1.length / 3);
  for (let r = 0; r < out.length; r++) {
    const d0 = lab1[r * 3]! - lab2[r * 3]!;
    const d1 = lab1[r * 3 + 1]! - lab2[r * 3 + 1]!;
    const d2 = lab1[r * 3 + 2]! - lab2[r * 3 + 2]!;
    out[r] = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2);
  }
  return out;
}

/** delta_e_94 (graphic arts) of (N, 3) rows */
export function deltaE94(lab1: ArrayLike<number>, lab2: ArrayLike<number>, graphicArts = true): Float64Array {
  const kL = 1.0;
  const k1 = graphicArts ? 0.045 : 0.048;
  const k2 = graphicArts ? 0.015 : 0.014;
  const out = new Float64Array(lab1.length / 3);
  for (let r = 0; r < out.length; r++) {
    const [L1, a1, b1] = [lab1[r * 3]!, lab1[r * 3 + 1]!, lab1[r * 3 + 2]!];
    const [L2, a2, b2] = [lab2[r * 3]!, lab2[r * 3 + 1]!, lab2[r * 3 + 2]!];
    const dL = L1 - L2;
    const c1 = Math.sqrt(a1 * a1 + b1 * b1);
    const c2 = Math.sqrt(a2 * a2 + b2 * b2);
    const dC = c1 - c2;
    const da = a1 - a2;
    const db = b1 - b2;
    const dHSq = Math.max(da * da + db * db - dC * dC, 0.0);
    const sL = 1.0;
    const sC = 1.0 + k1 * c1;
    const sH = 1.0 + k2 * c1;
    const tL = dL / (kL * sL);
    const tC = dC / sC;
    out[r] = Math.sqrt(tL * tL + tC * tC + dHSq / (sH * sH));
  }
  return out;
}

/** delta_e_2000 of (N, 3) rows, one value per row. */
export function deltaE2000Rows(lab1: ArrayLike<number>, lab2: ArrayLike<number>): Float64Array {
  return deltaE2000({ data: lab1, shape: [lab1.length / 3, 3] }, { data: lab2, shape: [lab2.length / 3, 3] }).data;
}

/** delta_lch of (N, 3) rows */
export function deltaLch(lab1: ArrayLike<number>, lab2: ArrayLike<number>): { delta_l: Float64Array; delta_c: Float64Array; delta_h: Float64Array } {
  const n = lab1.length / 3;
  const dl = new Float64Array(n);
  const dc = new Float64Array(n);
  const dh = new Float64Array(n);
  for (let r = 0; r < n; r++) {
    const [L1, a1, b1] = [lab1[r * 3]!, lab1[r * 3 + 1]!, lab1[r * 3 + 2]!];
    const [L2, a2, b2] = [lab2[r * 3]!, lab2[r * 3 + 1]!, lab2[r * 3 + 2]!];
    const c1 = Math.sqrt(a1 * a1 + b1 * b1);
    const c2 = Math.sqrt(a2 * a2 + b2 * b2);
    dl[r] = L2 - L1;
    dc[r] = c2 - c1;
    let dHue = atan2(b2, a2) - atan2(b1, a1);
    if (dHue > Math.PI) dHue -= 2.0 * Math.PI;
    else if (dHue < -Math.PI) dHue += 2.0 * Math.PI;
    dh[r] = c1 * c2 === 0.0 ? 0.0 : 2.0 * Math.sqrt(Math.max(c1 * c2, 0.0)) * Math.sin(dHue / 2.0);
  }
  return { delta_l: dl, delta_c: dc, delta_h: dh };
}

export interface ValueSummary {
  mean: number | null;
  median: number | null;
  p95: number | null;
  max: number | null;
}

/** summarize_values */
export function summarizeValues(values: ArrayLike<number>): ValueSummary {
  const arr = Float64Array.from(values);
  if (arr.length === 0) return { mean: null, median: null, p95: null, max: null };
  return {
    mean: pyRound(mean(arr), 4),
    median: pyRound(median(arr), 4),
    p95: pyRound(percentile(arr, 95), 4),
    max: pyRound(arr.reduce((a, b) => (Number.isNaN(a) || b > a || Number.isNaN(b) ? b : a)), 4),
  };
}

/** gray_patch_metrics of (N, 3) Lab rows */
export function grayPatchMetrics(labValues: ArrayLike<number>, patchIndices: readonly number[]): Record<string, unknown> {
  const indices = patchIndices.map((i) => Math.trunc(i));
  const n = labValues.length / 3;
  if (n === 0) {
    return { patch_indices: indices, a_abs_max: null, b_abs_max: null, ab_abs_mean: null, l_monotonic: null };
  }
  const l = Array.from({ length: n }, (_, r) => labValues[r * 3]!);
  let aMax = -Infinity;
  let bMax = -Infinity;
  const hyp = new Float64Array(n);
  for (let r = 0; r < n; r++) {
    aMax = Math.max(aMax, Math.abs(labValues[r * 3 + 1]!));
    bMax = Math.max(bMax, Math.abs(labValues[r * 3 + 2]!));
    hyp[r] = hypot(labValues[r * 3 + 1]!, labValues[r * 3 + 2]!);
  }
  const diffs = l.slice(1).map((v, i) => v - l[i]!);
  return {
    patch_indices: indices,
    a_abs_max: pyRound(aMax, 4),
    b_abs_max: pyRound(bMax, 4),
    ab_abs_mean: pyRound(mean(hyp), 4),
    l_monotonic: diffs.every((d) => d <= 1e-6) || diffs.every((d) => d >= -1e-6),
    l_values: l.map((v) => pyRound(v, 4)),
  };
}
