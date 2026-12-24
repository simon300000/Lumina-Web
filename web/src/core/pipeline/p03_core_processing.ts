// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/p03_core_processing.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// P03: quantization and LUT matching of the preview, through LuminaImageProcessor. The ctx keeps upstream's
// key names; image_path is a path of engine/storage. Like the other steps take them, uint8 images and bool
// masks are ImageArrays (a mask is a Uint8Array of 0 and 1) and material matrices are { dtype, shape, data }.
// The material archive (material_source == "material_archive"), with a fixed or a dynamic layer count
// (material_dynamic_layer_count_enabled, also the reuse of a dynamic preview analysis), is
// runMaterialArchiveBranch; its MaterialParams are ctx._material_params, as upstream.
// Predictive matching (model packages) fails inside LuminaImageProcessor until it is ported there.

import { normalizeSvgPixelsPerMm } from "../../api/schemas/converter";
import { getLogger } from "../../api/structured_logging";
import { OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { readFileBytes } from "../../engine/storage";
import type { TaskContext } from "../../engine/tasks";
import { KDTree } from "../../lib/kdtree";
import { loadNpy, type NpyArray } from "../../lib/npy";
import { mean } from "../../lib/np_reduce";
import { argsort, searchsorted, unique } from "../../lib/np_sort";
import { Image } from "../../lib/pillow_image";
import { openImageAsync } from "../../lib/pillow_open";
import { pyBool, pyFloatValue, pyGet, pyGetItem, pyIntNumber, pyStr } from "../../lib/py_builtins";
import { loadOpenCV, type OpenCV } from "../../wasm/opencv";
import { rasterizeCloisonneSvg } from "../cloisonne";
import { LuminaImageProcessor, type ModelingMode } from "../image_processing";
import { cleanupIsolatedPixels, cleanupIsolatedPixelsWithTargetMap } from "../isolated_pixel_cleanup";
import { DEFAULT_GRID_RESOLUTION, MaterialSolverCache } from "../material_cache";
import type { MaterialCandidateRuntime } from "../material_candidate_cache";
import {
  type MaterialParams, type NotWorseStats, ensureNotWorseThanSmallerN, mapPixelsToMaterials,
} from "../material_color_solver";
import { shouldRunCrossNFallback } from "../material_layer_fallback_policy";
import { loadSolverCache, loadSolverRuntime } from "../material_lut_provider";
import { resolveLayerHeightMm } from "../print_layers";
import type { ImageArray } from "../../lib/types";
import { isDict, setDefault, setItem, toImage } from "./pipeline_context";
import {
  recomputeDynamicMaterialBenefitCurve, recordDynamicMaterialError, solveDynamicMaterialTargets,
} from "./material_dynamic_layers";
import { applyBilateralFilter } from "./processing_ops/bilateral_filter";
import { countVisibleRgb } from "./processing_ops/color_histogram";
import { applyAutoDynamicRange, computeTargetLRange } from "./processing_ops/dynamic_range_compressor";
import { quantizeColors } from "./processing_ops/kmeans_quantizer";
import { applyMedianFilter } from "./processing_ops/median_filter";
import { rasterizeSvg } from "./processing_ops/svg_rasterizer";
import {
  type Matrix, applyDynamicMaterialArchiveColorReplacements, applyLutColorReplacements,
  applyMaterialArchiveColorReplacements, isDynamicMaterialError, resolveReplayedColorReplacementJobs,
} from "./s03_color_replacement";

const log = getLogger("core.pipeline.p03_core_processing");

/** config.SVG_PIXELS_PER_MM_DEFAULT of upstream e31d78c8. */
const SVG_PIXELS_PER_MM_DEFAULT = 10.0;

/** The keyword arguments of LuminaImageProcessor in upstream's P03, with the Python names. */
export interface P03ProcessorSettings {
  lut_path: string;
  color_mode: string;
  hue_weight: number;
  chroma_gate: number;
  color_layers: number | null;
  layer_height_mm: number | null;
  model_enable: boolean;
  model_only: boolean;
  model_threshold: number | null;
  model_margin: number | null;
  use_lut_constrained: boolean;
  auto_dynamic_range: boolean;
  svg_pixels_per_mm: number | null;
}

export type ProcessorFactory = (cv: OpenCV, settings: P03ProcessorSettings) => Promise<LuminaImageProcessor>;

export interface P03Dependencies {
  /** OpenCV; loaded once when it is not given. */
  cv?: OpenCV;
  /** Makes the processor (and loads its LUT). LuminaImageProcessor.create by default. */
  createProcessor?: ProcessorFactory;
  /** The compute task of a material archive's runtime build (helper Workers, memory). */
  context?: TaskContext;
}

let openCV: Promise<OpenCV> | null = null;
const sharedOpenCV = (): Promise<OpenCV> => (openCV ??= loadOpenCV());

/** LuminaImageProcessor.create, which loads the LUT with load_lut. */
const defaultFactory: ProcessorFactory = (cv, settings) => LuminaImageProcessor.create(cv, settings);

/** config.MIN_PRINTABLE_ALPHA of upstream e31d78c8. */
const MIN_PRINTABLE_ALPHA = 10;

/** `a or b or ...`: the first truthy value, or the last one. */
const or = (...values: unknown[]): unknown => values.find((v) => pyBool(v)) ?? values[values.length - 1];

/**
 * _snap_svg_to_fill_palette: the most frequent visible colours that cover `coverageThreshold` of the visible
 * pixels (at most `quantizeBudget`, at least one) form the fill palette; every visible pixel is snapped to the
 * nearest one (KDTree) and transparent pixels get the first. `maskTransparent` is 0 or 1 per pixel.
 */
export function snapSvgToFillPalette(
  rgb: ImageArray, maskTransparent: Uint8Array, quantizeBudget: number, coverageThreshold = 0.99,
): ImageArray {
  const pixels = maskTransparent.length;
  let visibleCount = 0;
  for (let p = 0; p < pixels; p++) if (!maskTransparent[p]) visibleCount++;
  if (visibleCount === 0) return { ...rgb, data: rgb.data.slice() };

  const codes = new Uint32Array(visibleCount);
  for (let p = 0, i = 0; p < pixels; p++) {
    if (maskTransparent[p]) continue;
    codes[i++] = (rgb.data[p * 3]! << 16) | (rgb.data[p * 3 + 1]! << 8) | rgb.data[p * 3 + 2]!;
  }
  // np.unique(rows, axis=0) sorts the rows like their packed codes; then by frequency (np.argsort(-counts)).
  const { values, counts } = unique(codes, { counts: true });
  const order = argsort(Float64Array.from(counts, (c) => -c));
  const cumulative = new Float64Array(order.length);
  let total = 0;
  for (let i = 0; i < order.length; i++) cumulative[i] = total += counts[order[i]!]!;
  const coverageCap = searchsorted(cumulative, Float64Array.of(visibleCount * coverageThreshold))[0]! + 1;
  const fillCount = Math.max(1, Math.min(coverageCap, Math.trunc(quantizeBudget), values.length));
  const palette = new Uint8Array(fillCount * 3);
  for (let i = 0; i < fillCount; i++) {
    const code = values[order[i]!]!;
    palette.set([code >>> 16, (code >>> 8) & 255, code & 255], i * 3);
  }
  log.debug(
    `SVG fill palette: ${fillCount}/${values.length} unique RGB selected ` +
      `(coverage=${coverageThreshold.toFixed(3)}, budget=${quantizeBudget})`,
  );

  const visible = new Float64Array(visibleCount * 3);
  for (let p = 0, i = 0; p < pixels; p++) {
    if (maskTransparent[p]) continue;
    visible[i++] = rgb.data[p * 3]!;
    visible[i++] = rgb.data[p * 3 + 1]!;
    visible[i++] = rgb.data[p * 3 + 2]!;
  }
  const { indices } = new KDTree(Float64Array.from(palette)).query(visible);
  const out = new Uint8Array(pixels * 3);
  for (let p = 0, i = 0; p < pixels; p++) {
    const row = maskTransparent[p] ? 0 : indices[i++]!;
    out.set(palette.subarray(row * 3, row * 3 + 3), p * 3);
  }
  return { data: out, height: rgb.height, width: rgb.width, channels: 3 };
}

/** The extension of a storage path, with its dot (undefined without one). */
function extensionOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : undefined;
}

/** `float(np.mean(a)) if a.size else 0.0` and the same with np.max. */
function deltaStats(deltaE: Float64Array): [number, number] {
  if (deltaE.length === 0) return [0.0, 0.0];
  let max = deltaE[0]!;
  for (const v of deltaE) {
    if (Number.isNaN(v)) return [mean(deltaE) as number, NaN];
    if (v > max) max = v;
  }
  return [mean(deltaE) as number, max];
}

/** The four arrays of a dynamic preview analysis, as the ctx holds them. */
interface DynamicPreviewAnalysis {
  matchedRgb: ImageArray;
  maskSolid: ImageArray;
  quantizedImage: ImageArray;
  materialMatrix: Matrix;
}

const sameShape = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((n, i) => n === b[i]);

/**
 * _load_dynamic_preview_analysis (called only when reuse is requested in dynamic mode): matched_rgb, mask_solid,
 * quantized_image and the authoritative material_matrix from their .npy paths. A missing path, a shape or a dtype
 * that does not fit is a ValueError; a file that cannot be read an OSError.
 */
async function loadDynamicPreviewAnalysis(ctx: Record<string, any>, maxLayerCount: number): Promise<DynamicPreviewAnalysis> {
  const keys = ["matched_rgb", "mask_solid", "quantized_image", "material_matrix"] as const;
  const paths = keys.map((key) => pyGet(ctx, `${key}_path`));
  const missing = keys.filter((_, i) => typeof paths[i] !== "string" || paths[i] === "");
  if (missing.length > 0) {
    throw new ValueError(`dynamic preview-analysis reuse requires ${[...missing].sort().join(", ")}`);
  }
  const [matched, mask, quantized, matrix] = await Promise.all(
    paths.map(async (path) => loadNpy(await readFileBytes(path as string))),
  ) as [NpyArray, NpyArray, NpyArray, NpyArray];
  if (matched.dtype !== "uint8" || matched.shape.length !== 3 || matched.shape[2] !== 3) {
    throw new ValueError("dynamic preview matched_rgb must be HxWx3 uint8");
  }
  const imageShape = matched.shape.slice(0, 2);
  if (mask.dtype !== "bool" || !sameShape(mask.shape, imageShape)) {
    throw new ValueError("dynamic preview mask_solid must be HxW bool");
  }
  if (quantized.dtype !== "uint8" || !sameShape(quantized.shape, matched.shape)) {
    throw new ValueError("dynamic preview quantized_image must match matched_rgb");
  }
  if (matrix.dtype !== "int32" || matrix.shape.length !== 3 || !sameShape(matrix.shape.slice(0, 2), imageShape) ||
    matrix.shape[2] !== maxLayerCount) {
    throw new ValueError("dynamic preview material_matrix must be HxWxmax_layer_count int32");
  }
  return {
    matchedRgb: toImage(matched), maskSolid: toImage(mask), quantizedImage: toImage(quantized),
    materialMatrix: matrix as unknown as Matrix,
  };
}

/**
 * _run_material_archive_branch: the image is quantized (SVG fill-palette snapping, pixel
 * colours within the budget or masked K-Means, or bilateral + median + K-Means), the unique colours are solved
 * with a persisted solver cache or a bounded candidate runtime (with the cross-N fallback where the runtime covers
 * every recipe), isolated pixels are cleaned up, and replacement records of a re-preview are replayed. With dynamic
 * layer counts the exact dynamic solver takes the place of the solver cache (or a dynamic preview analysis is
 * reused), and its errors are recorded in material_dynamic_layer_error.
 */
export async function runMaterialArchiveBranch<T extends Record<string, any>>(
  ctx: T, deps: P03Dependencies = {},
): Promise<T> {
  const t0 = performance.now();
  const imagePath = String(pyGetItem(ctx, "image_path"));
  const targetWidthMm = pyGetItem(ctx, "target_width_mm");
  const modelingMode = pyGetItem(ctx, "modeling_mode");
  const quantizeColorsN = pyGetItem(ctx, "quantize_colors");
  const materials = pyGetItem(ctx, "_material_params") as readonly MaterialParams[];
  const fixedLayerCount = pyIntNumber(or(pyGet(ctx, "color_layers"), 5));
  const dynamic = pyBool(pyGet(ctx, "material_dynamic_layer_count_enabled", false));
  // Dynamic-only values are read as given; the solver config validates them when dynamic mode is on.
  const dynamicMinLayerCount = pyGet(ctx, "material_min_layer_count", 5);
  const dynamicMaxLayerCount = pyGet(ctx, "material_max_layer_count", 10);
  const dynamicTolerance = pyGet(ctx, "material_delta_e00_tolerance", 0.5);
  let layerCount = fixedLayerCount;
  const layerHeightMm = resolveLayerHeightMm(ctx);
  const substrate = pyStr(or(pyGet(ctx, "material_substrate"), "white"));
  const requestedGrid = pyIntNumber(or(pyGet(ctx, "grid_resolution"), DEFAULT_GRID_RESOLUTION));

  // ---- Reuse of a dynamic preview analysis (puzzle workers) ----
  let reused: DynamicPreviewAnalysis | null = null;
  if (dynamic && pyBool(pyGet(ctx, "reuse_preview_analysis"))) {
    try {
      reused = await loadDynamicPreviewAnalysis(ctx, pyIntNumber(dynamicMaxLayerCount));
    } catch (error) {
      if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError)) throw error;
      setItem(
        ctx, "error",
        "[P03] 动态拼图预览分析资产无效，请重新预览。 / Dynamic puzzle preview-analysis assets are invalid. Re-run preview.",
      );
      log.warning("Dynamic preview-analysis reuse rejected", {
        event: "p03_dynamic_preview_reuse_rejected", error_type: error.name, error_message: error.message,
      });
      return ctx;
    }
  }
  if (reused !== null) {
    const { matchedRgb, maskSolid, quantizedImage, materialMatrix } = reused;
    const [targetH, targetW] = [maskSolid.height, maskSolid.width];
    layerCount = materialMatrix.shape[2]!;
    const solidCount = maskSolid.data.reduce((n, v) => n + (v ? 1 : 0), 0);
    setItem(ctx, "matched_rgb", matchedRgb);
    setItem(ctx, "material_matrix", materialMatrix);
    setItem(ctx, "mask_solid", maskSolid);
    setItem(ctx, "target_w", targetW);
    setItem(ctx, "target_h", targetH);
    setItem(ctx, "pixel_scale", targetWidthMm / Math.max(1, targetW));
    setItem(ctx, "debug_data", null);
    setItem(ctx, "quantized_image", quantizedImage);
    setItem(ctx, "lut_match_info", null);
    setItem(ctx, "color_layers", layerCount);
    setItem(ctx, "material_dynamic_layer_info", {
      enabled: true,
      min_layer_count: pyIntNumber(dynamicMinLayerCount),
      max_layer_count: layerCount,
      benefit_curve_scope: "all_printable_pixels",
      benefit_curve_pixel_count: solidCount,
      preview_matrix_reuse: true,
    });
    setItem(ctx, "material_solver_info", {
      path: "preview_matrix_reuse",
      layer_count: layerCount,
      layer_height_mm: layerHeightMm,
      substrate,
      unique_color_count: solidCount > 0 ? countVisibleRgb(quantizedImage, maskSolid).colors.length / 3 : 0,
    });
    setItem(ctx, "mode_info", { mode: pyGet(ctx, "modeling_mode"), lut_match_mode: "material_archive" });
    setItem(ctx, "preview_matrix_reuse", true);
    const elapsed = (performance.now() - t0) / 1000;
    setItem(setDefault(ctx, "_preview_timings", {}), "p03_s", elapsed);
    log.debug(`material_archive preview matrix reused: ${elapsed.toFixed(3)}s`, {
      event: "p03_dynamic_preview_matrix_reused", target_width: targetW, target_height: targetH,
      layer_count: layerCount,
    });
    return ctx;
  }
  const cv = deps.cv ?? await sharedOpenCV();

  // ---- Load and resize ----
  let pixelsPerMm = SVG_PIXELS_PER_MM_DEFAULT;
  const isSvg = imagePath.toLowerCase().endsWith(".svg");
  let img: Image;
  let targetW: number;
  let targetH: number;
  let pixelScale: number;
  if (isSvg) {
    if (modelingMode === "high-fidelity") {
      pixelsPerMm = normalizeSvgPixelsPerMm(pyGet(ctx, "svg_pixels_per_mm", SVG_PIXELS_PER_MM_DEFAULT));
    }
    img = Image.fromArray(pyBool(ctx.enable_cloisonne)
      ? await rasterizeCloisonneSvg(imagePath, targetWidthMm, pixelsPerMm)
      : await rasterizeSvg(imagePath, targetWidthMm, pixelsPerMm, { antiAlias: false }));
    [targetW, targetH] = img.size;
    // The rasterizer alpha-crops canvas margins; the cropped width maps to the requested width.
    pixelScale = targetWidthMm / Math.max(1, targetW);
  } else {
    img = (await openImageAsync(await readFileBytes(imagePath), {
      filename: imagePath, extension: extensionOf(imagePath),
    })).convert("RGBA");
    targetW = Math.max(1, Math.trunc(targetWidthMm * pixelsPerMm));
    targetH = Math.max(1, Math.trunc((targetW * img.height) / img.width));
    pixelScale = 1.0 / pixelsPerMm;
  }
  const rgba = img.resize(targetW, targetH, "NEAREST").toUint8Array();
  const pixels = targetW * targetH;
  let rgb: ImageArray = { data: new Uint8Array(pixels * 3), height: targetH, width: targetW, channels: 3 };
  const maskTransparent = new Uint8Array(pixels);
  const maskSolid: ImageArray = { data: new Uint8Array(pixels), height: targetH, width: targetW, channels: 1 };
  for (let p = 0; p < pixels; p++) {
    rgb.data.set(rgba.data.subarray(p * 4, p * 4 + 3), p * 3);
    if (rgba.data[p * 4 + 3]! < MIN_PRINTABLE_ALPHA) maskTransparent[p] = 1;
    else maskSolid.data[p] = 1;
  }
  const isPixelRaster = !isSvg && modelingMode === "pixel";
  if (isPixelRaster) {
    // Partial alpha is flattened against the white display canvas; the alpha mask stays authoritative.
    for (let p = 0; p < pixels; p++) {
      const a = rgba.data[p * 4 + 3]!;
      for (let c = 0; c < 3; c++) {
        rgb.data[p * 3 + c] = Math.floor((rgb.data[p * 3 + c]! * a + 255 * (255 - a) + 127) / 255);
      }
    }
  }

  // ---- Persisted solver cache (also the L* targets of auto dynamic range) ----
  let cache: MaterialSolverCache | MaterialCandidateRuntime | null = null;
  let actualGrid: number | null = null;
  if (!dynamic) try {
    [cache, actualGrid] = await loadSolverCache(materials, layerCount, layerHeightMm, substrate, {
      gridResolution: requestedGrid,
    });
  } catch (error) {
    if (!(error instanceof RuntimeError || error instanceof ValueError)) throw error;
    log.error(`Material solver cache load failed: ${error.message}`, {
      event: "material_solver_cache_load_failed", material_count: materials.length, layer_count: layerCount,
      layer_height_mm: layerHeightMm, substrate, error_type: error.name, error_message: error.message,
    });
    setItem(ctx, "error", "[P03] 耗材求解缓存加载失败。 / Material solver cache load failed.");
    return ctx;
  }

  // ---- Auto dynamic range (optional) ----
  if (pyBool(pyGet(ctx, "auto_dynamic_range"))) {
    const targetLab = cache instanceof MaterialSolverCache ? Float64Array.from(cache.labCenters) : null;
    const targetRange = targetLab !== null ? computeTargetLRange(targetLab) : null;
    if (targetRange !== null) {
      let input = rgb;
      if (isPixelRaster) {
        const solid = new Uint8Array(maskSolid.data.reduce((n, v) => n + v, 0) * 3);
        for (let p = 0, i = 0; p < pixels; p++) if (maskSolid.data[p]) solid.set(rgb.data.subarray(p * 3, p * 3 + 3), 3 * i++);
        input = { data: solid, height: 1, width: solid.length / 3, channels: 3 };
      }
      const { rgb: compressed, info } = applyAutoDynamicRange(cv, input, targetRange[0], targetRange[1]);
      if (info.applied) {
        log.info("Auto dynamic range applied (material archive)", {
          event: "auto_dynamic_range_applied", src_l_range: [...(info.src_l_range ?? [])],
          tgt_l_range: [...(info.tgt_l_range ?? [])], branch: "material_archive",
        });
        if (isPixelRaster) {
          const data = rgb.data.slice();
          for (let p = 0, i = 0; p < pixels; p++) if (maskSolid.data[p]) data.set(compressed.data.subarray(3 * i, 3 * ++i), p * 3);
          rgb = { ...rgb, data };
        } else {
          rgb = compressed;
        }
      } else {
        log.debug("Auto dynamic range skipped (material archive)", {
          event: "auto_dynamic_range_skipped", reason: info.reason, branch: "material_archive",
        });
      }
    } else {
      log.debug("Auto dynamic range skipped: no lab_centers in cache", {
        event: "auto_dynamic_range_skipped", reason: "no_target_range", branch: "material_archive",
      });
    }
  }

  // ---- Quantize ----
  let quantizedImage: ImageArray;
  if (isSvg) {
    quantizedImage = snapSvgToFillPalette(rgb, maskTransparent, quantizeColorsN);
  } else if (modelingMode === "pixel") {
    const { colors } = countVisibleRgb(rgb, maskSolid);
    // Pixel mode must not blur hard-edged source art; transparent air does not take a colour cluster.
    quantizedImage = colors.length / 3 <= quantizeColorsN
      ? { ...rgb, data: rgb.data.slice() }
      : quantizeColors(cv, rgb, quantizeColorsN, { mask: maskSolid });
  } else {
    const processed = applyMedianFilter(cv, applyBilateralFilter(cv, rgb, 10), 0);
    quantizedImage = quantizeColors(cv, processed, quantizeColorsN);
  }
  const { colors: uniqueColors, counts: pixelCounts } = countVisibleRgb(quantizedImage, maskSolid);
  const colorCount = uniqueColors.length / 3;
  log.debug(`${colorCount} visible unique colors after quantization (svg=${isSvg ? "True" : "False"})`);

  // ---- Resolve recipes: persisted cache or a bounded runtime ----
  const solverT0 = performance.now();
  let solverMeta: Record<string, unknown> = {};
  let matchedUnique!: Uint8Array;
  let recipesUnique!: Int32Array;
  let deltaE!: Float64Array;
  let solverPath = "cache";
  let dynamicLayerInfo: Record<string, any> | null = null;
  let backingMaterialIndex: unknown = null;
  if (dynamic) {
    backingMaterialIndex = pyGet(ctx, "material_backing_material_index");
    if (backingMaterialIndex === null || backingMaterialIndex === undefined) {
      backingMaterialIndex = pyGet(ctx, "material_base_channel_idx");
    }
    try {
      const [matched, recipes, delta, info, meta] = await solveDynamicMaterialTargets(cv, {
        uniqueColors: { data: uniqueColors, shape: [colorCount, 3] }, pixelCounts, materials,
        backingMaterialIndex: backingMaterialIndex as number, layerHeightMm, substrate,
        minLayerCount: dynamicMinLayerCount as number, maxLayerCount: dynamicMaxLayerCount as number,
        deltaE00Tolerance: dynamicTolerance as number,
      }, deps.context);
      [matchedUnique, recipesUnique, deltaE] = [matched.data, recipes.data, delta.data];
      dynamicLayerInfo = info;
      solverMeta = meta;
    } catch (error) {
      if (!isDynamicMaterialError(error)) throw error;
      return recordDynamicMaterialError(ctx, error);
    }
    layerCount = pyIntNumber(dynamicLayerInfo!.max_layer_count);
    solverPath = "dynamic_exact";
  } else if (cache === null && colorCount > 0) {
    try {
      [cache, actualGrid] = await loadSolverRuntime(cv, materials, layerCount, layerHeightMm, substrate, {
        gridResolution: requestedGrid, context: deps.context,
      });
    } catch (error) {
      if (!(error instanceof RuntimeError || error instanceof ValueError)) throw error;
      log.error(`Material solver runtime build failed: ${error.message}`, {
        event: "material_solver_runtime_failed", material_count: materials.length, layer_count: layerCount,
        layer_height_mm: layerHeightMm, substrate, error_type: error.name, error_message: error.message,
      });
      setItem(
        ctx, "error",
        "[P03] 耗材求解运行时构建失败，请减少耗材/层数或先构建持久缓存。 / Material solver runtime build failed. " +
          "Reduce materials/layers or build a persisted cache first.",
      );
      return ctx;
    }
  }
  if (!dynamic && cache !== null && colorCount > 0) {
    const cacheMode = String(cache.mode ?? "bucketed");
    const metadata: Record<string, unknown> = (pyBool(cache.metadata) ? cache.metadata : {}) as Record<string, unknown>;
    const cacheLayerCount = Math.trunc(cache.layerCount);
    const cacheGridResolution = Math.trunc(cache.gridResolution);
    const cacheValidCellCount = Math.trunc(cache.validCellCount);
    [matchedUnique, recipesUnique, deltaE] = await cache.lookup(
      cv, { data: uniqueColors, shape: [colorCount, 3] }, materials,
    );
    solverMeta = {
      palette_hash: cache.paletteHash,
      requested_grid_resolution: requestedGrid,
      grid_resolution: cacheGridResolution,
      grid_fallback_used: actualGrid !== requestedGrid,
      valid_cell_count: cacheValidCellCount,
      built_at: metadata.built_at ?? null,
      cache_mean_delta_e: pyFloatValue(metadata.mean_delta_e ?? 0.0),
      cache_max_delta_e: pyFloatValue(metadata.max_delta_e ?? 0.0),
      cache_mode: cacheMode,
    };
    log.info(
      `Material solver: using ${cacheMode.toUpperCase()} cache (M=${materials.length}, N=${cacheLayerCount}, ` +
        `recipes=${cacheValidCellCount})`,
      {
        event: "material_solver_cache_used", cache_mode: cacheMode, material_count: materials.length,
        layer_count: cacheLayerCount, valid_cell_count: cacheValidCellCount, unique_color_count: colorCount,
      },
    );
  } else if (!dynamic && colorCount === 0) {
    matchedUnique = new Uint8Array(0);
    recipesUnique = new Int32Array(0);
    deltaE = new Float64Array(0);
    solverMeta = {
      palette_hash: cache !== null ? cache.paletteHash : "",
      requested_grid_resolution: requestedGrid,
      grid_resolution: cache !== null ? cache.gridResolution : requestedGrid,
      grid_fallback_used: false,
      valid_cell_count: cache !== null ? Math.trunc(cache.validCellCount) : 0,
      built_at: null,
      cache_mean_delta_e: 0.0,
      cache_max_delta_e: 0.0,
      cache_mode: cache !== null ? String(cache.mode ?? "candidate_hybrid") : "none",
    };
  } else if (!dynamic) {
    setItem(ctx, "error", "[P03] 未能加载或构建耗材求解运行时。 / No material solver runtime could be loaded or built.");
    return ctx;
  }
  const solverElapsed = (performance.now() - solverT0) / 1000;

  // ---- "N-layer recipe not worse than a smaller N + white padding", where the runtime covers M**N ----
  if (!dynamic && shouldRunCrossNFallback({
    solverPath, runtime: cache, uniqueColorCount: colorCount, materialCount: materials.length, layerCount,
  })) {
    const fallbackT0 = performance.now();
    let stats: NotWorseStats;
    [matchedUnique, recipesUnique, deltaE, stats] = ensureNotWorseThanSmallerN(
      cv, uniqueColors, materials, matchedUnique, recipesUnique, deltaE,
      { targetLayerCount: layerCount, layerHeightMm, substrate },
    );
    solverMeta.not_worse_fallback = { ...stats, elapsed_seconds: (performance.now() - fallbackT0) / 1000 };
  }

  // ---- Layer order: solver Bottom2Top -> pipeline Top2Bottom ----
  const recipeLayers = colorCount > 0 ? recipesUnique.length / colorCount : layerCount;
  if (!dynamic && recipeLayers > 1) {
    const reversed = new Int32Array(recipesUnique.length);
    for (let row = 0; row < colorCount; row++) {
      for (let l = 0; l < recipeLayers; l++) {
        reversed[row * recipeLayers + l] = recipesUnique[row * recipeLayers + recipeLayers - 1 - l]!;
      }
    }
    recipesUnique = reversed;
  }

  // ---- Map pixels ----
  let matchedRgb: ImageArray;
  let materialMatrix: ImageArray<Int32Array>;
  if (colorCount === 0) {
    matchedRgb = { data: new Uint8Array(pixels * 3), height: targetH, width: targetW, channels: 3 };
    materialMatrix = { data: new Int32Array(pixels * layerCount).fill(-1), height: targetH, width: targetW, channels: layerCount };
  } else {
    let forMapping = quantizedImage.data;
    if (maskTransparent.some((v) => v !== 0)) {
      forMapping = forMapping.slice();
      for (let p = 0; p < pixels; p++) if (maskTransparent[p]) forMapping.set(uniqueColors.subarray(0, 3), p * 3);
    }
    const [matched, matrix] = mapPixelsToMaterials(
      forMapping, uniqueColors, matchedUnique, { shape: [colorCount, recipeLayers], data: recipesUnique }, targetH, targetW,
    );
    matchedRgb = { data: matched, height: targetH, width: targetW, channels: 3 };
    materialMatrix = { data: matrix, height: targetH, width: targetW, channels: recipeLayers };
  }

  // ---- Isolated pixel cleanup (before replacements, so reset returns to the same cleaned grid) ----
  if (pyBool(pyGet(ctx, "enable_cleanup", true))) {
    if (dynamic) {
      // The target map follows the cleaned recipes, and the benefit curve is weighted by it again.
      ({ rgb: matchedRgb, materialMatrix, targetRgbMap: quantizedImage } =
        cleanupIsolatedPixelsWithTargetMap(materialMatrix, matchedRgb, quantizedImage));
      if (isDict(dynamicLayerInfo)) {
        const colors = dynamicLayerInfo.colors;
        dynamicLayerInfo.benefit_curve = recomputeDynamicMaterialBenefitCurve(
          null, Array.isArray(colors) ? colors : [], quantizedImage, maskSolid,
        );
      }
    } else {
      ({ rgb: matchedRgb, materialMatrix } = cleanupIsolatedPixels(materialMatrix, matchedRgb));
    }
  }
  // Transparent pixels are air.
  const layers = materialMatrix.channels;
  for (let p = 0; p < pixels; p++) if (maskTransparent[p]) materialMatrix.data.fill(-1, p * layers, (p + 1) * layers);

  // The pristine arrays are the same objects (np.asarray); replacements make copies.
  let currentMatched: ImageArray = matchedRgb;
  let currentMatrix: Matrix = { dtype: "int32", shape: [targetH, targetW, layers], data: materialMatrix.data };
  const originalMatchedRgb = currentMatched;
  const originalMaterialMatrix = currentMatrix;
  const originalQuantizedImage = quantizedImage;
  const solverElapsedSeconds = solverElapsed;
  const [meanDeltaE, maxDeltaE] = deltaStats(deltaE);
  const originalDynamicLayerInfo = isDict(dynamicLayerInfo) ? structuredClone(dynamicLayerInfo) : null;
  const originalMaterialSolverInfo: Record<string, unknown> = {
    path: solverPath,
    layer_count: layerCount,
    layer_height_mm: layerHeightMm,
    substrate,
    elapsed_seconds: solverElapsedSeconds,
    unique_color_count: colorCount,
    mean_delta_e: meanDeltaE,
    max_delta_e: maxDeltaE,
    ...structuredClone(solverMeta),
  };

  // ---- Replacements chosen before a re-preview ----
  const replacements = resolveReplayedColorReplacementJobs(
    pyGet(ctx, "replacement_regions"), currentMatched, quantizedImage, maskSolid,
  );
  let applied = 0;
  if (replacements.length > 0 && dynamic) {
    try {
      let replacementSolverMeta: Record<string, unknown>;
      [currentMatched, currentMatrix, applied, dynamicLayerInfo, replacementSolverMeta, quantizedImage] =
        await applyDynamicMaterialArchiveColorReplacements(
          cv, currentMatched, currentMatrix, maskSolid, quantizedImage, replacements, materials, {
            backingMaterialIndex: pyIntNumber(backingMaterialIndex),
            minLayerCount: pyIntNumber(dynamicMinLayerCount),
            maxLayerCount: pyIntNumber(dynamicMaxLayerCount),
            deltaE00Tolerance: pyFloatValue(dynamicTolerance),
            layerHeightMm, substrate, dynamicLayerInfo, materialSolverInfo: originalMaterialSolverInfo,
          }, deps.context,
        );
      Object.assign(solverMeta, replacementSolverMeta);
    } catch (error) {
      if (!isDynamicMaterialError(error)) throw error;
      return recordDynamicMaterialError(ctx, error);
    }
  } else if (replacements.length > 0) {
    [currentMatched, currentMatrix, applied] = await applyMaterialArchiveColorReplacements(
      cv, currentMatched, currentMatrix, maskSolid, replacements,
      { materials, layerCount, layerHeightMm, substrate, gridResolution: actualGrid || requestedGrid },
    );
  }
  if (replacements.length > 0) {
    log.debug(`Applied ${applied} material-archive preview color replacements`, {
      event: "material_archive_preview_replacements_applied", replacement_count: replacements.length,
      applied_replacement_count: applied,
    });
  }

  // ---- Output ----
  setItem(ctx, "matched_rgb", currentMatched);
  setItem(ctx, "material_matrix", currentMatrix);
  setItem(ctx, "original_matched_rgb", originalMatchedRgb);
  setItem(ctx, "height_identity_rgb", originalMatchedRgb);
  setItem(ctx, "original_material_matrix", originalMaterialMatrix);
  setItem(ctx, "mask_solid", maskSolid);
  setItem(ctx, "target_w", targetW);
  setItem(ctx, "target_h", targetH);
  setItem(ctx, "pixel_scale", pixelScale);
  setItem(ctx, "debug_data", null);
  setItem(ctx, "quantized_image", quantizedImage);
  setItem(ctx, "original_quantized_image", originalQuantizedImage);
  setItem(ctx, "lut_match_info", null);
  if (dynamic) {
    if (isDict(dynamicLayerInfo)) {
      // Replacements and cleanup can change target ownership after the solve: record the final coverage.
      if (applied > 0) {
        const colors = dynamicLayerInfo.colors;
        dynamicLayerInfo.benefit_curve = recomputeDynamicMaterialBenefitCurve(
          null, Array.isArray(colors) ? colors : [], quantizedImage, maskSolid,
        );
      }
      dynamicLayerInfo.benefit_curve_scope = "all_printable_pixels";
      dynamicLayerInfo.benefit_curve_pixel_count = maskSolid.data.reduce((n, v) => n + (v ? 1 : 0), 0);
    }
    setItem(ctx, "color_layers", layerCount);
    setItem(ctx, "material_dynamic_layer_info", dynamicLayerInfo);
    if (originalDynamicLayerInfo !== null) setItem(ctx, "original_material_dynamic_layer_info", originalDynamicLayerInfo);
  }
  setItem(ctx, "material_solver_info", {
    path: solverPath,
    layer_count: layerCount,
    layer_height_mm: layerHeightMm,
    substrate,
    elapsed_seconds: solverElapsed,
    unique_color_count: colorCount,
    mean_delta_e: meanDeltaE,
    max_delta_e: maxDeltaE,
    ...solverMeta,
  });
  if (dynamic) setItem(ctx, "original_material_solver_info", originalMaterialSolverInfo);
  // S04 and S12 read mode_info; there is no LUT matcher in a material archive.
  setItem(ctx, "mode_info", {
    mode: pyGet(ctx, "modeling_mode"),
    lut_match_mode: "material_archive",
  });
  const elapsed = (performance.now() - t0) / 1000;
  setItem(setDefault(ctx, "_preview_timings", {}), "p03_s", elapsed);
  log.debug(`material_archive core_processing done: ${elapsed.toFixed(3)}s`);
  return ctx;
}

/**
 * P03: puts matched_rgb, material_matrix, their original_* aliases, mask_solid, target_w, target_h,
 * pixel_scale, debug_data, quantized_image, original_quantized_image and lut_match_info in the ctx, which is
 * returned. Missing required keys are a KeyError.
 */
export async function run<T extends Record<string, any>>(ctx: T, deps: P03Dependencies = {}): Promise<T> {
  // ---- Material-archive branch ----
  if (pyGet(ctx, "material_source") === "material_archive") return runMaterialArchiveBranch(ctx, deps);
  const t0 = performance.now();

  // ---- Required inputs ----
  const actualLutPath = pyGetItem(ctx, "actual_lut_path");
  const colorMode = pyGetItem(ctx, "color_mode");
  const hueWeight = pyGet(ctx, "hue_weight", 0.0);
  const chromaGate = pyGet(ctx, "chroma_gate", 15.0);
  const imagePath = pyGetItem(ctx, "image_path");
  const targetWidthMm = pyGetItem(ctx, "target_width_mm");
  const modelingMode = pyGetItem(ctx, "modeling_mode") as ModelingMode;
  const quantizeColors = pyGetItem(ctx, "quantize_colors");
  const enableCleanup = pyGet(ctx, "enable_cleanup", true);

  // ---- Core processing ----
  const cv = deps.cv ?? await sharedOpenCV();
  const processor = await (deps.createProcessor ?? defaultFactory)(cv, {
    lut_path: actualLutPath,
    color_mode: colorMode,
    hue_weight: hueWeight,
    chroma_gate: chromaGate,
    color_layers: pyGet(ctx, "color_layers"),
    layer_height_mm: pyGet(ctx, "layer_height_mm"),
    model_enable: pyGet(ctx, "model_enable", false),
    model_only: pyGet(ctx, "model_only", false),
    model_threshold: pyGet(ctx, "model_threshold"),
    model_margin: pyGet(ctx, "model_margin"),
    use_lut_constrained: pyGet(ctx, "use_lut_constrained", false),
    auto_dynamic_range: pyGet(ctx, "auto_dynamic_range", false),
    svg_pixels_per_mm: pyGet(ctx, "svg_pixels_per_mm", SVG_PIXELS_PER_MM_DEFAULT),
  });
  processor.enable_cloisonne = pyBool(ctx.enable_cloisonne);
  processor.enable_cleanup = enableCleanup;

  const filename = String(imagePath);
  const result = await processor.processImage(
    { bytes: await readFileBytes(filename), filename },
    targetWidthMm,
    modelingMode,
    quantizeColors,
    0,
    10,
  );

  // ---- Results ----
  // Images and masks become ImageArrays, as the other steps take them; arrays that were the same stay the same.
  const images = new Map<object, ImageArray<any>>();
  const image = (value: { dtype: string; shape: number[]; data: any }): ImageArray<any> => {
    if (!images.has(value)) images.set(value, toImage(value));
    return images.get(value)!;
  };
  let matchedRgb = image(result.matched_rgb);
  const materialMatrix = result.material_matrix;
  const maskSolid = image(result.mask_solid);
  const [targetW, targetH] = result.dimensions;
  const quantizedImage = result.quantized_image ? image(result.quantized_image) : null;
  const debugData = result.debug_data
    ? {
      ...result.debug_data,
      quantized_image: image(result.debug_data.quantized_image),
      bilateral_filtered: image(result.debug_data.bilateral_filtered),
      sharpened: image(result.debug_data.sharpened),
    }
    : null;

  // The pristine arrays are the same arrays unless replacements are replayed (np.asarray does not copy).
  // Then they are copies, and only portable whole-image mappings are replayed into the current preview.
  const hasPortableReplacements = pyBool(pyGet(ctx, "replacement_regions")) && quantizedImage !== null;
  const originalMatchedRgb = hasPortableReplacements ? { ...matchedRgb, data: matchedRgb.data.slice() } : matchedRgb;
  const originalMaterialMatrix = hasPortableReplacements
    ? { ...materialMatrix, shape: [...materialMatrix.shape], data: materialMatrix.data.slice() } as typeof materialMatrix
    : materialMatrix;
  if (hasPortableReplacements) {
    const replacements = resolveReplayedColorReplacementJobs(
      pyGet(ctx, "replacement_regions"), matchedRgb, quantizedImage, maskSolid,
    );
    if (replacements.length > 0) {
      matchedRgb = applyLutColorReplacements(processor, matchedRgb, materialMatrix, replacements);
    }
  }

  // ---- Output ----
  setItem(ctx, "matched_rgb", matchedRgb);
  setItem(ctx, "material_matrix", materialMatrix);
  setItem(ctx, "original_matched_rgb", originalMatchedRgb);
  setItem(ctx, "height_identity_rgb", originalMatchedRgb);
  setItem(ctx, "original_material_matrix", originalMaterialMatrix);
  setItem(ctx, "mask_solid", maskSolid);
  setItem(ctx, "target_w", targetW);
  setItem(ctx, "target_h", targetH);
  setItem(ctx, "pixel_scale", result.pixel_scale ?? null);
  setItem(ctx, "debug_data", debugData);
  setItem(ctx, "quantized_image", quantizedImage);
  if (quantizedImage !== null) setItem(ctx, "original_quantized_image", quantizedImage);
  setItem(ctx, "lut_match_info", processor.last_match_info ?? null);
  const elapsed = (performance.now() - t0) / 1000;
  setItem(setDefault(ctx, "_preview_timings", {}), "p03_s", elapsed);
  log.debug(`core_processing done: ${elapsed.toFixed(3)}s`, {
    event: "p03_core_processing_done",
    duration_ms: Math.round(elapsed * 1000 * 1000) / 1000,
  });
  return ctx;
}
