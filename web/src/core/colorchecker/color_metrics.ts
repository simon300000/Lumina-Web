// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/color_metrics.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only delta_e_2000, for core/color_similarity. Element-wise, in the order of the NumPy expressions; `x ** 2` is
// x * x as in NumPy, `x ** 7` is Math.pow (no branch depends on it).
import { degrees, floatMod, radians } from "../../lib/py_math";

const POW25_7 = Math.pow(25.0, 7);

/** delta_e_2000(lab1, lab2) for one pair of (L, a, b) values. */
export function deltaE2000Pair(
  L1: number, a1: number, b1: number, L2: number, a2: number, b2: number, kL = 1.0, kC = 1.0, kH = 1.0,
): number {
  const C1 = Math.sqrt(a1 * a1 + b1 * b1);
  const C2 = Math.sqrt(a2 * a2 + b2 * b2);
  const C_bar = (C1 + C2) / 2.0;
  const C_bar_7 = Math.pow(C_bar, 7);
  const G = 0.5 * (1.0 - Math.sqrt(C_bar_7 / (C_bar_7 + POW25_7)));

  const a1p = a1 * (1.0 + G);
  const a2p = a2 * (1.0 + G);
  const C1p = Math.sqrt(a1p * a1p + b1 * b1);
  const C2p = Math.sqrt(a2p * a2p + b2 * b2);
  const h1p = floatMod(degrees(Math.atan2(b1, a1p)), 360.0);
  const h2p = floatMod(degrees(Math.atan2(b2, a2p)), 360.0);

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

  const Cbp_7 = Math.pow(Cbp, 7);
  const RC = 2.0 * Math.sqrt(Cbp_7 / (Cbp_7 + POW25_7));
  const theta = (Hbp - 275.0) / 25.0;
  const dTheta = 30.0 * Math.exp(-(theta * theta));
  const RT = -Math.sin(radians(2.0 * dTheta)) * RC;

  const termL = dLp / (kL * SL);
  const termC = dCp / (kC * SC);
  const termH = dHp / (kH * SH);
  return Math.sqrt(termL * termL + termC * termC + termH * termH + RT * termC * termH);
}
