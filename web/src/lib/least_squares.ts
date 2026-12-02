// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// The part of scipy.optimize.least_squares that the product uses: 2 parameters with finite bounds, method "trf",
// 2-point differences, linear loss, x_scale 1, tolerances of 1e-8 and the exact solver.
//
// Ported from SciPy 1.18.1 (https://github.com/scipy/scipy), scipy/optimize/_lsq/{least_squares,trf,common}.py,
// _numdiff.py and _differentiable_functions.py: Copyright (c) 2001-2002 Enthought, Inc. 2003, SciPy Developers.
// BSD-3-Clause, see THIRD_PARTY_NOTICES.md. The functions have SciPy's names, so that each step can be compared.
// SciPy leaves dot and matrix products to BLAS, whose order of operations is not known.

import { ValueError } from '../engine/errors.ts';
import { dot, norm } from './np_reduce.ts';
import { svd2, type Svd2 } from './svd2.ts';

export type Pair = readonly [number, number];
/** The two columns of a matrix */
export type Columns = readonly [Float64Array, Float64Array];
export type Residuals = (x: Pair) => Float64Array;

const EPS = 2 ** -52;
const TOLERANCE = 1e-8; // ftol, xtol and gtol
const MESSAGES = [
  'The maximum number of function evaluations is exceeded.',
  '`gtol` termination condition is satisfied.',
  '`ftol` termination condition is satisfied.',
  '`xtol` termination condition is satisfied.',
  'Both `ftol` and `xtol` termination conditions are satisfied.',
] as const;

export interface LeastSquaresResult {
  x: Pair;
  cost: number;
  grad: Pair;
  optimality: number;
  activeMask: Pair;
  nfev: number;
  njev: number;
  status: 0 | 1 | 2 | 3 | 4;
  message: string;
  success: boolean;
}

// ------------------------------------------------------------------ small helpers

const map = (f: (i: 0 | 1) => number): Pair => [f(0), f(1)];
const times = (a: Pair, b: Pair): Pair => [a[0] * b[0], a[1] * b[1]];
const scaled = (a: Pair, factor: number): Pair => [a[0] * factor, a[1] * factor];
const plus = (a: Pair, b: Pair): Pair => [a[0] + b[0], a[1] + b[1]];
const dot2 = (a: Pair, b: Pair): number => a[0] * b[0] + a[1] * b[1];
const norm2 = (a: Pair): number => Math.sqrt(dot2(a, a));

/** Python's max() and min(). They differ from Math.max() and Math.min() for NaN. */
const pyMax = (a: number, b: number): number => (b > a ? b : a);
const pyMin = (a: number, b: number): number => (b < a ? b : a);

/** J.dot(s) */
function product(j: Columns, s: Pair): Float64Array {
  const out = new Float64Array(j[0].length);
  for (let i = 0; i < out.length; i++) out[i] = j[0][i] * s[0] + j[1][i] * s[1];
  return out;
}

const bits = new BigInt64Array(1);
const value = new Float64Array(bits.buffer);

/** numpy.nextafter(x, to) for finite values with to !== x */
function nextafter(x: number, to: number): number {
  if (x === 0) return to > 0 ? Number.MIN_VALUE : -Number.MIN_VALUE;
  value[0] = x;
  bits[0] += to > x === x > 0 ? 1n : -1n;
  return value[0];
}

// ------------------------------------------------------------------ bounds (common.py)

export const in_bounds = (x: Pair, lb: Pair, ub: Pair): boolean =>
  x[0] >= lb[0] && x[0] <= ub[0] && x[1] >= lb[1] && x[1] <= ub[1];

export function step_size_to_bound(x: Pair, s: Pair, lb: Pair, ub: Pair): [minStep: number, hits: Pair] {
  const steps = map((i) => (s[i] !== 0 ? Math.max((lb[i] - x[i]) / s[i], (ub[i] - x[i]) / s[i]) : Infinity));
  const minStep = Math.min(steps[0], steps[1]);
  return [minStep, map((i) => (steps[i] === minStep ? Math.sign(s[i]) : 0))];
}

export function find_active_constraints(x: Pair, lb: Pair, ub: Pair, rtol: number): Pair {
  return map((i) => {
    if (rtol === 0) return x[i] >= ub[i] ? 1 : x[i] <= lb[i] ? -1 : 0;
    const lower = x[i] - lb[i];
    const upper = ub[i] - x[i];
    const lowerThreshold = rtol * Math.max(1, Math.abs(lb[i]));
    const upperThreshold = rtol * Math.max(1, Math.abs(ub[i]));
    if (upper <= Math.min(lower, upperThreshold)) return 1;
    return lower <= Math.min(upper, lowerThreshold) ? -1 : 0;
  });
}

export function make_strictly_feasible(x: Pair, lb: Pair, ub: Pair, rstep: number): Pair {
  const active = find_active_constraints(x, lb, ub, rstep);
  return map((i) => {
    let next = x[i];
    if (active[i] === -1) next = rstep === 0 ? nextafter(lb[i], ub[i]) : lb[i] + rstep * Math.max(1, Math.abs(lb[i]));
    if (active[i] === 1) next = rstep === 0 ? nextafter(ub[i], lb[i]) : ub[i] - rstep * Math.max(1, Math.abs(ub[i]));
    return next < lb[i] || next > ub[i] ? 0.5 * (lb[i] + ub[i]) : next;
  });
}

export function CL_scaling_vector(x: Pair, g: Pair, lb: Pair, ub: Pair): [v: Pair, dv: Pair] {
  return [
    map((i) => (g[i] < 0 ? ub[i] - x[i] : g[i] > 0 ? x[i] - lb[i] : 1)),
    map((i) => (g[i] < 0 ? -1 : g[i] > 0 ? 1 : 0)),
  ];
}

// ------------------------------------------------------------------ quadratic functions (common.py)

export function build_quadratic_1d(
  j: Columns, g: Pair, s: Pair, diag: Pair, s0?: Pair,
): [a: number, b: number, c: number] {
  const v = product(j, s);
  let a = dot(v, v);
  a += dot2(times(s, diag), s);
  a *= 0.5;
  let b = dot2(g, s);
  if (!s0) return [a, b, 0];
  const u = product(j, s0);
  b += dot(u, v);
  let c = 0.5 * dot(u, u) + dot2(g, s0);
  b += dot2(times(s0, diag), s);
  c += 0.5 * dot2(times(s0, diag), s0);
  return [a, b, c];
}

export function minimize_quadratic_1d(a: number, b: number, lb: number, ub: number, c = 0): [t: number, y: number] {
  const t = [lb, ub];
  if (a !== 0) {
    const extremum = (-0.5 * b) / a;
    if (lb < extremum && extremum < ub) t.push(extremum);
  }
  const y = t.map((v) => v * (a * v + b) + c);
  // numpy.argmin: the first NaN, or else the first smallest value
  let best = y.findIndex(Number.isNaN);
  if (best < 0) {
    best = 0;
    for (let i = 1; i < y.length; i++) if (y[i] < y[best]) best = i;
  }
  return [t[best], y[best]];
}

export function evaluate_quadratic(j: Columns, g: Pair, s: Pair, diag: Pair): number {
  const js = product(j, s);
  const q = dot(js, js) + dot2(times(s, diag), s);
  return 0.5 * q + dot2(s, g);
}

// ------------------------------------------------------------------ trust region (common.py)

export function intersect_trust_region(x: Pair, s: Pair, delta: number): [number, number] {
  const a = dot2(s, s);
  if (a === 0) throw new ValueError('`s` is zero.');
  const b = dot2(x, s);
  const c = dot2(x, x) - delta * delta;
  if (c > 0) throw new ValueError('`x` is not within the trust region.');
  const d = Math.sqrt(b * b - a * c);
  const q = -(b + (b < 0 || Object.is(b, -0) ? -d : d));
  const t1 = q / a;
  const t2 = c / q;
  return t1 < t2 ? [t1, t2] : [t2, t1];
}

export function solve_lsq_trust_region(
  m: number, uf: Pair, s: Pair, v: Svd2['v'], delta: number, initialAlpha: number,
): { p: Pair; alpha: number; iterations: number } {
  const suf = times(s, uf);
  const phiAndDerivative = (alpha: number): [number, number] => {
    const denom = map((i) => s[i] * s[i] + alpha);
    const pNorm = norm2(map((i) => suf[i] / denom[i]));
    const terms = map((i) => (suf[i] * suf[i]) / denom[i] ** 3);
    return [pNorm - delta, -(terms[0] + terms[1]) / pNorm];
  };
  /** -V.dot(x) */
  const minusV = (x: Pair): Pair => [-(v[0] * x[0] + v[1] * x[1]), -(v[2] * x[0] + v[3] * x[1])];

  const fullRank = m >= 2 && s[1] > EPS * m * s[0];
  if (fullRank) {
    const p = minusV(map((i) => uf[i] / s[i]));
    if (norm2(p) <= delta) return { p, alpha: 0, iterations: 0 };
  }

  let alphaUpper = norm2(suf) / delta;
  let alphaLower = 0;
  if (fullRank) {
    const [phi, derivative] = phiAndDerivative(0);
    alphaLower = -phi / derivative;
  }
  const guess = () => pyMax(0.001 * alphaUpper, Math.sqrt(alphaLower * alphaUpper));
  let alpha = !fullRank && initialAlpha === 0 ? guess() : initialAlpha;
  let iterations = 0;
  while (iterations < 10) {
    iterations++;
    if (alpha < alphaLower || alpha > alphaUpper) alpha = guess();
    const [phi, derivative] = phiAndDerivative(alpha);
    if (phi < 0) alphaUpper = alpha;
    const ratio = phi / derivative;
    alphaLower = pyMax(alphaLower, alpha - ratio);
    alpha -= ((phi + delta) * ratio) / delta;
    if (Math.abs(phi) < 0.01 * delta) break;
  }
  const p = minusV(map((i) => suf[i] / (s[i] * s[i] + alpha)));
  return { p: scaled(p, delta / norm2(p)), alpha, iterations };
}

export function update_tr_radius(
  delta: number, actual: number, predicted: number, stepNorm: number, boundHit: boolean,
): [delta: number, ratio: number] {
  const ratio = predicted > 0 ? actual / predicted : predicted === 0 && actual === 0 ? 1 : 0;
  if (ratio < 0.25) return [0.25 * stepNorm, ratio];
  return [ratio > 0.75 && boundHit ? delta * 2 : delta, ratio];
}

/** 0 where SciPy returns None */
export function check_termination(
  dF: number, f: number, dxNorm: number, xNorm: number, ratio: number, ftol: number, xtol: number,
): 0 | 2 | 3 | 4 {
  const ftolSatisfied = dF < ftol * f && ratio > 0.25;
  const xtolSatisfied = dxNorm < xtol * (xtol + xNorm);
  return ftolSatisfied && xtolSatisfied ? 4 : ftolSatisfied ? 2 : xtolSatisfied ? 3 : 0;
}

// ------------------------------------------------------------------ differences (_numdiff.py)

/** _compute_absolute_step() and _adjust_scheme_to_bounds() for 2-point differences */
export function difference_steps(x: Pair, lb: Pair, ub: Pair): Pair {
  return map((i) => {
    const h = 2 ** -26 * (x[i] >= 0 ? 1 : -1) * Math.max(1, Math.abs(x[i]));
    const lower = x[i] - lb[i];
    const upper = ub[i] - x[i];
    if (!(Math.abs(h) <= Math.max(lower, upper))) return upper >= lower ? upper : upper < lower ? -lower : h;
    const moved = x[i] + h;
    return moved < lb[i] || moved > ub[i] ? -h : h;
  });
}

/** One column of the Jacobian, from the residuals at x + h and at x */
export function difference_column(moved: Float64Array, f: Float64Array, x: number, h: number): Float64Array {
  const dx = x + h - x;
  return moved.map((v, i) => (v - f[i]) / dx);
}

/** VectorFunction: keeps the residuals and the Jacobian of the last point. */
class VectorFunction {
  readonly #fun: Residuals;
  readonly #lb: Pair;
  readonly #ub: Pair;
  #x: Pair;
  #f: Float64Array | undefined;
  #jacobian: Columns | undefined;

  constructor(fun: Residuals, x0: Pair, lb: Pair, ub: Pair) {
    this.#fun = fun;
    this.#x = x0;
    this.#lb = lb;
    this.#ub = ub;
    this.jac(x0);
  }

  #move(x: Pair): void {
    if (x[0] === this.#x[0] && x[1] === this.#x[1]) return;
    this.#x = x;
    this.#f = undefined;
    this.#jacobian = undefined;
  }

  fun(x: Pair): Float64Array {
    this.#move(x);
    this.#f ??= this.#fun(x);
    return this.#f;
  }

  jac(x: Pair): Columns {
    const f = this.fun(x);
    if (!this.#jacobian) {
      const h = difference_steps(x, this.#lb, this.#ub);
      const moved = [this.#fun([x[0] + h[0], x[1]]), this.#fun([x[0], x[1] + h[1]])] as const;
      this.#jacobian = [difference_column(moved[0], f, x[0], h[0]), difference_column(moved[1], f, x[1], h[1])];
    }
    return this.#jacobian;
  }
}

// ------------------------------------------------------------------ trust region reflective (trf.py)

export const compute_grad = (j: Columns, f: Float64Array): Pair => [dot(j[0], f), dot(j[1], f)];

/** J * d with the rows of diag(diag_h**0.5) below it: the matrix for the SVD */
export function augmented_jacobian(j: Columns, d: Pair, diagH: Pair): [Float64Array, Float64Array] {
  const m = j[0].length;
  const columns: [Float64Array, Float64Array] = [new Float64Array(m + 2), new Float64Array(m + 2)];
  for (let k = 0; k < 2; k++) {
    for (let i = 0; i < m; i++) columns[k][i] = j[k][i] * d[k];
    columns[k][m + k] = Math.sqrt(diagH[k]);
  }
  return columns;
}

export interface Step {
  step: Pair;
  stepH: Pair;
  predicted: number;
  /** As in steps.npz: 0 inside the bounds, 1 restricted, 2 reflected, 3 gradient */
  branch: 0 | 1 | 2 | 3;
}

export function select_step(
  x: Pair, jH: Columns, diagH: Pair, gH: Pair, p: Pair, pH: Pair, d: Pair, delta: number, lb: Pair, ub: Pair,
  theta: number,
): Step {
  if (in_bounds(plus(x, p), lb, ub)) {
    return { step: p, stepH: pH, predicted: -evaluate_quadratic(jH, gH, pH, diagH), branch: 0 };
  }
  const [pStride, hits] = step_size_to_bound(x, p, lb, ub);
  let rH: Pair = map((i) => (hits[i] !== 0 ? -pH[i] : pH[i]));
  let r = times(d, rH);

  p = scaled(p, pStride);
  pH = scaled(pH, pStride);
  const [, toRegion] = intersect_trust_region(pH, rH, delta);
  const [toBound] = step_size_to_bound(plus(x, p), r, lb, ub);

  let rStride = pyMin(toBound, toRegion);
  let lower = 0;
  let upper = -1;
  if (rStride > 0) {
    lower = ((1 - theta) * pStride) / rStride;
    upper = rStride === toBound ? theta * toBound : toRegion;
  }
  let rValue = Infinity;
  if (lower <= upper) {
    const [a, b, c] = build_quadratic_1d(jH, gH, rH, diagH, pH);
    [rStride, rValue] = minimize_quadratic_1d(a, b, lower, upper, c);
    rH = plus(scaled(rH, rStride), pH);
    r = times(rH, d);
  }

  p = scaled(p, theta);
  pH = scaled(pH, theta);
  const pValue = evaluate_quadratic(jH, gH, pH, diagH);

  let agH: Pair = [-gH[0], -gH[1]];
  let ag = times(d, agH);
  const gradientToRegion = delta / norm2(agH);
  const [gradientToBound] = step_size_to_bound(x, ag, lb, ub);
  const limit = gradientToBound < gradientToRegion ? theta * gradientToBound : gradientToRegion;
  const [a, b] = build_quadratic_1d(jH, gH, agH, diagH);
  const [stride, agValue] = minimize_quadratic_1d(a, b, 0, limit);
  agH = scaled(agH, stride);
  ag = scaled(ag, stride);

  if (pValue < rValue && pValue < agValue) return { step: p, stepH: pH, predicted: -pValue, branch: 1 };
  if (rValue < pValue && rValue < agValue) return { step: r, stepH: rH, predicted: -rValue, branch: 2 };
  return { step: ag, stepH: agH, predicted: -agValue, branch: 3 };
}

/**
 * scipy.optimize.least_squares(fun, x0, bounds=(lb, ub), method="trf", max_nfev=maxNfev). `fun` must return
 * a new array of the same length each time. The bounds must be finite, and each lower bound must be below
 * its upper bound.
 */
export function leastSquares(fun: Residuals, x0: Pair, lb: Pair, ub: Pair, maxNfev: number): LeastSquaresResult {
  if (!in_bounds(x0, lb, ub)) throw new ValueError('Initial guess is outside of provided bounds');
  let x = make_strictly_feasible(x0, lb, ub, 1e-10);
  const vector = new VectorFunction(fun, x, lb, ub);
  let f = vector.fun(x);
  let j = vector.jac(x);
  if (!f.every(Number.isFinite)) throw new ValueError('Residuals are not finite in the initial point.');

  // trf_bounds
  const m = f.length;
  let nfev = 1;
  let njev = 1;
  let cost = 0.5 * dot(f, f);
  let g = compute_grad(j, f);
  let [v, dv] = CL_scaling_vector(x, g, lb, ub);
  let delta = norm2(map((i) => x[i] / Math.sqrt(v[i])));
  if (delta === 0) delta = 1;
  let gNorm: number;
  let alpha = 0;
  let status: LeastSquaresResult['status'] = 0;

  for (;;) {
    [v, dv] = CL_scaling_vector(x, g, lb, ub);
    gNorm = Math.max(Math.abs(g[0] * v[0]), Math.abs(g[1] * v[1]));
    if (gNorm < TOLERANCE) status = 1;
    if (status !== 0 || nfev === maxNfev) break;

    const d = map((i) => Math.sqrt(v[i]));
    const diagH = times(g, dv);
    const gH = times(d, g);
    const augmented = augmented_jacobian(j, d, diagH);
    const jH: Columns = [augmented[0].subarray(0, m), augmented[1].subarray(0, m)];
    const { u, s, v: rightVectors } = svd2(augmented[0], augmented[1]);
    // The last two elements of f_augmented are 0
    const uf: Pair = [dot(u[0].subarray(0, m), f), dot(u[1].subarray(0, m), f)];
    const theta = pyMax(0.995, 1 - gNorm);

    let reduction = -1;
    let xNew = x;
    let fNew = f;
    let costNew = cost;
    while (reduction <= 0 && nfev < maxNfev) {
      const solution = solve_lsq_trust_region(m, uf, s, rightVectors, delta, alpha);
      alpha = solution.alpha;
      const pH = solution.p;
      const { step, stepH, predicted } = select_step(x, jH, diagH, gH, times(d, pH), pH, d, delta, lb, ub, theta);
      xNew = make_strictly_feasible(plus(x, step), lb, ub, 0);
      fNew = vector.fun(xNew);
      nfev++;
      const stepHNorm = norm2(stepH);
      if (!fNew.every(Number.isFinite)) {
        delta = 0.25 * stepHNorm;
        continue;
      }
      costNew = 0.5 * dot(fNew, fNew);
      reduction = cost - costNew;
      const [deltaNew, ratio] = update_tr_radius(delta, reduction, predicted, stepHNorm, stepHNorm > 0.95 * delta);
      status = check_termination(reduction, cost, norm2(step), norm2(x), ratio, TOLERANCE, TOLERANCE);
      if (status !== 0) break;
      alpha *= delta / deltaNew;
      delta = deltaNew;
    }

    if (reduction > 0) {
      x = xNew;
      f = fNew;
      cost = costNew;
      j = vector.jac(x);
      njev++;
      g = compute_grad(j, f);
    }
  }

  return {
    x, cost, grad: g, optimality: gNorm, activeMask: find_active_constraints(x, lb, ub, TOLERANCE),
    nfev, njev, status, message: MESSAGES[status], success: status > 0,
  };
}
