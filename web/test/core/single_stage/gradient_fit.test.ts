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
// The first version is in commit 9bfb7752. Its review asked for stricter limits, a list of all fields,
// and ids that can be followed. No case was added. No TypeScript result of least_squares or of this
// workflow was found in the tips and history of the local branches or in the author's logs.
//
// References are the unchanged original, without permuted SVDs. What permuted SVDs change in the
// original is no tolerance. Unstable inputs (k60, uniform, import_merge and any other) are compared like
// all others: they are never skipped, expected to fail or left out, and a difference means that the
// rules are not met. The lists of 50 stable and 19 unstable cases of least_squares.test.ts stay as they
// are. Only the user can accept a difference.
//
// Who runs what. This file will check fitComponent() with the saved "fitN" inputs; now it only checks
// that every field of the references has a class below. The port of the workflow belongs to the
// calibration / single-stage module. It must check every stage with the saved inputs of that stage
// ("stage"), and also run every case completely from the files in inputs/ ("complete"). Limits are the
// same for both unless they are given separately.
//
// ---------------------------------------------------------------------------------------------- E
// Every field that is not listed under N, VARIES or POINTERS. The names are in the list E below. Above
// all: HTTP status, texts, warnings and their order, chosen orientations, all values of the first five
// combinations (top_candidates), flags, run selection with order and reasons, stored E, k and C0
// (6 decimals), estimated_k, uint8 colors, decoded photos, warps and previews (SHA-256), sample boxes and
// thickness_mm. Also: which fits run (extraction, cross-validation, combined fit) and their inputs.
// Orientations are E even if other orientations have the same samples or previews.
// Non-finite numbers are written as "<Infinity>" and "<NaN>" in the references only.
//
// These unrounded values use only + - * / and comparisons, so they are E (float64_basic_ops, max_abs 0)
// when the stage gets the saved samples or the stored values. mean() of web/src/lib/np_reduce.ts has
// NumPy's order of additions (pairwise sum, divided by the count):
// - C0_white and C0_black of _fit_component(): the mean of the samples at the smallest thickness, then
//   clip. One value for one card, one per run in the combined fits of cards here, 18 for same_thickness
//   alone.
// - The anchor, score[0]: for each photo the mean of (sample - target)^2 over the cells with 0 layers and
//   R, G and B (3 values here, in C order), then the sum of both photos.
// - white_c0_avg: the mean of 3 stored C0 values. fresh_white_c0_avg and run_white_c0_avg are copies of
//   it, and ratio = max / min of these two. These three occur only for a run left out because of its
//   white, which no case has: they would be E, but they are not verified here.
// - session_median, run_white_c0, max_abs_diff, max_rel_diff and session_white_c0_reference (medians and
//   differences of stored C0 values).
// - Parameter means of the "mean" case (from stored values), and its validation values: the mean or
//   minimum of the validation values stored in the runs. best_run_mean_delta_e: such a minimum, always.
// Exceptions, only for complete runs, because the inputs may already differ within N: C0 before it is
// rounded and the anchor get linear samples (power function) and have float64_math_functions there. Means
// and minimums of validation values are still E for the port's own run values, and they must also have
// the limits below when compared with the reference. Values calculated from stored C0 (6 decimals, E)
// have no exception.
// Samples of 8-bit values up to 10 are value / 255 / 12.92 (no power function), so they are E. A dE is
// exactly 0 if both uint8 colors are equal: if a reference mean or maximum is 0, the port's must be 0.
//
// ---------------------------------------------------------------------------------------------- N
// Only values that the original does not round. Whatever they decide is E, so a value within its limit
// that changes a decision, an order, a stored or displayed rounded value or a color still fails. Line
// numbers: MC material_calibration.py, MR material_runs.py in upstream/core/single_stage/; P
// GradientCardExtractPanel.tsx and L MaterialLibraryPanel.tsx in upstream/frontend/src/components/.
// 1. Linear samples (stepN.*_samples, white_linear, black_linear): float64_math_functions (power). The
//    median adds only basic operations. They decide: C0, the start values, E and k; the white warning
//    (> 0.95, MC:438) and its text (3 decimals, MC:441); flat (signal < 0.015, MC:642) and signal
//    strengths (6 decimals); the anchor; every later combined fit and cross-validation, which read the
//    saved samples; and the preview colors of shared materials (uint8, measured_gradient_preview()).
// 2. C0 and the anchor: E, except for the complete runs above. C0 decides stored C0 (6 decimals), the
//    uint8 zero colors and the predictions. Stored C0 decides the flags > 0.95 and < 0.60 (MR:564, 572),
//    the ratio > 1.5 (MR:1125) and the session check (MR:968). The anchor is the first sort key (MC:809)
//    and anchor_penalty (6 decimals).
// 3. E and k of _fit_component() ("fitN.out"): least_squares_parameters. They decide stored E and k and
//    estimated_k (6 decimals), estimated_rgb and the predicted uint8 colors, and so mean and maximum dE;
//    all RMSE values; and, without rounding, cross-validation. Stored E and k also go into parameter
//    means and later recipes and color predictions, which are not verified.
// 4. mean_delta_e and max_delta_e (validation, score[1] and score[3]): opencv_float_lab (1e-4), applied
//    directly. This is not the largest dE change that Lab changes of 1e-4 can cause (that would be
//    larger), but a stricter limit. The mean decides the warning > 3 (MC:435), the second sort key, the
//    gap (from 4 decimals, MC:690-698) and reliable >= 0.3, the flag > 3 that can leave a run out
//    (MR:610-614), and best_run_mean_delta_e. The maximum is the fourth sort key and has 4 decimals in
//    top_candidates. Pages show 3 decimals (P, both) and 2 decimals (L:516 and L:766, mean).
// 5. RMSE values: the rmse of _fit_component(), channel_rmse (the same values), rmse_linear and score[2]
//    (the same value), those of combined fits, and cross_val_rmse.
//    - Stage, calculated alone from the saved samples and the saved, unrounded E, k and C0:
//      float64_math_functions (exp). No error of the fit may be included here.
//    - With the port's own fit, and for the means of the "mean" case, port value a and reference b:
//      both must be finite. Equal infinities or NaNs do not pass. If b is 0, a must be 0. If b * b
//      underflows to 0, a must equal b. Otherwise abs(a * a - b * b) <= 1e-6 * (b * b), which limits
//      increases and decreases. This is the limit of iterative_fit for the cost, transferred to RMSE:
//      for one fit rmse^2 = 2 * cost / number of residuals. rmse_linear, cross_val_rmse and means are not
//      the objective of one fit; main decided on the same limit for them before any web run. It is
//      stricter than the first version, which applied 1e-6 to the RMSE values themselves.
//    They decide: rmse_linear is the third sort key and can break ties between orientations
//    (MC:809), and has 6 decimals in top_candidates. cross_val_rmse decides the order and which
//    historical runs are kept (MR:1156-1158). Equal values keep the earlier run. channel_rmse is only
//    saved, returned and shown. Pages show 4 decimals (P:736-742 and P, rmse_linear; L:774).
// Displayed values are E for the module that ports the page. They are not in the references.
//
// VARIES: times and URLs must exist in the same form. Ids made by a run are written as
// "<varies:profile:1>" or "<varies:session:1>", numbered in the order in which they first appear in the
// case. Equal names must be equal ids and different names different ids, also between requests,
// responses and saved files. Fixed ids ("profile_0" in imported archives, "missing" in a request) and
// fixed times are E. Relations between times are not verified.
//
// POINTERS are only names inside the references: fit_calls, cross_validation_fits and refit are numbers
// of "fitN" arrays, where equal inputs have one number. samples_sha256 shows which orientations have
// equal samples. That must be the same in the port, but the hash itself depends on values with N.
//
// REPORTED, without a limit: the order of the combinations after the fifth in "sorted". Each combination
// still has the limits above for its values. Nothing reads this order: all_results is a local list of
// extract_stage_a_material_from_gradient_cards() (MC:778-822). After the sort (MC:809) it is read only
// as all_results[0] (MC:810), in _build_orientation_ranking(), which reads sorted_results[:5] (MC:682)
// and nothing else, and as len(all_results) (MC:822). It is not returned, stored, logged or written.
// Response, server session (api/routers/single_stage.py:1287-1290), params file and saved files get the
// first result and the five candidates only. The page reads top_candidates[0] (P:748) and the gap.
//
// Cases: normal_auto (auto orientation), history (manual orientation, first save, combined fits, a run
// left out for its mean dE, then cross-validation with clearly different scores), k60, uniform (two
// uniform photos), mean (an imported run without samples), none_selected (even the new run is excluded),
// close_scores (the scores of two runs are equal in exact arithmetic and in the reference, so the earlier
// run is kept), import_merge (same_thickness and transparent imported unchanged) and errors.
// The generator asserts that the identity samples of all photos, except those of uniform and those with
// a white of 0.7, are exactly the saved cases of the stability check as R, G and B.
//
// Where the references come from. Python runs only through tools/oracle/run.sh (sandboxed, no network
// except loopback, unchanged upstream ec3df716). Error texts and saved files are those of the original
// server. All photos, kits and archives are made by the generator. Each server has a new, empty data
// directory and no user data. run.sh server sets 127.0.0.1 as the address. The driver fails if the
// server's own process still exists after it was stopped. It does not look for child processes.
//
// LAPACK (tests/fixtures/numerics/lapack.json, made by tools/oracle/probe_lapack.py): SciPy 1.18.1 calls
// gesdd for this SVD. Its build information names Accelerate, and its SVD module contains the names
// Accelerate.framework and dgesdd$NEWLAPACK. Which library was loaded at run time was not checked.
// Accelerate is closed source and is neither disassembled nor copied. A port of the public LAPACK
// sources therefore cannot guarantee identical results. That excuses no difference.
//
// Not covered: real photos and kits, RAW/HEIC/JPEG and EXIF, restored (ColorChecker) photos, perspective
// and noise inside a cell, other orientations as the true one, only one manual orientation (8
// combinations), cross-validation scores that are close but different, runs left out because of their
// white (ratio), save_mode "override", brands, sync and catalog installs, other kinds of archives,
// LinAlgError, other platforms, relations between times, displayed values, and recipes or colors made
// with saved materials. Not covered means not verified.
// The cases say nothing about how often real photos are affected.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fitComponent } from '../../../src/core/single_stage/material_calibration.ts';
import { mean } from '../../../src/lib/np_reduce.ts';
import { pyRound } from '../../../src/lib/py_builtins.ts';
import { fixtureJson, fixtureNpz } from '../../lib/fixtures.ts';

// Known differences, accepted by the user (2026-12-02). Limits and references are unchanged. The saved
// fits whose results do not meet the limits above, with the fields that fail. They are skipped as
// "known differences:", which is not a pass. A separate test requires that exactly these fits differ.
// Of 301 saved fits, 104 differ: E or k beyond least_squares_parameters (largest: E by 0.003424, k by
// 2.58e-4) and in 25 fits also the stored 6-decimal E or k. C0 and rmse meet their limits.
// Cause: the last bits of exp and log differ from the macOS math library, and the original SVD is Apple's
// closed-source Accelerate. Effect: chosen parameters differ in the 6th decimal (k60, uniform,
// none_selected, import_merge); fits that are not chosen differ in E by up to 0.0034. Predicted uint8
// colors, orientation choice, order and RMSE do not change; "known differences: effect" checks this.
const KNOWN_DIFFERENCES: Record<string, string> = {
  "normal_auto fit5": "k",
  "normal_auto fit8": "E, k",
  "normal_auto fit10": "E, k",
  "normal_auto fit14": "E, k",
  "normal_auto fit16": "E, k",
  "normal_auto fit20": "k, stored k",
  "normal_auto fit27": "E, k",
  "normal_auto fit28": "k",
  "normal_auto fit29": "E, k",
  "normal_auto fit30": "k",
  "normal_auto fit36": "k",
  "normal_auto fit37": "k",
  "normal_auto fit38": "k",
  "normal_auto fit39": "k",
  "normal_auto fit45": "k",
  "normal_auto fit53": "k",
  "normal_auto fit58": "k",
  "normal_auto fit61": "k",
  "normal_auto fit62": "k",
  "normal_auto fit64": "k",
  "normal_auto fit67": "E, k",
  "normal_auto fit70": "k",
  "normal_auto fit77": "k",
  "normal_auto fit79": "k",
  "normal_auto fit81": "k",
  "normal_auto fit82": "k",
  "normal_auto fit86": "k",
  "normal_auto fit91": "k",
  "normal_auto fit92": "k",
  "normal_auto fit93": "k",
  "normal_auto fit99": "E, k",
  "normal_auto fit101": "E, k",
  "normal_auto fit105": "E, k",
  "normal_auto fit107": "k",
  "normal_auto fit108": "k",
  "normal_auto fit109": "k",
  "normal_auto fit114": "k",
  "normal_auto fit116": "k",
  "normal_auto fit130": "E, stored E",
  "normal_auto fit134": "E, k",
  "normal_auto fit136": "k",
  "normal_auto fit139": "k",
  "normal_auto fit140": "k",
  "normal_auto fit150": "E, k",
  "normal_auto fit152": "E, k, stored k",
  "normal_auto fit154": "E, k",
  "normal_auto fit164": "k",
  "normal_auto fit165": "E, k",
  "normal_auto fit169": "k",
  "normal_auto fit175": "k",
  "normal_auto fit178": "k",
  "normal_auto fit179": "k",
  "normal_auto fit182": "k",
  "normal_auto fit187": "E, k",
  "normal_auto fit190": "k",
  "k60 fit0": "k, stored k",
  "k60 fit1": "k, stored k",
  "k60 fit2": "k, stored k",
  "k60 fit3": "k, stored k",
  "k60 fit4": "k, stored k",
  "k60 fit8": "k, stored k",
  "k60 fit9": "k",
  "k60 fit10": "k",
  "k60 fit11": "k",
  "k60 fit14": "k",
  "k60 fit15": "k",
  "k60 fit16": "k, stored k",
  "k60 fit17": "E, k",
  "k60 fit19": "k",
  "k60 fit21": "k",
  "k60 fit23": "E, k, stored k",
  "k60 fit24": "k, stored k",
  "k60 fit25": "k",
  "k60 fit26": "k",
  "k60 fit31": "k",
  "k60 fit32": "k, stored k",
  "k60 fit35": "k",
  "k60 fit36": "E, k, stored k",
  "k60 fit37": "k",
  "k60 fit38": "k",
  "k60 fit40": "k, stored k",
  "k60 fit41": "k",
  "k60 fit43": "k",
  "k60 fit45": "k",
  "k60 fit46": "k, stored k",
  "k60 fit47": "k",
  "k60 fit48": "k, stored k",
  "k60 fit49": "k, stored k",
  "k60 fit51": "k",
  "k60 fit52": "k",
  "k60 fit53": "k",
  "k60 fit55": "k",
  "k60 fit56": "k, stored k",
  "k60 fit57": "k",
  "k60 fit58": "E, k",
  "k60 fit59": "k",
  "k60 fit60": "k",
  "k60 fit61": "k",
  "uniform fit0": "E, stored E",
  "none_selected fit3": "E, stored E",
  "import_merge fit0": "E, stored E",
  "import_merge fit2": "E, k, stored E",
  "import_merge fit3": "E, stored E",
  "import_merge fit4": "E, stored E",
};

const CASES = ['normal_auto', 'history', 'k60', 'uniform', 'mean', 'none_selected', 'close_scores', 'import_merge', 'errors'];

const N: Record<string, RegExp> = {
  samples: /\.(fit_samples|samples)\.(white|black)_linear$/,
  // [anchor (E for a stage), mean dE, rmse_linear, max dE]
  score: /\.trace\.sorted\.score$/,
  // E when calculated from the port's own run values: best_run_mean_delta_e, and all of the "mean" case
  delta_e: /\.(overall_validation|validation\.overall)\.(best_run_mean|mean|max)_delta_e$/,
  rmse: /\.((overall_validation|validation\.overall)\.(rmse_linear|channel_rmse)|cross_val_rmse)$/,
};
const VARIES = ['aggregated_at', 'captured_at', 'created_at', 'generated_at', 'updated_at', 'material_profile_id',
  'session_id', 'black_warp_preview_url', 'white_warp_preview_url', 'material_file_url', 'stage_a_params_url'];
const POINTERS = ['cross_validation_fits', 'fit_calls', 'refit', 'samples_sha256'];
// mean_delta_e, max_delta_e and rmse_linear are E in top_candidates, where they are rounded.
const E = `
  C0 E abs_threshold aggregation_method aggregation_selection anchor_penalty archives base_mm bias_flag_count bias_flags
  black black_C0 black_corner_points black_detected_corner_order black_detected_orientation black_image
  black_orientation black_signal_strength black_zero_rgb block_mm brand call channel_count channel_index col color_name
  color_source colors contribution dataset_layout dataset_zip delta_e_gap detail directory_name display_name
  estimated_k estimated_rgb excluded_runs flat fresh_index gap_mm grid_cols grid_rows height image_source
  imported_count index is_fresh jobs k kind layer_height_mm locked_to manual_black_orientation manual_override
  manual_white_orientation margin_mm material_default material_name max_abs_diff max_delta_e max_rel_diff
  max_step_layers mean_delta_e median message method orientation orientation_reliable param_type
  per_substrate_sample_count pixel_mm reason rel_threshold required_labels rmse_linear row run_white_c0 sample_boxes
  sample_count save_mode schema_version selected_indices selected_run_count selection selection_strategy
  server_files session_median session_white_c0_reference shared_model_filename shrink_xy_mm signal_strength source
  stage_a_params_file status step_layers structural_flag_count structural_flags substrate_count
  substrate_display_name substrate_id substrate_idx substrates target_directory_name thickness_layers thickness_mm
  verification_count warnings warp_height_px warp_sha256 warp_width_px white white_C0 white_c0_avg
  white_corner_points white_detected_corner_order white_detected_orientation white_image white_orientation
  white_signal_strength white_zero_rgb width window_hours workflow x y
`.trim().split(/\s+/);

/** Calls leaf(path, name) for every value. Array indices and names of saved files are left out. */
function walk(value: any, shared: any, path: string, name: string, leaf: (path: string, name: string) => void): void {
  if (value !== null && typeof value === 'object') {
    if ('$shared' in value) return walk(shared[value.$shared], shared, path, name, leaf);
    const entries = Array.isArray(value) ? value.map((v) => ['', v]) : Object.entries(value);
    if (entries.length) {
      for (const [key, v] of entries as [string, any][]) {
        const step = key && !key.endsWith('.json');
        walk(v, shared, step ? `${path}.${key}` : path, step ? key : name, leaf);
      }
      return;
    }
  }
  leaf(path, name);
}

describe('gradient card references', () => {
  it('have exactly one class for every field', () => {
    const used = new Set<string>();
    const problems = new Set<string>();
    for (const name of CASES) {
      const { steps, shared } = fixtureJson(`gradient_fit/${name}.json`);
      for (const step of steps) {
        walk(step, shared, '', '', (path, field) => {
          const classes = Object.keys(N).filter((key) => N[key].test(path));
          if (VARIES.includes(field)) classes.push(`VARIES ${field}`);
          if (POINTERS.includes(field)) classes.push(`POINTERS ${field}`);
          if (!classes.length && E.includes(field)) classes.push(`E ${field}`);
          if (classes.length !== 1) problems.add(`${path}: ${classes.join(', ') || 'no class'}`);
          classes.forEach((c) => used.add(c));
        });
      }
    }
    expect([...problems]).toEqual([]);
    // No class and no name is left over
    const all = [...Object.keys(N), ...VARIES.map((f) => `VARIES ${f}`), ...POINTERS.map((f) => `POINTERS ${f}`), ...E.map((f) => `E ${f}`)];
    expect(all.filter((c) => !used.has(c))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------- fitComponent
// The limits of the header, for the saved "fitN" inputs: C0 E; E and k least_squares_parameters; the
// stored 6-decimal E, k and C0 E; rmse of the port's own fit with the limit for squares, and rmse alone
// from the saved E, k and C0 float64_math_functions.
const same = (a: number, b: number) => a === b || (Number.isNaN(a) && Number.isNaN(b));
const within = (abs: number, rel: number) => (a: number, b: number) =>
  same(a, b) || Math.abs(a - b) <= abs || (Number.isFinite(b) && Math.abs(a - b) <= rel * Math.abs(b));
const math = within(1e-12, 1e-12); // float64_math_functions
const parameters = within(1e-10, 1e-8); // least_squares_parameters
const rmseLimit = (a: number, b: number) => {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return b * b === 0 ? a === b : Math.abs(a * a - b * b) <= 1e-6 * (b * b);
};

/** The rmse of _fit_component() for given E, k and C0 */
function rmseOf(t: Float64Array, white: Float64Array, black: Float64Array, [e, k, c0w, c0b]: number[]): number {
  const n = t.length;
  const squares = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) {
    const decay = Math.exp(-k * t[i]);
    squares[i] = (e + (c0w - e) * decay - white[i]) ** 2;
    squares[n + i] = (e + (c0b - e) * decay - black[i]) ** 2;
  }
  return Math.sqrt(mean(squares));
}

/** The port's results by "<case> fitN" */
const webFits = new Map<string, number[]>();

/** Every difference of one saved fit; an empty list means that the fit meets the rules. */
function compareFit(name: string, input: Float64Array, out: Float64Array): string[] {
  const n = input.length / 3;
  const [t, white, black] = [0, 1, 2].map((r) => input.slice(r * n, (r + 1) * n));
  const failures: string[] = [];
  let result: number[];
  try {
    result = fitComponent(t, white, black);
    webFits.set(name, result);
  } catch (error) {
    return [`throws ${error}`];
  }
  const names = ['E', 'k', 'C0_white', 'C0_black'];
  [0, 1].forEach((i) => {
    if (!parameters(result[i], out[i])) failures.push(`${names[i]}: ${result[i]} instead of ${out[i]}`);
  });
  [2, 3].forEach((i) => {
    if (!same(result[i], out[i])) failures.push(`${names[i]}: ${result[i]} instead of ${out[i]}`);
  });
  [0, 1, 2, 3].forEach((i) => {
    const [a, b] = [pyRound(result[i], 6), pyRound(out[i], 6)];
    if (!same(a, b)) failures.push(`stored ${names[i]}: ${a} instead of ${b}`);
  });
  if (!rmseLimit(result[4], out[4])) failures.push(`rmse: ${result[4]} instead of ${out[4]}`);
  const alone = rmseOf(t, white, black, [...out]);
  if (!math(alone, out[4])) failures.push(`rmse of the saved values: ${alone} instead of ${out[4]}`);
  return failures;
}

const fits: [string, string[]][] = CASES.flatMap((name) => {
  const arrays = fixtureNpz(`gradient_fit/${name}.npz`);
  return Object.keys(arrays)
    .filter((key) => /^fit\d+\.in$/.test(key))
    .map((key) => {
      const fit = key.slice(0, -3);
      return [`${name} ${fit}`, compareFit(`${name} ${fit}`, arrays[key].data, arrays[`${fit}.out`].data)] as [string, string[]];
    });
});
const report = Object.fromEntries(fits.filter(([, f]) => f.length));
afterAll(() => {
  const path = process.env.GRADIENT_FIT_REPORT;
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ fits: fits.length, differing: report }, null, 1), { flag: 'wx' });
});

describe('fitComponent', () => {
  it('has saved fits', () => expect(fits.length).toBeGreaterThan(0));
  it.each(fits.filter(([name]) => !(name in KNOWN_DIFFERENCES)))('%s', (_, failures) => expect(failures).toEqual([]));
  it.skip.each(Object.entries(KNOWN_DIFFERENCES))('known differences: %s (%s)', () => {});
  it('the fits that differ are exactly the known differences', () => {
    expect(Object.keys(report).sort()).toEqual(Object.keys(KNOWN_DIFFERENCES).sort());
  });
});

// ---------------------------------------------------------------------------------------------- effect
// Added with the known differences (main's decision after the user accepted them). The workflow is not
// ported here, so this replaces only the fit results: each value below is calculated twice with the same
// JS code, once with the saved fits of the original ("fitN.out") and once with fitComponent(). Both must
// give the same predicted uint8 colors (both photos, all thicknesses and channels) for every combination
// of every extraction, the same rmse_linear in 6 decimals and within the limit for squares, the same order
// of all combinations (saved keys 0, 1 and 3 with the recalculated rmse_linear as key 2) and the saved
// first choice; and for cross-validation the same scores within the limit for squares and the same order
// with ties. The differences of E and k must stay within the largest ones seen (E 0.003424, k 2.58e-4).
const LARGEST = { e: 0.00343, k: 2.6e-4 };

/** _linear_to_srgb_uint8() of one value; np.round rounds half to even. */
function srgb8(v: number): number {
  const c = Math.min(Math.max(v, 0), 1);
  const s = (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055) * 255;
  let r = Math.round(s);
  if (Math.abs(s % 1) === 0.5) r = 2 * Math.round(s / 2);
  return Math.min(Math.max(r, 0), 255);
}

describe('known differences: effect', () => {
  it('E and k differ by no more than the largest differences seen', () => {
    const beyond: string[] = [];
    for (const name of CASES) {
      const arrays = fixtureNpz(`gradient_fit/${name}.npz`);
      for (const key of Object.keys(arrays).filter((k) => /^fit\d+\.out$/.test(k))) {
        const fit = `${name} ${key.slice(0, -4)}`;
        const [a, b] = [webFits.get(fit)!, arrays[key].data as Float64Array];
        if (!(Math.abs(a[0] - b[0]) <= LARGEST.e) || !(Math.abs(a[1] - b[1]) <= LARGEST.k)) beyond.push(fit);
      }
    }
    expect(beyond).toEqual([]);
  });

  it.each(CASES)('%s: colors, rmse, orientation, order and cross-validation do not change', (name) => {
    const j = fixtureJson(`gradient_fit/${name}.json`);
    const z = fixtureNpz(`gradient_fit/${name}.npz`);
    const deref = (v: any) => (v && typeof v === 'object' && '$shared' in v ? j.shared[v.$shared] : v);
    const port = (f: number) => webFits.get(`${name} fit${f}`)!;
    const saved = (f: number) => [...(z[`fit${f}.out`].data as Float64Array)];
    const input = (f: number) => z[`fit${f}.in`].data as Float64Array;
    const problems: string[] = [];
    j.steps.forEach((step: any, s: number) => {
      const tr = deref(step.trace);
      const cv: number[] | undefined = tr?.cross_validation_fits;
      if (cv?.length) {
        const runs = Array.from({ length: cv.length / 3 }, (_, r) => cv.slice(3 * r, 3 * r + 3));
        const score = (r: number, params: (f: number) => number[]) => {
          const squares: number[] = [];
          runs.forEach((fits, o) => {
            if (o === r) return;
            const t = input(fits[0]);
            const n = t.length / 3;
            for (const sub of [0, 1]) for (let i = 0; i < n; i++) for (let ch = 0; ch < 3; ch++) {
              const [e, k, c0w, c0b] = params(runs[r][ch]);
              const p = e + ((sub ? c0b : c0w) - e) * Math.exp(-(t[i] * k));
              squares.push((p - input(fits[ch])[(1 + sub) * n + i]) ** 2);
            }
          });
          return Math.sqrt(mean(Float64Array.from(squares)));
        };
        const [a, b] = [runs.map((_, r) => score(r, port)), runs.map((_, r) => score(r, saved))];
        a.forEach((v, r) => {
          if (!rmseLimit(v, b[r])) problems.push(`step ${s} cross-validation run ${r}: ${v} instead of ${b[r]}`);
        });
        const order = (x: number[]) => x.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0] || p[1] - q[1]).map((p) => p[1]).join();
        if (order(a) !== order(b)) problems.push(`step ${s} cross-validation order`);
        const ties = (x: number[]) => x.map((v, i) => x.indexOf(v) === i).join();
        if (ties(a) !== ties(b)) problems.push(`step ${s} cross-validation ties`);
      }
      if (!tr?.fit_calls) return;
      const calls: number[][] = deref(tr.fit_calls);
      const sorted: any[] = deref(tr.sorted);
      const cand = deref(tr.candidates);
      const whites = deref(cand.white).map((c: any) => c.orientation);
      const blacks = deref(cand.black).map((c: any) => c.orientation);
      const keyOf = (i: number) => (calls.length === 1 ? `${sorted[0].white}/${sorted[0].black}`
        : `${whites[Math.floor(i / blacks.length)]}/${blacks[i % blacks.length]}`);
      const rmse = { port: new Map<string, number>(), saved: new Map<string, number>() };
      calls.forEach((fits, i) => {
        const n = input(fits[0]).length / 3;
        const predict = (params: number[][]) => {
          const colors: number[] = [];
          const squares: number[] = [];
          for (const sub of [0, 1]) for (let r = 0; r < n; r++) for (let ch = 0; ch < 3; ch++) {
            const [e, k, c0w, c0b] = params[ch];
            const p = e + ((sub ? c0b : c0w) - e) * Math.exp(-(input(fits[ch])[r] * k));
            colors.push(srgb8(p));
            squares.push((p - input(fits[ch])[(1 + sub) * n + r]) ** 2);
          }
          return { colors: colors.join(), rmse: Math.sqrt(mean(Float64Array.from(squares))) };
        };
        const [a, b] = [predict(fits.map(port)), predict(fits.map(saved))];
        const at = `step ${s} ${keyOf(i)}`;
        if (a.colors !== b.colors) problems.push(`${at}: uint8 colors`);
        if (!rmseLimit(a.rmse, b.rmse) || pyRound(a.rmse, 6) !== pyRound(b.rmse, 6)) problems.push(`${at}: rmse_linear ${a.rmse} instead of ${b.rmse}`);
        rmse.port.set(keyOf(i), a.rmse);
        rmse.saved.set(keyOf(i), b.rmse);
      });
      const order = (side: 'port' | 'saved') => sorted
        .map((r, i) => ({ r, i, rm: rmse[side].get(`${r.white}/${r.black}`)! }))
        .sort((x, y) => x.r.score[0] - y.r.score[0] || x.r.score[1] - y.r.score[1] || x.rm - y.rm
          || x.r.score[3] - y.r.score[3] || x.i - y.i)
        .map((x) => `${x.r.white}/${x.r.black}`).join();
      if (order('port') !== order('saved')) problems.push(`step ${s}: order of the combinations`);
      if (order('port').split(',')[0] !== `${sorted[0].white}/${sorted[0].black}`) problems.push(`step ${s}: chosen orientation`);
    });
    expect(problems).toEqual([]);
  });
});
