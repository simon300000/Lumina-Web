// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/generate.py (large-format tiles) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// POST /generate-large-format and the private helpers it uses. The helpers it shares with /generate are in
// generate.ts. Differences:
// - Storage has no directories: tile PNGs, heightmap tiles and .npy tiles are storage files (`writeFile`) instead
//   of mkstemp files in TEMP_DIR. The ZIP is written by `writeTileZip` and registered with a mkstemp-style name
//   (`tmpXXXXXXXX.zip`), which is the name Python's download gets.
// - The recipe override masks file is the .npz of core/recipe_override_masks.ts instead of a pickle; a damaged
//   archive (BadZipFile, EOFError) counts like a pickle.PickleError.
// - LargeFormatCachedAnalysisError is core.errors.CachedPreviewAnalysisError.
// - Tiles of the raster path are compute tasks (`converter.model`) that also stop when the client cancels its
//   request. As in Python, where `pool.submit` is a coroutine, a tile starts only when it is awaited (tiles run
//   one after another), so after a fatal failure the later tiles never start (`_discard_pending_awaitables`).
import { CachedPreviewAnalysisError, CoreValidationError } from "../../../core/errors";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../../../core/material_dynamic_errors";
import { nativeFileExists } from "../../../core/native_reference";
import { type NdArray, isNdArray } from "../../../core/ndarray";
import { rasterizeCloisonneSvg } from "../../../core/cloisonne";
import { type RasterMask, outlineWidths, rasterOutlineHoles } from "../../../core/outline_geometry";
import {
  SvgRasterBudgetError, parseSvgLengthToPx, rasterizeSvg,
} from "../../../core/pipeline/processing_ops/svg_rasterizer";
import { resolveLayerHeightMm } from "../../../core/print_layers";
import type { FrameCrop, FrameSchedule } from "../../../core/raster_frame";
import { loadRecipeOverrideMasks } from "../../../core/recipe_override_masks";
import { TaskCancelled } from "../../../core/task_cancellation";
import {
  SVG_LARGE_FORMAT_FALLBACK_NATIVE_FAILURE, SVG_LARGE_FORMAT_FALLBACK_UNSUPPORTED_FEATURE,
  SVG_LARGE_FORMAT_GENERATE_FALLBACK_WARNING, SVG_LARGE_FORMAT_NATIVE_FAILURE_FALLBACK_WARNING,
  inspectSvgLargeFormatSupport, normalizeLargeFormatSourceBasename, resolveLargeFormatAxisCount,
  resolveLargeFormatGridShape, formatLargeFormatTileLabel,
} from "../../../core/vector_large_format";
import { BrokenProcessPool } from "../../../engine/compute_client";
import {
  BadZipFile, EOFError, MemoryError, OSError, PyTypeError, RuntimeError, ValueError, isMemoryError,
} from "../../../engine/errors";
import { HTTPException, withCause } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import { fileExists, readFileBytes, writeFile } from "../../../engine/storage";
import { Element, initElementTree, parse as parseElementTree, registerNamespace, write as writeElementTree } from "../../../lib/element_tree";
import { type NpyArray, NpzFile, npLoad, saveNpy } from "../../../lib/npy";
import { Image } from "../../../lib/pillow_image";
import { initImageCodec, openImageAsync } from "../../../lib/pillow_open";
import { encodePng } from "../../../lib/pillow_png";
import { formatGeneral, pyBool, pyFloatValue, pyIntNumber, pyRound, pyRoundInt, pySplit, pyStr } from "../../../lib/py_builtins";
import type { ImageArray } from "../../../lib/types";
import { readExportWarnings } from "../../../utils/bambu_3mf_writer";
import { fileRegistry, sessionStore, workerPool } from "../../dependencies";
import { internalProcessingError, previewSessionExpired, toHttpException } from "../../errors";
import { validateExportDeviceSelection } from "../../export_device_validation";
import type { FileRegistry } from "../../file_registry";
import { getPreviewCacheFieldPath, isDict, isPreviewCacheArtifactRef } from "../../preview_cache_artifacts";
import { embedProjectRevision, revisionBytes } from "../../project_export";
import { type RecipeOverride, resolveRecipeOverrides } from "../../recipe_override_resolution";
import {
  type ConvertGenerateRequest, LargeFormatGenerateRequest, ModelingMode, SVG_PIXELS_PER_MM_DEFAULT,
  normalizeSvgPixelsPerMm,
} from "../../schemas/converter";
import { LargeFormatGenerateResponse } from "../../schemas/responses";
import type { SessionData, SessionStore } from "../../session_store";
import { getLogger } from "../../structured_logging";
import type { ModelWorkerResult } from "../../workers/converter_workers";
import { type LargeFormatSvgNativeResult, mkstempName, writeTileZip } from "../../workers/converter_workers_extra";
import {
  BATCH_DOWNLOAD_TTL_SECONDS, LUT_DATA_UNAVAILABLE_DETAIL, SOURCE_IMAGE_UNAVAILABLE_DETAIL,
  applySvgPreviewRasterMode, handleCoreError, imageToPngBytes, isRouterHandledError,
  resolveSessionDynamicMaterialSettings, resolveSessionMaterialBackingIndex,
  validateMaterialArchiveReliefMinimumHeight, validateSvgHoleCompensation, validateUniqueDynamicMaterialSelection,
} from "./common";
import { holdExportInputs } from "./export_inputs";
import { requireMaterialSelection } from "./export_materials";
import {
  EXPORT_INPUT_ERRORS, LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL,
  LARGE_FORMAT_MODEL_SURFACE_UNSUPPORTED_DETAIL, LARGE_FORMAT_RECIPE_OVERRIDE_LOAD_FAILED_DETAIL,
  assertEditorSnapshotCurrent, captureGenerationSnapshot, failureLogMessage, hasRequestedFridgeMagnetCavities, removeTempPath,
  removeTempPaths, recordMaterialArchiveUsageSafe, requireHeightmapForRelief, requireLargeFormatCachedAnalysisSemantics,
  requirePreviewCacheForGenerate, resolveEffectiveCachedLayerSettings,
  resolveValidatedLargeFormatCachedAnalysisPaths, safeLog, serializeRecipeOverrideForWorker,
  shouldUseModelSurfaceOverlay, validateNativeVectorReliefCompatibility, prepareRecipeOverrideWorkerInputs,
  withoutNulls,
} from "./generate";
import { buildGenerationWorkerParams, sessionWireMapParams, validateTiledWireSource } from "./generation_params";
import { tiledFrameSchedule } from "./relief";
import { pinSessionWireMap } from "./wire_map_assets";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.generate");

type Cache = Record<string, any>;
type LargeFormatRequest = ConvertGenerateRequest & { target_width_mm: number | null };
type DynamicSettings = [boolean, number, number, number];
type LargeFormatResult = Record<string, unknown> & {
  status: string; message: string; download_url: string; tile_count: number; grid_cols: number; grid_rows: number;
  warnings: string[]; failed_tiles?: string[];
};

const DEFAULT_DYNAMIC_SETTINGS: DynamicSettings = [false, 5, 10, 0.5];
/** config.MIN_PRINTABLE_ALPHA */
const MIN_PRINTABLE_ALPHA = 10;
/** Cap the one-time topology RGBA buffer at 64 MiB, before render scratch space. */
const MAX_SVG_FALLBACK_TOPOLOGY_PIXELS = 16 * 1024 * 1024;

const isExportInputError = (error: unknown) => EXPORT_INPUT_ERRORS.some((cls) => error instanceof cls);

/** Wrapper combining session_id with large-format parameters. */
export const LargeFormatBody = t.model("_LargeFormatBody", {
  session_id: t.str(),
  params: LargeFormatGenerateRequest,
});

// ---------------------------------------------------------------- small helpers

/** `os.path.exists` for a storage path; invalid paths do not exist. */
async function pathExists(path: string): Promise<boolean> {
  try {
    return await fileExists(path);
  } catch (error) {
    if (error instanceof OSError) return false;
    throw error;
  }
}

/** `os.path.splitext(os.path.basename(path))[0]`. */
function splitextStem(path: string): string {
  const base = path.split("/").at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  // A name made of leading dots has no extension.
  if (dot <= 0 || /^\.+$/.test(base.slice(0, dot + 1))) return base;
  return base.slice(0, dot);
}

/** `array[y0:y1, x0:x1, ...].copy()` of a C-contiguous array with at least two dimensions. */
function sliceRows<T extends NpyArray>(array: T, y0: number, y1: number, x0: number, x1: number): T {
  const [height, width, ...rest] = array.shape as [number, number, ...number[]];
  const clamp = (value: number, length: number) => Math.min(Math.max(value, 0), length);
  const top = clamp(y0, height);
  const bottom = Math.max(top, clamp(y1, height));
  const left = clamp(x0, width);
  const right = Math.max(left, clamp(x1, width));
  const inner = rest.reduce((a, b) => a * b, 1);
  const data = array.data as unknown as { subarray(a: number, b: number): ArrayLike<unknown>; constructor: any };
  const out = new data.constructor((bottom - top) * (right - left) * inner);
  const rowLength = (right - left) * inner;
  for (let y = top; y < bottom; y += 1) {
    const from = (y * width + left) * inner;
    out.set(data.subarray(from, from + rowLength), (y - top) * rowLength);
  }
  return { ...array, shape: [bottom - top, right - left, ...rest], data: out };
}

const INTEGER_DTYPES = new Set(["int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"]);

/** `np.asarray(mask, dtype=bool)`. */
function asBoolMask(mask: NpyArray): Uint8Array {
  const data = mask.data as ArrayLike<number | bigint | boolean>;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = data[i] ? 1 : 0;
  return out;
}

const sameShape = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** `_log_large_format_failure` */
function logLargeFormatFailure(
  { sessionId, failureKind, errorType, errorMessage, tileLabel = null, artifactRole = null, path = null }: {
    sessionId: string; failureKind: string; errorType: string; errorMessage: string; tileLabel?: string | null;
    artifactRole?: string | null; path?: string | null;
  },
): void {
  const fields: Record<string, unknown> = {
    session_id: sessionId, failure_kind: failureKind, error_type: errorType, error_message: errorMessage,
  };
  if (tileLabel) fields.tile_label = tileLabel;
  if (artifactRole) fields.artifact_role = artifactRole;
  if (path) fields.path = path;
  safeLog("error", "converter_large_format_failed", fields);
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : typeof error);
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ---------------------------------------------------------------- resolution helpers

/** `_resolve_large_format_dimensions` */
export function resolveLargeFormatDimensions(
  cache: Cache, request: { target_width_mm: number | null }, targetHeightMm: number | null,
): [number, number] {
  const ratioW = pyBool(cache.target_w) ? pyFloatValue(cache.target_w) : 0.0;
  const ratioH = pyBool(cache.target_h) ? pyFloatValue(cache.target_h) : 0.0;
  if (!Number.isFinite(ratioW) || !Number.isFinite(ratioH) || ratioW <= 0 || ratioH <= 0) {
    throw previewSessionExpired("Preview cache is missing valid aspect ratio data.");
  }
  const aspectRatio = ratioW / ratioH;
  let requestedWidth = request.target_width_mm;
  let requestedHeight = targetHeightMm;
  if (requestedWidth === null && requestedHeight === null) {
    throw new HTTPException(422, "Large-format generation requires width or height. Provide at least one dimension.");
  }
  if (requestedWidth === null) {
    requestedWidth = pyRound(requestedHeight! * aspectRatio, 4);
  } else if (requestedHeight === null) {
    requestedHeight = pyRound(requestedWidth / aspectRatio, 4);
  } else {
    const expectedHeight = requestedWidth / aspectRatio;
    if (Math.abs(requestedHeight - expectedHeight) > 1.0) {
      throw new HTTPException(422, "Provided width and height do not match the preview aspect ratio.");
    }
  }
  const resolved: [string, number][] = [["width", requestedWidth!], ["height", requestedHeight!]];
  for (const [name, value] of resolved) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new HTTPException(422, `Large-format ${name} must be finite and positive.`);
    }
  }
  return [requestedWidth!, requestedHeight!];
}

/** `_resolve_relief_global_max_height` */
export function resolveReliefGlobalMaxHeight(sessionData: SessionData, request: LargeFormatRequest): number | null {
  let reliefGlobalMaxHeight: number | null = null;
  if (request.enable_relief) {
    const heightMode = request.height_mode || "color";
    if (heightMode === "color" && pyBool(request.color_height_map)) {
      reliefGlobalMaxHeight = Math.max(...Object.values(request.color_height_map as Record<string, number>));
    } else if (heightMode === "heightmap") {
      if ((sessionData.heightmap_grayscale ?? null) !== null) {
        const hmMaxCfg = request.heightmap_max_height ? request.heightmap_max_height : 5.0;
        reliefGlobalMaxHeight = pyFloatValue(hmMaxCfg);
      }
    }
  }
  return reliefGlobalMaxHeight;
}

/** `_resolve_large_format_shared_params` */
export function resolveLargeFormatSharedParams(
  sessionData: SessionData,
  request: LargeFormatRequest,
  reliefGlobalMaxHeight: number | null,
  {
    dynamicMaterialSettings = DEFAULT_DYNAMIC_SETTINGS, recipeOverrides = null, recipeOverrideMasksPath = null,
    matchedRgbPath = null, maskSolidPath = null, materialMatrixPath = null, quantizedImagePath = null,
    cachedAnalysisIsFinal = false, finalMaterialMatrixIsAuthoritative = false,
    finalMaterialMatrixAuthorityMaskPath = null,
  }: {
    dynamicMaterialSettings?: DynamicSettings; recipeOverrides?: RecipeOverride[] | null;
    recipeOverrideMasksPath?: string | null; matchedRgbPath?: string | null; maskSolidPath?: string | null;
    materialMatrixPath?: string | null; quantizedImagePath?: string | null; cachedAnalysisIsFinal?: boolean;
    finalMaterialMatrixIsAuthoritative?: boolean; finalMaterialMatrixAuthorityMaskPath?: string | null;
  } = {},
): Record<string, unknown> {
  let replacementRegions: unknown = pyBool(sessionData.replacement_regions) ? sessionData.replacement_regions : null;
  if (request.replacement_regions !== null) {
    replacementRegions = request.replacement_regions.map(withoutNulls);
  }
  if (cachedAnalysisIsFinal) replacementRegions = null;
  let freeColorSet: unknown = pyBool(sessionData.free_color_set) ? sessionData.free_color_set : null;
  if (request.free_color_set !== null) freeColorSet = request.free_color_set;

  const params: Record<string, unknown> = {
    ...buildGenerationWorkerParams(request),
    modeling_mode: request.modeling_mode,
    replacement_regions: replacementRegions,
    recipe_overrides: recipeOverrides !== null ? recipeOverrides.map(serializeRecipeOverrideForWorker) : null,
    recipe_override_masks_path: recipeOverrideMasksPath,
    height_mode: request.height_mode || "color",
    free_color_set: freeColorSet,
    matched_rgb_path: matchedRgbPath,
    mask_solid_path: maskSolidPath,
    material_matrix_path: materialMatrixPath,
    quantized_image_path: quantizedImagePath,
    final_material_matrix_is_authoritative: finalMaterialMatrixIsAuthoritative,
    final_material_matrix_authority_mask_path: finalMaterialMatrixAuthorityMaskPath,
    relief_global_max_height: reliefGlobalMaxHeight,
    material_dynamic_layer_count_enabled: dynamicMaterialSettings[0],
    material_min_layer_count: dynamicMaterialSettings[1],
    material_max_layer_count: dynamicMaterialSettings[2],
    material_delta_e00_tolerance: dynamicMaterialSettings[3],
  };
  if (pyStr(sessionData.material_source || "lut") === "material_archive") {
    params.materials_dir = sessionData.project_materials_dir ?? null;
    params.material_source = "material_archive";
    params.material_backing_material_dir_name = sessionData.material_backing_material_dir_name ?? null;
    params.selected_materials = sessionData.selected_materials || [];
    params.material_layer_count = sessionData.material_layer_count ?? null;
    params.material_layer_height_mm = sessionData.material_layer_height_mm ?? null;
    params.material_grid_resolution = sessionData.material_grid_resolution ?? null;
    params.material_backing_material_index = resolveSessionMaterialBackingIndex(sessionData, request);
  }
  return params;
}

/** `_resolve_large_format_source_basename` */
export function resolveLargeFormatSourceBasename(sessionData: SessionData, imagePath: string): string {
  const sourceBasename = normalizeLargeFormatSourceBasename(sessionData.source_basename ?? null);
  if (sourceBasename) return sourceBasename;
  return normalizeLargeFormatSourceBasename(splitextStem(imagePath));
}

/** The span of one tile on an axis, in mm and in pixels of the source image. */
export type RasterTileSpan = readonly [startMm: number, endMm: number, startPx: number, endPx: number];

/**
 * `_raster_tile_axis`: physical spans and disjoint pixel intervals of the tiles. A tile without a pixel joins the next
 * one. With 0 pixels (each tile is rendered on its own) the intervals are empty.
 */
export function rasterTileAxis(totalMm: number, tileMm: number, pixels: number): RasterTileSpan[] {
  const count = resolveLargeFormatAxisCount(totalMm, tileMm);
  const tiles: RasterTileSpan[] = [];
  let startMm = 0.0;
  let startPx = 0;
  for (let index = 0; index < count; index += 1) {
    let endMm = Math.min((index + 1) * tileMm, totalMm);
    let endPx = pyRoundInt((endMm / totalMm) * pixels);
    if (pixels && endPx === startPx) continue;
    if (index + 1 === count || (pixels && endPx === pixels)) {
      endMm = totalMm;
      endPx = pixels;
    }
    tiles.push([startMm, endMm, startPx, endPx]);
    startMm = endMm;
    startPx = endPx;
    if (endMm === totalMm) break;
  }
  return tiles;
}

/** `_cache_axis_boundaries`: the tile boundaries on the grid of the preview cache. */
export function cacheAxisBoundaries(tiles: readonly RasterTileSpan[], totalMm: number, pixels: number): number[] {
  const boundaries = [0, ...tiles.map(([, end]) => pyRoundInt((end / totalMm) * pixels))];
  for (let index = 1; index < boundaries.length; index += 1) {
    if (boundaries[index]! <= boundaries[index - 1]!) {
      throw previewSessionExpired(LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL);
    }
  }
  return boundaries;
}

// ---------------------------------------------------------------- native SVG

interface GenerateCommon {
  lutPath: string;
  sourceBasename: string;
  recipeOverrides: RecipeOverride[] | null;
  recipeOverrideMasksPath: string | null;
  materialMatrixPath: string | null;
  matchedRgbPath?: string | null;
  maskSolidPath?: string | null;
  totalWidthMm: number;
  totalHeightMm: number;
  tileWidthMm: number;
  tileHeightMm: number;
  request: LargeFormatRequest;
  sessionData: SessionData;
  projectRevision: Blob | null;
  sid: string;
  store: SessionStore;
  registry: FileRegistry;
  signal: AbortSignal;
  dynamicMaterialSettings?: DynamicSettings;
  warnings?: string[] | null;
}

/** Embed the project revision and register the ZIP; on failure, the ZIP is removed (as Python's callers do). */
async function registerZip(
  zipPath: string, projectRevision: Blob | null, registry: FileRegistry, sid: string,
): Promise<string> {
  let path = zipPath;
  let registered = false;
  try {
    try {
      path = await embedProjectRevision(path, projectRevision);
      const downloadId = await registry.registerPath(crypto.randomUUID(), path, mkstempName(".zip"), {
        ttlSeconds: BATCH_DOWNLOAD_TTL_SECONDS,
      });
      registered = true;
      return downloadId;
    } catch (error) {
      if (!isRouterHandledError(error)) throw error;
      logLargeFormatFailure({
        sessionId: sid, failureKind: "zip_registration", errorType: errorName(error), errorMessage: errorMessage(error),
        artifactRole: "download_zip", path,
      });
      throw withCause(toHttpException(error, "large_format"), error);
    }
  } finally {
    if (!registered) await removeTempPath(path);
  }
}

/** `_generate_large_format_svg_native` */
async function generateLargeFormatSvgNative(
  { imagePath, baseChannelIdx = 0, ...common }: GenerateCommon & { imagePath: string; baseChannelIdx?: number },
): Promise<LargeFormatResult> {
  const {
    lutPath, sourceBasename, recipeOverrides, recipeOverrideMasksPath, materialMatrixPath, matchedRgbPath = null,
    maskSolidPath = null, totalWidthMm, totalHeightMm, tileWidthMm, tileHeightMm, request, sessionData, projectRevision, sid,
    registry, signal, dynamicMaterialSettings = DEFAULT_DYNAMIC_SETTINGS, warnings = null,
  } = common;
  const sharedParams = resolveLargeFormatSharedParams(
    sessionData, request, resolveReliefGlobalMaxHeight(sessionData, request), {
      dynamicMaterialSettings, recipeOverrides, recipeOverrideMasksPath, matchedRgbPath, maskSolidPath,
      materialMatrixPath,
      cachedAnalysisIsFinal: matchedRgbPath !== null && maskSolidPath !== null && materialMatrixPath !== null,
    },
  );
  sharedParams.base_channel_idx = pyIntNumber(baseChannelIdx);
  let nativeHeightmapPath: string | null = null;
  if (request.enable_relief && (request.height_mode || "color") === "heightmap") {
    const heightmapGrayscale = sessionData.heightmap_grayscale ?? null;
    if (heightmapGrayscale === null) {
      throw new HTTPException(422, "Heightmap is required when heightmap relief is enabled.");
    }
    nativeHeightmapPath = await writeFile(await imageToPngBytes(heightmapGrayscale), ".png");
    sharedParams.heightmap_path = nativeHeightmapPath;
  }
  let result: LargeFormatSvgNativeResult;
  try {
    try {
      result = await workerPool.submit("converter.large_format_svg_native", {
        image_path: imagePath,
        lut_path: lutPath,
        params: {
          ...sharedParams,
          tile_name_prefix: sourceBasename,
          total_width_mm: totalWidthMm,
          total_height_mm: totalHeightMm,
          tile_width_mm: tileWidthMm,
          tile_height_mm: tileHeightMm,
        },
      }, { signal });
    } finally {
      await removeTempPath(nativeHeightmapPath);
    }
  } catch (error) {
    if (isExportInputError(error)) throw toHttpException(error, "large-format 3MF inputs");
    if (error instanceof CachedPreviewAnalysisError) {
      logLargeFormatFailure({
        sessionId: sid, failureKind: "cached_analysis", errorType: errorName(error), errorMessage: errorMessage(error),
      });
      throw previewSessionExpired(LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL);
    }
    if (error instanceof DynamicMaterialCandidateError || error instanceof DynamicMaterialSolverError) {
      handleCoreError(error, "large-format SVG generation");
    }
    if (error instanceof BrokenProcessPool) {
      logLargeFormatFailure({
        sessionId: sid, failureKind: "svg_native_worker_pool_broken", errorType: errorName(error),
        errorMessage: errorMessage(error),
      });
      throw withCause(toHttpException(error, "large_format"), error);
    }
    if (isRouterHandledError(error)) {
      logLargeFormatFailure({
        sessionId: sid, failureKind: "svg_native_worker", errorType: errorName(error), errorMessage: errorMessage(error),
      });
      throw withCause(internalProcessingError("large_format"), error);
    }
    throw error;
  }
  const downloadId = await registerZip(result.zip_path, projectRevision, registry, sid);
  return {
    status: "ok",
    message: `Generated ${result.tile_count}/${result.grid_cols * result.grid_rows} tiles ` +
      `(${result.grid_cols}×${result.grid_rows})`,
    download_url: `/api/files/${downloadId}`,
    tile_count: result.tile_count,
    grid_cols: result.grid_cols,
    grid_rows: result.grid_rows,
    warnings: [...(warnings || []), ...(result.warnings ?? [])],
  };
}

// ---------------------------------------------------------------- raster

/** `f"{value:.12g}"` */
const g12 = (value: number): string => formatGeneral(value, 12);

export interface SvgFallbackWindow {
  svgPath: string;
  totalWidthMm: number;
  totalHeightMm: number;
  x0Mm: number;
  y0Mm: number;
  x1Mm: number;
  y1Mm: number;
  pixelsPerMm: number;
}

/**
 * `_rasterize_svg_fallback_window`: render a window of the SVG canvas without cropping it to its content. The original
 * document stays a nested viewport (keeping its viewBox and percentage layout); the outer viewport only clips the
 * output window. With `maxTotalPixels`, a larger window throws SvgRasterBudgetError.
 */
export async function rasterizeSvgFallbackWindow(
  { svgPath, totalWidthMm, totalHeightMm, x0Mm, y0Mm, x1Mm, y1Mm, pixelsPerMm }: SvgFallbackWindow,
  { maxTotalPixels = null }: { maxTotalPixels?: number | null } = {},
): Promise<ImageArray> {
  await initElementTree();
  const sourceRoot = parseElementTree(await readFileBytes(svgPath));

  let viewportWidth = parseSvgLengthToPx(sourceRoot.attrib.get("width"));
  let viewportHeight = parseSvgLengthToPx(sourceRoot.attrib.get("height"));
  let rawViewBox = sourceRoot.attrib.get("viewBox") || sourceRoot.attrib.get("viewbox");
  if (!rawViewBox) {
    if (viewportWidth === null || viewportHeight === null) {
      throw new ValueError("SVG fallback requires a viewBox or finite canvas dimensions");
    }
    rawViewBox = `0 0 ${formatGeneral(viewportWidth)} ${formatGeneral(viewportHeight)}`;
  }
  let viewBox: number[];
  try {
    viewBox = pySplit(rawViewBox.replaceAll(",", " ")).map((part) => pyFloatValue(part));
  } catch (error) {
    if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    viewBox = [];
  }
  if (viewBox.length !== 4 || viewBox[2]! <= 0 || viewBox[3]! <= 0) {
    throw new ValueError("SVG fallback viewBox must contain positive dimensions");
  }
  const [viewX, viewY, viewW, viewH] = viewBox as [number, number, number, number];
  viewportWidth = viewportWidth || viewW;
  viewportHeight = viewportHeight || viewH;
  const scaleX = viewportWidth / totalWidthMm;
  const scaleY = viewportHeight / totalHeightMm;
  const tileViewBox = [
    x0Mm * scaleX, y0Mm * scaleY, Math.max((x1Mm - x0Mm) * scaleX, 1e-9), Math.max((y1Mm - y0Mm) * scaleY, 1e-9),
  ];

  // Keep the original document as a nested viewport: changing the original root's viewBox would make percentage
  // geometry resolve against the tile.
  const nestedRoot = new Element(sourceRoot.tag, sourceRoot.attrib);
  nestedRoot.attrib.set("x", "0");
  nestedRoot.attrib.set("y", "0");
  nestedRoot.attrib.set("width", g12(viewportWidth));
  nestedRoot.attrib.set("height", g12(viewportHeight));
  nestedRoot.attrib.set("viewBox", [viewX, viewY, viewW, viewH].map(g12).join(" "));
  nestedRoot.attrib.delete("viewbox");
  for (const child of [...sourceRoot]) nestedRoot.append(child);

  registerNamespace("", "http://www.w3.org/2000/svg");
  const outerRoot = new Element(sourceRoot.tag, new Map([
    ["width", `${g12(Math.max(x1Mm - x0Mm, 1e-9))}mm`],
    ["height", `${g12(Math.max(y1Mm - y0Mm, 1e-9))}mm`],
    ["viewBox", tileViewBox.map(g12).join(" ")],
    ["overflow", "hidden"],
  ]));
  outerRoot.append(nestedRoot);

  const tileSvgPath = await writeFile(writeElementTree(outerRoot, 3), ".svg");
  try {
    return await rasterizeSvg(tileSvgPath, Math.max(x1Mm - x0Mm, 1e-9), pixelsPerMm, {
      cropToContent: false, antiAlias: false, _minQualityPx: 1, _cacheResult: false,
      _maxTotalPixels: maxTotalPixels, _strictTargetBudget: maxTotalPixels !== null,
    });
  } finally {
    await removeTempPath(tileSvgPath);
  }
}

/** `_rasterize_svg_fallback_tile`: one tile as a PNG file, without allocating the full canvas. */
export async function rasterizeSvgFallbackTile(window: SvgFallbackWindow): Promise<string> {
  await initImageCodec();
  return writeFile(encodePng(Image.fromArray(await rasterizeSvgFallbackWindow(window))), ".png");
}

/** The printable pixels of an RGBA image. */
function printableMask({ data, width, height }: ImageArray): RasterMask {
  const mask = new Uint8Array(width * height);
  for (let pixel = 0; pixel < mask.length; pixel += 1) mask[pixel] = data[4 * pixel + 3]! >= MIN_PRINTABLE_ALPHA ? 1 : 0;
  return { data: mask, height, width };
}

const maskArray = ({ data, height, width }: RasterMask): NpyArray =>
  ({ dtype: "bool", shape: [height, width], data }) as NpyArray;

/** A boolean array as a mask of 0 and 1. */
const rasterMaskOf = (array: NpyArray): RasterMask =>
  ({ data: asBoolMask(array), height: array.shape[0]!, width: array.shape[1]! });

/** The full SVG fallback canvas, on which the enclosed background is found. */
async function rasterizeSvgTopology(window: SvgFallbackWindow): Promise<ImageArray> {
  try {
    return await rasterizeSvgFallbackWindow(window, { maxTotalPixels: MAX_SVG_FALLBACK_TOPOLOGY_PIXELS });
  } catch (error) {
    if (!(error instanceof SvgRasterBudgetError)) throw error;
    throw withCause(new HTTPException(422, {
      code: "svg_fallback_outline_canvas_too_large",
      message: "SVG 位图回退的整幅画布过大，无法保留描边拓扑。" +
        "请降低 SVG 像素密度或关闭内外描边。 / " +
        "The full SVG fallback canvas is too large to preserve outline topology. " +
        "Lower the SVG pixel density or disable outlines.",
      recoverable: true,
    }), error);
  }
}

/** `_generate_large_format_raster` */
async function generateLargeFormatRaster(
  {
    imagePath, svgFallbackPath = null, quantizedImagePath = null, finalMaterialMatrixIsAuthoritative = false,
    logTileFailures = true, ...common
  }: GenerateCommon & {
    imagePath: string | null; svgFallbackPath?: string | null; quantizedImagePath?: string | null;
    finalMaterialMatrixIsAuthoritative?: boolean; logTileFailures?: boolean;
  },
): Promise<LargeFormatResult> {
  const {
    lutPath, sourceBasename, recipeOverrides, recipeOverrideMasksPath, materialMatrixPath, matchedRgbPath = null,
    maskSolidPath = null, totalWidthMm, totalHeightMm, tileWidthMm, tileHeightMm, request, sessionData, projectRevision, sid,
    registry, signal, dynamicMaterialSettings = DEFAULT_DYNAMIC_SETTINGS, warnings = null,
  } = common;
  await initImageCodec();
  let fullImg: Image | null = null;
  let pxW = 0;
  let pxH = 0;
  if (imagePath !== null) {
    if (imagePath.toLowerCase().endsWith(".svg")) {
      // Match the transparency-cropped canvas used by the raster preview.
      let density = SVG_PIXELS_PER_MM_DEFAULT;
      if (request.modeling_mode === ModelingMode.HIGH_FIDELITY) density = normalizeSvgPixelsPerMm(request.svg_pixels_per_mm);
      if (request.enable_cloisonne) {
        try {
          fullImg = Image.fromArray(await rasterizeCloisonneSvg(imagePath, totalWidthMm, density));
        } catch (error) {
          if (error instanceof CoreValidationError) throw toHttpException(error, "large-format SVG");
          throw error;
        }
      } else {
        fullImg = Image.fromArray(await rasterizeSvg(imagePath, totalWidthMm, density, {
          antiAlias: false, _cacheResult: false,
        }));
      }
    } else {
      fullImg = (await openImageAsync(await readFileBytes(imagePath))).copy();
    }
    [pxW, pxH] = fullImg.size;
  } else if (svgFallbackPath === null) {
    throw new ValueError("Large-format raster generation requires an image or SVG source");
  }

  const successfulPaths: [string, string][] = [];
  const tileWarnings: string[] = [];
  const routeLocalCleanupPaths = new Set<string>();
  const cleanupPaths = new Set<string>();
  const errors: string[] = [];
  const failedTiles: string[] = [];
  let zipPath: string | null = null;
  let zipReady = false;
  let fullMatchedRgb: NpyArray | null = null;
  let fullMaskSolid: NpyArray | null = null;
  let fullMaterialMatrix: NpyArray | null = null;
  let fullQuantizedImage: NpyArray | null = null;
  let fullAuthoritativeMaterialMask: Uint8Array | null = null;
  let spatialTargetW = 0;
  let spatialTargetH = 0;
  const cachedAnalysisRequested = matchedRgbPath !== null || maskSolidPath !== null || quantizedImagePath !== null;
  const dynamicCachedAnalysisRequested = cachedAnalysisRequested && dynamicMaterialSettings[0];
  if (cachedAnalysisRequested && !(matchedRgbPath !== null && maskSolidPath !== null && materialMatrixPath !== null)) {
    throw previewSessionExpired(LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL);
  }
  if (dynamicCachedAnalysisRequested && quantizedImagePath === null) {
    throw previewSessionExpired(LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL);
  }

  if (materialMatrixPath !== null) {
    // np.load(path, allow_pickle=False): an .npz gives an NpzFile, which the checks below reject.
    const load = async (path: string) => npLoad(await readFileBytes(path));
    let loadedMatchedRgb: NpyArray | NpzFile | null = null;
    let loadedMaskSolid: NpyArray | NpzFile | null = null;
    let loadedQuantized: NpyArray | NpzFile | null = null;
    let loadedMaterial: NpyArray | NpzFile | null = null;
    let loadingRole = "material_matrix";
    let loadingPath = materialMatrixPath;
    try {
      if (cachedAnalysisRequested) {
        loadingRole = "matched_rgb";
        loadingPath = matchedRgbPath!;
        loadedMatchedRgb = await load(matchedRgbPath!);
        loadingRole = "mask_solid";
        loadingPath = maskSolidPath!;
        loadedMaskSolid = await load(maskSolidPath!);
        if (dynamicCachedAnalysisRequested) {
          loadingRole = "quantized_image";
          loadingPath = quantizedImagePath!;
          loadedQuantized = await load(quantizedImagePath!);
        }
      }
      loadingRole = "material_matrix";
      loadingPath = materialMatrixPath;
      loadedMaterial = await load(materialMatrixPath);
    } catch (error) {
      if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError)) throw error;
      logLargeFormatFailure({
        sessionId: sid, failureKind: cachedAnalysisRequested ? "cached_analysis" : "recipe_override_matrix",
        errorType: errorName(error), errorMessage: errorMessage(error), artifactRole: loadingRole, path: loadingPath,
      });
      throw previewSessionExpired(
        cachedAnalysisRequested ? LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL : LARGE_FORMAT_RECIPE_OVERRIDE_LOAD_FAILED_DETAIL,
      );
    }
    const array = (value: NpyArray | NpzFile | null): NpyArray | null =>
      value !== null && !(value instanceof NpzFile) ? value : null;
    const matchedRgb = array(loadedMatchedRgb);
    const maskSolid = array(loadedMaskSolid);
    const material = array(loadedMaterial);
    const quantized = array(loadedQuantized);

    if (cachedAnalysisRequested) {
      const cachedAnalysisValid =
        matchedRgb !== null && matchedRgb.shape.length === 3 && matchedRgb.shape[2] === 3 && matchedRgb.dtype === "uint8" &&
        maskSolid !== null && maskSolid.shape.length === 2 && maskSolid.dtype === "bool" &&
        material !== null && material.shape.length === 3 && material.shape[2]! > 0 && INTEGER_DTYPES.has(material.dtype) &&
        sameShape(matchedRgb.shape.slice(0, 2), maskSolid.shape) &&
        sameShape(material.shape.slice(0, 2), maskSolid.shape) &&
        (!dynamicCachedAnalysisRequested || (
          quantized !== null && quantized.shape.length === 3 && quantized.shape[2] === 3 && quantized.dtype === "uint8" &&
          sameShape(quantized.shape.slice(0, 2), maskSolid.shape)
        )) &&
        (!dynamicCachedAnalysisRequested || (
          material.dtype === "int32" && material.shape[2] === dynamicMaterialSettings[2]
        ));
      if (!cachedAnalysisValid) throw previewSessionExpired(LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL);
    } else if (material === null || material.shape.length !== 3) {
      throw previewSessionExpired("Large-format recipe override matrix must be 3-dimensional");
    }
    fullMatchedRgb = matchedRgb;
    fullMaskSolid = maskSolid;
    fullMaterialMatrix = material;
    fullQuantizedImage = quantized;
    [spatialTargetH, spatialTargetW] = fullMaterialMatrix!.shape as [number, number];
  }

  // The final material matrix already contains every recipe override, but a recipe-only artifact does not
  // necessarily contain imported global colour mappings outside those regions. Merge the original masks into one
  // authority mask; each tile worker restores only those recipe pixels after applying global/scoped mappings.
  if (pyBool(recipeOverrides) && recipeOverrideMasksPath !== null) {
    try {
      const loadedMasks = loadRecipeOverrideMasks(await readFileBytes(recipeOverrideMasksPath));
      if (cachedAnalysisRequested) {
        // A complete cached trio owns the whole matrix: the masks are only read as a corruption check.
        for (const mask of loadedMasks.values()) asBoolMask(mask);
      } else {
        if (loadedMasks.size === 0) throw new ValueError("Recipe override masks must be a non-empty mapping");
        if (fullMaterialMatrix === null) throw new ValueError("Recipe override material matrix is missing");
        const shape = fullMaterialMatrix.shape.slice(0, 2);
        fullAuthoritativeMaterialMask = new Uint8Array(shape[0]! * shape[1]!);
        for (const mask of loadedMasks.values()) {
          if (!sameShape(mask.shape, shape)) throw new ValueError("Recipe override mask shape does not match material matrix");
          const bits = asBoolMask(mask);
          for (let i = 0; i < bits.length; i += 1) fullAuthoritativeMaterialMask[i]! |= bits[i]!;
        }
      }
    } catch (error) {
      if (!(
        error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
        error instanceof BadZipFile || error instanceof EOFError
      )) throw error;
      logLargeFormatFailure({
        sessionId: sid, failureKind: "recipe_override_masks", errorType: errorName(error),
        errorMessage: errorMessage(error), artifactRole: "recipe_override_masks", path: recipeOverrideMasksPath,
      });
      throw previewSessionExpired(LARGE_FORMAT_RECIPE_OVERRIDE_LOAD_FAILED_DETAIL);
    }
  }

  const sharedParams = resolveLargeFormatSharedParams(
    sessionData, request, resolveReliefGlobalMaxHeight(sessionData, request), {
      dynamicMaterialSettings, recipeOverrides, recipeOverrideMasksPath: null, matchedRgbPath: null,
      maskSolidPath: null, materialMatrixPath: null, quantizedImagePath: null,
      cachedAnalysisIsFinal: cachedAnalysisRequested,
      finalMaterialMatrixIsAuthoritative: finalMaterialMatrixIsAuthoritative || cachedAnalysisRequested,
      finalMaterialMatrixAuthorityMaskPath: null,
    },
  );
  sharedParams.reuse_preview_analysis = false;
  if (request.enable_cloisonne) {
    // Keep a named floor on every tile, including flat palette enamel.
    if (!request.separate_backing) sharedParams.outline_through_backing = true;
    sharedParams.separate_backing = true;
  }
  if (
    (request.enable_cloisonne || svgFallbackPath !== null || (imagePath !== null && imagePath.toLowerCase().endsWith(".png"))) &&
    sharedParams.modeling_mode === ModelingMode.VECTOR
  ) {
    sharedParams.modeling_mode = ModelingMode.HIGH_FIDELITY;
  }
  const [outerWidth, innerWidth] = outlineWidths(sharedParams);
  // Outlines of equal width need only the neighbours of a tile, not the enclosed background of the whole image.
  const useSvgOutlineHalos = svgFallbackPath !== null && outerWidth > 0 && outerWidth === innerWidth;
  const customWireParams = await sessionWireMapParams(request, sessionData);
  const svgWindow = {
    svgPath: svgFallbackPath ?? "", totalWidthMm, totalHeightMm,
    pixelsPerMm: pyFloatValue(request.svg_pixels_per_mm ?? SVG_PIXELS_PER_MM_DEFAULT),
  };
  const hmGray: NpyArray | null =
    request.enable_relief && (request.height_mode || "color") === "heightmap"
      ? (sessionData.heightmap_grayscale ?? null) : null;

  const savedNpy = async (array: NpyArray): Promise<string> => {
    const path = await writeFile(saveNpy(array), ".npy");
    routeLocalCleanupPaths.add(path);
    return path;
  };
  try {
    let topologyImage: Image | null = null;
    let frameSource: string | null = null;
    let holesPath: string | null = null;
    let frameSchedule: FrameSchedule | null = null;
    if (outerWidth || innerWidth) {
      const cache: Cache = isDict(sessionData.preview_cache) ? sessionData.preview_cache : {};
      frameSchedule = await tiledFrameSchedule(cache, request, hmGray as NdArray | null, resolveLayerHeightMm(sharedParams));
      let frameMask: RasterMask | null = null;
      if (svgFallbackPath !== null) {
        if (!useSvgOutlineHalos) {
          // The tiles and the enclosed background must come from the same pixels.
          const rgba = await rasterizeSvgTopology({ ...svgWindow, x0Mm: 0.0, y0Mm: 0.0, x1Mm: totalWidthMm, y1Mm: totalHeightMm });
          frameMask = printableMask(rgba);
          topologyImage = Image.fromArray(rgba);
          [pxW, pxH] = topologyImage.size;
        }
      } else {
        frameSource = maskSolidPath ??
          (isPreviewCacheArtifactRef(cache) ? getPreviewCacheFieldPath(cache, "mask_solid") : null);
        if (frameSource !== null) {
          if (outerWidth !== innerWidth) {
            const loaded = npLoad(await readFileBytes(frameSource));
            if (loaded instanceof NpzFile) throw previewSessionExpired(LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL);
            frameMask = rasterMaskOf(loaded);
          }
        } else if (isNdArray(cache.mask_solid)) {
          frameMask = rasterMaskOf(cache.mask_solid as NpyArray);
        } else {
          frameMask = printableMask((fullImg!.mode === "RGBA" ? fullImg! : fullImg!.convert("RGBA")).toUint8Array());
        }
      }
      if (frameMask !== null) {
        frameSource ??= await savedNpy(maskArray(frameMask));
        if (outerWidth !== innerWidth) {
          holesPath = await savedNpy(maskArray({ ...frameMask, data: rasterOutlineHoles(frameMask) }));
        }
      }
    }
    const xTiles = rasterTileAxis(totalWidthMm, tileWidthMm, pxW);
    const yTiles = rasterTileAxis(totalHeightMm, tileHeightMm, pxH);
    const [cols, rows] = [xTiles.length, yTiles.length];
    let cacheXBoundaries: number[] = [];
    let cacheYBoundaries: number[] = [];
    if (fullMaterialMatrix !== null) {
      cacheXBoundaries = cacheAxisBoundaries(xTiles, totalWidthMm, spatialTargetW);
      cacheYBoundaries = cacheAxisBoundaries(yTiles, totalHeightMm, spatialTargetH);
    }

    // `pool.submit(...)` is a coroutine in Python: a tile is queued only when it is awaited, so tiles run one
    // after another and `_discard_pending_awaitables` closes the ones never started. Each entry starts its task.
    const futures: (() => Promise<ModelWorkerResult>)[] = [];
    const tileLabels: string[] = [];
    const tileIds: string[] = [];
    {
      for (const [r, [y0Mm, y1Mm, sourcePxY0, sourcePxY1]] of yTiles.entries()) {
        for (const [c, [x0Mm, x1Mm, sourcePxX0, sourcePxX1]] of xTiles.entries()) {
          let tilePath: string;
          const sourceImg = topologyImage ?? fullImg;
          if (sourceImg !== null) {
            const tileImg = sourceImg.crop([sourcePxX0, sourcePxY0, sourcePxX1, sourcePxY1]);
            tilePath = await writeFile(encodePng(tileImg), ".png");
          } else {
            tilePath = await rasterizeSvgFallbackTile({ ...svgWindow, x0Mm, y0Mm, x1Mm, y1Mm });
          }
          routeLocalCleanupPaths.add(tilePath);

          const tileParams: Record<string, unknown> = {
            ...sharedParams, target_width_mm: x1Mm - x0Mm, target_height_mm: y1Mm - y0Mm,
          };
          const bounds: [number, number, number, number] = [
            x0Mm / totalWidthMm, y0Mm / totalHeightMm, x1Mm / totalWidthMm, y1Mm / totalHeightMm,
          ];
          if (frameSource !== null || useSvgOutlineHalos) {
            let framePath = frameSource;
            let frameBounds = bounds;
            if (useSvgOutlineHalos) {
              const margin = outerWidth + 1;
              const [left, top] = [Math.max(0.0, x0Mm - margin), Math.max(0.0, y0Mm - margin)];
              const right = Math.min(totalWidthMm, x1Mm + margin);
              const bottom = Math.min(totalHeightMm, y1Mm + margin);
              framePath = await savedNpy(maskArray(printableMask(await rasterizeSvgFallbackWindow({
                ...svgWindow, x0Mm: left, y0Mm: top, x1Mm: right, y1Mm: bottom,
              }))));
              frameBounds = [
                (x0Mm - left) / (right - left), (y0Mm - top) / (bottom - top),
                (x1Mm - left) / (right - left), (y1Mm - top) / (bottom - top),
              ];
            }
            tileParams.frame_crop = {
              path: framePath!,
              holes_path: holesPath,
              bounds: frameBounds,
              label: `R${r + 1}C${c + 1}`,
              schedule: frameSchedule,
              exterior: [c === 0, r === 0, c + 1 === cols, r + 1 === rows],
              ...(topologyImage !== null
                ? { pixel_bounds: [sourcePxX0, sourcePxY0, sourcePxX1, sourcePxY1] as const } : {}),
            } satisfies FrameCrop;
          }
          if (customWireParams.cloisonne_wire_map_path !== undefined) {
            Object.assign(tileParams, customWireParams, { cloisonne_tiled_export: true, cloisonne_wire_map_box: bounds });
          }
          if (hmGray !== null) {
            const [hmHeight, hmWidth] = hmGray.shape as [number, number];
            // A tile always has at least one pixel of the height map.
            const interval = (startMm: number, endMm: number, totalMm: number, pixels: number): [number, number] => {
              const start = Math.max(0, Math.min(pixels - 1, pyRoundInt((startMm * pixels) / totalMm)));
              return [start, Math.max(start + 1, Math.min(pixels, pyRoundInt((endMm * pixels) / totalMm)))];
            };
            const [hmX0, hmX1] = interval(x0Mm, x1Mm, totalWidthMm, hmWidth);
            const [hmY0, hmY1] = interval(y0Mm, y1Mm, totalHeightMm, hmHeight);
            const hmTilePath = await writeFile(await imageToPngBytes(sliceRows(hmGray, hmY0, hmY1, hmX0, hmX1)), ".png");
            routeLocalCleanupPaths.add(hmTilePath);
            tileParams.heightmap_path = hmTilePath;
          }
          if (fullMaterialMatrix !== null) {
            const [spatialX0, spatialX1] = [cacheXBoundaries[c]!, cacheXBoundaries[c + 1]!];
            const [spatialY0, spatialY1] = [cacheYBoundaries[r]!, cacheYBoundaries[r + 1]!];
            const crop = <T extends NpyArray>(array: T) => sliceRows(array, spatialY0, spatialY1, spatialX0, spatialX1);
            tileParams.material_matrix_path = await savedNpy(crop(fullMaterialMatrix));
            tileParams.recipe_override_masks_path = null;
            if (finalMaterialMatrixIsAuthoritative && !cachedAnalysisRequested && fullAuthoritativeMaterialMask !== null) {
              tileParams.final_material_matrix_authority_mask_path = await savedNpy(crop(maskArray({
                data: fullAuthoritativeMaterialMask, height: spatialTargetH, width: spatialTargetW,
              })));
            }
            if (fullMatchedRgb !== null && fullMaskSolid !== null) {
              tileParams.matched_rgb_path = await savedNpy(crop(fullMatchedRgb));
              tileParams.mask_solid_path = await savedNpy(crop(fullMaskSolid));
              if (fullQuantizedImage !== null) tileParams.quantized_image_path = await savedNpy(crop(fullQuantizedImage));
              tileParams.reuse_preview_analysis = true;
            }
          }

          const tileId = `R${r + 1}C${c + 1}`;
          tileLabels.push(formatLargeFormatTileLabel({ sourceBasename, tileLabel: tileId }));
          tileIds.push(tileId);
          const payload = { image_path: tilePath, lut_path: lutPath, params: tileParams };
          futures.push(() => workerPool.submit("converter.model", payload, { signal }));
        }
      }
    }

    for (let futureIndex = 0; futureIndex < futures.length; futureIndex += 1) {
      const label = tileLabels[futureIndex]!;
      try {
        const result = await futures[futureIndex]!();
        const glbPath = result.glb_path ?? null;
        if (glbPath && (await pathExists(glbPath))) cleanupPaths.add(glbPath);
        const tp = result.threemf_path ?? null;
        if (tp && (await pathExists(tp))) {
          successfulPaths.push([label, tp]);
          cleanupPaths.add(tp);
          for (const warningCode of await readExportWarnings(tp)) {
            if (!tileWarnings.includes(warningCode)) tileWarnings.push(warningCode);
          }
        } else {
          failedTiles.push(tileIds[futureIndex]!);
          errors.push(`${label}: generation failed — ${result.status_msg ?? "unknown"}`);
        }
      } catch (error) {
        // A fatal error leaves the later tiles unstarted (_discard_pending_awaitables).
        if (error instanceof MemoryError || isMemoryError(error)) throw error;
        if (error instanceof BrokenProcessPool) throw withCause(toHttpException(error, "large_format"), error);
        if (error instanceof DynamicMaterialCandidateError || error instanceof DynamicMaterialSolverError) {
          handleCoreError(error, "large-format tile generation");
        }
        if (isExportInputError(error)) throw toHttpException(error, "large-format tile inputs");
        if (isRouterHandledError(error)) {
          failedTiles.push(tileIds[futureIndex]!);
          errors.push(`${label}: ${error.message}`);
          continue;
        }
        throw error;
      }
    }

    if (!successfulPaths.length) {
      if (logTileFailures) {
        for (const rawError of errors.slice(0, 5)) {
          logLargeFormatFailure({
            sessionId: sid, failureKind: "tile_failed", errorType: "LargeFormatTileFailure", errorMessage: rawError,
          });
        }
      }
      throw internalProcessingError("large_format");
    }

    zipPath = await writeTileZip(successfulPaths);
    const writtenZip = zipPath;
    zipPath = null; // registerZip removes the ZIP when registration fails.
    const downloadId = await registerZip(writtenZip, projectRevision, registry, sid);
    zipReady = true;

    let msg = `Generated ${successfulPaths.length}/${cols * rows} tiles (${cols}×${rows})`;
    if (errors.length) msg += ` — ${errors.length} failed`;
    return {
      status: failedTiles.length ? "partial" : "ok",
      message: msg,
      failed_tiles: failedTiles,
      download_url: `/api/files/${downloadId}`,
      tile_count: successfulPaths.length,
      grid_cols: cols,
      grid_rows: rows,
      warnings: [...new Set([...(warnings || []), ...tileWarnings])],
    };
  } finally {
    await removeTempPaths([...routeLocalCleanupPaths]);
    await removeTempPaths([...cleanupPaths]);
    if (zipPath !== null && !zipReady) await removeTempPath(zipPath);
  }
}

// ---------------------------------------------------------------- route

const DYNAMIC_NATIVE_REQUIRED_DETAIL =
  "Dynamic material layers require native SVG large-format " +
  "tiling, but native vector generation could not complete. " +
  "Re-preview the SVG or simplify unsupported geometry.";

/** Split image into tiles, generate a 3MF per tile, and package into ZIP. */
router.post(
  "/generate-large-format", { body: LargeFormatBody, response: LargeFormatGenerateResponse },
  async ({ body, request: httpRequest }) => {
    const releases: (() => void)[] = [];
    try {
      return await convertGenerateLargeFormat(body, httpRequest.signal, releases);
    } finally {
      for (const release of releases) release();
    }
  },
);

/** `releases` gets the functions that end the protection of the input files. */
async function convertGenerateLargeFormat(
  body: t.Infer<typeof LargeFormatBody>, signal: AbortSignal, releases: (() => void)[],
): Promise<LargeFormatGenerateResponse> {
  const store = sessionStore;
  const registry = fileRegistry;
  const lf = body.params;
  let request = lf.params as LargeFormatRequest;
  validateTiledWireSource(request);
  if (request.add_loop) {
    throw new HTTPException(422,
      "大画幅分块模式下不支持挂件环。请关闭挂件环后再生成。 / " +
      "Large-format tiling does not support keychain loops. Turn off the keychain loop and generate again.");
  }
  const projectRevision = await revisionBytes(request.project_revision_file_id, registry);
  // 1. Session validation and immutable input snapshot.
  const [sessionData, committedContentRevision, committedSelectionRevision] = await captureGenerationSnapshot(
    store, body.session_id, {
      requestedRevision: request.editor_content_revision,
      requestedSelectionRevision: request.selection_revision,
      revisionMismatchDetail:
        "Visible content changed before large-format generation started; " +
        "refresh the editor state and try again.",
    },
  );
  const wireMap = await pinSessionWireMap(request, store, body.session_id);
  releases.push(wireMap.release);
  Object.assign(sessionData, wireMap.params);
  if (shouldUseModelSurfaceOverlay(sessionData)) {
    // Tiles are cut from flat artwork, so the uploaded model would be lost.
    throw new HTTPException(422, LARGE_FORMAT_MODEL_SURFACE_UNSUPPORTED_DETAIL);
  }
  const [cache, cacheRef] = requirePreviewCacheForGenerate(sessionData);
  request = applySvgPreviewRasterMode(request, sessionData, cache);
  await validateExportDeviceSelection({
    printerId: request.printer_id, slicer: request.slicer, nozzleSize: request.nozzle_size,
    deviceProfileId: request.device_profile_id, buildPlateId: request.build_plate_id,
    custom3mfTemplateId: request.custom_3mf_template_id, supportsCustomTemplate: true,
  });
  validateNativeVectorReliefCompatibility(request, sessionData.material_source ?? "lut");
  await requireMaterialSelection(request, sessionData);

  if (hasRequestedFridgeMagnetCavities(request)) {
    throw new HTTPException(422, "Large-format tiled generation does not support fridge magnet cavities.");
  }

  const imagePath: string | null = sessionData.image_path ?? null;
  let lutPath: string | null = sessionData.lut_path ?? null;
  const sessionMaterialSource: string = sessionData.material_source ?? "lut";
  if (!imagePath || !(await pathExists(imagePath))) throw previewSessionExpired(SOURCE_IMAGE_UNAVAILABLE_DETAIL);
  if (sessionMaterialSource === "material_archive") {
    lutPath = "__material_archive__";
  } else if (!lutPath || !(await nativeFileExists(lutPath))) {
    throw previewSessionExpired(LUT_DATA_UNAVAILABLE_DETAIL);
  }
  const isSvgVector = !request.enable_cloisonne && imagePath.toLowerCase().endsWith(".svg") && request.modeling_mode === ModelingMode.VECTOR;
  validateSvgHoleCompensation({
    enabled: request.svg_hole_compensation_enabled, imagePath, modelingMode: request.modeling_mode,
  });
  const dynamicMaterialSettings = resolveSessionDynamicMaterialSettings({
    sessionData,
    request: request as unknown as Record<string, unknown>,
    fieldsSet: t.modelFieldsSet(request),
    materialSource: pyStr(sessionMaterialSource || "lut"),
    nativeSvgVector: isSvgVector,
  });
  if (sessionMaterialSource === "material_archive" && dynamicMaterialSettings[0]) {
    validateUniqueDynamicMaterialSelection(sessionData.selected_materials || []);
  }
  requireHeightmapForRelief(sessionData, request);
  const recipeOverrides = resolveRecipeOverrides(sessionData, request);
  validateMaterialArchiveReliefMinimumHeight({
    enableRelief: request.enable_relief,
    materialSource: pyStr(sessionMaterialSource || "lut"),
    heightMode: request.height_mode || "color",
    colorHeightMap: request.color_height_map,
    heightmapMaxHeight: request.heightmap_max_height,
    layerHeightMm: request.layer_height_mm,
    sessionData,
    cache,
    cacheRef,
    requestedColorLayers: request.color_layers,
    recipeOverrides,
  });

  const sid = body.session_id;
  let matchedRgbPath: string | null = null;
  let maskSolidPath: string | null = null;
  let cachedMaterialMatrixPath: string | null = null;
  let quantizedImagePath: string | null = null;
  const requiresDynamicQuantizedAnalysis = Boolean(
    request.use_cached_matched_rgb && dynamicMaterialSettings[0] && !isSvgVector,
  );
  if (request.use_cached_matched_rgb === true) {
    [matchedRgbPath, maskSolidPath, cachedMaterialMatrixPath, quantizedImagePath] =
      await resolveValidatedLargeFormatCachedAnalysisPaths({
        cache, cacheRef, sid, store,
        requireQuantizedImage: requiresDynamicQuantizedAnalysis,
        dynamicMaxLayerCount: dynamicMaterialSettings[0] ? dynamicMaterialSettings[2] : null,
      });
  }
  const [totalWMm, totalHMm] = resolveLargeFormatDimensions(cache, request, lf.target_height_mm);
  try {
    resolveLargeFormatGridShape({
      totalWidthMm: totalWMm, totalHeightMm: totalHMm, tileWidthMm: lf.tile_width_mm, tileHeightMm: lf.tile_height_mm,
    });
  } catch (error) {
    if (error instanceof ValueError) throw new HTTPException(422, error.message);
    throw error;
  }
  if (
    request.use_cached_matched_rgb === true ||
    (pyBool(recipeOverrides) &&
      (request.svg_hole_compensation_enabled || pyBool(cache.svg_hole_compensation_enabled ?? false)))
  ) {
    requireLargeFormatCachedAnalysisSemantics({
      cache, request, totalWidthMm: totalWMm, sessionMaterialSource: pyStr(sessionMaterialSource || "lut"),
      previewColorLayers: sessionData.color_layers ?? null, previewLayerHeightMm: sessionData.layer_height_mm ?? null,
    });
  }
  if (request.use_cached_matched_rgb === true) {
    const [effectiveColorLayers, effectiveLayerHeightMm] = resolveEffectiveCachedLayerSettings({
      cache, request, previewColorLayers: sessionData.color_layers ?? null,
      previewLayerHeightMm: sessionData.layer_height_mm ?? null,
    });
    request = { ...request, color_layers: effectiveColorLayers, layer_height_mm: effectiveLayerHeightMm };
  }
  const sourceBasename = resolveLargeFormatSourceBasename(sessionData, imagePath);

  const [overrideMaterialMatrixPath, recipeOverrideMasksPath] = await prepareRecipeOverrideWorkerInputs({
    cache, cacheRef, sessionData, recipeOverrides, request, sid, store,
  });
  const materialMatrixPath = overrideMaterialMatrixPath !== null ? overrideMaterialMatrixPath : cachedMaterialMatrixPath;
  const finalMaterialMatrixIsAuthoritative = overrideMaterialMatrixPath !== null;
  const tileWMm = lf.tile_width_mm;
  const tileHMm = lf.tile_height_mm;

  // The helpers below may spend substantial time materialising tile inputs; the session object is already
  // detached, so this check only decides whether that snapshot is still current before any worker is submitted.
  const hasOutline = request.enable_outline || pyBool(request.enable_inner_outline);
  releases.push(await holdExportInputs(
    imagePath, lutPath, matchedRgbPath, maskSolidPath, materialMatrixPath, quantizedImagePath, recipeOverrideMasksPath,
    sessionData.project_materials_dir,
    hasOutline && cacheRef !== null ? getPreviewCacheFieldPath(cacheRef, "mask_solid") : null,
    projectRevision === null ? null : (await registry.getEntry(request.project_revision_file_id!))?.path,
  ));
  await assertEditorSnapshotCurrent(store, body.session_id, committedContentRevision, {
    expectedSelectionRevision: committedSelectionRevision,
  });

  const common: GenerateCommon = {
    lutPath: lutPath!, sourceBasename, recipeOverrides, recipeOverrideMasksPath, matchedRgbPath, maskSolidPath,
    materialMatrixPath, totalWidthMm: totalWMm, totalHeightMm: totalHMm, tileWidthMm: tileWMm,
    tileHeightMm: tileHMm, request, sessionData, projectRevision, sid, store, registry, signal,
    dynamicMaterialSettings,
  };
  const warnings: string[] = [];
  let fallbackReason: string | null = null;
  let nativeFallbackError: HTTPException | null = null;
  let nativeFallbackCause: unknown = null;
  let result: LargeFormatResult | null = null;
  if (isSvgVector) {
    let policy = sessionData.svg_large_format_policy;
    if (
      policy === null || typeof policy !== "object" || Array.isArray(policy) ||
      !["preview-vector-svg", "generate-large-format"].includes(policy.inspection_source)
    ) {
      await initElementTree();
      policy = {
        ...inspectSvgLargeFormatSupport(await readFileBytes(imagePath)),
        inspection_source: "generate-large-format",
      };
      sessionData.svg_large_format_policy = policy;
      store.put(sid, "svg_large_format_policy", policy);
    }
    warnings.push(...(policy.warnings ?? []));
    const nativeSupported = pyBool(policy.native_tiling_supported ?? false);

    if (dynamicMaterialSettings[0] && !nativeSupported) {
      throw new HTTPException(422,
        "Dynamic material layers require native SVG large-format " +
        "tiling. This SVG cannot be tiled natively; simplify or " +
        "re-export the SVG and preview it again.");
    }

    if (nativeSupported) {
      const lutMetadata = cache.lut_metadata ?? null;
      const baseChannel = lutMetadata !== null && typeof lutMetadata === "object" && "base_channel_idx" in lutMetadata
        ? lutMetadata.base_channel_idx : 0;
      try {
        result = await generateLargeFormatSvgNative({
          ...common, imagePath, warnings, baseChannelIdx: pyIntNumber(baseChannel || 0),
        });
      } catch (error) {
        // Starting a second, rasterized build after an allocator failure only increases pressure.
        if (error instanceof MemoryError || isMemoryError(error) || error instanceof TaskCancelled) throw error;
        if (error instanceof BrokenProcessPool) throw withCause(toHttpException(error, "large_format"), error);
        if (error instanceof HTTPException) {
          if (error.status_code !== 500 && error.status_code !== 504) throw error;
          if (dynamicMaterialSettings[0]) throw new HTTPException(422, DYNAMIC_NATIVE_REQUIRED_DETAIL);
          nativeFallbackError = error;
          nativeFallbackCause = error;
        } else if (isExportInputError(error)) {
          throw toHttpException(error, "large-format native 3MF inputs");
        } else {
          if (dynamicMaterialSettings[0]) throw new HTTPException(422, DYNAMIC_NATIVE_REQUIRED_DETAIL);
          nativeFallbackError = withCause(internalProcessingError("large_format"), error);
          nativeFallbackCause = error;
        }
      }

      if (nativeFallbackError !== null) {
        fallbackReason = SVG_LARGE_FORMAT_FALLBACK_NATIVE_FAILURE;
        warnings.push(SVG_LARGE_FORMAT_NATIVE_FAILURE_FALLBACK_WARNING);
        const fallbackCause = nativeFallbackCause ?? nativeFallbackError;
        log.warning("Native large-format SVG generation failed; using raster fallback", {
          event: "converter_large_format_svg_fallback",
          session_id: sid,
          fallback_reason: fallbackReason,
          error_type: errorName(fallbackCause),
          error_message: failureLogMessage(fallbackCause).slice(0, 2048),
        });
      }
    } else {
      fallbackReason = SVG_LARGE_FORMAT_FALLBACK_UNSUPPORTED_FEATURE;
    }

    if (result === null) {
      if (request.svg_hole_compensation_enabled) {
        throw new HTTPException(422,
          "SVG hole compensation requires vector tiling; raster fallback " +
          "would lose the filled holes. Disable compensation to use that " +
          "fallback. / SVG 补洞需要矢量分块；位图回退无法保留补洞结果。" +
          "如需回退，请关闭补洞。");
      }
      try {
        result = await generateLargeFormatRaster({
          ...common,
          imagePath: null,
          svgFallbackPath: imagePath,
          quantizedImagePath,
          finalMaterialMatrixIsAuthoritative,
          warnings: [...warnings, SVG_LARGE_FORMAT_GENERATE_FALLBACK_WARNING],
          logTileFailures: nativeFallbackError === null,
        });
      } catch (fallbackError) {
        if (fallbackError instanceof MemoryError || isMemoryError(fallbackError) || fallbackError instanceof TaskCancelled) {
          throw fallbackError;
        }
        if (fallbackError instanceof BrokenProcessPool) {
          throw withCause(toHttpException(fallbackError, "large_format"), fallbackError);
        }
        if (isExportInputError(fallbackError)) throw toHttpException(fallbackError, "large-format fallback 3MF inputs");
        if (
          nativeFallbackError === null ||
          (fallbackError instanceof HTTPException && fallbackError.status_code >= 400 && fallbackError.status_code < 500)
        ) {
          throw fallbackError;
        }
        logLargeFormatFailure({
          sessionId: sid, failureKind: "raster_fallback_failed", errorType: errorName(fallbackError),
          errorMessage: failureLogMessage(fallbackError).slice(0, 2048),
        });
        throw nativeFallbackError;
      }
    }
  } else {
    result = await generateLargeFormatRaster({
      ...common, imagePath, quantizedImagePath, finalMaterialMatrixIsAuthoritative, warnings,
    });
  }

  log.info("Large-format conversion generated", {
    event: "converter_generate_large_format_done",
    session_id: body.session_id,
    total_width_mm: totalWMm,
    total_height_mm: totalHMm,
    tile_width_mm: lf.tile_width_mm,
    tile_height_mm: lf.tile_height_mm,
    is_svg_vector: isSvgVector,
    prefer_raster_svg: fallbackReason !== null,
    fallback_reason: fallbackReason,
    recipe_override_count: (recipeOverrides || []).length,
    warning_count: (result.warnings ?? []).length,
  });

  if (pyStr(sessionData.material_source || "lut") === "material_archive" && !sessionData.project_materials_dir) {
    await recordMaterialArchiveUsageSafe({
      selectedMaterials: sessionData.selected_materials, colorMode: request.color_mode,
    });
  }

  await assertEditorSnapshotCurrent(store, body.session_id, committedContentRevision, {
    expectedSelectionRevision: committedSelectionRevision, allowMissingSession: true,
  });
  return LargeFormatGenerateResponse.create({
    ...(result as LargeFormatGenerateResponse),
    editor_content_revision: committedContentRevision,
    selection_revision: committedSelectionRevision,
  });
}
