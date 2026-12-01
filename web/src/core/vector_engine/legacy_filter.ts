// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** The filters that run before the legacy parser. The SVG that the user gave is never changed. */

import { ParseError, ValueError } from "../../engine/errors.ts";
import { type Element, parse, tostring, write } from "../../lib/element_tree.ts";
import { formatGeneral, pyLower, pyStrip } from "../../lib/py_builtins.ts";
import { isVectorHandledError } from "./legacy_normalize.ts";
import { checkStack, resolvedLength, splitNumbers, splitSpaces, finiteFloat } from "./legacy_support.ts";
import { localName } from "./legacy_style.ts";

// ---------------------------------------------------------------- bytes

// Upstream's patterns match bytes, so \s, \w and \b are ASCII. Each byte becomes one character here. All
// bytes from 0x80 become characters that are neither letters nor spaces for these patterns.
const decoder = new TextDecoder("windows-1252");
const SPACE = "[ \\t\\n\\r\\f\\v]";

/** The bytes as text, with one character for each byte. */
export const bytesToText = (bytes: Uint8Array): string => decoder.decode(bytes);

const REFERENCE_TAG = new RegExp(
  `<${SPACE}*(?:[A-Za-z_][\\w.-]*:)?` +
    "(?:defs|clipPath|mask|pattern|linearGradient|radialGradient|symbol|style|use)\\b",
  "i",
);
const UNSUPPORTED_OPEN_TAG = new RegExp(
  `<${SPACE}*(?:(?:[A-Za-z_][\\w.-]*):)?(?!svg\\b|path\\b)[A-Za-z_][\\w.-]*\\b`,
  "i",
);
const PATH_TAG_PREFIX = /^<(?:[A-Za-z_][\w.-]*:)?path\b/i;
const GAP_FILLER_CLASS = new RegExp(
  `\\bclass${SPACE}*=${SPACE}*(['"])[^'"]*\\bqq3d-gap-filler\\b[^'"]*\\1`,
  "i",
);
const FILL_NONE = new RegExp(`\\bfill${SPACE}*=${SPACE}*(['"])${SPACE}*none${SPACE}*\\1`, "i");
const ID_ATTRIBUTE = new RegExp(`\\bid${SPACE}*=`, "i");
const TRAILING_SPACE = new RegExp(`${SPACE}+$`);
const COMMON_PREFIX = '<path class="qq3d-gap-filler" d="';
const COMMON_FILL_STROKE = '" fill="none" stroke="';
const COMMON_SUFFIX = '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" ' +
  'vector-effect="non-scaling-stroke"/>';
const COMMON_QUOTES = 16;

/** `_SVG_DIRECT_UNSUPPORTED_OPEN_TAG_RE.search(payload)`. */
export const hasUnsupportedTag = (payload: string): boolean => UNSUPPORTED_OPEN_TAG.test(payload);
/** `_SVG_FAST_FILTER_REFERENCE_TAG_RE.search(payload)`. */
export const hasReferenceTag = (payload: string): boolean => REFERENCE_TAG.test(payload);

/** `_is_common_generated_gap_filler_path_tag`: the exact layout that Lumina generates. */
function isCommonGapFiller(tag: string, stripped: string): boolean {
  return tag.startsWith(COMMON_PREFIX) && stripped.endsWith(COMMON_SUFFIX) &&
    stripped.slice(-256).includes(COMMON_FILL_STROKE) && stripped.split('"').length - 1 === COMMON_QUOTES;
}

/** `_fast_filtered_gap_filler_svg_payload`. `text` is `bytesToText(payload)`. */
export function fastFilteredPayload(payload: Uint8Array, text = bytesToText(payload)): Uint8Array | null {
  const marker = "qq3d-gap-filler";
  if (!text.includes(marker) || !text.includes("fill")) return null;
  if (text.includes("data-lumina-origin") || text.includes("url(#")) return null;
  if (hasReferenceTag(text)) return null;

  const kept: [start: number, end: number][] = [];
  let lastEnd = 0;
  let searchFrom = 0;
  for (;;) {
    const markerAt = text.indexOf(marker, searchFrom);
    if (markerAt < 0) break;
    const tagStart = text.lastIndexOf("<", markerAt);
    const tagEnd = text.indexOf(">", markerAt);
    if (tagStart < 0 || tagEnd < 0) {
      searchFrom = markerAt + marker.length;
      continue;
    }
    const tag = text.slice(tagStart, tagEnd + 1);
    const stripped = tag.replace(TRAILING_SPACE, "");
    if (
      isCommonGapFiller(tag, stripped) ||
      (PATH_TAG_PREFIX.test(tag) && stripped.endsWith("/>") && GAP_FILLER_CLASS.test(tag) && FILL_NONE.test(tag) &&
        !ID_ATTRIBUTE.test(tag))
    ) {
      kept.push([lastEnd, tagStart]);
      lastEnd = tagEnd + 1;
    }
    searchFrom = tagEnd + 1;
  }
  if (kept.length === 0) return null;
  // A tag that contains the end of an earlier removed tag starts before it. Python slices are empty then.
  kept.push([lastEnd, payload.length]);
  const out = new Uint8Array(kept.reduce((size, [start, end]) => size + Math.max(0, end - start), 0));
  let offset = 0;
  for (const [start, end] of kept) {
    if (end <= start) continue;
    out.set(payload.subarray(start, end), offset);
    offset += end - start;
  }
  return out;
}

// ---------------------------------------------------------------- XML

/** The size of a user coordinate system. */
export type Size = readonly [width: number, height: number];

/** `_view_box_user_size`, without a fallback. */
function viewBoxSize(element: Element): Size | null {
  const values = splitNumbers(pyStrip(element.get("viewBox") ?? "")).map((token) => finiteFloat(token, null));
  if (values.length !== 4 || values.includes(null)) return null;
  const [, , width, height] = values as number[];
  return width! > 0 && height! > 0 ? [width!, height!] : null;
}

/** Replaces percentages of x, y, width and height. Returns how many. */
function resolvePercentages(element: Element, [width, height]: Size, frames: number): number {
  let count = 0;
  for (const [name, reference] of [["x", width], ["width", width], ["y", height], ["height", height]] as const) {
    const raw = pyStrip(element.get(name) ?? "");
    if (!raw.endsWith("%")) continue;
    checkStack(frames + 2);
    const resolved = resolvedLength(raw, reference, null);
    if (resolved === null) continue;
    element.set(name, formatGeneral(resolved, 12));
    count += 1;
  }
  return count;
}

/** `_resolve_use_percentages`. `frames` includes the current call. */
function resolveUsePercentages(element: Element, root: Element, size: Size, frames: number): number {
  checkStack(frames + 1);
  const tag = localName(element);
  if (tag === "clipPath") return 0;
  let count = 0;
  if (tag === "svg" && element !== root) count += resolvePercentages(element, size, frames);

  let childSize = size;
  if (tag === "svg" || tag === "symbol") {
    checkStack(frames + 3);
    childSize = viewBoxSize(element) ?? [
      resolvedLength(element.get("width"), size[0], size[0]),
      resolvedLength(element.get("height"), size[1], size[1]),
    ];
  }
  if (tag === "use") count += resolvePercentages(element, size, frames);
  for (const child of [...element]) count += resolveUsePercentages(child, root, childSize, frames + 1);
  return count;
}

const REFERENCE_TAGS = new Set([
  "defs", "clipPath", "mask", "pattern", "linearGradient", "radialGradient", "symbol", "style", "use",
]);
export const isReferenceTag = (tag: string): boolean => REFERENCE_TAGS.has(tag);

/** `_remove_ignored_paths`. Returns how many paths were removed. */
function removeIgnoredPaths(parent: Element, frames: number): number {
  checkStack(frames);
  let count = 0;
  for (const child of [...parent]) {
    checkStack(frames + 1);
    if (
      localName(child) === "path" && pyLower(pyStrip(child.get("fill") ?? "")) === "none" && child.get("id") === null
    ) {
      parent.remove(child);
      count += 1;
      continue;
    }
    count += removeIgnoredPaths(child, frames + 1);
  }
  return count;
}

export interface FilteredSource {
  /** The document, with the same changes as `source`. Null when it was not parsed. */
  root: Element | null;
  /** The bytes to parse instead of the original ones, or null for the original ones. */
  source: Uint8Array | null;
}

/**
 * `_filtered_svg_source_for_vector_parse`. `callerDepth` is the number of active Python functions where upstream
 * calls it. As upstream, it does not handle ParseError or RecursionError.
 */
export function filteredSource(svg: Uint8Array, expandStrokeToFill: boolean, callerDepth = 2): FilteredSource {
  if (!expandStrokeToFill) {
    const source = fastFilteredPayload(svg);
    if (source !== null) return { root: null, source };
  }
  let root: Element;
  try {
    root = parse(svg);
  } catch (error) {
    if (isVectorHandledError(error)) return { root: null, source: null };
    throw error;
  }

  const frames = callerDepth + 1;
  const rootSize = viewBoxSize(root) ?? [
    resolvedLength(root.get("width"), 100, 100),
    resolvedLength(root.get("height"), 100, 100),
  ];
  const resolved = resolveUsePercentages(root, root, rootSize, frames + 1);
  const resolvedSource = resolved > 0 ? tostring(root, frames) : null;
  if (expandStrokeToFill) return { root, source: resolvedSource };
  for (const element of root.iter()) if (isReferenceTag(localName(element))) return { root, source: resolvedSource };
  if (removeIgnoredPaths(root, frames + 1) === 0) return { root, source: resolvedSource };
  return { root, source: tostring(root, frames) };
}

/**
 * `_surface_svg_source`: the artwork of a model surface without the gap lines that Lumina generates. Returns the
 * same bytes when there are none. `callerDepth` is the number of active Python functions where upstream enters
 * the context.
 */
export function surfaceSource(svg: Uint8Array, callerDepth = 2): Uint8Array {
  let root: Element;
  try {
    root = parse(svg);
  } catch (error) {
    if (error instanceof ParseError) throw new ValueError("Invalid surface artwork SVG.");
    throw error;
  }
  let removed = false;
  for (const parent of root.iter()) {
    for (const child of [...parent]) {
      if (
        localName(child) === "path" && splitSpaces(child.get("class") ?? "").includes("qq3d-gap-filler") &&
        pyLower(pyStrip(child.get("fill") ?? "")) === "none" && child.get("id") === null
      ) {
        parent.remove(child);
        removed = true;
      }
    }
  }
  // `__enter__` of contextlib and the generator are two more functions.
  return removed ? write(root, callerDepth + 2) : svg;
}
