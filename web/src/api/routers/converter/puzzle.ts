// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/puzzle.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Converter puzzle routes: POST /puzzle-layout-preview and POST /generate-puzzle with their helpers.
// Differences:
// - Storage has no directories: the work directory is a core/projects TempDirectory (`puzzle_pieces_…`), so
//   the files keep their Python names (the LUT copy keeps its file name below `lut/`). Sessions register project
//   files one by one, so a project LUT directory counts as session-owned when it holds session files. A copied
//   project materials directory goes to user files (`puzzle_pieces/<engine>/<id>/materials`), where the
//   material code reads it, and is removed with the work directory (not after a crash of the page).
// - The piece 3MF name is passed as `export_only_3mf_path` (`piece-<label>.3mf`); the Worker writes the file
//   to a new storage path, which is deleted with the work files.
// - The override masks file is an .npz with one bool array per region id instead of a pickle.
// - The session keeps the cached layout and mask geometry with their GEOS geometries as WKB, because session
//   snapshots are deep copies that cannot copy geometry objects.
// - A cancelled request waits for its running batch, then stops with TaskCancelled, as Python re-raises
//   CancelledError after waiting.
import { getSourceKind } from "../../../config/lut_metadata";
import { packLutSource, unpackLutSource } from "../../../core/projects/dependencies";
import { TempDirectory } from "../../../core/projects/temp_directory";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../../../core/material_dynamic_errors";
import { rasterizeBoundaryGeometry } from "../../../core/mesh_generators";
import { nativeFileExists, readNativeFile } from "../../../core/native_reference";
import { type NdArray, isNdArray } from "../../../core/ndarray";
import { REQUIRED_PREVIEW_ANALYSIS_REUSE } from "../../../core/preview_analysis_cache";
import {
  type BoundaryPayload, type PuzzleLayout, type PuzzleLayoutConfig, type PuzzleMask, type PuzzlePiece,
  buildPuzzleLayout, exportPieceBoundaryGeometry, puzzleLayoutConfig, rasterizePieceMask, renderAssemblyOverview,
  renderPuzzleOverlay, resolvePuzzleMaskGeometry,
} from "../../../core/puzzle";
import { type PuzzlePiece3MFSource, assemblePuzzle3mf } from "../../../core/puzzle_3mf";
import { saveRecipeOverrideMasks } from "../../../core/recipe_override_masks";
import { TaskCancelled } from "../../../core/task_cancellation";
import { BrokenProcessPool } from "../../../engine/compute_client";
import {
  EOFError, FileNotFoundError, KeyError, NotImplementedError, OSError, PyTypeError, RuntimeError, TimeoutError, ValueError,
} from "../../../engine/errors";
import { HTTPException, withCause } from "../../../engine/http";
import { changeUserFiles, listUserFiles } from "../../../engine/user_files";
import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import {
  fileExists, getEngineId, listFilePaths, removeFile,
} from "../../../engine/storage";
import { type NpyArray, saveNpy } from "../../../lib/npy";
import { type Raster } from "../../../lib/pillow_core";
import { Image } from "../../../lib/pillow_image";
import { initImageCodec } from "../../../lib/pillow_open";
import { encodePng } from "../../../lib/pillow_png";
import { resizeNearest } from "../../../lib/pillow_resize";
import { pyBool, pyFloatValue, pyRound, pyRoundInt, pyStr } from "../../../lib/py_builtins";
import { pyFloat, pyJsonDumps } from "../../../lib/python_json";
import type { ImageArray, NumberArray } from "../../../lib/types";
import { readWipeTowerPlacementWarnings } from "../../../utils/bambu_3mf_writer";
import { selectMetadataTarget } from "../../../utils/fatcat_metadata";
import { type MaterialSlot, MergedWriteError } from "../../../utils/merged_bambu_3mf_writer";
import { type Geometry, Polygon, fromWkb, initGeos, toWkb } from "../../../wasm/geos";
import { fileRegistry, sessionStore, workerPool } from "../../dependencies";
import { previewSessionExpired, toHttpException } from "../../errors";
import { validateExportDeviceSelection } from "../../export_device_validation";
import type { FileRegistry } from "../../file_registry";
import {
  type PreviewCacheRef, deepCopy, getPreviewCacheMetadata, hydratePreviewCache, isPreviewCacheArtifactRef,
} from "../../preview_cache_artifacts";
import { revisionBytes } from "../../project_export";
import { type RecipeOverride, resolveRecipeOverrides } from "../../recipe_override_resolution";
import {
  type ConvertGenerateRequest, ModelingMode, PuzzleGenerateRequest, PuzzleLayoutPreviewRequest,
} from "../../schemas/converter";
import { PuzzleGenerateResponse, PuzzleLayoutPreviewResponse } from "../../schemas/responses";
import { unpackAppliedRegionMask } from "../../selection_state";
import type { SessionData, SessionStore } from "../../session_store";
import { getLogger } from "../../structured_logging";
import type { ModelWorkerResult } from "../../workers/converter_workers";
import { batchExtractSlotsFrom3mf } from "../../workers/converter_workers_extra";
import {
  BATCH_DOWNLOAD_TTL_SECONDS, LUT_DATA_UNAVAILABLE_DETAIL, PREVIEW_CACHE_INVALID_DETAIL,
  PREVIEW_CACHE_UNAVAILABLE_DETAIL, RECIPE_OVERRIDE_APPLIED_MASKS_KEY, SOURCE_IMAGE_UNAVAILABLE_DETAIL,
  handleCoreError, isRouterHandledError, requireSession, resolveMaterialBackingIndex,
  resolveSessionDynamicMaterialSettings, validateMaterialArchiveReliefMinimumHeight,
  validateUniqueDynamicMaterialSelection,
} from "./common";
import { requireMaterialSelection } from "./export_materials";
import {
  EXPORT_INPUT_ERRORS, assertEditorSnapshotCurrent, captureGenerationSnapshot, previewAnalysisParamsMatch,
  resolveEffectiveCachedLayerSettings, serializeRecipeOverrideForWorker,
} from "./generate";
import { buildCommonGenerationParams } from "./generation_params";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.puzzle");

type Cache = Record<string, any>;
type BBox = readonly [number, number, number, number];

const PUZZLE_WORKER_PIXELS_PER_MM = 10.0;
const PUZZLE_TOTAL_CUT_CLEARANCE_MM = 0.1;
const PUZZLE_BOUNDARY_INSET_MM = PUZZLE_TOTAL_CUT_CLEARANCE_MM / 2.0;
/** config.MIN_PRINTABLE_ALPHA */
const MIN_PRINTABLE_ALPHA = 10;
const PUZZLE_ASSEMBLY_FAILED_DETAIL =
  "Puzzle 3MF assembly failed. The generated pieces could not be " +
  "combined into a downloadable file. Try generating the puzzle again.";
const PUZZLE_PIECE_GENERATION_FAILED_DETAIL =
  "Puzzle generation failed for one or more pieces. Re-run preview and " +
  "try generating the puzzle again.";
const MATERIAL_PUZZLE_ANALYSIS_UNAVAILABLE_DETAIL =
  "Material puzzle preview analysis is incomplete or inconsistent. " +
  "Re-run preview before generating puzzle pieces.";


/** Raster inputs for one puzzle worker (`PuzzlePieceWorkerAssets`). */
interface PuzzlePieceWorkerAssets {
  bboxPx: BBox;
  rgba: NdArray;
  matchedRgb: NdArray;
  boundaryPayload: BoundaryPayload;
  hasPrintableCells: boolean;
  maskSolid: NdArray | null;
  quantizedImage: NdArray | null;
  materialMatrix: NdArray | null;
  backingMask: NdArray | null;
}

/** Wrapper combining session_id with puzzle preview parameters. */
export const PuzzleLayoutPreviewBody = t.model("_PuzzleLayoutPreviewBody", {
  session_id: t.str(),
  params: PuzzleLayoutPreviewRequest,
});

/** Wrapper combining session_id with puzzle generate parameters. */
export const PuzzleGenerateBody = t.model("_PuzzleGenerateBody", {
  session_id: t.str(),
  params: PuzzleGenerateRequest,
});

/** Detached inputs of one piece job. */
interface PuzzlePieceJob {
  piece: PuzzlePiece;
  imagePath: string;
  lutPath: string;
  params: Record<string, unknown>;
}

// ---------------------------------------------------------------- arrays

const size = (shape: readonly number[]) => shape.reduce((a, b) => a * b, 1);
const sameShape = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const isSignedIntDtype = (dtype: string) => /^int(8|16|32|64)$/.test(dtype);

function newArray(dtype: NdArray["dtype"], shape: number[], like: NdArray): NdArray {
  const Ctor = like.data.constructor as new (length: number) => NdArray["data"];
  return { dtype, shape, data: new Ctor(size(shape)) } as NdArray;
}

function boolArray(shape: number[], data: Uint8Array): NdArray {
  return { dtype: "bool", shape, data } as NdArray;
}

/** `array[y0:y1, x0:x1].copy()` (indices clamped like a NumPy slice). */
function cropArray(array: NdArray, [x0, y0, x1, y1]: BBox): NdArray {
  const [height, width, ...rest] = array.shape as [number, number, ...number[]];
  const clamp = (value: number, length: number) => Math.min(Math.max(value, 0), length);
  const top = clamp(y0, height);
  const bottom = Math.max(top, clamp(y1, height));
  const left = clamp(x0, width);
  const right = Math.max(left, clamp(x1, width));
  const inner = size(rest);
  const out = newArray(array.dtype, [bottom - top, right - left, ...rest], array);
  const rowLength = (right - left) * inner;
  for (let y = top; y < bottom; y += 1) {
    const from = (y * width + left) * inner;
    (out.data as any).set((array.data as any).subarray(from, from + rowLength), (y - top) * rowLength);
  }
  return out;
}

/** Set every element of the pixels where `where[i]` is true to `value`. */
function fillWhere(array: NdArray, where: (pixel: number) => boolean, value: number): void {
  const pixels = array.shape[0]! * array.shape[1]!;
  const inner = array.data.length / Math.max(pixels, 1);
  const fill = array.data instanceof BigInt64Array || array.data instanceof BigUint64Array ? BigInt(value) : value;
  for (let i = 0; i < pixels; i += 1) {
    if (!where(i)) continue;
    for (let c = 0; c < inner; c += 1) (array.data as any)[i * inner + c] = fill;
  }
}

/** Nearest-neighbour positions of Pillow's `resize((size, 1), NEAREST)` on an int32 index image. */
function nearestIndices(inSize: number, outSize: number, horizontal: boolean): Int32Array {
  const source = Int32Array.from({ length: inSize }, (_, index) => index);
  const raster = { mode: "I", width: horizontal ? inSize : 1, height: horizontal ? 1 : inSize, data: source } as Raster;
  return resizeNearest(raster, horizontal ? outSize : 1, horizontal ? 1 : outSize).data as Int32Array;
}

/** `_resize_piece_array_nearest`: one Pillow nearest-neighbor grid for RGB, masks, and recipe stacks. */
function resizePieceArrayNearest(array: NdArray, targetSize: readonly [number, number]): NdArray {
  const targetW = Math.max(1, Math.trunc(targetSize[0]));
  const targetH = Math.max(1, Math.trunc(targetSize[1]));
  if (array.shape.length !== 2 && array.shape.length !== 3) {
    throw new ValueError("Puzzle worker asset must be a 2D or 3D array.");
  }
  const [height, width, ...rest] = array.shape as [number, number, ...number[]];
  if (width === targetW && height === targetH) return { ...array, shape: [...array.shape], data: array.data.slice() } as NdArray;
  // Resize coordinate indices instead of values: all layers use exactly the RGB sampling grid.
  const xs = nearestIndices(width, targetW, true);
  const ys = nearestIndices(height, targetH, false);
  const inner = size(rest);
  const out = newArray(array.dtype, [targetH, targetW, ...rest], array);
  const src = array.data as any;
  const dst = out.data as any;
  for (let y = 0; y < targetH; y += 1) {
    for (let x = 0; x < targetW; x += 1) {
      const from = (ys[y]! * width + xs[x]!) * inner;
      const to = (y * targetW + x) * inner;
      for (let c = 0; c < inner; c += 1) dst[to + c] = src[from + c];
    }
  }
  return out;
}

const toMask = (array: NdArray): PuzzleMask =>
  ({ data: array.data as NumberArray, height: array.shape[0]!, width: array.shape[1]!, channels: 1 }) as PuzzleMask;

const truthy = (array: NdArray) => {
  const data = array.data as ArrayLike<number | bigint>;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = data[i] ? 1 : 0;
  return out;
};

// ---------------------------------------------------------------- session values with geometries

const WKB = "__puzzle_wkb__";

function storeGeometry(geometry: Geometry | null): unknown {
  return geometry === null ? null : { [WKB]: toWkb(geometry) };
}

function loadGeometry(value: unknown): Geometry | null {
  if (value !== null && typeof value === "object" && WKB in value) {
    return fromWkb((value as Record<string, Uint8Array>)[WKB]!);
  }
  return value === undefined ? null : (value as Geometry | null);
}

function storeLayout(layout: PuzzleLayout): unknown {
  return {
    [WKB]: true,
    ...layout,
    outlineFootprintPx: storeGeometry(layout.outlineFootprintPx ?? null),
    pieces: layout.pieces.map((piece) => ({ ...piece, cutEdgesPx: storeGeometry(piece.cutEdgesPx) })),
  };
}

/** `isinstance(cached_layout, PuzzleLayout)` and the layout. */
function loadLayout(value: unknown): PuzzleLayout | null {
  if (value === null || typeof value !== "object" || !(WKB in value)) return null;
  const { [WKB]: _marker, ...layout } = value as Record<string, any>;
  if (!Array.isArray(layout.pieces)) return null;
  return {
    ...layout,
    outlineFootprintPx: loadGeometry(layout.outlineFootprintPx),
    pieces: layout.pieces.map((piece: Record<string, unknown>) => ({ ...piece, cutEdgesPx: loadGeometry(piece.cutEdgesPx) })),
  } as unknown as PuzzleLayout;
}

// ---------------------------------------------------------------- helpers

/** `_require_puzzle_cache`: load only the preview-cache fields needed by puzzle routes. */
async function requirePuzzleCache(sessionData: SessionData, fields: Set<string>): Promise<Cache> {
  const cache = sessionData.preview_cache ?? null;
  if (cache === null) throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  if (typeof cache !== "object" || Array.isArray(cache) || cache instanceof Map) {
    throw previewSessionExpired(PREVIEW_CACHE_INVALID_DETAIL);
  }
  if (!isPreviewCacheArtifactRef(cache)) return cache;

  const loaded = getPreviewCacheMetadata(cache);
  try {
    Object.assign(loaded, await hydratePreviewCache(cache as PreviewCacheRef, { fields, mmapMode: "r" }));
  } catch (error) {
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
      error instanceof KeyError || error instanceof EOFError
    ) {
      throw previewSessionExpired("Puzzle preview cache is unavailable. Re-run preview before using puzzle mode.");
    }
    throw error;
  }
  return loaded;
}

/** `_require_material_puzzle_analysis`: validated preview recipes for material puzzles. */
function requireMaterialPuzzleAnalysis(cache: Cache, layerCount: number | null): [NdArray, NdArray, NdArray, NdArray] {
  const matchedRgb = cache.matched_rgb;
  const maskSolid = cache.mask_solid;
  const quantizedImage = cache.quantized_image;
  const materialMatrix = cache.material_matrix;
  const fail = () => previewSessionExpired(MATERIAL_PUZZLE_ANALYSIS_UNAVAILABLE_DETAIL);
  if (![matchedRgb, maskSolid, quantizedImage, materialMatrix].every(isNdArray)) throw fail();
  if (matchedRgb.dtype !== "uint8" || matchedRgb.shape.length !== 3 || matchedRgb.shape[2] !== 3) throw fail();
  const imageShape = matchedRgb.shape.slice(0, 2);
  if (
    maskSolid.dtype !== "bool" || !sameShape(maskSolid.shape, imageShape) ||
    quantizedImage.dtype !== "uint8" || !sameShape(quantizedImage.shape, matchedRgb.shape) ||
    !isSignedIntDtype(materialMatrix.dtype) || materialMatrix.shape.length !== 3 ||
    !sameShape(materialMatrix.shape.slice(0, 2), imageShape) || materialMatrix.shape[2]! <= 0 ||
    (layerCount !== null && materialMatrix.shape[2] !== layerCount)
  ) {
    throw fail();
  }
  return [matchedRgb, maskSolid, quantizedImage, materialMatrix];
}

/** `_get_source_rgba`: the canonical raster source for puzzle cropping. */
function getSourceRgba(cache: Cache): NdArray {
  const previewRgba = cache.preview_rgba;
  if (isNdArray(previewRgba) && previewRgba.shape.length === 3 && previewRgba.shape[2] === 4) {
    if (previewRgba.dtype === "uint8") return previewRgba;
    return { dtype: "uint8", shape: [...previewRgba.shape], data: Uint8Array.from(previewRgba.data as ArrayLike<number>) } as NdArray;
  }
  const matchedRgb = cache.matched_rgb ?? null;
  const maskSolid = cache.mask_solid ?? null;
  if (matchedRgb === null || maskSolid === null) {
    throw new ValueError("Preview cache missing matched_rgb or mask_solid for puzzle mode.");
  }
  const [heightPx, widthPx] = matchedRgb.shape as [number, number];
  const data = new Uint8Array(heightPx * widthPx * 4);
  const solid = truthy(maskSolid);
  for (let i = 0; i < heightPx * widthPx; i += 1) {
    if (!solid[i]) continue;
    data.set(matchedRgb.data.subarray(i * 3, i * 3 + 3), i * 4);
    data[i * 4 + 3] = 255;
  }
  return { dtype: "uint8", shape: [heightPx, widthPx, 4], data } as NdArray;
}

/** `_get_layout_dimensions`: preview and physical dimensions for puzzle layout. */
function getLayoutDimensions(cache: Cache, request: PuzzleLayoutPreviewRequest): [number, number, number, number] {
  const matchedRgb = cache.matched_rgb ?? null;
  if (matchedRgb === null || matchedRgb.shape.length !== 3) {
    throw new ValueError("Preview cache missing matched_rgb for puzzle layout.");
  }
  const [heightPx, widthPx] = matchedRgb.shape as [number, number];
  if (heightPx <= 0 || widthPx <= 0) throw new ValueError("Preview cache dimensions are invalid for puzzle layout.");
  const totalHeightMm = pyFloatValue(request.target_height_mm);
  const totalWidthMm = totalHeightMm * (widthPx / Math.max(heightPx, 1));
  return [widthPx, heightPx, totalWidthMm, totalHeightMm];
}

/** `_get_mask_identity`: compare the exact packed solid mask. */
function getMaskIdentity(maskSolid: PuzzleMask | null): string {
  if (maskSolid === null) return "none";
  const data = maskSolid.data;
  let all = true;
  for (let i = 0; i < data.length && all; i += 1) if (!data[i]) all = false;
  if (data.length === 0 || all) return "full-rect";
  const packed = new Uint8Array(Math.ceil(data.length / 8));
  for (let i = 0; i < data.length; i += 1) if (data[i]) packed[i >> 3]! |= 0x80 >> (i & 7);
  return `bytes:${Array.from(packed, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** `_puzzle_footprint`: the structural footprint can include backing where no color was deposited. */
function puzzleFootprint(cache: Cache): unknown {
  return cache.backing_mask ?? cache.mask_solid ?? null;
}

/** Tuple keys as strings; only their equality is used. */
const tupleKey = (parts: readonly unknown[]): string =>
  JSON.stringify(parts.map((part) => (typeof part === "bigint" ? `${part}n` : part)));

/** `_build_layout_cache_key`: a stable cache key for puzzle layout geometry. */
function buildLayoutCacheKey(config: PuzzleLayoutConfig, boundaryKey: readonly unknown[]): unknown[] {
  return [
    ...boundaryKey,
    pyRound(config.totalWidthMm, 6),
    pyRound(config.totalHeightMm, 6),
    config.style,
    config.sizingMode,
    pyRound(config.pieceWidthMm, 6),
    pyRound(config.pieceHeightMm, 6),
    config.rows,
    config.cols,
    config.targetPieceCount,
    config.seed,
    config.connectorStyle,
    pyRound(config.irregularityStrength, 6),
    pyRound(config.minNeckWidthMm, 6),
  ];
}

/** `_build_layout_config`: the authoritative core layout configuration. */
function buildLayoutConfig(cache: Cache, request: PuzzleLayoutPreviewRequest): PuzzleLayoutConfig {
  const [widthPx, heightPx, totalWidthMm, totalHeightMm] = getLayoutDimensions(cache, request);
  const footprint = puzzleFootprint(cache);
  if (footprint !== null && (!isNdArray(footprint) || !sameShape(footprint.shape, [heightPx, widthPx]))) {
    throw new ValueError("Puzzle footprint must match the preview dimensions.");
  }
  return puzzleLayoutConfig({
    widthPx,
    heightPx,
    totalWidthMm,
    totalHeightMm,
    style: request.puzzle_style,
    sizingMode: request.sizing_mode,
    pieceWidthMm: request.piece_width_mm,
    pieceHeightMm: request.piece_height_mm,
    rows: request.rows,
    cols: request.cols,
    targetPieceCount: request.target_piece_count,
    seed: request.seed,
    connectorStyle: request.connector_style,
    irregularityStrength: request.irregularity_strength,
    minNeckWidthMm: request.min_neck_width_mm,
    solidMask: footprint === null ? null : toMask(footprint as NdArray),
  });
}

/** `_resolve_layout`: resolve and cache the authoritative puzzle layout. */
async function resolveLayout(
  { sessionData, cache, request, store, sessionId }: {
    sessionData: SessionData; cache: Cache; request: PuzzleLayoutPreviewRequest; store: SessionStore; sessionId: string;
  },
): Promise<[PuzzleLayout, string]> {
  await initGeos();
  const config = buildLayoutConfig(cache, request);
  const boundaryKey = [config.widthPx, config.heightPx, getMaskIdentity(config.solidMask)];
  const layoutCacheKey = tupleKey(buildLayoutCacheKey(config, boundaryKey));
  const cachedLayout = loadLayout(sessionData.puzzle_layout_cache);
  if (sessionData.puzzle_layout_cache_key === layoutCacheKey && cachedLayout !== null) {
    return [cachedLayout, layoutCacheKey];
  }

  let geometry: Geometry | null;
  if (sessionData.puzzle_boundary_geometry_key === tupleKey(boundaryKey)) {
    geometry = loadGeometry(sessionData.puzzle_boundary_geometry);
  } else {
    geometry = resolvePuzzleMaskGeometry(config);
    store.put(sessionId, "puzzle_boundary_geometry_key", tupleKey(boundaryKey));
    store.put(sessionId, "puzzle_boundary_geometry", storeGeometry(geometry));
  }
  const layout = await buildPuzzleLayout(puzzleLayoutConfig({ ...config, maskGeometry: geometry }));
  store.put(sessionId, "puzzle_layout_cache_key", layoutCacheKey);
  store.put(sessionId, "puzzle_layout_cache", storeLayout(layout));
  return [layout, layoutCacheKey];
}

/** `_crop_piece_arrays`: preserve the source alpha and clear artwork outside the piece. */
function cropPieceArrays(sourceRgba: NdArray, matchedRgb: NdArray, bboxPx: BBox, localMask: ImageArray): [NdArray, NdArray] {
  const rgba = cropArray(sourceRgba, bboxPx);
  const colors = cropArray(matchedRgb, bboxPx);
  const outside = (i: number) => localMask.data[i] === 0;
  fillWhere(rgba, outside, 0);
  fillWhere(colors, outside, 0);
  return [rgba, colors];
}

/** `_resolve_piece_worker_raster_size`: the exact raster size the worker rebuilds for one piece. */
function resolvePieceWorkerRasterSize(piece: PuzzlePiece): [number, number] {
  const widthMm = Math.max(0.0, piece.bboxMm[2] - piece.bboxMm[0]);
  const heightMm = Math.max(0.0, piece.bboxMm[3] - piece.bboxMm[1]);
  // Mirror the worker's rounded 10 px/mm rebuild rule.
  const targetW = Math.max(1, pyRoundIntValue(widthMm * PUZZLE_WORKER_PIXELS_PER_MM));
  const targetH = Math.max(1, pyRoundIntValue(heightMm * PUZZLE_WORKER_PIXELS_PER_MM));
  return [targetW, targetH];
}

/** `int(round(value))` (round half to even). */
function pyRoundIntValue(value: number): number {
  return pyRoundInt(value);
}

/** `_prepare_piece_worker_assets`: raster and boundary assets aligned to the worker grid. */
function preparePieceWorkerAssets(
  sourceRgba: NdArray,
  matchedRgb: NdArray,
  piece: PuzzlePiece,
  {
    modelingMode = ModelingMode.HIGH_FIDELITY as string, backingMask = null, maskSolid = null, quantizedImage = null,
    materialMatrix = null,
  }: {
    modelingMode?: string; backingMask?: NdArray | null; maskSolid?: NdArray | null; quantizedImage?: NdArray | null;
    materialMatrix?: NdArray | null;
  } = {},
): PuzzlePieceWorkerAssets {
  const [bboxPx, localMask] = rasterizePieceMask(piece);
  let [pieceRgba, pieceMatched] = cropPieceArrays(sourceRgba, matchedRgb, bboxPx, localMask);
  const inside = (i: number) => localMask.data[i] !== 0;
  const targetSize = resolvePieceWorkerRasterSize(piece);
  const analysisAssets = [maskSolid, quantizedImage, materialMatrix];
  const given = analysisAssets.filter((asset) => asset !== null).length;
  if (given !== 0 && given !== analysisAssets.length) {
    throw new ValueError("Material puzzle assets must be supplied together.");
  }

  let pieceMask: NdArray | null = null;
  let pieceQuantized: NdArray | null = null;
  let pieceMatrix: NdArray | null = null;
  if (given === analysisAssets.length) {
    const solid = truthy(cropArray(maskSolid!, bboxPx));
    for (let i = 0; i < solid.length; i += 1) solid[i] = solid[i]! && inside(i) ? 1 : 0;
    pieceMask = boolArray([localMask.height, localMask.width], solid);
    pieceQuantized = cropArray(quantizedImage!, bboxPx);
    pieceMatrix = cropArray(materialMatrix!, bboxPx);
    const outside = (i: number) => !solid[i];
    fillWhere(pieceQuantized, outside, 0);
    fillWhere(pieceMatrix, outside, -1);
    fillWhere(pieceMatched, outside, 0);
  }

  pieceRgba = resizePieceArrayNearest(pieceRgba, targetSize);
  if (pieceMask !== null) pieceMask = resizePieceArrayNearest(pieceMask, targetSize);
  let pieceBacking: NdArray | null = null;
  if (backingMask !== null) {
    const backing = truthy(cropArray(backingMask, bboxPx));
    for (let i = 0; i < backing.length; i += 1) backing[i] = backing[i]! && inside(i) ? 1 : 0;
    pieceBacking = resizePieceArrayNearest(boolArray([localMask.height, localMask.width], backing), targetSize);
  }
  const pixels = targetSize[0] * targetSize[1];
  const footprint = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i += 1) {
    const base = pieceMask !== null ? pieceMask.data[i] !== 0 : pieceRgba.data[i * 4 + 3]! >= MIN_PRINTABLE_ALPHA;
    footprint[i] = base || (pieceBacking !== null && pieceBacking.data[i] !== 0) ? 1 : 0;
  }
  const [boundaryPayload, hasPrintableCells] = resolvePieceWorkerBoundary(piece, targetSize, footprint, modelingMode);
  return {
    bboxPx,
    rgba: pieceRgba,
    matchedRgb: resizePieceArrayNearest(pieceMatched, targetSize),
    boundaryPayload,
    hasPrintableCells,
    backingMask: pieceBacking,
    maskSolid: pieceMask,
    quantizedImage: pieceQuantized !== null ? resizePieceArrayNearest(pieceQuantized, targetSize) : null,
    materialMatrix: pieceMatrix !== null ? resizePieceArrayNearest(pieceMatrix, targetSize) : null,
  };
}

/** `_resolve_piece_worker_boundary`: keep the cut clearance unless it removes every occupied mesh cell. */
function resolvePieceWorkerBoundary(
  piece: PuzzlePiece, rasterSize: [number, number], footprint: Uint8Array, modelingMode: string,
): [BoundaryPayload, boolean] {
  const boundary = exportPieceBoundaryGeometry(piece, {
    rasterSize, insetPx: PUZZLE_BOUNDARY_INSET_MM * PUZZLE_WORKER_PIXELS_PER_MM,
  });
  const hasFootprint = footprint.some((value) => value !== 0);
  if (!hasFootprint || modelingMode !== ModelingMode.HIGH_FIDELITY) return [boundary, hasFootprint];

  const overlapsFootprint = (payload: BoundaryPayload): boolean => {
    const geometry = new Polygon(payload.polygon_px as [number, number][], payload.holes_px as [number, number][][]);
    const cells = rasterizeBoundaryGeometry(geometry, { widthPx: rasterSize[0], heightPx: rasterSize[1] });
    for (let i = 0; i < cells.length; i += 1) if (cells[i] && footprint[i]) return true;
    return false;
  };

  if (overlapsFootprint(boundary)) return [boundary, true];
  const original = exportPieceBoundaryGeometry(piece, { rasterSize });
  return [original, overlapsFootprint(original)];
}

/** `_prepare_piece_recipe_override_masks`: crop persisted override masks onto one dynamic puzzle worker grid. */
function preparePieceRecipeOverrideMasks(
  { regionMasks, recipeOverrides, piece, sourceShape, targetSize, pieceSolidMask }: {
    regionMasks: unknown; recipeOverrides: RecipeOverride[] | null; piece: PuzzlePiece;
    sourceShape: readonly number[]; targetSize: [number, number]; pieceSolidMask: NdArray;
  },
): Map<string, NdArray> {
  if (!recipeOverrides || recipeOverrides.length === 0) return new Map();
  if (!(regionMasks instanceof Map)) throw new ValueError("material puzzle recipe override masks are unavailable");

  const [bboxPx, localPieceMask] = rasterizePieceMask(piece);
  const cropped = new Map<string, NdArray>();
  for (const item of recipeOverrides) {
    const regionId = pyStr((item as Record<string, unknown>).region_id || "").trim();
    if (!regionId) throw new ValueError("material puzzle recipe override is missing region_id");
    const rawMask = regionMasks.get(regionId) ?? null;
    if (rawMask === null) throw new ValueError(`material puzzle recipe override mask is missing for ${regionId}`);
    const mask = rawMask as NdArray;
    if (!sameShape(mask.shape, sourceShape)) {
      throw new ValueError(
        `material puzzle recipe override mask for ${regionId} has shape (${mask.shape.join(", ")}), ` +
        `expected (${sourceShape.join(", ")})`,
      );
    }
    const pieceBits = truthy(cropArray(mask, bboxPx));
    for (let i = 0; i < pieceBits.length; i += 1) pieceBits[i] = pieceBits[i]! && localPieceMask.data[i] !== 0 ? 1 : 0;
    let pieceMask = resizePieceArrayNearest(boolArray([localPieceMask.height, localPieceMask.width], pieceBits), targetSize);
    if (!sameShape(pieceMask.shape, pieceSolidMask.shape)) {
      throw new ValueError("dynamic puzzle override mask does not match worker grid");
    }
    const solid = truthy(pieceSolidMask);
    const bits = pieceMask.data as Uint8Array;
    let any = false;
    for (let i = 0; i < bits.length; i += 1) {
      bits[i] = bits[i] && solid[i] ? 1 : 0;
      if (bits[i]) any = true;
    }
    pieceMask = boolArray([...pieceMask.shape], bits);
    if (any) cropped.set(regionId, pieceMask);
  }
  return cropped;
}

/** `Path(path).name` for a storage path. */
const baseName = (path: string) => path.split("/").at(-1) ?? "";

/** `os.path.splitext(name)[0]` */
function splitextStem(name: string): string {
  const dot = name.lastIndexOf(".");
  let leadingDots = 0;
  while (leadingDots < name.length && name[leadingDots] === ".") leadingDots += 1;
  return dot > leadingDots - 1 && dot >= leadingDots ? name.slice(0, dot) : name;
}

/** `Path.is_relative_to` for storage paths. */
const isRelativeTo = (path: string, other: string) => path === other || path.startsWith(`${other}/`);

/**
 * `tempfile.TemporaryDirectory(prefix="puzzle_pieces_")`: a storage directory, the files that Workers wrote for
 * it at their own paths, and a copied materials directory in user files. `remove` deletes all of them.
 */
class PuzzleWorkspace {
  readonly directory = TempDirectory.create("puzzle_pieces");
  readonly files: string[] = [];
  userDirectory: string | null = null;

  /** `(work_dir / name).write_bytes(data)`. */
  async write(name: string, data: Uint8Array | string): Promise<string> {
    return this.directory.write(name, typeof data === "string" ? new TextEncoder().encode(data) : data);
  }

  async remove(): Promise<void> {
    await this.directory.remove();
    for (const path of this.files) await removeTempPath(path);
    const userDirectory = this.userDirectory;
    if (userDirectory !== null) {
      await changeUserFiles((files) => files.removeDirectory(userDirectory)).catch(() => undefined);
    }
  }
}

/** The directory prefix that contains a storage path (`Path(path).parent`, see core/projects/temp_directory). */
function storageParent(path: string): string {
  const slash = path.indexOf("/");
  const encoded = path.lastIndexOf("_2f");
  return encoded > slash ? path.slice(0, encoded + 3) : path.slice(0, slash + 1);
}

/** `_snapshot_puzzle_lut`: detach editable lookup files and project-owned dependencies from the session. */
async function snapshotPuzzleLut(
  lutPath: string, work: PuzzleWorkspace, sessionPaths: string[], lutMetadata: unknown,
): Promise<string> {
  if (!sessionPaths.some((path) => isRelativeTo(lutPath, path))) {
    if (getSourceKind(lutMetadata) !== "legacy_lookup") return lutPath;
  }
  const target = work.directory.subdirectory("lut");
  // Sessions register project files one by one: the parent directory is owned when it holds session files.
  const parent = storageParent(lutPath);
  const dependencies = `${parent}dependencies_2f`;
  if (
    (await listFilePaths()).some((path) => path.startsWith(dependencies)) &&
    sessionPaths.some((path) => path.startsWith(parent))
  ) {
    return unpackLutSource(await packLutSource(lutPath), target);
  }
  // Some classic LUT variants infer their metadata from the filename.
  // The LUT can be a library, bundled or storage file (core/native_reference).
  return target.write(baseName(lutPath), await readNativeFile(lutPath));
}

/** `shutil.copytree(materials_dir, work_dir / "materials")` for a materials directory in user files. */
async function copyMaterialsDirectory(materialsDir: string, work: PuzzleWorkspace): Promise<string> {
  const files = await listUserFiles(materialsDir);
  if (files.length === 0) throw new FileNotFoundError(2, "No such file or directory", materialsDir);
  const root = `puzzle_pieces/${getEngineId()}/${work.directory.prefix.slice(work.directory.prefix.indexOf("/") + 1, -1)}`;
  work.userDirectory = root;
  const target = `${root}/materials`;
  await changeUserFiles(async (changes) => {
    for (const file of files) await changes.write(`${target}${file.path.slice(materialsDir.length)}`, file.blob, file.mtime);
  });
  return target;
}

/** `_remove_temp_path`: best-effort removal for route-local temp files not owned by a session. */
async function removeTempPath(path: string | null): Promise<void> {
  if (!path) return;
  await removeFile(path).catch(() => false);
}

/** `_resolve_free_color_set` */
function resolveFreeColorSet(sessionData: SessionData, request: ConvertGenerateRequest): unknown {
  let freeColorSet: unknown = pyBool(sessionData.free_color_set) ? sessionData.free_color_set : null;
  if (request.free_color_set !== null) freeColorSet = new Set(request.free_color_set);
  return freeColorSet;
}

/** `_resolve_relief_global_max_height` */
function resolveReliefGlobalMaxHeight(sessionData: SessionData, request: ConvertGenerateRequest): number | null {
  if (!request.enable_relief) return null;
  const heightMode = request.height_mode || "color";
  if (heightMode === "color" && request.color_height_map && Object.keys(request.color_height_map).length > 0) {
    let maximum: number | null = null;
    for (const value of Object.values(request.color_height_map) as number[]) {
      if (maximum === null || value > maximum) maximum = value;
    }
    return maximum;
  }
  if (heightMode === "heightmap") {
    if ((sessionData.heightmap_grayscale ?? null) === null) {
      throw new HTTPException(409, "Heightmap missing. Upload heightmap before puzzle generation.");
    }
    return pyFloatValue(request.heightmap_max_height || 5.0);
  }
  return null;
}

/** `_iter_puzzle_piece_results`: run bounded batches and wait for their file writes before teardown. */
async function* iterPuzzlePieceResults(
  jobs: PuzzlePieceJob[], signal: AbortSignal,
): AsyncGenerator<[PuzzlePiece, ModelWorkerResult | Error]> {
  const batchSize = Math.max(1, Math.trunc(workerPool.maxWorkers));
  for (let start = 0; start < jobs.length; start += batchSize) {
    const batchJobs = jobs.slice(start, start + batchSize);
    const results = await Promise.allSettled(batchJobs.map((job) => workerPool.submit(
      "converter.puzzle_piece", { image_path: job.imagePath, lut_path: job.lutPath, params: job.params },
    )));
    // Workers can still be writing after the client's request has left: stop only after the batch.
    if (signal.aborted) throw new TaskCancelled();
    // allSettled keeps input order even when workers finish out of order.
    for (let index = 0; index < batchJobs.length; index += 1) {
      const result = results[index]!;
      yield [batchJobs[index]!.piece, result.status === "fulfilled" ? result.value : result.reason];
    }
  }
}

const imageArrayOf = (array: NdArray): ImageArray =>
  ({ data: array.data, height: array.shape[0]!, width: array.shape[1]!, channels: array.shape[2] ?? 1 }) as ImageArray;

/** `_save_png_array` */
async function savePngArray(work: PuzzleWorkspace, name: string, array: NdArray): Promise<string> {
  await initImageCodec();
  return work.write(name, encodePng(Image.fromArray(imageArrayOf(array))));
}

/** `_save_npy_array` */
async function saveNpyArray(work: PuzzleWorkspace, name: string, array: NdArray): Promise<string> {
  return work.write(name, saveNpy(array as NpyArray));
}

/** `json.dumps` of a boundary payload: coordinates are floats, the bounding box integers. */
function boundaryJson(payload: BoundaryPayload): string {
  const ring = (points: number[][]) => points.map((point) => point.map((value) => pyFloat(value)));
  return pyJsonDumps({
    bbox_px: payload.bbox_px, polygon_px: ring(payload.polygon_px), holes_px: payload.holes_px.map(ring),
  });
}

/** An object or Map as a Map (Python dicts). */
function toMap<V>(value: unknown): Map<any, V> | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Map) return value as Map<any, V>;
  return new Map(Object.entries(value as Record<string, V>));
}

const snakeToCamel = (key: string) => key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** `MaterialSlot(**slot)` */
function toMaterialSlot(slot: Record<string, unknown>): MaterialSlot {
  return Object.fromEntries(Object.entries(slot).map(([key, value]) => [snakeToCamel(key), value])) as unknown as MaterialSlot;
}

// ---------------------------------------------------------------- routes

/** Generate a transparent puzzle overlay aligned to the current preview. */
router.post(
  "/puzzle-layout-preview", { body: PuzzleLayoutPreviewBody, response: PuzzleLayoutPreviewResponse },
  async ({ body }) => {
    const store = sessionStore;
    const registry = fileRegistry;
    const sessionData = requireSession(store, body.session_id);
    const cache = await requirePuzzleCache(sessionData, new Set(["matched_rgb", "mask_solid", "backing_mask"]));

    let layout: PuzzleLayout;
    let overlayId: string;
    try {
      let layoutCacheKey: string;
      [layout, layoutCacheKey] = await resolveLayout({
        sessionData, cache, request: body.params, store, sessionId: body.session_id,
      });
      const overlayCacheKey = tupleKey([layoutCacheKey, Boolean(body.params.labels_enabled)]);
      const cachedOverlayKey = sessionData.puzzle_overlay_cache_key;
      const cachedOverlayId = sessionData.puzzle_overlay_file_id;
      if (
        cachedOverlayKey === overlayCacheKey && typeof cachedOverlayId === "string" &&
        (await registry.resolve(cachedOverlayId)) !== null
      ) {
        overlayId = cachedOverlayId;
      } else {
        const footprint = puzzleFootprint(cache);
        const overlay = await renderPuzzleOverlay(
          layout, body.params.labels_enabled, footprint === null ? null : toMask(footprint as NdArray),
        );
        await initImageCodec();
        overlayId = await registry.registerBytes(body.session_id, encodePng(overlay), "puzzle_overlay.png");
        store.put(body.session_id, "puzzle_overlay_cache_key", overlayCacheKey);
        store.put(body.session_id, "puzzle_overlay_file_id", overlayId);
      }
    } catch (error) {
      if (isRouterHandledError(error)) handleCoreError(error, "Puzzle layout preview");
      throw error;
    }

    const warnings = [...layout.warnings];
    log.info("Puzzle layout preview generated", {
      event: "converter_puzzle_layout_preview_done",
      session_id: body.session_id,
      piece_count: layout.actualPieceCount,
      grid_cols: layout.cols,
      grid_rows: layout.rows,
      derived_piece_width_mm: layout.derivedPieceWidthMm,
      derived_piece_height_mm: layout.derivedPieceHeightMm,
      warning_count: warnings.length,
      labels_enabled: body.params.labels_enabled,
    });
    return PuzzleLayoutPreviewResponse.create({
      status: "ok",
      message: "Puzzle layout preview generated",
      overlay_url: `/api/files/${overlayId}`,
      piece_count: layout.actualPieceCount,
      grid_cols: layout.cols,
      grid_rows: layout.rows,
      derived_piece_width_mm: layout.derivedPieceWidthMm,
      derived_piece_height_mm: layout.derivedPieceHeightMm,
      warnings,
    });
  },
);

/** Generate per-piece puzzle models and assemble them into one 3MF. */
router.post(
  "/generate-puzzle", { body: PuzzleGenerateBody, response: PuzzleGenerateResponse },
  async ({ body, request: httpRequest }) => {
    // tempfile.TemporaryDirectory: every file written for this request is deleted at the end.
    const work = new PuzzleWorkspace();
    try {
      return await generatePuzzleInWorkspace(body, {
        store: sessionStore, registry: fileRegistry, work, signal: httpRequest.signal,
      });
    } catch (error) {
      if (error instanceof NotImplementedError) throw new HTTPException(501, error.message);
      throw error;
    } finally {
      await work.remove();
    }
  },
);

async function generatePuzzleInWorkspace(
  body: t.Infer<typeof PuzzleGenerateBody>,
  { store, registry, work, signal }: {
    store: SessionStore; registry: FileRegistry; work: PuzzleWorkspace; signal: AbortSignal;
  },
): Promise<PuzzleGenerateResponse> {
  const request = body.params;
  const generateParams = request.params;
  const projectRevision = await revisionBytes(generateParams.project_revision_file_id, registry);
  const [sessionData, committedContentRevision, committedSelectionRevision] = await captureGenerationSnapshot(
    store, body.session_id, {
      requestedRevision: generateParams.editor_content_revision,
      requestedSelectionRevision: generateParams.selection_revision,
      revisionMismatchDetail:
        "Visible content changed before puzzle generation started " +
        "(editor content revision mismatch); " +
        "refresh the editor state and try again.",
    },
  );
  const previewCacheRef = sessionData.preview_cache ?? null;
  const materialSelection = await requireMaterialSelection(generateParams, sessionData);
  await validateExportDeviceSelection({
    printerId: generateParams.printer_id, slicer: generateParams.slicer, nozzleSize: generateParams.nozzle_size,
    deviceProfileId: generateParams.device_profile_id, buildPlateId: generateParams.build_plate_id,
    custom3mfTemplateId: generateParams.custom_3mf_template_id,
  });
  const metadataTarget = selectMetadataTarget({
    slicer: generateParams.slicer, printerId: generateParams.printer_id, nozzleSize: generateParams.nozzle_size,
    deviceProfileId: generateParams.device_profile_id, buildPlateId: generateParams.build_plate_id,
  });
  if (generateParams.enable_fridge_magnet) {
    throw new HTTPException(422, "Puzzle mode does not support fridge magnet cavities.");
  }
  if (generateParams.add_loop) throw new HTTPException(422, "Puzzle mode does not support keychain loop generation.");
  if (request.engrave_back_labels) {
    throw new HTTPException(422,
      "Puzzle back-label engraving is not implemented yet. Disable it before generating puzzle pieces.");
  }

  const sessionMaterialSource: string = sessionData.material_source ?? "lut";
  const dynamicMaterialSettings = resolveSessionDynamicMaterialSettings({
    sessionData,
    request: generateParams as unknown as Record<string, unknown>,
    fieldsSet: t.modelFieldsSet(generateParams),
    materialSource: pyStr(sessionMaterialSource || "lut"),
    // Puzzle vector requests are deliberately rasterized to high fidelity.
    nativeSvgVector: false,
  });
  if (sessionMaterialSource === "material_archive" && dynamicMaterialSettings[0]) {
    validateUniqueDynamicMaterialSelection(sessionData.selected_materials || []);
  }

  const cacheFields = new Set(["matched_rgb", "mask_solid", "backing_mask", "preview_rgba"]);
  if (sessionMaterialSource === "material_archive") {
    cacheFields.add("quantized_image");
    cacheFields.add("material_matrix");
  }
  const cache = await requirePuzzleCache(sessionData, cacheFields);
  const heightMode = generateParams.height_mode || "color";
  validateMaterialArchiveReliefMinimumHeight({
    enableRelief: generateParams.enable_relief,
    materialSource: pyStr(sessionMaterialSource || "lut"),
    heightMode,
    colorHeightMap: generateParams.color_height_map,
    heightmapMaxHeight: generateParams.heightmap_max_height,
    sessionData,
    cache,
    cacheRef: previewCacheRef !== null && typeof previewCacheRef === "object" && !Array.isArray(previewCacheRef)
      ? previewCacheRef : null,
  });
  const compensationActive = Boolean(
    generateParams.svg_hole_compensation_enabled || pyBool(cache.svg_hole_compensation_enabled ?? false),
  );
  if (sessionMaterialSource === "material_archive" || compensationActive) {
    const [matches] = previewAnalysisParamsMatch({
      cache,
      request: generateParams,
      coreModelingMode: generateParams.modeling_mode,
      sessionMaterialSource: pyStr(sessionMaterialSource || "lut"),
      targetWidthMm: generateParams.target_width_mm,
      // Recipe edits update the committed cache without rewriting the original preview request.
      previewColorLayers: cache.color_layers ?? null,
      previewLayerHeightMm: cache.layer_height_mm ?? null,
      compareTargetWidth: compensationActive,
    });
    if (!matches) {
      throw previewSessionExpired(compensationActive
        ? "SVG hole compensation settings changed. Re-run preview before generating the puzzle."
        : "Puzzle image-analysis settings changed. Re-run preview before generating the puzzle.");
    }
  }
  let materialPuzzleAnalysis: [NdArray, NdArray, NdArray, NdArray] | null = null;
  let materialRecipeOverrides: RecipeOverride[] | null = null;
  if (sessionMaterialSource === "material_archive") {
    const previewLayerCount = dynamicMaterialSettings[0] ? dynamicMaterialSettings[2] : null;
    materialPuzzleAnalysis = requireMaterialPuzzleAnalysis(cache, previewLayerCount);
    materialRecipeOverrides = resolveRecipeOverrides(sessionData, generateParams);
  }

  const imagePath: string | null = sessionData.image_path ?? null;
  let lutPath: string | null = sessionData.lut_path ?? null;
  if (!imagePath || !(await pathExists(imagePath))) throw previewSessionExpired(SOURCE_IMAGE_UNAVAILABLE_DETAIL);
  if (sessionMaterialSource === "material_archive") {
    lutPath = "__material_archive__";
  } else if (!lutPath || !(await nativeFileExists(lutPath))) {
    throw previewSessionExpired(LUT_DATA_UNAVAILABLE_DETAIL);
  }

  let layout: PuzzleLayout;
  let sourceRgba: NdArray;
  let matchedRgb: NdArray;
  try {
    [layout] = await resolveLayout({ sessionData, cache, request, store, sessionId: body.session_id });
    sourceRgba = getSourceRgba(cache);
    if ((cache.matched_rgb ?? null) === null) throw new ValueError("Preview cache missing matched_rgb for puzzle generation.");
    matchedRgb = cache.matched_rgb;
  } catch (error) {
    if (isRouterHandledError(error)) handleCoreError(error, "Puzzle generation setup");
    throw error;
  }

  if (materialPuzzleAnalysis !== null && !sameShape(sourceRgba.shape.slice(0, 2), materialPuzzleAnalysis[0].shape.slice(0, 2))) {
    throw previewSessionExpired(MATERIAL_PUZZLE_ANALYSIS_UNAVAILABLE_DETAIL);
  }

  const freeColorSet = resolveFreeColorSet(sessionData, generateParams);
  const reliefGlobalMaxHeight = resolveReliefGlobalMaxHeight(sessionData, generateParams);
  const commonWorkerParams = buildCommonGenerationParams(generateParams);
  if (materialPuzzleAnalysis === null) {
    const [colorLayers, layerHeightMm] = resolveEffectiveCachedLayerSettings({
      cache, request: generateParams,
      previewColorLayers: cache.color_layers ?? null,
      previewLayerHeightMm: cache.layer_height_mm ?? null,
    });
    Object.assign(commonWorkerParams, { color_layers: colorLayers, layer_height_mm: layerHeightMm });
  }

  const coreModelingMode: string = generateParams.modeling_mode === ModelingMode.VECTOR
    ? ModelingMode.HIGH_FIDELITY : generateParams.modeling_mode;
  const heightmapGrayscale = sessionData.heightmap_grayscale ?? null;

  const warnings = [...layout.warnings];

  const sid = body.session_id;
  const baseNameStem = splitextStem(baseName(imagePath)) || "puzzle";
  const selectedMaterials: unknown[] = sessionMaterialSource === "material_archive"
    ? [...(sessionData.selected_materials || [])] : [];
  // All piece inputs below come from the detached session/cache snapshot; reject a stale generation first.
  await assertEditorSnapshotCurrent(store, body.session_id, committedContentRevision, {
    expectedSelectionRevision: committedSelectionRevision,
  });
  let materialsDir: string | null = sessionData.project_materials_dir ?? null;
  try {
    if (materialPuzzleAnalysis === null) {
      lutPath = await snapshotPuzzleLut(lutPath!, work, store.getTempFilePaths(sid), cache.lut_metadata ?? null);
    } else if (materialsDir !== null) {
      materialsDir = await copyMaterialsDirectory(materialsDir, work);
    }
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError) {
      log.warning("Puzzle input snapshot failed", {
        event: "converter_puzzle_snapshot_failed",
        session_id: sid,
        error_type: error.name,
        error_message: error.message,
      });
      throw previewSessionExpired("Puzzle color resources are unavailable. Re-run preview before generating.");
    }
    throw error;
  }
  const pieceJobs: PuzzlePieceJob[] = [];
  let skippedTransparentCount = 0;
  let skippedCellsCount = 0;

  log.info("Puzzle generation started", {
    event: "converter_puzzle_generate_init",
    session_id: sid,
    piece_count: layout.actualPieceCount,
    grid_cols: layout.cols,
    grid_rows: layout.rows,
    max_workers: workerPool.maxWorkers,
    material_source: sessionMaterialSource,
  });

  const backingMask: NdArray | null = cache.backing_mask ?? null;
  for (const piece of layout.pieces) {
    const assets = preparePieceWorkerAssets(sourceRgba, matchedRgb, piece, {
      modelingMode: coreModelingMode,
      backingMask,
      ...(materialPuzzleAnalysis !== null
        ? {
          maskSolid: materialPuzzleAnalysis[1],
          quantizedImage: materialPuzzleAnalysis[2],
          materialMatrix: materialPuzzleAnalysis[3],
        }
        : {}),
    });
    if (!assets.hasPrintableCells) {
      const hasBacking = assets.backingMask !== null && assets.backingMask.data.some((value) => value !== 0);
      let hasAlpha = false;
      for (let i = 3; i < assets.rgba.data.length; i += 4) if (assets.rgba.data[i]! >= MIN_PRINTABLE_ALPHA) hasAlpha = true;
      if (hasBacking || hasAlpha) skippedCellsCount += 1;
      else skippedTransparentCount += 1;
      continue;
    }

    const piecePrefix = `puzzle_${piece.label}_`;
    const pieceImagePath = await savePngArray(work, `${piecePrefix}source.png`, assets.rgba);
    const pieceMatchedPath = await saveNpyArray(work, `${piecePrefix}colors.npy`, assets.matchedRgb);
    const pieceBoundaryPath = await work.write(`${piecePrefix}boundary.json`, boundaryJson(assets.boundaryPayload));

    const workerParams: Record<string, unknown> = {
      ...commonWorkerParams,
      // Apply printhead assignment and tower placement to the assembled plate.
      external_spool_material: null,
      enable_wipe_tower_auto_placement: false,
      export_only_3mf_path: `piece-${piece.label}.3mf`,
      target_width_mm: piece.bboxMm[2] - piece.bboxMm[0],
      add_loop: false,
      loop_pos: null,
      loop_angle: 0.0,
      loop_offset_x: 0.0,
      loop_offset_y: 0.0,
      loop_position_preset: null,
      modeling_mode: coreModelingMode,
      // Piece PNGs already contain the confirmed SVG compensation.
      svg_hole_compensation_enabled: false,
      replacement_regions: null,
      height_mode: heightMode,
      free_color_set: freeColorSet,
      matched_rgb_path: pieceMatchedPath,
      piece_boundary_geometry_path: pieceBoundaryPath,
      disable_material_dilation: true,
      center_on_bed: false,
      relief_global_max_height: reliefGlobalMaxHeight,
      material_dynamic_layer_count_enabled: dynamicMaterialSettings[0],
      material_min_layer_count: dynamicMaterialSettings[1],
      material_max_layer_count: dynamicMaterialSettings[2],
      material_delta_e00_tolerance: dynamicMaterialSettings[3],
    };
    if (assets.backingMask !== null) workerParams.backing_mask_path = await saveNpyArray(work, `${piecePrefix}backing.npy`, assets.backingMask);
    if (materialPuzzleAnalysis !== null) {
      if (assets.maskSolid === null || assets.quantizedImage === null || assets.materialMatrix === null) {
        throw new RuntimeError("Material puzzle worker assets were not prepared.");
      }
      workerParams.mask_solid_path = await saveNpyArray(work, `${piecePrefix}solid.npy`, assets.maskSolid);
      workerParams.quantized_image_path = await saveNpyArray(work, `${piecePrefix}quantized.npy`, assets.quantizedImage);
      workerParams.material_matrix_path = await saveNpyArray(work, `${piecePrefix}materials.npy`, assets.materialMatrix);
      workerParams.reuse_preview_analysis = REQUIRED_PREVIEW_ANALYSIS_REUSE;
      const exceedsSelection = () => {
        const solid = truthy(assets.maskSolid!);
        const matrix = assets.materialMatrix!;
        const layers = matrix.shape[2]!;
        const count = BigInt(selectedMaterials.length);
        for (let i = 0; i < solid.length; i += 1) {
          if (!solid[i]) continue;
          for (let z = 0; z < layers; z += 1) if (BigInt(matrix.data[i * layers + z]!) >= count) return true;
        }
        return false;
      };
      if (materialRecipeOverrides && materialRecipeOverrides.length > 0) {
        let pieceOverrideMasks: Map<string, NdArray>;
        try {
          // Committed overrides resolve ONLY to their applied-time snapshot when the session carries snapshot
          // capability; live masks serve only legacy sessions without the snapshot key.
          const liveRegionMasks = sessionData.selected_region_masks;
          const liveRegionDict = toMap<unknown>(
            liveRegionMasks !== null && typeof liveRegionMasks === "object" ? liveRegionMasks : null,
          ) ?? new Map();
          const appliedMaskSnapshot = sessionData[RECIPE_OVERRIDE_APPLIED_MASKS_KEY];
          const appliedSnapshotDict = toMap<unknown>(
            appliedMaskSnapshot !== null && typeof appliedMaskSnapshot === "object" ? appliedMaskSnapshot : null,
          ) ?? new Map();
          const hasSnapshotCapability = Object.hasOwn(sessionData, RECIPE_OVERRIDE_APPLIED_MASKS_KEY);
          const mergedRegionMasks = new Map<string, NdArray>();
          for (const overrideItem of materialRecipeOverrides) {
            const overrideRegionId = pyStr((overrideItem as Record<string, unknown>).region_id || "").trim();
            if (!overrideRegionId) throw new ValueError("material puzzle recipe override is missing region_id");
            if (mergedRegionMasks.has(overrideRegionId)) continue;
            if (hasSnapshotCapability) {
              const snapshotEntry = unpackAppliedRegionMask(appliedSnapshotDict.get(overrideRegionId) ?? null);
              if (snapshotEntry === null) {
                throw new ValueError(
                  `material puzzle committed recipe override mask is missing or invalid: ${overrideRegionId}`);
              }
              mergedRegionMasks.set(overrideRegionId, snapshotEntry as NdArray);
            } else if (isNdArray(liveRegionDict.get(overrideRegionId))) {
              mergedRegionMasks.set(overrideRegionId, liveRegionDict.get(overrideRegionId) as NdArray);
            }
          }
          pieceOverrideMasks = preparePieceRecipeOverrideMasks({
            regionMasks: mergedRegionMasks,
            recipeOverrides: materialRecipeOverrides,
            piece,
            sourceShape: materialPuzzleAnalysis[1].shape,
            targetSize: [assets.maskSolid.shape[1]!, assets.maskSolid.shape[0]!],
            pieceSolidMask: assets.maskSolid,
          });
        } catch (error) {
          if (error instanceof PyTypeError || error instanceof ValueError) {
            throw previewSessionExpired("Material puzzle recipe-override analysis is incomplete. " +
              "Re-run preview before generating puzzle pieces.");
          }
          throw error;
        }
        workerParams.recipe_overrides = materialRecipeOverrides.map(serializeRecipeOverrideForWorker);
        if (pieceOverrideMasks.size > 0) {
          const masksPath = await work.write(
            `${piecePrefix}override_masks.npz`, saveRecipeOverrideMasks(pieceOverrideMasks as Map<string, NpyArray>),
          );
          workerParams.recipe_override_masks_path = masksPath;
        } else if (exceedsSelection()) {
          throw previewSessionExpired("Material puzzle virtual-material metadata is incomplete. " +
            "Re-run preview before generating puzzle pieces.");
        }
      } else if (exceedsSelection()) {
        throw previewSessionExpired("Material puzzle virtual-material metadata is unavailable. " +
          "Re-run preview before generating puzzle pieces.");
      }
    }
    if (sessionMaterialSource === "material_archive") {
      workerParams.materials_dir = materialsDir;
      workerParams.material_source = "material_archive";
      workerParams.selected_materials = selectedMaterials;
      // A committed manual recipe can extend the matrix beyond the original preview request's layer count.
      workerParams.material_layer_count = assets.materialMatrix!.shape[2];
      workerParams.material_layer_height_mm = cache.layer_height_mm ?? null;
      workerParams.material_grid_resolution = sessionData.material_grid_resolution ?? null;
      const requestedBackingIndex = generateParams.material_backing_material_index !== null
        ? generateParams.material_backing_material_index
        : (sessionData.material_backing_material_index ?? null);
      workerParams.material_backing_material_index = resolveMaterialBackingIndex(selectedMaterials, requestedBackingIndex);
    }
    log.debug("Puzzle hybrid boundary enabled", {
      event: "converter_puzzle_hybrid_boundary_enabled", session_id: sid, piece_label: piece.label,
    });

    if (generateParams.enable_relief && heightMode === "heightmap") {
      if (heightmapGrayscale === null) {
        throw new HTTPException(409, "Heightmap missing. Upload heightmap before puzzle generation.");
      }
      const heightmap = heightmapAsNdArray(heightmapGrayscale);
      const pieceHeightmap = resizePieceArrayNearest(cropArray(heightmap, assets.bboxPx), [
        assets.rgba.shape[1]!, assets.rgba.shape[0]!,
      ]);
      workerParams.heightmap_path = await savePngArray(work, `${piecePrefix}heightmap.png`, pieceHeightmap);
    }

    // Copy the parameters so a later session edit cannot change a bound piece request.
    pieceJobs.push({ piece, imagePath: pieceImagePath, lutPath: lutPath!, params: deepCopy(workerParams) });
  }

  if (skippedTransparentCount) warnings.push(`Skipped ${skippedTransparentCount} fully transparent puzzle pieces.`);
  if (skippedCellsCount) warnings.push(`Skipped ${skippedCellsCount} puzzle pieces without printable cells.`);

  const successfulEntries: [PuzzlePiece, string, boolean, number][] = [];
  const errors: string[] = [];
  for await (const [piece, result] of iterPuzzlePieceResults(pieceJobs, signal)) {
    if (!(result instanceof Error)) {
      for (const path of [result.threemf_path, result.glb_path]) if (path) work.files.push(path);
    }
    try {
      if (result instanceof Error) throw result;
      const threemfPath = result.threemf_path;
      if (threemfPath && (await pathExists(threemfPath))) {
        const xMirrored = result.x_mirrored;
        const mirrorSpanMm = result.mirror_span_mm;
        if (
          typeof xMirrored !== "boolean" || typeof mirrorSpanMm !== "number" || !Number.isFinite(mirrorSpanMm) ||
          mirrorSpanMm <= 0.0
        ) {
          errors.push(`${piece.label}: export transform metadata unavailable`);
        } else {
          successfulEntries.push([piece, threemfPath, xMirrored, mirrorSpanMm]);
        }
      } else {
        errors.push(`${piece.label}: ${result.status_msg ?? "unknown"}`);
      }
    } catch (error) {
      if (error instanceof TimeoutError) {
        errors.push(`${piece.label}: ${error.message || error.name}`);
      } else if (error instanceof DynamicMaterialCandidateError || error instanceof DynamicMaterialSolverError) {
        handleCoreError(error, "puzzle piece generation");
      } else if (EXPORT_INPUT_ERRORS.some((cls) => error instanceof cls)) {
        throw toHttpException(error, "puzzle piece layout");
      } else if (error instanceof BrokenProcessPool) {
        log.error("Puzzle worker process failed", {
          event: "converter_puzzle_generate_failed",
          session_id: sid,
          stage: "generate_piece",
          piece_label: piece.label,
          error_type: error.name,
          error_message: error.message,
          error,
        });
        throw withCause(new HTTPException(503, PUZZLE_PIECE_GENERATION_FAILED_DETAIL), error);
      } else if (isRouterHandledError(error)) {
        errors.push(`${piece.label}: ${error.message}`);
      } else {
        throw error;
      }
    }
  }

  if (errors.length > 0) {
    log.error("Puzzle piece generation failed", {
      event: "converter_puzzle_generate_failed",
      session_id: sid,
      stage: "generate_piece",
      error_type: "puzzle_piece_generation_failed",
      error_message: errors.slice(0, 5).join("; "),
    });
    throw new HTTPException(500, PUZZLE_PIECE_GENERATION_FAILED_DETAIL);
  }

  if (successfulEntries.length === 0) throw new HTTPException(422, "Puzzle generation produced no printable pieces.");

  await assertEditorSnapshotCurrent(store, body.session_id, committedContentRevision, {
    expectedSelectionRevision: committedSelectionRevision, allowMissingSession: true,
  });

  const pieceSources: PuzzlePiece3MFSource[] = successfulEntries.map(([piece, threemfPath, xMirrored, mirrorSpanMm]) => ({
    label: piece.label,
    threemfPath,
    offsetXMm: xMirrored ? layout.totalWidthMm - piece.bboxMm[0] - mirrorSpanMm : piece.bboxMm[0],
    offsetYMm: layout.totalHeightMm - piece.bboxMm[3],
  }));

  let previewColors: unknown = cache.preview_colors ?? null;
  let slotNames: unknown = cache.slot_names ?? null;
  const colorConf: Record<string, unknown> = pyBool(cache.color_conf) ? cache.color_conf : {};
  if (previewColors === null || slotNames === null) {
    previewColors = colorConf.preview ?? null;
    slotNames = colorConf.slots ?? null;
  }
  const slotIndexByName = pyBool(colorConf.map)
    ? toMap<number>(colorConf.map)
    : new Map(((slotNames as string[] | null) ?? []).map((name, index) => [name, index]));

  await initImageCodec();
  const overview = await renderAssemblyOverview(imageArrayOf(sourceRgba), layout, request.labels_enabled, {
    visibilityMask: backingMask === null ? null : toMask(backingMask),
  });
  const overviewPngBytes = encodePng(overview);

  let downloadPath: string | null = null;
  let combinedRegistered = false;
  let downloadId: string;
  try {
    const pieceSlots: MaterialSlot[][] = [];
    for (const pieceSource of pieceSources) {
      const slots = await batchExtractSlotsFrom3mf(pieceSource.threemfPath as string, metadataTarget);
      pieceSlots.push(slots.map((slot) => toMaterialSlot(slot)));
    }
    const materials = (materialSelection.materials ?? []) as Record<string, any>[];
    downloadPath = await assemblePuzzle3mf({
      pieceSources,
      pieceSlots,
      outputPath: "combined.3mf",
      slotNames: slotNames as string[] | null,
      previewColors: toMap(previewColors),
      slotIndexByName,
      printerId: generateParams.printer_id,
      nozzleSize: generateParams.nozzle_size,
      deviceProfileId: generateParams.device_profile_id,
      buildPlateId: generateParams.build_plate_id,
      overviewPngBytes,
      metadataTarget,
      materialTypes: new Map(materials.map((material) => [material.name, material.material_type])),
      externalSpoolMaterial: generateParams.external_spool_material,
      nativeFilamentProfiles: new Map(materials.filter((material) => pyBool(material.selected_profile_name))
        .map((material) => [material.name, material.selected_profile_name])),
      enableWipeTowerAutoPlacement: generateParams.enable_wipe_tower_auto_placement,
    });
    await assertEditorSnapshotCurrent(store, body.session_id, committedContentRevision, {
      expectedSelectionRevision: committedSelectionRevision, allowMissingSession: true,
    });
    for (const warningCode of await readWipeTowerPlacementWarnings(downloadPath)) {
      if (!warnings.includes(warningCode)) warnings.push(warningCode);
    }
    if (projectRevision !== null) {
      const { embedProjectInGeneratedFile } = await import("../../../core/projects/export");
      const embedded = await embedProjectInGeneratedFile(downloadPath, projectRevision);
      if (embedded !== downloadPath) await removeTempPath(downloadPath);
      downloadPath = embedded;
    }
    downloadId = await registry.registerPath(crypto.randomUUID(), downloadPath, `${baseNameStem}_puzzle.3mf`, {
      ttlSeconds: BATCH_DOWNLOAD_TTL_SECONDS,
    });
    combinedRegistered = true;
  } catch (error) {
    if (EXPORT_INPUT_ERRORS.some((cls) => error instanceof cls)) throw toHttpException(error, "puzzle 3MF layout");
    if (isRouterHandledError(error) || error instanceof MergedWriteError) {
      log.error("Puzzle 3MF assembly failed", {
        event: "converter_puzzle_assembly_failed",
        session_id: sid,
        stage: "assemble",
        error_type: error.name,
        error_message: PUZZLE_ASSEMBLY_FAILED_DETAIL,
        error,
      });
      throw withCause(new HTTPException(500, PUZZLE_ASSEMBLY_FAILED_DETAIL), error);
    }
    throw error;
  } finally {
    if (!combinedRegistered) await removeTempPath(downloadPath);
  }

  log.info("Puzzle 3MF generated", {
    event: "converter_puzzle_generate_done",
    session_id: sid,
    piece_count: successfulEntries.length,
    grid_cols: layout.cols,
    grid_rows: layout.rows,
    warning_count: warnings.length,
    skipped_transparent_count: skippedTransparentCount,
    download_id: downloadId,
  });
  return PuzzleGenerateResponse.create({
    status: "ok",
    message: `Generated ${successfulEntries.length} puzzle pieces into a single 3MF`,
    download_url: `/api/files/${downloadId}`,
    threemf_disk_path: null,
    piece_count: successfulEntries.length,
    grid_cols: layout.cols,
    grid_rows: layout.rows,
    warnings,
    editor_content_revision: committedContentRevision,
    selection_revision: committedSelectionRevision,
  });
}

/** `os.path.exists` for a storage path; invalid paths do not exist. */
async function pathExists(path: string): Promise<boolean> {
  try {
    return await fileExists(path);
  } catch (error) {
    if (error instanceof OSError) return false;
    throw error;
  }
}

/** The session heightmap (a NumPy array in Python) as an array. */
function heightmapAsNdArray(value: unknown): NdArray {
  if (isNdArray(value)) return value;
  const image = value as ImageArray;
  const shape = image.channels === 1 ? [image.height, image.width] : [image.height, image.width, image.channels];
  return { dtype: "uint8", shape, data: image.data } as NdArray;
}
