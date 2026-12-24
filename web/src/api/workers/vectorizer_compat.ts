// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/vectorizer_compat.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Translates Lumina's legacy vectorizer settings into the native V3 contract. Not needed here: the branches for
// a vectorizer 0.2 binding.
import { ValueError, registerError } from "../../engine/errors";
import type { VectorizerConfig } from "../../wasm/vectorizer";
import { VectorizeParams, type VectorizeRequest, VectorizeV3Params } from "../schemas/vectorizer";

/** Settings cannot be applied by the installed vectorizer binding. */
export class UnsupportedVectorizerOptions extends ValueError {}
registerError("UnsupportedVectorizerOptions", UnsupportedVectorizerOptions);

type Options = Partial<VectorizerConfig>;

/** `build_vectorizer_config`: the options that differ from `VectorizerConfig()`, and notices about old options. */
export function buildVectorizerOptions(params: Partial<VectorizeRequest>): { options: Options; warnings: string[] } {
  const native = Object.fromEntries(
    Object.keys(VectorizeV3Params.fields)
      .map((name) => [name, params[name as keyof VectorizeV3Params]])
      .filter(([, value]) => value !== undefined && value !== null),
  ) as Options;

  // Older clients send every V2 field. Only overrides should steer V3 or trigger unsupported-option errors,
  // leaving automatic tuning intact.
  const defaults = VectorizeParams.create({});
  const current = { ...defaults };
  const changed = new Set<string>();
  for (const name of Object.keys(defaults) as (keyof VectorizeParams)[]) {
    const value = params[name];
    if (value === undefined || value === defaults[name]) continue;
    Object.assign(current, { [name]: value });
    changed.add(name);
  }
  const options: Options = { method: "abutting", seam_strategy: "none", detect_gradients: false };
  const warnings: string[] = [];

  const colors = current.num_colors;
  const hasMaxColors = native.max_colors !== undefined;
  if (colors && !hasMaxColors) {
    options.max_colors = Math.max(2, colors);
    if (colors === 1) warnings.push("num_colors=1 was raised to the V3 minimum of 2.");
  }
  if (colors || hasMaxColors) options.palette = "limited";

  // In V2, smoothness/contour_simplify decimate contours and detail_level/curve_fit_error change curve
  // precision. Map these to V3 fit tightness.
  const { smoothness, detail_level: detail, curve_fit_error: fitError, contour_simplify: simplification } = current;
  if (
    smoothness !== defaults.smoothness || detail >= 0 || fitError !== defaults.curve_fit_error ||
    simplification !== defaults.contour_simplify
  ) {
    let fidelity = 60 + 80 * (0.5 - smoothness);
    if (detail >= 0) fidelity += 80 * (detail - 0.5);
    fidelity += 20 * (defaults.curve_fit_error - fitError);
    fidelity += 40 * (defaults.contour_simplify - simplification);
    options.path_fidelity = Math.max(0, Math.min(100, fidelity));
  }

  if (changed.has("min_region_area")) options.noise_min_area = current.min_region_area;
  // A square at this long-edge cap fits the former pixel budget.
  if (changed.has("max_working_pixels")) options.max_working_dim = Math.floor(Math.sqrt(current.max_working_pixels));
  for (const name of [
    "num_colors", "smoothness", "detail_level", "curve_fit_error", "contour_simplify", "min_region_area",
    "max_working_pixels",
  ]) changed.delete(name);
  if (changed.size > 0) {
    throw new UnsupportedVectorizerOptions(
      `v0.3 不支持这些 v0.2 参数 / Unsupported v0.2 options in v0.3 (${[...changed].sort().join(", ")}). ` +
      "请将它们恢复默认值，或改用 v0.3 参数。 / " +
      "Reset these options to their defaults or use v0.3 options.",
    );
  }
  return { options: { ...options, ...native }, warnings };
}
