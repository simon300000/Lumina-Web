// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_color_solver.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Material colour solver: the Beer-Lambert model of printed layers. First the basic part (the constants,
// MaterialParams, the sRGB/linear conversions, rgb_to_lab, the forward models, predict_material_recipe_srgb,
// find_white_material_index and forward_batch_model), then the solvers: beam search (solve_image_colors), the MITM
// solver (solve_image_colors_optimal), map_pixels_to_materials, suggest_colors_for_target and
// ensure_not_worse_than_smaller_N. Functions that need OpenCV take it as their first argument.
//
// Arrays: a NumPy (..., 3) array is a flat array of its values in C order. Vectors of three values are Float64Array
// (linear RGB, k) or Uint8Array (sRGB). Math.pow and Math.exp are used where NumPy calls libm's pow and exp; they can
// differ in the last bit (see web/test/material_solver_basics.test.ts).
import { getLogger } from "../api/structured_logging";
import { IndexError, OverflowError, ValueError } from "../engine/errors";
import { mean } from "../lib/np_reduce";
import { rintToUint8 } from "../lib/np_round";
import { argpartition, argsort, argsortStable, searchsorted } from "../lib/np_sort";
import { formatFixed, pyRepr } from "../lib/py_builtins";
import { floatRepr } from "../lib/python_json";
import { COLOR_RGB2Lab, type OpenCV } from "../wasm/opencv";
import { RGB_LOOKUP_BLOCK_PIXELS, packRgb24 } from "./pipeline/processing_ops/color_histogram";

const log = getLogger("core.material_color_solver");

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
  /** The slot only pads recipes; it cannot be part of a colour. Missing means false. */
  readonly backing_only?: boolean;
  readonly material_id?: string | null;
  readonly revision_id?: string | null;
  /** The content hash of the archive files that were read (`sha256:…`). */
  readonly content_hash?: string | null;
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

// ---- shared helpers of the solvers ----

const ALLOWED_LAYER_HEIGHTS_TEXT = "(0.04, 0.08, 0.1)";

function checkLayerHeight(layerHeightMm: number): void {
  if (!ALLOWED_LAYER_HEIGHTS_MM.includes(layerHeightMm)) {
    throw new ValueError(`layer_height_mm must be one of ${ALLOWED_LAYER_HEIGHTS_TEXT}, got ${floatRepr(layerHeightMm)}`);
  }
}

function checkMitmLayerCount(layerCount: number): void {
  if (layerCount < MIN_LAYER_COUNT || layerCount > MITM_MAX_LAYER_COUNT) {
    throw new ValueError(
      `layer_count must be ${MIN_LAYER_COUNT}-${MITM_MAX_LAYER_COUNT}, got ${layerCount} `
      + "(deeper stacks: use the material candidate runtime)");
  }
}

/**
 * `np.linalg.norm(lab - target, axis=1)` for (N, 3) Lab rows and one target. NumPy adds the three squares in order:
 * (d0² + d1²) + d2².
 */
function labDistances(lab: Float64Array, t0: number, t1: number, t2: number): Float64Array {
  const out = new Float64Array(lab.length / 3);
  for (let i = 0, p = 0; i < out.length; i++, p += 3) {
    const d0 = lab[p]! - t0;
    const d1 = lab[p + 1]! - t1;
    const d2 = lab[p + 2]! - t2;
    out[i] = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2);
  }
  return out;
}

/** `np.argmin()`: the first minimum (the first NaN if there is one). */
function argmin(values: Float64Array): number {
  if (values.length === 0) throw new ValueError("attempt to get argmin of an empty sequence");
  let best = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (Number.isNaN(v)) return i;
    if (v < values[best]!) best = i;
  }
  return best;
}

/** `np.argmax()`: the first maximum (the first NaN if there is one). */
function argmax(values: Float64Array): number {
  let best = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (Number.isNaN(v)) return i;
    if (v > values[best]!) best = i;
  }
  return best;
}

/** `float(np.max(values))`, with NaN propagation. */
function maxOf(values: Float64Array): number {
  let best = -Infinity;
  for (const v of values) {
    if (Number.isNaN(v)) return NaN;
    if (v > best) best = v;
  }
  return best;
}

/** Linear black or white substrate. */
const substrateLinearOf = (black: boolean) => (black ? new Float64Array(3) : Float64Array.of(1, 1, 1));

// ---- beam-search solver ----

/**
 * `_solve_single_color_beam()`: layer by layer, expand each kept partial recipe with every material and keep the
 * `beamWidth` candidates with the smallest CIE76 ΔE. Returns (recipe (N,) int32, predicted linear (3,), ΔE).
 */
export function solveSingleColorBeam(
  cv: OpenCV, targetLab: ArrayLike<number>, _targetLinear: ArrayLike<number>, materials: readonly MaterialParams[],
  layerCount: number, layerHeightMm: number, substrateLinear: ArrayLike<number>, beamWidth: number,
): [Int32Array, Float64Array, number] {
  const M = materials.length;
  const [t0, t1, t2] = [targetLab[0]!, targetLab[1]!, targetLab[2]!];
  const attenuation = new Float64Array(M * 3);
  materials.forEach((material, m) => {
    for (let c = 0; c < 3; c++) attenuation[m * 3 + c] = Math.exp(-material.k[c]! * layerHeightMm);
  });

  let beamColors = Float64Array.from(substrateLinear);
  let beamRecipes: number[][] = [[]];
  for (let layer = 0; layer < layerCount; layer++) {
    const B = beamColors.length / 3;
    const count = B * M;
    const newColors = new Float64Array(count * 3);
    for (let b = 0; b < B; b++) {
      for (let m = 0; m < M; m++) {
        const E = materials[m]!.E;
        for (let c = 0; c < 3; c++) {
          newColors[(b * M + m) * 3 + c] = E[c]! + (beamColors[b * 3 + c]! - E[c]!) * attenuation[m * 3 + c]!;
        }
      }
    }
    const deltaE = labDistances(rgbToLab(cv, linearToSrgbUint8(newColors)), t0, t1, t2);

    let keep: Int32Array;
    if (count <= beamWidth) {
      keep = Int32Array.from({ length: count }, (_, i) => i);
    } else {
      // argpartition(delta_e, beam_width)[:beam_width], then sorted by ΔE (NumPy's default quicksort).
      const parted = argpartition(deltaE, beamWidth);
      const end = beamWidth >= 0 ? Math.min(beamWidth, count) : Math.max(0, count + beamWidth);
      const kept = parted.slice(0, end);
      const order = argsort(Float64Array.from(kept, (i) => deltaE[i]!));
      keep = Int32Array.from(order, (o) => kept[o]!);
    }
    const nextColors = new Float64Array(keep.length * 3);
    keep.forEach((i, row) => nextColors.set(newColors.subarray(i * 3, i * 3 + 3), row * 3));
    const previous = beamRecipes;
    beamRecipes = Array.from(keep, (i) => [...previous[Math.floor(i / M)]!, i % M]);
    beamColors = nextColors;
  }

  const finalDeltaE = labDistances(rgbToLab(cv, linearToSrgbUint8(beamColors)), t0, t1, t2);
  const best = argmin(finalDeltaE);
  return [Int32Array.from(beamRecipes[best]!), beamColors.slice(best * 3, best * 3 + 3), finalDeltaE[best]!];
}

/**
 * `solve_image_colors()`: beam-search recipes for (C, 3) unique sRGB colours. Returns matched sRGB (C, 3) uint8,
 * recipes (C, N) int32 (column 0 is the bottom layer) and ΔE (C,) float64. A substrate other than "black" is white.
 */
export function solveImageColors(
  cv: OpenCV, uniqueColorsSrgb: Uint8Array, materials: readonly MaterialParams[], layerCount: number,
  layerHeightMm = DEFAULT_LAYER_HEIGHT_MM, substrate = "white", beamWidth = DEFAULT_BEAM_WIDTH,
): [Uint8Array, Int32Array, Float64Array] {
  if (layerCount < MIN_LAYER_COUNT || layerCount > MAX_LAYER_COUNT) {
    throw new ValueError(`layer_count must be ${MIN_LAYER_COUNT}-${MAX_LAYER_COUNT}, got ${layerCount}`);
  }
  if (materials.length === 0) throw new ValueError("At least one material must be provided");
  checkLayerHeight(layerHeightMm);

  const count = uniqueColorsSrgb.length / 3;
  if (count === 0) return [new Uint8Array(0), new Int32Array(0), new Float64Array(0)];
  const substrateLinear = substrateLinearOf(substrate === "black");
  const targetLabs = rgbToLab(cv, uniqueColorsSrgb);
  const targetLinears = srgbToLinear(uniqueColorsSrgb);
  const matchedRgb = new Uint8Array(count * 3);
  const recipes = new Int32Array(count * layerCount);
  const deltaEArr = new Float64Array(count);

  log.info(
    `Solving ${count} unique colors with ${materials.length} materials, ${layerCount} layers, `
    + `${formatFixed(layerHeightMm, 2)} mm/layer, beam=${beamWidth}`,
    {
      event: "material_solver_started", unique_color_count: count, material_count: materials.length,
      layer_count: layerCount, layer_height_mm: layerHeightMm, beam_width: beamWidth,
    },
  );
  for (let i = 0; i < count; i++) {
    const [recipe, predLinear, de] = solveSingleColorBeam(
      cv, targetLabs.subarray(i * 3, i * 3 + 3), targetLinears.subarray(i * 3, i * 3 + 3), materials, layerCount,
      layerHeightMm, substrateLinear, beamWidth,
    );
    matchedRgb.set(linearToSrgbUint8(predLinear), i * 3);
    recipes.set(recipe, i * layerCount);
    deltaEArr[i] = de;
  }
  const meanDe = mean(deltaEArr);
  const maxDe = maxOf(deltaEArr);
  log.info(`Material solver completed: mean_ΔE=${formatFixed(meanDe, 2)}, max_ΔE=${formatFixed(maxDe, 2)}`, {
    event: "material_solver_done", mean_delta_e: meanDe, max_delta_e: maxDe,
  });
  return [matchedRgb, recipes, deltaEArr];
}

// ---- pixel mapping ----

/**
 * `map_pixels_to_materials()`: the solved colour and recipe of every pixel of a quantized (H, W, 3) image, found by
 * its packed RGB code in the unique-colour table. Returns (H, W, 3) uint8 and (H, W, N) int32. Pixels are looked up in
 * blocks of RGB_LOOKUP_BLOCK_PIXELS.
 */
export function mapPixelsToMaterials(
  quantizedImage: Uint8Array, uniqueColors: Uint8Array, matchedRgbUnique: Uint8Array, recipesUnique: IntArray,
  targetH: number, targetW: number,
): [Uint8Array, Int32Array] {
  const layerCount = recipesUnique.shape[1]!;
  const uniqueCodes = packRgb24(uniqueColors);
  const sortIdx = argsort(uniqueCodes);
  const sortedCodes = Uint32Array.from(sortIdx, (i) => uniqueCodes[i]!);
  const size = sortedCodes.length;

  const pixels = Math.floor(quantizedImage.length / 3);
  const matchedRgb = new Uint8Array(pixels * 3);
  const materialMatrix = new Int32Array(pixels * layerCount);
  for (let start = 0; start < pixels; start += RGB_LOOKUP_BLOCK_PIXELS) {
    const stop = Math.min(start + RGB_LOOKUP_BLOCK_PIXELS, pixels);
    const positions = searchsorted(sortedCodes, packRgb24(quantizedImage.subarray(start * 3, stop * 3)));
    for (const position of positions) {
      if (position >= size) throw new IndexError(`index ${position} is out of bounds for axis 0 with size ${size}`);
    }
    for (let i = 0; i < positions.length; i++) {
      const row = sortIdx[positions[i]!]!;
      const pixel = start + i;
      matchedRgb.set(matchedRgbUnique.subarray(row * 3, row * 3 + 3), pixel * 3);
      for (let layer = 0; layer < layerCount; layer++) {
        materialMatrix[pixel * layerCount + layer] = Number(recipesUnique.data[row * layerCount + layer]);
      }
    }
  }
  if (pixels !== targetH * targetW) {
    throw new ValueError(`cannot reshape array of size ${pixels * 3} into shape (${targetH},${targetW},3)`);
  }
  return [matchedRgb, materialMatrix];
}

// ---- optimal MITM solver ----

/**
 * `_MaterialAffineSet`: one layer of each material is C_new = a * C_prev + b, with a = exp(-k * t) and
 * b = E * (1 - a). (M, 3) arrays.
 */
export interface MaterialAffineSet {
  readonly a: Float64Array;
  readonly b: Float64Array;
}

/** `_compute_material_affines()`. */
export function computeMaterialAffines(materials: readonly MaterialParams[], layerHeightMm: number): MaterialAffineSet {
  if (materials.length === 0) throw new ValueError("need at least one array to stack");
  const a = new Float64Array(materials.length * 3);
  const b = new Float64Array(materials.length * 3);
  materials.forEach((material, m) => {
    for (let c = 0; c < 3; c++) {
      a[m * 3 + c] = Math.exp(-material.k[c]! * layerHeightMm);
      b[m * 3 + c] = material.E[c]! * (1.0 - a[m * 3 + c]!);
    }
  });
  return { a, b };
}

/**
 * `_enumerate_cumulative_affines()`: every one of the M ** depth layer sequences (the last layer varies fastest) and
 * its cumulative affine. Returns alpha (K, 3), beta (K, 3) and recipes (K, depth) int8, column 0 being the bottom.
 * As in NumPy, material indices above 127 wrap around in int8.
 */
export function enumerateCumulativeAffines(
  affines: MaterialAffineSet, depth: number,
): [Float64Array, Float64Array, Int8Array] {
  if (depth < 0) throw new ValueError(`depth must be non-negative, got ${depth}`);
  const M = affines.a.length / 3;
  let alpha = Float64Array.of(1, 1, 1);
  let beta = new Float64Array(3);
  let recipes = new Int8Array(0);
  for (let position = 0; position < depth; position++) {
    const K = alpha.length / 3;
    const nextAlpha = new Float64Array(K * M * 3);
    const nextBeta = new Float64Array(K * M * 3);
    const nextRecipes = new Int8Array(K * M * (position + 1));
    for (let k = 0; k < K; k++) {
      for (let m = 0; m < M; m++) {
        const row = k * M + m;
        for (let c = 0; c < 3; c++) {
          const a = affines.a[m * 3 + c]!;
          nextAlpha[row * 3 + c] = a * alpha[k * 3 + c]!;
          nextBeta[row * 3 + c] = a * beta[k * 3 + c]! + affines.b[m * 3 + c]!;
        }
        nextRecipes.set(recipes.subarray(k * position, (k + 1) * position), row * (position + 1));
        nextRecipes[row * (position + 1) + position] = m;
      }
    }
    alpha = nextAlpha;
    beta = nextBeta;
    recipes = nextRecipes;
  }
  return [alpha, beta, recipes];
}

/** `_pick_mitm_split()`: (bottom depth, top depth); the top half gets the extra layer of an odd count. */
export function pickMitmSplit(layerCount: number, _numMaterials: number): [number, number] {
  if (layerCount <= 0) return [0, 0];
  const topDepth = Math.floor((layerCount + 1) / 2);
  return [layerCount - topDepth, topDepth];
}

/** Linear-RGB tolerance of one "buffer layer" of the transmittance cutoff. */
const LINEAR_RGB_NOISE_FLOOR = 0.004;

/**
 * `_resolve_alpha_cutoff()`: an explicit cutoff wins; otherwise 0 (strict search) for `bufferLayers <= 0`, else
 * NOISE_FLOOR * bufferLayers.
 */
export function resolveAlphaCutoff(
  _affines: MaterialAffineSet, alphaCutoff: number | null, bufferLayers: number,
): number {
  if (alphaCutoff !== null) {
    if (alphaCutoff < 0.0) throw new ValueError(`alpha_cutoff must be >= 0, got ${floatRepr(alphaCutoff)}`);
    return alphaCutoff;
  }
  if (bufferLayers <= 0) return 0.0;
  return LINEAR_RGB_NOISE_FLOOR * Math.trunc(bufferLayers);
}

/** Includes prediction buffers and the difference/square/reduction temporaries. */
export const MITM_WORKSPACE_BYTES = 32 * 1024 * 1024;

/**
 * `_mitm_target_blocks()`: for blocks of target colours (sized from MITM_WORKSPACE_BYTES as upstream), the index of
 * each target's nearest candidate (the first one on ties) and its distance. Yields (start, stop, indices, distances).
 */
export function* mitmTargetBlocks(
  targetLabs: Float64Array, candidateLab: Float64Array,
): Generator<[number, number, Int32Array, Float64Array]> {
  const rows = candidateLab.length / 3;
  const targets = targetLabs.length / 3;
  const available = Math.max(80 * rows, MITM_WORKSPACE_BYTES - 160 * rows);
  const targetChunk = Math.max(1, Math.min(64, Math.floor(available / Math.max(1, 80 * rows))));
  for (let start = 0; start < targets; start += targetChunk) {
    const stop = Math.min(start + targetChunk, targets);
    const indices = new Int32Array(stop - start);
    const distances = new Float64Array(stop - start);
    for (let t = start; t < stop; t++) {
      const t0 = targetLabs[t * 3]!;
      const t1 = targetLabs[t * 3 + 1]!;
      const t2 = targetLabs[t * 3 + 2]!;
      if (rows === 0) throw new ValueError("attempt to get argmin of an empty sequence");
      let best = 0;
      let bestDistance = NaN;
      for (let r = 0, p = 0; r < rows; r++, p += 3) {
        const d0 = candidateLab[p]! - t0;
        const d1 = candidateLab[p + 1]! - t1;
        const d2 = candidateLab[p + 2]! - t2;
        const distance = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2);
        if (r === 0 || distance < bestDistance) {
          best = r;
          bestDistance = distance;
        }
      }
      indices[t - start] = best;
      distances[t - start] = bestDistance;
    }
    yield [start, stop, indices, distances];
  }
}

export interface MitmOptions {
  /** Explicit cutoff on max(α_top); null derives it from `bufferLayers`. */
  alphaCutoff?: number | null;
  /** 0 (default): strict exhaustive search, globally optimal. */
  bufferLayers?: number;
}

/**
 * `solve_image_colors_optimal()`: meet-in-the-middle enumeration of every recipe (bottom prefixes × top suffixes),
 * optionally treating tops whose transmittance is below the cutoff as independent of the bottom. Returns matched
 * sRGB (C, 3) uint8, recipes (C, N) int32 (column 0 is the bottom) and ΔE (C,) float64. Ties keep the first
 * candidate in enumeration order. A substrate other than "black" is white.
 */
export function solveImageColorsOptimal(
  cv: OpenCV, uniqueColorsSrgb: Uint8Array, materials: readonly MaterialParams[], layerCount: number,
  layerHeightMm = DEFAULT_LAYER_HEIGHT_MM, substrate = "white", { alphaCutoff = null, bufferLayers = 0 }: MitmOptions = {},
): [Uint8Array, Int32Array, Float64Array] {
  checkMitmLayerCount(layerCount);
  if (materials.length === 0) throw new ValueError("At least one material must be provided (materials is empty)");
  checkLayerHeight(layerHeightMm);

  const count = uniqueColorsSrgb.length / 3;
  if (count === 0) return [new Uint8Array(0), new Int32Array(0), new Float64Array(0)];
  const M = materials.length;
  const substrateLinear = substrateLinearOf(substrate === "black");
  const targetLabs = rgbToLab(cv, uniqueColorsSrgb);
  const affines = computeMaterialAffines(materials, layerHeightMm);
  const cutoff = resolveAlphaCutoff(affines, alphaCutoff, bufferLayers);
  const [bottomDepth, topDepth] = pickMitmSplit(layerCount, M);

  const [botAlpha, botBeta, botRecipes] = enumerateCumulativeAffines(affines, bottomDepth);
  const botColors = new Float64Array(botAlpha.length);
  for (let i = 0; i < botColors.length; i++) botColors[i] = botAlpha[i]! * substrateLinear[i % 3]! + botBeta[i]!;
  const [topAlpha, topBeta, topRecipes] = enumerateCumulativeAffines(affines, topDepth);

  // Partition the tops by the transmittance cutoff, keeping their order.
  const kTop = topAlpha.length / 3;
  const saturated: number[] = [];
  const active: number[] = [];
  for (let t = 0; t < kTop; t++) {
    const alphaMax = Math.max(topAlpha[t * 3]!, topAlpha[t * 3 + 1]!, topAlpha[t * 3 + 2]!);
    (alphaMax < cutoff ? saturated : active).push(t);
  }
  const canonicalBotColor = botColors.subarray(0, 3);
  const canonicalBotRecipe = botRecipes.subarray(0, bottomDepth);

  const bestDe = new Float64Array(count).fill(Infinity);
  const bestPredLinear = new Float64Array(count * 3);
  const bestRecipes = new Int32Array(count * layerCount);

  // Bounded blocks of candidates; strict < across blocks keeps the first candidate of a tie.
  const candidateChunk = Math.max(1, Math.min(4096, Math.floor(MITM_WORKSPACE_BYTES / 256)));
  for (let start = 0; start < saturated.length; start += candidateChunk) {
    const stop = Math.min(start + candidateChunk, saturated.length);
    const linear = new Float64Array((stop - start) * 3);
    for (let i = start; i < stop; i++) {
      const t = saturated[i]!;
      for (let c = 0; c < 3; c++) {
        linear[(i - start) * 3 + c] = topAlpha[t * 3 + c]! * canonicalBotColor[c]! + topBeta[t * 3 + c]!;
      }
    }
    const lab = rgbToLab(cv, linearToSrgbUint8(linear));
    for (const [first, , indices, distances] of mitmTargetBlocks(targetLabs, lab)) {
      for (let j = 0; j < indices.length; j++) {
        const target = first + j;
        if (!(distances[j]! < bestDe[target]!)) continue;
        const selected = indices[j]!;
        bestDe[target] = distances[j]!;
        bestPredLinear.set(linear.subarray(selected * 3, selected * 3 + 3), target * 3);
        const row = target * layerCount;
        bestRecipes.set(canonicalBotRecipe, row);
        const t = saturated[start + selected]!;
        bestRecipes.set(topRecipes.subarray(t * topDepth, (t + 1) * topDepth), row + bottomDepth);
      }
    }
  }

  const kBot = botColors.length / 3;
  const total = active.length * kBot;
  for (let start = 0; start < total; start += candidateChunk) {
    const stop = Math.min(start + candidateChunk, total);
    const linear = new Float64Array((stop - start) * 3);
    for (let i = start; i < stop; i++) {
      const t = active[Math.floor(i / kBot)]!;
      const b = i % kBot;
      for (let c = 0; c < 3; c++) {
        linear[(i - start) * 3 + c] = topAlpha[t * 3 + c]! * botColors[b * 3 + c]! + topBeta[t * 3 + c]!;
      }
    }
    const lab = rgbToLab(cv, linearToSrgbUint8(linear));
    for (const [first, , selected, distances] of mitmTargetBlocks(targetLabs, lab)) {
      for (let j = 0; j < selected.length; j++) {
        const target = first + j;
        if (!(distances[j]! < bestDe[target]!)) continue;
        const winner = selected[j]!;
        bestDe[target] = distances[j]!;
        bestPredLinear.set(linear.subarray(winner * 3, winner * 3 + 3), target * 3);
        const flat = start + winner;
        const t = active[Math.floor(flat / kBot)]!;
        const b = flat % kBot;
        const row = target * layerCount;
        bestRecipes.set(botRecipes.subarray(b * bottomDepth, (b + 1) * bottomDepth), row);
        bestRecipes.set(topRecipes.subarray(t * topDepth, (t + 1) * topDepth), row + bottomDepth);
      }
    }
  }
  return [linearToSrgbUint8(bestPredLinear), bestRecipes, bestDe];
}

// ---- near-target colour suggestions ----

/** One achievable colour near a target (a frozen dataclass upstream). */
export interface ColorSuggestion {
  /** (3,) predicted sRGB. */
  readonly matched_rgb: Uint8Array;
  /** (N,) material indices; column 0 is the bottom layer. */
  readonly recipe: Int32Array;
  /** CIE76 ΔE to the target. */
  readonly delta_e: number;
}

export const DEFAULT_SUGGEST_TOP_K = 20;
/** Minimum Lab ΔE between returned candidates. */
export const DEFAULT_SUGGEST_MIN_SPACING = 1.5;
const SUGGEST_OVERSAMPLE_FACTOR = 8;

/**
 * `_greedy_lab_spacing_dedup()`: indices of the rows (best first) at least `minSpacing` away from every earlier kept
 * row, at most `limit` of them. Upstream returns int64 indices.
 */
export function greedyLabSpacingDedup(sortedLabs: Float64Array, minSpacing: number, limit: number): Int32Array {
  const rows = sortedLabs.length / 3;
  if (rows === 0 || limit <= 0) return new Int32Array(0);
  const spacingSq = minSpacing * minSpacing;
  const kept: number[] = [0];
  for (let i = 1; i < rows; i++) {
    if (kept.length >= limit) break;
    const c0 = sortedLabs[i * 3]!;
    const c1 = sortedLabs[i * 3 + 1]!;
    const c2 = sortedLabs[i * 3 + 2]!;
    const farEnough = kept.every((k) => {
      const d0 = sortedLabs[k * 3]! - c0;
      const d1 = sortedLabs[k * 3 + 1]! - c1;
      const d2 = sortedLabs[k * 3 + 2]! - c2;
      return d0 * d0 + d1 * d1 + d2 * d2 >= spacingSq;
    });
    if (farEnough) kept.push(i);
  }
  return Int32Array.from(kept);
}

/** Shared MITM chunk target: the size of one temporary array, not a limit on the recipe space. */
const CHUNK_TARGET_BYTES = 32 * 1024 * 1024;

/** `_mitm_chunk_size_for()`: tops per chunk, at 24 bytes for each (top, bottom) pair. A budget of 0 or null is the default. */
export function mitmChunkSizeFor(kBot: number, chunkBudgetBytes: number | null = null): number {
  const budget = Math.trunc(chunkBudgetBytes || CHUNK_TARGET_BYTES);
  const perRowBytes = Math.max(1, Math.trunc(kBot) * 24);
  return Math.max(1, Math.floor(budget / perRowBytes));
}

export interface SuggestOptions {
  topK?: number;
  minSpacing?: number;
}

/**
 * `suggest_colors_for_target()`: up to `topK` achievable colours near `targetSrgb`, by ΔE ascending and at least
 * `minSpacing` apart in Lab. The MITM enumeration is scored in chunks of tops (see mitmChunkSizeFor) against a pool
 * of the best topK * 8 candidates.
 */
export function suggestColorsForTarget(
  cv: OpenCV, targetSrgb: ArrayLike<number>, materials: readonly MaterialParams[], layerCount: number,
  layerHeightMm = DEFAULT_LAYER_HEIGHT_MM, substrate = "white",
  { topK = DEFAULT_SUGGEST_TOP_K, minSpacing = DEFAULT_SUGGEST_MIN_SPACING }: SuggestOptions = {},
): ColorSuggestion[] {
  // np.asarray(target_srgb, dtype=np.uint8)
  for (let i = 0; i < targetSrgb.length; i++) {
    const v = targetSrgb[i]!;
    if (Number.isInteger(v) && (v < 0 || v > 255)) throw new OverflowError(`Python integer ${v} out of bounds for uint8`);
  }
  const target = Uint8Array.from(targetSrgb);
  if (target.length !== 3) throw new ValueError(`target_srgb must be shaped (3,), got (${target.length},)`);
  checkMitmLayerCount(layerCount);
  if (materials.length === 0) throw new ValueError("At least one material must be provided (materials is empty)");
  checkLayerHeight(layerHeightMm);
  if (substrate !== "white" && substrate !== "black") {
    throw new ValueError(`substrate must be 'white' or 'black', got ${pyRepr(substrate)}`);
  }
  if (topK <= 0) throw new ValueError(`top_k must be positive, got ${topK}`);
  if (minSpacing < 0.0) throw new ValueError(`min_spacing must be non-negative, got ${floatRepr(minSpacing)}`);

  const substrateLinear = substrateLinearOf(substrate === "black");
  const [t0, t1, t2] = rgbToLab(cv, target);
  const affines = computeMaterialAffines(materials, layerHeightMm);
  const [bottomDepth, topDepth] = pickMitmSplit(layerCount, materials.length);
  const [botAlpha, botBeta, botRecipes] = enumerateCumulativeAffines(affines, bottomDepth);
  const [topAlpha, topBeta, topRecipes] = enumerateCumulativeAffines(affines, topDepth);
  const botColors = new Float64Array(botAlpha.length);
  for (let i = 0; i < botColors.length; i++) botColors[i] = botAlpha[i]! * substrateLinear[i % 3]! + botBeta[i]!;
  const kBot = botColors.length / 3;
  const kTop = topAlpha.length / 3;
  const heapSize = Math.max(Math.trunc(topK), Math.trunc(topK) * SUGGEST_OVERSAMPLE_FACTOR);
  const chunkSize = mitmChunkSizeFor(kBot);

  // An unordered pool keyed on ΔE: the worst slot is replaced directly.
  const bestDe = new Float64Array(heapSize).fill(Infinity);
  const bestLab = new Float64Array(heapSize * 3);
  const bestSrgb = new Uint8Array(heapSize * 3);
  const bestRecipes = new Int32Array(heapSize * layerCount);
  let worst = argmax(bestDe);

  for (let chunkStart = 0; chunkStart < kTop; chunkStart += chunkSize) {
    const chunkEnd = Math.min(chunkStart + chunkSize, kTop);
    const sub = chunkEnd - chunkStart;
    // final_linear (sub, K_bot, 3) = α_top * bot_color + β_top
    const flatLinear = new Float64Array(sub * kBot * 3);
    for (let t = 0; t < sub; t++) {
      const top = (chunkStart + t) * 3;
      for (let b = 0; b < kBot; b++) {
        const p = (t * kBot + b) * 3;
        for (let c = 0; c < 3; c++) flatLinear[p + c] = topAlpha[top + c]! * botColors[b * 3 + c]! + topBeta[top + c]!;
      }
    }
    const flatSrgb = linearToSrgbUint8(flatLinear);
    const flatLab = rgbToLab(cv, flatSrgb);
    const flatDe = labDistances(flatLab, t0!, t1!, t2!);

    const threshold = bestDe[worst]!;
    const promote: number[] = [];
    for (let i = 0; i < flatDe.length; i++) if (!Number.isFinite(threshold) || flatDe[i]! < threshold) promote.push(i);
    if (promote.length === 0) continue;
    const order = argsort(Float64Array.from(promote, (i) => flatDe[i]!));
    for (const o of order) {
      const flatIdx = promote[o]!;
      const candidateDe = flatDe[flatIdx]!;
      if (candidateDe >= bestDe[worst]!) break;
      const topI = Math.floor(flatIdx / kBot);
      const botI = flatIdx % kBot;
      bestDe[worst] = candidateDe;
      bestLab.set(flatLab.subarray(flatIdx * 3, flatIdx * 3 + 3), worst * 3);
      bestSrgb.set(flatSrgb.subarray(flatIdx * 3, flatIdx * 3 + 3), worst * 3);
      const slot = worst * layerCount;
      if (bottomDepth > 0) bestRecipes.set(botRecipes.subarray(botI * bottomDepth, (botI + 1) * bottomDepth), slot);
      const top = chunkStart + topI;
      bestRecipes.set(topRecipes.subarray(top * topDepth, (top + 1) * topDepth), slot + bottomDepth);
      worst = argmax(bestDe);
    }
  }

  // By ΔE ascending (stable); infinite entries are dropped.
  const ordered = Array.from(argsortStable(bestDe)).filter((i) => Number.isFinite(bestDe[i]!));
  if (ordered.length === 0) return [];
  const orderedLab = new Float64Array(ordered.length * 3);
  ordered.forEach((i, row) => orderedLab.set(bestLab.subarray(i * 3, i * 3 + 3), row * 3));
  const kept = greedyLabSpacingDedup(orderedLab, minSpacing, Math.trunc(topK));
  return Array.from(kept, (row) => {
    const i = ordered[row]!;
    return {
      matched_rgb: bestSrgb.slice(i * 3, i * 3 + 3),
      recipe: bestRecipes.slice(i * layerCount, (i + 1) * layerCount),
      delta_e: bestDe[i]!,
    };
  });
}

// ---- not worse than a smaller N ----

/** `_pad_with_white_bottom()`: prepend white layers to (C, k) recipes to reach `targetLayerCount`. Returns int32. */
export function padWithWhiteBottom(
  recipesShort: IntArray, targetLayerCount: number, whiteMaterialIndex: number,
): Int32Array {
  if (recipesShort.shape.length !== 2) {
    throw new ValueError(`recipes_short must be shaped (C, k), got ${shapeText(recipesShort.shape)}`);
  }
  const [count, k] = recipesShort.shape as [number, number];
  const target = Math.trunc(targetLayerCount);
  const padCount = target - k;
  if (padCount < 0) throw new ValueError(`target_layer_count (${targetLayerCount}) must be >= k (${k})`);
  const padded = new Int32Array(count * target);
  for (let row = 0; row < count; row++) {
    padded.fill(Math.trunc(whiteMaterialIndex), row * target, row * target + padCount);
    for (let j = 0; j < k; j++) padded[row * target + padCount + j] = Number(recipesShort.data[row * k + j]);
  }
  return padded;
}

/** The statistics of ensure_not_worse_than_smaller_N (JSON-serialisable, with upstream's keys). */
export interface NotWorseStats {
  white_material_index: number | null;
  applied: boolean;
  improved_pixels: number;
  /** {k: number of targets improved by the padded k-layer solution}, by k ascending. */
  per_k_improved: Record<number, number>;
  mean_delta_e_before: number;
  max_delta_e_before: number;
  mean_delta_e_after: number;
  max_delta_e_after: number;
}

export interface NotWorseOptions {
  targetLayerCount: number;
  layerHeightMm?: number;
  substrate?: string;
  minLayerCount?: number;
  /** null: find_white_material_index(); no white material leaves the baseline unchanged. */
  whiteMaterialIndex?: number | null;
}

/**
 * `ensure_not_worse_than_smaller_N()`: for each k in [minLayerCount, min(targetLayerCount, 11)), solve with the
 * strict MITM solver at N = k, pad the recipes with white bottom layers and keep them where their ΔE is strictly
 * smaller than the baseline's. Returns copies of matched sRGB (C, 3) uint8, recipes (C, N) int32, ΔE (C,) float64
 * and the statistics.
 */
export function ensureNotWorseThanSmallerN(
  cv: OpenCV, uniqueColorsSrgb: Uint8Array, materials: readonly MaterialParams[], baselineMatchedRgb: Uint8Array,
  baselineRecipes: Int32Array, baselineDeltaE: Float64Array,
  {
    targetLayerCount, layerHeightMm = DEFAULT_LAYER_HEIGHT_MM, substrate = "white", minLayerCount = MIN_LAYER_COUNT,
    whiteMaterialIndex = null,
  }: NotWorseOptions,
): [Uint8Array, Int32Array, Float64Array, NotWorseStats] {
  if (targetLayerCount > MAX_LAYER_COUNT) {
    throw new ValueError(`target_layer_count must be <= ${MAX_LAYER_COUNT}, got ${targetLayerCount}`);
  }
  if (minLayerCount < MIN_LAYER_COUNT) {
    throw new ValueError(`min_layer_count must be >= ${MIN_LAYER_COUNT}, got ${minLayerCount}`);
  }
  checkLayerHeight(layerHeightMm);
  if (substrate !== "white" && substrate !== "black") {
    throw new ValueError(`substrate must be 'white' or 'black', got ${pyRepr(substrate)}`);
  }

  const count = uniqueColorsSrgb.length / 3;
  const N = Math.trunc(targetLayerCount);
  if (baselineMatchedRgb.length !== count * 3 || baselineRecipes.length !== count * N
    || baselineDeltaE.length !== count) {
    // The flat arrays' shapes, as (C, 3), (C, n) and (C,).
    const rows = (length: number, cols: number) => (cols > 0 && length % cols === 0
      ? `(${length / cols}, ${cols})` : `(${length},)`);
    const recipeShape = count > 0 && baselineRecipes.length % count === 0
      ? `(${count}, ${baselineRecipes.length / count})` : `(${baselineRecipes.length},)`;
    throw new ValueError(
      "baseline arrays must match shapes "
      + `(C=3)=${rows(baselineMatchedRgb.length, 3)}, (C=N)=${recipeShape}, (C,)=(${baselineDeltaE.length},) `
      + `for C=${count}, N=${targetLayerCount}`);
  }

  const resultMatched = baselineMatchedRgb.slice();
  const resultRecipes = baselineRecipes.slice();
  const resultDeltaE = baselineDeltaE.slice();
  const stats: NotWorseStats = {
    white_material_index: null,
    applied: false,
    improved_pixels: 0,
    per_k_improved: {},
    mean_delta_e_before: count ? mean(resultDeltaE) : 0.0,
    max_delta_e_before: count ? maxOf(resultDeltaE) : 0.0,
    mean_delta_e_after: count ? mean(resultDeltaE) : 0.0,
    max_delta_e_after: count ? maxOf(resultDeltaE) : 0.0,
  };
  if (count === 0 || materials.length === 0 || targetLayerCount <= minLayerCount) {
    return [resultMatched, resultRecipes, resultDeltaE, stats];
  }
  const white = whiteMaterialIndex ?? findWhiteMaterialIndex(materials);
  if (white === null) return [resultMatched, resultRecipes, resultDeltaE, stats];
  if (!(0 <= Math.trunc(white) && Math.trunc(white) < materials.length)) {
    throw new ValueError(`white_material_index ${white} outside palette length ${materials.length}`);
  }
  stats.white_material_index = Math.trunc(white);
  stats.applied = true;

  const substrateLinear = substrateLinearOf(substrate !== "white");
  const targetLabs = rgbToLab(cv, uniqueColorsSrgb);
  const kStop = Math.min(N, MITM_MAX_LAYER_COUNT + 1);
  for (let k = Math.trunc(minLayerCount); k < kStop; k++) {
    const [, recipesShort] = solveImageColorsOptimal(cv, uniqueColorsSrgb, materials, k, layerHeightMm, substrate);
    const padded = padWithWhiteBottom({ shape: [count, k], data: recipesShort }, N, Math.trunc(white));
    const paddedLinear = forwardBatchModel({ shape: [count, N], data: padded }, materials, layerHeightMm, substrateLinear);
    const paddedSrgb = linearToSrgbUint8(paddedLinear);
    const paddedLab = rgbToLab(cv, paddedSrgb);
    let improvedCount = 0;
    const improved = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const d0 = paddedLab[i * 3]! - targetLabs[i * 3]!;
      const d1 = paddedLab[i * 3 + 1]! - targetLabs[i * 3 + 1]!;
      const d2 = paddedLab[i * 3 + 2]! - targetLabs[i * 3 + 2]!;
      const de = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2);
      if (de < resultDeltaE[i]!) {
        improved[i] = 1;
        improvedCount++;
        resultDeltaE[i] = de;
      }
    }
    if (improvedCount === 0) continue;
    stats.per_k_improved[k] = improvedCount;
    stats.improved_pixels += improvedCount;
    for (let i = 0; i < count; i++) {
      if (!improved[i]) continue;
      resultMatched.set(paddedSrgb.subarray(i * 3, i * 3 + 3), i * 3);
      resultRecipes.set(padded.subarray(i * N, (i + 1) * N), i * N);
    }
  }
  stats.mean_delta_e_after = mean(resultDeltaE);
  stats.max_delta_e_after = maxOf(resultDeltaE);
  return [resultMatched, resultRecipes, resultDeltaE, stats];
}
