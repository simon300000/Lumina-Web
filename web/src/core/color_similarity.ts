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
