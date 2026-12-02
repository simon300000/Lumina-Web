// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_similarity.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// parse_hex_color, delta_e00_to_reference and colors_within_delta_e. They use delta_e_2000 of
// core/colorchecker/color_metrics.py; other ΔE00 formulas, such as lib/color_diff.ts, give different results.
import type { NdArray } from "./ndarray";
import { deltaE2000Pair } from "./colorchecker/color_metrics";
import { rgbToLab } from "./material_color_solver";
import { ValueError } from "../engine/errors";
import { pyRepr, pyStrip } from "../lib/py_builtins";
import type { OpenCV } from "../wasm/opencv";

/** Parse `#rrggbb` or `rrggbb`. */
export function parseHexColor(value: string): [r: number, g: number, b: number] {
  const digits = /^#?([0-9a-fA-F]{6})$/.exec(pyStrip(value))?.[1];
  if (digits === undefined) throw new ValueError(`Invalid hex colour: ${pyRepr(value)}`);
  const color = parseInt(digits, 16);
  return [color >> 16, (color >> 8) & 0xff, color & 0xff];
}

/** delta_e00_to_reference: ΔE00 from one sRGB colour to each row of `candidates` (N, 3). */
export function deltaE00ToReference(
  cv: OpenCV, reference: readonly [number, number, number], candidates: ArrayLike<number>,
): Float64Array {
  const count = Math.trunc(candidates.length / 3);
  if (count === 0) return new Float64Array(0);
  const ref = rgbToLab(cv, Uint8Array.from(reference));
  const clipped = new Uint8Array(count * 3);
  for (let i = 0; i < clipped.length; i++) clipped[i] = Math.min(Math.max(Number(candidates[i]), 0), 255);
  const lab = rgbToLab(cv, clipped);
  const out = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = deltaE2000Pair(ref[0]!, ref[1]!, ref[2]!, lab[3 * i]!, lab[3 * i + 1]!, lab[3 * i + 2]!);
  }
  return out;
}

/** colors_within_delta_e: rows equal to the reference, or within the ΔE00 tolerance. Returns an (N,) bool mask. */
export function colorsWithinDeltaE(
  cv: OpenCV, reference: readonly [number, number, number], candidates: NdArray<"uint8">, maxDeltaE00: number,
): NdArray<"bool"> {
  const tolerance = Number(maxDeltaE00);
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new ValueError(`Colour tolerance must be a non-negative number, got ${pyRepr(maxDeltaE00)}.`);
  }
  const data = candidates.data;
  const count = Math.trunc(data.length / 3);
  const distances = deltaE00ToReference(cv, reference, data);
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const exact = data[3 * i] === reference[0] && data[3 * i + 1] === reference[1] && data[3 * i + 2] === reference[2];
    out[i] = exact || distances[i]! <= tolerance ? 1 : 0;
  }
  return { dtype: "bool", shape: [count], data: out };
}

export type RecipeSource = "lut" | "predictive" | "image";

/** SimilarRecipeCandidate */
export interface SimilarRecipeCandidate {
  rgb: [number, number, number];
  recipe: number[];
  delta_e00: number;
  source: RecipeSource;
}

const clip255 = (v: number) => Math.trunc(Math.min(Math.max(v, 0), 255));

/** rgb_to_hex */
export function rgbToHex(rgb: ArrayLike<number>): string {
  return `#${Array.from({ length: 3 }, (_, i) => clip255(Number(rgb[i])).toString(16).padStart(2, "0")).join("")}`;
}

/** `_unique_image_colors`: the distinct colours (sorted as packed codes) and the first pixel of each. */
function uniqueImageColors(rgb: NdArray, mask: NdArray | null): [Uint8Array, number[]] {
  const channels = rgb.shape[2] ?? 3;
  const count = rgb.data.length / channels;
  const first = new Map<number, number>();
  for (let p = 0; p < count; p++) {
    if (mask !== null && !Number(mask.data[p])) continue;
    const code = ((Number(rgb.data[p * channels]) & 0xff) << 16) | ((Number(rgb.data[p * channels + 1]) & 0xff) << 8)
      | (Number(rgb.data[p * channels + 2]) & 0xff);
    if (!first.has(code)) first.set(code, p);
  }
  const codes = [...first.keys()].sort((a, b) => a - b);
  const colors = new Uint8Array(codes.length * 3);
  codes.forEach((code, i) => colors.set([code >> 16, (code >> 8) & 0xff, code & 0xff], 3 * i));
  return [colors, codes.map((code) => first.get(code)!)];
}

/** unique_color_hexes */
export function uniqueColorHexes(rgb: NdArray, mask: NdArray | null = null): Set<string> {
  const [colors] = uniqueImageColors(rgb, mask);
  return new Set(Array.from({ length: colors.length / 3 }, (_, i) => rgbToHex(colors.subarray(3 * i, 3 * i + 3))));
}

/** np.argsort(distances, kind="stable") */
const stableOrder = (values: Float64Array) =>
  Array.from(values.keys()).sort((a, b) => (values[a]! < values[b]! ? -1 : values[a]! > values[b]! ? 1 : a - b));

/** rank_image_colors: the image colours nearest to the reference, with the recipe of their first pixel. */
export function rankImageColors(
  cv: OpenCV, reference: [number, number, number], rgb: NdArray, mask: NdArray | null, stacks: NdArray | null,
  { limit }: { limit: number },
): SimilarRecipeCandidate[] {
  if (Math.trunc(limit) < 1) throw new ValueError("limit must be at least 1.");
  const [colors, firstPixel] = uniqueImageColors(rgb, mask);
  const distances = deltaE00ToReference(cv, reference, colors);
  const layers = stacks === null ? 0 : stacks.shape.at(-1)!;
  return stableOrder(distances).slice(0, Math.trunc(limit)).map((idx) => ({
    rgb: [colors[3 * idx]!, colors[3 * idx + 1]!, colors[3 * idx + 2]!],
    recipe: stacks === null ? [] : Array.from({ length: layers }, (_, z) => Math.trunc(Number(stacks.data[firstPixel[idx]! * layers + z])))
      .filter((v) => v >= 0),
    delta_e00: distances[idx]!,
    source: "image",
  }));
}

/** `_rank_source` */
function rankSource(
  cv: OpenCV, reference: [number, number, number], rgb: ArrayLike<number>, stacks: NdArray, source: RecipeSource, limit: number,
): SimilarRecipeCandidate[] {
  const rows = Math.trunc(rgb.length / 3);
  if (stacks.shape.length !== 2 || stacks.shape[0] !== rows) {
    throw new ValueError(`${source} colours and recipes must have the same length.`);
  }
  const width = stacks.shape[1]!;
  const stack = (r: number) => Array.from({ length: width }, (_, z) => Math.trunc(Number(stacks.data[r * width + z])));
  // rows with a real recipe, then the first row of each colour, in row order
  const seen = new Set<number>();
  const kept: number[] = [];
  for (let r = 0; r < rows; r++) {
    if (!stack(r).some((v) => v >= 0)) continue;
    const code = (clip255(Number(rgb[3 * r])) << 16) | (clip255(Number(rgb[3 * r + 1])) << 8) | clip255(Number(rgb[3 * r + 2]));
    if (seen.has(code)) continue;
    seen.add(code);
    kept.push(r);
  }
  const colors = new Uint8Array(kept.length * 3);
  kept.forEach((r, i) => colors.set([0, 1, 2].map((c) => clip255(Number(rgb[3 * r + c]))), 3 * i));
  const distances = deltaE00ToReference(cv, reference, colors);
  return stableOrder(distances).slice(0, limit).map((idx) => ({
    rgb: [colors[3 * idx]!, colors[3 * idx + 1]!, colors[3 * idx + 2]!],
    recipe: stack(kept[idx]!).filter((v) => v >= 0),
    delta_e00: distances[idx]!,
    source,
  }));
}

/** rank_similar_recipes: measured LUT colours first, then predicted colours that are not measured. */
export function rankSimilarRecipes(
  cv: OpenCV, reference: [number, number, number], lutRgb: ArrayLike<number>, lutStacks: NdArray,
  { limit, predictiveRgb = null, predictiveRecipes = null }:
  { limit: number; predictiveRgb?: ArrayLike<number> | null; predictiveRecipes?: NdArray | null },
): SimilarRecipeCandidate[] {
  if (Math.trunc(limit) < 1) throw new ValueError("limit must be at least 1.");
  const candidates = rankSource(cv, reference, lutRgb, lutStacks, "lut", Math.trunc(limit));
  if (predictiveRgb !== null && predictiveRecipes !== null) {
    const measured = new Set<string>();
    for (let r = 0; r < lutRgb.length / 3; r++) measured.add(`${Number(lutRgb[3 * r])},${Number(lutRgb[3 * r + 1])},${Number(lutRgb[3 * r + 2])}`);
    for (const item of rankSource(cv, reference, predictiveRgb, predictiveRecipes, "predictive", Math.trunc(limit))) {
      if (!measured.has(item.rgb.join(","))) candidates.push(item);
    }
  }
  // sort by (delta_e00, source != "lut"); Array.prototype.sort is stable, as Python's sort
  candidates.sort((a, b) => a.delta_e00 - b.delta_e00 || Number(a.source !== "lut") - Number(b.source !== "lut"));
  return candidates.slice(0, Math.trunc(limit));
}
