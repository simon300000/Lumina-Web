// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/pipeline_utils.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// load_piece_boundary is in piece_boundary.ts.
// Not ported yet: detect_lut_color_mode and _resolve_color_mode_from_size (they need ColorMode), and
// detect_image_type (it needs config.ModelingMode, and the only caller is a re-export in core/converter.py).
//
// Floats are plain numbers (a PyFloat does not survive structuredClone); whoever writes JSON text decides
// between 1 and 1.0 from the field. Tuples are arrays. Dicts are plain objects, except where the order of
// keys that look like numbers matters: generate_auto_height_map returns a Map. An input PyFloat is accepted
// as a number and never put in a result.

import { getLogger } from "../../api/structured_logging";
import {
  AttributeError, KeyError, NotImplementedError, OSError, OverflowError, PyTypeError, ValueError,
} from "../../engine/errors";
import { argsort, argsortStable, negative } from "../../lib/np_sort";
import { sum } from "../../lib/np_reduce";
import {
  pyBool, pyFloatValue, pyGet, pyGetItem, pyInt, pyLower, pyRound, pyStrip, pyTypeName,
} from "../../lib/py_builtins";
import { PyFloat } from "../../lib/python_json";
import type { ImageArray } from "../../lib/types";
import { asUint8Image, copyValue, indexMismatch, isDict, iterate, setItem, toImage } from "./pipeline_context";
import { countVisibleRgb } from "./processing_ops/color_histogram";
import { LUTManager } from "../../utils/lut_manager";

const log = getLogger("core.pipeline.pipeline_utils");

type Int = number | bigint;

/** The size of the tiles of count_visible_rgb. */
const COUNT_TILE_EDGE = 512;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** An int as a number, or as a bigint if a number could not hold it. */
function intValue(value: bigint): Int {
  return value <= MAX_SAFE && value >= -MAX_SAFE ? Number(value) : value;
}

/** `f"{value:02x}"`: the sign counts for the width. */
function hex02(value: bigint): string {
  const minus = value < 0n;
  return (minus ? "-" : "") + (minus ? -value : value).toString(16).padStart(minus ? 1 : 2, "0");
}

/** `int(h[start:start + 2], 16)`, slicing by code points. */
function hexPair(points: string[], start: number): number {
  return Number(pyInt(points.slice(start, start + 2).join(""), 16));
}

/** `s.strip().lstrip("#")`. */
const stripHash = (text: string): string => pyStrip(text).replace(/^#+/, "");

// ========== Colour functions ==========

/** `"#rrggbb"` from three values; they are converted with int(). */
export function rgbToHex(rgb: unknown): string {
  const values = iterate(rgb).map((item) => pyInt(item));
  if (values.length < 3) throw new ValueError(`not enough values to unpack (expected 3, got ${values.length})`);
  if (values.length > 3) throw new ValueError("too many values to unpack (expected 3)");
  return `#${hex02(values[0]!)}${hex02(values[1]!)}${hex02(values[2]!)}`;
}

/** (R, G, B) from `#RRGGBB`. */
export function hexToRgbTuple(hexColor: unknown): [number, number, number] {
  if (typeof hexColor !== "string") throw new ValueError("hex_color must be a string");
  let h = pyLower(pyStrip(hexColor));
  if (h.startsWith("#")) h = h.slice(1);
  const points = Array.from(h);
  if (points.length !== 6) throw new ValueError(`invalid hex color: ${hexColor}`);
  return [hexPair(points, 0), hexPair(points, 2), hexPair(points, 4)];
}

function luminance(hexColor: unknown): number {
  if (typeof hexColor !== "string") {
    throw new AttributeError(`'${pyTypeName(hexColor)}' object has no attribute 'lstrip'`);
  }
  const points = Array.from(hexColor.replace(/^#+/, ""));
  const r = hexPair(points, 0);
  const g = hexPair(points, 2);
  const b = hexPair(points, 4);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** Y = 0.299 R + 0.587 G + 0.114 B of `#RRGGBB` (0 to 255). */
export function calculateLuminance(hexColor: unknown): number {
  return luminance(hexColor);
}

export interface PaletteEntry {
  color: [number, number, number];
  hex: string;
  count: number;
  /** A float in upstream. */
  percentage: number;
}

/**
 * NumPy compares each tile of the image with the same tile of the mask, and fails at the first one that
 * differs. Where the image is larger than the mask but the tiles are equal, the rest is not looked at.
 */
function checkMaskTiles(rgb: ImageArray, mask: ImageArray): void {
  for (let y = 0; y < mask.height; y += COUNT_TILE_EDGE) {
    for (let x = 0; x < mask.width; x += COUNT_TILE_EDGE) {
      const rows = Math.min(mask.height, y + COUNT_TILE_EDGE) - y;
      const columns = Math.min(mask.width, x + COUNT_TILE_EDGE) - x;
      const rgbRows = Math.max(0, Math.min(rgb.height, y + COUNT_TILE_EDGE) - y);
      const rgbColumns = Math.max(0, Math.min(rgb.width, x + COUNT_TILE_EDGE) - x);
      if (rgbRows !== rows) throw indexMismatch(0, rgbRows, rows);
      if (rgbColumns !== columns) throw indexMismatch(1, rgbColumns, columns);
    }
  }
}

/** The part of the image that the mask covers, as an image with the size of the mask. */
function coveredBy(rgb: ImageArray, mask: ImageArray): ImageArray {
  if (rgb.height === mask.height && rgb.width === mask.width) return rgb;
  const { channels } = rgb;
  const data = new Uint8Array(mask.height * mask.width * channels);
  for (let y = 0; y < mask.height; y++) {
    data.set(rgb.data.subarray(y * rgb.width * channels, (y * rgb.width + mask.width) * channels), y * mask.width * channels);
  }
  return { data, height: mask.height, width: mask.width, channels };
}

/** The colours of the solid pixels of `matched_rgb`, most frequent first (equal counts in colour order). */
export function extractColorPalette(previewCache: unknown): PaletteEntry[] {
  if (previewCache === null || previewCache === undefined) return [];
  const rawRgb = pyGet(previewCache, "matched_rgb");
  const rawMask = pyGet(previewCache, "mask_solid");
  // Either array form (toImage).
  const maskSolid = rawMask === null || rawMask === undefined ? null : toImage(rawMask);
  if (rawRgb === null || rawRgb === undefined || maskSolid === null || maskSolid === undefined) return [];
  // np.asarray(matched_rgb[..., :3], dtype=np.uint8): an ImageArray, or { dtype, shape, data }.
  const matchedRgb = asUint8Image(rawRgb);
  if (matchedRgb.channels < 3) throw new NotImplementedError("matched_rgb must have at least 3 channels");

  checkMaskTiles(matchedRgb, maskSolid);
  const { colors, counts } = countVisibleRgb(coveredBy(matchedRgb, maskSolid), maskSolid);
  let totalSolid = 0;
  for (const count of counts) totalSolid += count;
  if (totalSolid === 0) return [];

  const palette: PaletteEntry[] = [];
  for (const index of argsortStable(negative(counts))) {
    const count = counts[index]!;
    const r = colors[index * 3]!;
    const g = colors[index * 3 + 1]!;
    const b = colors[index * 3 + 2]!;
    palette.push({
      color: [r, g, b],
      hex: `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`,
      count,
      percentage: pyRound((count / totalSolid) * 100, 2),
    });
  }
  return palette;
}

/** Python's `min` and `max` of floats keep the first of equal values and ignore a NaN that is not first. */
const pyMin = (values: number[]): number => values.reduce((best, x) => (x < best ? x : best));
const pyMax = (values: number[]): number => values.reduce((best, x) => (x > best ? x : best));

/** A number as Python adds it: a bool counts as 0 or 1. */
const asNumber = (value: number | bigint | boolean | PyFloat): number =>
  value instanceof PyFloat ? value.value : Number(value);

/** `substring in mode`: for a str, a list or a dict. */
function modeHas(mode: unknown, text: string): boolean {
  if (typeof mode === "string") return mode.includes(text);
  if (Array.isArray(mode)) return mode.includes(text);
  if (isDict(mode)) return Object.prototype.hasOwnProperty.call(mode, text);
  throw new PyTypeError(`argument of type '${pyTypeName(mode)}' is not iterable`);
}

/**
 * Height of each colour by its luminance, min-max normalised to [baseThickness, maxReliefHeight] and
 * rounded to 0.1 mm (at least 0.08). The dict is a Map, in the order of first appearance.
 */
export function generateAutoHeightMap(
  colorList: unknown,
  mode: unknown,
  baseThickness: number | bigint | boolean | PyFloat,
  maxReliefHeight: number | bigint | boolean | PyFloat,
): Map<string, number> {
  if (!pyBool(colorList)) return new Map();
  const base = asNumber(baseThickness);
  const maximum = asNumber(maxReliefHeight);

  const colorLuminance: [string, number][] = [];
  for (const color of iterate(colorList)) colorLuminance.push([color, luminance(color)]);
  const luminances = colorLuminance.map(([, value]) => value);
  const yMin = pyMin(luminances);
  const yMax = pyMax(luminances);

  const heights = new Map<string, number>();
  if (yMax === yMin) {
    const averageHeight = (base + maximum) / 2.0;
    for (const [color] of colorLuminance) heights.set(color, pyRound(averageHeight, 1));
    log.info("Auto height map used average height", {
      event: "auto_height_map_average_used",
      color_count: iterate(colorList).length,
      average_height_mm: pyRound(averageHeight, 3),
    });
    return heights;
  }

  const deltaZ = maximum - base;
  for (const [color, value] of colorLuminance) {
    const normalized = (value - yMin) / (yMax - yMin);
    const ratio = modeHas(mode, "深色凸起") || modeHas(mode, "Darker Higher") ? 1.0 - normalized : normalized;
    const raw = base + ratio * deltaZ;
    const height = raw > 0.08 ? raw : 0.08;
    heights.set(color, pyRound(height, 1));
  }
  const values = [...heights.values()].map(asNumber);
  log.info("Auto height map generated", {
    event: "auto_height_map_generated",
    color_count: iterate(colorList).length,
    mode,
    luminance_min: pyRound(yMin, 3),
    luminance_max: pyRound(yMax, 3),
    height_min_mm: pyRound(pyMin(values), 3),
    height_max_mm: pyRound(pyMax(values), 3),
    height_span_mm: pyRound(pyMax(values) - pyMin(values), 3),
  });
  return heights;
}

// ========== Cache helper ==========

/**
 * Makes sure that `cache.quantized_image` is there: the one in `debug_data`, or a copy of `matched_rgb`.
 * The cache is changed and returned.
 */
export function ensureQuantizedImageInCache<T extends Record<string, any>>(cache: T): T {
  if (pyGet(cache, "quantized_image") !== null && pyGet(cache, "quantized_image") !== undefined) return cache;
  const debugData = pyGet(cache, "debug_data");
  const dbg = pyBool(debugData) ? debugData : {};
  let q = pyGet(dbg, "quantized_image");
  if (q === null || q === undefined) q = copyValue(pyGetItem(cache, "matched_rgb"));
  setItem(cache, "quantized_image", q);
  return cache;
}

// ========== Click selection and colour recommendations ==========

export interface LutColor {
  color: Int[];
  hex: string;
}

/** `np.array(value, dtype=np.float64)` for a colour: a number, a string, None (NaN) or a flat list. */
function toFloatBase(value: unknown): { values: number[]; scalar: boolean } {
  if (value === null || value === undefined) return { values: [NaN], scalar: true };
  if (Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))) {
    const items = iterate(value);
    if (items.some((item) => Array.isArray(item) || ArrayBuffer.isView(item))) {
      throw new ValueError(
        "setting an array element with a sequence. The requested array has an inhomogeneous shape " +
          `after 1 dimensions. The detected shape was (${items.length},) + inhomogeneous part.`,
      );
    }
    return { values: items.map((item) => (item === null || item === undefined ? NaN : pyFloatValue(item))), scalar: false };
  }
  return { values: [pyFloatValue(value)], scalar: true };
}

/** `[:top_k]` of a list of any length. */
function sliceEnd(topK: unknown): number | undefined {
  if (topK === null || topK === undefined) return undefined;
  if (typeof topK === "boolean") return topK ? 1 : 0;
  if (typeof topK === "bigint") return Number(topK);
  if (typeof topK === "number" && Number.isInteger(topK)) return topK;
  throw new PyTypeError("slice indices must be integers or None or have an __index__ method");
}

/**
 * The `topK` colours of a LUT that are nearest to `baseRgb` (Euclidean distance in RGB). A colour is a dict
 * with "color" and/or "hex", or a (label, "#rrggbb") pair. Ties are in the order of NumPy's argsort, which
 * is not stable.
 */
export function recommendLutColorsByRgb(baseRgb: unknown, lutColors: unknown, topK: unknown = 10): LutColor[] {
  if (!pyBool(lutColors)) return [];

  const normalized: LutColor[] = [];
  for (const c of iterate(lutColors)) {
    if (isDict(c)) {
      let color = pyGet(c, "color");
      const hexColor = pyGet(c, "hex");
      if (color === null && typeof hexColor === "string" && Array.from(stripHash(hexColor)).length === 6) {
        const h = Array.from(stripHash(hexColor));
        color = [hexPair(h, 0), hexPair(h, 2), hexPair(h, 4)];
      }
      if (color !== null && color !== undefined && typeof hexColor === "string") {
        normalized.push({ color: iterate(color).map((v) => intValue(pyInt(v))), hex: pyLower(hexColor) });
      }
      continue;
    }
    if (Array.isArray(c) && c.length >= 2 && typeof c[1] === "string") {
      const h = Array.from(stripHash(c[1]));
      if (h.length !== 6) continue;
      normalized.push({ color: [hexPair(h, 0), hexPair(h, 2), hexPair(h, 4)], hex: `#${pyLower(h.join(""))}` });
    }
  }
  if (normalized.length === 0) return [];

  // arr = np.array(colours, dtype=float64); b = np.array(base_rgb, dtype=float64); arr - b broadcasts.
  const n = normalized.length;
  const width = normalized[0]!.color.length;
  if (normalized.some((c) => c.color.length !== width)) {
    throw new ValueError(
      "setting an array element with a sequence. The requested array has an inhomogeneous shape " +
        `after 1 dimensions. The detected shape was (${n},) + inhomogeneous part.`,
    );
  }
  const base = toFloatBase(baseRgb);
  const m = base.scalar ? null : base.values.length;
  let columns = width;
  if (m !== null) {
    if (m === width) columns = width;
    else if (width === 1) columns = m;
    else if (m === 1) columns = width;
    else throw new ValueError(`operands could not be broadcast together with shapes (${n},${width}) (${m},) `);
  }
  const squares = new Float64Array(n * columns);
  for (let i = 0; i < n; i++) {
    const color = normalized[i]!.color;
    for (let j = 0; j < columns; j++) {
      const a = Number(color[width === 1 ? 0 : j]);
      const b = base.scalar || m === 1 ? base.values[0]! : base.values[j]!;
      const difference = a - b;
      squares[i * columns + j] = difference * difference;
    }
  }
  const totals = sum({ data: squares, shape: [n, columns] }, 1);
  const distance = new Float64Array(n);
  for (let i = 0; i < n; i++) distance[i] = Math.sqrt(totals[i]!);
  const order = Array.from(argsort(distance)).slice(0, sliceEnd(topK));
  return order.map((i) => normalized[i]!);
}

/** The quantised and the matched colour of a click as hex text, with the scope of the selection. */
export function buildSelectionMeta(qRgb: unknown, mRgb: unknown, scope: unknown = "region") {
  return {
    selected_quantized_hex: rgbToHex(qRgb),
    selected_matched_hex: rgbToHex(mRgb),
    selection_scope: scope,
  };
}

/** `a & b` for masks of one channel, with NumPy's broadcasting. A new array. */
function maskAnd(a: ImageArray | null | undefined, b: ImageArray | null | undefined): ImageArray {
  if (a === null || a === undefined || b === null || b === undefined) {
    throw new PyTypeError(
      `unsupported operand type(s) for &: '${a === null || a === undefined ? "NoneType" : "bool"}' ` +
        `and '${b === null || b === undefined ? "NoneType" : "bool"}'`,
    );
  }
  if (a.channels !== 1 || b.channels !== 1) throw new NotImplementedError("masks must have one channel");
  const dim = (x: number, y: number): number | null => (x === y ? x : x === 1 ? y : y === 1 ? x : null);
  const height = dim(a.height, b.height);
  const width = dim(a.width, b.width);
  if (height === null || width === null) {
    throw new ValueError(
      `operands could not be broadcast together with shapes (${a.height},${a.width}) (${b.height},${b.width}) `,
    );
  }
  const data = new Uint8Array(height * width);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const left = (a.height === 1 ? 0 : y) * a.width + (a.width === 1 ? 0 : x);
      const right = (b.height === 1 ? 0 : y) * b.width + (b.width === 1 ? 0 : x);
      data[y * width + x] = a.data[left] !== 0 && b.data[right] !== 0 ? 1 : 0;
    }
  }
  return { data, height, width, channels: 1 };
}

/** The highlight mask: the region if the scope is "region" and there is one, else all pixels of the colour. */
export function resolveHighlightMask(
  colorMatch: ImageArray | null,
  maskSolid: ImageArray | null,
  regionMask: ImageArray | null = null,
  scope: unknown = "global",
): ImageArray {
  if (scope === "region" && regionMask !== null && regionMask !== undefined) return maskAnd(regionMask, maskSolid);
  return maskAnd(colorMatch, maskSolid);
}

/** Recommendations by the quantised colour and by the matched colour. */
export function buildDualRecommendations(qRgb: unknown, mRgb: unknown, lutColors: unknown, topK: unknown = 10) {
  return {
    by_quantized: recommendLutColorsByRgb(qRgb, lutColors, topK),
    by_matched: recommendLutColorsByRgb(mRgb, lutColors, topK),
  };
}

/** (display colour, internal colour) after a click: the matched colour is shown, the quantised one is used. */
export function resolveClickSelectionHexes(cache: unknown, defaultHex: unknown): [string | null, string | null] {
  const source = pyBool(cache) ? cache : {};
  const cachedQ = pyGet(source, "selected_quantized_hex");
  const cachedM = pyGet(source, "selected_matched_hex");
  const fallback = typeof defaultHex === "string" ? defaultHex : null;
  const q = typeof cachedQ === "string" ? cachedQ : fallback;
  const m = typeof cachedM === "string" ? cachedM : q;
  return [m, q];
}

/** An entry of extract_lut_available_colors: the colour as Python ints, and "#rrggbb". */
export interface LutAvailableColor {
  color: [number, number, number];
  hex: string;
}

/** int(x) of a NumPy scalar, as a bigint. */
function pyIntOf(value: number | bigint): bigint {
  if (typeof value === "bigint") return value;
  if (Number.isNaN(value)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(value)) throw new OverflowError("cannot convert float infinity to integer");
  return BigInt(Math.trunc(value));
}

/**
 * extract_lut_available_colors: the unique colours of a LUT (LUTManager.loadLutWithMetadata, any format),
 * as np.unique(rows, axis=0), then stably sorted by r + g + b (dark to light). [] for an empty path or a
 * LUT that cannot be read (OSError, ValueError, TypeError, KeyError).
 */
export async function extractLutAvailableColors(lutPath: string): Promise<LutAvailableColor[]> {
  if (!lutPath) return [];
  try {
    const { rgb } = await LUTManager.loadLutWithMetadata(lutPath);
    const data = rgb.data as ArrayLike<number | bigint>;
    if (!ArrayBuffer.isView(data) || rgb.dtype === "bool") {
      throw new PyTypeError(`unique rows are not supported for dtype ${rgb.dtype}`);
    }
    if (data.length % 3 !== 0) throw new ValueError(`cannot reshape array of size ${data.length} into shape (3)`);
    const count = data.length / 3;
    log.debug("Loading LUT colors", { event: "lut_colors_loading", lut_path: lutPath, color_count: count });

    // np.unique(axis=0): rows sorted lexicographically, NaN last, duplicates removed.
    const cmp = (a: number | bigint, b: number | bigint): number => {
      const an = typeof a === "number" && Number.isNaN(a);
      const bn = typeof b === "number" && Number.isNaN(b);
      if (an || bn) return an === bn ? 0 : an ? 1 : -1;
      return a < b ? -1 : a > b ? 1 : 0;
    };
    const rows = Array.from({ length: count }, (_, i) => i).sort((i, j) =>
      cmp(data[i * 3]!, data[j * 3]!) || cmp(data[i * 3 + 1]!, data[j * 3 + 1]!) || cmp(data[i * 3 + 2]!, data[j * 3 + 2]!));
    const unique: number[] = [];
    for (const row of rows) {
      const last = unique[unique.length - 1];
      const same = last !== undefined && [0, 1, 2].every((c) => {
        const a = data[last * 3 + c]!;
        const b = data[row * 3 + c]!;
        // np.unique compares rows bytewise, so NaN rows with the same bits are equal.
        return a === b || (typeof a === "number" && Number.isNaN(a) && Number.isNaN(b as number));
      });
      if (!same) unique.push(row);
    }

    const colors = unique.map((row) => {
      const [r, g, b] = [0, 1, 2].map((c) => pyIntOf(data[row * 3 + c]!));
      return { r, g, b };
    });
    const entries = colors
      .map(({ r, g, b }) => ({ sum: r + g + b, entry: {
        color: [Number(r), Number(g), Number(b)] as [number, number, number],
        hex: `#${hex02(r)}${hex02(g)}${hex02(b)}`,
      } }))
      .sort((a, b) => (a.sum < b.sum ? -1 : a.sum > b.sum ? 1 : 0))
      .map(({ entry }) => entry);

    const extra: Record<string, unknown> = { event: "lut_colors_loaded", lut_path: lutPath, color_count: count };
    if (unique.length !== count) extra.unique_count = unique.length;
    log.info("LUT colors loaded", extra);
    return entries;
  } catch (error) {
    if (![OSError, ValueError, PyTypeError, KeyError].some((type) => error instanceof type)) throw error;
    log.warning("Failed to extract LUT colors", {
      event: "lut_colors_extraction_failed", lut_path: lutPath,
      error_type: (error as Error).name, error_message: (error as Error).message,
    });
    return [];
  }
}

/** get_lut_color_choices: (label, hex) pairs for a dropdown. */
export async function getLutColorChoices(lutPath: string): Promise<[string, string][]> {
  const colors = await extractLutAvailableColors(lutPath);
  return colors.map(({ hex, color: [r, g, b] }) => [`■ ${hex} (R:${r} G:${g} B:${b})`, hex]);
}
