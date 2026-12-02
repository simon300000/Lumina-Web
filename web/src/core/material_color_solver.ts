// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_color_solver.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Material colour solver: the Beer-Lambert model of printed layers. This file has the basic part: the constants,
// MaterialParams, the sRGB/linear conversions, rgb_to_lab, the forward models, predict_material_recipe_srgb,
// find_white_material_index and forward_batch_model.
//
// Not ported yet (they come next, in this file): the beam search and MITM solvers (solve_image_colors,
// solve_image_colors_optimal), map_pixels_to_materials, suggest_colors_for_target and
// ensure_not_worse_than_smaller_N.
//
// Arrays: a NumPy (..., 3) array is a flat array of its values in C order. Vectors of three values are Float64Array
// (linear RGB, k) or Uint8Array (sRGB). Math.pow and Math.exp are used where NumPy calls libm's pow and exp; they can
// differ in the last bit (see web/test/material_solver_basics.test.ts).
import { IndexError, ValueError } from "../engine/errors";
import { rintToUint8 } from "../lib/np_round";
import { COLOR_RGB2Lab, type OpenCV } from "../wasm/opencv";

// ---- constants ----

export const ALLOWED_LAYER_HEIGHTS_MM: readonly number[] = [0.04, 0.08, 0.1];
export const DEFAULT_LAYER_HEIGHT_MM = 0.08;
export const DEFAULT_LAYER_COUNT = 5;
export const MIN_LAYER_COUNT = 5;
/** Upper bound for printed colour layers. Deep stacks (> 10) are served by the layer-wise DP of the candidate runtime. */
export const MAX_LAYER_COUNT = 30;
/** Upper bound for the exhaustive meet-in-the-middle helpers, whose cost grows as M ** (N / 2). */
export const MITM_MAX_LAYER_COUNT = 10;
export const DEFAULT_BEAM_WIDTH = 32;
/** `find_white_material_index` accepts a material within this linear-RGB distance of white. */
export const WHITE_MATERIAL_MAX_LINEAR_DISTANCE = 0.35;

// ---- data model ----

/** Loaded Beer-Lambert parameters for one material (a frozen dataclass upstream). */
export interface MaterialParams {
  readonly name: string;
  /** The directory name below `materials/`. */
  readonly directory_name: string;
  /** (3,) equilibrium colour in linear RGB. */
  readonly E: Float64Array;
  /** (3,) absorption coefficient per channel. */
  readonly k: Float64Array;
  /** (3,) zero-thickness colour on a white substrate, in linear RGB. */
  readonly C0_white: Float64Array;
  /** (3,) estimated sRGB colour for previews. */
  readonly estimated_rgb: Uint8Array;
  /** The archive's material type, or null when it has none. */
  readonly material_type: string | null;
}

// ---- sRGB ↔ linear ----

/** `srgb_to_linear()`: sRGB 0–255 values to linear float64 in [0, 1]. */
export function srgbToLinear(values: ArrayLike<number>): Float64Array {
  const out = new Float64Array(values.length);
  for (let i = 0; i < out.length; i++) {
    const c = values[i]! / 255.0;
    out[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  return out;
}

/** `linear_to_srgb_float()`: linear values (clipped to [0, 1]) to sRGB float64 in [0, 1]. */
export function linearToSrgbFloat(values: ArrayLike<number>): Float64Array {
  const out = new Float64Array(values.length);
  for (let i = 0; i < out.length; i++) {
    const v = values[i]!;
    // np.clip keeps NaN.
    const c = v < 0 ? 0 : v > 1 ? 1 : v;
    out[i] = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1.0 / 2.4) - 0.055;
  }
  return out;
}

/** `linear_to_srgb_uint8()`: `clip(round(srgb * 255), 0, 255).astype(uint8)`. */
export function linearToSrgbUint8(values: ArrayLike<number>): Uint8Array {
  const srgb = linearToSrgbFloat(values);
  for (let i = 0; i < srgb.length; i++) srgb[i] *= 255.0;
  return rintToUint8(srgb);
}

/** `rgb_to_lab()`: sRGB uint8 rows (N, 3) to CIE Lab float64 rows, with OpenCV's float32 conversion. */
export function rgbToLab(cv: OpenCV, srgb: ArrayLike<number>): Float64Array {
  const count = srgb.length / 3;
  if (!Number.isInteger(count)) throw new ValueError(`cannot reshape array of size ${srgb.length} into shape (3)`);
  if (count === 0) return new Float64Array(0);
  const input = new Float32Array(srgb.length);
  for (let i = 0; i < input.length; i++) input[i] = Math.fround(Math.fround(srgb[i]!) / 255.0);
  const lab = cv.cvtColor({ data: input, height: count, width: 1, channels: 3 }, COLOR_RGB2Lab).data;
  return Float64Array.from(lab);
}

// ---- Beer-Lambert forward model ----

/** `beer_lambert_layer()`: C(t) = E + (C_prev − E) × exp(−k × t), for (..., 3) colours. */
export function beerLambertLayer(
  cPrev: ArrayLike<number>, E: ArrayLike<number>, k: ArrayLike<number>, thicknessMm: number,
): Float64Array {
  const out = new Float64Array(cPrev.length);
  for (let i = 0; i < out.length; i++) {
    const c = i % 3;
    out[i] = E[c]! + (cPrev[i]! - E[c]!) * Math.exp(-k[c]! * thicknessMm);
  }
  return out;
}

const WHITE: Readonly<Float64Array> = Float64Array.of(1, 1, 1);

/** `forward_model()`: the linear RGB of a recipe (material indices, bottom first) on a substrate (white by default). */
export function forwardModel(
  recipe: ArrayLike<number>, materials: readonly MaterialParams[], layerHeightMm: number,
  substrateLinear: ArrayLike<number> | null = null,
): Float64Array {
  let C = Float64Array.from(substrateLinear ?? WHITE);
  for (let layer = 0; layer < recipe.length; layer++) {
    const material = materialAt(materials, Math.trunc(Number(recipe[layer])));
    C = beerLambertLayer(C, material.E, material.k, layerHeightMm);
  }
  return C;
}

/** `materials[index]` with Python's negative indices and IndexError. */
function materialAt(materials: readonly MaterialParams[], index: number): MaterialParams {
  const material = materials[index < 0 ? materials.length + index : index];
  if (material === undefined) throw new IndexError("list index out of range");
  return material;
}

/** `predict_material_recipe_srgb()`: the rounded sRGB colour of a recipe on a white or black substrate. */
export function predictMaterialRecipeSrgb(
  recipe: ArrayLike<number>, materials: readonly MaterialParams[], layerHeightMm: number, substrate = "white",
): Uint8Array {
  let substrateLinear: Float64Array;
  if (substrate === "white") substrateLinear = Float64Array.of(1, 1, 1);
  else if (substrate === "black") substrateLinear = new Float64Array(3);
  else throw new ValueError(`Unsupported substrate: ${substrate}`);
  // np.asarray(recipe, dtype=np.int32)
  const indices = Int32Array.from(recipe as ArrayLike<number>, (value) => Math.trunc(Number(value)));
  return linearToSrgbUint8(forwardModel(indices, materials, layerHeightMm, substrateLinear));
}

// ---- white material, batch model ----

/**
 * `find_white_material_index()`: the material whose E is closest to linear white, if that distance is at most
 * `maxLinearDistance`; else null. Ties keep the first material.
 */
export function findWhiteMaterialIndex(
  materials: readonly MaterialParams[], { maxLinearDistance = WHITE_MATERIAL_MAX_LINEAR_DISTANCE } = {},
): number | null {
  if (materials.length === 0) return null;
  let bestIndex: number | null = null;
  let bestDistance = Infinity;
  materials.forEach((material, index) => {
    const d0 = material.E[0]! - 1;
    const d1 = material.E[1]! - 1;
    const d2 = material.E[2]! - 1;
    const distance = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  });
  if (bestIndex === null || bestDistance > maxLinearDistance) return null;
  return bestIndex;
}

/** A NumPy integer array: its shape and its values in C order. */
export interface IntArray {
  readonly shape: readonly number[];
  readonly data: ArrayLike<number | bigint>;
}

const shapeText = (shape: readonly number[]) => `(${shape.join(", ")}${shape.length === 1 ? "," : ""})`;

/**
 * `forward_batch_model()`: the linear RGB of each recipe of a (C, N) array (column 0 is the bottom layer).
 * Returns (C, 3) values.
 */
export function forwardBatchModel(
  recipes: IntArray, materials: readonly MaterialParams[], layerHeightMm: number,
  substrateLinear: ArrayLike<number> | null = null,
): Float64Array {
  if (recipes.shape.length !== 2) throw new ValueError(`recipes must be shaped (C, N), got ${shapeText(recipes.shape)}`);
  if (materials.length === 0) throw new ValueError("At least one material must be provided");
  const substrate = Float64Array.from(substrateLinear ?? WHITE);
  if (substrate.length !== 3) throw new ValueError(`cannot reshape array of size ${substrate.length} into shape (3,)`);
  const [count, layers] = recipes.shape as [number, number];
  const out = new Float64Array(count * 3);
  for (let row = 0; row < count; row++) out.set(substrate, row * 3);
  if (count === 0 || layers === 0) return out;

  const attenuation = new Float64Array(materials.length * 3);
  materials.forEach((material, m) => {
    for (let c = 0; c < 3; c++) attenuation[m * 3 + c] = Math.exp(-material.k[c]! * layerHeightMm);
  });
  for (let layer = 0; layer < layers; layer++) {
    for (let row = 0; row < count; row++) {
      const raw = Number(recipes.data[row * layers + layer]);
      const m = raw < 0 ? materials.length + raw : raw;
      const material = materials[m];
      if (material === undefined) {
        throw new IndexError(
          `index ${raw} is out of bounds for axis 0 with size ${materials.length}`);
      }
      for (let c = 0; c < 3; c++) {
        const e = material.E[c]!;
        out[row * 3 + c] = e + (out[row * 3 + c]! - e) * attenuation[m * 3 + c]!;
      }
    }
  }
  return out;
}
