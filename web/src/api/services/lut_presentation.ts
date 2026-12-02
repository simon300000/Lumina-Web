// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/services/lut_presentation.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Session-free LUT presentation helpers used by the LUT router.
//
// Paths: library paths (`lut-preset/...`) and bundled data paths are relative here, where upstream has absolute
// paths. Engine temporary files (`<engine id>/...`) take the place of upstream's absolute paths outside the
// known roots, so they get opaque references like those.
import { LUTMetadata, getCapabilities, getSchemaVersion } from "../../config/lut_metadata";
import { LUTMerger } from "../../core/lut_merger";
import {
  REFERENCE_DB_ROOT, REFERENCE_FORWARD_MODEL_ROOT, REFERENCE_MODEL_PACK_ROOT, resolveRelativePath, rethrowSiteErrors,
} from "../../core/native_reference";
import { AttributeError, PyTypeError, ValueError } from "../../engine/errors";
import { getEngineId } from "../../engine/storage";
import type { NpyArray } from "../../lib/npy";
import { pyBool, pyInt, pyLower, pyStrip, pyTypeName } from "../../lib/py_builtins";
import { PyFloat } from "../../lib/python_json";
import { LUTManager } from "../../utils/lut_manager";
import { LutInfoResponseV2, PaletteEntrySchema } from "../schemas/lut";

/**
 * Canonical hex for the well-known primary / secondary channel names used by ChromaPrint-style palettes. Applied
 * as a last-resort fallback when neither `palette[c].hex_color` nor the LUT's pure-stack recipe yields a colour.
 */
const CANONICAL_PRIMARY_HEX: Record<string, string> = {
  cyan: "#00B7EB",
  magenta: "#E6007E",
  yellow: "#FFD400",
  black: "#111111",
  white: "#F5F5F5",
  red: "#E53935",
  green: "#43A047",
  blue: "#1E88E5",
  orange: "#FB8C00",
  purple: "#8E24AA",
  pink: "#EC407A",
  gray: "#9E9E9E",
  grey: "#9E9E9E",
  brown: "#795548",
};

type Json = Record<string, unknown>;

/**
 * Python dicts (`Map`), `PyFloat` and int values as plain JSON values for a response. Python keeps the order of
 * all keys; a plain object puts keys that look like array indexes first.
 */
export function toPlainJson(value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(toPlainJson);
  if (value instanceof Map) {
    return Object.fromEntries([...value].map(([key, item]) => [String(key), toPlainJson(item)]));
  }
  if (value !== null && typeof value === "object" && !ArrayBuffer.isView(value)) {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toPlainJson(item)]));
    }
  }
  return value;
}

/** `dict.get` for a plain object or a `Map`. */
function get(dict: unknown, key: string, fallback: unknown = null): unknown {
  if (dict instanceof Map) return dict.has(key) ? dict.get(key) : fallback;
  if (dict === null || typeof dict !== "object" || Array.isArray(dict)) {
    throw new AttributeError(`'${pyTypeName(dict)}' object has no attribute 'get'`);
  }
  return Object.hasOwn(dict, key) ? (dict as Json)[key] : fallback;
}

/** Iterate a list value like Python `for x in value` (only lists occur here). */
function items(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  throw new PyTypeError(`'${pyTypeName(value)}' object is not iterable`);
}

/** Normalize legacy/internal color mode labels for public API responses. Non-strings are returned unchanged. */
export function canonicalizePublicColorMode(colorMode: unknown): unknown {
  if (typeof colorMode !== "string") return colorMode;
  return LUTManager.canonicalizeLegacyColorMode(colorMode) || pyStrip(colorMode);
}

/** Canonicalize color-mode fields inside a source-catalog dict (plain JSON). */
export function canonicalizeSourceCatalogColorModes(catalog: Json): Json {
  const legacyGroups = items(get(catalog, "legacy_groups", [])).map((group) => ({
    ...(group as Json),
    items: items(get(group, "items", [])).map((item) => ({
      ...(item as Json),
      color_mode: canonicalizePublicColorMode(get(item, "color_mode")),
    })),
  }));
  const nativeBrandGroups = items(get(catalog, "native_brand_groups", [])).map((group) => ({
    ...(group as Json),
    db_options: items(get(group, "db_options", [])).map((option) => ({
      ...(option as Json),
      color_mode: canonicalizePublicColorMode(get(option, "color_mode")),
    })),
  }));
  return { ...catalog, legacy_groups: legacyGroups, native_brand_groups: nativeBrandGroups };
}

function publicLutReferenceRoots(): [publicRoot: string, root: string][] {
  return [
    ["lut-preset", LUTManager.LUT_PRESET_DIR],
    ["reference-db", REFERENCE_DB_ROOT],
    ["reference-pack", REFERENCE_MODEL_PACK_ROOT],
    ["reference-model", REFERENCE_FORWARD_MODEL_ROOT],
  ];
}

/** `(PureWindowsPath(path).suffix or Path(path).suffix).lower()` */
function lutReferenceSuffix(pathText: string): string {
  const suffixOf = (name: string) => {
    const dot = name.lastIndexOf(".");
    return dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
  };
  const windowsName = pathText.replace(/^[A-Za-z]:/, "").split(/[\\/]/).at(-1)!;
  const posixName = pathText.split("/").at(-1)!;
  return pyLower(suffixOf(windowsName) || suffixOf(posixName));
}

const OPAQUE_CACHE_SIZE = 512;
const opaqueReferences = new Map<string, string>();

/** `lru_cache(maxsize=512)`: the same path keeps its reference while it is cached. */
function opaqueLutReference(pathText: string): string {
  const cached = opaqueReferences.get(pathText);
  if (cached !== undefined) {
    opaqueReferences.delete(pathText);
    opaqueReferences.set(pathText, cached);
    return cached;
  }
  const reference = `lut-ref/${crypto.randomUUID().replaceAll("-", "")}${lutReferenceSuffix(pathText)}`;
  opaqueReferences.set(pathText, reference);
  if (opaqueReferences.size > OPAQUE_CACHE_SIZE) opaqueReferences.delete(opaqueReferences.keys().next().value!);
  return reference;
}

/** An absolute path upstream; here also a path in the engine's file storage. */
function isAbsolutePathLike(pathText: string): boolean {
  const normalized = pyStrip(pathText);
  return (
    normalized.startsWith("/") || normalized.startsWith("\\") || pathText.startsWith("/") ||
    /^[A-Za-z]:/.test(pathText) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(pathText) ||
    pathText.startsWith(`${getEngineId()}/`)
  );
}

function safeRelativeLutReference(pathText: string): string | null {
  let normalized = pyStrip(pathText.replaceAll("\\", "/"));
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  const parts = normalized.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === ".." || part.startsWith("~"))) return null;
  return parts.join("/");
}

/** `relative.as_posix().strip("/")` of `path.relative_to(root)`, or null when the path is not below the root. */
function relativeTo(path: string, root: string): string | null {
  if (path === root) return ".";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
}

/**
 * Return a stable non-sensitive reference for public LUT API payloads. Known application roots are represented
 * as relative catalog references; unknown absolute paths are opaque references.
 */
export function publicLutPathReference(path: unknown): string {
  const pathText = pyStrip(pyBool(path) ? String(path) : "");
  if (pathText === "") return "";

  if (!isAbsolutePathLike(pathText)) {
    const resolved = resolveRelativePath(pathText);
    if (resolved !== null) {
      for (const [publicRoot, root] of publicLutReferenceRoots()) {
        const relative = relativeTo(resolved, resolveRelativePath(root) ?? root);
        if (relative !== null && relative !== "") return `${publicRoot}/${relative}`;
      }
    }
  }

  if (isAbsolutePathLike(pathText)) return opaqueLutReference(pathText);
  return safeRelativeLutReference(pathText) ?? opaqueLutReference(pathText);
}

/** Replace source-catalog filesystem paths with public LUT references. */
export function publicLutSourceCatalogPaths(catalog: Json): Json {
  const legacyGroups = items(get(catalog, "legacy_groups", [])).map((group) => ({
    ...(group as Json),
    items: items(get(group, "items", [])).map((item) => ({
      ...(item as Json),
      path: publicLutPathReference(get(item, "path")),
    })),
  }));
  const nativeBrandGroups = items(get(catalog, "native_brand_groups", [])).map((group) => ({
    ...(group as Json),
    db_options: items(get(group, "db_options", [])).map((option) => ({
      ...(option as Json),
      path: publicLutPathReference(get(option, "path")),
    })),
  }));
  return { ...catalog, legacy_groups: legacyGroups, native_brand_groups: nativeBrandGroups };
}

/** Recursively canonicalize every `color_mode` field in a plain JSON payload. */
export function canonicalizePublicColorModeFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizePublicColorModeFields);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, key === "color_mode" ? canonicalizePublicColorMode(item) : canonicalizePublicColorModeFields(item),
    ]));
  }
  return value;
}

/** Preserve warning order while removing duplicates. */
export function dedupeWarnings(warnings: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const warning of warnings) {
    if (warning && !seen.has(warning)) {
      seen.add(warning);
      result.push(warning);
    }
  }
  return result;
}

/** Match a recipe's channel-letter sequence against a pattern with `?` (any one) and `*` (any run). */
export function recipeMatchesPattern(recipe: readonly number[], paletteLetters: readonly string[], pattern: string): boolean {
  const normalized = Array.from(pyStrip(pattern.replaceAll("-", "")).toUpperCase());
  if (normalized.length === 0) return true;
  const letters = recipe.map((index) => (index >= 0 && index < paletteLetters.length ? paletteLetters[index]! : "?"));
  let i = 0;
  let j = 0;
  while (i < normalized.length && j < letters.length) {
    const token = normalized[i]!;
    if (token === "*") {
      if (i === normalized.length - 1) return true;
      const nextToken = normalized[i + 1]!;
      while (j < letters.length && nextToken !== "?" && nextToken !== letters[j]) j += 1;
      i += 1;
      continue;
    }
    if (token !== "?" && token !== letters[j]) return false;
    i += 1;
    j += 1;
  }
  while (i < normalized.length && normalized[i] === "*") i += 1;
  return i === normalized.length && j === letters.length;
}

/** Return the canonical `#RRGGBB` for well-known primary channel names (case-insensitive), or null. */
export function canonicalPrimaryHex(colorName: unknown): string | null {
  if (!pyBool(colorName)) return null;
  if (typeof colorName !== "string") {
    throw new AttributeError(`'${pyTypeName(colorName)}' object has no attribute 'strip'`);
  }
  return CANONICAL_PRIMARY_HEX[pyLower(pyStrip(colorName))] ?? null;
}

/** `int(value)` of one NumPy array element. */
export function intOfElement(value: unknown): bigint {
  return typeof value === "bigint" ? value : pyInt(value);
}

/** `f"{value:02X}"` / `f"{value:02x}"` of a Python int. */
export function hex2(value: bigint, upper: boolean): string {
  const text = (value < 0n ? `-${(-value).toString(16)}` : value.toString(16)).padStart(2, "0");
  return upper ? text.toUpperCase() : text;
}

/** Derive `#RRGGBB` for a palette channel from its pure-stack recipe (every layer the same channel). */
export function pureChannelHex(rgb: NpyArray | null, stacks: NpyArray | null, channelIdx: number): string | null {
  if (rgb === null || stacks === null) return null;
  if (rgb.shape.length !== 2 || stacks.shape.length !== 2) return null;
  const [rows, columns] = stacks.shape as [number, number];
  if (rows !== rgb.shape[0] || columns === 0) return null;
  const data = stacks.data as ArrayLike<number | bigint | boolean>;
  // `np.full(..., channel_idx, dtype=stacks.dtype)`: only the integer recipe dtypes occur.
  let match = -1;
  for (let row = 0; row < rows && match < 0; row += 1) {
    let same = true;
    for (let column = 0; column < columns && same; column += 1) same = Number(data[row * columns + column]) === channelIdx;
    if (same) match = row;
  }
  if (match < 0) return null;
  const width = rgb.shape[1]!;
  if (width < 3) return null;
  const values = rgb.data as ArrayLike<number | bigint | boolean>;
  const [r, g, b] = [0, 1, 2].map((offset) => intOfElement(values[match * width + offset]));
  return `#${hex2(r!, true)}${hex2(g!, true)}${hex2(b!, true)}`;
}

/** Convert a cached preview RGBA/RGB row to `#RRGGBB`, or null when the row is invalid. */
export function previewColorToHex(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length < 3) return null;
  let values: bigint[];
  try {
    values = (raw as unknown[]).slice(0, 3).map((value) => pyInt(value));
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
  if (!values.every((value) => value >= 0n && value <= 255n)) return null;
  return `#${values.map((value) => hex2(value, true)).join("")}`;
}

/** Read channel `idx` from `preview_colors` with int/string keys. */
export function cachedPreviewColorHex(previewColors: unknown, idx: number): string | null {
  if (previewColors instanceof Map) {
    let raw = previewColors.get(idx) ?? null;
    if (raw === null) raw = previewColors.get(String(idx)) ?? null;
    return previewColorToHex(raw);
  }
  if (previewColors === null || typeof previewColors !== "object" || Array.isArray(previewColors)) return null;
  const prototype: unknown = Object.getPrototypeOf(previewColors);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const raw = Object.hasOwn(previewColors, String(idx)) ? (previewColors as Json)[String(idx)] : null;
  return previewColorToHex(raw);
}

/** `Path(path).name` */
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Assemble `LutInfoResponseV2` from a LUT file: channel palette and capability flags. */
export async function buildLutInfoFromPath(path: string, displayName: string): Promise<LutInfoResponseV2> {
  const [detectedMode, colorCount] = await LUTMerger.detectColorMode(path);
  const inferredMode = await LUTManager.inferColorMode(baseName(path), path);
  let colorMode: unknown = detectedMode === "4-Color" || detectedMode === "6-Color" ? inferredMode : detectedMode;
  colorMode = canonicalizePublicColorMode(colorMode);

  let metadata = new LUTMetadata();
  let rgb: NpyArray | null = null;
  let stacks: NpyArray | null = null;
  try {
    ({ rgb, stacks, metadata } = await LUTManager.loadLutWithMetadata(path));
  } catch (error) {
    // Upstream falls back to empty default metadata on any error.
    rethrowSiteErrors(error);
  }

  const palette = metadata.palette.map((entry, channelIdx) => PaletteEntrySchema.create({
    color: entry.color,
    material: entry.material,
    hex_color: (
      (pyBool(entry.hex_color) ? entry.hex_color : null) ??
      pureChannelHex(rgb, stacks, channelIdx) ??
      canonicalPrimaryHex(entry.color_name) ??
      canonicalPrimaryHex(entry.color)
    ) as string | null,
    color_name: entry.color_name as string | null,
  }));

  return LutInfoResponseV2.create({
    name: displayName,
    color_mode: colorMode as string,
    color_count: colorCount,
    palette,
    max_color_layers: Number(metadata.max_color_layers),
    layer_height_mm: metadata.layer_height_mm,
    line_width_mm: metadata.line_width_mm,
    base_layers: Number(metadata.base_layers),
    base_channel_idx: Number(metadata.base_channel_idx),
    layer_order: metadata.layer_order,
    schema_version: getSchemaVersion(metadata),
    capabilities: getCapabilities(metadata),
    supports_predictive_match: metadata.supportsPredictiveMatch(),
    supports_dynamic_layer_height: metadata.supportsDynamicLayerHeight(),
    supports_dynamic_layer_count: metadata.supportsDynamicLayerCount(),
    supports_custom_recipe: metadata.supportsCustomRecipe(),
    source_kind: metadata.getSourceKind(),
    supported_modes: toPlainJson(metadata.getSupportedModes()) as Json[],
  });
}
