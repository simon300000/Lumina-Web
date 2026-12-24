// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/preview_color_utils.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Preview colours of materials from LUT metadata.
// Python dicts can have both int and str keys, which upstream looks up separately. A Map keeps them apart.
// In a plain object, keys that look like numbers count as int keys, as in ColorSystem.

import { ColorSystem, type ColorSystemConfig } from "../../config/color_system";
import type { LUTMetadata, PaletteEntry } from "../../config/lut_metadata";
import { PyTypeError, ValueError } from "../../engine/errors";
import { pyFloatValue, pyIntNumber, pyLower, pyRoundInt, pySplit, pyStr, pyStrip } from "../../lib/py_builtins";
import { SOURCE_KIND_COLORD_DB, SOURCE_KIND_PACKAGE, SOURCE_KIND_STAGE_MODEL } from "../native_reference";

const HEX_COLOR = /^#?[0-9a-fA-F]{6}$/;
const CAMEL_CASE = /([a-z])([A-Z])/g;
const NON_ALNUM = /[^a-z0-9]+/g;
// Python's \s and \d also match other Unicode spaces and digits.
const PREFIX = /^(?:slot|channel|material)[\s\x1c-\x1f]*\p{Nd}+[\s\x1c-\x1f]*[:-]?[\s\x1c-\x1f]*/iu;

export type Rgba = [number, number, number, number];
export type ColorMapping = Map<unknown, unknown> | Record<string, unknown>;

/** A dict: a Map or a plain object. */
const isMapping = (value: unknown): value is ColorMapping =>
  value instanceof Map ||
  (value !== null && typeof value === "object" && !Array.isArray(value) && !ArrayBuffer.isView(value));

function has(mapping: ColorMapping, key: unknown): boolean {
  if (mapping instanceof Map) return mapping.has(key);
  // In a plain object, a str key that looks like an int counts as that int key.
  if (typeof key === "string" && /^-?\d+$/.test(key) && String(Number(key)) === key) return false;
  return Object.prototype.hasOwnProperty.call(mapping, String(key));
}
const get = (mapping: ColorMapping, key: unknown): unknown =>
  mapping instanceof Map ? mapping.get(key) : mapping[String(key)];
const keysOf = (mapping: ColorMapping): unknown[] =>
  mapping instanceof Map ? [...mapping.keys()] : Object.keys(mapping).map((k) => (/^-?\d+$/.test(k) ? Number(k) : k));

const isSequence = (value: unknown): value is ArrayLike<unknown> =>
  Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView));

/** The RGBA of a hex string or of 3-4 channels from 0 to 255, or null. */
function coerceMaterialRgba(value: unknown): Rgba | null {
  if (typeof value === "string") {
    const stripped = pyStrip(value);
    return HEX_COLOR.test(stripped) ? hexToRgba(stripped) : null;
  }
  if (!isSequence(value) || value.length < 3) return null;
  const raw = Array.from(value as ArrayLike<unknown>).slice(0, 4);
  if (raw.length === 3) raw.push(255);
  const channels: number[] = [];
  for (const channel of raw) {
    let numeric: number;
    try {
      numeric = pyFloatValue(typeof channel === "bigint" ? Number(channel) : channel);
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) return null;
      throw error;
    }
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > 255) return null;
    channels.push(pyRoundInt(numeric));
  }
  return channels as Rgba;
}

export interface MaterialPreviewResolution {
  material_id: number;
  material_name: string | null;
  rgba: Rgba | null;
  source: string;
  attempts: string[];
  /** Both the identity and the colour of the material are known. */
  readonly isResolved: boolean;
}

const resolution = (
  material_id: number, material_name: string | null, rgba: Rgba | null, source: string, attempts: string[],
): MaterialPreviewResolution => ({
  material_id, material_name, rgba, source, attempts,
  get isResolved() {
    return this.material_name !== null && this.rgba !== null;
  },
});

/**
 * The preview colour of one material ID. `slotNames` alone decides the identity. Colours are looked up by
 * int ID, str ID and name, then in `colorConf`, then by canonical colour name.
 */
export function resolveMaterialPreview({ materialId, slotNames, previewColors, colorConf }: {
  materialId: unknown;
  slotNames: unknown;
  previewColors: unknown;
  colorConf: ColorSystemConfig | Record<string, unknown> | null | undefined;
}): MaterialPreviewResolution {
  let id: number;
  try {
    id = pyIntNumber(materialId);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return resolution(-1, null, null, "invalid_material_id", []);
    throw error;
  }
  let name: string | null = null;
  if (id >= 0 && Array.isArray(slotNames) && id < slotNames.length) {
    const candidate = pyStrip(pyStr(slotNames[id]));
    if (candidate) name = candidate;
  }
  if (name === null) return resolution(id, null, null, "invalid_material_id", []);

  const attempts: string[] = [];
  const attempt = (mapping: unknown, key: unknown, label: string): Rgba | null => {
    attempts.push(label);
    return isMapping(mapping) && has(mapping, key) ? coerceMaterialRgba(get(mapping, key)) : null;
  };
  for (const [key, label] of [[id, "preview_int"], [String(id), "preview_str"], [name, "preview_name"]] as const) {
    const rgba = attempt(previewColors, key, label);
    if (rgba !== null) return resolution(id, name, rgba, label, attempts);
  }

  const conf = isMapping(colorConf) ? (colorConf as Record<string, unknown>) : null;
  const confPreview = conf?.preview;
  const confSlots = conf?.slots;
  const aligned = Array.isArray(confSlots) && id < confSlots.length && pyStrip(pyStr(confSlots[id])) === name;
  const candidates: [unknown, string][] = aligned ? [[id, "color_conf_int"], [String(id), "color_conf_str"]] : [];
  candidates.push([name, "color_conf_name"]);
  for (const [key, label] of candidates) {
    const rgba = attempt(confPreview, key, label);
    if (rgba !== null) return resolution(id, name, rgba, label, attempts);
  }

  attempts.push("canonical_name");
  const rgba = coerceMaterialRgba(getCanonicalColorLookup().get(normalizeColorLabel(name)));
  if (rgba !== null) return resolution(id, name, rgba, "canonical_name", attempts);
  return resolution(id, name, null, "unresolved_color", attempts);
}

/** Log fields for an unresolved material, without names or paths. */
export function buildMaterialPreviewWarningExtra(
  result: MaterialPreviewResolution,
  { slotNames, previewColors, colorConf, materialSource }: {
    slotNames: unknown; previewColors: unknown; colorConf: unknown; materialSource: unknown;
  },
): Record<string, unknown> {
  const available = new Set<number>();
  if (isMapping(previewColors)) {
    for (const key of keysOf(previewColors)) {
      let id: number;
      try {
        id = pyIntNumber(key);
      } catch {
        continue;
      }
      if (id >= 0 && String(id) === pyStr(key)) available.add(id);
    }
  }
  const confPreview = isMapping(colorConf) ? get(colorConf, "preview") : null;
  return {
    event: "loop_material_preview_unresolved",
    error_type: "LoopMaterialResolutionError",
    error_message: "Loop material identity or preview color could not be resolved",
    reason: result.source,
    material_id: result.material_id,
    material_name: result.material_name,
    material_source: pyStr(materialSource || "lut"),
    slot_count: Array.isArray(slotNames) ? slotNames.length : 0,
    preview_color_count: isMapping(previewColors) ? keysOf(previewColors).length : 0,
    color_conf_preview_count: isMapping(confPreview) ? keysOf(confPreview).length : 0,
    available_material_ids: [...available].sort((a, b) => a - b),
    resolution_attempts: [...result.attempts],
  };
}

let canonicalLookup: Map<string, number[]> | null = null;

/** Normalized colour name → RGBA of the standard colour systems. 8-colour first; "blue" is Deep Blue. */
export function getCanonicalColorLookup(): Map<string, number[]> {
  if (canonicalLookup !== null) return canonicalLookup;
  const lookup = new Map<string, number[]>();
  const absorb = (conf: ColorSystemConfig) => {
    for (const [name, slot] of Object.entries(conf.map ?? {})) {
      const rgba = conf.preview?.[slot];
      if (!rgba || rgba.length === 0) continue;
      const normalized = normalizeColorLabel(name);
      if (normalized && !lookup.has(normalized)) lookup.set(normalized, [...rgba]);
    }
  };
  absorb(ColorSystem.EIGHT_COLOR);
  const deepBlue = lookup.get("deep blue");
  if (deepBlue !== undefined && !lookup.has("blue")) lookup.set("blue", [...deepBlue]);
  absorb(ColorSystem.SIX_COLOR_RYBW);
  absorb(ColorSystem.SIX_COLOR);
  absorb(ColorSystem.CMYW);
  absorb(ColorSystem.RYBW);
  absorb(ColorSystem.BW);
  canonicalLookup = lookup;
  return lookup;
}

/** A palette entry. Upstream reads these attributes with getattr, so any of them may be missing. */
type EntryLike = { [K in keyof PaletteEntry]?: unknown };

function lookupCanonicalRgba(entry: EntryLike): number[] | null {
  const lookup = getCanonicalColorLookup();
  for (const attr of ["color", "color_name", "material"] as const) {
    const value = entry[attr];
    if (typeof value !== "string") continue;
    const normalized = normalizeColorLabel(value);
    if (normalized && lookup.has(normalized)) return [...lookup.get(normalized)!];
  }
  return null;
}

/** A colour label in lowercase words, without slot prefixes and with the text in brackets repeated. */
export function normalizeColorLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  let text = pyStrip(value);
  if (!text) return "";
  text = text.replace(CAMEL_CASE, "$1 $2").replace(PREFIX, "");
  const brackets = [...text.matchAll(/\(([^)]*)\)/g)].map((match) => match[1]);
  if (brackets.length) text = [text, ...brackets].join(" ");
  text = pyLower(text).replace(NON_ALNUM, " ");
  return pySplit(text).join(" ");
}

function hexToRgba(hex: string): Rgba {
  const cleaned = pyStrip(hex).replace(/^#+/, "");
  const part = (start: number) => Number.parseInt(cleaned.slice(start, start + 2), 16);
  return [part(0), part(2), part(4), 255];
}

function resolveColorConfPreview(entry: EntryLike, index: number, conf: Record<string, any>): number[] {
  const preview: Record<string, number[]> = conf.preview || {};
  const slots: string[] = conf.slots || [];
  const slotMap: Record<string, number> = conf.map || {};
  const fallback = index in preview ? preview[index] : (preview[0] ?? [255, 255, 255, 255]);
  if (slots.length === 0 || Object.keys(slotMap).length === 0) return [...fallback];

  const lookup = new Map<string, number>();
  const normalizedSlots: [string, number][] = [];
  const add = (name: string, slot: number) => {
    const normalized = normalizeColorLabel(name);
    if (normalized && !lookup.has(normalized)) {
      lookup.set(normalized, slot);
      normalizedSlots.push([normalized, slot]);
    }
  };
  slots.forEach((name, i) => {
    const slot = name in slotMap ? slotMap[name] : i in preview ? i : null;
    if (slot !== null && slot !== undefined) add(name, slot);
  });
  for (const [name, slot] of Object.entries(slotMap)) if (slot in preview) add(name, slot);

  const previewOf = (slot: number) => [...(preview[slot] ?? fallback)];
  for (const candidate of [entry.color, entry.color_name, entry.material]) {
    const normalized = normalizeColorLabel(candidate);
    if (!normalized) continue;
    if (lookup.has(normalized)) return previewOf(lookup.get(normalized)!);

    const tokens = new Set(normalized.split(" "));
    let best: number | null = null;
    let bestScore = 0;
    for (const [slotName, slot] of normalizedSlots) {
      const score = slotName.split(" ").filter((token, i, all) => tokens.has(token) && all.indexOf(token) === i).length;
      if (score > bestScore) {
        bestScore = score;
        best = slot;
      }
    }
    if (best !== null && bestScore > 0) return previewOf(best);

    const flat = normalized.replaceAll(" ", "");
    best = null;
    bestScore = 0;
    for (const [slotName, slot] of normalizedSlots) {
      const slotFlat = slotName.replaceAll(" ", "");
      if (!slotFlat) continue;
      if (flat === slotFlat) return previewOf(slot);
      if (slotFlat.includes(flat) || flat.includes(slotFlat)) {
        const score = Math.min(slotFlat.length, flat.length);
        if (score > bestScore) {
          bestScore = score;
          best = slot;
        }
      }
    }
    if (best !== null) return previewOf(best);
  }
  return [...fallback];
}

/** The palette's own hex colour, else the canonical colour of its name, else the closest slot of `colorConf`. */
function resolveEntryRgba(entry: EntryLike, index: number, conf: Record<string, any>): number[] {
  const hex = entry.hex_color;
  if (typeof hex === "string" && HEX_COLOR.test(pyStrip(hex))) return hexToRgba(hex);
  return lookupCanonicalRgba(entry) ?? resolveColorConfPreview(entry, index, conf);
}

/** The slot names and preview colours (by int ID) of a LUT palette. */
export function buildPalettePreviewColors(
  palette: readonly EntryLike[],
  colorConf: ColorSystemConfig | Record<string, unknown>,
): [string[], Map<number, number[]>] {
  const slotNames = palette.map((entry) => (entry.color ?? "") as string);
  const colors = new Map(palette.map((entry, i) => [i, resolveEntryRgba(entry, i, colorConf as Record<string, any>)]));
  return [slotNames, colors];
}

/** The material of each palette entry by name; empty or missing values are null. */
export function buildPaletteMaterialTypes(
  palette: readonly EntryLike[],
  defaultMaterialType: string | null = null,
): Map<string, string | null> {
  const materials = new Map<string, string | null>();
  for (const entry of palette) {
    const value = "material" in entry ? entry.material : defaultMaterialType;
    materials.set(pyStr(entry.color ?? ""), typeof value === "string" ? pyStrip(value) || null : null);
  }
  return materials;
}

/** The source materials of a LUT. Only a standard colour palette without a material uses "PLA Basic". */
export function buildLutMaterialTypes(
  metadata: LUTMetadata | null | undefined, slotNames: readonly string[],
): Map<string, string | null> {
  // getattr(metadata, "extensions", None) or {}: metadata may be None.
  const extensions = metadata?.extensions ?? new Map();
  let nativeType = extensions.get("native_material_type") as unknown;
  nativeType = typeof nativeType === "string" ? pyStrip(nativeType) || null : null;
  const palette = metadata?.palette ?? [];
  if (palette.length) return buildPaletteMaterialTypes(palette as EntryLike[], nativeType as string | null);
  const sourceKind = extensions.get("source_kind");
  if ([SOURCE_KIND_COLORD_DB, SOURCE_KIND_STAGE_MODEL, SOURCE_KIND_PACKAGE].includes(sourceKind as string)) {
    return new Map(slotNames.map((name) => [pyStr(name), nativeType as string | null]));
  }
  return new Map(slotNames.map((name) => [pyStr(name), (nativeType as string | null) || "PLA Basic"]));
}
