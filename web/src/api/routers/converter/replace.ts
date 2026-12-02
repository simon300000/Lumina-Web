// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/replace.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Step A of the port: source-color-pick, color-highlight, region-detect, GET selection/{session_id},
// POST selection/mutate, GET editor-commit/{session_id}/{operation_id}, free-colors and replacement-history.
// Reference: tools/oracle/gen_converter_replace_a.py (rules at its top).
//
// Python holds threading.RLocks; here the session locks of engine/session_lock.ts are held for the whole route,
// and their tokens are passed to the helpers that lock again. `_preview_cache_transaction` restores the fields of
// its private cache view after an error; the view is a copy that is dropped after an error here, so that step is
// not needed.
import { colorsWithinDeltaE, parseHexColor } from "../../../core/color_similarity";
import { REGION_ID_ENCODING_MULTIPLIER } from "../../../core/gradient_group_analyzer";
import type { NdArray } from "../../../core/ndarray";
import { EOFError, IndexError, KeyError, OSError, PyTypeError, ValueError } from "../../../engine/errors";
import { HTTPException } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import type { LockToken } from "../../../engine/session_lock";
import { type OpenCV, loadOpenCV } from "../../../wasm/opencv";
import { fileRegistry, sessionStore, workerPool } from "../../dependencies";
import { dynamicMaterialResultFromCache } from "../../dynamic_material_response";
import {
  EditorCommitReplayError, advanceEditorContentRevision, beginEditorCommit, failEditorCommit,
  getEditorCommitReceipt, getEditorContentRevision, publishEditorCommit,
} from "../../editor_commit";
import type { FileRegistry } from "../../file_registry";
import {
  PreviewCacheRevisionConflict, getPreviewCacheMetadata, hydratePreviewCache, isPreviewCacheArtifactRef,
  previewCacheTransaction,
} from "../../preview_cache_artifacts";
import {
  type Checkpoint, canRedo, canUndo, pushReplacementCheckpoint, replacementHistoryLock, restoreFromHistory,
  snapshotReplacementState, snapshotSelectionState,
} from "../../replacement_history";
import {
  ColorHighlightRequest, ColorHighlightResponse, EditorCommitStatusResponse, FreeColorMutationRequest,
  FreeColorMutationResponse, RegionDetectRequest, RegionDetectResponse, ReplacementHistoryRequest,
  ReplacementHistoryResponse, SelectionDocumentResponse, SelectionMutationRequest, SourceColorPickRequest,
  SourceColorPickResponse,
} from "../../schemas/converter";
import {
  getSelectionMask, getSelectionRevision, mutateBrushStrokesAdd, mutateColorRangeToggle, mutateColorsSet,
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
  GRADIENT_REGION_METADATA_STALE_DETAIL, GRADIENT_REGION_METADATA_UNAVAILABLE_DETAIL, PREVIEW_CACHE_INVALID_DETAIL,
  PREVIEW_CACHE_UNAVAILABLE_DETAIL, handleCoreError, imageToPngBytes, isRouterHandledError, requireSession,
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
  if (cache === null) throw new HTTPException(409, PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  if (typeof cache !== "object" || Array.isArray(cache) || cache instanceof Map) {
    throw new HTTPException(409, PREVIEW_CACHE_INVALID_DETAIL);
  }
  if (!isPreviewCacheArtifactRef(cache)) return cache as Record<string, any>;
  const loaded = getPreviewCacheMetadata(cache);
  try {
    Object.assign(loaded, await hydratePreviewCache(cache, { fields, mmapMode: "r" }));
  } catch (error) {
    if (isTransactionEnterError(error)) {
      throw new HTTPException(409, "Preview cache is unavailable. Re-run preview before using replacement tools.");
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
  if (matched === null) throw new HTTPException(409, "Preview cache missing matched_rgb.");
  if (matched.shape.length !== 3 || matched.shape[2]! < 3) {
    throw new HTTPException(409, "Preview cache matched_rgb has invalid shape.");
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
  if (map === null) throw new HTTPException(409, GRADIENT_REGION_METADATA_UNAVAILABLE_DETAIL);
  if (!sameShape2(map.shape, shape[0], shape[1])) throw new HTTPException(409, GRADIENT_REGION_METADATA_STALE_DETAIL);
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
      throw new HTTPException(409, "Preview cache missing matched_rgb, quantized_image, or mask_solid.");
    }
    if (source.shape.length !== 3 || source.shape[2]! < 3) {
      throw new HTTPException(409, "Preview source matched RGB cache has invalid shape.");
    }
    if (quantized.shape.length !== 3 || quantized.shape[2]! < 3) {
      throw new HTTPException(409, "Preview quantized image cache has invalid shape.");
    }
    const [height, width] = source.shape as [number, number];
    if (quantized.shape[0] !== height || quantized.shape[1] !== width || !sameShape2(maskView.shape, height, width)) {
      throw new HTTPException(409, "Preview cache dimensions are inconsistent.");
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
      throw new HTTPException(409, "Preview cache missing matched_rgb or mask_solid.");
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
      if (map === null) throw new HTTPException(409, GRADIENT_REGION_METADATA_UNAVAILABLE_DETAIL);
      if (!sameShape2(map.shape, imgH, imgW)) throw new HTTPException(409, GRADIENT_REGION_METADATA_STALE_DETAIL);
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

router.get("/editor-commit/{session_id}/{operation_id}", { response: EditorCommitStatusResponse }, async ({ path }) => {
  const { session_id: sessionId, operation_id: operationId } = path;
  return replacementHistoryLock(sessionId).run(() => {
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
  });
});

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
      if (data.preview_cache == null) throw new HTTPException(409, PREVIEW_CACHE_UNAVAILABLE_DETAIL);
      if (typeof data.preview_cache !== "object" || Array.isArray(data.preview_cache)) {
        throw new HTTPException(409, PREVIEW_CACHE_INVALID_DETAIL);
      }
      let transaction;
      try {
        transaction = await previewCacheTransaction(sessionId, store, data, { fields });
      } catch (error) {
        if (isTransactionEnterError(error)) {
          throw new HTTPException(409, PREVIEW_CACHE_TRANSACTION_UNAVAILABLE_DETAIL);
        }
        throw error;
      }
      const cache = transaction.cache;
      const matched = view(cache.matched_rgb ?? null);
      if (matched === null) throw new HTTPException(409, "Preview cache missing matched_rgb.");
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
