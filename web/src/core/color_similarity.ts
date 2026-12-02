// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_similarity.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only `parse_hex_color`. The other functions need `delta_e_2000` from core/colorchecker/color_metrics.py.
// Other ΔE00 formulas, such as lib/color_diff.ts, give different results.
import { ValueError } from "../engine/errors";
import { pyRepr, pyStrip } from "../lib/py_builtins";

/** Parse `#rrggbb` or `rrggbb`. */
export function parseHexColor(value: string): [r: number, g: number, b: number] {
  const digits = /^#?([0-9a-fA-F]{6})$/.exec(pyStrip(value))?.[1];
  if (digits === undefined) throw new ValueError(`Invalid hex colour: ${pyRepr(value)}`);
  const color = parseInt(digits, 16);
  return [color >> 16, (color >> 8) & 0xff, color & 0xff];
}
