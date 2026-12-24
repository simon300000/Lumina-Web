// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/replace.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Step A of the port: source-color-pick, color-highlight, region-detect, GET selection/{session_id},
// POST selection/mutate, GET editor-commit/{session_id}/{operation_id}, free-colors and replacement-history.
// Reference: tools/oracle/gen_converter_replace_a.py (rules at its top).
//
// Python holds threading.RLocks; here the session locks of engine/session_lock.ts are held for the whole route,
// and their tokens are passed to the helpers that lock again. `_preview_cache_transaction` restores the fields of
// its private cache view after an error; the view is a copy that is dropped after an error here, so that step is
// not needed.
import { ColorMerger } from "../../../core/color_merger";
import { ColorReplacementManager } from "../../../core/color_replacement";
import { captureColorScope } from "../../../core/color_replay_scope";
import { colorsWithinDeltaE, parseHexColor } from "../../../core/color_similarity";
import { DEFAULT_GRID_RESOLUTION, loadMaterialSolverCacheWithFallback } from "../../../core/material_cache";
import { MITM_MAX_LAYER_COUNT, predictMaterialRecipeSrgb, solveImageColorsOptimal } from "../../../core/material_color_solver";
import { DynamicMaterialCandidateError } from "../../../core/material_dynamic_errors";
import { rebuildDynamicMaterialAfterReplacement } from "../../../core/material_dynamic_replacement";
import { recomputeDynamicMaterialBenefitCurve } from "../../../core/pipeline/material_dynamic_layers";
import { loadSolverRuntime } from "../../../core/material_lut_provider";
import {
  inferMaterialArchiveBaseChannelIdx, loadMultipleMaterials, materialOutputNames, withIndependentBacking,
} from "../../../core/material_lut_synthesis";
import { extractColorPalette } from "../../../core/pipeline/pipeline_utils";
import { LUTMetadata, paletteEntry } from "../../../config/lut_metadata";
import { predictRecipeColor } from "../../../core/predictive_lut";
import { convertRecipeBetweenOrders, normalizeLayerOrder, padRecipeToLayerCount } from "../../../core/recipe_order";
import {
  type VirtualMaterial, buildVirtualMaterialRegistry, extendVirtualPalette, physicalPaletteLength,
} from "../../../core/recipe_virtual_materials";
import { isAllocationError } from "../../../core/errors";
import { LUTManager } from "../../../utils/lut_manager";
import { requantizeGradientRegions } from "../../../core/gradient_region_requantize";
import { REGION_ID_ENCODING_MULTIPLIER } from "../../../core/gradient_group_analyzer";
import type { NdArray } from "../../../core/ndarray";
import {
  EOFError, IndexError, KeyError, OSError, PyTypeError, RuntimeError, ValueError,
} from "../../../engine/errors";
import { HTTPException, HttpResponse, jsonResponse, withCause } from "../../../engine/http";
import { editorProjectError, previewSessionExpired } from "../../errors";
import * as t from "../../../engine/schema";
import { fileExists, readFileBytes } from "../../../engine/storage";
import { initImageCodec, openImageAsync } from "../../../lib/pillow_open";
import { APIRouter } from "../../../engine/router";
import type { LockToken } from "../../../engine/session_lock";
import { pyRound } from "../../../lib/py_builtins";
import { COLOR_RGB2LAB, type OpenCV, loadOpenCV } from "../../../wasm/opencv";
import { fileRegistry, sessionStore, workerPool } from "../../dependencies";
import { dynamicMaterialResultFromCache } from "../../dynamic_material_response";
import { lutPathExists } from "../../lut_path";
import { decodeEditorProject, writeEditorProject } from "../../editor_project";
import {
  EditorCommitReplayError, advanceEditorContentRevision, beginEditorCommit, failEditorCommit,
  getEditorCommitReceipt, getEditorContentRevision, publishEditorCommit,
} from "../../editor_commit";
import type { FileRegistry } from "../../file_registry";
import {
  PreviewCacheRevisionConflict, getPreviewCacheMetadata, hydratePreviewCache, isPreviewCacheArtifactRef,
  deepCopy, persistPreviewCache, previewCacheTransaction,
} from "../../preview_cache_artifacts";
import {
  REPLACEMENT_CACHE_METADATA_FIELDS, type Checkpoint, canRedo, canUndo, pushReplacementCheckpoint, replacementHistoryLock, restoreFromHistory,
  restoreReplacementCheckpoint,
  snapshotReplacementState, snapshotSelectionState,
} from "../../replacement_history";
import {
  ColorReplaceResponse, MergePreviewResponse, RecipeOverrideApplyResponse, RecipePredictResponse, RegionRecipeResponse,
  ResetReplacementsResponse,
} from "../../schemas/responses";
import {
  ColorHighlightRequest, ColorMergePreviewRequest, ColorReplaceBatchRequest, ColorReplaceRequest,
  RecipeOverrideApplyRequest, RecipePredictRequest, RegionRecipeRequest, RegionReplaceBatchRequest, RegionReplaceRequest,
  RegionReplaceResponse, RegionRequantizeRequest, ResetReplacementsRequest, ColorHighlightResponse, EditorCommitStatusResponse, FreeColorMutationRequest,
  FreeColorMutationResponse, RegionDetectRequest, RegionDetectResponse, ReplacementHistoryRequest,
  ReplacementHistoryResponse, SelectionDocumentResponse, SelectionMutationRequest, SourceColorPickRequest,
  SourceColorPickResponse,
} from "../../schemas/converter";
import {
  RECIPE_OVERRIDE_APPLIED_MASKS_KEY, getSelectionMask, packAppliedRegionMask, resolveRecipeOverrideMasks, resolveSelectionMask, getSelectionRevision, mutateBrushStrokesAdd, mutateColorRangeToggle, mutateColorsSet,
  mutatePointRemove, mutatePointToggle, mutateSameColorRemove, mutateSameColorToggle, persistSelectionMask,
  selectionLock, selectionSummary, syncSelectionContentGeneration,
} from "../../selection_state";
import type { SessionData, SessionStore } from "../../session_store";
import { getLogger } from "../../structured_logging";
import {
  VISIBLE_REGION_CACHE_KEY, type VisibleRegionCache, buildVisibleRegionComponentCache, componentMask,
  detectSingleComponentAtPoint, ensureComponentContours, getComponentAt, getValidVisibleRegionCache,
  getVisibleRegionCacheBuildLock, getVisibleRegionGeneration, invalidateVisibleRegionCache,
  scheduleVisibleRegionCachePrewarm, storeVisibleRegionComponentCache, visibleRegionInput,
} from "../../visible_region_cache";
import { scheduleGlbBuild } from "./async_glb";
import {
  GRADIENT_REGION_METADATA_STALE_DETAIL, GRADIENT_REGION_METADATA_UNAVAILABLE_DETAIL, MATCHED_COLORS_UNAVAILABLE_DETAIL,
  MATERIAL_SOLVER_CACHE_UNAVAILABLE_DETAIL, PREVIEW_CACHE_INVALID_DETAIL, REGION_SELECTION_REQUIRED_DETAIL,
  ensureMaterialMatrixSignedCapacity, recomputeGradientGroupsIntoSession, resolveMaterialBackingIndex,
  PREVIEW_CACHE_UNAVAILABLE_DETAIL, handleCoreError, imageToPngBytes, isRouterHandledError, loadSessionLutRuntime,
  lutRowIndicesForColors, requireSession,
} from "./common";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.replace");

const PREVIEW_CACHE_TRANSACTION_UNAVAILABLE_DETAIL =
  "Preview cache is unavailable. Re-run preview before changing replacement colors.";
export const CONVERTER_REPLACE_CACHE_CONFLICT_DETAIL =
  "Preview cache changed while replacement tools were running. Re-run preview and try again.";

/** `except (OSError, ValueError, TypeError, KeyError, EOFError)` around loading the preview cache. */
const isTransactionEnterError = (error: unknown): boolean =>
  error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError
  || error instanceof EOFError;

/** `except REPLACE_HANDLED_ERRORS` */
const isReplaceHandledError = (error: unknown): error is Error =>
  isRouterHandledError(error) || error instanceof IndexError;

let openCV: Promise<OpenCV> | null = null;
function sharedOpenCV(): Promise<OpenCV> {
  openCV ??= loadOpenCV().catch((error: unknown) => {
    openCV = null;
    throw error;
  });
  return openCV;
}

/** The names of all physical slots of a session: the selected materials, and an independent backing after them. */
const physicalMaterialNames = (sessionData: SessionData): string[] =>
  materialOutputNames(sessionData.selected_materials as string[] | null, sessionData.material_backing_material_dir_name);

// ---------------------------------------------------------------- arrays

interface View {
  shape: number[];
  data: ArrayLike<number>;
  dtype?: string;
}

/** A NumPy-style array, or an ImageArray of the pipeline, as shape and data. */
function view(value: unknown): View | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, any>;
  if (Array.isArray(v.shape) && ArrayBuffer.isView(v.data)) return { shape: v.shape, data: v.data as unknown as ArrayLike<number>, dtype: v.dtype };
  if (typeof v.height === "number" && typeof v.width === "number" && ArrayBuffer.isView(v.data)) {
    const channels = v.channels ?? 1;
    const data = v.data as unknown as ArrayLike<number>;
    return { shape: channels === 1 && data.length === v.height * v.width ? [v.height, v.width] : [v.height, v.width, channels], data };
  }
  return null;
}

/** `np.asarray(value, dtype=bool)` of a 2-D mask, as 0/1 bytes. */
function boolMask(value: View): Uint8Array {
  const out = new Uint8Array(value.data.length);
  for (let i = 0; i < out.length; i++) out[i] = Number(value.data[i]) ? 1 : 0;
  return out;
}

/** The first three channels as uint8 (H, W, 3). */
function rgb3(value: View): NdArray<"uint8"> {
  const [height, width, channels] = value.shape as [number, number, number];
  const out = new Uint8Array(height * width * 3);
  for (let p = 0; p < height * width; p++) {
    for (let c = 0; c < 3; c++) out[3 * p + c] = Number(value.data[p * channels + c]) & 0xff;
  }
  return { dtype: "uint8", shape: [height, width, 3], data: out };
}

function rgbPixelToHex(value: View, index: number): string {
  const channels = value.shape[2]!;
  if (channels < 3) throw new ValueError("RGB pixel must contain at least three channels.");
  const hex = (c: number) => Math.trunc(Math.min(Math.max(Number(value.data[index * channels + c]), 0), 255))
    .toString(16).padStart(2, "0");
  return `#${hex(0)}${hex(1)}${hex(2)}`;
}

const sameShape2 = (a: readonly number[], h: number, w: number) => a.length === 2 && a[0] === h && a[1] === w;

// ---------------------------------------------------------------- preview cache

/** `_require_preview_cache_fields` */
async function requirePreviewCacheFields(sessionData: SessionData, fields: Iterable<string>): Promise<Record<string, any>> {
  const cache: unknown = sessionData.preview_cache ?? null;
  if (cache === null) throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  if (typeof cache !== "object" || Array.isArray(cache) || cache instanceof Map) {
    throw previewSessionExpired(PREVIEW_CACHE_INVALID_DETAIL);
  }
  if (!isPreviewCacheArtifactRef(cache)) return cache as Record<string, any>;
  const loaded = getPreviewCacheMetadata(cache);
  try {
    Object.assign(loaded, await hydratePreviewCache(cache, { fields, mmapMode: "r" }));
  } catch (error) {
    if (isTransactionEnterError(error)) {
      throw previewSessionExpired("Preview cache is unavailable. Re-run preview before using replacement tools.");
    }
    throw error;
  }
  return loaded;
}

/** `_render_masked_preview_bytes` */
async function renderMaskedPreviewBytes(rgb: View, maskSolid: View): Promise<Uint8Array> {
  const [h, w] = rgb.shape as [number, number];
  if (!sameShape2(maskSolid.shape, h, w)) throw new ValueError("mask_solid shape must match RGB preview dimensions.");
  const mask = boolMask(maskSolid);
  const channels = rgb.shape[2]!;
  const out = new Uint8Array(h * w * 4);
  for (let p = 0; p < h * w; p++) {
    if (!mask[p]) continue;
    for (let c = 0; c < 3; c++) out[4 * p + c] = Number(rgb.data[p * channels + c]) & 0xff;
    out[4 * p + 3] = 255;
  }
  return imageToPngBytes({ dtype: "uint8", shape: [h, w, 4], data: out });
}

/** `_render_styled_preview_bytes`: also stores the new preview_rgba in the cache. */
async function renderStyledPreviewBytes(replacedRgb: View, cache: Record<string, any>): Promise<Uint8Array> {
  const [h, w] = replacedRgb.shape as [number, number];
  const maskView = view(cache.mask_solid);
  const mask = maskView ? boolMask(maskView) : null;
  const channels = replacedRgb.shape[2]!;
  const out = new Uint8Array(h * w * 4);
  for (let p = 0; p < h * w; p++) {
    if (mask && !mask[p]) continue;
    for (let c = 0; c < 3; c++) out[4 * p + c] = Number(replacedRgb.data[p * channels + c]) & 0xff;
    out[4 * p + 3] = 255;
  }
  const rgba: NdArray<"uint8"> = { dtype: "uint8", shape: [h, w, 4], data: out };
  cache.preview_rgba = { ...rgba, data: out.slice() };
  return imageToPngBytes(rgba);
}

function dirtyArrayFields(cache: Record<string, any>, ...names: string[]): Set<string> {
  return new Set(names.filter((name) => view(cache[name]) !== null && "shape" in (cache[name] as object)));
}

/** `_schedule_glb_build_best_effort` */
function scheduleGlbBuildBestEffort(
  sessionId: string, store: SessionStore, registry: FileRegistry, persistedCache: Record<string, any>,
): string | null {
  try {
    return scheduleGlbBuild(sessionId, store, registry, persistedCache);
  } catch (error) {
    log.warning("Preview GLB build could not be scheduled", {
      event: "converter_glb_schedule_failed", session_id: sessionId,
      error_type: (error as Error).name, error_message: (error as Error).message,
    });
    return null;
  }
}

// ---------------------------------------------------------------- editor commits and history

/** `_mark_editor_commit_failed_if_unpublished` */
function markEditorCommitFailedIfUnpublished(
  sessionId: string, store: SessionStore, sessionData: SessionData | null, operationId: string | null,
  cachePublished: boolean, errorType: string,
): void {
  if (sessionData === null || !operationId || cachePublished || errorType === "EditorCommitReplayError") return;
  try {
    failEditorCommit(sessionId, store, sessionData, { operationId, errorType });
  } catch (error) {
    log.warning("Could not mark editor commit failed", {
      event: "editor_commit_fail_mark_failed", session_id: sessionId, operation_id: operationId,
      error_type: (error as Error).name,
    });
  }
}

const errorType = (error: unknown) =>
  error instanceof EditorCommitReplayError ? "EditorCommitReplayError" : (error as Error).name;

/** `_replacement_selection_lock`: replacement history, then selection. */
function replacementSelectionLock<T>(sessionId: string, fn: (history: LockToken, selection: LockToken) => Promise<T>) {
  return replacementHistoryLock(sessionId).run((history) =>
    selectionLock(sessionId).run((selection) => fn(history, selection)));
}

const historyFlags = (sessionData: SessionData | null) => ({
  can_undo: canUndo(sessionData), can_redo: canRedo(sessionData),
});

function dictItems(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => item !== null && typeof item === "object" && !Array.isArray(item))
    .map((item) => ({ ...item }));
}

const currentReplacementRegions = (sessionData: SessionData) => dictItems(sessionData.replacement_regions ?? []);
const currentRecipeOverrides = (sessionData: SessionData) => dictItems(sessionData.recipe_overrides ?? []);

function freeColorList(sessionData: SessionData): string[] {
  const value: unknown = sessionData.free_color_set;
  const items = value instanceof Set ? [...value] : Array.isArray(value) ? value : [];
  return items.map((item) => String(item).replaceAll("#", "").toLowerCase()).sort();
}

const intOrZero = (value: unknown) => (value ? Math.trunc(Number(value)) : 0);

/** `_editor_commit_result` */
function editorCommitResult(
  sessionData: SessionData,
  { cache = null, previewUrl = null, previewGlbUrl }: {
    cache?: Record<string, any> | null; previewUrl?: string | null; previewGlbUrl?: string | null;
  } = {},
): Record<string, unknown> {
  const replacementRegions: Record<string, unknown>[] = [];
  for (const item of currentReplacementRegions(sessionData)) {
    const matchedHex = item.matched_hex || item.selected_color || item.quantized_hex;
    const replacementHex = item.replacement_hex || item.replacement_color;
    if (typeof matchedHex !== "string" || typeof replacementHex !== "string") continue;
    const quantizedHex = item.quantized_hex || matchedHex;
    replacementRegions.push({
      quantized_hex: String(quantizedHex), matched_hex: matchedHex, replacement_hex: replacementHex,
      ...(item.source_scope ? { source_scope: item.source_scope } : {}),
    });
  }
  const result: Record<string, unknown> = {
    replacement_regions: replacementRegions,
    recipe_overrides: currentRecipeOverrides(sessionData),
    recipe_override_count: intOrZero(sessionData.recipe_override_count),
    region_replacement_count: intOrZero(sessionData.region_replacement_count),
    free_color_set: freeColorList(sessionData),
    can_undo: canUndo(sessionData),
    can_redo: canRedo(sessionData),
  };
  if (previewUrl !== null) result.preview_url = previewUrl;
  if (previewGlbUrl !== undefined) result.preview_glb_url = previewGlbUrl;
  if (cache !== null && typeof cache === "object") {
    for (const [key, value] of Object.entries(dynamicMaterialResultFromCache(cache))) {
      if (value !== null && value !== undefined) result[key] = value;
    }
  }
  if (sessionData.color_layers != null) result.color_layers = Math.trunc(Number(sessionData.color_layers));
  if (sessionData.layer_height_mm != null) result.layer_height_mm = Number(sessionData.layer_height_mm);
  if (Object.hasOwn(sessionData, "gradient_groups")) result.gradient_groups = sessionData.gradient_groups ?? null;
  return result;
}

/** `_replacement_history_response` */
function replacementHistoryResponse(
  action: "undo" | "redo", checkpoint: Checkpoint | null, sessionData: SessionData, previewUrl: string,
): Record<string, any> {
  const isDict = checkpoint !== null && typeof checkpoint === "object";
  return ReplacementHistoryResponse.parse({
    status: "ok",
    action,
    label: isDict && checkpoint.label != null ? String(checkpoint.label) : null,
    entry_kind: isDict ? String(checkpoint.kind ?? "content") : "content",
    message: "Replacement history restored",
    preview_url: previewUrl,
    preview_glb_url: null,
    replacement_regions: currentReplacementRegions(sessionData),
    recipe_overrides: currentRecipeOverrides(sessionData),
    recipe_override_count: intOrZero(sessionData.recipe_override_count),
    region_replacement_count: intOrZero(sessionData.region_replacement_count),
    color_layers: sessionData.color_layers != null ? Math.trunc(Number(sessionData.color_layers)) : null,
    layer_height_mm: sessionData.layer_height_mm != null ? Number(sessionData.layer_height_mm) : null,
    gradient_groups: sessionData.gradient_groups ?? null,
    free_color_set: freeColorList(sessionData),
    ...historyFlags(sessionData),
  }) as Record<string, any>;
}

// ---------------------------------------------------------------- visible regions and selection

/** `_get_visible_region_source_rgb` */
function getVisibleRegionSourceRgb(cache: Record<string, any>): NdArray<"uint8"> {
  const matched = view(cache.matched_rgb ?? null);
  if (matched === null) throw previewSessionExpired("Preview cache missing matched_rgb.");
  if (matched.shape.length !== 3 || matched.shape[2]! < 3) {
    throw previewSessionExpired("Preview cache matched_rgb has invalid shape.");
  }
  return rgb3(matched);
}

/** `_ensure_visible_region_component_cache` */
async function ensureVisibleRegionComponentCache(
  sessionId: string, store: SessionStore, sessionData: SessionData, previewCache: Record<string, any>,
): Promise<[VisibleRegionCache, boolean]> {
  const cached = getValidVisibleRegionCache(sessionData);
  if (cached !== null) return [cached, true];
  const cv = await sharedOpenCV();
  return getVisibleRegionCacheBuildLock(sessionId).run(() => {
    const latest = store.get(sessionId) ?? sessionData;
    const again = getValidVisibleRegionCache(latest);
    if (again !== null) {
      sessionData[VISIBLE_REGION_CACHE_KEY] = again;
      return [again, true];
    }
    const componentCache = buildVisibleRegionComponentCache(cv, previewCache as never, {
      generation: getVisibleRegionGeneration(latest),
    });
    storeVisibleRegionComponentCache(sessionId, store, componentCache);
    sessionData[VISIBLE_REGION_CACHE_KEY] = componentCache;
    latest[VISIBLE_REGION_CACHE_KEY] = componentCache;
    return [componentCache, false];
  });
}

function prewarm(sessionId: string, store: SessionStore, cache: Record<string, any>, generation: number): void {
  scheduleVisibleRegionCachePrewarm(sessionId, store, cache as never, {
    generation,
    build: (input, gen) =>
      workerPool.submit("converter.visible_regions", { previewCache: visibleRegionInput(input), generation: gen }),
  });
}

/** `_invalidate_and_prewarm_visible_region_cache` */
function invalidateAndPrewarmVisibleRegionCache(
  sessionId: string, store: SessionStore, sessionData: SessionData, previewCache: Record<string, any> | null,
): void {
  invalidateVisibleRegionCache(sessionId, store, sessionData);
  if (previewCache !== null) prewarm(sessionId, store, previewCache, getVisibleRegionGeneration(sessionData));
}

/** `_selection_document_response` */
function selectionDocumentResponse(
  sessionData: SessionData, componentCache: VisibleRegionCache, matchedRgb: NdArray,
  brushHitComponentCount: number | null = null,
): Record<string, any> {
  const payload: Record<string, unknown> = { ...selectionSummary(sessionData, componentCache, matchedRgb) };
  if (brushHitComponentCount !== null) payload.brush_hit_component_count = brushHitComponentCount;
  return SelectionDocumentResponse.parse({
    ...payload, ...historyFlags(sessionData), editor_content_revision: getEditorContentRevision(sessionData),
  }) as Record<string, any>;
}

/** `_selection_after_content_commit`: the selection document after a content change, or null. */
async function selectionAfterContentCommit(
  sessionId: string, store: SessionStore, sessionData: SessionData, previewCache: Record<string, any>,
  held: LockToken | undefined,
): Promise<Record<string, any> | null> {
  return selectionLock(sessionId).run(async () => {
    let componentCache: VisibleRegionCache;
    try {
      [componentCache] = await ensureVisibleRegionComponentCache(sessionId, store, sessionData, previewCache);
    } catch (error) {
      if (error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError
        || error instanceof OSError) {
        log.warning("Selection could not be refreshed after a content commit", {
          event: "selection_refresh_after_commit_failed", session_id: sessionId, error_type: error.name,
        });
        return null;
      }
      throw error;
    }
    syncSelectionContentGeneration(sessionId, store, sessionData, Math.trunc(Number(componentCache.generation)));
    return selectionDocumentResponse(sessionData, componentCache, getVisibleRegionSourceRgb(previewCache));
  }, held);
}

/** `_gradient_region_mask` */
function gradientRegionMask(
  sessionData: SessionData, groupIndex: number, regionIndex: number | null, shape: [number, number],
): NdArray<"bool"> {
  const map = view(sessionData.gradient_region_id_map ?? null);
  if (map === null) throw previewSessionExpired(GRADIENT_REGION_METADATA_UNAVAILABLE_DETAIL);
  if (!sameShape2(map.shape, shape[0], shape[1])) throw previewSessionExpired(GRADIENT_REGION_METADATA_STALE_DETAIL);
  if (groupIndex < 1 || (regionIndex !== null && !(regionIndex >= 1 && regionIndex < REGION_ID_ENCODING_MULTIPLIER))) {
    throw new HTTPException(400, "Gradient group and region indices are invalid.");
  }
  const encoded = groupIndex * REGION_ID_ENCODING_MULTIPLIER + (regionIndex ?? 0);
  if (encoded > 0xffffffff) throw new HTTPException(400, "Gradient group index is out of range.");
  const out = new Uint8Array(map.data.length);
  let any = false;
  for (let i = 0; i < out.length; i++) {
    const id = Number(map.data[i]) >>> 0;
    const hit = regionIndex === null ? Math.floor(id / REGION_ID_ENCODING_MULTIPLIER) === groupIndex : id === encoded;
    if (hit) {
      out[i] = 1;
      any = true;
    }
  }
  const description = regionIndex === null
    ? `gradient group ${groupIndex}` : `gradient group ${groupIndex}, region ${regionIndex}`;
  if (!any) throw new HTTPException(404, `No pixels found for ${description}.`);
  return { dtype: "bool", shape: [...shape], data: out };
}

const ndEqual = (a: NdArray, b: NdArray) =>
  a.shape.length === b.shape.length && a.shape.every((v, i) => v === b.shape[i])
  && a.data.length === b.data.length && a.data.every((v, i) => Boolean(v) === Boolean(b.data[i]));

// ---------------------------------------------------------------- routes

router.post("/source-color-pick", { body: SourceColorPickRequest, response: SourceColorPickResponse }, async ({ body }) => {
  const sessionData = requireSession(sessionStore, body.session_id);
  const cache = await requirePreviewCacheFields(sessionData, ["matched_rgb", "quantized_image", "mask_solid"]);
  try {
    const source = view(cache.matched_rgb ?? null);
    const quantized = view(cache.quantized_image ?? null);
    const maskView = view(cache.mask_solid ?? null);
    if (source === null || quantized === null || maskView === null) {
      throw previewSessionExpired("Preview cache missing matched_rgb, quantized_image, or mask_solid.");
    }
    if (source.shape.length !== 3 || source.shape[2]! < 3) {
      throw previewSessionExpired("Preview source matched RGB cache has invalid shape.");
    }
    if (quantized.shape.length !== 3 || quantized.shape[2]! < 3) {
      throw previewSessionExpired("Preview quantized image cache has invalid shape.");
    }
    const [height, width] = source.shape as [number, number];
    if (quantized.shape[0] !== height || quantized.shape[1] !== width || !sameShape2(maskView.shape, height, width)) {
      throw previewSessionExpired("Preview cache dimensions are inconsistent.");
    }
    const { x, y } = body;
    if (!(x >= 0 && x < width && y >= 0 && y < height)) {
      throw new HTTPException(400, `Coordinates (${x}, ${y}) out of bounds for image ${width}x${height}.`);
    }
    if (!Number(maskView.data[y * width + x])) throw new HTTPException(400, "Clicked on background area.");
    return { source_matched_hex: rgbPixelToHex(source, y * width + x), quantized_hex: rgbPixelToHex(quantized, y * width + x) };
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (isReplaceHandledError(error)) handleCoreError(error, "Source color pick");
    throw error;
  }
});

/** Blend the cyan highlight into `rgb` where `mask` is set, as float32, then truncate. */
function highlight(rgb: View, mask: Uint8Array): NdArray<"uint8"> {
  const [h, w, channels] = rgb.shape as [number, number, number];
  const out = new Uint8Array(h * w * channels);
  for (let i = 0; i < out.length; i++) out[i] = Number(rgb.data[i]) & 0xff;
  const color = [0, 200, 255];
  const alpha = Math.fround(0.45);
  const keep = Math.fround(1 - 0.45);
  for (let p = 0; p < h * w; p++) {
    if (!mask[p]) continue;
    for (let c = 0; c < Math.min(channels, 3); c++) {
      const value = Math.fround(Math.fround(out[p * channels + c]! * keep) + Math.fround(color[c]! * alpha));
      out[p * channels + c] = Math.trunc(value);
    }
  }
  return { dtype: "uint8", shape: [h, w, channels], data: out };
}

router.post("/color-highlight", { body: ColorHighlightRequest, response: ColorHighlightResponse }, async ({ body }) => {
  const sessionData = requireSession(sessionStore, body.session_id);
  const cache = await requirePreviewCacheFields(sessionData, ["matched_rgb", "mask_solid"]);
  try {
    const matched = view(cache.matched_rgb ?? null);
    const maskView = view(cache.mask_solid ?? null);
    if (matched === null || maskView === null) {
      throw previewSessionExpired("Preview cache missing matched_rgb or mask_solid.");
    }
    const targets: [number, number, number][] = [];
    for (const hexString of body.color_hexes) {
      const h = hexString.replace(/^#+/, "");
      if (h.length !== 6) continue;
      // int(text, 16): surrounding spaces, a sign and single underscores between digits are allowed.
      const channel = (text: string) => {
        if (!/^\s*[+-]?[0-9a-fA-F](_?[0-9a-fA-F])*\s*$/.test(text)) {
          throw new ValueError(`invalid literal for int() with base 16: '${text}'`);
        }
        return Number.parseInt(text.replaceAll("_", "").trim(), 16);
      };
      targets.push([channel(h.slice(0, 2)), channel(h.slice(2, 4)), channel(h.slice(4, 6))]);
    }
    if (!targets.length) throw new HTTPException(400, "No valid color hex values provided.");

    const [imgH, imgW] = matched.shape as [number, number];
    let scope: Uint8Array | null = null;
    const groupIdx = body.gradient_group_index ?? null;
    const regionIdx = body.gradient_region_index ?? null;
    if ((groupIdx === null) !== (regionIdx === null)) {
      throw new HTTPException(400, "gradient_group_index and gradient_region_index must be provided together.");
    }
    if (groupIdx !== null && regionIdx !== null) {
      const map = view(sessionData.gradient_region_id_map ?? null);
      if (map === null) throw previewSessionExpired(GRADIENT_REGION_METADATA_UNAVAILABLE_DETAIL);
      if (!sameShape2(map.shape, imgH, imgW)) throw previewSessionExpired(GRADIENT_REGION_METADATA_STALE_DETAIL);
      const encoded = (groupIdx * REGION_ID_ENCODING_MULTIPLIER + regionIdx) >>> 0;
      scope = new Uint8Array(map.data.length);
      let regionCount = 0;
      for (let i = 0; i < scope.length; i++) {
        if (Number(map.data[i]) >>> 0 === encoded) {
          scope[i] = 1;
          regionCount++;
        }
      }
      if (regionCount === 0) {
        let groupCount = 0;
        for (let i = 0; i < scope.length; i++) {
          const hit = Math.floor((Number(map.data[i]) >>> 0) / REGION_ID_ENCODING_MULTIPLIER) === (groupIdx >>> 0);
          scope[i] = hit ? 1 : 0;
          if (hit) groupCount++;
        }
        if (groupCount === 0) {
          throw new HTTPException(404, `No pixels found for gradient group ${groupIdx}, region ${regionIdx}.`);
        }
      }
    } else if (body.region_bbox != null) {
      const [x0, y0, x1, y1] = body.region_bbox as number[];
      if (!(x0! >= 0 && x0! < x1! && x1! <= imgW && y0! >= 0 && y0! < y1! && y1! <= imgH)) {
        throw new HTTPException(400, `region_bbox [${body.region_bbox.join(", ")}] out of bounds for image ${imgW}x${imgH}.`);
      }
      scope = new Uint8Array(imgH * imgW);
      for (let y = y0!; y < y1!; y++) scope.fill(1, y * imgW + x0!, y * imgW + x1!);
    }

    const solid = boolMask(maskView);
    const channels = matched.shape[2]!;
    const combined = new Uint8Array(imgH * imgW);
    for (let p = 0; p < combined.length; p++) {
      if (!solid[p] || (scope && !scope[p])) continue;
      for (const [r, g, b] of targets) {
        // np.all(matched_rgb == rgb, axis=-1): every channel of a 3-channel image
        if (channels === 3 && Number(matched.data[3 * p]) === r && Number(matched.data[3 * p + 1]) === g
          && Number(matched.data[3 * p + 2]) === b) {
          combined[p] = 1;
          break;
        }
      }
    }
    const previewBytes = await renderMaskedPreviewBytes(highlight(matched, combined), maskView);
    const previewId = await fileRegistry.registerBytes(body.session_id, previewBytes, "color_highlight.png");
    return { preview_url: `/api/files/${previewId}` };
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (isReplaceHandledError(error)) handleCoreError(error, "Color highlight");
    throw error;
  }
});

router.post("/region-detect", { body: RegionDetectRequest, response: RegionDetectResponse }, async ({ body }) => {
  const store = sessionStore;
  const sessionId = body.session_id;
  const sessionData = requireSession(store, sessionId);
  const cache = await requirePreviewCacheFields(sessionData, ["mask_solid", "matched_rgb"]);
  let previewUrl: string | null = null;
  try {
    const { x, y } = body;
    let componentCache = getValidVisibleRegionCache(sessionData);
    let clickLazyMask: NdArray | null = null;
    if (componentCache === null) {
      const generation = getVisibleRegionGeneration(sessionData);
      const cv = await sharedOpenCV();
      try {
        componentCache = detectSingleComponentAtPoint(cv, cache as never, { generation, x, y });
      } catch (error) {
        if (error instanceof ValueError) throw new HTTPException(400, error.message);
        if (error instanceof KeyError) throw new HTTPException(400, "Clicked on background area.");
        throw error;
      }
      clickLazyMask = componentMask(componentCache, 1);
      prewarm(sessionId, store, cache, generation);
    }
    const h = Math.trunc(Number(componentCache.height));
    const w = Math.trunc(Number(componentCache.width));
    if (!(x >= 0 && x < w && y >= 0 && y < h)) {
      throw new HTTPException(400, `Coordinates (${x}, ${y}) out of bounds for image ${w}x${h}.`);
    }
    let label: number;
    let component: Record<string, any>;
    try {
      ({ label, component } = getComponentAt(componentCache, x, y) as { label: number; component: Record<string, any> });
    } catch (error) {
      if (error instanceof KeyError) throw new HTTPException(400, "Clicked on background area.");
      throw error;
    }
    const pixelCount = Math.trunc(Number(component.pixel_count));
    const colorHex = String(component.color_hex);
    const regionId = String(component.region_id);
    const bboxRaw: unknown = component.bbox;
    const bbox = Array.isArray(bboxRaw) && bboxRaw.length === 4 ? bboxRaw.map((v) => Math.trunc(Number(v))) : null;

    store.put(sessionId, "selected_region_id", regionId);
    const refsValue: unknown = sessionData.selected_region_component_refs;
    if (clickLazyMask !== null) {
      const masks = sessionData.selected_region_masks instanceof Map ? sessionData.selected_region_masks : new Map();
      masks.set(regionId, clickLazyMask);
      store.put(sessionId, "selected_region_masks", masks);
      sessionData.selected_region_masks = masks;
      store.put(sessionId, "selected_region_mask", null);
      sessionData.selected_region_mask = null;
      if (refsValue instanceof Map && refsValue.has(regionId)) {
        refsValue.delete(regionId);
        store.put(sessionId, "selected_region_component_refs", refsValue);
        sessionData.selected_region_component_refs = refsValue;
      }
    } else {
      store.put(sessionId, "selected_region_mask", null);
      const refs = refsValue instanceof Map ? refsValue : new Map();
      refs.set(regionId, { generation: getVisibleRegionGeneration(sessionData), label });
      store.put(sessionId, "selected_region_component_refs", refs);
    }

    const contours = ensureComponentContours(componentCache, label);
    if (body.include_preview) {
      const matched = getVisibleRegionSourceRgb(cache);
      const mask = componentMask(componentCache, label);
      const previewBytes = await renderMaskedPreviewBytes(
        highlight(matched, mask.data as Uint8Array), view(cache.mask_solid)!,
      );
      const previewId = await fileRegistry.registerBytes(sessionId, previewBytes, "region_highlight.png");
      previewUrl = `/api/files/${previewId}`;
    }
    return { region_id: regionId, color_hex: colorHex, pixel_count: pixelCount, preview_url: previewUrl, contours, bbox };
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (isReplaceHandledError(error)) handleCoreError(error, "Region detection");
    throw error;
  }
});

router.get("/selection/{session_id}", { response: SelectionDocumentResponse }, async ({ path }) => {
  const sessionId = path.session_id;
  return replacementSelectionLock(sessionId, async () => {
    const sessionData = requireSession(sessionStore, sessionId);
    const cache = await requirePreviewCacheFields(sessionData, ["matched_rgb", "mask_solid"]);
    const [componentCache] = await ensureVisibleRegionComponentCache(sessionId, sessionStore, sessionData, cache);
    return selectionDocumentResponse(sessionData, componentCache, getVisibleRegionSourceRgb(cache));
  });
});

/** `get_editor_commit_status` without the lock. */
function commitStatus(sessionId: string, operationId: string): Record<string, unknown> {
  const sessionData = requireSession(sessionStore, sessionId);
  const receipt = getEditorCommitReceipt(sessionData, operationId) as Record<string, any> | null;
  if (receipt === null) {
    return {
      status: "unknown", operation_id: operationId,
      editor_content_revision: getEditorContentRevision(sessionData),
      visible_content_revision: getVisibleRegionGeneration(sessionData),
    };
  }
  return {
    status: receipt.status ?? "unknown",
    operation_id: operationId,
    operation: receipt.operation ?? null,
    editor_content_revision: Math.trunc(Number(receipt.editor_content_revision ?? getEditorContentRevision(sessionData))),
    visible_content_revision: Math.trunc(Number(receipt.visible_content_revision ?? getVisibleRegionGeneration(sessionData))),
    selection_revision: receipt.selection_revision != null ? Math.trunc(Number(receipt.selection_revision)) : null,
    result: receipt.result ?? null,
  };
}

router.get("/editor-commit/{session_id}/{operation_id}", { response: EditorCommitStatusResponse }, async ({ path }) =>
  replacementHistoryLock(path.session_id).run(() => commitStatus(path.session_id, path.operation_id)));

router.post("/selection/mutate", { body: SelectionMutationRequest, response: SelectionDocumentResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  return replacementSelectionLock(sessionId, async (history) => {
    const sessionData = requireSession(store, sessionId);
    const currentRevision = getSelectionRevision(sessionData);
    if (currentRevision !== body.base_selection_revision) {
      throw new HTTPException(409,
        "Selection changed while the tool was running " +
        `(expected ${body.base_selection_revision}, current ${currentRevision}).`);
    }
    const cache = await requirePreviewCacheFields(sessionData, ["matched_rgb", "mask_solid"]);
    const [componentCache] = await ensureVisibleRegionComponentCache(sessionId, store, sessionData, cache);
    const contentRevision = Math.trunc(Number(componentCache.generation));
    if (body.operation !== "clear" && body.content_revision !== contentRevision) {
      throw new HTTPException(409,
        "Visible content changed while the selection tool was running " +
        `(expected ${body.content_revision}, current ${contentRevision}).`);
    }
    const shape: [number, number] = [Math.trunc(Number(componentCache.height)), Math.trunc(Number(componentCache.width))];
    const current = getSelectionMask(sessionData, shape);
    const checkpoint = snapshotSelectionState(sessionData, { label: `selection_${body.operation.replaceAll("-", "_")}` });
    let brushHits: number | null = null;
    let next: NdArray;
    try {
      const op = body.operation;
      if (op === "point-toggle" || op === "point-remove") {
        if (body.x == null || body.y == null) throw new ValueError("Point selection requires x and y.");
        next = (op === "point-remove" ? mutatePointRemove : mutatePointToggle)(componentCache, current, body.x, body.y);
      } else if (op === "same-color-toggle" || op === "same-color-remove") {
        const reference = { x: body.x ?? null, y: body.y ?? null, color_hex: body.color_hex ?? null };
        next = op === "same-color-remove"
          ? mutateSameColorRemove(componentCache, current, reference)
          : mutateSameColorToggle(componentCache, current, reference);
      } else if (op === "colors-set") {
        if (body.color_hexes == null) throw new ValueError("Colour selection requires color_hexes.");
        next = mutateColorsSet(componentCache, body.color_hexes);
      } else if (op === "gradient-region-set") {
        if (body.gradient_group_index == null) throw new ValueError("Gradient selection requires gradient_group_index.");
        const region = gradientRegionMask(sessionData, body.gradient_group_index, body.gradient_region_index ?? null, shape);
        const solid = boolMask(view(cache.mask_solid)!);
        next = { dtype: "bool", shape: [...shape], data: region.data.map((v, i) => (v && solid[i] ? 1 : 0)) };
      } else if (op === "color-range-toggle") {
        if (body.color_tolerance == null) throw new ValueError("Colour-range selection requires color_tolerance.");
        const cv = await sharedOpenCV();
        next = mutateColorRangeToggle(componentCache, current, {
          x: body.x ?? null, y: body.y ?? null, color_hex: body.color_hex ?? null, tolerance: body.color_tolerance,
        }, {
          parseHexColor,
          colorsWithinDeltaE: (reference, candidates, maxDeltaE00) => colorsWithinDeltaE(cv, reference, candidates, maxDeltaE00),
        });
      } else if (op === "brush-add") {
        if (body.brush_radius == null) throw new ValueError("Brush selection requires brush_radius.");
        if (body.brush_strokes != null && body.brush_points.length) {
          throw new ValueError("Brush selection accepts brush_strokes or brush_points, not both.");
        }
        const strokes = body.brush_strokes ?? [body.brush_points];
        [next, brushHits] = mutateBrushStrokesAdd(await sharedOpenCV(), componentCache, current,
          strokes.map((stroke: { x: number; y: number }[]) => stroke.map((p) => [p.x, p.y] as const)), body.brush_radius);
      } else {
        next = { dtype: "bool", shape: [...shape], data: new Uint8Array(shape[0] * shape[1]) };
      }
    } catch (error) {
      if (error instanceof IndexError || error instanceof KeyError || error instanceof ValueError) {
        throw new HTTPException(400, error.message); // str(exc); a KeyError's message is already repr(key)
      }
      throw error;
    }
    if (ndEqual(next, current)) {
      return selectionDocumentResponse(sessionData, componentCache, getVisibleRegionSourceRgb(cache), brushHits);
    }
    persistSelectionMask(sessionId, store, sessionData, next, { content_generation: contentRevision });
    await pushReplacementCheckpoint(sessionId, store, sessionData, checkpoint, { held: history });
    return selectionDocumentResponse(sessionData, componentCache, getVisibleRegionSourceRgb(cache), brushHits);
  });
});

router.post("/free-colors", { body: FreeColorMutationRequest, response: FreeColorMutationResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  let sessionData: SessionData | null = null;
  let operationId: string | null = null;
  let crossed = false;
  try {
    return await replacementHistoryLock(sessionId).run(async (history) => {
      sessionData = requireSession(store, sessionId);
      operationId = beginEditorCommit(sessionId, store, sessionData, {
        operationId: body.operation_id ?? null, operation: "free_colors",
      });
      const checkpoint = snapshotReplacementState(sessionData, { label: "free_colors" });
      const current = new Set(freeColorList(sessionData));
      const normalize = (raw: unknown) => String(raw).replaceAll("#", "").toLowerCase();
      let next: Set<string>;
      if (body.action === "clear") {
        next = new Set();
      } else if (body.action === "replace") {
        next = new Set(body.color_hexes.filter((value: string) => String(value).replaceAll("#", "")).map(normalize));
      } else {
        next = new Set(current);
        for (const raw of body.color_hexes) {
          const value = normalize(raw);
          if (next.has(value)) next.delete(value);
          else if (value) next.add(value);
        }
      }
      let revision = getEditorContentRevision(sessionData);
      const changed = next.size !== current.size || [...next].some((value) => !current.has(value));
      if (changed) {
        crossed = true;
        sessionData.free_color_set = next;
        store.put(sessionId, "free_color_set", next);
        await pushReplacementCheckpoint(sessionId, store, sessionData, checkpoint, { held: history });
        revision = advanceEditorContentRevision(sessionId, store, sessionData);
      }
      publishEditorCommit(sessionId, store, sessionData, {
        operationId, editorContentRevision: revision, selectionRevision: getSelectionRevision(sessionData),
        result: editorCommitResult(sessionData),
      });
      return {
        status: "ok", free_color_set: [...next].sort(), operation_id: operationId,
        editor_content_revision: revision, ...historyFlags(sessionData),
      };
    });
  } catch (error) {
    if (error instanceof HTTPException || isReplaceHandledError(error)) {
      markEditorCommitFailedIfUnpublished(sessionId, store, sessionData, operationId, crossed, errorType(error));
      if (error instanceof HTTPException) throw error;
      handleCoreError(error, "Free color mutation");
    }
    throw error;
  }
});

router.post("/replacement-history", { body: ReplacementHistoryRequest, response: ReplacementHistoryResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  const action = body.action as "undo" | "redo";
  let sessionData: SessionData | null = null;
  let operationId: string | null = body.operation_id ?? null;
  let published = false;
  try {
    return await replacementSelectionLock(sessionId, async (history, selectionHeld) => {
      const data = requireSession(store, sessionId);
      sessionData = data;
      operationId = beginEditorCommit(sessionId, store, data, {
        operationId: body.operation_id ?? null, operation: `replacement_history_${action}`,
      });
      let checkpoint: Checkpoint;
      try {
        checkpoint = restoreFromHistory(sessionId, store, data, { action });
      } catch (error) {
        if (!(error instanceof IndexError)) throw error;
        failEditorCommit(sessionId, store, data, { operationId: operationId!, errorType: error.name });
        throw new HTTPException(409, `No replacement ${action} history available.`);
      }
      published = true;

      if (checkpoint.kind === "selection") {
        const cache = await requirePreviewCacheFields(data, ["matched_rgb", "mask_solid"]);
        const [componentCache] = await ensureVisibleRegionComponentCache(sessionId, store, data, cache);
        const response = replacementHistoryResponse(action, checkpoint, data,
          String(data.preview_url || data.original_preview_url || ""));
        response.selection = selectionDocumentResponse(data, componentCache, getVisibleRegionSourceRgb(cache));
        publishEditorCommit(sessionId, store, data, {
          operationId: operationId!, editorContentRevision: getEditorContentRevision(data),
          selectionRevision: response.selection.selection_revision,
          result: editorCommitResult(data, { cache, previewUrl: response.preview_url }),
        });
        response.operation_id = operationId;
        response.editor_content_revision = getEditorContentRevision(data);
        return response;
      }

      const fields = ["matched_rgb", "mask_solid"];
      if (data.preview_cache == null) throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
      if (typeof data.preview_cache !== "object" || Array.isArray(data.preview_cache)) {
        throw previewSessionExpired(PREVIEW_CACHE_INVALID_DETAIL);
      }
      let transaction;
      try {
        transaction = await previewCacheTransaction(sessionId, store, data, { fields });
      } catch (error) {
        if (isTransactionEnterError(error)) {
          throw previewSessionExpired(PREVIEW_CACHE_TRANSACTION_UNAVAILABLE_DETAIL);
        }
        throw error;
      }
      const cache = transaction.cache;
      const matched = view(cache.matched_rgb ?? null);
      if (matched === null) throw previewSessionExpired("Preview cache missing matched_rgb.");
      const previewBytes = await renderStyledPreviewBytes(matched, cache);
      const previewId = await registry.registerBytes(sessionId, previewBytes, `preview_replacement_${action}.png`);
      const persisted = await transaction.commit(dirtyArrayFields(cache, "preview_rgba"), {
        metadataFields: ["color_palette", "color_layers", "layer_height_mm"],
      });
      invalidateAndPrewarmVisibleRegionCache(sessionId, store, data, cache);
      const revision = advanceEditorContentRevision(sessionId, store, data);
      const restoredSelection = await selectionAfterContentCommit(sessionId, store, data, cache, selectionHeld);
      publishEditorCommit(sessionId, store, data, {
        operationId: operationId!, editorContentRevision: revision, selectionRevision: getSelectionRevision(data),
        result: editorCommitResult(data, { cache, previewUrl: `/api/files/${previewId}` }),
      });
      scheduleGlbBuildBestEffort(sessionId, store, registry, persisted);
      const response = replacementHistoryResponse(action, checkpoint, data, `/api/files/${previewId}`);
      response.selection = restoredSelection;
      response.operation_id = operationId;
      response.editor_content_revision = revision;
      void history;
      return response;
    });
  } catch (error) {
    if (error instanceof HTTPException) {
      markEditorCommitFailedIfUnpublished(sessionId, store, sessionData, operationId, published, errorType(error));
      throw error;
    }
    if (error instanceof PreviewCacheRevisionConflict) {
      markEditorCommitFailedIfUnpublished(sessionId, store, sessionData, operationId, published, error.name);
      throw new HTTPException(409, CONVERTER_REPLACE_CACHE_CONFLICT_DETAIL);
    }
    if (isReplaceHandledError(error)) {
      markEditorCommitFailedIfUnpublished(sessionId, store, sessionData, operationId, published, errorType(error));
      handleCoreError(error, "Replacement history");
    }
    throw error;
  }
});

// ================================================================ step B: colour replacement and merging

/** `np.unique(rgb[mask], axis=0)`: the distinct colours of the masked pixels, sorted as rows. */
function uniqueMaskedColors(rgb: NdArray<"uint8">, mask: Uint8Array): Uint8Array {
  const codes = new Set<number>();
  for (let p = 0; p < mask.length; p++) {
    if (mask[p]) codes.add((rgb.data[3 * p]! << 16) | (rgb.data[3 * p + 1]! << 8) | rgb.data[3 * p + 2]!);
  }
  const sorted = [...codes].sort((a, b) => a - b);
  const out = new Uint8Array(sorted.length * 3);
  sorted.forEach((code, i) => out.set([code >> 16, (code >> 8) & 0xff, code & 0xff], 3 * i));
  return out;
}

/** A writable (H, W, L) copy of the material matrix with at least `layers` layers (zeros added). */
function upgradeMaterialMatrixLayers(matrix: NdArray, layers: number): NdArray {
  const [h, w, l] = matrix.shape as [number, number, number];
  const target = Math.max(l, layers);
  const Ctor = matrix.data.constructor as new (n: number) => any;
  const data = new Ctor(h * w * target);
  for (let p = 0; p < h * w; p++) {
    for (let z = 0; z < l; z++) data[p * target + z] = matrix.data[p * l + z];
  }
  return { dtype: matrix.dtype, shape: [h, w, target], data } as NdArray;
}

/** Write one recipe row into the matrix where `pixels` is set (NumPy's casting assignment). */
function writeRecipe(matrix: NdArray, pixels: Uint8Array, recipe: ArrayLike<number | bigint>): void {
  const layers = matrix.shape[2]!;
  const data = matrix.data as any;
  const bigint = typeof data[0] === "bigint" || data instanceof BigInt64Array;
  for (let p = 0; p < pixels.length; p++) {
    if (!pixels[p]) continue;
    for (let z = 0; z < layers; z++) {
      const value = recipe[z]!;
      data[p * layers + z] = bigint ? BigInt(value) : Number(value);
    }
  }
}

function colorPixels(rgb: NdArray<"uint8">, diff: Uint8Array, color: ArrayLike<number>, at = 0): Uint8Array {
  const out = new Uint8Array(diff.length);
  for (let p = 0; p < diff.length; p++) {
    out[p] = diff[p] && rgb.data[3 * p] === color[at] && rgb.data[3 * p + 1] === color[at + 1]
      && rgb.data[3 * p + 2] === color[at + 2] ? 1 : 0;
  }
  return out;
}

/** `_sync_lut_material_matrix_for_diff` */
async function syncLutMaterialMatrixForDiff(
  sessionData: SessionData, cache: Record<string, any>, diff: Uint8Array, updated: NdArray<"uint8">,
): Promise<void> {
  const matrix = view(cache.material_matrix ?? null) as NdArray | null;
  if (matrix === null) return;
  const targetLayers = Math.trunc(Number(cache.color_layers || sessionData.color_layers || matrix.shape[2]));
  const layerHeightMm = Number(cache.layer_height_mm || sessionData.layer_height_mm || 0.08);
  let lutData;
  try {
    lutData = await loadSessionLutRuntime(sessionData, { colorLayers: targetLayers, layerHeightMm });
  } catch (error) {
    if (error instanceof KeyError || error instanceof OSError || error instanceof PyTypeError || error instanceof ValueError) {
      log.warning("Replacement material matrix sync skipped: LUT unavailable", {
        event: "converter_replacement_lut_sync_skipped", error_type: error.name, error_message: error.message,
      });
      return;
    }
    throw error;
  }
  if (lutData === null) return;
  const stacks = lutData.ref_stacks as unknown as NdArray;
  if (stacks.shape.length !== 2 || stacks.shape[0] === 0 || lutData.kdtree === null) return;
  const columns = stacks.shape[1]!;
  const next = upgradeMaterialMatrixLayers(matrix, columns);
  const colors = uniqueMaskedColors(updated, diff);
  const rows = await lutRowIndicesForColors(lutData, colors);
  for (let i = 0; rows !== null && i < rows.length; i++) {
    const row = Number(rows[i]);
    const recipe = (stacks.data as ArrayLike<number | bigint> & { slice(a: number, b: number): any })
      .slice(row * columns, (row + 1) * columns);
    writeRecipe(next, colorPixels(updated, diff, colors, 3 * i), recipe);
  }
  cache.material_matrix = next;
  cache.color_layers = next.shape[2];
}

/** `_sync_material_archive_matrix_for_diff`. The dynamic layer count path belongs to material-dynamic. */
async function syncMaterialArchiveMatrixForDiff(
  sessionData: SessionData, cache: Record<string, any>, diff: Uint8Array, updated: NdArray<"uint8">,
): Promise<void> {
  const matrix = view(cache.material_matrix ?? null) as NdArray | null;
  if (matrix === null) return;
  const dynamicEnabled = Boolean(sessionData.material_dynamic_layer_count_enabled ?? false);
  const maxLayers = Math.trunc(Number(sessionData.material_max_layer_count || 10));
  const selected: unknown = sessionData.selected_materials || [];
  if (!Array.isArray(selected) || selected.length === 0) {
    if (dynamicEnabled) {
      throw new DynamicMaterialCandidateError("selected material archives are unavailable", {
        layer_count: maxLayers, phase: "runtime_load",
      });
    }
    return;
  }
  const independent = dynamicEnabled ? sessionData.material_backing_material_dir_name : null;
  const slotNames = materialOutputNames(selected as string[], independent);
  let materials;
  try {
    materials = await loadMultipleMaterials(slotNames, {
      materialsDir: sessionData.project_materials_dir ? String(sessionData.project_materials_dir) : null,
    });
  } catch (error) {
    if (error instanceof OSError || error instanceof PyTypeError || error instanceof ValueError) {
      if (dynamicEnabled) {
        throw new DynamicMaterialCandidateError("selected material archives could not be loaded", {
          layer_count: maxLayers, phase: "runtime_load",
        });
      }
      log.warning("Replacement material matrix sync skipped: material archives unavailable", {
        event: "converter_replacement_material_sync_skipped", error_type: error.name, error_message: error.message,
      });
      return;
    }
    throw error;
  }
  const layerCount = Math.trunc(Number(sessionData.material_layer_count || cache.color_layers || matrix.shape[2]));
  const layerHeightMm = Number(sessionData.material_layer_height_mm || cache.layer_height_mm
    || sessionData.layer_height_mm || 0.08);
  const substrate = String(cache.material_substrate || sessionData.material_substrate || "white");
  const targets = uniqueMaskedColors(updated, diff);
  if (dynamicEnabled) {
    const targetMap = view(cache.quantized_image ?? null);
    if (targetMap === null || !sameShapes(targetMap.shape, updated.shape)) {
      throw new DynamicMaterialCandidateError("dynamic target RGB map is unavailable or inconsistent", {
        layer_count: maxLayers, phase: "target_map",
      });
    }
    const backing = resolveMaterialBackingIndex(slotNames, sessionData.material_backing_material_index);
    const minLayers = Math.trunc(Number(sessionData.material_min_layer_count || 5));
    const tolerance = Number(sessionData.material_delta_e00_tolerance ?? 0.5);
    let regionMasks: Map<string, NdArray>;
    try {
      regionMasks = resolveRecipeOverrideMasks(sessionData, sessionData.recipe_overrides ?? null,
        [updated.shape[0]!, updated.shape[1]!]);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      throw new DynamicMaterialCandidateError("Committed recipe override masks are missing or invalid", {
        layer_count: maxLayers, phase: "manual_mask",
      });
    }
    const solidView = view(cache.mask_solid ?? null);
    const result = await rebuildDynamicMaterialAfterReplacement(await sharedOpenCV(), {
      updatedRgb: updated, diffMask: { dtype: "bool", shape: [updated.shape[0]!, updated.shape[1]!], data: diff },
      targetRgbMap: targetMap, solidMask: solidView ? { dtype: "bool", shape: [...solidView.shape], data: boolMask(solidView) } : null,
      materialMatrix: matrix, materials: withIndependentBacking(materials, independent), backingMaterialIndex: backing, layerHeightMm, substrate,
      minLayerCount: minLayers, maxLayerCount: maxLayers, deltaE00Tolerance: tolerance, regionMasks,
      recipeOverrides: sessionData.recipe_overrides ?? null, existingSolverInfo: cache.material_solver_info ?? null,
    });
    updated.data.set(result.matched_rgb.data);
    cache.material_matrix = result.material_matrix;
    cache.quantized_image = result.target_rgb_map;
    cache.color_layers = maxLayers;
    cache.layer_height_mm = layerHeightMm;
    cache.material_dynamic_layer_info = result.dynamic_layer_info;
    cache.material_solver_info = result.solver_info;
    return;
  }
  const gridResolution = Math.trunc(Number(sessionData.material_grid_resolution || DEFAULT_GRID_RESOLUTION));
  const cv = await sharedOpenCV();
  let resolved: Uint8Array;
  let recipes: Int32Array;
  try {
    let [solverCache] = await loadMaterialSolverCacheWithFallback(materials, layerCount, layerHeightMm, substrate, {
      gridResolution,
    }) as [any, number | null];
    if (solverCache === null && layerCount > MITM_MAX_LAYER_COUNT) {
      [solverCache] = await loadSolverRuntime(cv, materials, layerCount, layerHeightMm, substrate, { gridResolution });
    }
    if (solverCache !== null) {
      [resolved, recipes] = await solverCache.lookup(cv, { data: targets, shape: [targets.length / 3, 3] }, materials);
    } else {
      [resolved, recipes] = solveImageColorsOptimal(cv, targets, materials, layerCount, layerHeightMm, substrate);
    }
  } catch (error) {
    if (error instanceof OSError || error instanceof RuntimeError || error instanceof PyTypeError || error instanceof ValueError) {
      log.warning("Replacement material matrix sync skipped: solver failed", {
        event: "converter_replacement_material_solve_failed", error_type: error.name, error_message: error.message,
      });
      return;
    }
    throw error;
  }
  const count = targets.length / 3;
  const recipeLayers = count ? recipes.length / count : 0;
  // recipes[:, ::-1] when there is more than one layer
  const recipe = (i: number) => {
    const row = Array.from(recipes.subarray(i * recipeLayers, (i + 1) * recipeLayers));
    return recipeLayers > 1 ? row.reverse() : row;
  };
  let next: NdArray;
  if (matrix.shape[2]! > recipeLayers) {
    const [h, w, l] = matrix.shape as [number, number, number];
    const Ctor = matrix.data.constructor as new (n: number) => any;
    const data = new Ctor(h * w * recipeLayers);
    for (let p = 0; p < h * w; p++) for (let z = 0; z < recipeLayers; z++) data[p * recipeLayers + z] = matrix.data[p * l + z];
    next = { dtype: matrix.dtype, shape: [h, w, recipeLayers], data } as NdArray;
  } else {
    next = upgradeMaterialMatrixLayers(matrix, recipeLayers);
  }
  const masks = Array.from({ length: count }, (_, i) => colorPixels(updated, diff, targets, 3 * i));
  for (let i = 0; i < count; i++) {
    if (!masks[i]!.some(Boolean)) continue;
    for (let p = 0; p < masks[i]!.length; p++) if (masks[i]![p]) updated.data.set(resolved.subarray(3 * i, 3 * i + 3), 3 * p);
    writeRecipe(next, masks[i]!, recipe(i));
  }
  cache.material_matrix = next;
  cache.color_layers = next.shape[2];
  cache.layer_height_mm = layerHeightMm;
}

/** An ImageArray of the pipeline from a NumPy-style array or an ImageArray. */
function imageArray(value: unknown): unknown {
  const v = view(value);
  if (v === null || !("shape" in (value as object))) return value;
  return { data: v.data, height: v.shape[0], width: v.shape[1], channels: v.shape[2] ?? 1 };
}

/** `extract_color_palette(cache)`: it reads matched_rgb and mask_solid, which the pipeline keeps as ImageArrays. */
function paletteOf(cache: Record<string, any>) {
  return extractColorPalette({ ...cache, matched_rgb: imageArray(cache.matched_rgb), mask_solid: imageArray(cache.mask_solid) });
}

/** `_sync_material_matrix_after_rgb_change`. `updated` may be changed in place, as in upstream. */
async function syncMaterialMatrixAfterRgbChange(
  sessionData: SessionData, cache: Record<string, any>, previous: NdArray<"uint8">, updated: NdArray<"uint8">,
): Promise<void> {
  const maskView = view(cache.mask_solid ?? null);
  if (cache.material_matrix == null || maskView === null) return;
  const solid = boolMask(maskView);
  const diff = new Uint8Array(solid.length);
  let any = false;
  for (let p = 0; p < diff.length; p++) {
    if (solid[p] && (previous.data[3 * p] !== updated.data[3 * p] || previous.data[3 * p + 1] !== updated.data[3 * p + 1]
      || previous.data[3 * p + 2] !== updated.data[3 * p + 2])) {
      diff[p] = 1;
      any = true;
    }
  }
  if (!any) return;
  if (String(sessionData.material_source || "lut") === "material_archive") {
    await syncMaterialArchiveMatrixForDiff(sessionData, cache, diff, updated);
  } else {
    await syncLutMaterialMatrixForDiff(sessionData, cache, diff, updated);
  }
  cache.color_palette = paletteOf(cache);
}

const asRgb = (value: unknown): NdArray<"uint8"> => {
  const v = view(value);
  if (v === null) throw new KeyError("matched_rgb");
  return v.shape.length === 3 && v.shape[2] === 3 && v.data instanceof Uint8Array
    ? { dtype: "uint8", shape: [...v.shape], data: v.data } : rgb3(v);
};
const copyRgb = (rgb: NdArray<"uint8">): NdArray<"uint8"> => ({ dtype: "uint8", shape: [...rgb.shape], data: rgb.data.slice() });
const copyAny = (value: unknown): any => {
  const v = view(value);
  if (v === null) return value;
  return { dtype: v.dtype ?? "uint8", shape: [...v.shape], data: (v.data as any).slice() };
};
const sameShapes = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const solidOf = (cache: Record<string, any>): NdArray<"bool"> | null => {
  const m = view(cache.mask_solid ?? null);
  return m === null ? null : { dtype: "bool", shape: [...m.shape], data: boolMask(m) };
};

/** dynamic_material_result_from_cache(cache).model_dump(exclude={"operation_id", "editor_content_revision"}) */
function dynamicFields(cache: Record<string, any>): Record<string, unknown> {
  const { operation_id: _a, editor_content_revision: _b, ...rest } = dynamicMaterialResultFromCache(cache) as Record<string, unknown>;
  return rest;
}

/** Shared ending of the content routes: the error handling of upstream's except clauses. */
function handleContentError(
  error: unknown, sessionId: string, store: SessionStore, sessionData: SessionData | null, operationId: string | null,
  published: boolean, context: string,
): never {
  if (error instanceof HTTPException) {
    markEditorCommitFailedIfUnpublished(sessionId, store, sessionData, operationId, published, errorType(error));
    throw error;
  }
  if (error instanceof PreviewCacheRevisionConflict) {
    markEditorCommitFailedIfUnpublished(sessionId, store, sessionData, operationId, published, error.name);
    throw new HTTPException(409, CONVERTER_REPLACE_CACHE_CONFLICT_DETAIL);
  }
  if (isReplaceHandledError(error)) {
    markEditorCommitFailedIfUnpublished(sessionId, store, sessionData, operationId, published, errorType(error));
    handleCoreError(error, context);
  }
  throw error;
}

/** `_preview_cache_transaction`: checks, then loads the fields; errors while loading are 409. */
async function openTransaction(sessionId: string, store: SessionStore, sessionData: SessionData, fields: string[]) {
  const value: unknown = sessionData.preview_cache ?? null;
  if (value === null) throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  if (typeof value !== "object" || Array.isArray(value) || value instanceof Map) {
    throw previewSessionExpired(PREVIEW_CACHE_INVALID_DETAIL);
  }
  try {
    return await previewCacheTransaction(sessionId, store, sessionData, { fields });
  } catch (error) {
    if (isTransactionEnterError(error)) throw previewSessionExpired(PREVIEW_CACHE_TRANSACTION_UNAVAILABLE_DETAIL);
    throw error;
  }
}

const CONTENT_FIELDS = ["matched_rgb", "material_matrix", "mask_solid", "quantized_image"];

router.post("/replace-color", { body: ColorReplaceRequest, response: ColorReplaceResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  let sessionData: SessionData | null = null;
  let operationId: string | null = body.operation_id ?? null;
  let published = false;
  try {
    const data = requireSession(store, sessionId);
    sessionData = data;
    operationId = beginEditorCommit(sessionId, store, data, { operationId: body.operation_id ?? null, operation: "replace_color" });
    return await replacementHistoryLock(sessionId).run(async (history) => {
      const transaction = await openTransaction(sessionId, store, data, CONTENT_FIELDS);
      const cache = transaction.cache;
      const checkpoint = snapshotReplacementState(data, { label: "replace_color" });
      const selectedRgb = ColorReplacementManager.hexToColor(body.selected_color);
      const replacementRgb = ColorReplacementManager.hexToColor(body.replacement_color);
      const manager = new ColorReplacementManager();
      for (const record of (data.replacement_regions ?? []) as Record<string, any>[]) {
        manager.addReplacement(ColorReplacementManager.hexToColor(record.selected_color),
          ColorReplacementManager.hexToColor(record.replacement_color));
      }
      manager.addReplacement(selectedRgb, replacementRgb);
      const matched = asRgb(cache.matched_rgb);
      const previous = copyRgb(matched);
      const replaced = manager.applyToImage(matched) as NdArray<"uint8">;
      cache.matched_rgb = replaced;
      await syncMaterialMatrixAfterRgbChange(data, cache, previous, replaced);
      const previewBytes = await renderStyledPreviewBytes(replaced, cache);
      const previewId = await registry.registerBytes(sessionId, previewBytes, "preview_replaced.png");
      const persisted = await transaction.commit(
        dirtyArrayFields(cache, "matched_rgb", "material_matrix", "quantized_image", "preview_rgba"),
        { metadataFields: REPLACEMENT_CACHE_METADATA_FIELDS },
      );
      published = true;
      invalidateAndPrewarmVisibleRegionCache(sessionId, store, data, cache);
      const regions = Array.isArray(data.replacement_regions) ? data.replacement_regions : [];
      const currentRegions = [...regions, {
        selected_color: body.selected_color,
        replacement_color: body.replacement_color,
        source_scope: captureColorScope(previous, selectedRgb, solidOf(cache)),
      }];
      data.replacement_regions = currentRegions;
      store.put(sessionId, "replacement_regions", currentRegions);
      const revision = advanceEditorContentRevision(sessionId, store, data);
      const selection = await selectionAfterContentCommit(sessionId, store, data, cache, undefined);
      await pushReplacementCheckpoint(sessionId, store, data, checkpoint, { held: history });
      const previewUrl = `/api/files/${previewId}`;
      publishEditorCommit(sessionId, store, data, {
        operationId: operationId!, editorContentRevision: revision, selectionRevision: getSelectionRevision(data),
        result: editorCommitResult(data, { cache, previewUrl }),
      });
      scheduleGlbBuildBestEffort(sessionId, store, registry, persisted);
      return {
        status: "ok", message: "Color replaced successfully", preview_url: previewUrl, preview_3d_url: null,
        replacement_count: currentRegions.length,
        replacement_regions: editorCommitResult(data).replacement_regions,
        ...dynamicFields(cache), ...historyFlags(data),
        operation_id: operationId, editor_content_revision: revision, selection,
      };
    });
  } catch (error) {
    handleContentError(error, sessionId, store, sessionData, operationId, published, "Color replacement");
  }
});

router.post("/replace-colors-batch", { body: ColorReplaceBatchRequest, response: ColorReplaceResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  const data = requireSession(store, sessionId);
  const operationId = beginEditorCommit(sessionId, store, data, {
    operationId: body.operation_id ?? null, operation: "replace_colors_batch",
  });
  let published = false;
  try {
    return await replacementHistoryLock(sessionId).run(async (history) => {
      let checkpoint: Checkpoint;
      let transaction;
      try {
        checkpoint = snapshotReplacementState(data, { label: "replace_colors_batch" });
        transaction = await openTransaction(sessionId, store, data, CONTENT_FIELDS);
      } catch (error) {
        markEditorCommitFailedIfUnpublished(sessionId, store, data, operationId, false, errorType(error));
        throw error;
      }
      const cache = transaction.cache;
      const matched = asRgb(cache.matched_rgb);
      const materialMatrix = cache.material_matrix ?? null;
      const currentRegions = Array.isArray(data.replacement_regions) ? [...data.replacement_regions] : [];
      const baseRgb = data.global_replacement_base_matched_rgb ?? null;
      const baseMatrix = data.global_replacement_base_material_matrix ?? null;
      let sourceRgb: NdArray<"uint8">;
      let sourceMatrix: any;
      if (baseRgb !== null) {
        sourceRgb = copyRgb(asRgb(baseRgb));
        sourceMatrix = baseMatrix !== null ? copyAny(baseMatrix) : null;
      } else if (currentRegions.length) {
        const originalRgb = data.original_matched_rgb ?? cache.original_matched_rgb ?? null;
        const originalMatrix = data.original_material_matrix ?? cache.original_material_matrix ?? null;
        sourceRgb = originalRgb !== null ? copyRgb(asRgb(originalRgb)) : copyRgb(matched);
        sourceMatrix = originalMatrix !== null ? copyAny(originalMatrix) : materialMatrix !== null ? copyAny(materialMatrix) : null;
      } else {
        sourceRgb = copyRgb(matched);
        sourceMatrix = materialMatrix !== null ? copyAny(materialMatrix) : null;
      }
      if (!sameShapes(sourceRgb.shape, matched.shape)) {
        throw previewSessionExpired("Global replacement base shape does not match matched_rgb; re-run preview before replacing colours.");
      }
      if (sourceMatrix !== null && materialMatrix !== null && !sameShapes(sourceMatrix.shape, view(materialMatrix)!.shape)) {
        throw previewSessionExpired("Global replacement material base shape does not match material_matrix; re-run preview before replacing colours.");
      }
      if (body.replacements.length && !currentRegions.length) {
        store.put(sessionId, "global_replacement_base_matched_rgb", copyRgb(sourceRgb));
        if (sourceMatrix !== null) store.put(sessionId, "global_replacement_base_material_matrix", copyAny(sourceMatrix));
      }
      const manager = new ColorReplacementManager();
      for (const pair of body.replacements) {
        manager.addReplacement(ColorReplacementManager.hexToColor(pair.selected_color),
          ColorReplacementManager.hexToColor(pair.replacement_color));
      }
      const replaced = manager.applyToImage(sourceRgb) as NdArray<"uint8">;
      cache.matched_rgb = replaced;
      if (sourceMatrix !== null) cache.material_matrix = copyAny(sourceMatrix);
      await syncMaterialMatrixAfterRgbChange(data, cache, sourceRgb, replaced);
      const previewBytes = await renderStyledPreviewBytes(replaced, cache);
      const previewId = await registry.registerBytes(sessionId, previewBytes, "preview_batch_replaced.png");
      const persisted = await transaction.commit(
        dirtyArrayFields(cache, "matched_rgb", "material_matrix", "quantized_image", "preview_rgba"),
        { metadataFields: REPLACEMENT_CACHE_METADATA_FIELDS },
      );
      published = true;
      invalidateAndPrewarmVisibleRegionCache(sessionId, store, data, cache);
      await pushReplacementCheckpoint(sessionId, store, data, checkpoint, { held: history });
      const solid = solidOf(cache);
      const regions = body.replacements.map((pair: { selected_color: string; replacement_color: string }) => ({
        source_scope: captureColorScope(sourceRgb, ColorReplacementManager.hexToColor(pair.selected_color), solid),
        selected_color: pair.selected_color,
        replacement_color: pair.replacement_color,
      }));
      store.put(sessionId, "replacement_regions", regions);
      if (!regions.length) {
        store.put(sessionId, "global_replacement_base_matched_rgb", null);
        store.put(sessionId, "global_replacement_base_material_matrix", null);
      }
      const revision = advanceEditorContentRevision(sessionId, store, data);
      const selection = await selectionAfterContentCommit(sessionId, store, data, cache, undefined);
      const previewUrl = `/api/files/${previewId}`;
      publishEditorCommit(sessionId, store, data, {
        operationId, editorContentRevision: revision, selectionRevision: getSelectionRevision(data),
        result: editorCommitResult(data, { cache, previewUrl }),
      });
      scheduleGlbBuildBestEffort(sessionId, store, registry, persisted);
      return {
        status: "ok", message: `Replaced ${body.replacements.length} colors in batch`, preview_url: previewUrl,
        preview_3d_url: null, replacement_count: body.replacements.length,
        replacement_regions: editorCommitResult(data).replacement_regions,
        ...dynamicFields(cache), ...historyFlags(data),
        operation_id: operationId, editor_content_revision: revision, selection,
      };
    });
  } catch (error) {
    handleContentError(error, sessionId, store, data, operationId, published, "Batch color replacement");
  }
});

router.post("/reset-replacements", { body: ResetReplacementsRequest, response: ResetReplacementsResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  let sessionData: SessionData | null = null;
  let operationId: string | null = null;
  let published = false;
  try {
    const data = requireSession(store, sessionId);
    sessionData = data;
    operationId = beginEditorCommit(sessionId, store, data, {
      operationId: body.operation_id ?? null, operation: "reset_replacements",
    });
    return await replacementHistoryLock(sessionId).run(async (history) => {
      const transaction = await openTransaction(sessionId, store, data, [
        "matched_rgb", "material_matrix", "original_matched_rgb", "original_material_matrix", "quantized_image",
        "original_quantized_image", "mask_solid",
      ]);
      const cache = transaction.cache;
      const checkpoint = snapshotReplacementState(data, { label: "reset_replacements" });
      const previous = copyRgb(asRgb(cache.matched_rgb));
      const originalRgb = data.original_matched_rgb ?? cache.original_matched_rgb ?? null;
      let source: unknown;
      if (originalRgb !== null) {
        cache.matched_rgb = copyAny(originalRgb);
        source = originalRgb;
      } else {
        source = cache.matched_rgb;
      }
      const originalMatrix = data.original_material_matrix ?? cache.original_material_matrix ?? null;
      if (originalMatrix !== null) {
        cache.material_matrix = copyAny(originalMatrix);
      } else if (originalRgb !== null) {
        await syncMaterialMatrixAfterRgbChange(data, cache, previous, asRgb(cache.matched_rgb));
      }
      const originalQuantized = data.original_quantized_image ?? cache.original_quantized_image ?? null;
      if (originalQuantized !== null) cache.quantized_image = copyAny(originalQuantized);
      const dynamicEnabled = Boolean(data.material_dynamic_layer_count_enabled ?? false);
      const isDict = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v) && !view(v);
      if (isDict(cache.original_material_dynamic_layer_info)) {
        cache.material_dynamic_layer_info = structuredClone(cache.original_material_dynamic_layer_info);
      } else if (dynamicEnabled) {
        delete cache.material_dynamic_layer_info;
      }
      if (isDict(cache.original_material_solver_info)) {
        cache.material_solver_info = structuredClone(cache.original_material_solver_info);
      } else if (dynamicEnabled) {
        delete cache.material_solver_info;
      }
      cache.color_palette = paletteOf(cache);
      const previewBytes = await renderStyledPreviewBytes(view(source)!, cache);
      const persisted = await transaction.commit(
        dirtyArrayFields(cache, "matched_rgb", "material_matrix", "quantized_image", "preview_rgba"),
        { metadataFields: REPLACEMENT_CACHE_METADATA_FIELDS });
      published = true;
      for (const [key, value] of [
        ["replacement_regions", []], ["replacement_history", []], ["global_replacement_base_matched_rgb", null],
        ["global_replacement_base_material_matrix", null], ["recipe_overrides", []], ["recipe_override_count", 0],
      ] as const) {
        store.put(sessionId, key, value);
        data[key] = value;
      }
      data[RECIPE_OVERRIDE_APPLIED_MASKS_KEY] = new Map();
      store.put(sessionId, RECIPE_OVERRIDE_APPLIED_MASKS_KEY, data[RECIPE_OVERRIDE_APPLIED_MASKS_KEY]);
      invalidateAndPrewarmVisibleRegionCache(sessionId, store, data, cache);
      const revision = advanceEditorContentRevision(sessionId, store, data);
      const selection = await selectionAfterContentCommit(sessionId, store, data, cache, undefined);
      await pushReplacementCheckpoint(sessionId, store, data, checkpoint, { held: history });
      const previewId = await registry.registerBytes(sessionId, previewBytes, "preview_reset.png");
      const previewUrl = `/api/files/${previewId}`;
      publishEditorCommit(sessionId, store, data, {
        operationId: operationId!, editorContentRevision: revision, selectionRevision: getSelectionRevision(data),
        result: editorCommitResult(data, { cache, previewUrl, previewGlbUrl: null }),
      });
      scheduleGlbBuildBestEffort(sessionId, store, registry, persisted);
      return {
        status: "ok", message: "All replacements cleared", preview_url: previewUrl, preview_glb_url: null,
        ...dynamicFields(cache), ...historyFlags(data), operation_id: operationId, editor_content_revision: revision,
        selection,
      };
    });
  } catch (error) {
    handleContentError(error, sessionId, store, sessionData, operationId, published, "Reset replacements");
  }
});

router.post("/merge-colors", { body: ColorMergePreviewRequest, response: MergePreviewResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const data = requireSession(sessionStore, sessionId);
  const cache = await requirePreviewCacheFields(data, ["matched_rgb", "mask_solid"]);
  try {
    const palette = paletteOf(cache);
    const colorsBefore = palette.length;
    const matched = cache.matched_rgb;
    let merged: unknown = matched;
    let mergeMap = new Map<string, string>();
    let quality = 100.0;
    let colorsAfter = colorsBefore;
    let message = "Color merging disabled";
    if (body.merge_enable) {
      const cv = await sharedOpenCV();
      const merger = new ColorMerger((rgb) => {
        const lab = cv.cvtColor({ data: rgb, height: 1, width: rgb.length / 3, channels: 3 }, COLOR_RGB2LAB).data;
        return Float64Array.from(lab);
      });
      mergeMap = merger.buildMergeMap(palette, body.merge_threshold, Number(body.merge_max_distance));
      const image = view(matched)!;
      merged = merger.applyColorMerging({
        data: image.data as Uint8Array, height: image.shape[0]!, width: image.shape[1]!, channels: image.shape[2] ?? 1,
      }, mergeMap);
      const mergedPalette = paletteOf({ matched_rgb: merged, mask_solid: cache.mask_solid });
      quality = merger.calculateQualityMetric(palette, mergedPalette, mergeMap);
      colorsAfter = mergedPalette.length;
      message = `Merged ${mergeMap.size} colors`;
    }
    const previewId = await fileRegistry.registerBytes(sessionId, await imageToPngBytes(merged), "preview_merged.png");
    sessionStore.put(sessionId, "merge_map", mergeMap);
    return {
      status: "ok", message, preview_url: `/api/files/${previewId}`, merge_map: Object.fromEntries(mergeMap),
      quality_metric: pyRound(quality, 2), colors_before: colorsBefore, colors_after: colorsAfter,
    };
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (isReplaceHandledError(error)) handleCoreError(error, "Color merging");
    throw error;
  }
});

// ================================================================ step C: region replacement and re-quantisation

const SELECT_ALL_COLOR_REGION_PREFIX = "__select_all_color__:";
const REGION_REQUANTIZE_MATERIALS_UNAVAILABLE_DETAIL =
  "Region re-quantisation cannot load the selected material archives. Re-select the materials and run preview again.";
const REGION_REQUANTIZE_SOURCE_IMAGE_UNAVAILABLE_DETAIL =
  "Region re-quantisation cannot read the original source image. Re-upload the image and run preview again.";
const REGION_REQUANTIZE_REQUEST_INVALID_DETAIL =
  "Region re-quantisation could not process the selected region. Refresh preview and try again.";
const REGION_REQUANTIZE_CACHE_CONFLICT_DETAIL =
  "Preview cache changed while region re-quantisation was running. Refresh preview and try again.";

/** `_raise_region_requantize_error` */
function regionRequantizeError(error: Error, status: number, detail: string, sessionId: string, stage: string): never {
  const sourceImageGone = detail === REGION_REQUANTIZE_SOURCE_IMAGE_UNAVAILABLE_DETAIL;
  (status >= 500 ? log.error : log.warning).call(log, "Region re-quantisation failed", {
    event: "converter_region_requantize_failed", session_id: sessionId, stage, status_code: status,
    error_type: error.name, error_message: error.message,
  });
  if (sourceImageGone) throw withCause(previewSessionExpired(detail), error);
  throw new HTTPException(status, detail);
}

/** `_select_all_color_mask_for_region_id` */
async function selectAllColorMaskForRegionId(sessionData: SessionData, regionId: unknown): Promise<NdArray<"bool"> | null> {
  if (typeof regionId !== "string" || !regionId.startsWith(SELECT_ALL_COLOR_REGION_PREFIX)) return null;
  const hex = regionId.slice(SELECT_ALL_COLOR_REGION_PREFIX.length).trim().replace(/^#+/, "");
  if (hex.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  const target = [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  let cache: unknown = sessionData.preview_cache;
  if (cache === null || typeof cache !== "object" || Array.isArray(cache)) return null;
  if (isPreviewCacheArtifactRef(cache)) cache = await hydratePreviewCache(cache, { fields: ["matched_rgb", "mask_solid"] });
  const matched = view((cache as Record<string, unknown>).matched_rgb ?? null);
  const solid = view((cache as Record<string, unknown>).mask_solid ?? null);
  if (matched === null || solid === null || matched.shape.length !== 3 || matched.shape[2]! < 3) return null;
  if (!sameShape2(solid.shape, matched.shape[0]!, matched.shape[1]!)) return null;
  const channels = matched.shape[2]!;
  const out = new Uint8Array(solid.data.length);
  let any = false;
  for (let p = 0; p < out.length; p++) {
    if (Number(solid.data[p]) && Number(matched.data[p * channels]) === target[0]
      && Number(matched.data[p * channels + 1]) === target[1] && Number(matched.data[p * channels + 2]) === target[2]) {
      out[p] = 1;
      any = true;
    }
  }
  return any ? { dtype: "bool", shape: [...solid.shape], data: out } : null;
}

/** `_get_cached_visible_region_mask` */
function cachedVisibleRegionMask(sessionData: SessionData, regionId: unknown): NdArray | null {
  if (typeof regionId !== "string" || !regionId) return null;
  const refs: unknown = sessionData.selected_region_component_refs;
  const ref = refs instanceof Map ? refs.get(regionId) : null;
  if (ref === null || ref === undefined || typeof ref !== "object") return null;
  const label = Number((ref as Record<string, unknown>).label);
  const generation = Number((ref as Record<string, unknown>).generation);
  if (!Number.isInteger(label) || !Number.isInteger(generation)) return null;
  if (generation !== getVisibleRegionGeneration(sessionData)) return null;
  const componentCache = getValidVisibleRegionCache(sessionData);
  if (componentCache === null) return null;
  try {
    return componentMask(componentCache, label);
  } catch (error) {
    if (error instanceof KeyError || error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
}

/** `_get_region_mask_items_for_ids` */
async function regionMaskItemsForIds(sessionData: SessionData, regionIds: string[]): Promise<[string, NdArray][]> {
  const current: unknown = sessionData.selected_region_masks;
  const masks: Map<string, unknown> = current instanceof Map ? current : new Map();
  sessionData.selected_region_masks = masks;
  const out: [string, NdArray][] = [];
  const seen = new Set<string>();
  for (const regionId of regionIds) {
    let mask = masks.get(regionId);
    if (!view(mask) || !("shape" in (mask as object))) {
      const generated = cachedVisibleRegionMask(sessionData, regionId) ?? await selectAllColorMaskForRegionId(sessionData, regionId);
      if (generated !== null) {
        masks.set(regionId, generated);
        mask = generated;
      }
    }
    if (typeof regionId === "string" && view(mask) && "shape" in (mask as object) && !seen.has(regionId)) {
      out.push([regionId, mask as NdArray]);
      seen.add(regionId);
    }
  }
  if (!out.length) {
    let fallback: unknown = sessionData.selected_region_mask ?? null;
    const fallbackId: unknown = sessionData.selected_region_id ?? null;
    if (!view(fallback)) {
      fallback = cachedVisibleRegionMask(sessionData, fallbackId);
      if (typeof fallbackId === "string" && fallback !== null) masks.set(fallbackId, fallback);
    }
    if (typeof fallbackId === "string" && view(fallback) && (!regionIds.length || regionIds.includes(fallbackId))) {
      out.push([fallbackId, fallback as NdArray]);
    }
  }
  return out;
}

/** `_bump_region_replacement_count` */
function bumpRegionReplacementCount(sessionId: string, store: SessionStore, sessionData: SessionData, amount = 1): number {
  let current = Number(sessionData.region_replacement_count || 0);
  if (!Number.isFinite(current)) current = 0;
  const next = Math.max(0, Math.trunc(current) + Math.trunc(amount));
  sessionData.region_replacement_count = next;
  store.put(sessionId, "region_replacement_count", next);
  return next;
}

/** Paint `rgb` with one colour where `mask` is set (`rgb[mask] = color`). */
function paint(rgb: NdArray<"uint8">, mask: NdArray, color: readonly number[]): void {
  for (let p = 0; p < mask.data.length; p++) if (Number(mask.data[p])) rgb.data.set(color, 3 * p);
}

/** `_preview_cache_transaction_with_history`: snapshot, then the transaction; failures to open mark the commit. */
async function openTransactionWithHistory(
  sessionId: string, store: SessionStore, sessionData: SessionData, fields: string[], label: string, operationId: string,
) {
  try {
    const checkpoint = snapshotReplacementState(sessionData, { label });
    const transaction = await openTransaction(sessionId, store, sessionData, fields);
    return { checkpoint, transaction };
  } catch (error) {
    markEditorCommitFailedIfUnpublished(sessionId, store, sessionData, operationId, false, errorType(error));
    throw error;
  }
}

router.post("/region-replace", { body: RegionReplaceRequest, response: RegionReplaceResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  const data = requireSession(store, sessionId);
  const operationId = beginEditorCommit(sessionId, store, data, { operationId: body.operation_id ?? null, operation: "region_replace" });
  let published = false;
  try {
    return await replacementHistoryLock(sessionId).run(async (history) => {
      const { checkpoint, transaction } = await openTransactionWithHistory(sessionId, store, data, [
        "matched_rgb", "material_matrix", "mask_solid", "original_matched_rgb", "original_material_matrix", "quantized_image",
      ], "region_replace", operationId);
      const cache = transaction.cache;
      if (cache.matched_rgb == null) throw previewSessionExpired("Preview cache missing matched_rgb.");
      const matched = asRgb(cache.matched_rgb);
      const [imgH, imgW] = matched.shape as [number, number];
      let regionMask: NdArray | null;
      let maskSource = "click";
      const group = body.gradient_group_index ?? null;
      const region = body.gradient_region_index ?? null;
      if (body.selection_revision != null) {
        maskSource = "selection";
        try {
          regionMask = resolveSelectionMask(data, [imgH, imgW], body.selection_revision);
        } catch (error) {
          if (error instanceof KeyError || error instanceof ValueError) throw new HTTPException(409, error.message);
          throw error;
        }
      } else if (group !== null) {
        regionMask = gradientRegionMask(data, group, region, [imgH, imgW]);
        maskSource = region !== null ? "gradient_region" : "gradient_group";
      } else {
        const items = await regionMaskItemsForIds(data, [String(data.selected_region_id || "")]);
        regionMask = items.length ? items[0]![1] : null;
        if (regionMask === null) throw new HTTPException(409, REGION_SELECTION_REQUIRED_DETAIL);
      }
      const color = ColorReplacementManager.hexToColor(body.replacement_color);
      const replaced = copyRgb(matched);
      paint(replaced, regionMask, color);
      cache.matched_rgb = replaced;
      await syncMaterialMatrixAfterRgbChange(data, cache, matched, replaced);
      const previewBytes = await renderStyledPreviewBytes(replaced, cache);
      const previewId = await registry.registerBytes(sessionId, previewBytes, "preview_region_replaced.png");
      const persisted = await transaction.commit(
        dirtyArrayFields(cache, "matched_rgb", "material_matrix", "quantized_image", "preview_rgba"),
        { metadataFields: REPLACEMENT_CACHE_METADATA_FIELDS },
      );
      published = true;
      invalidateAndPrewarmVisibleRegionCache(sessionId, store, data, cache);
      if (maskSource === "selection") {
        await selectionLock(sessionId).run(() => persistSelectionMask(sessionId, store, data, regionMask!, {
          content_generation: getVisibleRegionGeneration(data), revision: getSelectionRevision(data),
        }));
      }
      bumpRegionReplacementCount(sessionId, store, data, 1);
      await pushReplacementCheckpoint(sessionId, store, data, checkpoint, { held: history });
      const revision = advanceEditorContentRevision(sessionId, store, data);
      const selection = await selectionAfterContentCommit(sessionId, store, data, cache, undefined);
      const previewUrl = `/api/files/${previewId}`;
      publishEditorCommit(sessionId, store, data, {
        operationId, editorContentRevision: revision, selectionRevision: getSelectionRevision(data),
        result: editorCommitResult(data, { cache, previewUrl }),
      });
      // _schedule_or_run_overridden_glb_build with the default generate_segmented_glb
      scheduleGlbBuildBestEffort(sessionId, store, registry, await persistPreviewCache(sessionId, store, persisted));
      const contours = cache.color_contours ?? null;
      if (maskSource === "click") {
        store.put(sessionId, "selected_region_mask", null);
        store.put(sessionId, "selected_region_id", null);
      }
      return {
        preview_url: previewUrl, preview_glb_url: null, color_contours: contours,
        message: "Region color replaced successfully", selection, ...dynamicFields(cache), ...historyFlags(data),
        operation_id: operationId, editor_content_revision: revision,
      };
    });
  } catch (error) {
    handleContentError(error, sessionId, store, data, operationId, published, "Region replacement");
  }
});

/** `_build_mask_for_region_batch_item` */
async function maskForRegionBatchItem(
  sessionId: string, store: SessionStore, sessionData: SessionData, item: Record<string, any>, imgH: number, imgW: number,
  cache: Record<string, any>,
): Promise<[NdArray, string]> {
  const group = item.gradient_group_index ?? null;
  const region = item.gradient_region_index ?? null;
  if (group !== null) {
    return [gradientRegionMask(sessionData, group, region, [imgH, imgW]), region !== null ? "gradient_region" : "gradient_group"];
  }
  if (item.click_x == null || item.click_y == null) {
    throw new HTTPException(400,
      "Each batch item must supply either gradient_group_index (+ optional gradient_region_index) or click_x + click_y.");
  }
  const x = Math.trunc(item.click_x);
  const y = Math.trunc(item.click_y);
  if (!(x >= 0 && x < imgW && y >= 0 && y < imgH)) {
    throw new HTTPException(400, `Coordinates (${x}, ${y}) out of bounds for image ${imgW}x${imgH}.`);
  }
  const [componentCache] = await ensureVisibleRegionComponentCache(sessionId, store, sessionData, cache);
  let label: number;
  try {
    ({ label } = getComponentAt(componentCache, x, y));
  } catch (error) {
    if (error instanceof KeyError) throw new HTTPException(400, `Click (${x}, ${y}) fell on background.`);
    throw error;
  }
  const mask = componentMask(componentCache, label);
  if (!mask.data.some((v) => Boolean(v))) throw new HTTPException(400, `No connected region at (${x}, ${y}).`);
  return [mask, "click"];
}

router.post("/region-replace-batch", { body: RegionReplaceBatchRequest, response: RegionReplaceResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  const data = requireSession(store, sessionId);
  const operationId = beginEditorCommit(sessionId, store, data, {
    operationId: body.operation_id ?? null, operation: "region_replace_batch",
  });
  let published = false;
  try {
    return await replacementHistoryLock(sessionId).run(async (history) => {
      const { checkpoint, transaction } = await openTransactionWithHistory(sessionId, store, data,
        ["matched_rgb", "material_matrix", "mask_solid", "quantized_image"], "region_replace_batch", operationId);
      const cache = transaction.cache;
      if (cache.matched_rgb == null) throw previewSessionExpired("Preview cache missing matched_rgb.");
      const matched = asRgb(cache.matched_rgb);
      const [imgH, imgW] = matched.shape as [number, number];
      const previous = copyRgb(matched);
      const working = copyRgb(matched);
      let anyClick = false;
      for (const item of body.items as Record<string, any>[]) {
        const [mask, source] = await maskForRegionBatchItem(sessionId, store, data, item, imgH, imgW, cache);
        paint(working, mask, ColorReplacementManager.hexToColor(item.replacement_color));
        if (source === "click") anyClick = true;
      }
      cache.matched_rgb = working;
      await syncMaterialMatrixAfterRgbChange(data, cache, previous, working);
      const previewBytes = await renderStyledPreviewBytes(working, cache);
      const previewId = await registry.registerBytes(sessionId, previewBytes, "preview_region_batch_replaced.png");
      const persisted = await transaction.commit(
        dirtyArrayFields(cache, "matched_rgb", "material_matrix", "quantized_image", "preview_rgba"),
        { metadataFields: REPLACEMENT_CACHE_METADATA_FIELDS },
      );
      published = true;
      invalidateAndPrewarmVisibleRegionCache(sessionId, store, data, cache);
      bumpRegionReplacementCount(sessionId, store, data, body.items.length);
      await pushReplacementCheckpoint(sessionId, store, data, checkpoint, { held: history });
      const revision = advanceEditorContentRevision(sessionId, store, data);
      const selection = await selectionAfterContentCommit(sessionId, store, data, cache, undefined);
      const previewUrl = `/api/files/${previewId}`;
      publishEditorCommit(sessionId, store, data, {
        operationId, editorContentRevision: revision, selectionRevision: getSelectionRevision(data),
        result: editorCommitResult(data, { cache, previewUrl }),
      });
      scheduleGlbBuildBestEffort(sessionId, store, registry, persisted);
      const contours = cache.color_contours ?? null;
      if (anyClick) {
        store.put(sessionId, "selected_region_mask", null);
        store.put(sessionId, "selected_region_id", null);
      }
      return {
        preview_url: previewUrl, preview_glb_url: null, color_contours: contours,
        message: `Batch replaced ${body.items.length} regions successfully`, ...dynamicFields(cache), ...historyFlags(data),
        operation_id: operationId, editor_content_revision: revision, selection,
      };
    });
  } catch (error) {
    handleContentError(error, sessionId, store, data, operationId, published, "Batch region replacement");
  }
});

router.post("/region-requantize", { body: RegionRequantizeRequest, response: RegionReplaceResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  const data = requireSession(store, sessionId);
  const operationId = beginEditorCommit(sessionId, store, data, {
    operationId: body.operation_id ?? null, operation: "region_requantize",
  });
  let published = false;
  try {
    return await replacementHistoryLock(sessionId).run(async (history) => {
      const { checkpoint, transaction } = await openTransactionWithHistory(sessionId, store, data,
        ["matched_rgb", "material_matrix", "mask_solid", "quantized_image"], "region_requantize", operationId);
      const cache = transaction.cache;
      if (cache.matched_rgb == null) throw previewSessionExpired(MATCHED_COLORS_UNAVAILABLE_DETAIL);
      const matched = asRgb(cache.matched_rgb);
      const materialSource = String(data.material_source || "lut");
      if (materialSource !== "material_archive") {
        throw new HTTPException(409,
          `Region re-quantisation is only available in material-archive mode; current material_source is '${materialSource}'.`);
      }
      const regionMap = view(data.gradient_region_id_map ?? null);
      if (regionMap === null) throw previewSessionExpired(GRADIENT_REGION_METADATA_UNAVAILABLE_DETAIL);
      const [imgH, imgW] = matched.shape as [number, number];
      if (!sameShape2(regionMap.shape, imgH, imgW)) throw previewSessionExpired(GRADIENT_REGION_METADATA_STALE_DETAIL);
      const selected: unknown = data.selected_materials || [];
      if (!Array.isArray(selected) || !selected.length) {
        throw previewSessionExpired("Session has no selected materials for material-archive mode.");
      }
      let materials;
      try {
        materials = await loadMultipleMaterials(selected as string[], {
          materialsDir: data.project_materials_dir ? String(data.project_materials_dir) : null,
        });
      } catch (error) {
        if (error instanceof OSError || error instanceof PyTypeError || error instanceof ValueError) {
          regionRequantizeError(error, 409, REGION_REQUANTIZE_MATERIALS_UNAVAILABLE_DETAIL, sessionId, "load_materials");
        }
        throw error;
      }
      const layerCount = Math.trunc(Number(data.material_layer_count || cache.color_layers || 10));
      const layerHeightMm = Number(data.material_layer_height_mm || cache.layer_height_mm || data.layer_height_mm || 0.08);
      const substrate = String(cache.material_substrate || data.material_substrate || "white");
      const gridResolution = Math.trunc(Number(data.material_grid_resolution || DEFAULT_GRID_RESOLUTION));
      const [solverCache] = await loadMaterialSolverCacheWithFallback(materials, layerCount, layerHeightMm, substrate, {
        gridResolution,
      });
      if (solverCache === null) throw previewSessionExpired(MATERIAL_SOLVER_CACHE_UNAVAILABLE_DETAIL);
      const imagePath: unknown = data.image_path;
      if (!imagePath || typeof imagePath !== "string" || !(await fileExists(imagePath))) {
        throw previewSessionExpired("Session has no original image_path on disk; re-upload.");
      }
      let original: NdArray<"uint8">;
      try {
        await initImageCodec();
        const ext = /\.[^./]*$/.exec(imagePath)?.[0] ?? "";
        let image = (await openImageAsync(await readFileBytes(imagePath), { filename: imagePath, extension: ext })).convert("RGB");
        if (image.width !== imgW || image.height !== imgH) image = image.resize(imgW, imgH, "LANCZOS");
        const array = image.toUint8Array();
        original = { dtype: "uint8", shape: [array.height, array.width, 3], data: array.data };
      } catch (error) {
        if (error instanceof OSError || error instanceof ValueError) {
          regionRequantizeError(error, 409, REGION_REQUANTIZE_SOURCE_IMAGE_UNAVAILABLE_DETAIL, sessionId, "load_source_image");
        }
        throw error;
      }
      const targets = (body.targets as { gradient_group_index: number; gradient_region_index: number }[])
        .map((t) => [t.gradient_group_index, t.gradient_region_index] as [number, number]);
      // Targets whose region is gone (the group was merged into one region) widen to their whole group, once.
      const working = { dtype: "uint32" as const, shape: [imgH, imgW], data: Uint32Array.from(regionMap.data, (v) => Number(v) >>> 0) };
      const widened = new Set<number>();
      for (const [g, r] of targets) {
        const encoded = (g * REGION_ID_ENCODING_MULTIPLIER + r) >>> 0;
        if (working.data.includes(encoded)) continue;
        const inGroup = (v: number) => Math.floor(v / REGION_ID_ENCODING_MULTIPLIER) === g;
        if (!working.data.some(inGroup)) continue;
        if (widened.has(g)) continue;
        for (let i = 0; i < working.data.length; i++) if (inGroup(working.data[i]!)) working.data[i] = encoded;
        widened.add(g);
      }
      let newMatched: NdArray<"uint8">;
      let rewritten: number;
      try {
        [newMatched, rewritten] = await requantizeGradientRegions(await sharedOpenCV(), {
          matchedRgb: matched, originalSourceRgb: original, regionIdMap: working as NdArray, targets, materials,
          materialSolverCache: solverCache, localQuantizeColors: body.local_quantize_colors,
        });
      } catch (error) {
        if (error instanceof ValueError || error instanceof PyTypeError) {
          regionRequantizeError(error, 409, REGION_REQUANTIZE_REQUEST_INVALID_DETAIL, sessionId, "requantize_core");
        }
        throw error;
      }
      cache.matched_rgb = newMatched;
      await syncMaterialMatrixAfterRgbChange(data, cache, matched, newMatched);
      cache.color_palette = paletteOf(cache);
      const solid = view(cache.mask_solid ?? null);
      const solidMask = solid && sameShape2(solid.shape, imgH, imgW) ? boolMask(solid) : null;
      const codes = new Set<number>();
      for (let p = 0; p < imgH * imgW; p++) {
        if (solidMask && !solidMask[p]) continue;
        codes.add((newMatched.data[3 * p]! << 16) | (newMatched.data[3 * p + 1]! << 8) | newMatched.data[3 * p + 2]!);
      }
      const previousCap = Math.trunc(Number(cache.glb_max_meshes || 0));
      if (codes.size > previousCap) cache.glb_max_meshes = codes.size;
      const refreshedGroups = await recomputeGradientGroupsIntoSession(cache, sessionId, store);
      const previewBytes = await renderStyledPreviewBytes(newMatched, cache);
      const previewId = await registry.registerBytes(sessionId, previewBytes, "preview_region_requantized.png");
      const persisted = await transaction.commit(
        dirtyArrayFields(cache, "matched_rgb", "material_matrix", "quantized_image", "preview_rgba"),
        { metadataFields: [...REPLACEMENT_CACHE_METADATA_FIELDS, "glb_max_meshes"] },
      );
      published = true;
      invalidateAndPrewarmVisibleRegionCache(sessionId, store, data, cache);
      bumpRegionReplacementCount(sessionId, store, data, body.targets.length);
      await pushReplacementCheckpoint(sessionId, store, data, checkpoint, { held: history });
      const revision = advanceEditorContentRevision(sessionId, store, data);
      const selection = await selectionAfterContentCommit(sessionId, store, data, cache, undefined);
      const previewUrl = `/api/files/${previewId}`;
      publishEditorCommit(sessionId, store, data, {
        operationId, editorContentRevision: revision, selectionRevision: getSelectionRevision(data),
        result: editorCommitResult(data, { cache, previewUrl }),
      });
      scheduleGlbBuildBestEffort(sessionId, store, registry, persisted);
      return {
        preview_url: previewUrl, preview_glb_url: null, color_contours: cache.color_contours ?? null,
        message: `Re-quantised ${body.targets.length} region(s) with ${body.local_quantize_colors} colours; rewrote ${rewritten} pixels.`,
        gradient_groups: refreshedGroups, ...dynamicFields(cache), ...historyFlags(data),
        operation_id: operationId, editor_content_revision: revision, selection,
      };
    });
  } catch (error) {
    if (error instanceof PreviewCacheRevisionConflict) {
      markEditorCommitFailedIfUnpublished(sessionId, store, data, operationId, published, error.name);
      regionRequantizeError(error, 409, REGION_REQUANTIZE_CACHE_CONFLICT_DETAIL, sessionId, "preview_cache_commit");
    }
    handleContentError(error, sessionId, store, data, operationId, published, "Region re-quantisation");
  }
});

// ================================================================ step D: recipes

const RECIPE_OVERRIDE_APPLY_FAILED_DETAIL = "Recipe override could not be applied. Check the server log for details.";

const APPLY_CANONICAL_RGB: Record<string, [number, number, number]> = {
  cyan: [0, 183, 235], magenta: [230, 0, 126], yellow: [255, 212, 0], black: [17, 17, 17], white: [245, 245, 245],
  red: [229, 57, 53], green: [67, 160, 71], blue: [30, 136, 229], orange: [251, 140, 0], purple: [142, 36, 170],
  pink: [236, 64, 122], gray: [158, 158, 158], grey: [158, 158, 158], brown: [121, 85, 72],
};

/** `_rgb_to_lab`: cv2.cvtColor of uint8 RGB, as float64. */
async function rgbToLab8(rgb: readonly number[]): Promise<number[]> {
  const cv = await sharedOpenCV();
  return Array.from(cv.cvtColor({ data: Uint8Array.from(rgb), height: 1, width: 1, channels: 3 }, COLOR_RGB2LAB).data, Number);
}

/** `_resolve_recipe_source_metadata`: the LUT metadata, and the LUT rgb and stacks (null for material archives). */
async function resolveRecipeSourceMetadata(
  sessionData: SessionData, cache: Record<string, any>,
): Promise<[LUTMetadata, any, any]> {
  if (String(sessionData.material_source || "lut") === "material_archive") {
    const selected: unknown = sessionData.selected_materials || [];
    if (!Array.isArray(selected) || !selected.length) {
      throw previewSessionExpired("Material-archive session missing selected_materials. Preview again first.");
    }
    const slotNames = Array.isArray(cache.slot_names) ? [...cache.slot_names] : [];
    const baseChannelIdx = sessionData.material_backing_material_index
      ?? inferMaterialArchiveBaseChannelIdx(selected, slotNames, cache.preview_colors || new Map());
    const palette = selected.map((dirName, idx) => {
      const rawSlot = idx < slotNames.length ? slotNames[idx] : null;
      return paletteEntry({ color: rawSlot ? String(rawSlot) : String(dirName), material: String(dirName) });
    });
    const layerCount = Math.trunc(Number(sessionData.material_layer_count || palette.length || 1));
    const layerHeightMm = Number(sessionData.material_layer_height_mm || 0.08);
    if (!Number.isFinite(layerCount) || !Number.isFinite(layerHeightMm)) {
      throw previewSessionExpired();
    }
    return [new LUTMetadata({
      palette, max_color_layers: layerCount, layer_height_mm: layerHeightMm, base_channel_idx: baseChannelIdx,
      layer_order: "Top2Bottom",
    } as never), null, null];
  }
  const lutPath: unknown = sessionData.lut_path;
  if (typeof lutPath !== "string" || !lutPath || !(await lutPathExists(lutPath))) {
    throw previewSessionExpired("LUT/source file missing. Preview again first.");
  }
  const { rgb, stacks, metadata } = await LUTManager.loadLutWithMetadata(lutPath);
  return [metadata, rgb, stacks];
}

/** Look up an int key in a dict that may be a Map with number keys or an object with string keys. */
function intKeyGet(source: unknown, key: number): unknown {
  if (source instanceof Map) return source.get(key) ?? source.get(String(key)) ?? null;
  if (source !== null && typeof source === "object" && !Array.isArray(source)) {
    return (source as Record<string, unknown>)[String(key)] ?? null;
  }
  return null;
}
const isDictLike = (v: unknown) => v instanceof Map || (v !== null && typeof v === "object" && !Array.isArray(v) && !view(v));

/** `_cache_preview_rgb` */
function cachePreviewRgb(cache: Record<string, any>, channel: number): number[] | null {
  if (channel < 0) return null;
  const conf = cache.color_conf;
  const confPreview = conf instanceof Map ? conf.get("preview") : conf?.preview;
  for (const source of [cache.preview_colors, confPreview]) {
    if (!isDictLike(source)) continue;
    const rgba = intKeyGet(source, channel);
    if (rgba == null) continue;
    const values = view(rgba) ? Array.from(view(rgba)!.data, Number) : Array.isArray(rgba) ? rgba.map(Number) : null;
    if (values !== null && values.length >= 3) return values.slice(0, 3).map((v) => v & 0xff);
  }
  return null;
}

const topLayerChannel = (recipe: readonly number[], order: string): number | null =>
  recipe.length ? Math.trunc(order === "Top2Bottom" ? recipe[0]! : recipe.at(-1)!) : null;

/** `_prepare_dynamic_manual_recipe` */
function prepareDynamicManualRecipe(
  sessionData: SessionData, recipe: readonly number[], layerOrder: string, colorLayers: number | null,
): Record<string, any> {
  const order = normalizeLayerOrder(layerOrder);
  const actual = recipe.map((v) => Math.trunc(v));
  if (colorLayers !== null && Math.trunc(colorLayers) !== actual.length) {
    throw new HTTPException(422, "color_layers must equal the submitted dynamic recipe length.");
  }
  const minimum = Math.trunc(Number(sessionData.material_min_layer_count || 5));
  const maximum = Math.trunc(Number(sessionData.material_max_layer_count || 10));
  if (!(minimum <= actual.length && actual.length <= maximum)) {
    throw new HTTPException(422, `Dynamic actual recipe length must be within the preview range ${minimum}-${maximum}.`);
  }
  const selected = (sessionData.selected_materials || []) as unknown[];
  const backing = resolveMaterialBackingIndex(physicalMaterialNames(sessionData), sessionData.material_backing_material_index);
  if (actual.some((v) => v < 0 || v >= selected.length)) {
    throw new HTTPException(422, "Dynamic recipe contains a material index outside selected_materials.");
  }
  const actualT2B = convertRecipeBetweenOrders(actual, order, "Top2Bottom");
  const printT2B = padRecipeToLayerCount(actualT2B, maximum, backing, "Top2Bottom");
  return {
    actual_recipe_top_to_bottom: actualT2B, print_recipe_top_to_bottom: printT2B, actual_layer_count: actualT2B.length,
    padding_layer_count: maximum - actualT2B.length, backing_material_index: backing,
  };
}

/** `_resolve_dynamic_region_actual_recipe` */
function resolveDynamicRegionActualRecipe(
  sessionData: SessionData, cache: Record<string, any>, regionId: string, regionMask: NdArray, printT2B: number[],
): number[] {
  const conflict = (detail: string): never => {
    throw previewSessionExpired(detail);
  };
  const minimum = Math.trunc(Number(sessionData.material_min_layer_count || 5));
  const maximum = Math.trunc(Number(sessionData.material_max_layer_count || 10));
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum)) conflict("Dynamic layer range metadata is inconsistent. Re-run preview.");
  const selected: unknown = sessionData.selected_materials || [];
  if (!Array.isArray(selected) || !selected.length) conflict("Dynamic backing material metadata is unavailable. Re-run preview.");
  let backing = 0;
  try {
    backing = resolveMaterialBackingIndex(physicalMaterialNames(sessionData), sessionData.material_backing_material_index);
  } catch (error) {
    if (!(error instanceof HTTPException)) throw error;
    conflict("Dynamic backing material metadata is inconsistent. Re-run preview.");
  }
  const sampled = printT2B.map(Math.trunc);
  const validate = (item: Record<string, any>): number[] => {
    const ints = (v: unknown) => {
      if (!Array.isArray(v)) throw new PyTypeError("not iterable");
      return v.map((x) => {
        const n = Number(x);
        if (!Number.isFinite(n)) throw new ValueError("invalid");
        return Math.trunc(n);
      });
    };
    let actual: number[] = [];
    let printValues: number[] = [];
    let actualCount = 0;
    let paddingCount = 0;
    try {
      actual = ints(item.actual_recipe_top_to_bottom);
      printValues = ints(item.print_recipe_top_to_bottom);
      actualCount = Math.trunc(Number(item.actual_layer_count));
      paddingCount = Math.trunc(Number(item.padding_layer_count));
      if (!Number.isFinite(actualCount) || !Number.isFinite(paddingCount)) throw new ValueError("invalid");
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      conflict("Dynamic region recipe metadata is inconsistent. Re-run preview.");
    }
    const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
    if (!(minimum <= actualCount && actualCount <= maximum) || actualCount !== actual.length || printValues.length !== maximum
      || paddingCount !== maximum - actualCount || !same(printValues.slice(0, actualCount), actual)
      || printValues.slice(actualCount).some((v) => v !== backing) || !same(printValues, sampled)) {
      conflict("Dynamic region recipe metadata is inconsistent. Re-run preview.");
    }
    return actual;
  };
  let sampleIndex = 0;
  for (let i = 0; i < regionMask.data.length; i++) if (Number(regionMask.data[i])) { sampleIndex = i; break; }
  const liveMasks: unknown = sessionData.selected_region_masks || new Map();
  const hasLive = (id: string) => liveMasks instanceof Map ? liveMasks.has(id) : Object.hasOwn(liveMasks as object, id);
  const hasSnapshots = Object.hasOwn(sessionData, RECIPE_OVERRIDE_APPLIED_MASKS_KEY);
  for (const item of [...((sessionData.recipe_overrides || []) as unknown[])].reverse()) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const saved = String((item as Record<string, unknown>).region_id || "");
    if (hasSnapshots || hasLive(saved)) {
      let masks: Map<string, NdArray>;
      try {
        masks = resolveRecipeOverrideMasks(sessionData, [item], regionMask.shape as [number, number]);
      } catch (error) {
        if (!(error instanceof ValueError)) throw error;
        return conflict("Dynamic region recipe mask is inconsistent. Re-run preview.");
      }
      if (Number(masks.get(saved)!.data[sampleIndex])) return validate(item as Record<string, any>);
    } else if (saved === regionId) {
      return validate(item as Record<string, any>);
    }
  }
  const info = cache.material_dynamic_layer_info;
  const colors = info !== null && typeof info === "object" ? info.colors : null;
  for (const item of Array.isArray(colors) ? colors : []) {
    if (item === null || typeof item !== "object") continue;
    const saved = item.print_recipe_top_to_bottom;
    if (!Array.isArray(saved) || saved.length !== printT2B.length || saved.some((v: unknown, i: number) => Math.trunc(Number(v)) !== Math.trunc(printT2B[i]!))) continue;
    return validate(item);
  }
  throw previewSessionExpired("Dynamic actual recipe metadata is unavailable. Re-run preview.");
}

/** `_pure_stack_rgb` */
function pureStackRgb(rgb: any, stacks: any, channel: number): number[] | null {
  const r = view(rgb);
  const s = view(stacks);
  if (r === null || s === null || r.shape.length !== 2 || s.shape.length !== 2) return null;
  if (s.shape[0] !== r.shape[0] || s.shape[1] === 0) return null;
  const [rows, columns] = s.shape as [number, number];
  for (let row = 0; row < rows; row++) {
    let all = true;
    for (let c = 0; c < columns; c++) if (Number(s.data[row * columns + c]) !== channel) { all = false; break; }
    if (!all) continue;
    const width = r.shape[1]!;
    if (width < 3) return null;
    return Array.from({ length: 3 }, (_, i) => Number(r.data[row * width + i]) & 0xff);
  }
  return null;
}

/** `_hex_to_rgb_triple` */
function hexToRgbTriple(hex: string): [number, number, number] {
  const raw = hex.trim().replace(/^#+/, "");
  if (raw.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(raw)) throw new ValueError(`Invalid virtual material hex: '${hex}'`);
  const value = Number.parseInt(raw, 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** `_recalc_matched_rgb_for_padded_pixels`: forward-model colours of the padded recipes of other pixels. */
async function recalcMatchedRgbForPaddedPixels(
  updated: NdArray<"uint8">, matrix: NdArray, nonOverride: Uint8Array, sessionData: SessionData, layerHeightMm: number,
  substrate: string,
): Promise<void> {
  let materials;
  try {
    materials = await loadMultipleMaterials(physicalMaterialNames(sessionData), {
      materialsDir: sessionData.project_materials_dir ? String(sessionData.project_materials_dir) : null,
    });
  } catch (error) {
    if (error instanceof Error) return;
    throw error;
  }
  const layers = matrix.shape[2]!;
  const cached = new Map<string, Uint8Array | null>();
  for (let p = 0; p < nonOverride.length; p++) {
    if (!nonOverride[p]) continue;
    const row = Array.from({ length: layers }, (_, z) => Math.trunc(Number(matrix.data[p * layers + z])));
    const key = row.join(",");
    if (!cached.has(key)) {
      let value: Uint8Array | null = null;
      if (!row.some((v) => v < 0)) {
        try {
          value = predictMaterialRecipeSrgb(Int32Array.from(row.reverse()), materials, layerHeightMm, substrate);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
        }
      }
      cached.set(key, value);
    }
    const value = cached.get(key);
    if (value) updated.data.set(value.subarray(0, 3), 3 * p);
  }
}

router.post("/predict-recipe", { body: RecipePredictRequest, response: RecipePredictResponse }, async ({ body }) => {
  const data = requireSession(sessionStore, body.session_id);
  const cache: Record<string, any> = data.preview_cache || {};
  const isArchive = String(data.material_source || "lut") === "material_archive";
  const [metadata] = await resolveRecipeSourceMetadata(data, cache);
  const channels = metadata.palette.length;
  let prediction: { rgb: number[]; lab: number[]; source: string; runtime_mode_key: string | null };
  try {
    if (isArchive && body.recipe.some((channel: number) => !(channel >= 0 && channel < channels))) {
      const virtuals = body.virtual_materials ?? [];
      if (data.material_dynamic_layer_count_enabled
        || body.recipe.some((channel: number) => !(channel >= 0 && channel < channels + virtuals.length))) {
        throw new HTTPException(422, "Invalid material recipe channel");
      }
      const top = topLayerChannel(body.recipe, body.layer_order);
      if (top === null) throw new HTTPException(422, "Missing recipe layer");
      const rgb = top >= channels ? hexToRgbTriple(virtuals[top - channels]!.hex)
        : cachePreviewRgb(getPreviewCacheMetadata(cache), top);
      if (rgb === null) throw new ValueError("Missing material preview colour");
      prediction = { rgb, lab: await rgbToLab8(rgb), source: "virtual_material", runtime_mode_key: null };
    } else if (!isArchive) {
      const result = await predictRecipeColor(await sharedOpenCV(), metadata, body.recipe, body.layer_height_mm,
        body.color_layers, body.layer_order);
      prediction = { ...result, runtime_mode_key: result.runtime_mode_key ?? null };
    } else {
      try {
        const materials = await loadMultipleMaterials(physicalMaterialNames(data), {
          materialsDir: data.project_materials_dir ? String(data.project_materials_dir) : null,
        });
        let recipe = [...body.recipe];
        let order = body.layer_order;
        if (data.material_dynamic_layer_count_enabled) {
          recipe = prepareDynamicManualRecipe(data, body.recipe, body.layer_order, body.color_layers).print_recipe_top_to_bottom;
          order = "Top2Bottom";
        }
        const b2t = convertRecipeBetweenOrders(recipe, order, "Bottom2Top");
        const substrate = String(cache.material_substrate || data.material_substrate || "white");
        const rgb = Array.from(predictMaterialRecipeSrgb(Int32Array.from(b2t), materials, body.layer_height_mm, substrate));
        prediction = { rgb, lab: await rgbToLab8(rgb), source: "material_archive_forward_model", runtime_mode_key: null };
      } catch (error) {
        if (!(error instanceof ValueError || error instanceof OSError)) throw error;
        const top = topLayerChannel(body.recipe, body.layer_order);
        const rgb = (top !== null ? cachePreviewRgb(cache, top) : null) ?? [128, 128, 128];
        prediction = { rgb, lab: await rgbToLab8(rgb), source: "material_archive_preview", runtime_mode_key: null };
      }
    }
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError) {
      throw new HTTPException(422, error.message);
    }
    throw error;
  }
  return {
    status: "ok", message: "Recipe color predicted", rgb: prediction.rgb.map(Math.trunc), lab: prediction.lab.map(Number),
    source: String(prediction.source ?? "unknown"),
    runtime_mode_key: prediction.runtime_mode_key != null ? String(prediction.runtime_mode_key) : null,
  };
});

router.post("/region-recipe", { body: RegionRecipeRequest }, async ({ body }) => {
  const data = requireSession(sessionStore, body.session_id);
  const cache = await requirePreviewCacheFields(data, ["material_matrix"]);
  const matrix = view(cache.material_matrix ?? null) as NdArray | null;
  if (matrix === null) throw previewSessionExpired("Preview cache missing material_matrix. Preview again first.");
  const items = await regionMaskItemsForIds(data, [...body.region_ids]);
  if (!items.length) throw new HTTPException(409, "No selected regions available for recipe sampling.");
  const order = normalizeLayerOrder(body.layer_order);
  const dynamicEnabled = Boolean(data.material_dynamic_layer_count_enabled ?? false);
  const layerHeightMm = Number(cache.layer_height_mm || data.material_layer_height_mm || 0.08);
  const channels = ((data.selected_materials || []) as unknown[]).length;
  let physicalCount = channels;
  let virtuals: VirtualMaterial[] = [];
  if (channels && !dynamicEnabled && data.material_source === "material_archive") {
    physicalCount = physicalPaletteLength(data, channels);
    [virtuals] = buildVirtualMaterialRegistry(
      (data.recipe_overrides || []) as unknown[], physicalCount, { recipeChannels: channels });
  }
  const entries: Record<string, unknown>[] = [];
  for (const [regionId, mask] of items) {
    // _sample_region_recipe_top2bottom: the stack of the first masked pixel, without the -1 layers
    let recipe: number[] | null = null;
    const layers = matrix.shape[2];
    if (matrix.shape.length === 3 && sameShape2(mask.shape, matrix.shape[0]!, matrix.shape[1]!)) {
      const first = Array.from(mask.data as ArrayLike<number>).findIndex((v) => Number(v));
      if (first >= 0) {
        const stack = Array.from({ length: layers! }, (_, z) => Math.trunc(Number(matrix.data[first * layers! + z])));
        recipe = stack.filter((v) => v >= 0);
        if (!recipe.length) recipe = null;
      }
    }
    if (recipe === null) {
      if (dynamicEnabled) throw previewSessionExpired("Dynamic region print recipe is unavailable. Re-run preview.");
      entries.push({ region_id: regionId, recipe: [], color_layers: matrix.shape[2], layer_height_mm: layerHeightMm, layer_order: order });
      continue;
    }
    if (dynamicEnabled) recipe = resolveDynamicRegionActualRecipe(data, cache, regionId, mask, recipe);
    else if (physicalCount > channels) {
      // Only channels that can be edited. The padding of a shorter recipe on the substrate side is made again when
      // the recipe is applied.
      while (recipe.at(-1) === channels) recipe.pop();
      recipe = recipe.map((channel) => (channel >= physicalCount ? channel - 1 : channel));
    }
    const out = convertRecipeBetweenOrders(recipe, "Top2Bottom", order);
    entries.push({
      region_id: regionId, recipe: out, virtual_materials: virtuals.length ? virtuals : null, color_layers: out.length,
      layer_height_mm: layerHeightMm, layer_order: order,
    });
  }
  // `response_model_exclude_none=True`
  return jsonResponse(t.excludeNone(RegionRecipeResponse.parse({
    status: "ok", message: "Region recipes resolved", recipes: entries,
  })));
});

router.post("/apply-recipe-override", { body: RecipeOverrideApplyRequest, response: RecipeOverrideApplyResponse }, async ({ body }) => {
  const sessionId = body.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  const data = requireSession(store, sessionId);
  const operationId = beginEditorCommit(sessionId, store, data, {
    operationId: body.operation_id ?? null, operation: "apply_recipe_override",
  });
  const rollbackKeys = ["preview_cache", "recipe_overrides", "recipe_override_count", RECIPE_OVERRIDE_APPLIED_MASKS_KEY];
  let published = false;
  return replacementHistoryLock(sessionId).run(async (history) => {
    const { checkpoint, transaction } = await openTransactionWithHistory(sessionId, store, data,
      ["matched_rgb", "material_matrix", "mask_solid", "quantized_image"], "apply_recipe_override", operationId);
    const cache = transaction.cache;
    const abort = (error: unknown): never => {
      markEditorCommitFailedIfUnpublished(sessionId, store, data, operationId, false, errorType(error));
      throw error;
    };
    const snapshot = new Map(rollbackKeys.map((key) => [key, Object.hasOwn(data, key) ? structuredClone(data[key]) : undefined]));
    const restore = () => {
      for (const [key, value] of snapshot) {
        if (value === undefined) delete data[key];
        else data[key] = structuredClone(value);
      }
    };
    if (cache.matched_rgb == null || cache.material_matrix == null) {
      abort(previewSessionExpired("Preview cache missing matched_rgb or material_matrix."));
    }
    const matched = asRgb(cache.matched_rgb);
    let matrix = copyAny(cache.material_matrix) as NdArray;
    const items = await regionMaskItemsForIds(data, [...body.region_ids]);
    if (!items.length) abort(new HTTPException(409, "No selected regions available for recipe override."));
    const appliedSrc: unknown = data[RECIPE_OVERRIDE_APPLIED_MASKS_KEY];
    const applied: Map<string, unknown> = appliedSrc instanceof Map ? new Map(appliedSrc) : new Map();
    for (const [regionId, mask] of items) applied.set(String(regionId), packAppliedRegionMask(mask));
    const existing = [...((data.recipe_overrides || []) as Record<string, unknown>[])];
    const isArchive = String(data.material_source || "lut") === "material_archive";
    let metadata: LUTMetadata;
    let lutRgb: any;
    let lutStacks: any;
    try {
      [metadata, lutRgb, lutStacks] = await resolveRecipeSourceMetadata(data, cache);
    } catch (error) {
      return abort(error);
    }
    try {
      const paletteLength = metadata.palette.length;
      const virtuals = [...((body.virtual_materials ?? []) as { name: string; hex: string }[])];
      const allowedUpper = paletteLength + virtuals.length;
      let dynamicRecipe: Record<string, any> | null = null;
      if (isArchive && data.material_dynamic_layer_count_enabled) {
        if (virtuals.length) throw new HTTPException(422, "Dynamic material recipes may only reference the selected material archives.");
        dynamicRecipe = prepareDynamicManualRecipe(data, body.recipe, body.layer_order, body.color_layers);
      }
      if (paletteLength > 0 || virtuals.length) {
        body.recipe.forEach((channel: number, idx: number) => {
          if (channel < 0 || channel >= allowedUpper) {
            throw new HTTPException(422,
              `recipe[${idx}]=${channel} out of range; LUT has ${paletteLength} channel(s) and ${virtuals.length} virtual material(s) were supplied.`);
          }
        });
      }
      const top = topLayerChannel(body.recipe, body.layer_order);
      let predicted: number[] | null = null;
      let predictedLab: number[] = [];
      let source: string | null = null;
      let runtimeModeKey: string | null = null;
      let matchMode = "";
      if (top !== null && top >= paletteLength && virtuals.length) {
        const offset = top - paletteLength;
        if (offset >= 0 && offset < virtuals.length) {
          predicted = hexToRgbTriple(virtuals[offset]!.hex);
          predictedLab = await rgbToLab8(predicted);
          source = "virtual_material";
          matchMode = "virtual_material";
        }
      }
      if (predicted === null) {
        try {
          if (virtuals.length && body.recipe.some((ch: number) => ch >= paletteLength)) {
            throw new ValueError("No predictive runtime is available for virtual materials");
          }
          if (isArchive) {
            try {
              const materials = await loadMultipleMaterials(physicalMaterialNames(data), {
                materialsDir: data.project_materials_dir ? String(data.project_materials_dir) : null,
              });
              const recipe = dynamicRecipe !== null ? dynamicRecipe.print_recipe_top_to_bottom : body.recipe;
              const order = dynamicRecipe !== null ? "Top2Bottom" : body.layer_order;
              const b2t = convertRecipeBetweenOrders(recipe, order, "Bottom2Top");
              const substrate = String(cache.material_substrate || data.material_substrate || "white");
              predicted = Array.from(predictMaterialRecipeSrgb(Int32Array.from(b2t), materials, body.layer_height_mm, substrate));
              predictedLab = await rgbToLab8(predicted);
              source = "material_archive_forward_model";
              matchMode = "predictive";
            } catch (error) {
              if (error instanceof ValueError || error instanceof OSError) {
                throw new ValueError(`No predictive runtime is available for material archive: ${error.message}`);
              }
              throw error;
            }
          } else {
            const result = await predictRecipeColor(await sharedOpenCV(), metadata, body.recipe, body.layer_height_mm,
              body.color_layers, body.layer_order);
            if (!Array.isArray(result.rgb) || result.rgb.length !== 3) throw new ValueError("Predicted RGB payload is invalid");
            predicted = result.rgb.map((v) => v & 0xff);
            predictedLab = result.lab.map(Number);
            source = result.source;
            runtimeModeKey = result.runtime_mode_key ?? null;
            matchMode = "predictive";
          }
        } catch (error) {
          if (!(error instanceof ValueError)) throw error;
          const message = error.message;
          const canFallback = message.includes("No predictive runtime") || message.includes("not present in the runtime package")
            || message.includes("exact prediction unavailable");
          if (!canFallback) throw error;
          const channel = top ?? 0;
          let fallback = pureStackRgb(lutRgb, lutStacks, channel) ?? cachePreviewRgb(cache, channel);
          if (fallback === null && channel >= 0 && channel < paletteLength) {
            const name = metadata.palette[channel]!.color;
            fallback = name ? APPLY_CANONICAL_RGB[name.trim().toLowerCase()] ?? null : null;
          }
          predicted = fallback ?? [128, 128, 128];
          predictedLab = await rgbToLab8(predicted);
          source = isArchive ? "material_archive_preview"
            : message.includes("not present in the runtime package") || message.includes("exact prediction unavailable")
              ? "runtime_package_fallback" : "pure_stack_fallback";
          runtimeModeKey = null;
          matchMode = source;
        }
      }
      // The session keeps the recipe as the editor sent it. Only the matrix and the palettes have a slot for an
      // independent backing, and share a virtual material between regions.
      const physicalCount = physicalPaletteLength(data, paletteLength);
      const virtualPayload = virtuals.map((m) => ({ name: m.name, hex: m.hex }));
      const pendingRegion = items[0]![0];
      const [registryEntries, mappings] = buildVirtualMaterialRegistry(
        [...existing, { region_id: pendingRegion, virtual_materials: virtualPayload }], physicalCount,
        { recipeChannels: paletteLength });
      extendVirtualPalette(cache, physicalCount, registryEntries);
      const channelMap = mappings.get(pendingRegion) ?? new Map<number, number>();

      const currentLayers = matrix.shape[2]!;
      let targetLayers = Math.trunc(body.color_layers);
      let solid: Uint8Array | null = null;
      if (dynamicRecipe !== null) {
        const configured = Math.trunc(Number(data.material_max_layer_count || 10));
        if (currentLayers !== configured) {
          throw previewSessionExpired("Dynamic material matrix width does not match the preview maximum. Re-run preview.");
        }
        targetLayers = configured;
      }
      const base = Math.trunc(Number(metadata.base_channel_idx));
      if (targetLayers > currentLayers) {
        const pad = targetLayers - currentLayers;
        const maskView = view(cache.mask_solid ?? null);
        if (maskView === null) {
          throw previewSessionExpired("Preview cache missing mask_solid; re-run preview before applying recipe override.");
        }
        if (!sameShape2(maskView.shape, matrix.shape[0]!, matrix.shape[1]!)) {
          throw previewSessionExpired("mask_solid shape does not match material_matrix; re-run preview before applying recipe override.");
        }
        solid = boolMask(maskView);
        matrix = ensureMaterialMatrixSignedCapacity(matrix, -1, base);
        const [h, w] = matrix.shape as [number, number];
        const Ctor = matrix.data.constructor as new (n: number) => any;
        const data2 = new Ctor(h * w * targetLayers);
        const bigint = data2 instanceof BigInt64Array;
        const conv = (v: number) => (bigint ? BigInt(v) : v);
        const before = metadata.layer_order === "Bottom2Top";
        for (let p = 0; p < h * w; p++) {
          const padValue = conv(solid[p] ? base : -1);
          for (let z = 0; z < targetLayers; z++) {
            const fromPad = before ? z < pad : z >= currentLayers;
            data2[p * targetLayers + z] = fromPad ? padValue : matrix.data[p * currentLayers + (before ? z - pad : z)];
          }
        }
        matrix = { dtype: matrix.dtype, shape: [h, w, targetLayers], data: data2 } as NdArray;
      }
      const recipeFull = dynamicRecipe !== null ? (dynamicRecipe.print_recipe_top_to_bottom as number[])
        : padRecipeToLayerCount(convertRecipeBetweenOrders(
          body.recipe.map((channel: number) => channelMap.get(channel) ?? channel), body.layer_order, "Top2Bottom"),
        matrix.shape[2]!, base, "Top2Bottom");
      matrix = ensureMaterialMatrixSignedCapacity(matrix, { dtype: "int32", shape: [recipeFull.length], data: Int32Array.from(recipeFull) }, base);
      const updated = copyRgb(matched);
      const combined = new Uint8Array(updated.data.length / 3);
      for (const [regionId, mask] of items) {
        if (!sameShape2(mask.shape, updated.shape[0]!, updated.shape[1]!)) {
          throw new HTTPException(422,
            `Recipe override region mask shape does not match the current preview for region ${regionId}; reselect the region and apply the recipe again.`);
        }
        for (let p = 0; p < combined.length; p++) if (Number(mask.data[p])) combined[p] = 1;
        paint(updated, mask, predicted);
        writeRecipe(matrix, Uint8Array.from(mask.data as ArrayLike<number>, (v) => (Number(v) ? 1 : 0)), recipeFull);
      }
      if (targetLayers > currentLayers && solid !== null) {
        const nonOverride = solid.map((v, p) => (v && !combined[p] ? 1 : 0));
        if (nonOverride.some(Boolean) && isArchive) {
          await recalcMatchedRgbForPaddedPixels(updated, matrix, nonOverride, data, Number(body.layer_height_mm),
            String(cache.material_substrate || data.material_substrate || "white"));
        }
      }
      if (dynamicRecipe !== null) {
        const targetView = view(cache.quantized_image ?? null);
        if (targetView === null || !sameShapes(targetView.shape, updated.shape)) {
          throw previewSessionExpired("Dynamic target RGB map is unavailable. Re-run preview.");
        }
        const targetMap = { dtype: "uint8" as const, shape: [...updated.shape], data: Uint8Array.from(targetView.data as ArrayLike<number>) };
        for (let p = 0; p < combined.length; p++) if (combined[p]) targetMap.data.set(predicted, 3 * p);
        cache.quantized_image = targetMap;
        const info = cache.material_dynamic_layer_info;
        if (info !== null && typeof info === "object" && !Array.isArray(info)) {
          const nextInfo = deepCopy(info) as Record<string, any>;
          const solidView = view(cache.mask_solid ?? null);
          if (solidView === null || !sameShape2(solidView.shape, updated.shape[0]!, updated.shape[1]!)) {
            throw previewSessionExpired("Dynamic printable mask is inconsistent. Re-run preview.");
          }
          const solidMask = boolMask(solidView);
          const manual = new Uint8Array(solidMask.length);
          const resolver: SessionData = { ...data, [RECIPE_OVERRIDE_APPLIED_MASKS_KEY]: applied };
          let existingMasks: Map<string, NdArray>;
          try {
            existingMasks = resolveRecipeOverrideMasks(resolver, existing, [updated.shape[0]!, updated.shape[1]!]);
          } catch (error) {
            if (!(error instanceof ValueError)) throw error;
            throw new HTTPException(422,
              "Committed recipe override mask is missing or invalid. Re-apply the color replacement, then try again.");
          }
          for (const mask of existingMasks.values()) for (let p = 0; p < manual.length; p++) if (Number(mask.data[p])) manual[p] = 1;
          for (let p = 0; p < manual.length; p++) if (combined[p] && solidMask[p]) manual[p] = 1;
          const automatic = Uint8Array.from(solidMask, (v, p) => (v && !manual[p] ? 1 : 0));
          const colors = Array.isArray(nextInfo.colors) ? nextInfo.colors : [];
          nextInfo.benefit_curve = recomputeDynamicMaterialBenefitCurve(await sharedOpenCV(), colors, targetMap,
            { dtype: "bool", shape: [...solidView.shape], data: automatic });
          nextInfo.benefit_curve_scope = "automatic_pixels";
          nextInfo.benefit_curve_pixel_count = automatic.reduce((a, v) => a + v, 0);
          cache.material_dynamic_layer_info = nextInfo;
        }
      }
      cache.matched_rgb = updated;
      cache.material_matrix = matrix;
      cache.color_layers = matrix.shape[2];
      cache.layer_height_mm = Number(body.layer_height_mm);
      cache.lut_metadata = metadata;
      cache.lut_match_info = { match_mode: matchMode, runtime_mode_key: runtimeModeKey, override: true, source };
      for (const [regionId] of items) {
        existing.push({
          region_id: regionId, recipe: [...body.recipe], layer_order: body.layer_order,
          color_layers: dynamicRecipe !== null ? dynamicRecipe.actual_layer_count : matrix.shape[2],
          layer_height_mm: Number(body.layer_height_mm),
          ...(dynamicRecipe !== null ? {
            actual_recipe_top_to_bottom: [...dynamicRecipe.actual_recipe_top_to_bottom],
            print_recipe_top_to_bottom: [...dynamicRecipe.print_recipe_top_to_bottom],
            actual_layer_count: dynamicRecipe.actual_layer_count,
            padding_layer_count: dynamicRecipe.padding_layer_count,
          } : {}),
          ...(virtualPayload.length ? { virtual_materials: virtualPayload } : {}),
        });
      }
      const previewBytes = await renderStyledPreviewBytes(updated, cache);
      const previewId = await registry.registerBytes(sessionId, previewBytes, "preview_recipe_override.png");
      const persisted = await transaction.commit(
        dirtyArrayFields(cache, "matched_rgb", "material_matrix", "quantized_image", "preview_rgba"),
        { metadataFields: ["color_layers", "layer_height_mm", "lut_metadata", "lut_match_info", "preview_colors", "slot_names",
          "color_conf", "material_dynamic_layer_info"] },
      );
      published = true;
      store.put(sessionId, "recipe_overrides", existing);
      store.put(sessionId, "recipe_override_count", existing.length);
      data[RECIPE_OVERRIDE_APPLIED_MASKS_KEY] = applied;
      store.put(sessionId, RECIPE_OVERRIDE_APPLIED_MASKS_KEY, applied);
      invalidateAndPrewarmVisibleRegionCache(sessionId, store, data, cache);
      await pushReplacementCheckpoint(sessionId, store, data, checkpoint, { held: history });
      const revision = advanceEditorContentRevision(sessionId, store, data);
      const selection = await selectionAfterContentCommit(sessionId, store, data, cache, undefined);
      const previewUrl = `/api/files/${previewId}`;
      publishEditorCommit(sessionId, store, data, {
        operationId, editorContentRevision: revision, selectionRevision: getSelectionRevision(data),
        result: editorCommitResult(data, { cache, previewUrl }),
      });
      scheduleGlbBuildBestEffort(sessionId, store, registry, persisted);
      return {
        status: "ok", message: "Recipe override applied", preview_url: previewUrl, preview_glb_url: null,
        rgb: predicted.map(Math.trunc), lab: predictedLab, source: String(source ?? "unknown"),
        runtime_mode_key: runtimeModeKey != null ? String(runtimeModeKey) : null,
        override_count: existing.length, recipe_overrides: existing, ...dynamicFields(cache), ...historyFlags(data),
        operation_id: operationId, editor_content_revision: revision, selection,
      };
    } catch (error) {
      if (error instanceof HTTPException) {
        markEditorCommitFailedIfUnpublished(sessionId, store, data, operationId, published, errorType(error));
        throw error;
      }
      if (error instanceof PreviewCacheRevisionConflict) {
        markEditorCommitFailedIfUnpublished(sessionId, store, data, operationId, published, error.name);
        if (!published) restore();
        throw new HTTPException(409, CONVERTER_REPLACE_CACHE_CONFLICT_DETAIL);
      }
      if (error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError) {
        markEditorCommitFailedIfUnpublished(sessionId, store, data, operationId, published, errorType(error));
        if (!published) restore();
        log.error("Recipe override failed", {
          event: "converter_recipe_override_failed", session_id: sessionId, error_type: error.name, error_message: error.message,
        });
        throw new HTTPException(422, RECIPE_OVERRIDE_APPLY_FAILED_DETAIL);
      }
      throw error;
    }
  });
});

// ================================================================ step E: editor project files

/** `except (ValueError, OSError)`. A failed allocation gets its own answer (507), as Python's MemoryError does. */
const isEditorProjectError = (error: unknown): error is Error =>
  error instanceof ValueError || error instanceof OSError || isAllocationError(error);

router.get("/editor-project/{session_id}", {
  query: { editor_content_revision: t.int().nullable().default(null), selection_revision: t.int().nullable().default(null) },
}, async ({ path, query }) => {
  const sessionId = path.session_id;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  await replacementSelectionLock(sessionId, async () => {
    const session = requireSession(sessionStore, sessionId);
    if ((query.editor_content_revision !== null && query.editor_content_revision !== getEditorContentRevision(session))
      || (query.selection_revision !== null && query.selection_revision !== getSelectionRevision(session))) {
      throw new HTTPException(409, "Editor changed while saving; wait for editing to finish and save again.");
    }
    try {
      await writeEditorProject(session, (chunk) => { chunks.push(chunk); });
    } catch (error) {
      if (isEditorProjectError(error)) throw withCause(editorProjectError(error, { exporting: true }), error);
      throw error;
    }
  });
  return new HttpResponse(new Blob(chunks), { mediaType: "application/zip", headers: { "Cache-Control": "no-store" } });
});

router.post("/editor-project/{session_id}/restore", {
  form: { file: t.file(), operation_id: t.str() }, response: EditorCommitStatusResponse,
}, async ({ path, form }) => {
  const sessionId = path.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  const operationId = form.operation_id;
  const cache = await replacementSelectionLock(sessionId, async (history, selectionHeld) => {
    const session = requireSession(store, sessionId);
    if (getEditorContentRevision(session) !== 0 || getSelectionRevision(session) !== 0) {
      throw new HTTPException(409, "Project edits can only initialize a fresh preview session.");
    }
    let checkpoint: Record<string, any>;
    try {
      checkpoint = await decodeEditorProject(form.file, session, { allowResize: true });
    } catch (error) {
      if (isEditorProjectError(error)) throw withCause(editorProjectError(error), error);
      throw error;
    }
    beginEditorCommit(sessionId, store, session, { operationId, operation: "project_restore" });
    const restoredCache = checkpoint.preview_cache_arrays as Record<string, any>;
    delete checkpoint.preview_cache_arrays;
    restoreReplacementCheckpoint(sessionId, store, session, checkpoint);
    session.preview_cache = await persistPreviewCache(sessionId, store, restoredCache);
    if (session.gradient_region_id_map == null) await recomputeGradientGroupsIntoSession(restoredCache, sessionId, store);
    invalidateAndPrewarmVisibleRegionCache(sessionId, store, session, restoredCache);
    const mask: unknown = session.editor_selection_mask;
    if (mask !== null && typeof mask === "object" && "shape" in mask) {
      persistSelectionMask(sessionId, store, session, mask as NdArray, {
        content_generation: getVisibleRegionGeneration(session), revision: getSelectionRevision(session),
      });
    }
    const previewId = await registry.registerBytes(sessionId,
      await renderStyledPreviewBytes(view(restoredCache.matched_rgb)!, restoredCache), "preview_project_restored.png");
    const revision = advanceEditorContentRevision(sessionId, store, session);
    await selectionAfterContentCommit(sessionId, store, session, restoredCache, selectionHeld);
    const result = editorCommitResult(session, { cache: restoredCache, previewUrl: `/api/files/${previewId}`, previewGlbUrl: null });
    publishEditorCommit(sessionId, store, session, {
      operationId, editorContentRevision: revision, selectionRevision: getSelectionRevision(session), result,
    });
    void history;
    return restoredCache;
  });
  // _schedule_or_run_overridden_glb_build with the default generate_segmented_glb
  scheduleGlbBuildBestEffort(sessionId, store, registry, await persistPreviewCache(sessionId, store, cache));
  return replacementHistoryLock(sessionId).run(() => commitStatus(sessionId, operationId));
});
