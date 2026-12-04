// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (_replacement_hex_to_rgb,
// _normalise_vector_replacement_input, _rematch_static_vector_replacement_records) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Colour replacements of analyze_svg: a legacy {matched_hex: replacement_hex} map, or API records
// (ColorReplacementItem). Records are plain objects; a dict is a plain object or a Map.

import { ValueError } from "../../engine/errors.ts";
import { pyInt, pyStrip } from "../../lib/py_builtins.ts";
import type { Rgb } from "./analysis.ts";

type Record_ = Record<string, unknown>;

const isDict = (value: unknown): value is Record_ | Map<unknown, unknown> =>
  value instanceof Map || (value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype);

/** Python's truthiness of JSON-like values. */
function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map) return value.size > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** `a or b or c`: the first truthy value, else the last one. */
function pyOr(...values: unknown[]): unknown {
  for (const value of values) if (truthy(value)) return value;
  return values[values.length - 1];
}

const get = (item: Record_, key: string): unknown => item[key];

/** `_replacement_hex_to_rgb`: '#rrggbb' or 'rrggbb' to RGB, else null. */
export function replacementHexToRgb(value: unknown): Rgb | null {
  if (typeof value !== "string") return null;
  let normalized = pyStrip(value).toLowerCase();
  if (normalized.startsWith("#")) normalized = normalized.slice(1);
  const chars = [...normalized];
  if (chars.length !== 6) return null;
  try {
    return [0, 2, 4].map((i) => Number(pyInt(chars.slice(i, i + 2).join(""), 16))) as Rgb;
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
}

export interface NormalisedReplacements {
  /** Targets by matched (palette) RGB, keyed "r,g,b". */
  byMatched: Map<string, Rgb>;
  /** Targets by source (quantized) RGB, keyed "r,g,b". */
  bySource: Map<string, Rgb>;
  /** The historical {matched_hex: replacement_hex} map, in order. */
  legacy: Map<string, string>;
}

const rgbKey = (rgb: Rgb) => `${rgb[0]},${rgb[1]},${rgb[2]}`;

/** `_normalise_vector_replacement_input`: splits records into matched and source targets and the legacy map. */
export function normaliseVectorReplacementInput(colorReplacements: unknown): NormalisedReplacements {
  const result: NormalisedReplacements = { byMatched: new Map(), bySource: new Map(), legacy: new Map() };
  if (isDict(colorReplacements)) {
    const entries = colorReplacements instanceof Map ? [...colorReplacements] : Object.entries(colorReplacements);
    for (const [source, target] of entries) {
      if (typeof source !== "string" || typeof target !== "string") continue;
      const [from, to] = [pyStrip(source).toLowerCase(), pyStrip(target).toLowerCase()];
      if (from && to) result.legacy.set(from, to);
    }
    return result;
  }
  if (!Array.isArray(colorReplacements)) return result;
  for (const item of colorReplacements) {
    if (!isDict(item) || item instanceof Map) continue;
    const source = pyOr(get(item, "matched"), get(item, "matched_hex"), get(item, "source"), get(item, "quantized"),
      get(item, "quantized_hex"), get(item, "selected_color"));
    const target = pyOr(get(item, "replacement_hex"), get(item, "replacement"), get(item, "replacement_color"));
    if (typeof source !== "string" || typeof target !== "string") continue;
    const [from, to] = [pyStrip(source).toLowerCase(), pyStrip(target).toLowerCase()];
    if (!from || !to) continue;
    result.legacy.set(from, to);
    const [sourceRgb, targetRgb] = [replacementHexToRgb(from), replacementHexToRgb(to)];
    // The last record wins, as in upstream.
    if (sourceRgb !== null && targetRgb !== null) result.byMatched.set(rgbKey(sourceRgb), targetRgb);
    const quantized = pyOr(get(item, "quantized"), get(item, "quantized_hex"));
    const quantizedRgb = typeof quantized === "string" ? replacementHexToRgb(quantized) : null;
    if (quantizedRgb !== null && targetRgb !== null) result.bySource.set(rgbKey(quantizedRgb), targetRgb);
  }
  return result;
}

/** What `_rematch_static_vector_replacement_records` needs from VectorProcessor. */
export interface ReplacementMatcher {
  img_processor: { lut_rgb: { data: ArrayLike<number | bigint> }; dynamic_layer_count_enabled?: unknown; solve_for_fills?: unknown };
  matchLutIndexForRgb(rgb: Rgb): [number, number];
}

/**
 * `_rematch_static_vector_replacement_records`: copies of the records whose `matched_hex` is the current LUT match
 * of their quantized colour. Anything that is not a list is returned unchanged.
 */
function parseReplacementRecords(records: unknown[]): [Record_, Rgb | null][] {
  const parsed: [Record_, Rgb | null][] = [];
  for (const item of records) {
    if (!isDict(item) || item instanceof Map) continue;
    const quantized = pyOr(get(item, "quantized"), get(item, "quantized_hex"));
    parsed.push([{ ...item }, typeof quantized === "string" ? replacementHexToRgb(quantized) : null]);
  }
  return parsed;
}

/**
 * The solve step of `_rematch_static_vector_replacement_records`: the sorted source colours of the records, which a
 * material-archive matcher solves (`solve_for_fills(sorted(source_colors))`) before they are re-matched. The solve
 * is async here, so analyzeSvg awaits it first and then calls rematchStaticVectorReplacementRecords.
 */
export function replacementSourceColorsToSolve(records: unknown, processor: ReplacementMatcher): Rgb[] {
  if (!Array.isArray(records)) return [];
  const matcher = processor.img_processor;
  if (truthy(matcher.dynamic_layer_count_enabled) || matcher.solve_for_fills === undefined) return [];
  const unique = new Map<string, Rgb>();
  for (const [, rgb] of parseReplacementRecords(records)) if (rgb !== null) unique.set(rgbKey(rgb), rgb);
  return [...unique.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
}

export function rematchStaticVectorReplacementRecords(records: unknown, processor: ReplacementMatcher): unknown {
  if (!Array.isArray(records)) return records;
  const matcher = processor.img_processor;
  if (truthy(matcher.dynamic_layer_count_enabled)) return records;
  // A material-archive matcher has solved the source colours already (replacementSourceColorsToSolve).
  const parsed = parseReplacementRecords(records);
  return parsed.map(([item, sourceRgb]) => {
    if (sourceRgb === null) return item;
    const [index] = processor.matchLutIndexForRgb(sourceRgb);
    const lut = matcher.lut_rgb.data;
    const channel = (k: number) => Number(lut[3 * index + k]!).toString(16).padStart(2, "0");
    item.matched_hex = `#${channel(0)}${channel(1)}${channel(2)}`;
    return item;
  });
}

/** `_normalise_rgb_tuple`: (r, g, b) of int(value[i]) clipped to 0..255, or null for malformed metadata. */
export function normaliseRgbTuple(value: unknown): Rgb | null {
  if (value === null || value === undefined || typeof value !== "object" || !("length" in value)) return null;
  const items = value as ArrayLike<unknown>;
  if (items.length < 3) return null;
  const out: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const item = items[i];
    let n: number;
    if (typeof item === "bigint") n = Number(item);
    else if (typeof item === "boolean") n = Number(item);
    else if (typeof item === "number" && Number.isFinite(item)) n = Math.trunc(item);
    else return null;
    out.push(Math.max(0, Math.min(255, n)));
  }
  return out as Rgb;
}

/**
 * `_project_dynamic_replacement_targets`: with the dynamic material layer count, the shapes whose source colour or
 * preflight palette match has a replacement target get that target as match_color (shallow copies). Returns the
 * shapes and the number projected.
 */
export function projectDynamicReplacementTargets<T extends Record<string, unknown>>(
  matchInputShapes: readonly T[], preflightMatchedShapes: readonly Record<string, unknown>[],
  targetsByMatched: ReadonlyMap<string, Rgb>, targetsBySource: ReadonlyMap<string, Rgb>,
): [T[], number] {
  const projected: T[] = [];
  let count = 0;
  matchInputShapes.forEach((item, index) => {
    const matchedShape = index < preflightMatchedShapes.length ? preflightMatchedShapes[index] : null;
    const matchedRgb = matchedShape !== null && matchedShape !== undefined && isDict(matchedShape)
      ? normaliseRgbTuple(matchedShape.matched_rgb) : null;
    const sourceRgb = normaliseRgbTuple(item.color);
    let replacement = sourceRgb === null ? undefined : targetsBySource.get(rgbKey(sourceRgb));
    if (replacement === undefined) replacement = matchedRgb === null ? undefined : targetsByMatched.get(rgbKey(matchedRgb));
    if (replacement === undefined) {
      projected.push(item);
      return;
    }
    projected.push({ ...item, match_color: replacement });
    count += 1;
  });
  return [projected, count];
}
