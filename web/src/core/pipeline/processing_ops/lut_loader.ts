// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/lut_loader.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// load_lut: reads a LUT file with LUTManager and returns what LuminaImageProcessor needs: the LUT colours, their
// Lab values and KD-tree, the recipes (ref_stacks) and the predictive runtime. Old .npy files have no recipes;
// they are rebuilt from the number of colours, as upstream does.
// - Arrays keep upstream's dtypes: recipes built here from Python ints are int64, placeholder recipes int32,
//   and the colours keep the dtype of their file.
// - Not ported: the in-process cache of upstream (keyed by the file's mtime and size). Every call reads the file.

import { getLogger } from "../../../api/structured_logging";
import { ColorSystem } from "../../../config/color_system";
import { getCapabilities, getSourceKind, getSupportedModes, type LUTMetadata } from "../../../config/lut_metadata";
import { PrinterConfig } from "../../../config/printer_config";
import { KeyError, OSError, PyTypeError, ValueError } from "../../../engine/errors";
import { readStaticData } from "../../../engine/static_data";
import { KDTree } from "../../../lib/kdtree";
import { loadNpy, type NpyArray } from "../../../lib/npy";
import { getTop1296Colors, selectExtended1444Colors } from "../../calibration";
import { nativeFileExists, SOURCE_KIND_PACKAGE, SOURCE_KIND_STAGE_MODEL } from "../../native_reference";
import {
  listPredictiveSupportedModes, type PredictiveModeRuntime, resolvePredictiveRuntime,
} from "../../predictive_lut";
import { convertRecipeBetweenOrders, type MaterialMatrix } from "../../recipe_order";
import { LUTManager } from "../../../utils/lut_manager";
import type { OpenCV } from "../../../wasm/opencv";
import { type LutColors, rgbToLab } from "./lut_color_matcher";

const log = getLogger("core.pipeline.processing_ops.lut_loader");

const LEGACY_4COLOR_REMAP_MAX_CHANNEL_DISTANCE = 80.0;
const LEGACY_4COLOR_REMAP_MIN_SCORE_MARGIN = 120.0;
const SMART_8COLOR_STACKS = "assets/smart_8color_stacks.npy";

export interface LoadedLutData {
  lut_rgb: LutColors;
  lut_lab: Float64Array;
  ref_stacks: MaterialMatrix;
  layer_order: string;
  kdtree: KDTree | null;
  layer_count: number;
  source_kind: string;
  native_reference_source: boolean;
  predictive_runtime: PredictiveModeRuntime | null;
  predictive_modes: string[];
  supported_modes: Record<string, unknown>[];
  predictive_threshold: number | null;
  predictive_margin: number | null;
  requested_color_layers: number;
  requested_layer_height_mm: number;
  predictive_warnings: string[];
}

export interface LoadLutOptions {
  color_layers?: number | null;
  layer_height_mm?: number | null;
  model_enable?: boolean;
  model_only?: boolean;
  model_threshold?: number | null;
  model_margin?: number | null;
}

type Rows = { dtype: string; shape: number[]; data: ArrayLike<number | bigint> & { slice(a?: number, b?: number): any } };

const num = (value: number | bigint) => Number(value);

/** np.array(list of tuples of Python ints): int64, (rows, columns); (0,) float64 when empty. */
function int64Rows(rows: readonly (readonly number[])[]): MaterialMatrix {
  if (rows.length === 0) return { dtype: "float64", shape: [0], data: new Float64Array(0) } as unknown as MaterialMatrix;
  const columns = rows[0].length;
  const data = new BigInt64Array(rows.length * columns);
  rows.forEach((row, i) => row.forEach((value, j) => { data[i * columns + j] = BigInt(value); }));
  return { dtype: "int64", shape: [rows.length, columns], data };
}

/** The given rows of an (N, 3) array, with its dtype (np.array of the row views). */
function takeRows(colors: Rows, rows: readonly number[]): LutColors {
  if (rows.length === 0) return { dtype: "float64", shape: [0], data: new Float64Array(0) } as unknown as LutColors;
  const Type = (colors.data as any).constructor;
  const data = new Type(rows.length * 3);
  rows.forEach((row, i) => { for (let c = 0; c < 3; c++) data[i * 3 + c] = colors.data[row * 3 + c]; });
  return { dtype: colors.dtype, shape: [rows.length, 3], data } as LutColors;
}

/** The first `count` rows of a 2-D array. */
function headRows<T extends { shape: number[]; data: any }>(array: T, count: number): T {
  const columns = array.shape[1];
  return { ...array, shape: [count, columns], data: array.data.slice(0, count * columns) };
}

/** `_rgb_to_lab`: OpenCV's 8-bit Lab, as float64. */
function lutLab(cv: OpenCV, rgb: LutColors): Float64Array {
  return rgbToLab(cv, rgb);
}

/** `_build_predictive_info`. */
async function buildPredictiveInfo(
  metadata: LUTMetadata, layerCount: number, layerHeightMm: number,
  { enablePredictiveMatching, modelThreshold, modelMargin }: {
    enablePredictiveMatching: boolean; modelThreshold: number | null; modelMargin: number | null;
  },
) {
  let runtime: PredictiveModeRuntime | null = null;
  if (enablePredictiveMatching) {
    runtime = await resolvePredictiveRuntime(metadata, layerHeightMm, layerCount, metadata.layer_order ?? "Top2Bottom");
    if (runtime !== null) {
      let { threshold, margin } = runtime;
      if (modelThreshold !== null && modelThreshold >= 0.0) threshold = modelThreshold;
      if (modelMargin !== null && modelMargin >= 0.0) margin = modelMargin;
      runtime = { ...runtime, threshold: Number(threshold), margin: Number(margin) };
    }
  }
  const listed = await listPredictiveSupportedModes(metadata);
  const supportedModes = (listed.length ? listed : getSupportedModes(metadata))
    .filter((item) => item !== null && typeof item === "object")
    .map((item) => ({ ...item }) as Record<string, unknown>);
  const warnings: string[] = [];
  if (enablePredictiveMatching && supportedModes.length && runtime === null) warnings.push("predictive_mode_unavailable");
  const capabilities = new Set(getCapabilities(metadata));
  return {
    source_kind: getSourceKind(metadata),
    native_reference_source: capabilities.has("native_reference"),
    predictive_runtime: runtime,
    predictive_modes: supportedModes.filter((item) => item.mode_key).map((item) => String(item.mode_key)),
    supported_modes: supportedModes,
    predictive_threshold: runtime !== null ? Number(runtime.threshold) : null,
    predictive_margin: runtime !== null ? Number(runtime.margin) : null,
    requested_color_layers: Math.trunc(layerCount),
    requested_layer_height_mm: layerHeightMm,
    predictive_warnings: warnings,
  };
}

/** `_finalize_loaded_lut`. */
async function finalize(
  cv: OpenCV, lutRgb: LutColors, refStacks: MaterialMatrix, layerCount: number, metadata: LUTMetadata,
  layerHeightMm: number, predictive: Parameters<typeof buildPredictiveInfo>[3],
): Promise<LoadedLutData> {
  let lab: Float64Array;
  let kdtree: KDTree | null;
  if (lutRgb.data.length === 0) {
    lab = new Float64Array(0);
    kdtree = null;
  } else {
    lab = lutLab(cv, lutRgb);
    kdtree = new KDTree(lab);
  }
  return {
    lut_rgb: lutRgb,
    lut_lab: lab,
    ref_stacks: refStacks,
    layer_order: String(metadata.layer_order || "Top2Bottom"),
    kdtree,
    layer_count: layerCount,
    ...(await buildPredictiveInfo(metadata, layerCount, layerHeightMm, predictive)),
  };
}

/** `_legacy_pure_stack_row_index`. */
function legacyPureStackRowIndex(channel: number, base: number, layers: number): number {
  let row = 0;
  let place = 1;
  for (let i = 0; i < layers; i++) {
    row += channel * place;
    place *= base;
  }
  return row;
}

/** The permutations of 0..n-1 in itertools order. */
function permutations(n: number): number[][] {
  if (n === 0) return [[]];
  const result: number[][] = [];
  const pool = Array.from({ length: n }, (_, i) => i);
  const recurse = (prefix: number[], rest: number[]) => {
    if (rest.length === 0) { result.push(prefix); return; }
    rest.forEach((value, i) => recurse([...prefix, value], [...rest.slice(0, i), ...rest.slice(i + 1)]));
  };
  recurse([], pool);
  return result;
}

/** np.linalg.norm of a 3-vector of float64 differences. */
const norm3 = (a: number, b: number, c: number) => Math.sqrt(a * a + b * b + c * c);

/** `_infer_legacy_4color_channel_remap`. */
function inferLegacy4ColorChannelRemap(measured: Rows, colorMode: string): number[] {
  const identity = [0, 1, 2, 3];
  const conf = ColorSystem.get(colorMode);
  const slots = [...(conf.slots ?? [])];
  const preview = conf.preview ?? {};
  if (slots.length !== 4) return identity;
  const canonical: number[][] = [];
  for (let slot = 0; slot < 4; slot++) {
    const rgba = preview[slot];
    if (!rgba || rgba.length < 3) return identity;
    canonical.push([Math.trunc(rgba[0]), Math.trunc(rgba[1]), Math.trunc(rgba[2])]);
  }
  const pureRows = [0, 1, 2, 3].map((channel) => legacyPureStackRowIndex(channel, 4, PrinterConfig.COLOR_LAYERS));
  if (measured.shape[0] <= Math.max(...pureRows)) return identity;
  const distances = pureRows.map((row) => canonical.map((rgb) => norm3(
    num(measured.data[row * 3]) - rgb[0], num(measured.data[row * 3 + 1]) - rgb[1], num(measured.data[row * 3 + 2]) - rgb[2],
  )));
  // sorted() is stable: equal scores keep the order of permutations().
  const scored = permutations(4)
    .map((perm) => [perm.reduce((sum, slot, raw) => sum + distances[raw][slot], 0), perm] as const)
    .sort((a, b) => a[0] - b[0]);
  const [bestScore, bestPerm] = scored[0];
  const secondScore = scored.length > 1 ? scored[1][0] : Infinity;
  if (bestPerm.every((value, i) => value === identity[i])) return identity;
  const matched = bestPerm.map((slot, raw) => distances[raw][slot]);
  if (Math.max(...matched) > LEGACY_4COLOR_REMAP_MAX_CHANNEL_DISTANCE
    || secondScore - bestScore < LEGACY_4COLOR_REMAP_MIN_SCORE_MARGIN) {
    return identity;
  }
  log.debug("Legacy 4-color NPY channel order remapped", {
    event: "legacy_4color_npy_channel_remapped", color_mode: String(colorMode), channel_remap: [...bestPerm],
  });
  return [...bestPerm];
}

/** `_legacy_4color_blue_like_raw_channels`. */
function legacy4ColorBlueLikeRawChannels(remap: readonly number[], colorMode: string): Set<number> {
  const slots = [...(ColorSystem.get(colorMode).slots ?? [])];
  const blueLike = new Set(
    slots.flatMap((name, i) => (["blue", "cyan", "deep blue"].includes(String(name).trim().toLowerCase()) ? [i] : [])),
  );
  if (blueLike.size === 0) return new Set([3]);
  const raw = new Set(remap.flatMap((slot, i) => (blueLike.has(slot) ? [i] : [])));
  return raw.size ? raw : new Set([3]);
}

/** The digits of `value` in `base`, lowest first. */
function digits(value: number, base: number, count: number): number[] {
  const result: number[] = [];
  for (let i = 0; i < count; i++) {
    result.push(value % base);
    value = Math.floor(value / base);
  }
  return result;
}

/** `_maybe_use_native_bundle_exact_lookup`. */
async function maybeUseNativeBundleExactLookup(
  rgb: NpyArray, stacks: NpyArray | null, metadata: LUTMetadata, layerCount: number, layerHeightMm: number,
): Promise<[NpyArray, NpyArray | null, boolean]> {
  const sourceKind = getSourceKind(metadata);
  if (sourceKind !== SOURCE_KIND_PACKAGE && sourceKind !== SOURCE_KIND_STAGE_MODEL) return [rgb, stacks, false];
  const lookup = await LUTManager.loadNativeBundleExactLookup(metadata, layerCount, layerHeightMm, metadata.layer_order ?? "Top2Bottom");
  if (lookup === null) return [rgb, stacks, false];
  return [lookup.rgb, lookup.stacks, true];
}

/** `os.path.splitext`-free `lut_path.rsplit(".", 1)[0] + ".npz"`. */
const companionNpz = (path: string) => (path.includes(".") ? path.slice(0, path.lastIndexOf(".")) : path) + ".npz";

/** `load_lut` (uncached). */
export async function loadLut(
  cv: OpenCV, lutPath: string, colorMode: string, options: LoadLutOptions = {},
): Promise<LoadedLutData> {
  const {
    color_layers: colorLayers = null, layer_height_mm: requestedHeight = null, model_enable: modelEnable = false,
    model_only: modelOnly = false, model_threshold: modelThreshold = null, model_margin: modelMargin = null,
  } = options;
  const defaultLayerCount = ColorSystem.get(colorMode).layer_count ?? PrinterConfig.COLOR_LAYERS;
  let layerCount = Math.trunc(colorLayers !== null ? colorLayers : defaultLayerCount);
  const layerHeightMm = requestedHeight !== null ? Number(requestedHeight) : PrinterConfig.LAYER_HEIGHT;

  let loaded;
  try {
    loaded = await LUTManager.loadLutWithMetadata(lutPath);
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError) {
      throw new ValueError(`LUT file corrupted: ${error.message}`);
    }
    throw error;
  }
  const metadata = loaded.metadata;
  const [rgb, stacks, nativeExactLookupActive] = await maybeUseNativeBundleExactLookup(
    loaded.rgb, loaded.stacks, metadata, layerCount, layerHeightMm,
  );
  const sourceKind = getSourceKind(metadata);
  const capabilities = new Set(getCapabilities(metadata));
  const isNativeReferenceSource = capabilities.has("native_reference");
  const nativePredictiveSource = sourceKind === SOURCE_KIND_PACKAGE || sourceKind === SOURCE_KIND_STAGE_MODEL;
  const predictive = {
    enablePredictiveMatching: Boolean(
      modelOnly
      || (nativePredictiveSource && (modelEnable || !nativeExactLookupActive))
      || (!isNativeReferenceSource && sourceKind !== "legacy_lookup" && sourceKind !== "legacy_multi"),
    ),
    modelThreshold: modelThreshold === null ? null : Number(modelThreshold),
    modelMargin: modelMargin === null ? null : Number(modelMargin),
  };
  const done = (lutRgb: LutColors, refStacks: MaterialMatrix, layers: number, meta = metadata) =>
    finalize(cv, lutRgb, refStacks, layers, meta, layerHeightMm, predictive);

  if (rgb === null || rgb.shape.length === 0 || rgb.shape[0] === 0) {
    const runtime = await resolvePredictiveRuntime(metadata, layerHeightMm, layerCount, metadata.layer_order ?? "Top2Bottom");
    if (runtime === null) throw new ValueError(`LUT file is empty or corrupted: ${lutPath}`);
    return done(
      { dtype: "uint8", shape: [0, 3], data: new Uint8Array(0) },
      { dtype: "int32", shape: [0, layerCount], data: new Int32Array(0) },
      layerCount,
    );
  }

  // rgb.reshape(-1, 3)
  let measured = { ...rgb, shape: [rgb.data.length / 3, 3] } as unknown as Rows;
  const totalColors = measured.shape[0];
  const hasStacks = stacks !== null && stacks.shape.length === 2 && stacks.shape[0] > 0 && stacks.shape[1] > 0;
  log.debug(`Loading LUT with ${totalColors} points (has_stacks=${hasStacks ? "True" : "False"})...`);
  const keepRequestedLayers = colorLayers !== null && metadata.supportsDynamicLayerCount();

  if (lutPath.endsWith(".npz")) {
    if (!hasStacks) throw new ValueError(`Merged LUT file missing stacks: ${lutPath}`);
    if (!keepRequestedLayers) layerCount = stacks!.shape[1];
    log.debug(`Merged LUT loaded: ${totalColors} colors (.npz format, Lab KDTree)`);
    return done(measured as unknown as LutColors, stacks as MaterialMatrix, layerCount);
  }
  if (hasStacks && stacks!.shape[0] === totalColors) {
    if (!keepRequestedLayers) layerCount = stacks!.shape[1];
    log.debug(`LUT loaded: ${totalColors} colors (stacks from file, ${layerCount} layers)`);
    return done(measured as unknown as LutColors, stacks as MaterialMatrix, layerCount);
  }

  let lutRgb: LutColors;
  let refStacks: MaterialMatrix;
  const setLayers = () => { if (refStacks.shape.length === 2) layerCount = refStacks.shape[1]; };

  if (colorMode === "BW (Black & White)" || colorMode === "BW" || totalColors === 32) {
    log.debug("Detected 2-Color BW mode");
    const rows: number[] = [];
    const recipes: number[][] = [];
    for (let i = 0; i < 32 && i < totalColors; i++) {
      recipes.push(convertRecipeBetweenOrders(digits(i, 2, 5), "Bottom2Top", "Top2Bottom"));
      rows.push(i);
    }
    lutRgb = takeRows(measured, rows);
    refStacks = int64Rows(recipes);
    setLayers();
    log.debug(`LUT loaded: ${rows.length} colors (2-Color BW mode)`);
  } else if (colorMode.includes("8-Color") || totalColors === 2738) {
    log.debug("Detected 8-Color Max mode");
    const smart = loadNpy(await readStaticData(SMART_8COLOR_STACKS));
    const columns = smart.shape[1];
    let recipes = Array.from({ length: smart.shape[0] }, (_, i) => convertRecipeBetweenOrders(
      Array.from(smart.data.slice(i * columns, (i + 1) * columns) as ArrayLike<number | bigint>, num),
      "Bottom2Top", "Top2Bottom",
    ));
    log.debug("Stacks converted from bottom-to-top to top-to-bottom convention (matching 4-color mode).");
    if (recipes.length !== totalColors) {
      log.warning(`Stacks count (${recipes.length}) != LUT count (${totalColors})`);
      const count = Math.min(recipes.length, totalColors);
      recipes = recipes.slice(0, count);
      measured = headRows(measured, count);
    }
    lutRgb = measured as unknown as LutColors;
    refStacks = int64Rows(recipes);
    setLayers();
    log.debug(`LUT loaded: ${measured.shape[0]} colors (8-Color mode)`);
  } else if (colorMode.includes("6-Color") || totalColors === 1296) {
    log.debug("Detected 6-Color Smart 1296 mode");
    let recipes = (await getTop1296Colors()).map((s) => convertRecipeBetweenOrders(s, "Bottom2Top", "Top2Bottom"));
    log.debug("Stacks converted from bottom-to-top to top-to-bottom convention (matching 4-color mode).");
    if (recipes.length !== totalColors) {
      log.warning(`Stacks count (${recipes.length}) != LUT count (${totalColors})`);
      const count = Math.min(recipes.length, totalColors);
      recipes = recipes.slice(0, count);
      measured = headRows(measured, count);
    }
    lutRgb = measured as unknown as LutColors;
    refStacks = int64Rows(recipes);
    setLayers();
    log.debug(`LUT loaded: ${measured.shape[0]} colors (6-Color mode)`);
  } else if (colorMode.includes("5-Color Extended") || totalColors === 2468) {
    log.debug("Detected 5-Color Extended (2468) mode");
    const recipes: number[][] = [];
    for (let i = 0; i < Math.min(1024, totalColors); i++) {
      recipes.push([-1, ...convertRecipeBetweenOrders(digits(i, 4, 5), "Bottom2Top", "Top2Bottom")]);
    }
    if (totalColors > 1024) {
      const base = Array.from({ length: 1024 }, (_, i) => convertRecipeBetweenOrders(digits(i, 4, 5), "Bottom2Top", "Top2Bottom"));
      const extended = selectExtended1444Colors(base);
      for (let i = 0; i < Math.min(extended.length, totalColors - 1024); i++) recipes.push([...extended[i]]);
    }
    lutRgb = measured as unknown as LutColors;
    refStacks = int64Rows(recipes);
    setLayers();
    log.debug(`LUT loaded: ${totalColors} colors (5-Color Extended)`);
  } else if (colorMode === "Merged" || ![32, 1024, 1296, 2468, 2738].includes(totalColors)) {
    log.debug(`Detected non-standard LUT size (${totalColors}), trying companion .npz...`);
    const npzPath = companionNpz(lutPath);
    if (await nativeFileExists(npzPath)) {
      try {
        const companion = await LUTManager.loadLutWithMetadata(npzPath);
        let layers = layerCount;
        if (companion.stacks !== null && companion.stacks.shape.length === 2) layers = companion.stacks.shape[1];
        log.debug(`Merged LUT loaded from companion .npz: ${companion.rgb.shape[0]} colors (Lab KDTree)`);
        return await finalize(cv, companion.rgb as LutColors, companion.stacks as MaterialMatrix, layers,
          companion.metadata, layerHeightMm, predictive);
      } catch (error) {
        if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError
          || error instanceof KeyError)) throw error;
        log.warning(`Failed to load companion .npz: ${error.message}`);
      }
    }
    log.debug("No companion .npz found, using placeholder stacks");
    lutRgb = measured as unknown as LutColors;
    refStacks = { dtype: "int32", shape: [totalColors, layerCount], data: new Int32Array(totalColors * layerCount) };
    log.debug(`LUT loaded: ${totalColors} colors (Merged mode, placeholder stacks)`);
  } else {
    log.debug("Detected 4-Color Standard mode");
    const baseBlue = [30, 100, 200];
    let dropped = 0;
    const remap = inferLegacy4ColorChannelRemap(measured, colorMode);
    const blueLike = legacy4ColorBlueLikeRawChannels(remap, colorMode);
    const rows: number[] = [];
    const recipes: number[][] = [];
    for (let i = 0; i < 1024 && i < totalColors; i++) {
      const raw = convertRecipeBetweenOrders(digits(i, 4, 5), "Bottom2Top", "Top2Bottom");
      const dist = norm3(
        num(measured.data[i * 3]) - baseBlue[0], num(measured.data[i * 3 + 1]) - baseBlue[1],
        num(measured.data[i * 3 + 2]) - baseBlue[2],
      );
      if (dist < 60 && !raw.some((channel) => blueLike.has(channel))) {
        dropped++;
        continue;
      }
      rows.push(i);
      recipes.push(raw.map((channel) => remap[channel]));
    }
    lutRgb = takeRows(measured, rows);
    refStacks = int64Rows(recipes);
    setLayers();
    log.debug(`LUT loaded: ${rows.length} colors (filtered ${dropped} outliers)`);
  }
  return done(lutRgb, refStacks, layerCount);
}
