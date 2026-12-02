// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/color_metrics.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only delta_e_2000, for core/color_similarity. Element-wise, in the order of the NumPy expressions; `x ** 2` is
// x * x as in NumPy, `x ** 7` is pow7() (correctly rounded, like the reference libm) and np.arctan2 is the correctly
// rounded atan2() of lib/atan2.
import { IndexError, ValueError } from "../../engine/errors";
import { atan2 } from "../../lib/atan2";
import { pow7 } from "../../lib/pow7";
import { degrees, floatMod, radians } from "../../lib/py_math";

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
