// SPDX-License-Identifier: AGPL-3.0-only
// The gradient card workflow: extract, first save, merge, cross-validation and import, as far as
// _fit_component() of core/single_stage/material_calibration.py decides its results.
// References: tools/oracle/gen_gradient_fit.mjs and .py -> tests/fixtures/numerics/gradient_fit/
// (the original server for requests, responses and saved files; the same original functions in another
// process for the values in between, after asserting that both give the same results).
//
// Rules, written before any TypeScript of least_squares, _fit_component() or this workflow existed. The
// cases were chosen after seeing (1) the stability check and (2) an exploration of the original
// (build/probe_entry.py, not committed) in which permuted SVDs changed results. The references of the
// original had been seen when these rules were written. No limit below is new: E means identical and N
// means the named entry of tests/fixtures/tolerances.json. Nothing may be loosened later.
//
// References are the unchanged original, without permuted SVDs. What permuted SVDs change in the
// original is no tolerance. Unstable inputs (k60, uniform, import_merge and any other) are compared like
// all others: they are never skipped, expected to fail or left out, and a difference means that the
// rules are not met. The lists of 50 stable and 19 unstable cases of least_squares.test.ts stay as they
// are. Only the user can accept a difference.
//
// Who runs what. This file checks fitComponent() with the saved "fitN" inputs. The port of the workflow
// belongs to the calibration / single-stage module. It must check every stage with the saved inputs of
// that stage, and also run every case completely from the files in inputs/, with the same limits.
//
// E:
// - The decoded photos, every warp (warp_sha256), both previews (preview_sha256) and sample boxes.
// - The chosen orientations and the five top_candidates with all their rounded values, also if other
//   orientations have the same samples or preview. delta_e_gap, orientation_reliable, signal strengths,
//   flat flags and warnings with their order.
// - Stored E, k and C0 (6 decimals), estimated_k and all uint8 colors.
// - HTTP status, response and saved files, with all texts, keys and flags, except for the unrounded
//   values named under N. A value written as "<varies>" (time, random id or URL) must exist in the
//   same form. Non-finite numbers are written as "<Infinity>" and "<NaN>" in the references only.
// - Run selection: selected_indices, excluded_runs with their order and reasons, flags, strategy,
//   aggregation_method, and whether each fit of cross-validation and of the combined samples runs.
//   The session reference, run_white_c0 and the differences from it use only + - / and abs on stored
//   values: E as well (float64_basic_ops).
// - Error status and text, including texts that come from NumPy and Python.
// N, only for values that the original does not round:
// - Linear samples, the anchor of "score", fit_samples, white_c0_avg, fresh_white_c0_avg,
//   run_white_c0_avg, ratio, and the C0 results of _fit_component(): float64_math_functions.
// - E and k of _fit_component(): least_squares_parameters.
// - RMSE values (the rmse of _fit_component(), rmse_linear, channel_rmse, cross_val_rmse and the RMSE of
//   "score"): iterative_fit, as a relative limit (1e-6) in both directions; equal values always pass.
// - mean_delta_e and max_delta_e: opencv_float_lab (1e-4). All decisions and rounded values made with
//   them are E.
// Values that meet N but change a decision, an order or a rounded value fail, because those are E.
// The order of all 64 combinations after the first five ("sorted") is not used by the product. It is
// reported and has no limit. The values of each combination still have the limits above.
//
// Cases: normal_auto (auto orientation), history (manual orientation, first save, combined fits, a run
// left out for its mean dE, then cross-validation with clearly different scores), k60, uniform (two
// uniform photos), mean (an imported run without samples), none_selected (even the new run is excluded),
// close_scores (the scores of two runs are equal in exact arithmetic and in the reference, so the earlier
// run is kept), import_merge (same_thickness and transparent imported unchanged) and errors.
// The generator asserts that the identity samples of all photos, except those of uniform and those with
// a white of 0.7, are exactly the saved cases of the stability check as R, G and B.
//
// LAPACK (tests/fixtures/numerics/lapack.json, made by tools/oracle/probe_lapack.py): SciPy 1.18.1 calls
// gesdd for this SVD. Its build information names Accelerate, and its SVD module contains the names
// Accelerate.framework and dgesdd$NEWLAPACK. Which library was loaded at run time was not checked.
// Accelerate is closed source and is neither disassembled nor copied. A port of the public LAPACK
// sources therefore cannot guarantee identical results. That excuses no difference.
//
// Not covered: real photos and kits, RAW/HEIC/JPEG and EXIF, restored (ColorChecker) photos, perspective
// and noise inside a cell, other orientations as the true one, only one manual orientation (8
// combinations), cross-validation scores that are close but different, save_mode "override", brands,
// sync and catalog installs, other kinds of archives, LinAlgError, other platforms, and recipes or
// colors made with saved materials. Not covered means not verified.
// The cases say nothing about how often real photos are affected.
import { describe, it } from 'vitest';

describe('fitComponent', () => {
  it.todo('matches the original _fit_component()');
});
