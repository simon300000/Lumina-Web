// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_replacement.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Colour replacement mappings for the preview and the final model (vector analysis, and later S03 and the converter
// API). The Web has no tuples: colours are [r, g, b] arrays. Mappings keep their insertion order, as Python's dict.

import { AttributeError, ValueError } from "../engine/errors.ts";
import type { NpyArray } from "../lib/npy.ts";
import { pyInt, pyStr, pyStrip, pyTypeName } from "../lib/py_builtins.ts";

export type Rgb = [number, number, number];
type Uint8Image = Extract<NpyArray, { dtype: "uint8" }>;

// Python's `re` on str: \s is Unicode whitespace (str.isspace) and \d any Unicode decimal digit.
const SPACE = "[\\s\\x1c-\\x1f\\x85]";
const RGB_FORMAT = new RegExp(
  `rgba?${SPACE}*\\(${SPACE}*(\\p{Nd}+)${SPACE}*,${SPACE}*(\\p{Nd}+)${SPACE}*,${SPACE}*(\\p{Nd}+)`, "u");

const keyOf = (color: Rgb): string => `${color[0]},${color[1]},${color[2]}`;

export class ColorReplacementManager {
  #replacements = new Map<string, [Rgb, Rgb]>();

  /** `add_replacement`: adds or updates a mapping; a colour mapped to itself is ignored (an old mapping stays). */
  addReplacement(original: unknown, replacement: unknown): void {
    const from = ColorReplacementManager.validateColor(original);
    const to = ColorReplacementManager.validateColor(replacement);
    if (keyOf(from) === keyOf(to)) return;
    const key = keyOf(from);
    const existing = this.#replacements.get(key);
    // Updating a key keeps its position, as in a dict.
    if (existing) existing[1] = to;
    else this.#replacements.set(key, [from, to]);
  }

  /** `remove_replacement`: true if a mapping was removed. */
  removeReplacement(original: unknown): boolean {
    return this.#replacements.delete(keyOf(ColorReplacementManager.validateColor(original)));
  }

  /** `get_replacement`: the replacement colour, or null. */
  getReplacement(original: unknown): Rgb | null {
    const found = this.#replacements.get(keyOf(ColorReplacementManager.validateColor(original)));
    return found ? [...found[1]] : null;
  }

  /** `apply_to_image`: a new (H, W, 3) uint8 image with every mapping applied to the original colours. */
  applyToImage(rgb: Uint8Image): Uint8Image {
    const result = new Uint8Array(rgb.data);
    if (this.#replacements.size === 0) return { dtype: "uint8", shape: [...rgb.shape], data: result };
    const source = rgb.data;
    const codes = new Int32Array(source.length / 3);
    for (let i = 0; i < codes.length; i += 1) codes[i] = source[3 * i]! * 65536 + source[3 * i + 1]! * 256 + source[3 * i + 2]!;
    // Each mapping looks at the original colours, so mappings do not chain.
    for (const [from, to] of this.#replacements.values()) {
      const code = from[0] * 65536 + from[1] * 256 + from[2];
      for (let i = 0; i < codes.length; i += 1) {
        if (codes[i] === code) result.set(to, 3 * i);
      }
    }
    return { dtype: "uint8", shape: [...rgb.shape], data: result };
  }

  /** `clear` */
  clear(): void {
    this.#replacements.clear();
  }

  /** `__len__` */
  get size(): number {
    return this.#replacements.size;
  }

  /** `__contains__` */
  contains(original: unknown): boolean {
    return this.#replacements.has(keyOf(ColorReplacementManager.validateColor(original)));
  }

  /** `get_all_replacements`: a copy of every mapping, in order. */
  getAllReplacements(): [Rgb, Rgb][] {
    return [...this.#replacements.values()].map(([from, to]) => [[...from], [...to]]);
  }

  /** `to_dict`: hex colours, in order. */
  toDict(): Record<string, string> {
    return Object.fromEntries([...this.#replacements.values()].map(([from, to]) =>
      [ColorReplacementManager.colorToHex(from), ColorReplacementManager.colorToHex(to)]));
  }

  /** `from_dict`: a manager from {original: replacement} hex or rgb() strings, in order. */
  static fromDict(data: Record<string, unknown> | Map<unknown, unknown>): ColorReplacementManager {
    const manager = new ColorReplacementManager();
    const entries = data instanceof Map ? [...data] : Object.entries(data);
    for (const [originalHex, replacementHex] of entries) {
      const original = ColorReplacementManager.hexToColor(originalHex);
      const replacement = ColorReplacementManager.hexToColor(replacementHex);
      manager.addReplacement(original, replacement);
    }
    return manager;
  }

  /** `_validate_color`: three values, each `max(0, min(255, int(c)))`. */
  static validateColor(color: unknown): Rgb {
    if (!Array.isArray(color) || color.length !== 3) {
      throw new ValueError(`Color must be a tuple of 3 integers, got ${pyStr(color)}`);
    }
    return color.map((value) => Math.max(0, Math.min(255, Number(pyInt(value))))) as Rgb;
  }

  /** `_color_to_hex` */
  static colorToHex(color: readonly number[]): string {
    return `#${color.slice(0, 3).map((value) => Math.trunc(value).toString(16).padStart(2, "0")).join("")}`;
  }

  /** `_hex_to_color`: '#RRGGBB', 'RRGGBB', 'rgb(r, g, b)' or 'rgba(r, g, b, a)'. Not clamped. */
  static hexToColor(text: unknown): Rgb {
    if (typeof text !== "string") throw new AttributeError(`'${pyTypeName(text)}' object has no attribute 'strip'`);
    let value = pyStrip(text);
    if (value.startsWith("rgb")) {
      const match = RGB_FORMAT.exec(value);
      if (match) return [Number(pyInt(match[1])), Number(pyInt(match[2])), Number(pyInt(match[3]))];
      throw new ValueError(`Invalid rgb format: ${value}`);
    }
    value = value.replace(/^#+/, "");
    if ([...value].length !== 6) throw new ValueError(`Invalid hex color: ${value}`);
    const chars = [...value];
    const pair = (i: number) => Number(pyInt(chars.slice(i, i + 2).join(""), 16));
    return [pair(0), pair(2), pair(4)];
  }
}
