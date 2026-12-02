// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/least_squares.ts against scipy.optimize.least_squares of SciPy 1.18.1 (macOS arm64 wheel).
// References: tools/oracle/gen_numerics_least_squares.py (steps) and
// tools/oracle/gen_numerics_least_squares_stability.py (which complete fits are stable).
//
// Rules, written before any TypeScript of the port existed or had been run. Nothing may be loosened, and
// no limit below is new: N means the named entry of tests/fixtures/tolerances.json, E means identical.
//
// Scope. The only call the product reaches is _fit_component() in core/single_stage/
// material_calibration.py: two parameters (E, k), bounds [0, 1] and [1e-6, 200], method "trf", 2-point
// differences, linear loss, x_scale 1, ftol = xtol = gtol = 1e-8, tr_solver "exact", max_nfev 2000.
// Only this part is ported. Upstream reads only `x`, also after max_nfev.
//
// Steps. Every step gets the saved inputs of the original, never results of earlier TypeScript steps.
// Rows with case -1 are direct calls of the original functions and follow the same rules.
// - Residuals of _fit_component() at the saved points, written again in this test (exp):
//   N float64_math_functions. All later steps use the saved residuals, not these.
// - Start and new points (make_strictly_feasible), scaling (CL_scaling_vector), step sizes h and points
//   x + h, step_size_to_bound, minimize_quadratic_1d, update_tr_radius and find_active_constraints:
//   E for every value (float64_basic_ops, max_abs 0; -0 equals 0), and E for hits, signs and masks.
// - Jacobian: E. It follows from the saved residuals by subtraction and division, and its SHA-256 must
//   be the saved one. J_augmented, the input of the SVD, must also have the saved SHA-256.
// - Values that NumPy gets from BLAS (dot products, matrix products and norms), whose order of operations
//   is not known: gradient, evaluate_quadratic, build_quadratic_1d, intersect_trust_region and
//   predicted_reduction: N float64_math_functions.
// - solve_lsq_trust_region() with the saved uf, s, V, Delta and alpha: the number of iterations E, p and
//   alpha N float64_math_functions.
// - SVD of J_augmented: s N float64_math_functions. The signs of U and V are not unique, and neither are
//   the vectors of equal singular values, so U, V and uf are not compared one by one. Only their effect
//   on the solver counts: solve_lsq_trust_region() with the port's own SVD and the saved f, Delta and
//   alpha must give the same number of iterations (E), and p and alpha within N
//   least_squares_parameters. The perm_* columns show what equivalent SVDs do to the original. They
//   are information and excuse no difference.
// - select_step() with the saved inputs: the branch E (inside, restricted, reflected or gradient step),
//   step and step_h N float64_math_functions.
// - check_termination(): the status E.
// - Calls in which the original got another result only because of a rounded comparison are not exempt.
//
// Complete fits. All 69 cases of the stability check run completely with the port's own residuals, and so
// do the 9 "loops" of steps.json. Results: error class and message, status, message, success, nfev, njev
// and active_mask E; x N least_squares_parameters; cost N iterative_fit, as a relative limit in both
// directions (equal costs always pass). For _fit_component() also: E, k, C0_white and C0_black
// rounded to 6 decimals E; rmse like the cost. optimality and grad are reported but have no limit of
// their own: upstream does not read them, they are rounding errors near the minimum, and their effect is
// checked through the status.
// - The lists of stable and unstable cases were fixed before this file and are never changed because of
//   a TypeScript result. Unstable cases run the same checks with the same limits. They are never
//   skipped, expected to fail or left out. A difference means that the rules are not met, also if the
//   original itself can produce it with an equivalent SVD. Every difference and the largest ones are
//   reported. Only the user can accept them.
// - Six cases whose saved 6-decimal values change in the original are named in a separate list:
//   card_e0.2_k60.0_n0.02, card_e0.5_k60.0_n0.002, card_e0.5_k60.0_n0.02, card_e0.9_k60.0_n0.02,
//   same_thickness and transparent.
// - The loop "valley" is also unstable. It is not a product case.
//
// Added after the review of commit 9bfb7752. This makes the rules stricter; the text above is unchanged.
// No TypeScript result of least_squares was found in the tips and history of the local branches or in
// the author's logs, and this file had only a todo test. Uncommitted files of other worktrees were not
// checked.
// - "rmse like the cost" means that the squares have the limit of the cost. rmse^2 = 2 * cost / number
//   of residuals, so a limit of 1e-6 for rmse itself would allow about 2e-6 for the cost. With the
//   port's own fit, port value a and reference b: both must be finite, and equal infinities or NaNs do
//   not pass. If b is 0, a must be 0. If b * b underflows to 0, a must equal b. Otherwise
//   abs(a * a - b * b) <= 1e-6 * (b * b), which limits increases and decreases. Main decided on this
//   transfer of iterative_fit from the cost to rmse before any web run.
// - Calculated alone from the saved samples, E, k and C0, rmse has N float64_math_functions.
// - C0_white and C0_black have only basic operations (mean and clip of saved samples), so they are E
//   before rounding, too (float64_basic_ops).
// - The lists and the references have not changed.
//
// The SVD is a fixed and repeatable implementation, not a copy of Accelerate's private code. Results of
// other platforms and LAPACK libraries are not compared. This file does not check the choices that the
// product makes with the results (card orientation, uint8 colors, warnings, cross-validation, combined
// fits and saved materials); they need references of the complete original workflow.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as lsq from '../../src/lib/least_squares.ts';
import type { Columns, Pair, Residuals } from '../../src/lib/least_squares.ts';
import { dot, mean } from '../../src/lib/np_reduce.ts';
import { pyRound } from '../../src/lib/py_builtins.ts';
import { svd2 } from '../../src/lib/svd2.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

const LB: Pair = [0, 1e-6];
const UB: Pair = [1, 200];
const SIX = ['card_e0.2_k60.0_n0.02', 'card_e0.5_k60.0_n0.002', 'card_e0.5_k60.0_n0.02', 'card_e0.9_k60.0_n0.02',
  'same_thickness', 'transparent'];

// Known differences, accepted by the user (2026-12-02). Limits, references and the lists of stable and
// unstable cases are unchanged. The rows and cases below did not meet the rules in the first run
// (build/lsq_first of the author) and still do not. They are skipped as "known differences:", which is not
// a pass. Separate tests require that exactly these rows and cases differ, and that x stays within the
// largest differences seen in the gradient card fits (E 0.00343, k 2.6e-4).
// Cause: the last bits of exp differ from the macOS math library, and the original SVD and dot products
// come from Apple's closed-source Accelerate. Effect on the product: see "known differences: effect" in
// web/test/core/single_stage/gradient_fit.test.ts.
const KNOWN_ROWS: Record<string, number[]> = { select_step: [418, 505, 664, 763] };
const KNOWN_CASES: Record<string, string> = {
  'card_e0.2_k0.2_n0.02': 'x',
  'card_e0.2_k1.0_n0.002': 'status, message',
  'card_e0.2_k4.0_n0.02': 'status, message (a stable case)',
  'card_e0.5_k60.0_n0.002': 'stored k',
  'card_e0.5_k60.0_n0.02': 'x, stored k',
  joined_8: 'status, message (a stable case)',
  exact: 'cost, rmse (a stable case)',
  same_thickness: 'x, stored E',
  transparent: 'x, stored E',
  rising_and_falling: 'x',
  one_sample: 'x',
};
const differingRows: Record<string, number[]> = {};

const saved = fixtureJson('least_squares/steps.json');
const stability = fixtureJson('least_squares/stability.json');
const steps = fixtureNpz('least_squares/steps.npz');
const inputs = fixtureNpz('least_squares/stability_inputs.npz');

type Row = Record<string, number>;
const table = (name: string): Row[] => {
  const columns = saved.columns[name] as string[];
  const { data } = steps[name];
  return Array.from({ length: data.length / columns.length }, (_, r) =>
    Object.fromEntries(columns.map((c, i) => [c, data[r * columns.length + i]])));
};
const pair = (row: Row, name: string): Pair => [row[`${name}0`], row[`${name}1`]];

// ------------------------------------------------------------------ comparison

/** E. NaN only matches NaN, and -0 equals 0. */
const same = (a: number, b: number) => a === b || (Number.isNaN(a) && Number.isNaN(b));
const within = (abs: number, rel: number) => (a: number, b: number) =>
  same(a, b) || Math.abs(a - b) <= abs || (Number.isFinite(b) && Math.abs(a - b) <= rel * Math.abs(b));
const math = within(1e-12, 1e-12); // float64_math_functions
const parameters = within(1e-10, 1e-8); // least_squares_parameters
const costLimit = (a: number, b: number) => a === b || Math.abs(a - b) <= 1e-6 * Math.abs(b); // iterative_fit
const rmseLimit = (a: number, b: number) => {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return b * b === 0 ? a === b : Math.abs(a * a - b * b) <= 1e-6 * (b * b);
};

/** Everything that differs is also written to the file LSQ_REPORT, with the largest differences. */
const report: Record<string, any> = { steps: {}, cases: {}, loops: {} };

/** Compares all rows of one kind. Each failure names the row, the value, the result and the reference. */
class Comparison {
  readonly failures: string[] = [];
  readonly largest: Record<string, { abs: number; rel: number; differ: number }> = {};
  rows = 0;
  readonly #name: string;

  constructor(name: string) {
    this.#name = name;
  }

  check(at: string, what: string, limit: (a: number, b: number) => boolean, a: number | Pair, b: number | Pair): void {
    const [x, y] = [a, b].map((v) => (typeof v === 'number' ? [v] : [...v]));
    x.forEach((v, i) => {
      const entry = (this.largest[what] ??= { abs: 0, rel: 0, differ: 0 });
      if (!same(v, y[i])) {
        entry.differ++;
        entry.abs = Math.max(entry.abs, Math.abs(v - y[i]));
        if (y[i] !== 0) entry.rel = Math.max(entry.rel, Math.abs((v - y[i]) / y[i]));
      }
      if (!limit(v, y[i])) this.failures.push(`${at} ${what}[${i}]: ${v} instead of ${y[i]}`);
    });
  }

  fail(message: string): void {
    this.failures.push(message);
  }

  done(expectedRows: number): void {
    report.steps[this.#name] = { rows: this.rows, failures: this.failures.length, largest: this.largest, all: this.failures };
    expect(this.rows).toBe(expectedRows);
    expect(this.rows).toBeGreaterThan(0);
    expect(this.failures).toEqual([]);
  }
}

/** Runs every row of a table, also after failures. */
function everyRow(name: string, call: (row: Row, c: Comparison, at: string, index: number) => void): void {
  const listed = KNOWN_ROWS[name] ?? [];
  it(name, () => {
    const rows = table(name);
    const c = new Comparison(name);
    const differing: number[] = (differingRows[name] = []);
    const unresolved: string[] = [];
    rows.forEach((row, index) => {
      const at = `row ${index} (case ${row.case})`;
      const before = c.failures.length;
      try {
        call(row, c, at, index);
      } catch (error) {
        c.fail(`${at} throws ${error}`);
      }
      if (c.failures.length > before) {
        differing.push(index);
        if (listed.includes(index)) unresolved.push(...c.failures.splice(before));
      }
      c.rows++;
    });
    if (unresolved.length) report.steps[`${name} known differences`] = unresolved;
    c.done(rows.length);
  });
  if (listed.length) {
    it.skip.each(listed)(`known differences: ${name} row %i`, () => {});
    it(`${name}: the rows that differ are exactly the known differences`, () => expect(differingRows[name]).toEqual(listed));
  }
}

/** The first 8 bytes of the SHA-256 of a matrix in C order */
function digest(columns: readonly Float64Array[]): bigint {
  const all = new Float64Array(columns.length * columns[0].length);
  columns.forEach((column, k) => column.forEach((v, i) => void (all[i * columns.length + k] = v)));
  return createHash('sha256').update(new Uint8Array(all.buffer)).digest().readBigUInt64LE();
}

// ------------------------------------------------------------------ saved matrices

const evaluation = (caseIndex: number, row: number): Float64Array => {
  const { data, shape } = steps[`evals.${caseIndex}.f`];
  return data.slice(row * shape[1], (row + 1) * shape[1]);
};
const jacobianRows = table('jacobian');
const jacobianRow = new Map(jacobianRows.map((r) => [`${r.case}:${r.jac}`, r]));
const svdRows = table('svd');
const svdRow = new Map(svdRows.map((r) => [`${r.case}:${r.svd}`, r]));

/** The Jacobian that follows from the saved residuals and steps */
function savedJacobian(row: Row): Columns {
  const f = evaluation(row.case, row.f0_eval);
  return [0, 1].map((k) =>
    lsq.difference_column(evaluation(row.case, row.first_eval + k), f, pair(row, 'x')[k], pair(row, 'h')[k])) as unknown as Columns;
}

/** J_h = J * d of a saved SVD, or of a direct call (case -1) */
function savedJh(row: Row): Columns {
  if (row.case === -1) {
    const { data, shape } = steps['extra.J'];
    const start = row.svd * shape[1] * 2;
    return [0, 1].map((k) => Float64Array.from({ length: shape[1] }, (_, i) => data[start + 2 * i + k])) as unknown as Columns;
  }
  const svd = svdRow.get(`${row.case}:${row.svd}`)!;
  const j = savedJacobian(jacobianRow.get(`${svd.case}:${svd.jac}`)!);
  const d = pair(svd, 'd');
  return [j[0].map((v) => v * d[0]), j[1].map((v) => v * d[1])];
}

// ------------------------------------------------------------------ _fit_component()

function fitData(name: string) {
  const [thickness, white, black] = ['thickness', 'white', 'black'].map((part) => inputs[`${name}.${part}`].data as Float64Array);
  // As np.min(): NaN if there is one
  const smallest = Math.min(...thickness);
  const c0 = (observed: Float64Array) =>
    Math.min(Math.max(mean(observed.filter((_, i) => thickness[i] === smallest)), 0), 1);
  return { thickness, white, black, c0White: c0(white), c0Black: c0(black) };
}

function fitResiduals({ thickness, white, black, c0White, c0Black }: ReturnType<typeof fitData>): Residuals {
  const n = thickness.length;
  return ([e, k]) => {
    const out = new Float64Array(2 * n);
    for (let i = 0; i < n; i++) {
      const decay = Math.exp(-k * thickness[i]);
      out[i] = e + (c0White - e) * decay - white[i];
      out[n + i] = e + (c0Black - e) * decay - black[i];
    }
    return out;
  };
}

describe('steps', () => {
  it('residuals', () => {
    const c = new Comparison('residuals');
    let expected = 0;
    saved.cases.forEach((entry: any, index: number) => {
      const points = steps[`evals.${index}.x`];
      if (!points) return;
      const fun = fitResiduals(fitData(entry.name));
      const count = points.shape[0];
      expected += count;
      for (let row = 0; row < count; row++) {
        const result = fun([points.data[2 * row], points.data[2 * row + 1]]);
        const reference = evaluation(index, row);
        if (result.length !== reference.length) c.fail(`${entry.name} ${row}: length`);
        result.forEach((v, i) => c.check(`${entry.name} ${row} ${i}`, 'f', math, v, reference[i]));
        c.rows++;
      }
    });
    c.done(expected);
  });

  everyRow('feasible', (r, c, at) =>
    c.check(at, 'out', same, lsq.make_strictly_feasible(pair(r, 'x'), LB, UB, r.rstep), pair(r, 'out')));

  everyRow('jacobian', (r, c, at, index) => {
    const x = pair(r, 'x');
    const h = lsq.difference_steps(x, LB, UB);
    c.check(at, 'h', same, h, pair(r, 'h'));
    if (r.case === -1) return;
    const { data } = steps[`evals.${r.case}.x`];
    for (const k of [0, 1]) {
      const row = r.first_eval + k;
      const moved: Pair = k === 0 ? [x[0] + h[0], x[1]] : [x[0], x[1] + h[1]];
      c.check(at, 'x + h', same, moved, [data[2 * row], data[2 * row + 1]]);
    }
    if (digest(savedJacobian(r)) !== steps['jacobian.sha256'].data[index]) c.fail(`${at}: SHA-256`);
  });

  everyRow('gradient', (r, c, at) => {
    const row = jacobianRow.get(`${r.case}:${r.jac}`)!;
    c.check(at, 'g', math, lsq.compute_grad(savedJacobian(row), evaluation(row.case, row.f0_eval)), pair(r, 'g'));
  });

  everyRow('scaling', (r, c, at) => {
    const [v, dv] = lsq.CL_scaling_vector(pair(r, 'x'), pair(r, 'g'), LB, UB);
    c.check(at, 'v', same, v, pair(r, 'v'));
    c.check(at, 'dv', same, dv, pair(r, 'dv'));
  });

  everyRow('svd', (r, c, at, index) => {
    const jacobian = jacobianRow.get(`${r.case}:${r.jac}`)!;
    const augmented = lsq.augmented_jacobian(savedJacobian(jacobian), pair(r, 'd'), pair(r, 'diag_h'));
    if (digest(augmented) !== steps['svd.sha256'].data[index]) c.fail(`${at}: SHA-256`);
    const { u, s, v } = svd2(augmented[0], augmented[1]);
    c.check(at, 's', math, s, pair(r, 's'));
    // The effect of the port's own SVD on the first step after it
    const f = evaluation(r.case, jacobian.f0_eval);
    const uf: Pair = [dot(u[0].subarray(0, f.length), f), dot(u[1].subarray(0, f.length), f)];
    const first = firstStep.get(`${r.case}:${r.svd}`)!;
    const solution = lsq.solve_lsq_trust_region(first.m, uf, s, v, first.Delta, first.alpha_in);
    c.check(at, 'iterations', same, solution.iterations, first.iterations);
    c.check(at, 'p', parameters, solution.p, pair(first, 'p'));
    c.check(at, 'alpha', parameters, solution.alpha, first.alpha_out);
  });
  const firstStep = new Map<string, Row>();
  for (const r of table('trust_region')) {
    const key = `${r.case}:${r.svd}`;
    if (!firstStep.has(key)) firstStep.set(key, r);
  }

  everyRow('trust_region', (r, c, at) => {
    const solution = lsq.solve_lsq_trust_region(r.m, pair(r, 'uf'), pair(r, 's'), [r.V00, r.V01, r.V10, r.V11], r.Delta, r.alpha_in);
    c.check(at, 'iterations', same, solution.iterations, r.iterations);
    c.check(at, 'p', math, solution.p, pair(r, 'p'));
    c.check(at, 'alpha', math, solution.alpha, r.alpha_out);
  });

  everyRow('select_step', (r, c, at) => {
    const result = lsq.select_step(pair(r, 'x'), savedJh(r), pair(r, 'diag_h'), pair(r, 'g_h'), pair(r, 'p'), pair(r, 'p_h'),
      pair(r, 'd'), r.Delta, LB, UB, r.theta);
    c.check(at, 'branch', same, result.branch, r.branch);
    c.check(at, 'step', math, result.step, pair(r, 'step'));
    c.check(at, 'step_h', math, result.stepH, pair(r, 'step_h'));
    c.check(at, 'predicted', math, result.predicted, r.predicted);
  });

  everyRow('step_to_bound', (r, c, at) => {
    const [minStep, hits] = lsq.step_size_to_bound(pair(r, 'x'), pair(r, 's'), LB, UB);
    c.check(at, 'min_step', same, minStep, r.min_step);
    c.check(at, 'hits', same, hits, pair(r, 'hit'));
  });

  everyRow('intersect', (r, c, at) =>
    c.check(at, 't', math, lsq.intersect_trust_region(pair(r, 'x'), pair(r, 's'), r.Delta), [r.t1, r.t2]));

  everyRow('minimize_1d', (r, c, at) =>
    c.check(at, 't and y', same, lsq.minimize_quadratic_1d(r.a, r.b, r.lb, r.ub, r.c), [r.t, r.y]));

  everyRow('evaluate', (r, c, at) =>
    c.check(at, 'value', math, lsq.evaluate_quadratic(savedJh(r), pair(r, 'g'), pair(r, 's'), pair(r, 'diag')), r.value));

  everyRow('build_1d', (r, c, at) => {
    const s0 = Number.isNaN(r.s00) ? undefined : pair(r, 's0');
    const [a, b, free] = lsq.build_quadratic_1d(savedJh(r), pair(r, 'g'), pair(r, 's'), pair(r, 'diag'), s0);
    c.check(at, 'a and b', math, [a, b], [r.a, r.b]);
    if (s0) c.check(at, 'c', math, free, r.c);
  });

  everyRow('radius', (r, c, at) =>
    c.check(at, 'Delta and ratio', same,
      lsq.update_tr_radius(r.Delta, r.actual, r.predicted, r.step_h_norm, r.bound_hit === 1), [r.out_Delta, r.ratio]));

  everyRow('termination', (r, c, at) =>
    c.check(at, 'status', same, lsq.check_termination(r.dF, r.F, r.dx_norm, r.x_norm, r.ratio, r.ftol, r.xtol), r.status));

  everyRow('active', (r, c, at) =>
    c.check(at, 'mask', same, lsq.find_active_constraints(pair(r, 'x'), LB, UB, r.rtol), pair(r, 'active')));
});

// ------------------------------------------------------------------ complete fits

/** Compares a complete run and returns every difference, also those without a limit ("only reported"). */
function compareRun(run: () => lsq.LeastSquaresResult, reference: any) {
  const failures: string[] = [];
  const only: Record<string, unknown> = {};
  let result: lsq.LeastSquaresResult | undefined;
  let error: [string, string] | undefined;
  try {
    result = run();
  } catch (e) {
    error = [(e as Error).constructor.name, (e as Error).message];
  }
  if (error || reference.error) {
    if (JSON.stringify(error) !== JSON.stringify(reference.error)) failures.push(`error: ${error} instead of ${reference.error}`);
    return { failures, only, result };
  }
  const r = result!;
  const exact = {
    status: [r.status, reference.status], message: [r.message, reference.message], success: [r.success, reference.success],
    nfev: [r.nfev, reference.nfev], njev: [r.njev, reference.njev],
    active_mask: [r.activeMask.map((v) => v + 0).join(), reference.active_mask.join()],
  };
  for (const [name, [a, b]] of Object.entries(exact)) if (a !== b) failures.push(`${name}: ${a} instead of ${b}`);
  r.x.forEach((v, i) => {
    if (!parameters(v, reference.x[i])) failures.push(`x[${i}]: ${v} instead of ${reference.x[i]}`);
  });
  if (!costLimit(r.cost, reference.cost)) failures.push(`cost: ${r.cost} instead of ${reference.cost}`);
  only.x = { port: r.x, reference: reference.x };
  only.cost = { port: r.cost, reference: reference.cost };
  only.optimality = { port: r.optimality, reference: reference.optimality };
  only.grad = { port: r.grad, reference: reference.grad };
  return { failures, only, result };
}

describe('complete fits', () => {
  const stable: string[] = stability.cases.filter((c: any) => c.stable).map((c: any) => c.name);

  it('has the fixed lists', () => {
    expect([saved.cases.length, stable.length, saved.loops.length]).toEqual([69, 50, 9]);
    expect(saved.cases.map((c: any) => c.name)).toEqual(stability.cases.map((c: any) => c.name));
    const changed = stability.cases.filter((c: any) => c.changes.stored).map((c: any) => c.name);
    expect(changed.sort()).toEqual([...SIX].sort());
  });

  const all = saved.cases.map((c: any) => [stable.includes(c.name) ? 'stable' : 'unstable', c.name, c] as const) as [string, string, any][];
  it.each(all.filter(([, name]) => !(name in KNOWN_CASES)))('%s: %s', (group, name, reference) => {
    expect(completeFit(group, name, reference)).toEqual([]);
  });
  it.skip.each(all.filter(([, name]) => name in KNOWN_CASES).map(([g, n]) => [g, n, KNOWN_CASES[n]]))(
    'known differences: %s: %s (%s)', () => {});
  it('the cases that differ are exactly the known differences (the others are checked above)', () => {
    const listed = all.filter(([, name]) => name in KNOWN_CASES);
    expect(listed.length).toBe(Object.keys(KNOWN_CASES).length);
    expect(listed.filter(([group, name, reference]) => completeFit(group, name, reference).length === 0).map(([, n]) => n)).toEqual([]);
    const beyond = listed.map(([, name]) => name).filter((name) => {
      const { port, reference } = report.cases[name].x;
      return !(Math.abs(port[0] - reference[0]) <= 0.00343 && Math.abs(port[1] - reference[1]) <= 2.6e-4);
    });
    expect(beyond).toEqual([]);
  });
});

/** Runs one case of the stability check completely and returns every failure. */
function completeFit(group: string, name: string, reference: any): string[] {
  {
    const data = fitData(name);
    const fun = fitResiduals(data);
    const x0 = reference.init.map((v: number | null) => v ?? NaN) as Pair;
    const { failures, only, result } = compareRun(() => lsq.leastSquares(fun, x0, LB, UB, 2000), reference);
    if (result && reference.returned) {
      const residual = fun(result.x);
      const rmse = Math.sqrt(mean(residual.map((v) => v * v)));
      const returned = [...result.x, data.c0White, data.c0Black, rmse];
      [2, 3].forEach((i) => {
        if (!same(returned[i], reference.returned[i])) failures.push(`C0[${i - 2}]: ${returned[i]} instead of ${reference.returned[i]}`);
      });
      if (!rmseLimit(rmse, reference.returned[4])) failures.push(`rmse: ${rmse} instead of ${reference.returned[4]}`);
      returned.slice(0, 4).forEach((v, i) => {
        const stored = pyRound(v, 6);
        if (!same(stored, reference.stored[i])) failures.push(`stored[${i}]: ${stored} instead of ${reference.stored[i]}`);
      });
      only.rmse = { port: rmse, reference: reference.returned[4] };
      // rmse alone, from the saved x
      const alone = Math.sqrt(mean(fun(reference.x).map((v) => v * v)));
      if (!math(alone, reference.returned[4])) failures.push(`rmse of the saved x: ${alone} instead of ${reference.returned[4]}`);
    }
    report.cases[name] = { group, stored_values_change_in_the_original: SIX.includes(name), failures, ...only };
    return failures;
  }
}

describe('loops', () => {
  const functions: Record<string, Residuals> = {
    outside: ([a, b]) => Float64Array.of(a - 2, b - 300, a * b - 1),
    valley: ([a, b]) => Float64Array.of(10 * (b - 50 * a * a), 1 - a * 1.25),
    not_finite: ([a, b]) => Float64Array.of(4 * (a - 0.9), 0.01 * Math.sqrt(0.5 - a), 0.1 * (b - 5)),
    one_parameter: ([a]) => Float64Array.of(a - 0.3, a * a - 0.05, 0.25),
    start_outside_bounds: ([a, b]) => Float64Array.of(10 * (b - 50 * a * a), 1 - a * 1.25),
  };
  it.each(saved.loops.map((l: any) => [l.name, l]) as [string, any][])('%s', (name, loop) => {
    const fun = functions[Object.keys(functions).find((key) => name.startsWith(key))!];
    const counts = { evaluations: 0, not_finite: 0 };
    const counted: Residuals = (x) => {
      const f = fun(x);
      counts.evaluations++;
      if (!f.every(Number.isFinite)) counts.not_finite++;
      return f;
    };
    const { failures, only } = compareRun(() => lsq.leastSquares(counted, loop.x0, LB, UB, loop.max_nfev), loop.result);
    report.loops[name] = { stable: loop.stable, failures, ...only, counts,
      reference_counts: { evaluations: loop.result.evaluations, not_finite: loop.result.not_finite } };
    expect(failures).toEqual([]);
  });
});

afterAll(() => {
  const path = process.env.LSQ_REPORT;
  if (!path) return;
  const failed = (entries: any[]) => entries.filter((e) => e.failures.length).length;
  const cases: any[] = Object.values(report.cases);
  const summary = Object.fromEntries([
    ['stable', cases.filter((e) => e.group === 'stable')], ['unstable', cases.filter((e) => e.group === 'unstable')],
    ['six', cases.filter((e) => e.stored_values_change_in_the_original)], ['loops', Object.values(report.loops)],
  ].map(([name, entries]) => [name, { total: (entries as any[]).length, failed: failed(entries as any[]) }]));
  mkdirSync(dirname(path), { recursive: true });
  // "wx": never overwrites an earlier report
  writeFileSync(path, JSON.stringify({ summary, ...report }, null, 1), { flag: 'wx' });
});
