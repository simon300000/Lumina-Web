// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/material_calibration.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Only _fit_component() so far. material_runs (_refit_combined_samples, _cross_val_score_runs) and the
// rest of this module call it; there is no second copy.
import { IndexError, ValueError } from "../../engine/errors";
import { leastSquares, type Pair } from "../../lib/least_squares";
import { mean } from "../../lib/np_reduce";
import { median } from "../../lib/np_stats";

/** `(E, k, C0_white, C0_black, rmse_linear)` */
export type FitComponentResult = [e: number, k: number, c0White: number, c0Black: number, rmse: number];

const LOWER: Pair = [0, 1e-6];
const UPPER: Pair = [1, 200];

/** np.clip() of a float64 scalar: NaN stays NaN. */
function clip(x: number, lo: number, hi: number): number {
  if (Number.isNaN(x)) return x;
  const y = x > lo ? x : lo;
  return y < hi ? y : hi;
}

/** np.min() and np.max() of a float64 array: NaN if there is one. */
function extreme(a: Float64Array, larger: boolean): number {
  if (a.length === 0) {
    const name = larger ? "maximum" : "minimum";
    throw new ValueError(`zero-size array to reduction operation ${name} which has no identity`);
  }
  let out = a[0];
  for (let i = 1; i < a.length; i++) {
    const v = a[i];
    if (Number.isNaN(v)) return v;
    if (larger ? v > out : v < out) out = v;
  }
  return out;
}

/** a[mask] of a boolean mask with NumPy's IndexError for a mask of another length */
function masked(a: Float64Array, mask: Uint8Array): Float64Array {
  if (a.length !== mask.length) {
    throw new IndexError(
      `boolean index did not match indexed array along axis 0; size of axis is ${a.length} ` +
        `but size of corresponding boolean axis is ${mask.length}`,
    );
  }
  return a.filter((_, i) => mask[i] === 1);
}

/**
 * `_fit_component(thickness_mm, white_obs, black_obs)`: fits `pred(t, C0) = E + (C0 - E) * exp(-k * t)`
 * to one channel with `scipy.optimize.least_squares`. The arrays are float64 of the same length (one
 * channel of the samples). C0 is the measured mean at the smallest thickness, not a fitted value.
 * Errors are those of the original: `ValueError` from least_squares for a start outside the bounds or
 * residuals that are not finite, and for empty input; `IndexError` for arrays of other lengths.
 */
export function fitComponent(thicknessMm: Float64Array, whiteObs: Float64Array, blackObs: Float64Array): FitComponentResult {
  const smallest = extreme(thicknessMm, false);
  const largest = extreme(thicknessMm, true);
  const zeroMask = Uint8Array.from(thicknessMm, (t) => (t === smallest ? 1 : 0));
  const maxMask = Uint8Array.from(thicknessMm, (t) => (t === largest ? 1 : 0));
  // Lock C0 to measured zero-thickness samples (may be multiple; use mean).
  const c0White = clip(mean(masked(whiteObs, zeroMask)), 0, 1);
  const c0Black = clip(mean(masked(blackObs, zeroMask)), 0, 1);
  // Initial E from maximum-thickness samples (closest to equilibrium color).
  const whiteMax = masked(whiteObs, maxMask);
  const blackMax = masked(blackObs, maxMask);
  const joined = new Float64Array(whiteMax.length + blackMax.length);
  joined.set(whiteMax);
  joined.set(blackMax, whiteMax.length);
  const eInit = clip(mean(joined), 0, 1);

  // Initial k: estimate from the closed-form ratio for each positive-thickness sample.
  let kInit = 3.0;
  for (const [c0Value, obs] of [[c0White, whiteObs], [c0Black, blackObs]] as const) {
    const estimates: number[] = [];
    for (let i = 0; i < thicknessMm.length; i++) {
      const t = thicknessMm[i];
      if (!(t > 0 && Math.abs(c0Value - eInit) > 1e-6 && Math.abs(obs[i] - eInit) > 1e-6)) continue;
      const ratio = (obs[i] - eInit) / (c0Value - eInit);
      if (!(Number.isFinite(ratio) && ratio > 1e-6 && ratio < 0.999999)) continue;
      // np.maximum(t_valid, 1e-6); t > 0 here, so t is not NaN
      const estimate = -Math.log(ratio) / (t > 1e-6 ? t : 1e-6);
      if (Number.isFinite(estimate) && estimate > 1e-6) estimates.push(estimate);
    }
    if (estimates.length) {
      kInit = median(Float64Array.from(estimates));
      break;
    }
  }

  const n = thicknessMm.length;
  const residuals = ([e, k]: Pair): Float64Array => {
    const out = new Float64Array(2 * n);
    for (let i = 0; i < n; i++) {
      const decay = Math.exp(-k * thicknessMm[i]);
      out[i] = e + (c0White - e) * decay - whiteObs[i];
      out[n + i] = e + (c0Black - e) * decay - blackObs[i];
    }
    return out;
  };

  const result = leastSquares(residuals, [eInit, clip(kInit, 1e-4, 200)], LOWER, UPPER, 2000);
  const residual = residuals(result.x);
  const rmse = residual.length ? Math.sqrt(mean(residual.map((v) => v * v))) : 0;
  const [e, k] = result.x;
  return [e, k, c0White, c0Black, rmse];
}
