// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/calibration_core.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only what other modules import: parse_colorchecker_desc, srgb_to_linear, linear_to_srgb and the exposure anchor
// constants. The profile fitting, grid search and ΔE refinement are not ported (no product caller).
//
// srgb_to_linear and linear_to_srgb work in float32 (np.asarray(rgb, dtype=np.float32)); the Python float constants
// are cast to float32 too (NEP 50), and `**` / np.power are float32 powf.

const f = Math.fround;
const T_LINEAR = f(0.04045);
const T_SRGB = f(0.0031308);
const K_1292 = f(12.92);
const K_0055 = f(0.055);
const K_1055 = f(1.055);
const K_24 = f(2.4);
const K_INV24 = f(1.0 / 2.4);

export const EXPOSURE_ANCHOR_PATCH_INDEX = 22;
export const EXPOSURE_ANCHOR_TARGET_SRGB = 118;

/** parse_colorchecker_desc, on the text of the file. */
export function parseColorcheckerDesc(text: string): Record<string, Record<string, number[]>> {
  const result: Record<string, Record<string, number[]>> = {};
  let currentLabel: string | null = null;
  for (const rawLine of text.trim().split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentLabel = null;
      continue;
    }
    if (/^[0-9]/.test(line) && line.includes(". ")) {
      currentLabel = line.slice(line.indexOf(". ") + 2).replace(/:+$/, "");
      result[currentLabel] = {};
      continue;
    }
    if (currentLabel !== null && currentLabel && line.includes(":")) {
      const key = line.slice(0, line.indexOf(":"));
      const values = line.slice(line.indexOf(":") + 1).trim().replace(/^[[\]]+|[[\]]+$/g, "");
      result[currentLabel]![key] = values.split(",").filter((v) => v.trim()).map((v) => Number(v.trim()));
    }
  }
  return result;
}

/** srgb_to_linear of one float32 value. */
export function srgbToLinear32Value(value: number): number {
  const x = f(value);
  if (x <= T_LINEAR) return f(x / K_1292);
  return f(Math.pow(f(f(Math.max(x, 0) + K_0055) / K_1055), K_24));
}

/** linear_to_srgb of one float32 value. */
export function linearToSrgb32Value(value: number): number {
  const x = f(value);
  if (x <= T_SRGB) return f(x * K_1292);
  return f(f(K_1055 * f(Math.pow(Math.max(x, 0), K_INV24))) - K_0055);
}

/** srgb_to_linear: float32 in and out. */
export function srgbToLinear(rgb: ArrayLike<number>): Float32Array {
  return Float32Array.from(rgb, srgbToLinear32Value);
}

/** linear_to_srgb: float32 in and out. */
export function linearToSrgb(rgb: ArrayLike<number>): Float32Array {
  return Float32Array.from(rgb, linearToSrgb32Value);
}
