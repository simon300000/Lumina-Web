// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) config.py (PaletteEntry, LUTMetadata and their helpers) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
import { PyTypeError, ValueError } from "../engine/errors";
import { type LutDict, dictGet, isDict, pyContains, toPyFloat, toPyInt } from "../core/lut_payload";
import { formatFixed, pyBool, pyStr, pyStrip } from "../lib/py_builtins";
import { compareCodePoints, pyFloat } from "../lib/python_json";

/** One base colour channel. Files can contain any value in `hex_color` and `color_name`; upstream keeps it. */
export interface PaletteEntry {
  color: string;
  material: string;
  hex_color: unknown;
  color_name: unknown;
}

/** `PaletteEntry(...)` with its default values. */
export function paletteEntry(entry: Partial<PaletteEntry> & { color: string }): PaletteEntry {
  return { material: "PLA Basic", hex_color: null, color_name: null, ...entry };
}

export interface SupportedMode {
  mode_key: string;
  color_layers: number | bigint;
  /** A Python float. Use `pyFloat` before writing it as JSON. */
  layer_height_mm: number;
  layer_order: string;
}

const KNOWN_KEYS = new Set([
  "palette", "manufacturer", "type", "color_mode", "max_color_layers", "layer_height_mm", "line_width_mm",
  "base_layers", "base_channel_idx", "layer_order", "schema_version", "capabilities", "name", "entries",
]);

/** LUT palette and print settings. An int field is a bigint only when the file has an unsafe integer. */
export class LUTMetadata {
  palette: PaletteEntry[] = [];
  manufacturer = "";
  type = "";
  /** Text or null. `fromDict` does not check it, so a file can put any value here. */
  color_mode: unknown = null;
  max_color_layers: number | bigint = 5;
  layer_height_mm = 0.08;
  line_width_mm = 0.42;
  base_layers: number | bigint = 10;
  base_channel_idx: number | bigint = 0;
  layer_order = "Top2Bottom";
  schema_version: string | null = null;
  capabilities: string[] = [];
  extensions: LutDict = new Map();

  constructor(fields: Partial<LUTMetadataFields> = {}) {
    Object.assign(this, fields);
  }

  /** A dict ready for JSON, with the palette as an object keyed by colour name. */
  toDict(): LutDict {
    const palette: LutDict = new Map();
    for (const entry of this.palette) {
      const item: LutDict = new Map([["material", entry.material]]);
      if (entry.hex_color !== null) item.set("hex_color", entry.hex_color);
      if (entry.color_name !== null) item.set("color_name", entry.color_name);
      palette.set(entry.color, item);
    }
    // A key that is already in the extensions keeps its place, like dict.update().
    const result: LutDict = new Map(this.extensions);
    result.set("palette", palette);
    result.set("manufacturer", this.manufacturer);
    result.set("type", this.type);
    result.set("max_color_layers", this.max_color_layers);
    result.set("layer_height_mm", pyFloat(this.layer_height_mm));
    result.set("line_width_mm", pyFloat(this.line_width_mm));
    result.set("base_layers", this.base_layers);
    result.set("base_channel_idx", this.base_channel_idx);
    result.set("layer_order", this.layer_order);
    if (this.color_mode !== null) result.set("color_mode", this.color_mode);
    if (this.schema_version !== null) result.set("schema_version", this.schema_version);
    if (this.capabilities.length > 0) result.set("capabilities", [...this.capabilities]);
    return result;
  }

  /** Read a parsed LUT file. The palette can be an object or the older list. */
  static fromDict(data: unknown): LUTMetadata {
    const paletteRaw = dictGet(data, "palette", new Map());
    const palette: PaletteEntry[] = [];
    if (isDict(paletteRaw)) {
      for (const [color, props] of paletteRaw) {
        if (isDict(props)) palette.push(readEntry(color, dictGet(props, "material", "PLA Basic"), props));
      }
    } else if (Array.isArray(paletteRaw)) {
      for (const item of paletteRaw as unknown[]) {
        if (isDict(item) && item.has("color") && item.has("material")) {
          palette.push(readEntry(item.get("color"), item.get("material"), item));
        }
      }
    }

    const extensions: LutDict = new Map([...(data as LutDict)].filter(([key]) => !KNOWN_KEYS.has(key)));
    const schemaVersion = dictGet(data, "schema_version");
    return new LUTMetadata({
      palette,
      extensions,
      capabilities: textList(dictGet(data, "capabilities", [])),
      manufacturer: textOrEmpty(dictGet(data, "manufacturer", "")),
      type: textOrEmpty(dictGet(data, "type", "")),
      color_mode: dictGet(data, "color_mode"),
      max_color_layers: toPyInt(dictGet(data, "max_color_layers", 5)),
      layer_height_mm: toPyFloat(dictGet(data, "layer_height_mm", 0.08)),
      line_width_mm: toPyFloat(dictGet(data, "line_width_mm", 0.42)),
      base_layers: toPyInt(dictGet(data, "base_layers", 10)),
      base_channel_idx: toPyInt(dictGet(data, "base_channel_idx", 0)),
      layer_order: pyStr(dictGet(data, "layer_order", "Top2Bottom")),
      schema_version: schemaVersion === null ? null : pyStr(schemaVersion),
    });
  }

  getSchemaVersion(): string {
    return this.schema_version || "1.0";
  }

  getCapabilities(): string[] {
    return getCapabilities(this);
  }

  supportsPredictiveMatch(): boolean {
    return isPredictiveLut(this);
  }

  supportsDynamicLayerHeight(): boolean {
    return this.hasCapability("dynamic_layer_height");
  }

  // The Python class defines the next four methods twice. The second definitions are the ones in use.

  supportsDynamicLayerCount(): boolean {
    return this.hasCapability("dynamic_layer_count");
  }

  supportsCustomRecipe(): boolean {
    return this.hasCapability("custom_recipe");
  }

  getSourceKind(): string {
    return getSourceKind(this);
  }

  getSupportedModes(): SupportedMode[] {
    return getSupportedModes(this);
  }

  static validateColorName(name: unknown): boolean {
    return typeof name === "string" && pyStrip(name) !== "";
  }

  private hasCapability(name: string): boolean {
    return this.capabilities.includes(name) || this.getCapabilities().includes(name);
  }
}

type LUTMetadataFields = Pick<LUTMetadata,
  | "palette" | "manufacturer" | "type" | "color_mode" | "max_color_layers" | "layer_height_mm" | "line_width_mm"
  | "base_layers" | "base_channel_idx" | "layer_order" | "schema_version" | "capabilities" | "extensions">;

function readEntry(color: unknown, material: unknown, props: LutDict): PaletteEntry {
  return {
    color: pyStr(color),
    material: pyStr(material),
    hex_color: dictGet(props, "hex_color"),
    color_name: dictGet(props, "color_name"),
  };
}

/** `str(value or "")`. */
function textOrEmpty(value: unknown): string {
  return pyBool(value) ? pyStr(value) : "";
}

/** `[str(item) for item in value if str(item)]`, or an empty list when the value is not a list. */
function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(pyStr).filter((item) => item !== "") : [];
}

/** The extensions of metadata, the dict itself, or an empty dict for anything else. */
function payloadOf(value: unknown): LutDict {
  if (value instanceof LUTMetadata) return value.extensions;
  return isDict(value) ? value : new Map();
}

export function getSchemaVersion(value: unknown): string {
  if (value instanceof LUTMetadata) return value.getSchemaVersion();
  const version = isDict(value) ? dictGet(value, "schema_version") : null;
  return version === null ? "1.0" : pyStr(version);
}

export function getCapabilities(value: unknown): string[] {
  const payload = payloadOf(value);
  const capabilities = new Set<string>(
    textList(value instanceof LUTMetadata ? value.capabilities : dictGet(payload, "capabilities", [])),
  );
  const sourceKind = dictGet(payload, "source_kind");
  if (dictGet(payload, "runtime_package") !== null) capabilities.add("predictive_match");
  if (dictGet(payload, "stage_model") !== null) capabilities.add("predictive_model");
  if (sourceKind === "predictive_package" || sourceKind === "predictive_stage_model") {
    capabilities.add("predictive_match");
  }
  if (pyBool(dictGet(payload, "supported_modes"))) capabilities.add("dynamic_layer_count");
  if (pyBool(dictGet(payload, "custom_recipe_supported"))) capabilities.add("custom_recipe");
  if (
    sourceKind === "predictive_package" || sourceKind === "predictive_stage_model" || sourceKind === "colordb_backed"
  ) {
    capabilities.add("native_reference");
  }
  // This can also be a string or a dict, and an error for other types, as in Python.
  if (pyContains(dictGet(payload, "capabilities", []), "dynamic_layer_height")) {
    capabilities.add("dynamic_layer_height");
  }
  capabilities.add("legacy_lookup");
  return [...capabilities].sort(compareCodePoints);
}

export function isPredictiveLut(value: unknown): boolean {
  if (getCapabilities(value).includes("predictive_match")) return true;
  return dictGet(payloadOf(value), "runtime_package") !== null;
}

export function getSourceKind(value: unknown): string {
  const payload = payloadOf(value);
  const sourceKind = dictGet(payload, "source_kind");
  if (typeof sourceKind === "string" && sourceKind !== "") return sourceKind;
  if (dictGet(payload, "runtime_package") !== null) return "predictive_package";
  if (dictGet(payload, "stage_model") !== null) return "predictive_stage_model";
  return "legacy_lookup";
}

export function getSupportedModes(value: unknown): SupportedMode[] {
  const rawModes = dictGet(payloadOf(value), "supported_modes", []);
  if (!Array.isArray(rawModes)) return [];
  const normalized: SupportedMode[] = [];
  for (const item of rawModes as unknown[]) {
    if (!isDict(item)) continue;
    try {
      const modeKey = dictGet(item, "mode_key");
      const layers = () => toPyInt(dictGet(item, "color_layers", 0));
      const height = () => toPyFloat(dictGet(item, "layer_height_mm", 0.08));
      normalized.push({
        mode_key: pyBool(modeKey) ? pyStr(modeKey) : `${formatFixed(height(), 2)}x${layers()}`,
        color_layers: layers(),
        layer_height_mm: height(),
        layer_order: pyStr(dictGet(item, "layer_order", "Top2Bottom")),
      });
    } catch (error) {
      // `except (TypeError, ValueError)`: an OverflowError is not caught.
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    }
  }
  return normalized;
}
