// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/lut_merger.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Merging, comparing and palette helpers for LUTs of different colour modes, with Delta E 2000 deduplication.
// Arrays are NpyArray values and keep the dtype the original would give them: recipes rebuilt from the index are
// int64 (NumPy's default integer on the reference platform), an empty rebuilt list is a (0,) float64 array.
// Paths are library paths ("lut-preset/...") or temporary files, as in utils/lut_manager.ts.
import { getLogger } from "../api/structured_logging";
import { ColorSystem } from "../config/color_system";
import { LUTMetadata, type PaletteEntry, getCapabilities, getSchemaVersion, paletteEntry } from "../config/lut_metadata";
import {
  AttributeError, BuiltinError, EOFError, FileNotFoundError, IndexError, PyTypeError, ValueError,
} from "../engine/errors";
import { readStaticData } from "../engine/static_data";
import { type Vec3, deltaE2000, srgbToLab } from "../lib/color_diff";
import { type NpyArray, NpzFile, npLoad, saveNpz } from "../lib/npy";
import { mean, norm } from "../lib/np_reduce";
import { median, percentile } from "../lib/np_stats";
import { formatFixed, pyBool, pyRound, pyTypeName } from "../lib/py_builtins";
import { compareCodePoints, pyJsonDumps } from "../lib/python_json";
import { LUTManager, extensionOf, writeLutFile } from "../utils/lut_manager";
import { getTop1296Colors, getTop1296ColorsRybw, selectExtended1444Colors } from "./calibration";
import { ColorMode, lut2468ShouldBeMerged } from "./color_modes";
import type { LutDict } from "./lut_payload";
import { nativeFileExists, readNativeFile, rethrowSiteErrors } from "./native_reference";

const log = getLogger("core.lut_merger");

// ---- tables derived from the colour mode registry ----

const SHORT_KEY_BY_NAME = new Map([
  ["bw", "BW"],
  ["4-color-rybw", "4-Color"],
  ["6-color-cmyw-1296", "6-Color"],
  ["5-color-extended", "5-Color Extended"],
  ["8-color-max", "8-Color"],
  ["merged", "Merged"],
]);

function shortKeyFor(mode: ColorMode | null): string | null {
  if (mode === null) return null;
  return SHORT_KEY_BY_NAME.get(mode.name) ?? null;
}

const modesNamed = (...names: string[]) =>
  names.map((name) => ColorMode.fromName(name)).filter((mode): mode is ColorMode => mode !== null);

/** `_SIZE_TO_MODE`. */
export const SIZE_TO_MODE = new Map<number, string>(
  modesNamed("BW", "4-Color", "6-Color (CMYWGK 1296)", "5-Color Extended", "8-Color Max")
    .filter((mode) => mode.expected_lut_size !== null)
    .map((mode) => [mode.expected_lut_size!, SHORT_KEY_BY_NAME.get(mode.name)!]),
);

/** `_MODE_PRIORITY`: higher is kept during deduplication. */
export const MODE_PRIORITY = new Map<string, number>(
  modesNamed("Merged", "BW", "4-Color", "5-Color Extended", "6-Color (CMYWGK 1296)", "8-Color Max")
    .map((mode) => [SHORT_KEY_BY_NAME.get(mode.name)!, mode.priority]),
);

/** `_MODE_MAX_MATERIAL`. */
export const MODE_MAX_MATERIAL = new Map<string, number>(
  modesNamed("BW", "4-Color", "6-Color (CMYWGK 1296)", "5-Color Extended", "8-Color Max", "Merged")
    .map((mode) => [SHORT_KEY_BY_NAME.get(mode.name)!, mode.max_material_id]),
);

/** `_detect_mode_by_size`: the registry size, or BW for 30–36 colours. */
export function detectModeBySize(count: number): string | null {
  if (count === 2468 && lut2468ShouldBeMerged()) return "Merged";
  const mode = ColorMode.fromLutSize(count);
  if (mode !== null) return shortKeyFor(mode);
  if (count >= 30 && count <= 36) return "BW";
  return null;
}

/** Standard 8-colour slot order of the merged palette. */
export const STANDARD_SLOT_ORDER = ["White", "Cyan", "Magenta", "Yellow", "Black", "Red", "Deep Blue", "Green"];

const COLOR_NAME_ALIASES_TO_8COLOR = new Map([["Blue", "Deep Blue"]]);

export function normalizeColorNameTo8color(colorName: unknown): string {
  if (typeof colorName !== "string") return "";
  return COLOR_NAME_ALIASES_TO_8COLOR.get(colorName) ?? colorName;
}

/** Palette index → 8-colour slot, for the palette colours that are standard slots. */
export function buildPaletteIndexTo8colorRemap(palette: readonly PaletteEntry[] | null): Map<number, number> {
  const remap = new Map<number, number>();
  (palette ?? []).forEach((entry, index) => {
    const slot = STANDARD_SLOT_ORDER.indexOf(normalizeColorNameTo8color(entry.color));
    if (slot >= 0) remap.set(index, slot);
  });
  return remap;
}

/** 8-colour slot → first palette index with that colour. */
export function build8colorToPaletteIndexRemap(palette: readonly PaletteEntry[] | null): Map<number, number> {
  const lookup = new Map<string, number>();
  (palette ?? []).forEach((entry, index) => {
    const name = normalizeColorNameTo8color(entry.color);
    if (name && !lookup.has(name)) lookup.set(name, index);
  });
  const remap = new Map<number, number>();
  STANDARD_SLOT_ORDER.forEach((name, slot) => {
    if (lookup.has(name)) remap.set(slot, lookup.get(name)!);
  });
  return remap;
}

/** `_apply_stack_id_remap`: a copy where every value equal to a source ID (in the input) becomes its target. */
export function applyStackIdRemap(stacks: NpyArray, remap: ReadonlyMap<number, number>): NpyArray {
  const source = valuesOf(stacks);
  const out = [...source];
  for (const [from, to] of remap) {
    source.forEach((value, i) => {
      if (value === from) out[i] = to;
    });
  }
  return makeArray(stacks.dtype, stacks.shape, out);
}

const PREDICTIVE_EXTENSION_KEYS = ["measured_db", "stage_model", "runtime_package"];

export function predictiveExtensionPayload(metadata: LUTMetadata | null): LutDict {
  const payload: LutDict = new Map();
  if (metadata === null) return payload;
  for (const key of PREDICTIVE_EXTENSION_KEYS) {
    if (metadata.extensions.has(key)) payload.set(key, metadata.extensions.get(key));
  }
  return payload;
}

/** `_predictive_metadata_signature`, as text that is equal exactly when the Python tuples are equal. */
export function predictiveMetadataSignature(metadata: LUTMetadata): string | null {
  const payload = predictiveExtensionPayload(metadata);
  if (payload.size === 0) return null;
  return pyJsonDumps([
    metadata.palette.map((entry) => entry.color),
    pyRound(Number(metadata.layer_height_mm), 6),
    pyRound(Number(metadata.line_width_mm), 6),
    pyIntOf(metadata.base_layers),
    pyIntOf(metadata.base_channel_idx),
    String(metadata.layer_order),
    String(metadata.getSchemaVersion()),
    metadata.getCapabilities(),
    pyJsonDumps(payload, { sortKeys: true, ensureAscii: false, separators: [",", ":"] }),
  ]);
}

interface PredictivePayload {
  schema_version: string;
  capabilities: string[];
  extensions: LutDict;
}

export function resolvePredictiveMergePayload(
  metadataList: readonly LUTMetadata[] | null, mergedPalette: readonly PaletteEntry[],
): [PredictivePayload | null, string[]] {
  const predictive = (metadataList ?? []).filter((meta) => predictiveExtensionPayload(meta).size > 0);
  if (predictive.length === 0) return [null, []];
  const warnings: string[] = [];
  const mergedSignature = mergedPalette.map((entry) => entry.color);
  const signatures = predictive.map(predictiveMetadataSignature);
  if (signatures.some((signature) => signature === null)) {
    warnings.push("predictive metadata dropped: source predictive payload is incomplete");
    return [null, warnings];
  }
  if (new Set(signatures).size > 1) {
    warnings.push("predictive metadata dropped: incompatible predictive payloads across source LUTs");
    return [null, warnings];
  }
  const source = predictive[0]!;
  const sourceColors = source.palette.map((entry) => entry.color);
  if (sourceColors.length !== mergedSignature.length || sourceColors.some((color, i) => color !== mergedSignature[i])) {
    warnings.push("predictive metadata dropped: merged palette differs from predictive source LUT");
    return [null, warnings];
  }
  return [{
    schema_version: getSchemaVersion(source),
    capabilities: getCapabilities(source),
    extensions: new Map(source.extensions),
  }, warnings];
}

/** Source mode → 8-colour material IDs. */
export const REMAP_TO_8COLOR: ReadonlyMap<string, ReadonlyMap<number, number>> = new Map([
  ["BW", new Map([[0, 0], [1, 4]])],
  ["4-Color-RYBW", new Map([[0, 0], [1, 5], [2, 3], [3, 6]])],
  ["4-Color-CMYW", new Map([[0, 0], [1, 1], [2, 2], [3, 3]])],
  ["6-Color-CMYWGK", new Map([[0, 0], [1, 1], [2, 2], [3, 7], [4, 3], [5, 4]])],
  ["6-Color-RYBWGK", new Map([[0, 0], [1, 5], [2, 6], [3, 7], [4, 3], [5, 4]])],
  ["5-Color Extended", new Map([[0, 0], [1, 5], [2, 3], [3, 6], [4, 4]])],
]);

/** `_delta_e00_safe`: colormath's Delta E 2000. */
export function deltaE00Safe(colorA: Readonly<Vec3>, colorB: Readonly<Vec3>): number {
  return deltaE2000(colorA, colorB);
}

/** Python `needle in container` for the containers a colour mode can be. */
function pyContains(container: unknown, needle: string): boolean {
  if (typeof container === "string") return container.includes(needle);
  if (Array.isArray(container)) return container.includes(needle);
  if (container instanceof Map) return container.has(needle);
  throw new PyTypeError(`argument of type '${pyTypeName(container)}' is not iterable`);
}

/** `os.path.basename(path).upper()`. */
const upperBaseName = (path: string) => path.slice(path.lastIndexOf("/") + 1).toUpperCase();

export function detect4colorSubtype(lutPath: string, metadata: LUTMetadata | null = null): string {
  if (metadata && pyBool(metadata.color_mode)) {
    if (pyContains(metadata.color_mode, "RYBW")) return "4-Color-RYBW";
    if (pyContains(metadata.color_mode, "CMYW")) return "4-Color-CMYW";
  }
  return upperBaseName(lutPath).includes("CMYW") ? "4-Color-CMYW" : "4-Color-RYBW";
}

export function detect6colorSubtype(lutPath: string, metadata: LUTMetadata | null = null): string {
  if (metadata && pyBool(metadata.color_mode)) {
    if (pyContains(metadata.color_mode, "RYBW")) return "6-Color-RYBWGK";
  }
  return upperBaseName(lutPath).includes("RYBW") ? "6-Color-RYBWGK" : "6-Color-CMYWGK";
}

/** `_remap_stacks`: material IDs of the source mode in the 8-colour numbering. */
export function remapStacks(
  stacks: NpyArray, colorMode: string, lutPath: string | null = null, metadata: LUTMetadata | null = null,
): NpyArray {
  if (colorMode === "8-Color" || colorMode === "Merged") return stacks;
  let key = colorMode;
  if (colorMode === "4-Color" && lutPath) key = detect4colorSubtype(lutPath, metadata);
  else if (colorMode === "6-Color" && lutPath) key = detect6colorSubtype(lutPath, metadata);
  const remap = REMAP_TO_8COLOR.get(key);
  if (remap === undefined) return stacks;
  return applyStackIdRemap(stacks, remap);
}

// ---- arrays ----

type Values = number[];

function valuesOf(array: NpyArray): Values {
  if (array.dtype === "str" || array.dtype === "bytes") throw new ValueError(`invalid literal for int() with base 10`);
  return Array.from(array.data as ArrayLike<number | bigint>, Number);
}

const INTEGER_DTYPES = new Set(["uint8", "int8", "uint16", "int16", "uint32", "int32", "uint64", "int64", "bool"]);

/** A new array of `dtype`. Values are cast as NumPy's unsafe `astype` does: truncation, then wrap-around. */
function makeArray(dtype: NpyArray["dtype"], shape: number[], values: Values): NpyArray {
  const ints = (wrap: (value: number) => number) => values.map((value) => wrap(Math.trunc(value)));
  switch (dtype) {
    case "uint8": return { dtype, shape, data: Uint8Array.from(ints((v) => v)) };
    case "int8": return { dtype, shape, data: Int8Array.from(ints((v) => v)) };
    case "uint16": return { dtype, shape, data: Uint16Array.from(ints((v) => v)) };
    case "int16": return { dtype, shape, data: Int16Array.from(ints((v) => v)) };
    case "uint32": return { dtype, shape, data: Uint32Array.from(ints((v) => v)) };
    case "int32": return { dtype, shape, data: Int32Array.from(ints((v) => v)) };
    case "int64": return { dtype, shape, data: BigInt64Array.from(ints((v) => v), (v) => BigInt(v)) };
    case "uint64": return { dtype, shape, data: BigUint64Array.from(ints((v) => v), (v) => BigInt.asUintN(64, BigInt(v))) };
    case "bool": return { dtype, shape, data: Uint8Array.from(values, (v) => (v ? 1 : 0)) };
    case "float32": case "float16": return { dtype, shape, data: Float32Array.from(values) };
    case "float64": return { dtype, shape, data: Float64Array.from(values) };
    default: throw new ValueError(`unsupported dtype ${dtype}`);
  }
}

/** `np.asarray(array, dtype=dtype)`. */
function asType(array: NpyArray, dtype: NpyArray["dtype"]): NpyArray {
  return array.dtype === dtype ? array : makeArray(dtype, [...array.shape], valuesOf(array));
}

/** `np.array(rows)` of equally long rows of Python ints: int64, or a (0,) float64 array without rows. */
function int64Rows(rows: readonly (readonly number[])[]): NpyArray {
  if (rows.length === 0) return { dtype: "float64", shape: [0], data: new Float64Array(0) };
  return makeArray("int64", [rows.length, rows[0]!.length], rows.flat());
}

const sizeOf = (shape: readonly number[]) => shape.reduce((product, n) => product * n, 1);

/** `array[:count]` along the first axis. */
function firstRows(array: NpyArray, count: number): NpyArray {
  if (array.shape.length === 0) throw new IndexError("too many indices for array: array is 0-dimensional, but 1 were indexed");
  const rows = Math.max(0, Math.min(count, array.shape[0]!));
  const width = sizeOf(array.shape.slice(1));
  const shape = [rows, ...array.shape.slice(1)];
  return { dtype: array.dtype, shape, data: (array.data as Uint8Array).slice(0, rows * width) } as NpyArray;
}

/** Row `index` of a 2-D array (or the elements of any row-major array), as numbers. */
function rowOf(array: NpyArray, values: Values, index: number): number[] {
  const rows = array.shape[0] ?? 0;
  if (index >= rows) throw new IndexError(`index ${index} is out of bounds for axis 0 with size ${rows}`);
  const width = sizeOf(array.shape.slice(1));
  return values.slice(index * width, (index + 1) * width);
}

/** `np.load(path)` with allow_pickle=False, including its error for files that are neither .npy nor .npz. */
async function loadNumpyFile(path: string): Promise<NpyArray | NpzFile> {
  const bytes = await readNativeFile(path);
  if (bytes.length === 0) throw new EOFError("No data left in file");
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5) && (bytes[3] === 4 || bytes[3] === 6);
  const isNpy = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59].every((byte, i) => bytes[i] === byte);
  if (!isZip && !isNpy) {
    throw new ValueError(
      "This file contains pickled (object) data. If you trust the file you can load it unsafely using the "
      + "`allow_pickle=` keyword argument or `pickle.load()`.",
    );
  }
  return npLoad(bytes);
}

/** `np.load(path).reshape(-1, 3)` of an .npy file. */
async function loadRgbRows(path: string): Promise<NpyArray> {
  const loaded = await loadNumpyFile(path);
  if (loaded instanceof NpzFile) throw new AttributeError("'NpzFile' object has no attribute 'reshape'");
  const size = sizeOf(loaded.shape);
  if (size % 3 !== 0) throw new ValueError(`cannot reshape array of size ${size} into shape (3)`);
  return { ...loaded, shape: [size / 3, 3] } as NpyArray;
}

/** `int(value)` of a Python or NumPy number. */
function pyIntOf(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : Math.trunc(Number(value));
}

/** `", ".join(values)`. */
function joinStrings(values: readonly unknown[]): string {
  values.forEach((value, i) => {
    if (typeof value !== "string") throw new PyTypeError(`sequence item ${i}: expected str instance, ${pyTypeName(value)} found`);
  });
  return values.join(", ");
}

/** Lexicographic order of Python int tuples. */
function compareTuples(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

const hexByte = (value: number) => value.toString(16).toUpperCase().padStart(2, "0");
const digitsOf = (index: number, base: number) => {
  const digits: number[] = [];
  for (let i = 0, rest = index; i < 5; i++, rest = Math.floor(rest / base)) digits.push(rest % base);
  return digits.reverse();
};

// ---- the merger ----

export interface CompareItem {
  recipe_key: number[];
  recipe: string[];
  rgb_a: number[];
  rgb_b: number[];
  hex_a: string;
  hex_b: string;
  delta_e00: number;
}

export interface CompareResult {
  stats: {
    matched_recipe_count: number;
    recipe_coverage_a: number;
    recipe_coverage_b: number;
    mean_delta_e00: number;
    median_delta_e00: number;
    p95_delta_e00: number;
    max_delta_e00: number;
    identical_rgb_count: number;
    recipes_only_in_a: number;
    recipes_only_in_b: number;
  };
  warnings: string[];
  worst_diffs: CompareItem[];
}

/** (rgb, stacks, colour mode) of one LUT to merge. */
export type LutEntry = readonly [rgb: NpyArray, stacks: NpyArray, colorMode: string];

export interface MergeStats {
  total_before: number;
  total_after: number;
  exact_dupes: number;
  similar_removed: number;
  warnings: string[];
  merged_metadata: LUTMetadata | null;
  entry_sources: string[];
}

export class LUTMerger {
  /** `detect_color_mode()`: (colour mode, colour count) of a LUT file. */
  static async detectColorMode(lutPath: string | null): Promise<[mode: unknown, count: number]> {
    if (!lutPath || !(await nativeFileExists(lutPath))) {
      throw new FileNotFoundError(`LUT file not found: ${lutPath ?? "None"}`);
    }
    const extension = extensionOf(lutPath).toLowerCase();
    if (extension === ".npz") {
      const data = await loadNumpyFile(lutPath);
      if (data instanceof NpzFile && data.files.includes("rgb") && data.files.includes("stacks")) {
        const rgb = data.get("rgb");
        if (rgb.shape.length === 0) throw new IndexError("tuple index out of range");
        return ["Merged", rgb.shape[0]!];
      }
      throw new ValueError("Invalid .npz: missing 'rgb' or 'stacks' key");
    }
    if (extension === ".json" || extension === ".msgpack") {
      const { rgb, metadata } = await LUTManager.loadLutWithMetadata(lutPath);
      if (rgb.shape.length === 0) throw new PyTypeError("len() of unsized object");
      const count = rgb.shape[0]!;
      const mode = pyBool(metadata.color_mode) ? metadata.color_mode : (detectModeBySize(count) ?? "Merged");
      return [mode, count];
    }
    const colors = await loadRgbRows(lutPath);
    const count = colors.shape[0]!;
    return [detectModeBySize(count) ?? "Merged", count];
  }

  /** `validate_compatibility()`: (valid, error message). */
  static validateCompatibility(modes: readonly unknown[]): [boolean, string] {
    if (modes.length < 2) return [false, "至少需要两个 LUT"];
    const has6 = modes.includes("6-Color");
    const has8 = modes.includes("8-Color");
    if (!has6 && !has8) return [false, "合并组合必须包含至少一个 6色或8色 LUT"];
    if (has8) {
      const invalid = modes.filter((mode) => !["BW", "4-Color", "6-Color", "8-Color"].includes(mode as string));
      if (invalid.length > 0) return [false, `不允许包含已合并的 LUT: ${joinStrings(invalid)}`];
      return [true, ""];
    }
    const invalid = modes.filter((mode) => !["BW", "4-Color", "6-Color"].includes(mode as string));
    if (invalid.length > 0) return [false, `6色模式下不允许包含: ${joinStrings(invalid)}`];
    return [true, ""];
  }

  /** `load_lut_with_stacks()`: RGB and recipes in the 8-colour numbering. */
  static async loadLutWithStacks(lutPath: string, colorMode: string): Promise<[rgb: NpyArray, stacks: NpyArray]> {
    if (lutPath.endsWith(".npz")) {
      const data = await loadNumpyFile(lutPath);
      if (!(data instanceof NpzFile)) throw new IndexError("only integers, slices (`:`), ellipsis (`...`), numpy.newaxis (`None`) and integer or boolean arrays are valid indices");
      return [data.get("rgb"), data.get("stacks")];
    }
    if (lutPath.endsWith(".json")) {
      const { rgb, stacks, metadata } = await LUTManager.loadLutWithMetadata(lutPath);
      if (stacks !== null && stacks.shape.length >= 2 && stacks.shape[0]! > 0 && stacks.shape[1]! > 0) {
        const paletteRemap = buildPaletteIndexTo8colorRemap(metadata.palette);
        if (paletteRemap.size > 0) return [rgb, applyStackIdRemap(stacks, paletteRemap)];
        return [rgb, remapStacks(stacks, colorMode, lutPath, metadata)];
      }
      if (rgb.shape.length === 0) throw new PyTypeError("len() of unsized object");
      return this.rebuildStacksFromIndex(rgb, rgb.shape[0]!, colorMode, lutPath, metadata);
    }
    const rgb = await loadRgbRows(lutPath);
    return this.rebuildStacksFromIndex(rgb, rgb.shape[0]!, colorMode, lutPath);
  }

  /** `_rebuild_stacks_from_index()`: the standard recipes of the mode, for LUTs without recipes. */
  static async rebuildStacksFromIndex(
    rgb: NpyArray, count: number, colorMode: string, lutPath: string | null, metadata: LUTMetadata | null = null,
  ): Promise<[rgb: NpyArray, stacks: NpyArray]> {
    if (colorMode === "BW" || colorMode === "4-Color") {
      const base = colorMode === "BW" ? 2 : 4;
      const stacks = int64Rows(Array.from({ length: Math.max(0, count) }, (_, i) => digitsOf(i, base)));
      return [rgb, remapStacks(stacks, colorMode, lutPath, metadata)];
    }
    if (colorMode === "6-Color") {
      const subtype = lutPath ? detect6colorSubtype(lutPath, metadata) : "6-Color";
      const raw = subtype.includes("RYBW") ? await getTop1296ColorsRybw() : await getTop1296Colors();
      const stacks = raw.map((stack) => [...stack].reverse());
      const minLength = Math.min(stacks.length, count);
      return [firstRows(rgb, minLength), remapStacks(int64Rows(stacks.slice(0, Math.max(0, minLength))), colorMode, lutPath, metadata)];
    }
    if (colorMode === "8-Color") {
      const file = npLoad(await readStaticData("assets/smart_8color_stacks.npy"));
      if (file instanceof NpzFile) throw new AttributeError("'NpzFile' object has no attribute 'tolist'");
      const values = valuesOf(file);
      const stacks = Array.from({ length: file.shape[0]! }, (_, i) => rowOf(file, values, i).reverse());
      const minLength = Math.min(stacks.length, count);
      return [firstRows(rgb, minLength), int64Rows(stacks.slice(0, Math.max(0, minLength)))];
    }
    if (colorMode === "5-Color Extended") {
      if (lutPath === null) throw new AttributeError("'NoneType' object has no attribute 'endswith'");
      if (lutPath.endsWith(".npz")) {
        const data = await loadNumpyFile(lutPath);
        if (!(data instanceof NpzFile)) throw new IndexError("only integers, slices (`:`), ellipsis (`...`), numpy.newaxis (`None`) and integer or boolean arrays are valid indices");
        return [rgb, remapStacks(data.get("stacks"), colorMode, lutPath, metadata)];
      }
      const baseStacks = Array.from({ length: 1024 }, (_, i) => digitsOf(i, 4));
      const extended = selectExtended1444Colors(baseStacks);
      const stacks = [...baseStacks.map((stack) => [-1, ...stack]), ...extended];
      const rows = stacks.slice(0, Math.max(0, count));
      return [rgb, remapStacks(int64Rows(rows), colorMode, lutPath, metadata)];
    }
    const layerCount = ColorSystem.get(colorMode).layer_count ?? 5;
    return [rgb, { dtype: "int32", shape: [count, layerCount], data: new Int32Array(count * layerCount) }];
  }

  /** `validate_print_params()`: (all compatible, warnings) for layer height and line width. */
  static validatePrintParams(metadataList: readonly LUTMetadata[] | null): [boolean, string[]] {
    if (!metadataList || metadataList.length < 2) return [true, []];
    const warnings: string[] = [];
    const distinct = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);
    const heights = distinct(metadataList.map((m) => pyRound(Number(m.layer_height_mm), 4)));
    if (heights.length > 1) warnings.push(`layer_height_mm 不一致: ${heights.map((h) => formatFixed(h, 4)).join(", ")}`);
    const widths = distinct(metadataList.map((m) => pyRound(Number(m.line_width_mm), 4)));
    if (widths.length > 1) warnings.push(`line_width_mm 不一致: ${widths.map((w) => formatFixed(w, 4)).join(", ")}`);
    return [warnings.length === 0, warnings];
  }

  /** `normalize_stacks_for_compare()`: int32 recipes in the 8-colour numbering. */
  static normalizeStacksForCompare(
    stacks: NpyArray | null, colorMode: string, lutPath: string | null = null, metadata: LUTMetadata | null = null,
  ): NpyArray {
    if (stacks === null) return { dtype: "int32", shape: [0, 0], data: new Int32Array(0) };
    const array = asType(stacks, "int32");
    if (array.shape.length !== 2) throw new ValueError("Stacks for LUT comparison must be a 2D array");
    if (sizeOf(array.shape) === 0) return array;
    return asType(remapStacks(array, colorMode, lutPath, metadata), "int32");
  }

  /** `_recipe_labels_from_key()`. */
  static recipeLabelsFromKey(recipeKey: readonly number[]): string[] {
    return recipeKey.map((id) => {
      if (id === -1) return "Air";
      if (id >= 0 && id < STANDARD_SLOT_ORDER.length) return STANDARD_SLOT_ORDER[id]!;
      return `Unknown(${id})`;
    });
  }

  /** `compare_luts_by_recipe()`: statistics and the largest Delta E 2000 differences of the shared recipes. */
  static compareLutsByRecipe(
    rgbA: NpyArray, stacksA: NpyArray, rgbB: NpyArray, stacksB: NpyArray, topN = 10,
  ): CompareResult {
    const rgbArrA = asType(rgbA, "uint8");
    const rgbArrB = asType(rgbB, "uint8");
    const stacksArrA = asType(stacksA, "int32");
    const stacksArrB = asType(stacksB, "int32");
    if (rgbArrA.shape.length !== 2 || rgbArrA.shape[1] !== 3) throw new ValueError("LUT A RGB data must be shaped as (N, 3)");
    if (rgbArrB.shape.length !== 2 || rgbArrB.shape[1] !== 3) throw new ValueError("LUT B RGB data must be shaped as (N, 3)");
    if (stacksArrA.shape.length !== 2 || stacksArrB.shape.length !== 2) {
      throw new ValueError("Stacks for LUT comparison must be 2D arrays");
    }

    const warnings: string[] = [];
    type Lookup = Map<string, { key: number[]; rgb: number[]; lab: Vec3 }>;
    const buildLookup = (label: string, rgb: NpyArray, stacks: NpyArray): Lookup => {
      const rgbRows = rgb.shape[0]!;
      const stackRows = stacks.shape[0]!;
      const rowCount = Math.min(rgbRows, stackRows);
      if (rgbRows !== stackRows) {
        warnings.push(`${label} row mismatch: rgb=${rgbRows}, stacks=${stackRows}; using first ${rowCount}`);
      }
      const rgbValues = valuesOf(rgb);
      const stackValues = valuesOf(stacks);
      const lookup: Lookup = new Map();
      let duplicates = 0;
      for (let i = 0; i < rowCount; i++) {
        const key = rowOf(stacks, stackValues, i);
        const text = key.join(",");
        if (lookup.has(text)) {
          duplicates++;
          continue;
        }
        const [r, g, b] = rowOf(rgb, rgbValues, i) as [number, number, number];
        lookup.set(text, { key, rgb: [r, g, b], lab: srgbToLab(r / 255.0, g / 255.0, b / 255.0) });
      }
      if (duplicates) {
        warnings.push(`${label} contains ${duplicates} duplicate recipe rows; kept the first occurrence for each recipe`);
      }
      return lookup;
    };
    const lookupA = buildLookup("LUT A", rgbArrA, stacksArrA);
    const lookupB = buildLookup("LUT B", rgbArrB, stacksArrB);

    const shared = [...lookupA.keys()].filter((key) => lookupB.has(key))
      .map((key) => lookupA.get(key)!.key)
      .sort(compareTuples);
    const items: CompareItem[] = [];
    let identical = 0;
    for (const key of shared) {
      const a = lookupA.get(key.join(","))!;
      const b = lookupB.get(key.join(","))!;
      if (a.rgb.every((value, i) => value === b.rgb[i])) identical++;
      let deltaE: number;
      try {
        deltaE = deltaE00Safe(a.lab, b.lab);
      } catch (error) {
        if (!(error instanceof BuiltinError)) throw error;
        deltaE = norm(Float64Array.from(b.rgb, (value, i) => value - a.rgb[i]!));
      }
      items.push({
        recipe_key: key,
        recipe: this.recipeLabelsFromKey(key),
        rgb_a: [...a.rgb],
        rgb_b: [...b.rgb],
        hex_a: `#${a.rgb.map(hexByte).join("")}`,
        hex_b: `#${b.rgb.map(hexByte).join("")}`,
        delta_e00: pyRound(deltaE, 6),
      });
    }

    const deltas = Float64Array.from(items, (item) => item.delta_e00);
    const matched = shared.length;
    let [meanDe, medianDe, p95De, maxDe] = [0.0, 0.0, 0.0, 0.0];
    if (matched > 0) {
      meanDe = pyRound(mean(deltas) as number, 6);
      medianDe = pyRound(median(deltas), 6);
      p95De = pyRound(percentile(deltas, 95), 6);
      maxDe = pyRound(deltas.reduce((m, v) => (v > m || Number.isNaN(v) ? v : m), -Infinity), 6);
    }
    items.sort((x, y) => y.delta_e00 - x.delta_e00);

    const onlyIn = (from: Lookup, other: Lookup) => [...from.keys()].filter((key) => !other.has(key)).length;
    return {
      stats: {
        matched_recipe_count: matched,
        recipe_coverage_a: lookupA.size ? pyRound(matched / lookupA.size, 6) : 0.0,
        recipe_coverage_b: lookupB.size ? pyRound(matched / lookupB.size, 6) : 0.0,
        mean_delta_e00: meanDe,
        median_delta_e00: medianDe,
        p95_delta_e00: p95De,
        max_delta_e00: maxDe,
        identical_rgb_count: identical,
        recipes_only_in_a: onlyIn(lookupA, lookupB),
        recipes_only_in_b: onlyIn(lookupB, lookupA),
      },
      warnings,
      worst_diffs: items.slice(0, Math.max(0, topN)),
    };
  }

  /** `merge_palettes()`: one entry per colour name, the highest priority wins, standard slots first. */
  static mergePalettes(metadataList: readonly LUTMetadata[], modePriorities: readonly number[]): PaletteEntry[] {
    const merged = new Map<string, [PaletteEntry, number]>();
    for (let i = 0; i < Math.min(metadataList.length, modePriorities.length); i++) {
      const priority = modePriorities[i]!;
      for (const entry of metadataList[i]!.palette) {
        const current = merged.get(entry.color);
        if (current === undefined || priority > current[1]) merged.set(entry.color, [entry, priority]);
      }
    }
    const standard: PaletteEntry[] = [];
    for (const slot of STANDARD_SLOT_ORDER) {
      if (merged.has(slot)) {
        standard.push(merged.get(slot)![0]);
        merged.delete(slot);
      }
    }
    const custom = [...merged.keys()].sort(compareCodePoints).map((name) => merged.get(name)![0]);
    return [...standard, ...custom];
  }

  /** `build_channel_remap_by_name()`: source index → target index of the same colour name. */
  static buildChannelRemapByName(sourcePalette: readonly PaletteEntry[], targetPalette: readonly PaletteEntry[]): Map<number, number> {
    const lookup = new Map<string, number>();
    targetPalette.forEach((entry, index) => lookup.set(entry.color, index));
    const remap = new Map<number, number>();
    sourcePalette.forEach((entry, index) => {
      if (lookup.has(entry.color)) remap.set(index, lookup.get(entry.color)!);
    });
    return remap;
  }

  /** `reindex_canonical_stacks_for_palette()`: 8-colour slot IDs as indices of `palette`; keeps the dtype. */
  static reindexCanonicalStacksForPalette(stacks: NpyArray | null, palette: readonly PaletteEntry[]): NpyArray | null {
    if (stacks === null) return stacks;
    const remap = build8colorToPaletteIndexRemap(palette);
    const used = [...new Set(valuesOf(stacks).map((value) => Math.trunc(value)).filter((value) => value >= 0))]
      .sort((a, b) => a - b);
    const unresolved = used.filter((id) => !remap.has(id));
    if (unresolved.length > 0) {
      const names = unresolved.map((id) => (id < STANDARD_SLOT_ORDER.length ? STANDARD_SLOT_ORDER[id]! : String(id)));
      throw new ValueError(`Missing palette entries for canonical channels: ${names.join(", ")}`);
    }
    return applyStackIdRemap(stacks, remap);
  }

  /**
   * `merge_luts()`: higher priority modes first, exact RGB duplicates and then colours within `dedupThreshold`
   * Delta E 2000 of a kept colour are removed. With metadata, also merges palettes and print settings. With
   * `outputPath` and merged metadata, saves an .npz (a failure is only logged).
   */
  static async mergeLuts(
    lutEntries: readonly LutEntry[], dedupThreshold = 3.0, metadataList: readonly LUTMetadata[] | null = null,
    outputPath: string | null = null, sourceNames: readonly string[] | null = null,
  ): Promise<[rgb: NpyArray, stacks: NpyArray, stats: MergeStats]> {
    if (lutEntries.length === 0) throw new ValueError("No LUT entries to merge");
    const totalBefore = lutEntries.reduce((sum, [rgb]) => sum + (rgb.shape[0] ?? 0), 0);

    let warnings: string[] = [];
    let mergedMetadata: LUTMetadata | null = null;
    if (metadataList && metadataList.length > 0) {
      // Shallow copies, so the caller's objects keep their palettes.
      const metas = metadataList.map((m) => Object.assign(Object.create(Object.getPrototypeOf(m)), m) as LUTMetadata);
      metas.forEach((meta, i) => {
        if (meta.palette.length === 0) {
          if (i >= lutEntries.length) throw new IndexError("list index out of range");
          meta.palette = ColorSystem.get(lutEntries[i]![2]).slots
            .map((color) => paletteEntry({ color, material: "PLA Basic" }));
        }
      });
      [, warnings] = this.validatePrintParams(metas);
      const priorities = lutEntries.map(([, , mode]) => MODE_PRIORITY.get(mode) ?? 0);
      const mergedPalette = this.mergePalettes(metas, priorities);
      let bestIndex = 0;
      let bestPriority = -999;
      lutEntries.forEach(([, , mode], i) => {
        const priority = MODE_PRIORITY.get(mode) ?? 0;
        if (priority > bestPriority) {
          bestPriority = priority;
          bestIndex = i;
        }
      });
      if (bestIndex >= metas.length) throw new IndexError("list index out of range");
      const best = metas[bestIndex]!;
      mergedMetadata = new LUTMetadata({
        palette: mergedPalette,
        manufacturer: best.manufacturer,
        type: best.type,
        color_mode: best.color_mode,
        max_color_layers: best.max_color_layers,
        layer_height_mm: best.layer_height_mm,
        line_width_mm: best.line_width_mm,
        base_layers: best.base_layers,
        base_channel_idx: best.base_channel_idx,
        layer_order: best.layer_order,
      });
      const [predictive, predictiveWarnings] = resolvePredictiveMergePayload(metas, mergedPalette);
      warnings.push(...predictiveWarnings);
      if (predictive !== null) {
        mergedMetadata.schema_version = predictive.schema_version;
        mergedMetadata.capabilities = [...predictive.capabilities];
        mergedMetadata.extensions = new Map(predictive.extensions);
      }
    }

    // 1. Higher priority first (a stable sort, like Python's).
    const indexed = lutEntries.map((entry, index) => ({ entry, index }));
    indexed.sort((a, b) => (MODE_PRIORITY.get(b.entry[2]) ?? 0) - (MODE_PRIORITY.get(a.entry[2]) ?? 0));
    const names = indexed.map(({ index }) => {
      if (sourceNames && sourceNames.length > 0) {
        if (index >= sourceNames.length) throw new IndexError("list index out of range");
        return sourceNames[index]!;
      }
      return `LUT-${index}`;
    });

    // 2. All rows with their mode and source.
    const allRgb: number[][] = [];
    const allStacks: number[][] = [];
    const allSources: string[] = [];
    indexed.forEach(({ entry: [rgb, stacks] }, k) => {
      const rgbValues = valuesOf(rgb);
      const stackValues = valuesOf(stacks);
      for (let i = 0; i < (rgb.shape[0] ?? 0); i++) {
        allRgb.push(rowOf(rgb, rgbValues, i));
        allStacks.push(rowOf(stacks, stackValues, i));
        allSources.push(names[k]!);
      }
    });

    // 3. Exact RGB duplicates: the first (higher priority) row stays.
    const seen = new Set<string>();
    let uniqueRgb: number[][] = [];
    let uniqueStacks: number[][] = [];
    let uniqueSources: string[] = [];
    let exactDupes = 0;
    allRgb.forEach((rgb, i) => {
      const key = rgb.join(",");
      if (seen.has(key)) {
        exactDupes++;
        return;
      }
      seen.add(key);
      uniqueRgb.push(rgb);
      uniqueStacks.push(allStacks[i]!);
      uniqueSources.push(allSources[i]!);
    });

    // 4. Colours within the Delta E threshold of a kept colour.
    let similarRemoved = 0;
    if (dedupThreshold > 0 && uniqueRgb.length > 1) {
      const labs = uniqueRgb.map(([r, g, b]) => srgbToLab(r! / 255.0, g! / 255.0, b! / 255.0));
      const kept: number[] = [];
      for (let i = 0; i < uniqueRgb.length; i++) {
        let similar = false;
        for (const j of kept) {
          try {
            if (deltaE00Safe(labs[i]!, labs[j]!) < dedupThreshold) {
              similar = true;
              break;
            }
          } catch (error) {
            if (!(error instanceof BuiltinError)) throw error;
          }
        }
        if (similar) similarRemoved++;
        else kept.push(i);
      }
      uniqueRgb = kept.map((i) => uniqueRgb[i]!);
      uniqueStacks = kept.map((i) => uniqueStacks[i]!);
      uniqueSources = kept.map((i) => uniqueSources[i]!);
    }

    const mergedRgb = rowsArray(uniqueRgb, "uint8");
    const mergedStacks = rowsArray(uniqueStacks, "int32");
    const stats: MergeStats = {
      total_before: totalBefore,
      total_after: uniqueRgb.length,
      exact_dupes: exactDupes,
      similar_removed: similarRemoved,
      warnings,
      merged_metadata: mergedMetadata,
      entry_sources: uniqueSources,
    };

    if (outputPath && mergedMetadata) {
      try {
        await LUTManager.saveNpzWithMetadata(outputPath, mergedRgb, mergedStacks, mergedMetadata);
      } catch (error) {
        rethrowSiteErrors(error);
        const { name, message } = error instanceof Error ? error : new Error(String(error));
        log.warning("Failed to save merged LUT metadata", {
          event: "merged_lut_metadata_save_failed", output_path: outputPath, error_type: name, error_message: message,
        });
      }
    }
    return [mergedRgb, mergedStacks, stats];
  }

  /** `save_merged_lut()`: rgb (uint8) and stacks (int32) as .npz; another suffix is replaced. Returns the path. */
  static async saveMergedLut(rgb: NpyArray, stacks: NpyArray, outputPath: string): Promise<string> {
    let path = outputPath;
    if (!path.endsWith(".npz")) {
      const dot = path.lastIndexOf(".");
      path = `${dot < 0 ? path : path.slice(0, dot)}.npz`;
    }
    return writeLutFile(path, saveNpz({ rgb: asType(rgb, "uint8"), stacks: asType(stacks, "int32") }));
  }
}

/** `np.array(rows, dtype=dtype)`: rows of one length; an empty list gives shape (0,). */
function rowsArray(rows: readonly (readonly number[])[], dtype: "uint8" | "int32"): NpyArray {
  if (rows.length === 0) return makeArray(dtype, [0], []);
  const width = rows[0]!.length;
  if (rows.some((row) => row.length !== width)) {
    throw new ValueError(
      "setting an array element with a sequence. The requested array has an inhomogeneous shape after 1 dimensions. "
      + `The detected shape was (${rows.length},) + inhomogeneous part.`,
    );
  }
  return makeArray(dtype, [rows.length, width], rows.flat());
}
