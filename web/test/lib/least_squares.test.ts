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
import { describe, it } from 'vitest';

describe('leastSquares', () => {
  it.todo('matches SciPy');
});
