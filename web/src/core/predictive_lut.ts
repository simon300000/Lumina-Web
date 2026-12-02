// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/predictive_lut.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Predictive LUT runtimes: candidate recipes with their predicted OpenCV Lab colours. They come, in this order,
// from the runtime package in the metadata, a model package file, or a representative recipe JSON. A stage model
// needs the `modeling` package of reference/ChromaPrint3D, which the standard installation does not have: upstream
// fails to import it and falls back silently, so the Web version goes straight to the same fallback and does not
// port stage models. A recipe that is not in the runtime package cannot be predicted: that is an error, never the
// nearest colour.
//
// Upstream caches model packages and recipe files by path for the life of the process; here they are read each
// time, so a replaced file is not served from a stale cache.
import { LUTMetadata, getSupportedModes, isPredictiveLut } from "../config/lut_metadata";
import { OverflowError, PyTypeError, ValueError } from "../engine/errors";
import { pyInt, pyStr, pyTypeName } from "../lib/py_builtins";
import { PyFloat } from "../lib/python_json";
import { COLOR_BGR2Lab, COLOR_RGB2BGR, type OpenCV } from "../wasm/opencv";
import { type LutDict, dictGet, isDict, lutJsonLoads, toPyFloat, toPyInt } from "./lut_payload";
import {
  asFloat32Array, buildRecipeRuntimePayload, detectOpencvLabEncoding, opencvLabToRgbUint8, readModelPackage,
  readNativeFile, rgbToOpencvLabFloatSpace,
} from "./native_reference";
import { buildModeKey, convertRecipeBetweenOrders } from "./recipe_order";

/** A C-ordered array with its (rows, columns). */
export interface Rows<T> {
  data: T;
  shape: [rows: number, columns: number];
}

/** Candidates of one mode: int32 recipes (N, layers) and float32 OpenCV Lab (N, 3). */
export interface PredictiveModeRuntime {
  mode_key: string;
  layer_height_mm: number;
  color_layers: number | bigint;
  layer_order: string;
  candidate_recipes: Rows<Int32Array>;
  pred_lab: Rows<Float32Array>;
  threshold: number;
  margin: number;
  substrate_idx: number | bigint | null;
}

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;

/** One value of `np.asarray(value, dtype=np.int32)`. */
function toInt32(value: unknown): number {
  let integer: bigint;
  if (typeof value === "number" && !Number.isInteger(value)) {
    if (Number.isNaN(value)) throw new ValueError("cannot convert float NaN to integer");
    if (!Number.isFinite(value)) throw new OverflowError("cannot convert float infinity to integer");
    integer = BigInt(Math.trunc(value));
  } else if (value === null || Array.isArray(value) || isDict(value)) {
    throw new PyTypeError(
      `int() argument must be a string, a bytes-like object or a real number, not '${pyTypeName(value)}'`,
    );
  } else {
    integer = pyInt(value instanceof PyFloat ? value.value : value);
  }
  if (integer < INT32_MIN || integer > INT32_MAX) {
    throw new OverflowError(`Python integer ${integer} out of bounds for int32`);
  }
  return Number(integer);
}

/** `np.asarray(rows, dtype=np.int32)` for a list of lists, with its shape. */
function asInt32Rows(value: unknown): { data: Int32Array; shape: number[] } {
  // The shape and its errors are the same as for float32.
  const { shape } = asFloat32Array(Array.isArray(value) ? (value as unknown[]).map((row) => (Array.isArray(row) ? row.map(() => 0) : 0)) : value);
  const flat = shape.length === 2 ? (value as unknown[][]).flat() : Array.isArray(value) ? (value as unknown[]) : [value];
  return { data: Int32Array.from(flat, toInt32), shape };
}

function parseModeBlock(modeKey: string, payload: LutDict, threshold: number, margin: number): PredictiveModeRuntime | null {
  const recipesRaw = dictGet(payload, "candidate_recipes");
  const predLabRaw = dictGet(payload, "pred_lab");
  if (!Array.isArray(recipesRaw) || !Array.isArray(predLabRaw)) return null;
  const recipes = asInt32Rows(recipesRaw);
  const predLab = asFloat32Array(predLabRaw);
  if (recipes.shape.length !== 2 || predLab.shape.length !== 2 || predLab.shape[0] !== recipes.shape[0] ||
    predLab.shape[1] !== 3) {
    return null;
  }
  const substrate = dictGet(payload, "substrate_idx");
  return {
    mode_key: modeKey,
    layer_height_mm: toPyFloat(dictGet(payload, "layer_height_mm", 0.0)),
    color_layers: toPyInt(dictGet(payload, "color_layers", recipes.shape[1])),
    layer_order: pyStr(dictGet(payload, "layer_order", "Top2Bottom")),
    candidate_recipes: { data: recipes.data, shape: [recipes.shape[0]!, recipes.shape[1]!] },
    pred_lab: { data: predLab.data, shape: [predLab.shape[0]!, 3] },
    threshold: toPyFloat(dictGet(payload, "threshold", threshold)),
    margin: toPyFloat(dictGet(payload, "margin", margin)),
    substrate_idx: substrate === null ? null : toPyInt(substrate),
  };
}

/** The runtime modes in the `runtime_package` of LUT V2 metadata. */
export function loadPredictiveModes(metadata: LUTMetadata | null): Map<string, PredictiveModeRuntime> {
  const modes = new Map<string, PredictiveModeRuntime>();
  if (metadata === null || !isPredictiveLut(metadata)) return modes;
  const runtimePackage = metadata.extensions.get("runtime_package");
  if (!isDict(runtimePackage)) return modes;
  const rawDefaults = dictGet(runtimePackage, "defaults");
  const defaults: LutDict = isDict(rawDefaults) ? rawDefaults : new Map();
  const threshold = toPyFloat(dictGet(defaults, "threshold", 5.0));
  const margin = toPyFloat(dictGet(defaults, "margin", 0.7));
  const modesRaw = dictGet(runtimePackage, "modes", new Map());
  if (!isDict(modesRaw)) return modes;
  for (const [key, payload] of modesRaw) {
    if (!isDict(payload)) continue;
    const parsed = parseModeBlock(pyStr(key), payload, threshold, margin);
    if (parsed !== null) modes.set(parsed.mode_key, parsed);
  }
  return modes;
}

/** `np.frombuffer(value, dtype)` for the bin values of a model package. */
function bytesOf(value: unknown, itemSize: 1 | 4): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new PyTypeError(`a bytes-like object is required, not '${pyTypeName(value)}'`);
  if (value.length % itemSize !== 0) throw new ValueError("buffer size must be a multiple of element size");
  return value;
}

/** `.reshape(rows, columns)`. */
function checkReshape(size: number, rows: number, columns: number): void {
  if (size !== rows * columns) throw new ValueError(`cannot reshape array of size ${size} into shape (${rows},${columns})`);
}

/** The modes of a model package file. Unlike the runtime package builder, malformed modes are errors here. */
async function loadNativePackageModes(packagePath: string): Promise<Map<string, PredictiveModeRuntime>> {
  const modes = new Map<string, PredictiveModeRuntime>();
  const payload = await readModelPackage(packagePath);
  if (!isDict(payload)) return modes;
  const rawDefaults = dictGet(payload, "defaults");
  const defaults: LutDict = isDict(rawDefaults) ? rawDefaults : new Map();
  const threshold = toPyFloat(dictGet(defaults, "threshold", 5.0));
  const margin = toPyFloat(dictGet(defaults, "margin", 0.7));
  const modesRaw = dictGet(payload, "modes", []);
  if (!Array.isArray(modesRaw)) return modes;
  for (const item of modesRaw as unknown[]) {
    if (!isDict(item)) continue;
    const colorLayers = Number(toPyInt(dictGet(item, "color_layers", 0)));
    const layerHeight = toPyFloat(dictGet(item, "layer_height_mm", 0.0));
    const modeKey = buildModeKey(layerHeight, colorLayers);
    const count = Number(toPyInt(dictGet(item, "num_candidates", 0)));
    if (count <= 0 || colorLayers <= 0) continue;
    const recipeBytes = bytesOf(dictGet(item, "candidate_recipes", new Uint8Array()), 1);
    checkReshape(recipeBytes.length, count, colorLayers);
    const labBytes = bytesOf(dictGet(item, "pred_lab", new Uint8Array()), 4);
    checkReshape(labBytes.length / 4, count, 3);
    const view = new DataView(labBytes.buffer, labBytes.byteOffset, labBytes.byteLength);
    const substrate = dictGet(item, "substrate_idx");
    modes.set(modeKey, {
      mode_key: modeKey,
      layer_height_mm: layerHeight,
      color_layers: colorLayers,
      layer_order: pyStr(dictGet(item, "layer_order", "Top2Bottom")),
      candidate_recipes: { data: Int32Array.from(recipeBytes), shape: [count, colorLayers] },
      pred_lab: { data: Float32Array.from({ length: count * 3 }, (_, i) => view.getFloat32(i * 4, true)), shape: [count, 3] },
      threshold: toPyFloat(dictGet(item, "threshold", threshold)),
      margin: toPyFloat(dictGet(item, "margin", margin)),
      substrate_idx: substrate === null ? null : toPyInt(substrate),
    });
  }
  return modes;
}

async function loadNativeRecipeModes(recipePath: string): Promise<Map<string, PredictiveModeRuntime>> {
  // Not yet Python's UnicodeDecodeError for invalid UTF-8: the shared decoder is not in main.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readNativeFile(recipePath));
  const runtimePackage = buildRecipeRuntimePayload(lutJsonLoads(text));
  return loadPredictiveModes(new LUTMetadata({
    extensions: new Map([["runtime_package", runtimePackage]]), capabilities: ["predictive_match"],
  }));
}

/** The mode for the print settings: the same key, or the same layers and nearly the same layer height. */
export function selectPredictiveMode(
  modes: Map<string, PredictiveModeRuntime>, layerHeightMm: number, colorLayers: number, layerOrder: string,
): PredictiveModeRuntime | null {
  if (modes.size === 0) return null;
  let selected = modes.get(buildModeKey(layerHeightMm, colorLayers)) ?? null;
  if (selected === null) {
    for (const candidate of modes.values()) {
      if (Math.abs(candidate.layer_height_mm - layerHeightMm) <= 1e-3 && Number(candidate.color_layers) === colorLayers) {
        selected = candidate;
        break;
      }
    }
  }
  if (selected === null) return null;
  if (selected.layer_order === layerOrder) return selected;
  const [rows, columns] = selected.candidate_recipes.shape;
  const converted = new Int32Array(rows * columns);
  for (let row = 0; row < rows; row++) {
    const recipe = selected.candidate_recipes.data.subarray(row * columns, (row + 1) * columns);
    converted.set(convertRecipeBetweenOrders(recipe, selected.layer_order, layerOrder), row * columns);
  }
  return { ...selected, layer_order: layerOrder, candidate_recipes: { data: converted, shape: [rows, columns] } };
}

/** The runtime for the print settings, from the metadata, a model package or a recipe file. */
export async function resolvePredictiveRuntime(
  metadata: LUTMetadata | null, layerHeightMm: number, colorLayers: number, layerOrder: string,
): Promise<PredictiveModeRuntime | null> {
  if (metadata === null) return null;
  let modes = loadPredictiveModes(metadata);
  if (modes.size === 0) {
    const packagePath = metadata.extensions.get("native_model_package_path");
    if (typeof packagePath === "string" && packagePath) modes = await loadNativePackageModes(packagePath);
  }
  if (modes.size === 0) {
    const recipePath = metadata.extensions.get("native_recipe_path");
    if (typeof recipePath === "string" && recipePath) modes = await loadNativeRecipeModes(recipePath);
  }
  // A stage model would come next. Without `modeling` it always fails, and upstream then returns None.
  return selectPredictiveMode(modes, layerHeightMm, colorLayers, layerOrder);
}

export interface SupportedMode {
  mode_key: string;
  color_layers: number | bigint;
  layer_height_mm: number;
  layer_order: string;
}

const describe = (mode: PredictiveModeRuntime): SupportedMode => ({
  mode_key: mode.mode_key, color_layers: mode.color_layers, layer_height_mm: mode.layer_height_mm,
  layer_order: mode.layer_order,
});

export async function listPredictiveSupportedModes(metadata: LUTMetadata | null): Promise<SupportedMode[]> {
  if (metadata === null) return [];
  const explicit = getSupportedModes(metadata);
  if (explicit.length > 0) return explicit;
  const embedded = loadPredictiveModes(metadata);
  if (embedded.size > 0) return [...embedded.values()].map(describe);
  const packagePath = metadata.extensions.get("native_model_package_path");
  if (typeof packagePath === "string" && packagePath) return [...(await loadNativePackageModes(packagePath)).values()].map(describe);
  const recipePath = metadata.extensions.get("native_recipe_path");
  if (typeof recipePath === "string" && recipePath) return [...(await loadNativeRecipeModes(recipePath)).values()].map(describe);
  return [];
}

export interface RecipeColorPrediction {
  rgb: number[];
  lab: number[];
  source: string;
  runtime_mode_key: string;
}

/**
 * The colour of a recipe. Without a stage model, only a recipe that is in the runtime package can be predicted;
 * any other recipe is a ValueError.
 */
export async function predictRecipeColor(
  cv: OpenCV, metadata: LUTMetadata, recipe: readonly unknown[], layerHeightMm: number, colorLayers: number,
  layerOrder: string,
): Promise<RecipeColorPrediction> {
  // Upstream resolves the runtime once before the stage model and once after it. Errors of the first call matter.
  const first = await resolvePredictiveRuntime(metadata, layerHeightMm, colorLayers, layerOrder);
  if (first !== null) asInt32Rows([recipe]);
  const runtime = await resolvePredictiveRuntime(metadata, layerHeightMm, colorLayers, layerOrder);
  if (runtime === null) throw new ValueError("No predictive runtime available for this source");

  let converted = Array.from(asInt32Rows([recipe]).data);
  if (runtime.layer_order !== layerOrder) converted = convertRecipeBetweenOrders(converted, layerOrder, runtime.layer_order);
  const [rows, columns] = runtime.candidate_recipes.shape;
  const length = converted.length;
  if (columns !== length && columns !== 1 && length !== 1) {
    throw new ValueError(`operands could not be broadcast together with shapes (${rows},${columns}) (${length},) `);
  }
  const width = Math.max(columns, length);
  const recipes = runtime.candidate_recipes.data;
  let index = -1;
  for (let row = 0; row < rows && index < 0; row++) {
    let same = true;
    for (let i = 0; i < width && same; i++) {
      same = recipes[row * columns + (columns === 1 ? 0 : i)] === converted[length === 1 ? 0 : i];
    }
    if (same) index = row;
  }
  if (index < 0) {
    throw new ValueError("Recipe is not present in the runtime package; exact prediction unavailable for package-only source");
  }
  const lab = runtime.pred_lab.data.subarray(index * 3, index * 3 + 3);
  return {
    rgb: Array.from(opencvLabToRgbUint8(cv, lab)),
    lab: Array.from(lab),
    source: "runtime_package",
    runtime_mode_key: runtime.mode_key,
  };
}

/** RGB uint8 to OpenCV Lab in the encoding of the runtime's Lab values. */
export function rgbToRuntimeOpencvLab(cv: OpenCV, rgb: Uint8Array, runtimeLab: Float32Array): Float32Array {
  if (detectOpencvLabEncoding(cv, runtimeLab) === "float") return rgbToOpencvLabFloatSpace(cv, rgb);
  if (rgb.length === 0) return new Float32Array(0);
  const image = (data: Uint8Array) => ({ data, height: 1, width: data.length / 3, channels: 3 });
  const bgr = cv.cvtColor(image(rgb), COLOR_RGB2BGR);
  return Float32Array.from(cv.cvtColor(bgr, COLOR_BGR2Lab).data);
}

export interface RuntimeMatch {
  match_mode: "predictive";
  runtime_mode_key: string;
  matched_rgb: Uint8Array;
  /** int32 (N, layers). */
  recipes: Int32Array;
  distances: Float32Array;
  threshold: number;
  margin: number;
  /** 0 or 1. */
  within_threshold: Uint8Array;
}

const CANDIDATE_CHUNK = 8192;

/**
 * The nearest candidate of each colour, by float32 squared distance in Lab. Equal distances keep the first
 * candidate. Upstream splits the candidates into blocks of 8192 to bound its memory; the result is the same as one
 * search, so here the candidates are scanned in order with one value per colour.
 */
export function matchUniqueColorsWithRuntime(cv: OpenCV, uniqueColors: Uint8Array, runtime: PredictiveModeRuntime): RuntimeMatch {
  const predLab = runtime.pred_lab.data;
  const uniqueLab = rgbToRuntimeOpencvLab(cv, uniqueColors, predLab);
  const candidates = runtime.pred_lab.shape[0];
  if (candidates === 0) throw new ValueError("Predictive runtime has no candidate recipes");
  const count = uniqueLab.length / 3;
  const nearest = new Int32Array(count);
  const best = new Float32Array(count).fill(Infinity);
  const square = (value: number) => Math.fround(value * value);
  for (let start = 0; start < candidates; start += CANDIDATE_CHUNK) {
    const stop = Math.min(start + CANDIDATE_CHUNK, candidates);
    for (let target = 0; target < count; target++) {
      const l = uniqueLab[target * 3]!;
      const a = uniqueLab[target * 3 + 1]!;
      const b = uniqueLab[target * 3 + 2]!;
      // float32 (dL² + da²) + db², like np.sum over the last axis of 3 values.
      const distance = (c: number) => Math.fround(Math.fround(square(Math.fround(l - predLab[c * 3]!)) +
        square(Math.fround(a - predLab[c * 3 + 1]!))) + square(Math.fround(b - predLab[c * 3 + 2]!)));
      // np.argmin of the block: the first NaN if there is one, otherwise the first minimum.
      let blockIndex = start;
      let blockBest = distance(start);
      if (!Number.isNaN(blockBest)) {
        for (let c = start + 1; c < stop; c++) {
          const d = distance(c);
          if (Number.isNaN(d) || d < blockBest) {
            blockIndex = c;
            blockBest = d;
            if (Number.isNaN(d)) break;
          }
        }
      }
      if (blockBest < best[target]!) {
        best[target] = blockBest;
        nearest[target] = blockIndex;
      }
    }
  }
  const distances = best.map((value) => Math.fround(Math.sqrt(value)));
  const layers = runtime.candidate_recipes.shape[1];
  const matchedLab = new Float32Array(count * 3);
  const recipes = new Int32Array(count * layers);
  for (let target = 0; target < count; target++) {
    const index = nearest[target]!;
    matchedLab.set(predLab.subarray(index * 3, index * 3 + 3), target * 3);
    recipes.set(runtime.candidate_recipes.data.subarray(index * layers, (index + 1) * layers), target * layers);
  }
  const limit = Math.fround(runtime.threshold);
  return {
    match_mode: "predictive",
    runtime_mode_key: runtime.mode_key,
    matched_rgb: opencvLabToRgbUint8(cv, matchedLab),
    recipes,
    distances,
    threshold: runtime.threshold,
    margin: runtime.margin,
    within_threshold: Uint8Array.from(distances, (value) => Number(value <= limit)),
  };
}
