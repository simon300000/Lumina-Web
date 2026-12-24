// SPDX-License-Identifier: AGPL-3.0-only
// The cases and the classes of the fields of tests/fixtures/numerics/gradient_fit/. The rules for each class
// are in the header of gradient_fit.test.ts; this file only holds the lists, so that other tests use the same.
/* eslint-disable @typescript-eslint/no-explicit-any */

export const CASES = ['normal_auto', 'history', 'k60', 'uniform', 'mean', 'none_selected', 'close_scores', 'import_merge', 'errors'];

export const N: Record<string, RegExp> = {
  samples: /\.(fit_samples|samples)\.(white|black)_linear$/,
  // [anchor (E for a stage), mean dE, rmse_linear, max dE]
  score: /\.trace\.sorted\.score$/,
  // E when calculated from the port's own run values: best_run_mean_delta_e, and all of the "mean" case
  delta_e: /\.(overall_validation|validation\.overall)\.(best_run_mean|mean|max)_delta_e$/,
  rmse: /\.((overall_validation|validation\.overall)\.(rmse_linear|channel_rmse)|cross_val_rmse)$/,
};
export const VARIES = ['aggregated_at', 'captured_at', 'created_at', 'generated_at', 'updated_at', 'material_profile_id',
  'session_id', 'black_warp_preview_url', 'white_warp_preview_url', 'material_file_url', 'stage_a_params_url'];
export const POINTERS = ['cross_validation_fits', 'fit_calls', 'refit', 'samples_sha256'];
// mean_delta_e, max_delta_e and rmse_linear are E in top_candidates, where they are rounded.
export const E = `
  C0 E abs_threshold aggregation_method aggregation_selection anchor_penalty archives base_mm bias_flag_count bias_flags
  black black_C0 black_corner_points black_detected_corner_order black_detected_orientation black_image
  black_orientation black_signal_strength black_zero_rgb block_mm brand call channel_count channel_index code col color_name
  color_source colors contribution dataset_layout dataset_zip delta_e_gap detail directory_name display_name
  estimated_k estimated_rgb excluded_runs flat fresh_index gap_mm grid_cols grid_rows height image_source
  imported_count index is_fresh jobs k kind layer_height_mm locked_to manual_black_orientation manual_override
  manual_white_orientation margin_mm material_default material_name max_abs_diff max_delta_e max_rel_diff
  max_step_layers mean_delta_e median message method orientation orientation_reliable param_type
  per_substrate_sample_count pixel_mm reason recoverable rel_threshold required_labels rmse_linear row run_white_c0 sample_boxes
  sample_count save_mode schema_version selected_indices selected_run_count selection selection_strategy
  server_files session_median session_white_c0_reference shared_model_filename shrink_xy_mm signal_strength source
  stage stage_a_params_file status step_layers structural_flag_count structural_flags substrate_count
  substrate_display_name substrate_id substrate_idx substrates target_directory_name thickness_layers thickness_mm
  verification_count warnings warp_height_px warp_sha256 warp_width_px white white_C0 white_c0_avg
  white_corner_points white_detected_corner_order white_detected_orientation white_image white_orientation
  white_signal_strength white_zero_rgb width window_hours workflow x y
`.trim().split(/\s+/);

/** Calls leaf(path, name) for every value. Array indices and names of saved files are left out. */
export function walk(value: any, shared: any, path: string, name: string, leaf: (path: string, name: string) => void): void {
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

/** The classes of one field, as the check in gradient_fit.test.ts finds them. */
export function classesOf(path: string, field: string): string[] {
  const classes = Object.keys(N).filter((key) => N[key]!.test(path));
  if (VARIES.includes(field)) classes.push(`VARIES ${field}`);
  if (POINTERS.includes(field)) classes.push(`POINTERS ${field}`);
  if (!classes.length && E.includes(field)) classes.push(`E ${field}`);
  return classes;
}
