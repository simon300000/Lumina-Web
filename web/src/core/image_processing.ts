// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/image_processing.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The LUT data comes from load_lut (lut_loader), which is passed in because LUT files are read
// asynchronously. SVG input is rasterized from the bytes of the file (svg_rasterizer).

import { getLogger } from "../api/structured_logging";
import { PrinterConfig } from "../config/printer_config";
import { HueAwareColorMatcher } from "./color_matching_hue_aware";
import { ValueError } from "../engine/errors";
import { rasterizeCloisonneSvg } from "./cloisonne";
import type { KDTree } from "../lib/kdtree";
import type { NpyArray } from "../lib/npy";
import { openImageAsync } from "../lib/pillow_open";
import { Image } from "../lib/pillow_image";
import { unique } from "../lib/np_sort";
import { pyRoundInt } from "../lib/py_builtins";
import type { ImageArray } from "../lib/types";
import type { OpenCV } from "../wasm/opencv";
import { cleanupIsolatedPixels } from "./isolated_pixel_cleanup";
import { applyBilateralFilter } from "./pipeline/processing_ops/bilateral_filter";
import { applyAutoDynamicRange, computeTargetLRange } from "./pipeline/processing_ops/dynamic_range_compressor";
import { quantizeColors } from "./pipeline/processing_ops/kmeans_quantizer";
import { type LutColors, mapPixelsToLut, matchColorsToDb } from "./pipeline/processing_ops/lut_color_matcher";
import { applyMedianFilter } from "./pipeline/processing_ops/median_filter";
import { rasterizeSvg } from "./pipeline/processing_ops/svg_rasterizer";
import { type LoadLutOptions, loadLut } from "./pipeline/processing_ops/lut_loader";
import { SOURCE_KIND_PACKAGE, SOURCE_KIND_STAGE_MODEL } from "./native_reference";
import {
  matchUniqueColorsWithRuntime, type PredictiveModeRuntime, rgbToRuntimeOpencvLab,
} from "./predictive_lut";

/** The dict result of match_colors_to_lut: one matched colour and int32 recipe per unique colour. */
interface PredictiveMatch {
  match_mode: "predictive";
  runtime_mode_key: string;
  matched_rgb: Uint8Array;
  recipes: Int32Array;
  distances: Float32Array;
  threshold: number;
  margin: number;
  db_baseline_available?: boolean;
}
import type { MaterialMatrix } from "./recipe_order";

const log = getLogger("core.image_processing");

/** config.py of upstream e31d78c8. To do: import them once config is in main. */
const MIN_PRINTABLE_ALPHA = 10;
const SVG_PIXELS_PER_MM_DEFAULT = 10.0;

/** config.normalize_svg_pixels_per_mm: finite, from 2 to 50, in steps of 0.1. */
function normalizeSvgPixelsPerMm(value: number | null): number {
  const raw = value ?? SVG_PIXELS_PER_MM_DEFAULT;
  if (!Number.isFinite(raw)) throw new ValueError("svg_pixels_per_mm must be a finite number");
  if (raw < 2.0 || raw > 50.0) throw new ValueError("svg_pixels_per_mm must be between 2 and 50");
  // Decimal(str(x)) has at most one digit after the point exactly when JavaScript's shortest text has.
  if (!/^\d+(\.\d)?$/.test(String(raw))) throw new ValueError("svg_pixels_per_mm must use 0.1 increments");
  return raw;
}

export type ModelingMode = "high-fidelity" | "pixel" | "vector" | "color-card";
const DISPLAY_NAMES: Record<string, string> = {
  "high-fidelity": "High-Fidelity", pixel: "Pixel Art", vector: "Vector", "color-card": "Color Card",
};

/** What load_lut returns, with the same keys. */
export interface LutData {
  lut_rgb: LutColors;
  lut_lab: Float64Array;
  ref_stacks: MaterialMatrix;
  kdtree: KDTree | null;
  layer_count: number;
  predictive_runtime?: object | null;
  predictive_modes?: string[];
  supported_modes?: object[];
  source_kind?: string;
  native_reference_source?: boolean;
  requested_color_layers?: number;
  requested_layer_height_mm?: number | null;
  predictive_warnings?: string[];
  predictive_threshold?: number | null;
  predictive_margin?: number | null;
}

export interface ProcessorSettings {
  /** The LUT file, as upstream's processor keeps it (S10 writes its name in the recipe report). */
  lut_path?: string;
  color_mode?: string;
  hue_weight?: number;
  chroma_gate?: number;
  model_enable?: boolean;
  model_only?: boolean;
  use_lut_constrained?: boolean;
  auto_dynamic_range?: boolean;
  svg_pixels_per_mm?: number | null;
}

/** The bytes of an image file, and its name (only its extension is used). */
export interface ImageFile {
  bytes: Uint8Array;
  filename: string;
}

type U8 = Extract<NpyArray, { dtype: "uint8" }>;
type Bool = Extract<NpyArray, { dtype: "bool" }>;

export interface DebugData {
  quantized_image: U8;
  num_colors: number;
  bilateral_filtered: U8;
  /** The same array as bilateral_filtered. */
  sharpened: U8;
  filter_settings: { blur_kernel: number; smooth_sigma: number };
}

export interface ProcessResult {
  matched_rgb: LutColors;
  material_matrix: MaterialMatrix;
  mask_solid: Bool;
  dimensions: [width: number, height: number];
  pixel_scale: number;
  mode_info: { mode: ModelingMode; lut_match_mode: string };
  lut_match_info: Record<string, unknown>;
  quantized_image: U8;
  debug_data?: DebugData;
}

const npy = (image: ImageArray): U8 => ({
  dtype: "uint8",
  shape: image.channels === 1 ? [image.height, image.width] : [image.height, image.width, image.channels],
  data: image.data,
});

export class LuminaImageProcessor {
  readonly cv: OpenCV;
  hue_weight: number;
  readonly chroma_gate: number;
  readonly model_enable: boolean;
  readonly model_only: boolean;
  readonly use_lut_constrained: boolean;
  readonly auto_dynamic_range: boolean;
  readonly svg_pixels_per_mm: number;
  enable_cleanup = true;
  enable_cloisonne = false;
  hue_matcher: HueAwareColorMatcher | null = null;
  lastUniqueColors = 0;
  lastPixelSkipCount = 0;
  readonly lut: LutData;
  readonly lut_path: string | undefined;
  readonly color_mode: string;

  get lut_rgb(): LutColors {
    return this.lut.lut_rgb;
  }

  get ref_stacks(): MaterialMatrix {
    return this.lut.ref_stacks;
  }
  last_match_info: Record<string, unknown>;

  /** `LuminaImageProcessor(lut_path, color_mode, ...)`: loads the LUT with load_lut first. */
  static async create(cv: OpenCV, settings: ProcessorSettings & LoadLutOptions): Promise<LuminaImageProcessor> {
    const lutData = await loadLut(cv, settings.lut_path as string, settings.color_mode as string, {
      color_layers: settings.color_layers ?? null,
      layer_height_mm: settings.layer_height_mm ?? null,
      model_enable: Boolean(settings.model_enable),
      model_only: Boolean(settings.model_only),
      model_threshold: settings.model_threshold ?? null,
      model_margin: settings.model_margin ?? null,
    });
    return new LuminaImageProcessor(cv, settings, lutData);
  }

  constructor(cv: OpenCV, settings: ProcessorSettings, lutData: LutData) {
    this.cv = cv;
    this.hue_weight = settings.hue_weight ?? 0.0;
    this.chroma_gate = settings.chroma_gate ?? 15.0;
    this.model_enable = settings.model_enable ?? false;
    this.model_only = settings.model_only ?? false;
    this.use_lut_constrained = settings.use_lut_constrained ?? false;
    this.auto_dynamic_range = settings.auto_dynamic_range ?? false;
    this.svg_pixels_per_mm = normalizeSvgPixelsPerMm(settings.svg_pixels_per_mm ?? null);
    this.lut = lutData;
    this.lut_path = settings.lut_path;
    this.color_mode = settings.color_mode ?? "";
    this.last_match_info = this.initialMatchInfo();
    if (this.use_lut_constrained && this.hue_weight > 0) {
      log.info("Hue protection ignored for LUT-constrained matching", {
        event: "image_processor_hue_protection_disabled",
        requested_hue_weight: this.hue_weight,
        reason: "lut_constrained",
      });
      this.hue_weight = 0.0;
    }
    // _init_hue_matcher
    const { lut_rgb: rgb, lut_lab: lab } = this.lut;
    if (this.hue_weight > 0 && rgb.data.length > 0 && lab.length > 0) {
      this.hue_matcher = new HueAwareColorMatcher(
        cv, rgb.data, lab, { hueWeight: this.hue_weight, chromaGate: this.chroma_gate },
      );
    }
  }


  private initialMatchInfo(): Record<string, unknown> {
    const lut = this.lut;
    const predictive = lut.predictive_runtime != null &&
      (this.model_only || this.model_enable || !lut.native_reference_source);
    return {
      match_mode: predictive ? "predictive" : "legacy",
      source_kind: lut.source_kind ?? "legacy_lookup",
      native_reference_source: lut.native_reference_source ?? false,
      predictive_modes: [...(lut.predictive_modes ?? [])],
      supported_modes: [...(lut.supported_modes ?? [])],
      requested_color_layers: lut.requested_color_layers ?? lut.layer_count,
      requested_layer_height_mm: lut.requested_layer_height_mm ?? null,
      warnings: [...(lut.predictive_warnings ?? [])],
      predictive_threshold: lut.predictive_threshold ?? null,
      predictive_margin: lut.predictive_margin ?? null,
      model_enable: this.model_enable,
      model_only: this.model_only,
    };
  }

  /** Loads the image and resizes it to the target size with NEAREST. */
  async loadAndResizeImage(
    file: ImageFile,
    targetWidthMm: number,
    modelingMode: ModelingMode,
    blurKernel: number,
    smoothSigma: number,
    targetHeightMm: number | null = null,
  ): Promise<{ image: Image; targetW: number; targetH: number; pixelScale: number; blurKernel: number; smoothSigma: number }> {
    if (file.filename.toLowerCase().endsWith(".svg")) {
      const svgPixelsPerMm = modelingMode === "high-fidelity" ? this.svg_pixels_per_mm : SVG_PIXELS_PER_MM_DEFAULT;
      log.debug("SVG input detected", { event: "svg_input_detected", pixels_per_mm: svgPixelsPerMm, mode: modelingMode });
      const image = Image.fromArray(this.enable_cloisonne
        ? await rasterizeCloisonneSvg(file.filename, targetWidthMm, svgPixelsPerMm, { svgBytes: file.bytes })
        : await rasterizeSvg(file.filename, targetWidthMm, svgPixelsPerMm, { svgBytes: file.bytes, antiAlias: false }));
      log.debug("SVG filters disabled", { event: "svg_filters_disabled", blur_kernel: 0, smooth_sigma: 0 });
      const targetW = image.width;
      const targetH = image.height;
      // The rasterizer alpha-crops canvas margins; the cropped width maps to the requested width.
      const pixelScale = targetWidthMm / Math.max(1, targetW);
      return {
        image: image.resize(targetW, targetH, "NEAREST"), targetW, targetH, pixelScale, blurKernel: 0, smoothSigma: 0,
      };
    }
    // Upstream opens a temporary file whose suffix is os.path.splitext(filename)[1] or ".tmp"
    // (api/file_bridge.py:316), so Pillow tries the plugin of that extension first. Its process registers HEIF.
    const name = file.filename.slice(file.filename.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    const extension = dot > 0 && /[^.]/.test(name.slice(0, dot)) ? name.slice(dot) : ".tmp";
    const image = (await openImageAsync(file.bytes, { filename: file.filename, extension })).convert("RGBA");
    const highFidelity = modelingMode === "high-fidelity";
    const pixelScale = highFidelity ? 1.0 / 10 : PrinterConfig.NOZZLE_WIDTH;
    let targetW: number;
    let targetH: number;
    if (targetHeightMm !== null) {
      // Tile crops round each source edge independently. Keep the requested physical grid.
      const pixelsPerMm = highFidelity ? 10 : 1.0 / pixelScale;
      targetW = Math.max(1, pyRoundInt(targetWidthMm * pixelsPerMm));
      targetH = Math.max(1, pyRoundInt(targetHeightMm * pixelsPerMm));
    } else {
      targetW = Math.max(1, Math.trunc(highFidelity ? targetWidthMm * 10 : targetWidthMm / PrinterConfig.NOZZLE_WIDTH));
      targetH = Math.max(1, Math.trunc((targetW * image.height) / image.width));
    }
    return {
      image: image.resize(targetW, targetH, "NEAREST"), targetW, targetH, pixelScale, blurKernel, smoothSigma,
    };
  }

  /** `_match_colors_to_db`, in the runtime's Lab space when there is a runtime. */
  private matchDb(uniqueColors: Uint8Array, runtime: PredictiveModeRuntime | null) {
    const { lut_lab: lutLab, kdtree: tree, lut_rgb: lutRgb } = this.lut;
    let runtimeLab = null;
    if (runtime !== null && uniqueColors.length > 0) {
      if (lutRgb.data.length === 0) throw new ValueError("lut_rgb is required for native DB matching in runtime Lab space");
      const rgb = lutRgb.data instanceof Uint8Array ? lutRgb.data : Uint8Array.from(lutRgb.data as ArrayLike<number | bigint>, Number);
      runtimeLab = {
        unique: rgbToRuntimeOpencvLab(this.cv, uniqueColors, runtime.pred_lab.data),
        lut: rgbToRuntimeOpencvLab(this.cv, rgb, runtime.pred_lab.data),
      };
    }
    return matchColorsToDb(this.cv, uniqueColors, { lutLab, tree, lutRgb, runtimeLab, hueMatcher: this.hue_matcher });
  }

  /** `match_colors_to_lut` (with `_native_model_assisted_match`): LUT rows, or a predictive result. */
  private matchColorsToLut(uniqueColors: Uint8Array): Int32Array | PredictiveMatch {
    const lut = this.lut;
    const runtime = (lut.predictive_runtime ?? null) as PredictiveModeRuntime | null;
    const nativePredictive = Boolean(lut.native_reference_source)
      && (lut.source_kind === SOURCE_KIND_PACKAGE || lut.source_kind === SOURCE_KIND_STAGE_MODEL);
    if (!nativePredictive) {
      if (runtime !== null) return matchUniqueColorsWithRuntime(this.cv, uniqueColors, runtime);
      return this.matchDb(uniqueColors, null).indices;
    }
    if (runtime === null) return this.matchDb(uniqueColors, null).indices;
    const model = matchUniqueColorsWithRuntime(this.cv, uniqueColors, runtime);
    if (this.model_only) return model;
    const refStacks = lut.ref_stacks;
    const hasDbBaseline = lut.lut_rgb.data.length > 0 && refStacks.shape.length === 2
      && refStacks.shape[0] === lut.lut_rgb.data.length / 3;
    if (!hasDbBaseline) return { ...model, db_baseline_available: false };
    const db = this.matchDb(uniqueColors, runtime);
    if (!this.model_enable) return db.indices;
    const threshold = Number(model.threshold);
    const margin = Number(model.margin);
    const count = db.indices.length;
    const useModel = Array.from({ length: count }, (_, i) =>
      db.distances[i] > threshold && Math.fround(model.distances[i] + margin) < db.distances[i]);
    if (!useModel.some(Boolean)) return db.indices;
    const layers = refStacks.shape[1];
    const matchedRgb = new Uint8Array(count * 3);
    const recipes = new Int32Array(count * layers);
    for (let i = 0; i < count; i++) {
      const row = db.indices[i];
      for (let c = 0; c < 3; c++) {
        matchedRgb[i * 3 + c] = useModel[i] ? model.matched_rgb[i * 3 + c] : Number(lut.lut_rgb.data[row * 3 + c]) & 255;
      }
      for (let l = 0; l < layers; l++) {
        recipes[i * layers + l] = useModel[i]
          ? model.recipes[i * layers + l] : Number(BigInt.asIntN(32, BigInt(refStacks.data[row * layers + l])));
      }
    }
    return {
      match_mode: "predictive",
      runtime_mode_key: model.runtime_mode_key,
      matched_rgb: matchedRgb,
      recipes,
      distances: Float32Array.from(useModel, (use, i) => (use ? model.distances[i] : db.distances[i])),
      threshold,
      margin,
      db_baseline_available: true,
    };
  }

  /** `_match_high_fidelity_unique_colors` and `_match_pixel_unique_colors`, with their match info. */
  private match(uniqueColors: Uint8Array, highFidelity: boolean): Int32Array | PredictiveMatch {
    const result = this.matchColorsToLut(uniqueColors);
    const lut = this.lut;
    const common = {
      source_kind: lut.source_kind ?? "legacy_lookup",
      native_reference_source: lut.native_reference_source ?? false,
      predictive_modes: [...(lut.predictive_modes ?? [])],
      supported_modes: [...(lut.supported_modes ?? [])],
      requested_color_layers: lut.requested_color_layers ?? lut.layer_count,
      requested_layer_height_mm: lut.requested_layer_height_mm ?? null,
      warnings: [...(lut.predictive_warnings ?? [])],
    };
    if (!(result instanceof Int32Array)) {
      this.last_match_info = {
        match_mode: "predictive", runtime_mode_key: result.runtime_mode_key, ...common,
        predictive_threshold: result.threshold, predictive_margin: result.margin,
        model_enable: this.model_enable, model_only: this.model_only,
      };
    } else if (highFidelity) {
      this.last_match_info = {
        match_mode: "legacy", ...common,
        predictive_threshold: lut.predictive_threshold ?? null, predictive_margin: lut.predictive_margin ?? null,
        model_enable: this.model_enable, model_only: this.model_only,
      };
    } else {
      this.last_match_info = this.initialMatchInfo();
    }
    return result;
  }

  /** process_image: the matched colors, recipes and solid mask of an image. */
  async processImage(
    file: ImageFile,
    targetWidthMm: number,
    modelingMode: ModelingMode,
    quantizeColorCount: number,
    blurKernel = 0,
    smoothSigma = 10,
    targetHeightMm: number | null = null,
  ): Promise<ProcessResult> {
    const started = performance.now();
    const loaded = await this.loadAndResizeImage(
      file, targetWidthMm, modelingMode, blurKernel, smoothSigma, targetHeightMm,
    );
    const { targetW, targetH, pixelScale } = loaded;
    const rgba = loaded.image.toUint8Array();
    const pixels = targetW * targetH;

    let rgb: ImageArray = { data: new Uint8Array(pixels * 3), height: targetH, width: targetW, channels: 3 };
    const transparent = new Uint8Array(pixels);
    for (let i = 0; i < pixels; i++) {
      rgb.data.set(rgba.data.subarray(i * 4, i * 4 + 3), i * 3);
      if (rgba.data[i * 4 + 3] < MIN_PRINTABLE_ALPHA) {
        transparent[i] = 1;
        this.lastPixelSkipCount++;
      }
    }
    if (this.auto_dynamic_range) {
      const target = computeTargetLRange(this.lut.lut_lab);
      if (target !== null) rgb = applyAutoDynamicRange(this.cv, rgb, target[0], target[1]).rgb;
    }

    let source: ImageArray;
    let debug: DebugData | undefined;
    if (modelingMode === "high-fidelity") {
      const filtered = applyMedianFilter(this.cv, applyBilateralFilter(this.cv, rgb, loaded.smoothSigma), loaded.blurKernel);
      source = quantizeColors(this.cv, filtered, quantizeColorCount, this.use_lut_constrained
        ? { lutLab: this.lut.lut_lab, lutRgb: this.lut.lut_rgb.data as Uint8Array, lutTree: this.lut.kdtree, useLutConstrained: true }
        : {});
      const filteredCopy = npy({ ...filtered, data: filtered.data.slice() });
      debug = {
        quantized_image: npy({ ...source, data: source.data.slice() }),
        num_colors: 0,
        bilateral_filtered: filteredCopy,
        sharpened: filteredCopy,
        filter_settings: { blur_kernel: loaded.blurKernel, smooth_sigma: loaded.smoothSigma },
      };
    } else {
      source = rgb;
    }

    // Unique colors, sorted like np.unique of the packed codes (and of the rows).
    const codes = new Uint32Array(pixels);
    for (let i = 0; i < pixels; i++) {
      codes[i] = (source.data[i * 3] << 16) | (source.data[i * 3 + 1] << 8) | source.data[i * 3 + 2];
    }
    const uniqueCodes = unique(codes).values;
    const uniqueColors = new Uint8Array(uniqueCodes.length * 3);
    uniqueCodes.forEach((code, i) => uniqueColors.set([code >> 16, (code >> 8) & 255, code & 255], i * 3));
    this.lastUniqueColors = uniqueCodes.length;
    if (debug) debug.num_colors = uniqueCodes.length;

    const match = this.match(uniqueColors, modelingMode === "high-fidelity");
    let { matchedRgb, materialMatrix } = match instanceof Int32Array
      ? mapPixelsToLut(source, uniqueColors, match, this.lut.lut_rgb, this.lut.ref_stacks)
      : mapPixelsToLut(source, uniqueColors, Int32Array.from({ length: uniqueCodes.length }, (_, i) => i),
        { dtype: "uint8", shape: [uniqueCodes.length, 3], data: match.matched_rgb },
        { dtype: "int32", shape: [uniqueCodes.length, match.recipes.length / Math.max(1, uniqueCodes.length)],
          data: match.recipes });

    if (modelingMode === "high-fidelity" && this.enable_cleanup) {
      const layers = materialMatrix.shape[2];
      const cleaned = cleanupIsolatedPixels(
        { data: materialMatrix.data as any, height: targetH, width: targetW, channels: layers },
        { data: matchedRgb.data as any, height: targetH, width: targetW, channels: 3 },
      );
      matchedRgb = { ...matchedRgb, data: cleaned.rgb.data } as LutColors;
      materialMatrix = { ...materialMatrix, data: cleaned.materialMatrix.data } as MaterialMatrix;
    }
    const layers = materialMatrix.shape[2];
    const air = typeof materialMatrix.data[0] === "bigint" ? -1n : -1;
    const material = materialMatrix.data as unknown as { [index: number]: number | bigint };
    for (let i = 0; i < pixels; i++) {
      if (transparent[i]) for (let l = 0; l < layers; l++) material[i * layers + l] = air;
    }

    const result: ProcessResult = {
      matched_rgb: matchedRgb,
      material_matrix: materialMatrix,
      mask_solid: { dtype: "bool", shape: [targetH, targetW], data: transparent.map((t) => 1 - t) },
      dimensions: [targetW, targetH],
      pixel_scale: pixelScale,
      mode_info: { mode: modelingMode, lut_match_mode: String(this.last_match_info.match_mode ?? "legacy") },
      lut_match_info: { ...this.last_match_info },
      quantized_image: debug ? debug.quantized_image : npy({ ...rgb, data: rgb.data.slice() }),
    };
    if (debug) result.debug_data = debug;
    log.info("Image processing completed", {
      event: "image_processor_done",
      duration_ms: Math.round((performance.now() - started) * 1000) / 1000,
      unique_colors: this.lastUniqueColors,
      final_size: [targetW, targetH],
      pixel_skip_count: this.lastPixelSkipCount,
      mode: DISPLAY_NAMES[modelingMode] ?? modelingMode,
      pixel_scale: pixelScale,
      match_mode: this.last_match_info.match_mode,
    });
    return result;
  }
}
