// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/native_reference.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Native ChromaPrint3D sources: ColorDB JSON, stage model JSON, representative recipe JSON and ModelPackage v2
// msgpack. synthesize_rgb_and_stacks_from_model_package is not ported, because nothing calls it.
import { FileNotFoundError, OSError, PyTypeError, ValueError } from "../engine/errors";
import { readStaticData } from "../engine/static_data";
import { ResourceLoadError } from "../engine/site_files";
import { listFilePaths, readFile, readFileBytes } from "../engine/storage";
import { getUserFile, listUserFiles, readUserFileBytes } from "../engine/user_files";
import { mean } from "../lib/np_reduce";
import { formatFixed, pyBool, pyInt, pyIterate, pyLower, pySplit, pyStr, pyStrip, pyTypeName } from "../lib/py_builtins";
import { PyFloat, compareCodePoints, pyFloat } from "../lib/python_json";
import {
  COLOR_BGR2Lab, COLOR_BGR2RGB, COLOR_Lab2BGR, COLOR_RGB2BGR, type OpenCV, loadOpenCV,
} from "../wasm/opencv";
import { type LutDict, dictGet, isDict, lutJsonLoads, lutMsgpackLoads, toPyFloat, toPyInt } from "./lut_payload";

export const SOURCE_KIND_COLORD_DB = "colordb_backed";
export const SOURCE_KIND_STAGE_MODEL = "predictive_stage_model";
export const SOURCE_KIND_PACKAGE = "predictive_package";

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;
const INVALID_RECIPES = "Invalid reference recipe payload";

// ---- channel keys and colour modes ----

export function buildChannelKey(color: unknown, material: unknown): string {
  return `${pyStrip(pyStr(color))}|${pyStrip(pyStr(material))}`;
}

export function splitChannelKey(key: string): [color: string, material: string] {
  const at = key.indexOf("|");
  return at < 0 ? [key, "PLA Basic"] : [key.slice(0, at), key.slice(at + 1)];
}

function normalizeChannelToken(value: unknown): string {
  return pySplit(pyLower(pyStrip(pyStr(value)))).join("");
}

export function normalizeChannelKey(key: unknown): string {
  const [color, material] = splitChannelKey(pyStr(key));
  return `${normalizeChannelToken(color)}|${normalizeChannelToken(material)}`;
}

/** `_normalize_channel_keys`: normalized, without empty or repeated keys. */
export function normalizeChannelKeys(keys: Iterable<unknown>): string[] {
  const normalized: string[] = [];
  for (const key of keys) {
    const value = normalizeChannelKey(pyStr(key));
    if (value !== "" && !normalized.includes(value)) normalized.push(value);
  }
  return normalized;
}

/** A dict with `color_layers`, `layer_height_mm`, `mode_key` and, if given, `layer_order`. */
export function supportedModeDict(colorLayers: unknown, layerHeightMm: unknown, layerOrder: unknown = null): LutDict {
  const layers = toPyInt(colorLayers);
  const height = toPyFloat(layerHeightMm);
  const result: LutDict = new Map<string, unknown>([
    ["color_layers", layers],
    ["layer_height_mm", pyFloat(height)],
    ["mode_key", `${formatFixed(height, 2)}x${toPyInt(colorLayers)}`],
  ]);
  if (pyBool(layerOrder)) result.set("layer_order", pyStr(layerOrder));
  return result;
}

export function deriveColorModeFromPaletteSize(size: number, fallback = "Merged"): string {
  if (size <= 0) return fallback;
  if (size === 2) return "BW (Black & White)";
  if (size === 4) return "4-Color (RYBW)";
  if (size === 5) return "5-Color Extended";
  if (size === 6) return "6-Color (CMYWGK 1296)";
  if (size >= 8) return "8-Color Max";
  return fallback;
}

/** The colour mode from palette entries: strings (channel keys), dicts or palette entries. */
export function deriveColorModeFromPaletteEntries(entries: unknown, fallback = "Merged"): string {
  const colors = new Set<string>();
  let count = 0;
  for (const entry of pyIterate(entries)) {
    count += 1;
    let name: unknown;
    if (typeof entry === "string") name = splitChannelKey(entry)[0];
    else if (isDict(entry)) name = firstTruthy(dictGet(entry, "color"), dictGet(entry, "color_name"));
    else if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      const object = entry as { color?: unknown; color_name?: unknown };
      name = firstTruthy(object.color ?? "", object.color_name ?? "");
    } else name = "";
    const token = normalizeChannelToken(name);
    if (token !== "") colors.add(token);
  }
  const has = (...names: string[]) => names.some((item) => colors.has(item));
  if (count === 2) return "BW (Black & White)";
  if (count === 4) {
    if (has("cyan", "magenta")) return "4-Color (CMYW)";
    if (has("red", "blue")) return "4-Color (RYBW)";
  }
  if (count === 5) return "5-Color Extended";
  if (count === 6) {
    if (has("cyan", "magenta")) return "6-Color (CMYWGK 1296)";
    if (has("red", "blue")) return "6-Color (RYBWGK 1296)";
  }
  if (count >= 8) return "8-Color Max";
  return deriveColorModeFromPaletteSize(count, fallback);
}

/** `str(a or b or "")`. */
function firstTruthy(a: unknown, b: unknown): string {
  return pyStr(pyBool(a) ? a : pyBool(b) ? b : "");
}

// ---- payload checks ----

export function looksLikeReferenceColordb(data: unknown): boolean {
  if (!isDict(data)) return false;
  const entries = dictGet(data, "entries");
  return Array.isArray(entries) && Array.isArray(dictGet(data, "palette")) && entries.some((entry) => {
    if (!isDict(entry)) return false;
    const recipe = dictGet(entry, "recipe");
    return Array.isArray(recipe) && recipe.every((value) => typeof value !== "string");
  });
}

export function looksLikeReferenceStageModel(data: unknown): boolean {
  if (!isDict(data)) return false;
  const params = dictGet(data, "parameters", new Map());
  const channels = isDict(params) ? dictGet(params, "channels") : null;
  return Array.isArray(channels) && channels.length > 0;
}

export function looksLikeReferenceRecipeSet(data: unknown): boolean {
  if (!isDict(data)) return false;
  const recipes = dictGet(data, "recipes");
  return Array.isArray(recipes) && Array.isArray(dictGet(data, "predicted_lab_opencv")) && recipes.length > 0;
}

// ---- representative recipe JSON ----

/** An int32 recipe channel, or null. Strings need decimal digits only, after an optional sign. */
export function parseReferenceRecipeInteger(value: unknown): number | null {
  if (typeof value === "boolean") return null;
  let integer: bigint;
  if (typeof value === "string") {
    const stripped = pyStrip(value);
    const digits = stripped.startsWith("+") || stripped.startsWith("-") ? stripped.slice(1) : stripped;
    // str.isdigit() also accepts digits such as "²", but int() rejects them. Both give None.
    if (!/^\p{Nd}+$/u.test(digits)) return null;
    integer = pyInt(stripped);
  } else if (typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value))) {
    integer = BigInt(value);
  } else {
    return null;
  }
  return integer >= INT32_MIN && integer <= INT32_MAX ? Number(integer) : null;
}

/** `_recipe_color_layers`: the colour layers of a representative recipe JSON. */
export function recipeColorLayers(rawRecipes: unknown, meta: LutDict): number {
  let colorLayers: number | bigint;
  try {
    colorLayers = toPyInt(dictGet(meta, "color_layers", 0));
  } catch (error) {
    if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    colorLayers = 0;
  }
  if (colorLayers > 0) return Number(colorLayers);
  const validCounts = new Map<number, number>();
  const lengths: number[] = [];
  if (Array.isArray(rawRecipes)) {
    for (const row of rawRecipes as unknown[]) {
      if (!Array.isArray(row) || row.length === 0) continue;
      lengths.push(row.length);
      if (row.some((value) => parseReferenceRecipeInteger(value) === null)) continue;
      validCounts.set(row.length, (validCounts.get(row.length) ?? 0) + 1);
    }
  }
  if (lengths.includes(5)) return 5;
  if (validCounts.size > 0) {
    const most = Math.max(...validCounts.values());
    return Math.max(...[...validCounts].filter(([, count]) => count === most).map(([length]) => length));
  }
  if (lengths.length > 0) return Math.max(...lengths);
  return Array.isArray(rawRecipes) && rawRecipes.length > 0 ? 5 : 0;
}

/** int32 rows of `colorLayers`. Rows with another length or an invalid channel are all -1. */
function normalizeReferenceRecipeRows(rawRecipes: unknown, colorLayers: number): number[][] {
  if (colorLayers <= 0 || !Array.isArray(rawRecipes)) throw new ValueError(INVALID_RECIPES);
  const rows = (rawRecipes as unknown[]).map((row) => {
    if (!Array.isArray(row) || row.length !== colorLayers) return new Array<number>(colorLayers).fill(-1);
    const parsed = row.map(parseReferenceRecipeInteger);
    return parsed.includes(null) ? new Array<number>(colorLayers).fill(-1) : (parsed as number[]);
  });
  if (rows.length === 0) throw new ValueError(INVALID_RECIPES);
  return rows;
}

/** `np.asarray(value, dtype=np.float32)` for JSON values: the values and the shape. */
export function asFloat32Array(value: unknown): { data: Float32Array; shape: number[] } {
  const shape: number[] = [];
  let level: unknown[] = [value];
  for (;;) {
    const lists = level.filter(Array.isArray);
    if (lists.length === 0) break;
    const length = (lists[0] as unknown[]).length;
    if (lists.length !== level.length || lists.some((item) => (item as unknown[]).length !== length)) {
      throw new ValueError(
        "setting an array element with a sequence. The requested array has an inhomogeneous shape after " +
        `${shape.length} dimensions. The detected shape was (${shape.join(", ")}${shape.length === 1 ? "," : ""}) ` +
        "+ inhomogeneous part.",
      );
    }
    shape.push(length);
    level = (level as unknown[][]).flat();
    if (length === 0) break;
  }
  return { data: Float32Array.from(level, toFloat32), shape };
}

function toFloat32(value: unknown): number {
  if (value === null) return NaN;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint" || typeof value === "boolean" ||
    value instanceof PyFloat) {
    return Math.fround(toPyFloat(value));
  }
  throw new PyTypeError(`float() argument must be a string or a real number, not '${pyTypeName(value)}'`);
}

/** Rows of a flat float32 array as Python floats. */
function floatRows(data: Float32Array, columns: number): (number | PyFloat)[][] {
  const rows: (number | PyFloat)[][] = [];
  for (let i = 0; i < data.length; i += columns) rows.push(Array.from(data.subarray(i, i + columns), pyFloat));
  return rows;
}

/** A Lumina runtime package for a representative recipe JSON. */
export function buildRecipeRuntimePayload(data: unknown): LutDict {
  const rawMeta = dictGet(data, "meta");
  const meta: LutDict = isDict(rawMeta) ? rawMeta : new Map();
  const rawRecipes = dictGet(data, "recipes", []);
  const recipes = normalizeReferenceRecipeRows(rawRecipes, recipeColorLayers(rawRecipes, meta));
  const predLab = asFloat32Array(dictGet(data, "predicted_lab_opencv", []));
  if (predLab.shape.length !== 2 || predLab.shape[0] !== recipes.length || predLab.shape[1] !== 3) {
    throw new ValueError(INVALID_RECIPES);
  }
  const mode = supportedModeDict(
    recipes[0]!.length,
    dictGet(meta, "layer_height_mm", 0.08),
    pyStr(dictGet(meta, "layer_order", "Top2Bottom")),
  );
  return new Map<string, unknown>([
    ["defaults", new Map<string, unknown>([["threshold", pyFloat(5.0)], ["margin", 0.7]])],
    ["modes", new Map([[mode.get("mode_key") as string, new Map<string, unknown>([
      ["layer_height_mm", mode.get("layer_height_mm")],
      ["color_layers", mode.get("color_layers")],
      ["layer_order", mode.has("layer_order") ? mode.get("layer_order") : "Top2Bottom"],
      ["candidate_recipes", recipes],
      ["pred_lab", floatRows(predLab.data, 3)],
      ["threshold", pyFloat(5.0)],
      ["margin", 0.7],
    ])]])],
  ]);
}

// ---- ModelPackage v2 ----

/**
 * The bytes of a msgpack bin value, for `np.frombuffer`. Like NumPy, other values are a TypeError, and float32
 * data must have a length that is a multiple of 4.
 */
function frombuffer(value: unknown, itemSize: 1 | 4): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new PyTypeError(`a bytes-like object is required, not '${pyTypeName(value)}'`);
  }
  if (value.length % itemSize !== 0) throw new ValueError("buffer size must be a multiple of element size");
  return value;
}

/** Little-endian float32 values. */
function float32Values(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Float32Array.from({ length: bytes.length / 4 }, (_, i) => view.getFloat32(i * 4, true));
}

/**
 * Converts a parsed ModelPackage v2 into the Lumina runtime package. Reading the file when `payload` is not given
 * needs msgpack, which is not in main yet.
 */
export function buildModelPackageRuntimePayload(path: string, payload: unknown = null): LutDict {
  if (payload === null) {
    // Reading is asynchronous here. A plain Error, because this is a mistake of the caller.
    throw new Error(`Use buildModelPackageRuntimePayloadFromFile() to read the model package ${path}`);
  }
  if (!isDict(payload)) throw new ValueError("Invalid model package payload");
  const modesRaw = dictGet(payload, "modes", []);
  if (!Array.isArray(modesRaw) || modesRaw.length === 0) throw new ValueError("Model package contains no modes");
  const rawDefaults = dictGet(payload, "defaults");
  const defaults: LutDict = isDict(rawDefaults) ? rawDefaults : new Map();

  const runtimeModes: LutDict = new Map();
  for (const item of modesRaw as unknown[]) {
    if (!isDict(item)) continue;
    let colorLayers: number | bigint;
    let layerHeight: number;
    let layerOrder: string;
    let candidates: number | bigint;
    try {
      colorLayers = toPyInt(dictGet(item, "color_layers", 0));
      layerHeight = toPyFloat(dictGet(item, "layer_height_mm", 0.0));
      layerOrder = pyStr(dictGet(item, "layer_order", "Top2Bottom"));
      candidates = toPyInt(dictGet(item, "num_candidates", 0));
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) continue;
      throw error;
    }
    if (colorLayers <= 0 || layerHeight <= 0 || candidates <= 0) continue;

    let recipeBytes: Uint8Array;
    let labBytes: Uint8Array;
    try {
      recipeBytes = frombuffer(dictGet(item, "candidate_recipes", new Uint8Array()), 1);
      labBytes = frombuffer(dictGet(item, "pred_lab", new Uint8Array()), 4);
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) continue;
      throw error;
    }
    const count = Number(candidates);
    const layers = Number(colorLayers);
    if (recipeBytes.length !== count * layers || labBytes.length / 4 !== count * 3) continue;

    const recipes = Array.from({ length: count }, (_, row) => Array.from(recipeBytes.subarray(row * layers, (row + 1) * layers)));
    const mode = supportedModeDict(colorLayers, layerHeight, layerOrder);
    const fallbackThreshold = dictGet(defaults, "threshold", 5.0);
    const fallbackMargin = dictGet(defaults, "margin", 0.7);
    runtimeModes.set(mode.get("mode_key") as string, new Map<string, unknown>([
      ["layer_height_mm", mode.get("layer_height_mm")],
      ["color_layers", mode.get("color_layers")],
      ["layer_order", mode.has("layer_order") ? mode.get("layer_order") : "Top2Bottom"],
      ["candidate_recipes", recipes],
      ["pred_lab", floatRows(float32Values(labBytes), 3)],
      ["threshold", pyFloat(floatOr(dictGet(item, "threshold", fallbackThreshold), fallbackThreshold))],
      ["margin", pyFloat(floatOr(dictGet(item, "margin", fallbackMargin), fallbackMargin))],
    ]));
  }
  if (runtimeModes.size === 0) throw new ValueError("Model package contains no usable runtime modes");
  return new Map<string, unknown>([
    ["defaults", new Map<string, unknown>([
      ["threshold", pyFloat(toPyFloat(dictGet(defaults, "threshold", 5.0)))],
      ["margin", pyFloat(toPyFloat(dictGet(defaults, "margin", 0.7)))],
    ])],
    ["modes", runtimeModes],
  ]);
}

/** `float(value)`, or `float(fallback)` after a TypeError or ValueError. Errors of the fallback are not caught. */
function floatOr(value: unknown, fallback: unknown): number {
  try {
    return toPyFloat(value);
  } catch (error) {
    if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    return toPyFloat(fallback);
  }
}

// ---- OpenCV Lab ----

/** `astype(np.uint8)` of values that were clipped to 0–255; NaN becomes 0, as on arm64. */
const toUint8 = (value: number) => (Number.isNaN(value) ? 0 : value);

/** `np.clip(np.rint(x), 0, 255)` for float32 values (NaN stays NaN). */
const rintClip = (value: number) => Math.min(Math.max(roundHalfEven(value), 0), 255);

function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const difference = value - floor;
  if (difference > 0.5) return floor + 1;
  if (difference < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

const image = <T extends Float32Array | Uint8Array>(data: T) => ({ data, height: 1, width: data.length / 3, channels: 3 });

/** `np.asarray(lab, dtype=np.float32).reshape(-1, 3)`. */
const asFloat32 = (lab: ArrayLike<number>) => (lab instanceof Float32Array ? lab : Float32Array.from(lab));

function legacyLabToUint8(lab: Float32Array): Uint8Array {
  return Uint8Array.from(lab, (value) => toUint8(rintClip(value)));
}

/** OpenCV Lab, in float or in uint8 encoding, to RGB uint8. */
export function opencvLabToRgbUint8(cv: OpenCV, labArray: ArrayLike<number>): Uint8Array {
  if (labArray.length === 0) return new Uint8Array(0);
  const lab = asFloat32(labArray);
  if (detectOpencvLabEncoding(cv, lab) === "float") {
    const bgr = cv.cvtColor(image(lab), COLOR_Lab2BGR).data;
    const scaled = Uint8Array.from(bgr, (value) => toUint8(rintClip(Math.fround(value * 255))));
    return cv.cvtColor(image(scaled), COLOR_BGR2RGB).data;
  }
  const bgr = cv.cvtColor(image(legacyLabToUint8(lab)), COLOR_Lab2BGR);
  return cv.cvtColor(bgr, COLOR_BGR2RGB).data;
}

/** RGB uint8 to float32 OpenCV Lab of the native runtimes (L 0–100, a and b about −127 to 127). */
export function rgbToOpencvLabFloatSpace(cv: OpenCV, rgb: Uint8Array): Float32Array {
  if (rgb.length === 0) return new Float32Array(0);
  const bgr = cv.cvtColor(image(rgb), COLOR_RGB2BGR).data;
  const scaled = Float32Array.from(bgr, (value) => Math.fround(value / 255));
  return cv.cvtColor(image(scaled), COLOR_BGR2Lab).data;
}

function rgbToOpencvLabUint8Space(cv: OpenCV, rgb: Uint8Array): Float32Array {
  const bgr = cv.cvtColor(image(rgb), COLOR_RGB2BGR);
  return Float32Array.from(cv.cvtColor(bgr, COLOR_BGR2Lab).data);
}

function opencvLabToRgbUint8FloatSpace(cv: OpenCV, lab: Float32Array): Uint8Array {
  const bgr = cv.cvtColor(image(lab), COLOR_Lab2BGR);
  const rgb = cv.cvtColor(bgr, COLOR_BGR2RGB).data;
  return Uint8Array.from(rgb, (value) => toUint8(rintClip(Math.fround(value * 255))));
}

function opencvLabToRgbUint8Legacy(cv: OpenCV, lab: Float32Array): Uint8Array {
  const bgr = cv.cvtColor(image(legacyLabToUint8(lab)), COLOR_Lab2BGR);
  return cv.cvtColor(bgr, COLOR_BGR2RGB).data;
}

/** float32 `np.mean((a - b) ** 2)`. */
function meanSquaredError(a: Float32Array, b: Float32Array): number {
  return mean(Float32Array.from(a, (value, i) => {
    const difference = Math.fround(value - b[i]!);
    return Math.fround(difference * difference);
  }));
}

/**
 * Whether OpenCV Lab values use the float encoding or the older uint8 encoding. The limits are float32, like the
 * Python floats that NumPy 2 compares with a float32 array. When both are possible, the encoding that converts
 * back with the smaller mean squared error wins, and float wins ties.
 */
export function detectOpencvLabEncoding(cv: OpenCV, labArray: ArrayLike<number>): "float" | "uint8" {
  if (labArray.length === 0) return "uint8";
  const lab = asFloat32(labArray);
  const below = Math.fround(-1e-3);
  if (lab.some((value) => value < below)) return "float";
  if (lab.some((value, i) => value > (i % 3 === 0 ? 100.5 : 127.5))) return "uint8";
  const step = Math.fround(1e-3);
  if (lab.some((value) => Math.abs(Math.fround(value - roundHalfEven(value))) > step)) return "float";

  const floatScore = meanSquaredError(rgbToOpencvLabFloatSpace(cv, opencvLabToRgbUint8FloatSpace(cv, lab)), lab);
  const uint8Score = meanSquaredError(rgbToOpencvLabUint8Space(cv, opencvLabToRgbUint8Legacy(cv, lab)), lab);
  return floatScore <= uint8Score ? "float" : "uint8";
}

/** Standard L*a*b* (L 0–100) to RGB uint8 through OpenCV's uint8 Lab encoding. */
export function standardLabToRgbUint8(cv: OpenCV, labArray: ArrayLike<number>): Uint8Array {
  if (labArray.length === 0) return new Uint8Array(0);
  const lab = Float32Array.from(asFloat32(labArray));
  const clip = (value: number) => Math.min(Math.max(value, 0), 255);
  for (let i = 0; i < lab.length; i += 3) {
    lab[i] = clip(Math.fround(Math.fround(lab[i]! * 255) / 100));
    lab[i + 1] = clip(Math.fround(lab[i + 1]! + 128));
    lab[i + 2] = clip(Math.fround(lab[i + 2]! + 128));
  }
  return opencvLabToRgbUint8(cv, lab);
}

let openCv: Promise<OpenCV> | null = null;

/** One OpenCV instance per Worker for LUT colour conversions, loaded the first time it is needed. */
export function nativeOpenCV(): Promise<OpenCV> {
  openCv ??= loadOpenCV();
  return openCv;
}

// ---- files ----
//
// Without reference/ChromaPrint3D, upstream uses the data bundled in assets/native_sources/ChromaPrint3D. These six
// files are published unchanged as static data (Apache-2.0). Paths are upstream paths for bundled files and library
// paths ("lut-preset/...") for the user's files. Nothing else can be read: an absolute or ".." path that upstream
// would resolve against its working folder is treated as a missing file.

const BUNDLED_DATA_ROOT = "assets/native_sources/ChromaPrint3D/data";
export const REFERENCE_DB_ROOT = `${BUNDLED_DATA_ROOT}/dbs`;
export const REFERENCE_MODEL_PACK_ROOT = `${BUNDLED_DATA_ROOT}/model_packs`;
export const REFERENCE_FORWARD_MODEL_ROOT = `${BUNDLED_DATA_ROOT}/models/forward`;
export const BUNDLED_NATIVE_FILES: readonly string[] = [
  `${REFERENCE_DB_ROOT}/PLA/BambuLab/CMYW_008_5L.json`,
  `${REFERENCE_DB_ROOT}/PLA/BambuLab/RYBWCMKG_004_10L_001.json`,
  `${REFERENCE_DB_ROOT}/PLA/BambuLab/RYBWCMKG_008_5L_001.json`,
  `${REFERENCE_DB_ROOT}/PLA/BambuLab/RYBW_008_5L.json`,
  `${REFERENCE_MODEL_PACK_ROOT}/bambulab_pla.msgpack`,
  `${REFERENCE_FORWARD_MODEL_ROOT}/bambulab_pla_stage_B.json`,
];

/** `/`-joined parts without "." and with ".." applied. Null if ".." leaves the top. */
export function resolveRelativePath(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

/** `str(Path(path).resolve())`: a relative path, or the text itself when it cannot be one. */
export function resolveNativePath(path: string): string {
  return path.startsWith("/") ? path : (resolveRelativePath(path) ?? path);
}

const LUTS_ROOT = "lut-preset";
const isLibraryPath = (path: string) => path.startsWith(`${LUTS_ROOT}/`);

/**
 * Reads a LUT file: a user's library file, a bundled file or a temporary file of `engine/storage` (such as the
 * runtime LUT of a multi-LUT selection). Any other path is a missing file.
 */
export async function readNativeFile(path: string): Promise<Uint8Array<ArrayBuffer>> {
  if (BUNDLED_NATIVE_FILES.includes(path)) return readStaticData(path);
  if (isLibraryPath(path)) return readUserFileBytes(path);
  try {
    return await readFileBytes(path);
  } catch (error) {
    // An invalid storage path, such as an absolute one, is a file that does not exist here.
    if (error instanceof OSError && !(error instanceof FileNotFoundError)) {
      throw new FileNotFoundError(2, "No such file or directory", path);
    }
    throw error;
  }
}

export async function nativeFileExists(path: string): Promise<boolean> {
  if (BUNDLED_NATIVE_FILES.includes(path)) return true;
  if (isLibraryPath(path)) return (await getUserFile(path)) !== undefined;
  try {
    return (await readFile(path)) !== null;
  } catch (error) {
    if (error instanceof OSError) return false;
    throw error;
  }
}

/** `json.loads(Path(path).read_text(encoding="utf-8"))`. */
async function readNativeJson(path: string): Promise<unknown> {
  return lutJsonLoads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readNativeFile(path)));
}

/** The bundled files directly in `directory` (`glob("*.json")`) or below it (`rglob`), sorted like `sorted(Path)`. */
function bundledFiles(directory: string, recursive: boolean, extension: string): string[] {
  const resolved = resolveRelativePath(directory);
  if (resolved === null) return [];
  return BUNDLED_NATIVE_FILES
    .filter((path) => path.startsWith(`${resolved}/`) && path.endsWith(extension))
    .filter((path) => recursive || !path.slice(resolved.length + 1).includes("/"))
    .sort(comparePaths);
}

/** `Path` ordering: part by part. */
function comparePaths(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  }
  return left.length - right.length;
}

/** `Path(directory).exists()` for a bundled folder. */
const bundledFolderExists = (directory: string) => bundledFiles(directory, true, "").length > 0;

/** Discovered native assets of one source. `NativeReferenceContext` of upstream. */
export interface NativeReferenceContext {
  source_kind: string;
  primary_path: string;
  package_path: string | null;
  stage_model_path: string | null;
  recipe_path: string | null;
  db_paths: string[];
  supported_modes: LutDict[];
  channel_keys: string[];
  vendor: string | null;
  material_type: string | null;
}

export function nativeContext(
  fields: Partial<NativeReferenceContext> & Pick<NativeReferenceContext, "source_kind" | "primary_path">,
): NativeReferenceContext {
  return {
    package_path: null, stage_model_path: null, recipe_path: null, db_paths: [], supported_modes: [], channel_keys: [],
    vendor: null, material_type: null, ...fields,
  };
}

function channelKeySetsMatch(expected: Iterable<unknown>, candidate: Iterable<unknown>): boolean {
  const a = normalizeChannelKeys(expected);
  const b = normalizeChannelKeys(candidate);
  return a.length > 0 && a.length === b.length && a.every((key) => b.includes(key));
}

function channelKeySetContains(expected: Iterable<unknown>, candidate: Iterable<unknown>): boolean {
  const a = new Set(normalizeChannelKeys(expected));
  const b = normalizeChannelKeys(candidate);
  return a.size > 0 && b.length > 0 && b.every((key) => a.has(key));
}

export function extractStageModelChannelKeys(data: unknown): string[] {
  if (!isDict(data)) return [];
  const explicit = dictGet(data, "channel_keys");
  if (Array.isArray(explicit)) return explicit.map(pyStr).filter((key) => key !== "");
  const params = dictGet(data, "parameters", new Map());
  const channels = isDict(params) ? dictGet(params, "channels") : null;
  if (!Array.isArray(channels)) return [];
  const keys: string[] = [];
  for (const channel of channels as unknown[]) {
    if (!isDict(channel)) continue;
    const color = pyStrip(pyStr(dictGet(channel, "color_name", "")));
    const material = pyStrip(pyStr(dictGet(channel, "material", "PLA Basic"))) || "PLA Basic";
    if (color) keys.push(buildChannelKey(color, material));
  }
  return keys;
}

export function extractColordbChannelKeys(data: unknown): string[] {
  if (!isDict(data)) return [];
  const palette = dictGet(data, "palette");
  if (!Array.isArray(palette)) return [];
  const keys: string[] = [];
  for (const item of palette as unknown[]) {
    if (!isDict(item)) continue;
    const color = pyStrip(pyStr(dictGet(item, "color", "")));
    const material = pyStrip(pyStr(dictGet(item, "material", "PLA Basic"))) || "PLA Basic";
    if (color) keys.push(buildChannelKey(color, material));
  }
  return keys;
}

/**
 * Rethrows errors that `except Exception` must not hide in the browser: a site file that could not be loaded is a
 * network or version problem, not a damaged or missing LUT, so it must not change which sources are used.
 */
export function rethrowSiteErrors(error: unknown): void {
  if (error instanceof ResourceLoadError) throw error;
}

/** A check that reads a JSON file and treats any error as "not compatible", like upstream's `except Exception`. */
async function compatibleJson(path: string, check: (data: unknown) => boolean): Promise<boolean> {
  let data: unknown;
  try {
    data = await readNativeJson(path);
  } catch (error) {
    rethrowSiteErrors(error);
    return false;
  }
  return check(data);
}

/** The compatible ColorDBs of exactly one layer mode, sorted. Unreadable files and other payloads are skipped. */
export async function selectNativeDbPathsForMode(
  dbPaths: Iterable<string>, colorLayers: number, layerHeightMm: number,
  expectedChannelKeys: Iterable<unknown> | null = null, layerOrder: string | null = null,
): Promise<string[]> {
  const matched: string[] = [];
  const expected = [...(expectedChannelKeys ?? [])];
  for (const path of dbPaths) {
    let data: unknown;
    try {
      data = await readNativeJson(path);
    } catch (error) {
      rethrowSiteErrors(error);
      continue;
    }
    if (!looksLikeReferenceColordb(data)) continue;
    if (expected.length > 0 && !channelKeySetContains(expected, extractColordbChannelKeys(data))) continue;
    const map = data as LutDict;
    const dbLayers = Number(toPyInt(dictGet(map, "max_color_layers", firstRecipeLength(map))));
    const dbHeight = toPyFloat(dictGet(map, "layer_height_mm", 0.08));
    const dbOrder = pyStr(dictGet(map, "layer_order", "Top2Bottom"));
    if (dbLayers !== colorLayers || Math.abs(dbHeight - layerHeightMm) > 1e-3) continue;
    if (layerOrder && dbOrder !== layerOrder) continue;
    matched.push(resolveNativePath(path));
  }
  return [...new Set(matched)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export const isCompatibleStageModel = (path: string, keys: Iterable<unknown>) =>
  compatibleJson(path, (data) => channelKeySetsMatch(keys, extractStageModelChannelKeys(data)));

export const isCompatibleColordb = (path: string, keys: Iterable<unknown>) =>
  compatibleJson(path, (data) => channelKeySetContains(keys, extractColordbChannelKeys(data)));

export async function isCompatibleModelPackage(path: string, keys: Iterable<unknown>): Promise<boolean> {
  let context: NativeReferenceContext;
  try {
    context = await parseModelPackageFile(path);
  } catch (error) {
    rethrowSiteErrors(error);
    return false;
  }
  return channelKeySetsMatch(keys, context.channel_keys);
}

async function filterCompatiblePaths(
  paths: Iterable<string>, keys: Iterable<unknown>, check: (path: string, keys: Iterable<unknown>) => Promise<boolean>,
): Promise<string[]> {
  const expected = [...keys];
  const compatible: string[] = [];
  for (const path of paths) if (await check(path, expected)) compatible.push(path);
  return compatible;
}

const vendorToken = (vendor: string) => pyLower(vendor).replaceAll(" ", "");

export function globalStageModelFor(vendor: string | null, materialType: string | null): string | null {
  if (!vendor || !materialType) return null;
  const candidate = `${REFERENCE_FORWARD_MODEL_ROOT}/${vendorToken(vendor)}_${pyLower(materialType)}_stage_B.json`;
  return BUNDLED_NATIVE_FILES.includes(candidate) ? candidate : null;
}

export function globalModelPackFor(vendor: string | null, materialType: string | null): string | null {
  if (!vendor || !materialType) return null;
  const candidate = `${REFERENCE_MODEL_PACK_ROOT}/${vendorToken(vendor)}_${pyLower(materialType)}.msgpack`;
  return BUNDLED_NATIVE_FILES.includes(candidate) ? candidate : null;
}

export function globalDbsFor(vendor: string | null, materialType: string | null): string[] {
  if (!materialType) return [];
  const materialRoot = `${REFERENCE_DB_ROOT}/${materialType}`;
  if (vendor && bundledFolderExists(`${materialRoot}/${vendor}`)) return bundledFiles(`${materialRoot}/${vendor}`, false, ".json");
  if (bundledFolderExists(materialRoot)) return bundledFiles(materialRoot, true, ".json");
  return [];
}

/** The context of a parsed ModelPackage v2. Reads the bundled stage model and ColorDBs that may belong to it. */
export async function parseModelPackagePayload(payload: unknown, path: string): Promise<NativeReferenceContext> {
  if (!isDict(payload)) throw new ValueError("Invalid model package payload");
  const supportedModes: LutDict[] = [];
  const modesRaw = dictGet(payload, "modes", []);
  if (Array.isArray(modesRaw)) {
    for (const item of modesRaw as unknown[]) {
      if (!isDict(item)) continue;
      try {
        supportedModes.push(supportedModeDict(
          toPyInt(dictGet(item, "color_layers", 0)),
          toPyFloat(dictGet(item, "layer_height_mm", 0.0)),
          pyStr(dictGet(item, "layer_order", "Top2Bottom")),
        ));
      } catch (error) {
        if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      }
    }
  }
  const rawScope = dictGet(payload, "scope");
  const scope: LutDict = isDict(rawScope) ? rawScope : new Map();
  const channelKeys = pyIterate(dictGet(payload, "channel_keys", [])).map(pyStr).filter((key) => key !== "");
  const vendorValue = dictGet(scope, "vendor");
  const materialValue = dictGet(scope, "material_type");
  const vendor = vendorValue === null ? null : pyStr(vendorValue);
  const materialType = materialValue === null ? null : pyStr(materialValue);
  let stageModelPath = globalStageModelFor(vendor, materialType);
  if (stageModelPath && !(await isCompatibleStageModel(stageModelPath, channelKeys))) stageModelPath = null;
  const explicit = dictGet(payload, "selected_db_paths");
  const dbPaths = Array.isArray(explicit) && explicit.length > 0
    ? (explicit as unknown[]).map(pyStr).filter((item) => item !== "").map(resolveNativePath)
    : await filterCompatiblePaths(globalDbsFor(vendor, materialType), channelKeys, isCompatibleColordb);
  return nativeContext({
    source_kind: SOURCE_KIND_PACKAGE,
    primary_path: path,
    package_path: path,
    stage_model_path: stageModelPath,
    db_paths: dbPaths,
    supported_modes: supportedModes,
    channel_keys: channelKeys,
    vendor,
    material_type: materialType,
  });
}

/** `msgpack.unpackb(Path(path).read_bytes(), raw=False)`. */
export async function readModelPackage(path: string): Promise<unknown> {
  return lutMsgpackLoads(await readNativeFile(path));
}

export async function parseModelPackageFile(path: string): Promise<NativeReferenceContext> {
  return parseModelPackagePayload(await readModelPackage(path), path);
}

/** `build_model_package_runtime_payload(path)` without a parsed payload: reads the file first. */
export async function buildModelPackageRuntimePayloadFromFile(path: string): Promise<LutDict> {
  return buildModelPackageRuntimePayload(path, await readModelPackage(path));
}

/** Vendor and material type of a bundled ColorDB: `dbs/<material>/<vendor>/...`. */
function inferVendorMaterialFromDbPath(path: string): [vendor: string | null, materialType: string | null] {
  if (!path.startsWith(`${REFERENCE_DB_ROOT}/`)) return [null, null];
  const parts = path.slice(REFERENCE_DB_ROOT.length + 1).split("/");
  return parts.length >= 3 ? [parts[1]!, parts[0]!] : [null, null];
}

function channelKeysOfPalette(palette: unknown): string[] {
  return pyIterate(palette).filter(isDict).map((item) =>
    buildChannelKey(pyStr(dictGet(item, "color", "")), pyStr(dictGet(item, "material", "PLA Basic"))));
}

/** `len(value)` for parsed JSON and msgpack values. */
function pyLen(value: unknown): number {
  if (typeof value === "string") return [...value].length;
  if (Array.isArray(value) || value instanceof Uint8Array) return value.length;
  if (isDict(value)) return value.size;
  throw new PyTypeError(`object of type '${pyTypeName(value)}' has no len()`);
}

/** `data.get("entries", [])[0].get("recipe", [])`, which upstream evaluates even when it is not used. */
function firstRecipeLength(data: LutDict): number {
  const entries = dictGet(data, "entries", []);
  if (!pyBool(entries)) return 0;
  const first = Array.isArray(entries) ? entries[0] : pyIterate(entries)[0];
  return pyLen(dictGet(first, "recipe", []));
}

/**
 * The native assets of a source file. `data` is its parsed content; without it, a JSON file is read. Model
 * packages are read again from their file, as upstream does. Stage models also use the model package and ColorDBs
 * next to them or bundled for their vendor and material.
 */
export async function discoverNativeReferenceContext(
  path: string, data?: unknown,
): Promise<NativeReferenceContext | null> {
  const resolved = resolveNativePath(path);
  if (resolved.toLowerCase().endsWith(".msgpack")) return parseModelPackageFile(resolved);
  let content = data;
  if (content === undefined && resolved.toLowerCase().endsWith(".json")) {
    try {
      content = await readNativeJson(resolved);
    } catch (error) {
      rethrowSiteErrors(error);
      return null;
    }
  }
  if (looksLikeReferenceRecipeSet(content)) {
    const map = content as LutDict;
    const rawMeta = dictGet(map, "meta");
    const meta: LutDict = isDict(rawMeta) ? rawMeta : new Map();
    const palette = dictGet(map, "palette", []);
    return nativeContext({
      source_kind: SOURCE_KIND_PACKAGE,
      primary_path: resolved,
      recipe_path: resolved,
      supported_modes: [supportedModeDict(
        recipeColorLayers(dictGet(map, "recipes", []), meta),
        dictGet(meta, "layer_height_mm", 0.08),
        pyStr(dictGet(meta, "layer_order", "Top2Bottom")),
      )],
      channel_keys: Array.isArray(palette) ? channelKeysOfPalette(palette) : [],
    });
  }
  if (looksLikeReferenceColordb(content)) {
    const map = content as LutDict;
    const [vendor, materialType] = inferVendorMaterialFromDbPath(resolved);
    const layers = dictGet(map, "max_color_layers", firstRecipeLength(map));
    return nativeContext({
      source_kind: SOURCE_KIND_COLORD_DB,
      primary_path: resolved,
      db_paths: [resolved],
      supported_modes: [supportedModeDict(
        toPyInt(layers), dictGet(map, "layer_height_mm", 0.08), pyStr(dictGet(map, "layer_order", "Top2Bottom")),
      )],
      channel_keys: channelKeysOfPalette(dictGet(map, "palette", [])),
      vendor,
      material_type: materialType,
    });
  }
  if (looksLikeReferenceStageModel(content)) {
    const map = content as LutDict;
    const [vendor, materialType] = inferVendorMaterialFromStagePath(resolved);
    const channelKeys = extractStageModelChannelKeys(map);
    const selectedDbPaths = dictGet(map, "selected_db_paths");
    let packages: string[];
    let dbPaths: string[];
    if (Array.isArray(selectedDbPaths) && selectedDbPaths.length > 0) {
      dbPaths = (selectedDbPaths as unknown[]).map(pyStr).filter((item) => item !== "").map(resolveNativePath);
      packages = [];
    } else {
      packages = await findNearbyMsgpack(resolved);
      dbPaths = await findNearbyJson(resolved, looksLikeReferenceColordb);
    }
    const globalPackage = globalModelPackFor(vendor, materialType);
    if (globalPackage && !packages.includes(globalPackage)) packages.unshift(globalPackage);
    if (!pyBool(selectedDbPaths)) {
      const globalDbs = globalDbsFor(vendor, materialType);
      if (globalDbs.length > 0) dbPaths = [...new Set([...globalDbs, ...dbPaths])];
    }
    packages = await filterCompatiblePaths(packages, channelKeys, isCompatibleModelPackage);
    dbPaths = await filterCompatiblePaths(dbPaths, channelKeys, isCompatibleColordb);
    const supportedModes = packages.length > 0 ? (await parseModelPackageFile(packages[0]!)).supported_modes : [];
    return nativeContext({
      source_kind: SOURCE_KIND_STAGE_MODEL,
      primary_path: resolved,
      package_path: packages[0] ?? null,
      stage_model_path: resolved,
      db_paths: dbPaths,
      supported_modes: supportedModes,
      channel_keys: channelKeys,
      vendor,
      material_type: materialType,
    });
  }
  return null;
}

/** Vendor and material type from a stage model name: `<vendor>_<material>[_stage_B].json`. */
function inferVendorMaterialFromStagePath(path: string): [vendor: string | null, materialType: string | null] {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  let stem = pyLower(dot > 0 ? name.slice(0, dot) : name);
  if (stem.endsWith("_stage_b")) stem = stem.slice(0, -8);
  const parts = stem.split("_");
  return parts.length >= 2 ? [parts[0]!.replaceAll("bambulab", "BambuLab"), parts[1]!.toUpperCase()] : [null, null];
}

const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/**
 * The files directly in `directory` with this extension (`Path(directory).glob("*.ext")`, which includes names
 * starting with "."). Folders that can be listed here: bundled folders, folders of the user's LUT library, and the
 * temporary folder of an engine. Any other folder, such as the folder above the library, has no files here.
 */
async function filesIn(directory: string, extension: string): Promise<string[]> {
  const direct = (paths: string[]) => paths.filter((path) =>
    path.startsWith(`${directory}/`) && !path.slice(directory.length + 1).includes("/") && path.endsWith(extension));
  if (directory === BUNDLED_DATA_ROOT || directory.startsWith(`${BUNDLED_DATA_ROOT}/`)) {
    return bundledFiles(directory, false, extension);
  }
  if (directory === LUTS_ROOT || directory.startsWith(`${LUTS_ROOT}/`)) {
    return direct((await listUserFiles(directory)).map((file) => file.path));
  }
  // A temporary file is `<engine id>/<name>`.
  if (directory !== "" && !directory.includes("/") && directory !== "assets") return direct(await listFilePaths());
  return [];
}

/** The folder of `path` and the folder above it (upstream: unless it is the file system root). */
function nearbyRoots(path: string): string[] {
  const parent = parentOf(path);
  return parent === "" ? [parent] : [parent, parentOf(parent)];
}

/** `_find_nearby_json`: readable JSON files next to `path` or one folder up that pass `predicate`, sorted. */
async function findNearbyJson(path: string, predicate: (data: unknown) => boolean): Promise<string[]> {
  const results: string[] = [];
  for (const root of nearbyRoots(path)) {
    for (const candidate of await filesIn(root, ".json")) {
      if (results.includes(candidate)) continue;
      let data: unknown;
      try {
        data = await readNativeJson(candidate);
      } catch (error) {
        rethrowSiteErrors(error);
        continue;
      }
      if (predicate(data)) results.push(candidate);
    }
  }
  return results.sort(compareCodePoints);
}

/** `_find_nearby_msgpack`: msgpack files next to `path` or one folder up, sorted. */
async function findNearbyMsgpack(path: string): Promise<string[]> {
  const results: string[] = [];
  for (const root of nearbyRoots(path)) {
    for (const candidate of await filesIn(root, ".msgpack")) if (!results.includes(candidate)) results.push(candidate);
  }
  return results.sort(compareCodePoints);
}
