// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/lut_manager.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// LUT discovery and loading. The library is in `engine/user_files.ts` with the original layout: `lut-preset/`,
// with `Custom/`, `Cloud/` and `_sync/luts/` inside it. The browser has no LUMINA_CUSTOM_LUT_DIR or
// LUMINA_CLOUD_LUT_DIR, so the default folders are always used. Paths are library paths such as
// `lut-preset/Custom/a.json`. Upstream resolves paths to absolute ones; here they stay library paths.
//
// Not connected yet, with a clear error instead of a result: native stage models, which look for related files.
import { getLogger } from "../api/structured_logging";
import { ColorSystem } from "../config/color_system";
import { LUTMetadata, type PaletteEntry, paletteEntry } from "../config/lut_metadata";
import { PrinterConfig } from "../config/printer_config";
import { type LutDict, dictGet, isDict, lutJsonLoads, lutMsgpackLoads, toPyFloat, toPyInt } from "../core/lut_payload";
import {
  type NativeReferenceContext, SOURCE_KIND_COLORD_DB, SOURCE_KIND_PACKAGE, SOURCE_KIND_STAGE_MODEL, buildChannelKey,
  buildModelPackageRuntimePayload, buildRecipeRuntimePayload, deriveColorModeFromPaletteEntries,
  discoverNativeReferenceContext, looksLikeReferenceColordb, looksLikeReferenceRecipeSet, looksLikeReferenceStageModel,
  nativeOpenCV, normalizeChannelKey, parseModelPackageFile, parseModelPackagePayload, readModelPackage, readNativeFile,
  rethrowSiteErrors, selectNativeDbPathsForMode,
  resolveRelativePath,
  splitChannelKey, standardLabToRgbUint8,
} from "../core/native_reference";
import { AttributeError, KeyError, OSError, PyTypeError, ValueError } from "../engine/errors";
import { readStaticData } from "../engine/static_data";
import { type UserFile, getUserFile, listUserFiles, readUserFileBytes } from "../engine/user_files";
import { type NpyArray, NpzFile, npLoad } from "../lib/npy";
import {
  formatFixed, pyBool, pyCasefold, pyFloatFromString, pyInt, pyIterate, pyLower, pyRoundInt, pyStr, pyStrip,
  pyTypeName,
} from "../lib/py_builtins";
import { clampRgb, labToSrgb } from "../lib/color_diff";
import { compareCodePoints, pyFloat } from "../lib/python_json";
import { convertRecipeBetweenOrders, expandRecipeByLayerHeight, padRecipeToLayerCount } from "../core/recipe_order";

const log = getLogger("utils.lut_manager");

const LUT_PRESET_CACHE_TTL_SECONDS = 30.0;
const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;
const RECONSTRUCTABLE_LUT_COUNTS = new Set([32, 1024, 1296, 2468, 2738]);
const LEGACY_LUT_MIGRATION_PATH = "assets/legacy-lut-migration.json";
const EXTENSIONS = [".npy", ".json", ".npz", ".msgpack"] as const;
const EXT_PRIORITY: Record<string, number> = { ".npy": 0, ".npz": 1, ".json": 2, ".msgpack": 3 };

/** `np.load()` of a .npy file, or the NpzFile of a .npz file. */
export interface LoadedLut {
  /** The array as stored in the file: any dtype and shape. */
  rgb: NpyArray;
  stacks: NpyArray | null;
  metadata: LUTMetadata;
}

let presetCache: { at: number; value: Map<string, string> } | null = null;

function notConnected(what: string, path: string): Error {
  // A plain Error, so that no handler of upstream's errors takes it for a damaged file.
  return new Error(`${what} is not available in Lumina-Web yet: ${path}`);
}

// ---- paths ----

/** The final part of a path. */
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** `os.path.splitext(path)[1]`: a leading dot of the name does not start an extension. */
export function extensionOf(path: string): string {
  const name = baseName(path);
  const at = name.lastIndexOf(".");
  return at <= 0 || /^\.+$/.test(name.slice(0, at + 1)) ? "" : name.slice(at);
}

/** `Path(path).stem`. */
export function stemOf(path: string): string {
  const name = baseName(path);
  const extension = extensionOf(path);
  return extension ? name.slice(0, name.length - extension.length) : name;
}

/** Python `str.upper()` for the ASCII keywords that are searched here. */
const pyUpper = (text: string) => text.toUpperCase();

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
}

/** `json.load(open(path, encoding="utf-8"))`, with every object as a Map. */
async function readJsonFile(path: string): Promise<unknown> {
  const bytes = await readNativeFile(path);
  return lutJsonLoads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
}

function errorFields(error: unknown): { error_type: string; error_message: string } {
  const { name, message } = error instanceof Error ? error : new Error(String(error));
  return { error_type: name.replace(/^Py/, ""), error_message: message };
}

// ---- recipes ----

function looksLikeMissingKeyedStacks(stacks: number[][] | null, colorCount: number): boolean {
  if (!RECONSTRUCTABLE_LUT_COUNTS.has(colorCount) || stacks === null) return false;
  if (stacks.length !== colorCount || (stacks[0]?.length ?? 0) <= 0) return false;
  return stacks.every((row) => row.every((value) => value < 0));
}

/** `_parse_integer_recipe_value`: an int32, or null. */
function parseIntegerRecipeValue(value: unknown): number | null {
  if (typeof value === "boolean") return null;
  let integer: bigint;
  if (typeof value === "string") {
    const stripped = pyStrip(value);
    // re.fullmatch(r"[+-]?\d+"): \d is any Unicode decimal digit, which int() accepts.
    if (!/^[+-]?\p{Nd}+$/u.test(stripped)) return null;
    integer = pyInt(stripped);
  } else if (typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value))) {
    integer = BigInt(value);
  } else return null;
  return integer >= INT32_MIN && integer <= INT32_MAX ? Number(integer) : null;
}

function isNumericRecipeLiteral(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    pyFloatFromString(value);
    return true;
  } catch (error) {
    if (error instanceof ValueError) return false;
    throw error;
  }
}

function resolveRecipeMember(value: unknown, nameToIndex: Map<string, number>, path: string): number {
  const numeric = parseIntegerRecipeValue(value);
  if (numeric !== null) return numeric;
  if (typeof value === "string") {
    if (isNumericRecipeLiteral(value)) {
      log.debug("Invalid numeric LUT recipe string", {
        event: "lut_recipe_numeric_string_invalid", path, recipe_member: value,
      });
      return -1;
    }
    if (value === "Air") return -1;
    const index = nameToIndex.get(value);
    if (index !== undefined) return index;
    log.debug("Unknown LUT recipe color name", { event: "lut_recipe_color_unknown", path, color_name: value });
    return -1;
  }
  log.debug("Invalid LUT recipe member skipped", {
    event: "lut_recipe_member_invalid", path, error_type: pyTypeName(value),
    error_message: "member is not an integer recipe index or color name",
  });
  return -1;
}

/** `int(value)` with a fallback for TypeError and ValueError. */
function intOr(value: unknown, fallback: number): number {
  try {
    return Number(toPyInt(value));
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return fallback;
    throw error;
  }
}

function normalizeResolvedRecipeWidth(recipe: number[], expectedWidth: unknown): number[] {
  let width = intOr(expectedWidth, 5);
  if (width <= 0) width = 5;
  return recipe.length === width ? recipe : new Array<number>(width).fill(-1);
}

function normalizeResolvedLayerRecipe(recipe: number[], maxColorLayers: unknown): number[] {
  const layerCount = intOr(maxColorLayers, PrinterConfig.COLOR_LAYERS);
  const supported = layerCount >= 6 ? [5, 6] : [5];
  return supported.includes(recipe.length) ? recipe : normalizeResolvedRecipeWidth(recipe, layerCount);
}

function inferColorCountFromResolvedRecipes(rows: number[][]): number | null {
  let maxIndex = -1;
  for (const recipe of rows) {
    if (![5, 6].includes(recipe.length) || recipe.some((index) => index < 0)) continue;
    if (recipe.some((index) => index >= 8)) continue;
    maxIndex = Math.max(maxIndex, ...recipe);
  }
  const count = maxIndex + 1;
  return count >= 1 && count <= 8 ? count : null;
}

/** `len(value)` for the values that can occur in a parsed LUT. */
function pyLen(value: unknown): number {
  if (typeof value === "string") return [...value].length;
  if (Array.isArray(value)) return value.length;
  if (value instanceof Uint8Array) return value.length;
  if (isDict(value)) return value.size;
  throw new PyTypeError(`object of type '${pyTypeName(value)}' has no len()`);
}

/** `max(0, min(255, int(value)))`. */
function clampChannel(value: unknown): number {
  const integer = pyInt(value);
  return Number(integer < 0n ? 0n : integer > 255n ? 255n : integer);
}

/**
 * `value[0], value[1], value[2]` of a value whose len() is 3: the items of a list, the characters of a string.
 * A dict raises KeyError(0), which the callers do not catch, like upstream.
 */
function firstThree(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.slice(0, 3);
  if (typeof value === "string") return [...value].slice(0, 3);
  if (isDict(value)) throw new KeyError(0);
  if (value instanceof Uint8Array) return Array.from(value.subarray(0, 3));
  throw new PyTypeError(`'${pyTypeName(value)}' object is not subscriptable`);
}

/**
 * RGB of a keyed entry that has only Lab values: through float32, then colormath (D50 Lab to sRGB), then
 * `round(clamped * 255)` with ties to even.
 */
function labToRgbRow(lab: unknown): number[] {
  const values = firstThree(lab).map((value) => Math.fround(toPyFloat(value)));
  if (!values.every(Number.isFinite)) throw new ValueError("non-finite lab");
  const rgb = labToSrgb(values[0]!, values[1]!, values[2]!);
  return rgb.map((channel) => Math.max(0, Math.min(255, pyRoundInt(clampRgb(channel) * 255))));
}

// ---- arrays ----

function uint8Rows(rows: number[][]): NpyArray {
  return { dtype: "uint8", shape: [rows.length, 3], data: Uint8Array.from(rows.flat()) };
}

function int32Rows(rows: number[][], width: number): NpyArray {
  return { dtype: "int32", shape: [rows.length, width], data: Int32Array.from(rows.flat()) };
}

const emptyRgb = (): NpyArray => ({ dtype: "uint8", shape: [0, 3], data: new Uint8Array(0) });

/** `array.size`. */
const sizeOf = (array: NpyArray) => array.shape.reduce((product, n) => product * n, 1);

/** `len(array)`. */
function lengthOf(array: NpyArray): number {
  if (array.shape.length === 0) throw new PyTypeError("len() of unsized object");
  return array.shape[0]!;
}

// ---- native packages ----

/** The base channel: an explicit key, otherwise white PLA Basic, otherwise 0. */
function resolveNativeBaseChannelIdx(channelKeys: readonly string[], preferredKey: unknown = null): number {
  const normalized = channelKeys.map(pyStr).filter((key) => key !== "").map(normalizeChannelKey);
  if (pyBool(preferredKey)) {
    const index = normalized.indexOf(normalizeChannelKey(preferredKey));
    if (index >= 0) return index;
  }
  for (const fallback of ["white|plabasic", "white|pla basic"]) {
    const index = normalized.indexOf(fallback);
    if (index >= 0) return index;
  }
  return 0;
}

/** The base channel from the `base_channel_key` of the package mode that matches `defaultMode`, or of any mode. */
function resolveModelPackageBaseChannelIdx(
  payload: LutDict, channelKeys: readonly string[], defaultMode: LutDict | null,
): number {
  let preferred: unknown = null;
  const modesRaw = dictGet(payload, "modes", []);
  if (Array.isArray(modesRaw)) {
    if (defaultMode !== null) {
      for (const item of modesRaw as unknown[]) {
        if (!isDict(item)) continue;
        try {
          if (
            toPyInt(dictGet(item, "color_layers", 0)) === toPyInt(dictGet(defaultMode, "color_layers", 0)) &&
            Math.abs(toPyFloat(dictGet(item, "layer_height_mm", 0.0)) - toPyFloat(dictGet(defaultMode, "layer_height_mm", 0.0))) <= 1e-3 &&
            pyStr(dictGet(item, "layer_order", "Top2Bottom")) === pyStr(dictGet(defaultMode, "layer_order", "Top2Bottom"))
          ) {
            preferred = dictGet(item, "base_channel_key");
            break;
          }
        } catch (error) {
          if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
        }
      }
    }
    if (preferred === null) {
      for (const item of modesRaw as unknown[]) {
        if (isDict(item) && pyBool(dictGet(item, "base_channel_key"))) {
          preferred = pyStr(dictGet(item, "base_channel_key"));
          break;
        }
      }
    }
  }
  return resolveNativeBaseChannelIdx(channelKeys, preferred);
}

/** The supported modes of a runtime package, as dicts with mode_key, color_layers, layer_height_mm, layer_order. */
function supportedModesFromRuntimePackage(runtimePackage: LutDict): LutDict[] {
  const modesRaw = dictGet(runtimePackage, "modes", new Map());
  if (!isDict(modesRaw)) return [];
  const modes: LutDict[] = [];
  for (const [modeKey, item] of modesRaw) {
    if (!isDict(item)) continue;
    try {
      const layers = () => toPyInt(dictGet(item, "color_layers", 0));
      const height = () => toPyFloat(dictGet(item, "layer_height_mm", 0.08));
      modes.push(new Map<string, unknown>([
        ["mode_key", pyStr(pyBool(modeKey) ? modeKey : `${formatFixed(height(), 2)}x${layers()}`)],
        ["color_layers", layers()],
        ["layer_height_mm", pyFloat(height())],
        ["layer_order", pyStr(dictGet(item, "layer_order", "Top2Bottom"))],
      ]));
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    }
  }
  return modes;
}

// ---- the manager ----

export class LUTManager {
  static readonly LUT_PRESET_DIR = "lut-preset";

  static customLutDir(): string {
    return `${this.LUT_PRESET_DIR}/Custom`;
  }

  static cloudLutDir(): string {
    return `${this.LUT_PRESET_DIR}/Cloud`;
  }

  static cloudLutSyncDir(): string {
    return `${this.LUT_PRESET_DIR}/_sync/luts`;
  }

  /** `_display_name_for_root` for the preset root, the only root in the browser. */
  private static displayName(relativePath: string): string {
    const parts = relativePath.split("/");
    const stem = stemOf(relativePath);
    return parts.length > 1 ? [...parts.slice(0, -1), stem].join(" - ") : stem;
  }

  /**
   * The files that glob("**\/*.ext", recursive=True) finds for each extension in turn: names and folders that
   * start with "." are left out, and the extension is case-sensitive. Upstream gets them in file system order;
   * here, each extension is sorted by path.
   */
  private static async scanPreset(): Promise<string[]> {
    const files = await listUserFiles(this.LUT_PRESET_DIR);
    const visible = files
      .map((file: UserFile) => file.path.slice(this.LUT_PRESET_DIR.length + 1))
      .filter((relative) => !relative.split("/").some((part) => part.startsWith(".")));
    return EXTENSIONS.flatMap((extension) => visible.filter((relative) => relative.endsWith(extension)));
  }

  /** Display name → library path of every LUT, sorted by name. Cached for 30 seconds, like upstream. */
  static async getAllLutFiles(): Promise<Map<string, string>> {
    const now = performance.now() / 1000;
    if (presetCache && now - presetCache.at <= LUT_PRESET_CACHE_TTL_SECONDS) {
      log.debug("LUT presets cache hit", {
        event: "lut_presets_cache_hit",
        preset_count: presetCache.value.size,
        cache_age_ms: Math.round((now - presetCache.at) * 1000 * 1000) / 1000,
      });
      return new Map(presetCache.value);
    }

    const found = new Map<string, string>();
    const priorities = new Map<string, number>();
    for (const relative of await this.scanPreset()) {
      if (relative.split("/")[0] === "_sync") continue;
      const name = this.displayName(relative);
      const priority = EXT_PRIORITY[extensionOf(relative).toLowerCase()] ?? -1;
      if (!found.has(name) || priority > (priorities.get(name) ?? -1)) {
        found.set(name, `${this.LUT_PRESET_DIR}/${relative}`);
        priorities.set(name, priority);
      }
    }
    const files = new Map([...found].sort(([a], [b]) => compareCodePoints(a, b)));
    const hasRoot = (await listUserFiles(this.LUT_PRESET_DIR)).length > 0;
    log.info("Discovered LUT presets", {
      event: "lut_presets_discovered", preset_count: files.size, root_count: hasRoot ? 1 : 0,
    });
    presetCache = { at: performance.now() / 1000, value: new Map(files) };
    return new Map(files);
  }

  static invalidatePresetCache(): void {
    presetCache = null;
  }

  static async getLutChoices(): Promise<string[]> {
    return [...(await this.getAllLutFiles()).keys()];
  }

  static async getLutPath(displayName: string): Promise<string | null> {
    const files = await this.getAllLutFiles();
    return files.get(displayName) ?? (await this.migratedPresetPath(displayName));
  }

  /** An old bundled name, only for a file whose SHA-256 is the recorded one. */
  private static async migratedPresetPath(displayName: string): Promise<string | null> {
    try {
      const migration = lutJsonLoads(new TextDecoder().decode(await readStaticData(LEGACY_LUT_MIGRATION_PATH)));
      const entries = (dictGet(migration, "luts") as unknown[]).filter((entry) => dictGet(entry, "name") === displayName);
      const priority = (entry: unknown) => EXT_PRIORITY[extensionOf(dictGet(entry, "path") as string)] ?? -1;
      entries.sort((a, b) => priority(b) - priority(a));
      if (entries.length === 0) return null;
      const entry = entries[0]!;
      const root = this.cloudLutDir();
      const entryPath = dictGet(entry, "path") as string;
      const candidates = [`${root}/${entryPath}`];
      const indexPath = `${this.cloudLutSyncDir()}/index.json`;
      if (await getUserFile(indexPath)) {
        const index = await readJsonFile(indexPath);
        const records = dictGet(index, "luts", new Map());
        for (const record of isDict(records) ? records.values() : pyIterate(records)) {
          const hash = pyStr(dictGet(record, "content_hash") || "");
          if (dictGet(record, "local_path") === entryPath ||
            (hash.startsWith("sha256:") ? hash.slice(7) : hash) === dictGet(entry, "sha256")) {
            const installed = pyStr(dictGet(record, "installed_path") || "");
            if (installed.startsWith("Cloud/")) candidates.push(`${root}/${installed.slice(6)}`);
          }
        }
      }
      for (const candidate of candidates) {
        const resolved = resolveRelativePath(candidate);
        if (resolved === null || !resolved.startsWith(`${root}/`) || !(await getUserFile(resolved))) continue;
        if (await sha256Hex(await readUserFileBytes(resolved)) === dictGet(entry, "sha256")) return resolved;
      }
    } catch (error) {
      if ([OSError, ValueError, KeyError, PyTypeError, AttributeError].some((type) => error instanceof type)) return null;
      throw error;
    }
    return null;
  }

  /** Remembered names → visible names, only for the exact migrated bytes. */
  static async migratedPresetAliases(lutFiles: Map<string, string> | null = null): Promise<Map<string, string>> {
    const files = lutFiles ?? (await this.getAllLutFiles());
    const byPath = new Map([...files].map(([name, path]) => [resolveRelativePath(path), name]));
    let names: string[];
    try {
      const migration = lutJsonLoads(new TextDecoder().decode(await readStaticData(LEGACY_LUT_MIGRATION_PATH)));
      names = [...new Set((dictGet(migration, "luts") as unknown[]).map((entry) => dictGet(entry, "name") as string))];
    } catch (error) {
      if ([OSError, ValueError, KeyError, PyTypeError].some((type) => error instanceof type)) return new Map();
      throw error;
    }
    const aliases = new Map<string, string>();
    for (const name of names.sort(compareCodePoints)) {
      if (files.has(name)) continue;
      const path = await this.migratedPresetPath(name);
      const visible = path === null ? undefined : byPath.get(path);
      if (visible !== undefined) aliases.set(name, visible);
    }
    return aliases;
  }

  // ---- colour modes ----

  private static readonly JSON_SIZE_TO_MODE = new Map([
    [32, "BW (Black & White)"], [2468, "5-Color Extended"], [2738, "8-Color Max"],
  ]);

  /** RYBW or CMYW from the colour names of the palette, for the counts that both use. */
  static detectVariantFromPalette(data: unknown, baseMode: string): string {
    const paletteRaw = dictGet(data, "palette", new Map());
    const names = new Set<string>();
    if (isDict(paletteRaw)) {
      for (const key of paletteRaw.keys()) names.add(pyLower(key));
    } else if (Array.isArray(paletteRaw)) {
      for (const item of paletteRaw as unknown[]) {
        if (!isDict(item)) continue;
        const color = dictGet(item, "color", "");
        if (typeof color !== "string") {
          throw new AttributeError(`'${pyTypeName(color)}' object has no attribute 'lower'`);
        }
        names.add(pyLower(color));
      }
    }
    const has = (...items: string[]) => items.some((item) => names.has(item));
    if (baseMode === "4-Color") {
      if (has("red", "blue")) return "4-Color (RYBW)";
      return "4-Color (CMYW)";
    }
    if (baseMode === "6-Color") return has("red", "blue") ? "6-Color (RYBWGK 1296)" : "6-Color (CMYWGK 1296)";
    return baseMode;
  }

  /** The canonical name of an older base colour mode. Other values are returned unchanged. */
  static canonicalizeLegacyColorMode(colorMode: unknown, data: unknown = null): unknown {
    if (typeof colorMode !== "string") return colorMode;
    const normalized = pyStrip(colorMode);
    const key = pyLower(normalized).replace(/[^a-z0-9]+/g, "");
    const fixed: Record<string, string> = {
      cmyw: "4-Color (CMYW)", rybw: "4-Color (RYBW)", bw: "BW (Black & White)", merged: "Merged",
      rybwgk: "6-Color (RYBWGK 1296)", cmywgk: "6-Color (CMYWGK 1296)",
    };
    if (Object.hasOwn(fixed, key)) return fixed[key];
    if (key === "4color") return isDict(data) ? this.detectVariantFromPalette(data, "4-Color") : "4-Color (RYBW)";
    if (key.includes("4color")) {
      if (key.includes("cmyw")) return "4-Color (CMYW)";
      if (key.includes("rybw")) return "4-Color (RYBW)";
    }
    if (key === "6color") return isDict(data) ? this.detectVariantFromPalette(data, "6-Color") : "6-Color (CMYWGK 1296)";
    if (key.includes("6color")) {
      if (key.includes("rybw")) return "6-Color (RYBWGK 1296)";
      if (key.includes("cmyw")) return "6-Color (CMYWGK 1296)";
    }
    if (key === "8color") return "8-Color Max";
    if (key.includes("5color") && key.includes("extended")) return "5-Color Extended";
    return normalized;
  }

  static async inferColorMode(displayName: string, filePath: string): Promise<string> {
    const extension = extensionOf(filePath).toLowerCase();
    if (extension === ".npz") return "Merged";
    if (extension === ".msgpack") {
      try {
        const context = await parseModelPackageFile(filePath);
        return deriveColorModeFromPaletteEntries(context.channel_keys, "Merged");
      } catch (error) {
        rethrowSiteErrors(error);
        // `except Exception`
        return "Merged";
      }
    }
    if (extension === ".json") return this.inferColorModeFromJson(filePath);
    return this.inferColorModeByName(displayName, filePath);
  }

  private static async inferColorModeFromJson(filePath: string): Promise<string> {
    let data: unknown;
    try {
      data = await readJsonFile(filePath);
    } catch (error) {
        rethrowSiteErrors(error);
      // `except Exception`: also a missing file or invalid UTF-8.
      log.warning("Failed to read JSON for LUT mode detection", {
        event: "lut_mode_detection_json_read_failed", path: filePath, ...errorFields(error),
      });
      return "4-Color (CMYW)";
    }
    let count: number;
    if (Array.isArray(data)) count = data.length;
    else if (isDict(data)) {
      const stored = dictGet(data, "color_mode");
      if (pyBool(stored) && typeof stored === "string") return this.canonicalizeLegacyColorMode(stored, data) as string;
      if (looksLikeReferenceStageModel(data)) {
        return deriveColorModeFromPaletteEntries(dictGet(dictGet(data, "parameters", new Map()), "channels", []), "Merged");
      }
      if (looksLikeReferenceRecipeSet(data) || looksLikeReferenceColordb(data)) {
        return deriveColorModeFromPaletteEntries(dictGet(data, "palette", []), "Merged");
      }
      count = pyLen(dictGet(data, "entries", []));
    } else count = 0;

    if (count === 1024 && isDict(data)) return this.detectVariantFromPalette(data, "4-Color");
    if (count === 1296 && isDict(data)) return this.detectVariantFromPalette(data, "6-Color");
    const mode = this.JSON_SIZE_TO_MODE.get(count);
    if (mode) return mode;
    if (count >= 30 && count <= 36) return "BW (Black & White)";
    if (count > 0) return "Merged";
    return "4-Color (CMYW)";
  }

  /** Keywords in the display name or the path, for files without metadata such as .npy. */
  static inferColorModeByName(displayName: string, filePath: string): string {
    const combined = pyUpper(`${displayName} ${filePath}`);
    const has = (...words: string[]) => words.some((word) => combined.includes(word));
    if (has("8色", "8-COLOR", "8COLOR")) return "8-Color Max";
    if (has("6色", "6-COLOR", "6COLOR")) {
      return has("RYBW", "红黄蓝") ? "6-Color (RYBWGK 1296)" : "6-Color (CMYWGK 1296)";
    }
    if (has("5色", "5-COLOR", "5COLOR")) return "5-Color Extended";
    if (has("CMYW", "青品黄")) return "4-Color (CMYW)";
    if (has("RYBW", "红黄蓝")) return "4-Color (RYBW)";
    if (has("4色", "4-COLOR", "4COLOR")) return "4-Color (CMYW)";
    if (has("黑白", "B&W")) return "BW (Black & White)";
    if (/(?<![A-Z])BW(?![A-Z])/.test(combined)) return "BW (Black & White)";
    return "4-Color (CMYW)";
  }

  // ---- metadata ----

  /** Default metadata from the name and the number of colours. A given colour mode is used first. */
  static inferDefaultMetadata(displayName: string, filePath: string, colorCount: number, colorMode: string | null = null): LUTMetadata {
    const mode = colorMode
      ? (this.canonicalizeLegacyColorMode(colorMode) as string)
      : this.inferColorModeByNameSync(displayName, filePath);
    let slots = ColorSystem.get(mode).slots;
    const combined = pyCasefold(`${displayName} ${filePath}`);
    if (colorCount === 1296 && mode === "6-Color (RYBWGK 1296)" && (combined.includes("biqu") || combined.includes("必趣"))) {
      slots = ["White", "Blue", "Red", "Green", "Yellow", "Black"];
    }
    return new LUTMetadata({
      palette: slots.map((color) => paletteEntry({ color, material: "PLA Basic" })),
      color_mode: mode,
      max_color_layers: PrinterConfig.COLOR_LAYERS,
      layer_height_mm: PrinterConfig.LAYER_HEIGHT,
      line_width_mm: PrinterConfig.NOZZLE_WIDTH,
      base_layers: 10,
      base_channel_idx: 0,
      layer_order: "Top2Bottom",
    });
  }

  /**
   * `infer_color_mode()` without reading a file. infer_default_metadata() is synchronous upstream and reads JSON
   * files, so it cannot be used for them here; those calls pass the colour mode or come from .npy and .npz paths.
   */
  private static inferColorModeByNameSync(displayName: string, filePath: string): string {
    const extension = extensionOf(filePath).toLowerCase();
    if (extension === ".npz") return "Merged";
    if (extension === ".json" || extension === ".msgpack") {
      throw new Error(`infer_default_metadata() needs the colour mode of ${filePath}; use inferDefaultMetadataAsync()`);
    }
    return this.inferColorModeByName(displayName, filePath);
  }

  /** `infer_default_metadata()` for any path, also .json and .msgpack, whose mode is read from the file. */
  static async inferDefaultMetadataAsync(
    displayName: string, filePath: string, colorCount: number, colorMode: string | null = null,
  ): Promise<LUTMetadata> {
    const mode = colorMode ? colorMode : await this.inferColorMode(displayName, filePath);
    return this.inferDefaultMetadata(displayName, filePath, colorCount, mode === colorMode ? colorMode : mode);
  }

  // ---- loading ----

  /** Loads a .npy, .json, .npz or .msgpack LUT, like `load_lut_with_metadata()`. */
  static async loadLutWithMetadata(filePath: string): Promise<LoadedLut> {
    const extension = extensionOf(filePath).toLowerCase();
    const displayName = stemOf(filePath);

    if (extension === ".npy") {
      let rgb: NpyArray;
      try {
        const loaded = npLoad(await readNativeFile(filePath));
        if (loaded instanceof NpzFile) throw new AttributeError("'NpzFile' object has no attribute 'size'");
        rgb = loaded;
      } catch (error) {
        rethrowSiteErrors(error);
        if (error instanceof AttributeError) throw error;
        log.warning("Failed to load NPY LUT file", { event: "lut_npy_load_failed", path: filePath, ...errorFields(error) });
        rgb = emptyRgb();
      }
      const size = sizeOf(rgb);
      if (size % 3 !== 0) {
        throw new ValueError(`cannot reshape array of size ${size} into shape (3)`);
      }
      const metadata = await this.inferDefaultMetadataAsync(displayName, filePath, size ? size / 3 : 0);
      return { rgb, stacks: null, metadata };
    }
    if (extension === ".json") return this.loadKeyedJson(filePath, displayName);
    if (extension === ".npz") return this.loadNpz(filePath, displayName);
    if (extension === ".msgpack") {
      let payload: unknown;
      try {
        payload = lutMsgpackLoads(await readNativeFile(filePath));
      } catch (error) {
        rethrowSiteErrors(error);
        log.warning("Failed to parse msgpack LUT file", {
          event: "lut_msgpack_parse_failed", path: filePath, ...errorFields(error),
        });
        return { rgb: emptyRgb(), stacks: null, metadata: await this.inferDefaultMetadataAsync(displayName, filePath, 0) };
      }
      if (this.isModelPackagePayload(payload)) {
        // Upstream reads the file again, without catching errors.
        return this.loadModelPackageFromPayload(filePath, displayName, await readModelPackage(filePath));
      }
      return this.loadKeyedPayload(payload, displayName, filePath);
    }

    log.warning("Unsupported LUT format", { event: "lut_unsupported_format", path: filePath, extension });
    return { rgb: emptyRgb(), stacks: null, metadata: await this.inferDefaultMetadataAsync(displayName, filePath, 0) };
  }

  private static async loadKeyedJson(filePath: string, displayName: string): Promise<LoadedLut> {
    let data: unknown;
    try {
      data = await readJsonFile(filePath);
    } catch (error) {
        rethrowSiteErrors(error);
      log.warning("Failed to parse JSON LUT file", { event: "lut_json_parse_failed", path: filePath, ...errorFields(error) });
      return { rgb: emptyRgb(), stacks: null, metadata: await this.inferDefaultMetadataAsync(displayName, filePath, 0) };
    }
    return this.loadKeyedPayload(data, displayName, filePath);
  }

  /**
   * A keyed LUT payload from JSON or msgpack. With `skipMalformedRecipes`, rows with an invalid recipe are left
   * out; otherwise they stay, with a recipe of -1 (`/api/five-color/match-color` relies on that).
   */
  static async loadKeyedPayload(
    data: unknown, displayName: string, filePath: string, { skipMalformedRecipes = false } = {},
  ): Promise<LoadedLut> {
    const nativeContext = await discoverNativeReferenceContext(filePath, data);
    if (nativeContext !== null) {
      if (looksLikeReferenceColordb(data)) return this.loadNativeColordbJson(filePath, displayName, data as LutDict, nativeContext);
      if (looksLikeReferenceStageModel(data)) throw notConnected("Native stage models", filePath);
      if (looksLikeReferenceRecipeSet(data)) return this.loadNativeRecipeJson(displayName, data as LutDict, nativeContext);
    }
    if (Array.isArray(data)) return this.loadKeyedJsonFlatList(data, displayName, filePath);

    const metadata = LUTMetadata.fromDict(data);
    metadata.color_mode = this.canonicalizeLegacyColorMode(metadata.color_mode, data);
    if (metadata.palette.length === 0) {
      log.warning("No valid LUT palette; inferring defaults", {
        event: "lut_palette_missing", path: filePath, display_name: displayName,
      });
      metadata.palette = (await this.inferDefaultMetadataAsync(displayName, filePath, 0)).palette;
    }
    const nameToIndex = new Map(metadata.palette.map((entry, index) => [entry.color, index]));

    const rgbRows: number[][] = [];
    const stackRows: number[][] = [];
    const widths: number[] = [];
    for (const entry of pyIterate(dictGet(data, "entries", []))) {
      if (!isDict(entry)) continue;
      const rgbValue = dictGet(entry, "rgb");
      const lab = dictGet(entry, "lab");
      let row: number[];
      if (pyBool(rgbValue) && pyLen(rgbValue) === 3) {
        try {
          row = firstThree(rgbValue).map(clampChannel);
        } catch (error) {
          if (error instanceof PyTypeError || error instanceof ValueError) {
            log.debug("RGB row conversion failed", {
              event: "lut_rgb_row_conversion_failed", path: filePath, ...errorFields(error),
            });
            continue;
          }
          throw error;
        }
      } else if (pyBool(lab) && pyLen(lab) === 3) {
        try {
          row = labToRgbRow(lab);
        } catch (error) {
          // `except Exception`: such rows are left out.
          log.debug("Lab to RGB conversion failed", {
            event: "lut_lab_rgb_conversion_failed", path: filePath, ...errorFields(error),
          });
          continue;
        }
      } else continue;

      const recipeRaw = dictGet(entry, "recipe", []);
      let recipe: number[];
      let width: number;
      if (!Array.isArray(recipeRaw)) {
        width = 0;
        log.debug("Invalid LUT recipe payload marked unavailable", { event: "lut_recipe_payload_invalid", path: filePath });
        if (skipMalformedRecipes) continue;
        recipe = [-1, -1, -1, -1, -1];
      } else {
        width = recipeRaw.length;
        if (skipMalformedRecipes && recipeRaw.some((member) => !castsToInt(member))) {
          log.debug("Skipping row with non-castable recipe member (strict)", { event: "lut_recipe_member_invalid", path: filePath });
          continue;
        }
        recipe = recipeRaw.map((member) => resolveRecipeMember(member, nameToIndex, filePath));
      }
      rgbRows.push(row);
      stackRows.push(normalizeResolvedLayerRecipe(recipe, metadata.max_color_layers));
      widths.push(width);
    }

    const rgb = rgbRows.length > 0 ? uint8Rows(rgbRows) : emptyRgb();
    let rows: number[][] | null = null;
    if (stackRows.length > 0) {
      const maxLength = Math.max(...stackRows.map((recipe) => recipe.length));
      rows = stackRows.map((recipe) => [...recipe, ...new Array<number>(maxLength - recipe.length).fill(-1)]);
    }
    if (looksLikeMissingKeyedStacks(rows, rgbRows.length)) rows = null;
    if (rows !== null) metadata.extensions.set("stack_recipe_widths", widths);
    return { rgb, stacks: rows === null ? null : int32Rows(rows, rows[0]!.length), metadata };
  }

  private static async loadKeyedJsonFlatList(data: unknown[], displayName: string, filePath: string): Promise<LoadedLut> {
    void displayName;
    const legacyWidth = PrinterConfig.COLOR_LAYERS;
    const numericRows: number[][] = [];
    for (const entry of data) {
      if (!isDict(entry)) continue;
      const recipeRaw = dictGet(entry, "recipe", []);
      if (!Array.isArray(recipeRaw) || recipeRaw.length !== legacyWidth) continue;
      const parsed = recipeRaw.map(parseIntegerRecipeValue);
      if (parsed.includes(null)) continue;
      if ((parsed as number[]).some((index) => index < 0 || index >= 8)) continue;
      numericRows.push(parsed as number[]);
    }
    const preferNumeric = pyBool(inferColorCountFromResolvedRecipes(numericRows));

    const names: string[] = [];
    if (!preferNumeric) {
      for (const entry of data) {
        if (!isDict(entry)) continue;
        const recipeRaw = dictGet(entry, "recipe", []);
        if (!Array.isArray(recipeRaw)) continue;
        for (const value of recipeRaw as unknown[]) {
          if (typeof value === "string" && value !== "Air" && !isNumericRecipeLiteral(value) && !names.includes(value)) {
            names.push(value);
          }
        }
      }
    }
    const palette: PaletteEntry[] = names.map((color) => paletteEntry({ color, material: "PLA Basic", hex_color: null }));
    const nameToIndex = new Map(names.map((name, index) => [name, index]));

    const rgbRows: number[][] = [];
    const stackRows: number[][] = [];
    for (const entry of data) {
      if (!isDict(entry)) continue;
      const rgbValue = dictGet(entry, "rgb");
      rgbRows.push(pyBool(rgbValue) && pyLen(rgbValue) === 3 ? firstThree(rgbValue).map(clampChannel) : [0, 0, 0]);
      const recipeRaw = dictGet(entry, "recipe", []);
      let recipe: number[];
      if (!Array.isArray(recipeRaw)) {
        log.debug("Invalid LUT recipe payload marked unavailable", { event: "lut_recipe_payload_invalid", path: filePath });
        recipe = new Array<number>(legacyWidth).fill(-1);
      } else {
        recipe = recipeRaw.map((member) => resolveRecipeMember(member, nameToIndex, filePath));
      }
      stackRows.push(normalizeResolvedLayerRecipe(recipe, legacyWidth));
    }

    const rgb = rgbRows.length > 0 ? uint8Rows(rgbRows) : emptyRgb();
    let rows: number[][] | null = stackRows.length > 0 ? stackRows : null;
    if (looksLikeMissingKeyedStacks(rows, rgbRows.length)) rows = null;
    const metadata = new LUTMetadata({
      palette,
      max_color_layers: Math.max(PrinterConfig.COLOR_LAYERS, ...stackRows.map((row) => row.length)),
      layer_height_mm: PrinterConfig.LAYER_HEIGHT,
      line_width_mm: PrinterConfig.NOZZLE_WIDTH,
      base_layers: 10,
      base_channel_idx: 0,
      layer_order: "Top2Bottom",
    });
    if (metadata.palette.length === 0) {
      const inferred = inferColorCountFromResolvedRecipes(stackRows);
      if (inferred !== null) metadata.extensions.set("inferred_color_count", inferred);
    }
    log.info("Loaded flat-list JSON LUT", {
      event: "lut_flat_list_json_loaded", path: filePath, entry_count: rgbRows.length,
      palette_color_count: palette.length, has_stacks: rows !== null,
    });
    if (rows === null) {
      log.warning("LUT stacks array missing", { event: "lut_stacks_missing", path: filePath, entry_count: rgbRows.length });
    }
    // The rows of a flat list all have the same width: 5, or the width of a 6-layer row (max_color_layers is 5).
    return { rgb, stacks: rows === null ? null : int32Rows(rows, rows[0]!.length), metadata };
  }

  private static async loadNpz(filePath: string, displayName: string): Promise<LoadedLut> {
    let npz: NpyArray | NpzFile;
    try {
      npz = npLoad(await readNativeFile(filePath));
    } catch (error) {
        rethrowSiteErrors(error);
      log.warning("Failed to load NPZ LUT file", { event: "lut_npz_load_failed", path: filePath, ...errorFields(error) });
      return { rgb: emptyRgb(), stacks: null, metadata: await this.inferDefaultMetadataAsync(displayName, filePath, 0) };
    }
    if (!(npz instanceof NpzFile)) throw new AttributeError("'numpy.ndarray' object has no attribute 'get'");

    const rgb = npz.has("rgb") ? npz.get("rgb") : emptyRgb();
    let stacks: NpyArray | null = null;
    if (npz.has("stacks")) {
      try {
        stacks = npz.get("stacks");
      } catch (error) {
        if (!(error instanceof ValueError) || !error.message.includes("Object arrays cannot be loaded")) throw error;
        const rows = lengthOf(rgb);
        stacks = { dtype: "int64", shape: [rows, 5], data: new BigInt64Array(rows * 5).fill(-1n) };
      }
    }

    let text: string | null = null;
    if (npz.has("metadata_json")) {
      try {
        const stored = npz.get("metadata_json");
        // str() of a 0-d string array is its text. Other arrays give text that is not a JSON object.
        text = stored.dtype === "str" && stored.shape.length === 0 ? stored.data[0]! : null;
        if (text === null) throw new ValueError("metadata_json is not a string");
      } catch {
        text = null;
      }
    }
    let metadata: LUTMetadata;
    if (text) {
      try {
        const metaDict = lutJsonLoads(text);
        metadata = LUTMetadata.fromDict(metaDict);
        metadata.color_mode = this.canonicalizeLegacyColorMode(metadata.color_mode, metaDict);
      } catch (error) {
        log.warning("Failed to parse LUT metadata_json", {
          event: "lut_metadata_json_parse_failed", path: filePath, ...errorFields(error),
        });
        metadata = await this.inferDefaultMetadataAsync(displayName, filePath, lengthOf(rgb));
      }
    } else {
      metadata = await this.inferDefaultMetadataAsync(displayName, filePath, lengthOf(rgb));
    }
    return { rgb, stacks, metadata };
  }

  // ---- native sources ----

  static applyNativeContextToMetadata(
    metadata: LUTMetadata, context: NativeReferenceContext, customRecipeSupported = false,
  ): LUTMetadata {
    const { extensions } = metadata;
    const add = (...items: string[]) => {
      metadata.capabilities = [...new Set([...metadata.capabilities, ...items])].sort(compareCodePoints);
    };
    extensions.set("source_kind", context.source_kind);
    extensions.set("supported_modes", [...context.supported_modes]);
    extensions.set("custom_recipe_supported", customRecipeSupported);
    if (context.package_path) extensions.set("native_model_package_path", context.package_path);
    if (context.stage_model_path) {
      extensions.set("native_stage_model_path", context.stage_model_path);
      add("predictive_model");
    }
    if (context.recipe_path) extensions.set("native_recipe_path", context.recipe_path);
    if (context.db_paths.length > 0) extensions.set("native_db_paths", [...context.db_paths]);
    if (context.channel_keys.length > 0) extensions.set("native_channel_keys", [...context.channel_keys]);
    if (context.vendor) extensions.set("native_vendor", context.vendor);
    if (context.material_type) extensions.set("native_material_type", context.material_type);
    if (context.source_kind === SOURCE_KIND_PACKAGE) add("predictive_match", "dynamic_layer_count");
    else if (context.source_kind === SOURCE_KIND_STAGE_MODEL) add("predictive_model", "dynamic_layer_count");
    else if (context.source_kind === SOURCE_KIND_COLORD_DB) add("legacy_lookup");
    if (customRecipeSupported) add("custom_recipe");
    return metadata;
  }

  private static nativePalette(data: LutDict, materialType: string | null): PaletteEntry[] {
    const raw = dictGet(data, "palette", []);
    return pyIterate(raw)
      .filter((item) => isDict(item) && pyStr(dictGet(item, "color", "")) !== "")
      .map((item) => paletteEntry({
        color: pyStr(dictGet(item, "color", "")),
        material: pyStr(dictGet(item, "material", materialType) || ""),
      }));
  }

  private static async loadNativeColordbJson(
    filePath: string, displayName: string, data: LutDict, context: NativeReferenceContext,
  ): Promise<LoadedLut> {
    const palette = this.nativePalette(data, context.material_type);
    const entriesRaw = dictGet(data, "entries", []);
    const entries = Array.isArray(entriesRaw) ? (entriesRaw as unknown[]).filter(isDict) : [];
    let layerCount = intOr(dictGet(data, "max_color_layers", 0), 0);
    if (layerCount <= 0) {
      const first = entries.find((entry) => {
        const recipe = dictGet(entry, "recipe", []);
        return Array.isArray(recipe) && recipe.length > 0;
      });
      layerCount = first ? (dictGet(first, "recipe", []) as unknown[]).length : 5;
    }
    const rawRows = entries.map((entry) => {
      const recipe = dictGet(entry, "recipe", []);
      if (!Array.isArray(recipe)) return new Array<number>(layerCount).fill(-1);
      const indices = recipe.map((value) => resolveRecipeMember(value, new Map(), filePath));
      return indices.length === layerCount ? indices : new Array<number>(layerCount).fill(-1);
    });
    const width = Math.max(layerCount, ...rawRows.map((row) => row.length));
    const rows = rawRows.map((row) => (row.length >= width ? row : [...row, ...new Array<number>(width - row.length).fill(-1)]));
    const stacks = int32Rows(rows, rows.length > 0 ? width : layerCount);

    const labs = entries.map((entry) => dictGet(entry, "lab", [0.0, 0.0, 0.0]));
    const rgb = await this.standardLabRows(labs);
    const metadataLayers = intOr(dictGet(data, "max_color_layers", 0), 0);
    const metadata = new LUTMetadata({
      palette,
      manufacturer: pyStr(dictGet(data, "manufacturer", "") || ""),
      type: pyStr(dictGet(data, "type", "") || ""),
      color_mode: deriveColorModeFromPaletteEntries(palette, displayName),
      max_color_layers: Math.max(metadataLayers, stacks.shape[1]!),
      layer_height_mm: toPyFloat(dictGet(data, "layer_height_mm", 0.08)),
      line_width_mm: toPyFloat(dictGet(data, "line_width_mm", 0.42)),
      base_layers: toPyInt(dictGet(data, "base_layers", 0)),
      base_channel_idx: toPyInt(dictGet(data, "base_channel_idx", 0)),
      layer_order: pyStr(dictGet(data, "layer_order", "Top2Bottom")),
    });
    const custom = pyBool(context.package_path || context.stage_model_path);
    return { rgb, stacks, metadata: this.applyNativeContextToMetadata(metadata, context, custom) };
  }

  private static async loadNativeRecipeJson(
    displayName: string, data: LutDict, context: NativeReferenceContext,
  ): Promise<LoadedLut> {
    const runtime = buildRecipeRuntimePayload(data);
    const modes = runtime.get("modes") as LutDict;
    const first = modes.values().next().value as LutDict | undefined;
    const recipes = first ? (first.get("candidate_recipes") as number[][]) : [];
    const width = recipes[0]?.length ?? 0;
    const stacks = int32Rows(recipes, width);
    const rgb = await this.standardLabRows(first ? (first.get("pred_lab") as unknown[]) : []);
    const metadata = new LUTMetadata({
      palette: this.nativePalette(data, context.material_type),
      max_color_layers: first ? toPyInt(dictGet(first, "color_layers", width)) : 5,
      layer_height_mm: first ? toPyFloat(dictGet(first, "layer_height_mm", 0.08)) : 0.08,
      line_width_mm: 0.42,
      base_layers: toPyInt(dictGet(data, "base_layers", 0)),
      base_channel_idx: toPyInt(dictGet(data, "base_channel_idx", 0)),
      layer_order: first ? pyStr(dictGet(first, "layer_order", "Top2Bottom")) : "Top2Bottom",
      schema_version: "1.0",
      capabilities: ["predictive_match", "dynamic_layer_count", "custom_recipe"],
      extensions: new Map([["runtime_package", runtime]]),
    });
    metadata.color_mode = deriveColorModeFromPaletteEntries(metadata.palette, displayName);
    return { rgb, stacks, metadata: this.applyNativeContextToMetadata(metadata, context, true) };
  }

  /**
   * RGB and recipes of the native ColorDBs of a bundle for one print mode. ColorDBs of exactly that mode are used
   * first; without them, every ColorDB is used, with its recipes converted to the layer height, layer count and
   * order of the target. Recipes use the channel numbers of the bundle. Null when nothing can be used.
   */
  static async loadNativeBundleExactLookup(
    metadata: LUTMetadata, colorLayers: number, layerHeightMm: number, layerOrder: string | null = null,
  ): Promise<{ rgb: NpyArray; stacks: NpyArray } | null> {
    const dbPaths = metadata.extensions.get("native_db_paths");
    if (!Array.isArray(dbPaths) || dbPaths.length === 0) return null;
    const channelKeys = metadata.extensions.get("native_channel_keys");
    const keys = Array.isArray(channelKeys) ? (channelKeys as unknown[]) : null;
    const paths = (dbPaths as unknown[]).map(pyStr);
    const selected = await selectNativeDbPathsForMode(paths, colorLayers, layerHeightMm, keys, layerOrder);
    let candidates: string[];
    if (selected.length > 0 && pyBool(metadata.extensions.get("native_db_subset_explicit"))) {
      candidates = [...selected, ...paths.filter((path) => !selected.includes(path))];
    } else candidates = selected.length > 0 ? selected : paths;
    if (candidates.length === 0) return null;

    const canonical = new Map<string, number>();
    if (keys) keys.map(pyStr).filter((key) => key !== "").forEach((key, index) => canonical.set(normalizeChannelKey(key), index));
    const targetOrder = layerOrder || metadata.layer_order;
    const targetBase = Number(metadata.base_channel_idx);

    const rgbParts: NpyArray[] = [];
    const stackRows: number[][] = [];
    for (const dbPath of candidates) {
      const { rgb, stacks, metadata: dbMetadata } = await this.loadKeyedJson(dbPath, stemOf(dbPath));
      if (stacks === null || sizeOf(rgb) === 0 || stacks.shape.length !== 2 || stacks.shape[0] !== sizeOf(rgb) / 3) continue;
      const [rows, columns] = stacks.shape as [number, number];
      const original = Array.from(stacks.data as ArrayLike<number | bigint>, Number);
      let values = original;
      if (canonical.size > 0 && dbMetadata.palette.length > 0) {
        values = new Array<number>(original.length).fill(-1);
        dbMetadata.palette.forEach((entry, dbIndex) => {
          const bundleIndex = canonical.get(normalizeChannelKey(buildChannelKey(entry.color, entry.material)));
          if (bundleIndex === undefined) return;
          original.forEach((value, i) => {
            if (value === dbIndex) values[i] = bundleIndex;
          });
        });
      }
      const sourceHeight = dbMetadata.layer_height_mm;
      const sourceOrder = dbMetadata.layer_order;
      const converted: number[][] = [];
      for (let row = 0; row < rows; row++) {
        const recipe = values.slice(row * columns, (row + 1) * columns);
        let result: number[];
        try {
          result = expandRecipeByLayerHeight(recipe, sourceHeight, layerHeightMm, sourceOrder, targetOrder);
        } catch (error) {
          if (!(error instanceof ValueError)) throw error;
          result = convertRecipeBetweenOrders(recipe, sourceOrder, targetOrder);
        }
        converted.push(padRecipeToLayerCount(result, colorLayers, targetBase, targetOrder).slice(0, Math.max(colorLayers, 0)));
      }
      if (converted.length === 0) continue;
      rgbParts.push(rgb);
      stackRows.push(...converted);
    }
    if (rgbParts.length === 0) return null;
    const rgbData = new Uint8Array(rgbParts.reduce((total, part) => total + part.data.length, 0));
    let offset = 0;
    for (const part of rgbParts) {
      rgbData.set(part.data as Uint8Array, offset);
      offset += part.data.length;
    }
    const width = stackRows[0]!.length;
    return {
      rgb: { dtype: "uint8", shape: [rgbData.length / 3, 3], data: rgbData },
      stacks: int32Rows(stackRows, width),
    };
  }

  // ---- model packages ----

  /** Whether a parsed msgpack is a ModelPackage v2: a mode with candidates and recipe or Lab data. */
  static isModelPackagePayload(payload: unknown): boolean {
    if (!isDict(payload)) return false;
    const modes = dictGet(payload, "modes");
    if (!Array.isArray(modes) || modes.length === 0) return false;
    return (modes as unknown[]).some((mode) => isDict(mode) && pyBool(dictGet(mode, "num_candidates")) &&
      (mode.has("candidate_recipes") || mode.has("pred_lab")));
  }

  /** A model package has no lookup table: rgb is empty, and the candidates are in `runtime_package`. */
  static async loadModelPackageFromPayload(filePath: string, displayName: string, payload: unknown): Promise<LoadedLut> {
    const context = await parseModelPackagePayload(payload, filePath);
    const runtimePackage = buildModelPackageRuntimePayload(filePath, payload);
    const runtimeModes = supportedModesFromRuntimePackage(runtimePackage);
    const mode = runtimeModes.find((item) => Number(item.get("color_layers")) === 5) ?? runtimeModes[0] ?? null;
    const palette = context.channel_keys.map((key) => {
      const [color, material] = splitChannelKey(key);
      return paletteEntry({ color, material });
    });
    const metadata = new LUTMetadata({
      palette,
      color_mode: deriveColorModeFromPaletteEntries(palette, displayName),
      max_color_layers: mode ? toPyInt(mode.get("color_layers")) : 5,
      layer_height_mm: mode ? toPyFloat(mode.get("layer_height_mm")) : 0.08,
      line_width_mm: 0.42,
      base_layers: 0,
      base_channel_idx: resolveModelPackageBaseChannelIdx(payload as LutDict, context.channel_keys, mode),
      layer_order: mode ? pyStr(dictGet(mode, "layer_order", "Top2Bottom")) : "Top2Bottom",
      schema_version: "2.0",
      capabilities: ["predictive_match", "dynamic_layer_count", "custom_recipe"],
    });
    metadata.extensions.set("runtime_package", runtimePackage);
    metadata.extensions.set("native_db_subset_explicit", pyBool(dictGet(payload, "selected_db_paths")));
    this.applyNativeContextToMetadata(metadata, context, true);
    if (runtimeModes.length > 0) metadata.extensions.set("supported_modes", runtimeModes);
    return { rgb: emptyRgb(), stacks: null, metadata };
  }

  /** `standard_lab_to_rgb_uint8(np.asarray(rows, dtype=np.float32))` for (N, 3) rows. */
  private static async standardLabRows(rows: unknown[]): Promise<NpyArray> {
    if (rows.length === 0) return emptyRgb();
    const { data, shape } = asFloat32Rows(rows);
    const rgb = standardLabToRgbUint8(await nativeOpenCV(), data);
    return { dtype: "uint8", shape: [shape[0]!, 3], data: rgb };
  }
}

function castsToInt(member: unknown): boolean {
  if (typeof member === "string") return true;
  try {
    pyInt(member);
    return true;
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return false;
    throw error;
  }
}

/** Rows of three numbers as float32, with the errors of `np.asarray(rows, dtype=np.float32)` and `lab[:, 0]`. */
function asFloat32Rows(rows: unknown[]): { data: Float32Array; shape: number[] } {
  if (rows.some((row) => !Array.isArray(row) || row.length !== 3)) {
    throw new ValueError("The LUT Lab values must be rows of three numbers");
  }
  return {
    data: Float32Array.from(rows.flat() as unknown[], (value) => Math.fround(value === null ? NaN : toPyFloat(value))),
    shape: [rows.length, 3],
  };
}
