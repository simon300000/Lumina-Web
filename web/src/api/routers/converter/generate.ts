// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/generate.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// POST /generate and the helpers it shares with the large-format, batch and puzzle routes. The large-format and
// batch routes of generate.py are in large_format.ts and batch.ts. Differences:
// - Python's RLocks are `replacementHistoryLock` → `selectionLock` (pass `held` when nesting); the snapshot is
//   taken without an `await` inside both locks.
// - The override masks file is an .npz with one bool array per region id instead of a pickle.
// - `pool.submit_timed` does not exist: queue_wait_ms, worker_execution_ms and result_delivery_ms are 0.
// - Embedding a project revision writes a new file; the old one is deleted.
// - The worker's input files are locked against deletion instead of linked into a workspace (export_inputs.ts).
// - There is no desktop print library, so there are no library previews of the exports.
// - A missing module answers 501 with its name (NotImplementedError).
import { PrinterConfig } from "../../../config/printer_config";
import { isFiveColorExtendedMode } from "../../../core/color_modes";
import { CachedPreviewAnalysisError, CoreValidationError, ExportStorageError } from "../../../core/errors";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../../../core/material_dynamic_errors";
import { generatePreservedUpload3mfFilename } from "../../../core/naming";
import { type NdArray, copyArray, isNdArray } from "../../../core/ndarray";
import { REQUIRED_PREVIEW_ANALYSIS_REUSE } from "../../../core/preview_analysis_cache";
import { convertRecipeBetweenOrders } from "../../../core/recipe_order";
import {
  BadZipFile, EOFError, FileNotFoundError, IndexError, KeyError, NotImplementedError, OSError, OverflowError,
  PyTypeError, ValueError,
} from "../../../engine/errors";
import { HTTPException, withCause } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import { ResourceLoadError } from "../../../engine/site_files";
import * as t from "../../../engine/schema";
import type { LockToken } from "../../../engine/session_lock";
import { fileExists, readFile, removeFile, writeFile } from "../../../engine/storage";
import { readNpyArrayHeader, readNpyMagic, saveNpy } from "../../../lib/npy";
import { saveRecipeOverrideMasks } from "../../../core/recipe_override_masks";
import { generateColorCardSvg } from "../../../core/color_card";
import { loadMaterials } from "../../../core/material_lut_provider";
import {
  inferMaterialArchiveBaseChannelIdx, materialOutputNames, verifyLockedMaterialRevisions,
} from "../../../core/material_lut_synthesis";
import { pyBool, pyFloatValue, pyInt, pyIntNumber, pyRound, pyStr, pyStrip } from "../../../lib/py_builtins";
import { nativeFileExists } from "../../../core/native_reference";
import {
  ANYCUBIC_FINE_LAYER_NOTICE, COATING_STEPPED_ROOF_ALIGNMENT_WARNING_CODE, formatCoatingAlignmentWarningMessage,
  readExportWarnings,
} from "../../../utils/bambu_3mf_writer";
import { WIPE_TOWER_MANUAL_WARNING_CODE } from "../../../core/wipe_tower_placement";
import { fileRegistry, sessionStore, workerPool } from "../../dependencies";
import { getEditorContentRevision } from "../../editor_commit";
import { internalProcessingError, previewSessionExpired, toHttpException } from "../../errors";
import { recordMaterialUsage } from "../../../core/single_stage/material_files";
import { validateExportDeviceSelection } from "../../export_device_validation";
import type { FileRegistry } from "../../file_registry";
import {
  type PreviewCacheRef, deepCopy, getPreviewCacheFieldPath, getPreviewCacheMetadata, hydratePreviewCache, isDict,
  isPreviewCacheArtifactRef,
} from "../../preview_cache_artifacts";
import { embedProjectRevision, revisionBytes } from "../../project_export";
import {
  type RecipeOverride, backfillRecipeOverrideVirtualMaterials, normalizeRecipeOverrides, resolveRecipeOverrides,
} from "../../recipe_override_resolution";
import { replacementHistoryLock } from "../../replacement_history";
import {
  type ConvertGenerateRequest, ConvertGenerateRequest as ConvertGenerateRequestSchema, ModelingMode,
  StructureMode,
} from "../../schemas/converter";
import { GenerateResponse, type WarningEntry } from "../../schemas/responses";
import { getSelectionRevision, resolveRecipeOverrideMasks, selectionLock } from "../../selection_state";
import type { SessionData, SessionStore } from "../../session_store";
import { getLogger } from "../../structured_logging";
import type { ModelWorkerResult } from "../../workers/converter_workers";
import {
  BATCH_DOWNLOAD_TTL_SECONDS, LUT_DATA_UNAVAILABLE_DETAIL, PREVIEW_CACHE_INVALID_DETAIL,
  PREVIEW_CACHE_UNAVAILABLE_DETAIL, PREVIEW_COLOR_PALETTE_UNAVAILABLE_DETAIL, RECIPE_OVERRIDE_APPLIED_MASKS_KEY,
  SOURCE_IMAGE_UNAVAILABLE_DETAIL, applySvgPreviewRasterMode, ensureMaterialMatrixSignedCapacity, handleCoreError, imageToPngBytes,
  isRouterHandledError, publicModelSurfaceErrorDetail, publicPipelineValidationDetail, requireSession,
  resolveSessionDynamicMaterialSettings, resolveSessionMaterialBackingIndex, validateMaterialArchiveReliefMinimumHeight, validateSvgHoleCompensation,
  validateUniqueDynamicMaterialSelection,
} from "./common";
import { resolveRegisteredPreviewGlb } from "./async_glb";
import { holdExportInputs } from "./export_inputs";
import { requireMaterialSelection } from "./export_materials";
import { ModelSurfaceError } from "../../../core/model_surface/types";
import { buildGenerationWorkerParams, validateCloisonneOptions } from "./generation_params";
import { pinSessionWireMap } from "./wire_map_assets";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.generate");

type Cache = Record<string, any>;
type Held = { history?: LockToken; selection?: LockToken };

// ---------------------------------------------------------------- dependencies that are not in main

export { generateColorCardSvg };


// ---------------------------------------------------------------- small Python helpers

/** `os.path.exists` for a storage path; invalid paths do not exist. */
async function pathExists(path: string): Promise<boolean> {
  try {
    return await fileExists(path);
  } catch (error) {
    if (error instanceof OSError) return false;
    throw error;
  }
}

/** `==` for JSON-like Python values (1 == 1.0 == True; dict key order does not matter). */
export function pyEquals(left: unknown, right: unknown): boolean {
  const scalar = (v: unknown) => typeof v === "number" || typeof v === "boolean" || typeof v === "bigint";
  if (scalar(left) && scalar(right)) return Number(left) === Number(right);
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return left === right;
  if (left instanceof Set || right instanceof Set) {
    if (!(left instanceof Set && right instanceof Set) || left.size !== right.size) return false;
    return [...left].every((item) => [...right].some((other) => pyEquals(item, other)));
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!(Array.isArray(left) && Array.isArray(right)) || left.length !== right.length) return false;
    return left.every((item, index) => pyEquals(item, right[index]));
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && pyEquals(a[key], b[key]));
}

const MISSING = Symbol("missing");
type Maybe<T> = T | typeof MISSING;
const cacheGet = (cache: Cache, key: string): unknown => (Object.hasOwn(cache, key) ? cache[key] : MISSING);
const sessionGet = (data: SessionData, key: string): unknown => (Object.hasOwn(data, key) ? data[key] : MISSING);

/** `Path(name).with_suffix(suffix)` for a file name. */
function withSuffix(name: string, suffix: string): string {
  const dot = name.lastIndexOf(".");
  return (dot > 0 && dot < name.length - 1 ? name.slice(0, dot) : name) + suffix;
}

const pathSuffix = (path: string) => {
  const name = path.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
};

// ---------------------------------------------------------------- snapshot and revisions

/** Reject a generation snapshot that changed while it was assembled. */
export async function assertEditorSnapshotCurrent(
  store: SessionStore,
  sessionId: string,
  expectedRevision: number,
  {
    expectedSelectionRevision = null, allowMissingSession = false, held = {},
  }: { expectedSelectionRevision?: number | null; allowMissingSession?: boolean; held?: Held } = {},
): Promise<void> {
  await replacementHistoryLock(sessionId).run((history) => selectionLock(sessionId).run(() => {
    const latestSession = store.get(sessionId);
    if (latestSession === null) {
      if (allowMissingSession) return;
      throw previewSessionExpired("Session not found");
    }
    if (getEditorContentRevision(latestSession) !== expectedRevision) {
      throw new HTTPException(409,
        "Editor content changed while the generation snapshot was being assembled; " +
        "refresh the editor state and try again.");
    }
    if (expectedSelectionRevision !== null && getSelectionRevision(latestSession) !== expectedSelectionRevision) {
      throw new HTTPException(409,
        "Editor selection changed while the generation snapshot was being assembled; " +
        "refresh the selection and try again.");
    }
  }, held.selection), held.history);
}

/** Deep-copy the session inputs used by a generation request. */
export function snapshotGenerationSession(sessionData: SessionData): SessionData {
  try {
    return deepCopy(sessionData);
  } catch (error) {
    // Python's deepcopy raises TypeError for values it cannot copy; deepCopy raises a plain Error.
    if (error instanceof Error) {
      throw previewSessionExpired("Generation inputs could not be snapshotted safely; refresh preview and try again.");
    }
    throw error;
  }
}

/** Capture a complete generation snapshot under the editor locks. */
export async function captureGenerationSnapshot(
  store: SessionStore,
  sessionId: string,
  {
    requestedRevision = null, requestedSelectionRevision = null, revisionMismatchDetail, held = {},
  }: {
    requestedRevision?: number | null; requestedSelectionRevision?: number | null; revisionMismatchDetail: string;
    held?: Held;
  },
): Promise<[SessionData, number, number]> {
  // Content routes use replacementHistoryLock; selection mutations use selectionLock. Take them in this order
  // for the short snapshot boundary (no await inside), then release both before the worker runs.
  return replacementHistoryLock(sessionId).run((history) => selectionLock(sessionId).run(() => {
    const liveSessionData = requireSession(store, sessionId);
    const committedRevision = getEditorContentRevision(liveSessionData);
    const selectionRevision = getSelectionRevision(liveSessionData);
    if (requestedRevision !== null && pyIntNumber(requestedRevision) !== committedRevision) {
      throw new HTTPException(409, revisionMismatchDetail);
    }
    if (requestedSelectionRevision !== null && pyIntNumber(requestedSelectionRevision) !== selectionRevision) {
      throw new HTTPException(409,
        "Editor selection changed before generation started; refresh the selection and try again.");
    }
    return [snapshotGenerationSession(liveSessionData), committedRevision, selectionRevision] as [
      SessionData, number, number,
    ];
  }, held.selection), held.history);
}

// ---------------------------------------------------------------- constants

export const EXPORT_INPUT_ERRORS = [CoreValidationError, ExportStorageError];

// Batch merge constants (not exposed via API / UI / settings)
export const BATCH_PREVIEW_BROWSER_SAFE_LIMIT = 96;
export const BATCH_PLATE_OVERFLOW_FALLBACK_MESSAGE =
  "部分模型可能超出热床范围，请在切片软件中调整 / " +
  "Some models may extend beyond the print bed; please adjust them in the slicer.";
export const BATCH_PREVIEW_LIMIT_FALLBACK_MESSAGE =
  "批量 3MF 已包含全部成功模型；3D 预览会按当前热床尺寸自动显示可容纳" +
  "的前若干个模型 / The batch 3MF includes every successful model; the " +
  "3D preview automatically shows the first models that fit on the current print bed.";
export const BATCH_PREVIEW_UNAVAILABLE_MESSAGE =
  "批量 3MF 下载已生成；网页 3D 预览暂不可用 / The batch 3MF download " +
  "is ready; the browser 3D preview is temporarily unavailable.";
export const BATCH_WIPE_TOWER_MANUAL_ADJUSTMENT_MESSAGE =
  "文件已继续生成，但当前模型和擦料塔无法在所选热床上同时安全摆放。" +
  "请务必在切片软件中手动移动模型，或调整擦料塔的宽度和位置后再打印。";
export const BATCH_EXPORT_NOTICE_MESSAGES: Readonly<Record<string, string>> = {
  [WIPE_TOWER_MANUAL_WARNING_CODE]: BATCH_WIPE_TOWER_MANUAL_ADJUSTMENT_MESSAGE,
  [ANYCUBIC_FINE_LAYER_NOTICE]:
    "请保留并直接切片 Lumina 原始 3MF。AnycubicSlicerNext 另存的副本重开后可能恢复系统最低层高。",
};
export const LARGE_FORMAT_RECIPE_OVERRIDE_LOAD_FAILED_DETAIL =
  "Large-format recipe override data could not be loaded. Re-run preview and try again.";
export const LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL =
  "Large-format cached preview data is unavailable or invalid. Re-run preview and try again.";
export const STANDARD_CACHED_ANALYSIS_INVALID_DETAIL =
  "Cached preview data is unavailable or invalid. Re-run preview and try again.";
export const BATCH_ITEM_FAILED_DETAIL =
  "This file could not be converted. Re-upload it or check the server log for details.";
export const MODEL_SURFACE_SOURCE_UNAVAILABLE_DETAIL =
  "Surface model is unavailable. Re-upload the model, run preview, and try again.";
export const MODEL_SURFACE_CONFIG_UNAVAILABLE_DETAIL =
  "Surface overlay configuration is unavailable. Select a model surface, run preview, and try again.";
export const LARGE_FORMAT_MODEL_SURFACE_UNSUPPORTED_DETAIL =
  "Large-format tiled generation does not support model surface overlay. " +
  "Turn off large-format mode or model surface overlay, then generate again.";
const MODEL_SURFACE_DEFAULT_POCKET_DEPTH_MM = 0.4;
const SELECT_ALL_COLOR_REGION_PREFIX = "__select_all_color__:";

/** The texts of the export warnings of these 3MF files, one for each warning. */
export async function batchExportNotices(paths: readonly string[]): Promise<WarningEntry[]> {
  const codes = new Set<string>();
  for (const path of paths) for (const code of await readExportWarnings(path)) codes.add(code);
  const entries: WarningEntry[] = [];
  for (const code of codes) {
    if (Object.hasOwn(BATCH_EXPORT_NOTICE_MESSAGES, code)) {
      entries.push({ code, message: BATCH_EXPORT_NOTICE_MESSAGES[code]! } as WarningEntry);
    } else if (code.startsWith(COATING_STEPPED_ROOF_ALIGNMENT_WARNING_CODE)) {
      entries.push({ code, message: formatCoatingAlignmentWarningMessage(code) } as WarningEntry);
    }
  }
  return entries;
}

export function failureLogMessage(error: unknown): string {
  if (error instanceof HTTPException) {
    return pyStr(isDict(error.detail) ? error.detail.message ?? error.detail : error.detail);
  }
  return error instanceof Error ? error.message : String(error);
}

/** Map known public validation failures without exposing internal errors. */
export function modelGenerationFailureException(
  statusMsg: unknown,
  options: { sourceIsUserUpload?: boolean; modelingMode?: unknown; sourcePath?: unknown; surfaceOverlay?: boolean } = {},
): HTTPException {
  const publicDetail = publicPipelineValidationDetail(statusMsg, options);
  if (publicDetail !== null) return new HTTPException(422, publicDetail);
  return internalProcessingError("export");
}

/** Wrapper combining session_id with generate parameters. */
export const GenerateBody = t.model("_GenerateBody", {
  session_id: t.str(),
  params: ConvertGenerateRequestSchema,
  preserve_upload_filename_for_3mf: t.bool().strict().default(false),
});

/** Whether this generate request should use model-surface assembly. */
export function shouldUseModelSurfaceOverlay(sessionData: SessionData): boolean {
  return pyBool(sessionData.surface_overlay_enabled);
}

/** Build worker params for model-surface final generation. */
export async function prepareModelSurfaceOverlayWorkerParams(
  sessionData: SessionData,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const modelPath = sessionData.surface_model_path;
  if (typeof modelPath !== "string" || !modelPath || !(await pathExists(modelPath))) {
    throw previewSessionExpired(MODEL_SURFACE_SOURCE_UNAVAILABLE_DETAIL);
  }
  const footprint = sessionData.surface_footprint;
  if (!isDict(footprint)) throw previewSessionExpired(MODEL_SURFACE_CONFIG_UNAVAILABLE_DETAIL);

  const workerParams: Record<string, unknown> = { ...params };
  workerParams.surface_model_path = modelPath;
  workerParams.surface_footprint = footprint;
  const modelTransform = sessionData.surface_model_transform;
  if (isDict(modelTransform)) workerParams.surface_model_transform = modelTransform;
  let pocketDepthMm: number;
  try {
    pocketDepthMm = pyFloatValue(
      Object.hasOwn(sessionData, "surface_pocket_depth_mm")
        ? sessionData.surface_pocket_depth_mm : MODEL_SURFACE_DEFAULT_POCKET_DEPTH_MM,
    );
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) {
      throw previewSessionExpired(MODEL_SURFACE_CONFIG_UNAVAILABLE_DETAIL);
    }
    throw error;
  }
  if (pocketDepthMm <= 0.0) throw previewSessionExpired(MODEL_SURFACE_CONFIG_UNAVAILABLE_DETAIL);
  workerParams.surface_pocket_depth_mm = pocketDepthMm;
  workerParams.converter_params = prepareModelSurfaceConverterParams(sessionData, params);
  return workerParams;
}

/** Converter params that build the printable surface artwork only. */
export function prepareModelSurfaceConverterParams(
  sessionData: SessionData,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const converterParams: Record<string, unknown> = { ...params };
  // A surface overlay has exactly one viewing side.
  converterParams.face_orientation = "down";
  converterParams.structure_mode = StructureMode.SINGLE_SIDED;
  const targetWidthMm = sessionData.surface_target_width_mm ?? null;
  if (targetWidthMm !== null) {
    try {
      converterParams.target_width_mm = pyFloatValue(targetWidthMm);
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) {
        throw previewSessionExpired(MODEL_SURFACE_CONFIG_UNAVAILABLE_DETAIL);
      }
      throw error;
    }
  }
  // The uploaded model is the final body: disable add-ons that append standalone geometry.
  converterParams.add_loop = false;
  converterParams.loop_pos = null;
  converterParams.enable_fridge_magnet = false;
  converterParams.fridge_magnets = [];
  converterParams.enable_relief = false;
  converterParams.enable_cloisonne = false;
  converterParams.enable_outline = false;
  converterParams.enable_inner_outline = false;
  converterParams.outline_through_backing = false;
  converterParams.enable_base_layer_height_modifier = false;
  converterParams.backing_infill_density_percent = PrinterConfig.BACKING_INFILL_DENSITY_DEFAULT_PERCENT;
  return converterParams;
}

/** Best-effort delete for route-owned temporary files. */
export async function removeTempPath(path: string | null | undefined): Promise<void> {
  if (!path) return;
  try {
    await removeFile(path);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
  }
}

/** Best-effort: record per-material usage for a successful build. */
export async function recordMaterialArchiveUsageSafe(
  { selectedMaterials, colorMode, requestId = null }: { selectedMaterials: unknown; colorMode: unknown; requestId?: string | null },
): Promise<void> {
  if (!pyBool(selectedMaterials)) return;
  if (!Array.isArray(selectedMaterials)) return;
  const directoryNames = selectedMaterials
    .filter((name) => typeof name === "string" && pyStrip(name)).map((name) => pyStr(name));
  if (!directoryNames.length) return;
  try {
    await recordMaterialUsage(directoryNames, colorMode);
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError) {
      log.warning("Failed to record material usage stats", {
        event: "material_usage_record_failed",
        error_type: error.name,
        error_message: error.message,
        request_id: requestId,
      });
      return;
    }
    throw error;
  }
}

export async function removeTempPaths(paths: string[] | null | undefined): Promise<void> {
  for (const path of paths ?? []) await removeTempPath(path);
}

/** Return the metadata view and optional artifact ref for generate routes. */
export function requirePreviewCacheForGenerate(sessionData: SessionData): [Cache, PreviewCacheRef | null] {
  const cache = sessionData.preview_cache ?? null;
  if (cache === null) throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  if (!isDict(cache)) throw previewSessionExpired(PREVIEW_CACHE_INVALID_DETAIL);
  if (isPreviewCacheArtifactRef(cache)) return [getPreviewCacheMetadata(cache), cache];
  return [cache, null];
}

/** Return a ready preview GLB path when generate can reuse that asset. */
export async function resolveReusablePreviewGlbPath(
  { cache, request, sid, registry, reusePreviewGlb }: {
    cache: Cache; request: { high_precision_3d_preview: boolean }; sid: string; registry: FileRegistry;
    reusePreviewGlb: boolean;
  },
): Promise<string | null> {
  if (!reusePreviewGlb) return null;
  const previewHighPrecision = pyBool(cache.high_precision_3d_preview ?? false);
  if (previewHighPrecision !== pyBool(request.high_precision_3d_preview)) return null;
  return (await resolveRegisteredPreviewGlb(cache, sid, registry))?.path ?? null;
}

/** Whether two non-empty paths identify the same file (storage paths are canonical). */
export function pathsReferToSameFile(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  return left === right;
}

/** Return an existing artifact field path or write a legacy in-memory array to a temporary file. */
export async function cacheFieldPathOrTempfile(
  { cache, cacheRef, fieldName, sid, store }: {
    cache: Cache; cacheRef: PreviewCacheRef | null; fieldName: string; sid: string; store: SessionStore;
  },
): Promise<string | null> {
  if (cacheRef !== null) {
    const fieldPath = getPreviewCacheFieldPath(cacheRef, fieldName);
    if (fieldPath) return fieldPath;
  }
  const value = cache[fieldName] ?? null;
  if (value === null) return null;
  if (!isNdArray(value)) throw new PyTypeError(`preview cache field ${fieldName} is not an array`);
  const tempPath = await writeFile(saveNpy(value), ".npy");
  store.registerTempFile(sid, tempPath);
  return tempPath;
}

interface ArraySpec {
  shape: number[];
  /** NumPy's dtype name, such as "uint8" or "bool". */
  dtype: string;
  integer: boolean;
}

const DESCR_NAMES: Record<string, string> = {
  b1: "bool", i1: "int8", u1: "uint8", i2: "int16", u2: "uint16", i4: "int32", u4: "uint32", i8: "int64",
  u8: "uint64", f2: "float16", f4: "float32", f8: "float64",
};

/** Read only the shape and dtype of one private preview artifact (`np.load(..., mmap_mode="r")`). */
export async function loadLargeFormatCacheArraySpec(path: string): Promise<ArraySpec> {
  const file = await readFile(path);
  if (file === null) throw new FileNotFoundError(2, "No such file or directory", path);
  const bytes = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  const [major] = readNpyMagic(bytes);
  if (major !== 1 && major !== 2 && major !== 3) throw new ValueError(`we only support format version (1,0), (2,0), and (3,0), not (${major}, ${bytes[7]})`);
  const header = readNpyArrayHeader(bytes, major);
  if (header.dtype.hasObject || header.dtype.descr === null) {
    throw new ValueError("Object arrays cannot be loaded when allow_pickle=False");
  }
  const code = header.dtype.descr.slice(1);
  const dtype = DESCR_NAMES[code] ?? code;
  return { shape: header.shape, dtype, integer: /^[iu]\d$/.test(code) };
}

/** Whether required cache metadata is exactly one integer size. */
export function cacheGridDimensionMatches(value: unknown, expected: number): boolean {
  if (value === null || value === undefined) return false;
  let numeric: number;
  try {
    numeric = pyFloatValue(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError || error instanceof OverflowError) return false;
    throw error;
  }
  return Number.isInteger(numeric) && numeric === expected;
}

const sameShape = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

function isAnalysisError(error: unknown): boolean {
  return error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
    error instanceof KeyError || error instanceof EOFError || error instanceof BadZipFile;
}

/** Resolve and validate the spatial preview-cache arrays together. */
export async function resolveValidatedLargeFormatCachedAnalysisPaths(
  {
    cache, cacheRef, sid, store, requireQuantizedImage = false, dynamicMaxLayerCount = null,
    invalidDetail = LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL,
  }: {
    cache: Cache; cacheRef: PreviewCacheRef | null; sid: string; store: SessionStore;
    requireQuantizedImage?: boolean; dynamicMaxLayerCount?: number | null; invalidDetail?: string;
  },
): Promise<[string, string, string, string | null]> {
  try {
    const field = (fieldName: string) => cacheFieldPathOrTempfile({ cache, cacheRef, fieldName, sid, store });
    const matchedRgbPath = await field("matched_rgb");
    const maskSolidPath = await field("mask_solid");
    const materialMatrixPath = await field("material_matrix");
    let quantizedImagePath: string | null = null;
    if (requireQuantizedImage) quantizedImagePath = await field("quantized_image");
    if (!matchedRgbPath || !maskSolidPath || !materialMatrixPath) {
      throw new ValueError("preview cache analysis fields are incomplete");
    }
    if (requireQuantizedImage && !quantizedImagePath) throw new ValueError("preview cache quantized_image is missing");

    const matched = await loadLargeFormatCacheArraySpec(matchedRgbPath);
    const maskSpec = await loadLargeFormatCacheArraySpec(maskSolidPath);
    const material = await loadLargeFormatCacheArraySpec(materialMatrixPath);
    const quantized = quantizedImagePath !== null ? await loadLargeFormatCacheArraySpec(quantizedImagePath) : null;

    if (matched.shape.length !== 3 || matched.shape[2] !== 3) throw new ValueError("matched_rgb must have shape (H, W, 3)");
    if (matched.dtype !== "uint8") throw new ValueError("matched_rgb must use uint8");
    if (maskSpec.shape.length !== 2 || maskSpec.dtype !== "bool") {
      throw new ValueError("mask_solid must have shape (H, W) and bool dtype");
    }
    if (material.shape.length !== 3 || material.shape[2] <= 0 || !material.integer) {
      throw new ValueError("material_matrix must have shape (H, W, N) and integer dtype");
    }
    if (quantized !== null && (quantized.shape.length !== 3 || quantized.shape[2] !== 3 || quantized.dtype !== "uint8")) {
      throw new ValueError("quantized_image must have shape (H, W, 3) and uint8 dtype");
    }
    if (dynamicMaxLayerCount !== null && material.dtype !== "int32") {
      throw new ValueError("dynamic material_matrix must use int32");
    }
    if (dynamicMaxLayerCount !== null && material.shape[2] !== dynamicMaxLayerCount) {
      throw new ValueError("dynamic material_matrix depth does not match maximum layer count");
    }
    const spatialShape = matched.shape.slice(0, 2);
    if (!sameShape(maskSpec.shape, spatialShape) || !sameShape(material.shape.slice(0, 2), spatialShape)) {
      throw new ValueError("preview cache analysis fields use different grids");
    }
    if (quantized !== null && !sameShape(quantized.shape.slice(0, 2), spatialShape)) {
      throw new ValueError("preview cache quantized_image uses a different grid");
    }
    const [targetH, targetW] = spatialShape;
    if (!cacheGridDimensionMatches(cache.target_h, targetH)) {
      throw new ValueError("preview cache target_h does not match array grid");
    }
    if (!cacheGridDimensionMatches(cache.target_w, targetW)) {
      throw new ValueError("preview cache target_w does not match array grid");
    }
    return [matchedRgbPath, maskSolidPath, materialMatrixPath, quantizedImagePath];
  } catch (error) {
    if (isAnalysisError(error)) throw previewSessionExpired(invalidDetail);
    throw error;
  }
}

/** Resolve pristine baselines needed to replay edits after resizing; fail closed when they are unusable. */
export async function resolveValidatedEditProjectionPaths(
  { cache, cacheRef, sid, store, matchedRgbPath, materialMatrixPath, invalidDetail }: {
    cache: Cache; cacheRef: PreviewCacheRef | null; sid: string; store: SessionStore; matchedRgbPath: string;
    materialMatrixPath: string; invalidDetail: string;
  },
): Promise<[string, string, [number, number]]> {
  try {
    const field = (fieldName: string) => cacheFieldPathOrTempfile({ cache, cacheRef, fieldName, sid, store });
    const originalMatchedRgbPath = await field("original_matched_rgb");
    const originalMaterialMatrixPath = await field("original_material_matrix");
    if (!originalMatchedRgbPath || !originalMaterialMatrixPath) {
      throw new ValueError("pristine preview edit artifacts are incomplete");
    }
    const matched = await loadLargeFormatCacheArraySpec(matchedRgbPath);
    const material = await loadLargeFormatCacheArraySpec(materialMatrixPath);
    const originalRgb = await loadLargeFormatCacheArraySpec(originalMatchedRgbPath);
    const originalMaterial = await loadLargeFormatCacheArraySpec(originalMaterialMatrixPath);
    if (
      matched.shape.length !== 3 || matched.shape[2] !== 3 || matched.dtype !== "uint8" ||
      !sameShape(originalRgb.shape, matched.shape) || originalRgb.dtype !== "uint8"
    ) {
      throw new ValueError("pristine RGB does not match the edited RGB grid");
    }
    const sourceShape: [number, number] = [matched.shape[0], matched.shape[1]];
    if (
      material.shape.length !== 3 || !sameShape(material.shape.slice(0, 2), sourceShape) || material.shape[2] <= 0 ||
      !material.integer || originalMaterial.shape.length !== 3 ||
      !sameShape(originalMaterial.shape.slice(0, 2), sourceShape) || originalMaterial.shape[2] <= 0 ||
      !originalMaterial.integer
    ) {
      throw new ValueError("pristine material matrix does not match the edited grid");
    }
    return [originalMatchedRgbPath, originalMaterialMatrixPath, sourceShape];
  } catch (error) {
    if (isAnalysisError(error)) throw previewSessionExpired(invalidDetail);
    throw error;
  }
}

/** Build validated, worker-safe normalized edit-grid metadata. */
export function buildEditProjectionMetadata(
  { cache, sourceShape, mode, invalidDetail }: {
    cache: Cache; sourceShape: readonly [number, number] | null; mode: string; invalidDetail: string;
  },
): { mode: string; source_shape: [number, number] } {
  let sourceH: number;
  let sourceW: number;
  try {
    let shape: readonly unknown[];
    if (sourceShape === null) {
      if (!Object.hasOwn(cache, "target_h")) throw new KeyError("target_h");
      if (!Object.hasOwn(cache, "target_w")) throw new KeyError("target_w");
      shape = [pyIntNumber(cache.target_h), pyIntNumber(cache.target_w)];
    } else {
      shape = sourceShape;
    }
    sourceH = pyIntNumber(shape[0]);
    sourceW = pyIntNumber(shape[1]);
  } catch (error) {
    if (
      error instanceof KeyError || error instanceof PyTypeError || error instanceof ValueError ||
      error instanceof IndexError || error instanceof OverflowError
    ) {
      throw previewSessionExpired(invalidDetail);
    }
    throw error;
  }
  if (sourceH <= 0 || sourceW <= 0 || (mode !== "delta" && mode !== "recipe_masks")) {
    throw previewSessionExpired(invalidDetail);
  }
  return { mode, source_shape: [sourceH, sourceW] };
}

export async function requireLoadableMaterialArchiveCachePath(path: string | null, fieldName: string): Promise<string> {
  if (path === null) {
    throw previewSessionExpired(`Preview cache missing ${fieldName}. Re-run preview before generating material-archive models.`);
  }
  try {
    await loadLargeFormatCacheArraySpec(path);
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError) {
      throw previewSessionExpired(`Preview cache ${fieldName} artifact is unavailable or unreadable. Re-run preview before generating ` +
        "material-archive models.");
    }
    throw error;
  }
  return path;
}

const PREVIEW_ANALYSIS_ARRAY_FIELDS = ["matched_rgb", "mask_solid", "material_matrix"];

/** Whether the cache can provide the arrays needed to skip S02. */
export async function cacheHasPreviewAnalysisFields(cache: Cache, cacheRef: PreviewCacheRef | null): Promise<boolean> {
  for (const fieldName of PREVIEW_ANALYSIS_ARRAY_FIELDS) {
    if (cacheRef !== null) {
      const path = getPreviewCacheFieldPath(cacheRef, fieldName);
      if (!path || !(await pathExists(path))) return false;
    } else if ((cache[fieldName] ?? null) === null) {
      return false;
    }
  }
  return true;
}

/** `math.isclose(float(left), float(right), rel_tol=0.0, abs_tol=1e-9)`, with None only equal to None. */
export function nullableFloatEqual(left: unknown, right: unknown): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left ?? null) === null && (right ?? null) === null;
  }
  try {
    const a = pyFloatValue(left);
    const b = pyFloatValue(right);
    if (a === b) return true;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    return Math.abs(a - b) <= 1e-9;
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return false;
    throw error;
  }
}

type Kind = "float" | "int" | "bool" | "enum" | "raw";

export function previewAnalysisParamMatches(cache: Cache, key: string, expected: unknown, { kind }: { kind: Kind }): boolean {
  const value = cacheGet(cache, key);
  if (value === MISSING) return false;
  if (kind === "float") return nullableFloatEqual(value, expected);
  if (kind === "int") {
    if (value === null || expected === null || expected === undefined) return value === null && (expected ?? null) === null;
    try {
      return pyInt(value) === pyInt(expected);
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) return false;
      throw error;
    }
  }
  if (kind === "bool") return pyBool(value) === pyBool(expected);
  if (kind === "enum") return pyStr(value) === pyStr(expected);
  return pyEquals(value, expected);
}

/** Resolve an omitted generate option against preview provenance. */
export function resolveOptionalPreviewDefaultMatch(
  cache: Cache, key: string, requestValue: unknown, previewRequestValue: Maybe<unknown>, { kind }: { kind: Kind },
): [unknown, Kind] {
  if (requestValue !== null && requestValue !== undefined) return [requestValue, kind];
  if (previewRequestValue !== MISSING) {
    if (previewRequestValue !== null && previewRequestValue !== undefined) return [previewRequestValue, kind];
    const cachedValue = cacheGet(cache, key);
    if (cachedValue !== MISSING) return [cachedValue, kind];
  }
  return [requestValue ?? null, "raw"];
}

/** The layer settings represented by validated cached analysis. */
export function resolveEffectiveCachedLayerSettings(
  { cache, request, previewColorLayers = MISSING, previewLayerHeightMm = MISSING }: {
    cache: Cache; request: { color_layers: number | null; layer_height_mm: number | null };
    previewColorLayers?: Maybe<unknown>; previewLayerHeightMm?: Maybe<unknown>;
  },
): [number | null, number | null] {
  const [colorLayers] = resolveOptionalPreviewDefaultMatch(cache, "color_layers", request.color_layers, previewColorLayers, { kind: "int" });
  const [layerHeightMm] = resolveOptionalPreviewDefaultMatch(
    cache, "layer_height_mm", request.layer_height_mm, previewLayerHeightMm, { kind: "float" },
  );
  return [
    colorLayers !== null ? pyIntNumber(colorLayers) : null,
    layerHeightMm !== null ? pyFloatValue(layerHeightMm) : null,
  ];
}

type AnalysisRequest = Pick<ConvertGenerateRequest,
  "color_mode" | "color_layers" | "layer_height_mm" | "quantize_colors" | "enable_cleanup" | "hue_weight" |
  "chroma_gate" | "use_lut_constrained" | "auto_dynamic_range" | "model_enable" | "model_only" | "model_threshold" |
  "model_margin" | "svg_pixels_per_mm" | "svg_hole_compensation_enabled" | "svg_hole_max_area_mm2" |
  "svg_hole_max_width_mm">;

/** Compare request semantics with the analysis stored by preview. */
export function previewAnalysisParamsMatch(
  {
    cache, request, coreModelingMode, sessionMaterialSource, targetWidthMm, previewColorLayers = MISSING,
    previewLayerHeightMm = MISSING, compareTargetWidth = true,
  }: {
    cache: Cache; request: AnalysisRequest; coreModelingMode: string; sessionMaterialSource: string;
    targetWidthMm: number | null; previewColorLayers?: Maybe<unknown>; previewLayerHeightMm?: Maybe<unknown>;
    compareTargetWidth?: boolean;
  },
): [boolean, string] {
  const [colorLayersExpected, colorLayersKind] = resolveOptionalPreviewDefaultMatch(
    cache, "color_layers", request.color_layers, previewColorLayers, { kind: "int" },
  );
  const [layerHeightExpected, layerHeightKind] = resolveOptionalPreviewDefaultMatch(
    cache, "layer_height_mm", request.layer_height_mm, previewLayerHeightMm, { kind: "float" },
  );
  const checks: [string, unknown, Kind][] = [
    // The palette of a material archive comes from its materials, not from the colour mode.
    ...(sessionMaterialSource === "material_archive"
      ? [] : [["color_mode", request.color_mode, "enum"] satisfies [string, unknown, Kind]]),
    ["modeling_mode", coreModelingMode, "enum"],
    ["color_layers", colorLayersExpected, colorLayersKind],
    ["layer_height_mm", layerHeightExpected, layerHeightKind],
    ["quantize_colors", request.quantize_colors, "int"],
    ["enable_cleanup", request.enable_cleanup, "bool"],
    ["hue_weight", request.hue_weight, "float"],
    ["chroma_gate", request.chroma_gate, "float"],
    ["use_lut_constrained", request.use_lut_constrained, "bool"],
    ["auto_dynamic_range", request.auto_dynamic_range, "bool"],
    ["model_enable", request.model_enable, "bool"],
    ["model_only", request.model_only, "bool"],
    ["model_threshold", request.model_threshold, "float"],
    ["model_margin", request.model_margin, "float"],
    ["svg_pixels_per_mm", request.svg_pixels_per_mm, "float"],
    ["material_source", pyStr(sessionMaterialSource || "lut"), "raw"],
  ];
  // Hole selection depends on the physical size: compensated regions cannot be reprojected to a new size.
  const compensationActive = pyBool(request.svg_hole_compensation_enabled || (cache.svg_hole_compensation_enabled ?? false));
  if ((compareTargetWidth || compensationActive) &&
    !previewAnalysisParamMatches(cache, "target_width_mm", targetWidthMm, { kind: "float" })) {
    return [false, "param_mismatch:target_width_mm"];
  }
  for (const [key, expected, kind] of checks) {
    if (kind === "raw") {
      const value = cacheGet(cache, key);
      if (value === MISSING || !pyEquals(value, expected)) return [false, `param_mismatch:${key}`];
      continue;
    }
    if (!previewAnalysisParamMatches(cache, key, expected, { kind })) return [false, `param_mismatch:${key}`];
  }
  const enabled = pyBool(request.svg_hole_compensation_enabled);
  if (pyBool(cache.svg_hole_compensation_enabled ?? false) !== enabled) {
    return [false, "param_mismatch:svg_hole_compensation_enabled"];
  }
  if (enabled) {
    for (const key of ["svg_hole_max_area_mm2", "svg_hole_max_width_mm"] as const) {
      if (!previewAnalysisParamMatches(cache, key, request[key], { kind: "float" })) return [false, `param_mismatch:${key}`];
    }
  }
  return [true, "params_match"];
}

/** Reject a structurally valid large-format cache produced with different semantics. */
export function requireLargeFormatCachedAnalysisSemantics(
  { cache, request, totalWidthMm, sessionMaterialSource, previewColorLayers = MISSING, previewLayerHeightMm = MISSING }: {
    cache: Cache; request: AnalysisRequest & { modeling_mode: string }; totalWidthMm: number;
    sessionMaterialSource: string; previewColorLayers?: Maybe<unknown>; previewLayerHeightMm?: Maybe<unknown>;
  },
): void {
  const [matches] = previewAnalysisParamsMatch({
    cache, request, coreModelingMode: request.modeling_mode, sessionMaterialSource, targetWidthMm: totalWidthMm,
    previewColorLayers, previewLayerHeightMm,
  });
  if (!matches) throw previewSessionExpired(LARGE_FORMAT_CACHED_ANALYSIS_INVALID_DETAIL);
}

/** Reject explicit standard cache reuse with mismatched semantics. */
export function requireStandardCachedAnalysisSemantics(
  {
    cache, request, coreModelingMode, sessionMaterialSource, previewColorLayers = MISSING,
    previewLayerHeightMm = MISSING, analysisTargetWidthMm = null,
  }: {
    cache: Cache; request: AnalysisRequest & { target_width_mm: number | null }; coreModelingMode: string;
    sessionMaterialSource: string; previewColorLayers?: Maybe<unknown>; previewLayerHeightMm?: Maybe<unknown>;
    analysisTargetWidthMm?: number | null;
  },
): void {
  const [matches] = previewAnalysisParamsMatch({
    cache, request, coreModelingMode, sessionMaterialSource,
    targetWidthMm: analysisTargetWidthMm === null ? request.target_width_mm : analysisTargetWidthMm,
    previewColorLayers, previewLayerHeightMm, compareTargetWidth: false,
  });
  if (!matches) throw previewSessionExpired(STANDARD_CACHED_ANALYSIS_INVALID_DETAIL);
}

/** Decide whether generate can skip S02 and load the preview analysis arrays (plain LUT raster path only). */
export async function canReusePreviewAnalysis(
  {
    cache, cacheRef, request, coreModelingMode, sessionMaterialSource, replacementRegions, recipeOverrides,
    freeColorSet, previewColorLayers = MISSING, previewLayerHeightMm = MISSING,
  }: {
    cache: Cache; cacheRef: PreviewCacheRef | null; request: ConvertGenerateRequest; coreModelingMode: string;
    sessionMaterialSource: string; replacementRegions: unknown; recipeOverrides: unknown; freeColorSet: unknown;
    previewColorLayers?: Maybe<unknown>; previewLayerHeightMm?: Maybe<unknown>;
  },
): Promise<[boolean, string]> {
  if (sessionMaterialSource !== "lut") return [false, "material_source_not_lut"];
  if (coreModelingMode !== ModelingMode.HIGH_FIDELITY && coreModelingMode !== ModelingMode.PIXEL) {
    return [false, "modeling_mode_not_raster"];
  }
  if (!(await cacheHasPreviewAnalysisFields(cache, cacheRef))) return [false, "missing_preview_analysis_fields"];
  if (pyBool(replacementRegions)) return [false, "replacement_regions_present"];
  if (pyBool(recipeOverrides)) return [false, "recipe_overrides_present"];
  if (pyBool(freeColorSet)) return [false, "free_color_set_present"];
  if (request.enable_relief) return [false, "relief_enabled"];
  if (request.enable_cloisonne) return [false, "cloisonne_enabled"];
  if (request.enable_fridge_magnet) return [false, "fridge_magnet_enabled"];
  if (request.enable_outline || request.enable_inner_outline) return [false, "outline_enabled"];
  if (request.enable_coating) return [false, "coating_enabled"];
  if (request.add_loop) return [false, "keychain_loop_enabled"];
  return previewAnalysisParamsMatch({
    cache, request, coreModelingMode, sessionMaterialSource, targetWidthMm: request.target_width_mm,
    previewColorLayers, previewLayerHeightMm,
  });
}

/** Decide whether a native Vector generate may reuse its quick GLB. */
export function canReusePlanarVectorPreviewGlb(
  {
    cache, request, coreModelingMode, sessionMaterialSource, isNativeSvg, usesModelSurfaceOverlay,
    previewEditStateMatches, previewEditStateReason, previewColorLayers = MISSING, previewLayerHeightMm = MISSING,
  }: {
    cache: Cache; request: ConvertGenerateRequest; coreModelingMode: string; sessionMaterialSource: string;
    isNativeSvg: boolean; usesModelSurfaceOverlay: boolean; previewEditStateMatches: boolean;
    previewEditStateReason: string; previewColorLayers?: Maybe<unknown>; previewLayerHeightMm?: Maybe<unknown>;
  },
): [boolean, string] {
  if (request.enable_cloisonne) return [false, "cloisonne_enabled"];
  if (coreModelingMode !== ModelingMode.VECTOR) return [false, "modeling_mode_not_vector"];
  if (!isNativeSvg) return [false, "source_not_native_svg"];
  if (usesModelSurfaceOverlay) return [false, "model_surface_overlay_enabled"];
  if (!previewEditStateMatches) return [false, previewEditStateReason];
  return previewAnalysisParamsMatch({
    cache, request, coreModelingMode, sessionMaterialSource, targetWidthMm: request.target_width_mm,
    previewColorLayers, previewLayerHeightMm,
  });
}

/** One canonical six-digit edit colour, or null. */
export function normalizeHexEditValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let normalized = pyStrip(value);
  if (normalized.startsWith("#")) normalized = normalized.slice(1);
  normalized = normalized.toLowerCase();
  if ([...normalized].length !== 6) return null;
  try {
    pyInt(normalized, 16);
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
  return normalized;
}

/** Normalize legacy and public replacement records to ordered mappings. */
export function normalizeReplacementEditRecords(value: unknown): [string, string][] | null {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const records: [string, string][] = [];
  for (const item of value) {
    if (!isDict(item)) return null;
    let source = item.matched_hex ?? null;
    if (source === null) source = item.selected_color ?? null;
    if (source === null) source = item.quantized_hex ?? null;
    let target = item.replacement_hex ?? null;
    if (target === null) target = item.replacement_color ?? null;
    const normalizedSource = normalizeHexEditValue(source);
    const normalizedTarget = normalizeHexEditValue(target);
    if (normalizedSource === null || normalizedTarget === null) return null;
    records.push([normalizedSource, normalizedTarget]);
  }
  return records;
}

/** Normalize recipe edits without weakening their ordered semantics. */
export function normalizeRecipeEditRecords(value: unknown): unknown[] | null {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return null;
  return value.map((item) => deepCopy(item));
}

/** Normalize free-colour values for request/session provenance checks. */
export function normalizeFreeColorEditSet(value: unknown): Set<string> | null {
  if (value === null || value === undefined) return new Set();
  if (typeof value === "string" || !(value instanceof Set || Array.isArray(value))) return null;
  const normalized = new Set<string>();
  for (const item of value) {
    const normalizedItem = normalizeHexEditValue(item);
    if (normalizedItem === null) return null;
    normalized.add(normalizedItem);
  }
  return normalized;
}

/** Compare the edits represented by the current GLB with generate-time edits. */
export function previewEditStateMatches(
  {
    previewReplacementRegions, generatedReplacementRegions, previewRecipeOverrides, generatedRecipeOverrides,
    previewFreeColorSet, generatedFreeColorSet,
  }: {
    previewReplacementRegions: unknown; generatedReplacementRegions: unknown; previewRecipeOverrides: unknown;
    generatedRecipeOverrides: unknown; previewFreeColorSet: unknown; generatedFreeColorSet: unknown;
  },
): [boolean, string] {
  const comparisons: [string, unknown, unknown][] = [
    ["replacement_regions", normalizeReplacementEditRecords(previewReplacementRegions),
      normalizeReplacementEditRecords(generatedReplacementRegions)],
    ["recipe_overrides", normalizeRecipeEditRecords(previewRecipeOverrides),
      normalizeRecipeEditRecords(generatedRecipeOverrides)],
    ["free_color_set", normalizeFreeColorEditSet(previewFreeColorSet), normalizeFreeColorEditSet(generatedFreeColorSet)],
  ];
  for (const [fieldName, previewValue, generatedValue] of comparisons) {
    if (previewValue === null || generatedValue === null) return [false, `preview_edit_state_invalid:${fieldName}`];
    if (!pyEquals(previewValue, generatedValue)) return [false, `preview_edit_state_mismatch:${fieldName}`];
  }
  return [true, "preview_edit_state_match"];
}

/** Load one cache field when the route itself must change it. */
export async function cacheFieldArray(
  { cache, cacheRef, fieldName, mmapMode = null }: {
    cache: Cache; cacheRef: PreviewCacheRef | null; fieldName: string; mmapMode?: string | null;
  },
): Promise<unknown> {
  if (Object.hasOwn(cache, fieldName)) return cache[fieldName] ?? null;
  if (cacheRef === null) return null;
  let hydrated: Cache;
  try {
    hydrated = await hydratePreviewCache(cacheRef, { fields: [fieldName], mmapMode });
  } catch (error) {
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
      error instanceof KeyError || error instanceof EOFError
    ) {
      throw previewSessionExpired(`Preview cache ${fieldName} artifact is unavailable or unreadable. Re-run preview before generating ` +
        "with recipe overrides.");
    }
    throw error;
  }
  return hydrated[fieldName] ?? null;
}

/** `np.asarray(value, dtype=bool)` as 0/1 bytes. */
function boolBytes(array: NdArray): Uint8Array {
  const out = new Uint8Array(array.data.length);
  const data = array.data as ArrayLike<number | bigint>;
  for (let i = 0; i < out.length; i++) out[i] = Number(data[i]) !== 0 ? 1 : 0;
  return out;
}

/** Recover a select-all pseudo-region mask from cached preview colours. */
export async function recoverSelectAllColorRegionMask(
  { cache, cacheRef, regionId }: { cache: Cache; cacheRef: PreviewCacheRef | null; regionId: unknown },
): Promise<NdArray<"bool"> | null> {
  if (typeof regionId !== "string" || !regionId.startsWith(SELECT_ALL_COLOR_REGION_PREFIX)) return null;
  let colorHex = pyStrip(regionId.slice(SELECT_ALL_COLOR_REGION_PREFIX.length));
  while (colorHex.startsWith("#")) colorHex = colorHex.slice(1);
  if ([...colorHex].length !== 6) return null;
  let target: number[];
  try {
    target = [0, 2, 4].map((i) => Number(pyInt(colorHex.slice(i, i + 2), 16)) & 0xff);
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
  const matchedRgb = await cacheFieldArray({ cache, cacheRef, fieldName: "matched_rgb", mmapMode: "r" });
  const maskSolid = await cacheFieldArray({ cache, cacheRef, fieldName: "mask_solid", mmapMode: "r" });
  if (!isNdArray(matchedRgb) || !isNdArray(maskSolid)) return null;
  if (matchedRgb.shape.length !== 3 || matchedRgb.shape[2] < 3) return null;
  if (!sameShape(maskSolid.shape, matchedRgb.shape.slice(0, 2))) return null;
  const [h, w, c] = matchedRgb.shape;
  const solid = boolBytes(maskSolid);
  const rgb = matchedRgb.data as ArrayLike<number | bigint>;
  const out = new Uint8Array(h * w);
  let any = false;
  for (let i = 0; i < h * w; i++) {
    if (!solid[i]) continue;
    if (target.every((value, k) => Number(rgb[i * c + k]) === value)) {
      out[i] = 1;
      any = true;
    }
  }
  return any ? { dtype: "bool", shape: [h, w], data: out } : null;
}

/** Return the mask snapshotted when this override was applied, if it is usable. */
export function resolveAppliedOverrideMaskSnapshot(
  { sessionData, sid, regionId, shape }: { sessionData: SessionData; sid: string; regionId: unknown; shape: [number, number] },
): NdArray<"bool"> | null {
  if (typeof regionId !== "string") return null;
  let resolved: Map<string, NdArray<"bool">>;
  try {
    resolved = resolveRecipeOverrideMasks(sessionData, [{ region_id: regionId }], shape);
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    resolved = new Map();
  }
  const mask = resolved.get(regionId) ?? null;
  if (mask === null) {
    log.warning("Applied recipe-override snapshot is invalid; rejecting generation", {
      event: "recipe_override_snapshot_invalid",
      error_type: "RecipeOverrideSnapshotInvalid",
      error_message:
        "The stored override mask snapshot failed validation (shape, dtype, or content); generation will be " +
        "rejected to preserve the committed footprint.",
      recovery_action: "reapply_color_replacement",
      session_id: sid,
      region_id: regionId,
    });
    return null;
  }
  return mask;
}

export function parseBatchColorHeightMap(value: string | null): Record<string, number> | null {
  if (!value) return null;
  let rawMap: unknown;
  try {
    rawMap = JSON.parse(value);
  } catch {
    throw new HTTPException(422, "Invalid color_height_map JSON");
  }
  if (!isDict(rawMap)) throw new HTTPException(422, "color_height_map must be a JSON object");
  const parsed: Record<string, number> = {};
  for (const [key, rawHeight] of Object.entries(rawMap)) {
    let height: number;
    try {
      height = pyFloatValue(rawHeight);
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) {
        throw new HTTPException(422, "color_height_map heights must be numbers");
      }
      throw error;
    }
    if (!Number.isFinite(height)) throw new HTTPException(422, "color_height_map heights must be finite");
    parsed[key] = height;
  }
  return Object.keys(parsed).length ? parsed : null;
}

/** Normalize repeated, JSON or comma-separated multipart list values. */
export function normalizeBatchStringList(value: string[] | string | null): string[] {
  const fromJson = (text: string): string[] | null => {
    if (!(text.startsWith("[") && text.endsWith("]"))) return null;
    try {
      const parsed: unknown = JSON.parse(text);
      return Array.isArray(parsed) ? parsed.map((item) => pyStrip(pyStr(item))).filter(Boolean) : null;
    } catch {
      return null;
    }
  };
  if (value === null) return [];
  if (typeof value === "string") {
    const stripped = pyStrip(value);
    if (!stripped) return [];
    return fromJson(stripped) ?? stripped.split(",").map((item) => pyStrip(item)).filter(Boolean);
  }
  const normalized = value.map((item) => pyStrip(pyStr(item))).filter(Boolean);
  if (normalized.length === 1) return fromJson(normalized[0]) ?? normalized;
  return normalized;
}

/** Serialize one normalized override without dropping dynamic metadata. */
export function serializeRecipeOverrideForWorker(item: RecipeOverride): RecipeOverride {
  const payload: RecipeOverride = {
    region_id: item.region_id,
    recipe: [...item.recipe],
    layer_order: item.layer_order,
  };
  for (const countField of ["color_layers", "actual_layer_count", "padding_layer_count"]) {
    if ((item[countField] ?? null) !== null) payload[countField] = pyIntNumber(item[countField]);
  }
  for (const recipeField of ["actual_recipe_top_to_bottom", "print_recipe_top_to_bottom"]) {
    if ((item[recipeField] ?? null) !== null) payload[recipeField] = [...item[recipeField]];
  }
  if (pyBool(item.virtual_materials)) {
    payload.virtual_materials = item.virtual_materials.map((vm: Record<string, unknown>) => ({ ...vm }));
  }
  return payload;
}

/** `array[mask] = values` (or a scalar) along the last axis. */
function setPixels(matrix: NdArray, mask: Uint8Array, values: number[]): void {
  const layers = matrix.shape[2];
  const data = matrix.data as unknown as { [index: number]: number | bigint };
  const big = matrix.data instanceof BigInt64Array;
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    for (let l = 0; l < layers; l++) data[p * layers + l] = big ? BigInt(values[l]) : values[l];
  }
}

/** Concatenate `slab` before or after `matrix` along the last axis. */
function concatLayers(matrix: NdArray, slab: NdArray, slabFirst: boolean): NdArray {
  const [h, w, a] = matrix.shape;
  const b = slab.shape[2];
  const Ctor = matrix.data.constructor as new (length: number) => NdArray["data"];
  const out = new Ctor(h * w * (a + b)) as unknown as { [index: number]: number | bigint };
  const left = (slabFirst ? slab : matrix).data as unknown as ArrayLike<number | bigint>;
  const right = (slabFirst ? matrix : slab).data as unknown as ArrayLike<number | bigint>;
  const [na, nb] = slabFirst ? [b, a] : [a, b];
  for (let p = 0; p < h * w; p++) {
    for (let l = 0; l < na; l++) out[p * (a + b) + l] = left[p * na + l];
    for (let l = 0; l < nb; l++) out[p * (a + b) + na + l] = right[p * nb + l];
  }
  return { dtype: matrix.dtype, shape: [h, w, a + b], data: out } as NdArray;
}

/** Serialize the recipe-override artifacts required by the worker pipeline. */
export async function prepareRecipeOverrideWorkerInputs(
  { cache, cacheRef = null, sessionData, recipeOverrides, request, sid, store }: {
    cache: Cache; cacheRef?: PreviewCacheRef | null; sessionData: SessionData; recipeOverrides: RecipeOverride[] | null;
    request: ConvertGenerateRequest; sid: string; store: SessionStore;
  },
): Promise<[string | null, string | null]> {
  if (!recipeOverrides || !recipeOverrides.length) return [null, null];

  const cachedMaterialMatrix = await cacheFieldArray({ cache, cacheRef, fieldName: "material_matrix", mmapMode: "r" });
  let regionMasks: unknown = pyBool(sessionData.selected_region_masks) ? sessionData.selected_region_masks : new Map();
  const lutMetadata = cache.lut_metadata ?? null;
  if (cachedMaterialMatrix === null) throw previewSessionExpired("Preview cache missing material_matrix");
  if (!(regionMasks instanceof Map)) regionMasks = new Map();
  const liveRegionMasks = regionMasks as Map<string, unknown>;
  sessionData.selected_region_masks = liveRegionMasks;

  let materialMatrixOverride = copyArray(cachedMaterialMatrix as NdArray);
  const currentLayers = materialMatrixOverride.shape.length === 3 ? materialMatrixOverride.shape[2] : 0;
  const targetLayers = pyIntNumber(request.color_layers || currentLayers);
  const metaAttr = (name: string, fallback: unknown) =>
    lutMetadata !== null && typeof lutMetadata === "object" && name in lutMetadata ? lutMetadata[name] : fallback;
  const metadataOrder = metaAttr("layer_order", "Top2Bottom") as string;
  // Material-archive sessions have no LUT metadata: infer the backing channel from the selected materials so
  // the padded layers match the user's backing colour.
  let baseChannelIdx: number;
  if (lutMetadata === null && pyStr(sessionData.material_source || "lut") === "material_archive") {
    const selectedMaterials = sessionData.selected_materials || [];
    if ((sessionData.material_backing_material_index ?? null) !== null) {
      baseChannelIdx = resolveSessionMaterialBackingIndex(sessionData, request);
    } else if (Array.isArray(selectedMaterials) && selectedMaterials.length) {
      const slotNamesSrc = cache.slot_names || (cache.color_conf || {}).slots || [];
      const slotNames = Array.isArray(slotNamesSrc) ? [...slotNamesSrc] : [];
      let previewColors = cache.preview_colors;
      if (!(previewColors instanceof Map || isDict(previewColors))) previewColors = (cache.color_conf || {}).preview || {};
      baseChannelIdx = pyIntNumber(inferMaterialArchiveBaseChannelIdx([...selectedMaterials], slotNames, previewColors));
    } else {
      baseChannelIdx = pyIntNumber(metaAttr("base_channel_idx", 0));
    }
  } else {
    baseChannelIdx = pyIntNumber(metaAttr("base_channel_idx", 0));
  }

  if (targetLayers > currentLayers && materialMatrixOverride.shape.length === 3) {
    // Grown layers: transparent background stays -1 (air); solid pixels keep the base channel so the column
    // stays continuous with the backing. Override regions are overwritten below.
    const cachedMaskSolid = await cacheFieldArray({ cache, cacheRef, fieldName: "mask_solid", mmapMode: "r" });
    if (cachedMaskSolid === null) {
      throw previewSessionExpired("Preview cache missing mask_solid; re-run preview before generating with recipe overrides.");
    }
    const maskSolid = cachedMaskSolid as NdArray;
    if (!sameShape(maskSolid.shape, materialMatrixOverride.shape.slice(0, 2))) {
      throw previewSessionExpired("mask_solid shape does not match material_matrix; re-run preview before generating with recipe overrides.");
    }
    materialMatrixOverride = ensureMaterialMatrixSignedCapacity(materialMatrixOverride, -1, baseChannelIdx);
    const [h, w] = materialMatrixOverride.shape;
    const padLayers = targetLayers - currentLayers;
    const Ctor = materialMatrixOverride.data.constructor as new (length: number) => NdArray["data"];
    const big = materialMatrixOverride.data instanceof BigInt64Array;
    const padData = new Ctor(h * w * padLayers) as unknown as { fill(v: number | bigint): void };
    padData.fill(big ? -1n : -1);
    const padSlab = { dtype: materialMatrixOverride.dtype, shape: [h, w, padLayers], data: padData } as NdArray;
    setPixels(padSlab, boolBytes(maskSolid), new Array(padLayers).fill(baseChannelIdx));
    materialMatrixOverride = concatLayers(materialMatrixOverride, padSlab, metadataOrder !== "Top2Bottom");
  } else if (targetLayers < currentLayers) {
    throw new HTTPException(422, "Recipe overrides cannot reduce the current optical layer count");
  }

  // Sessions without the snapshot key predate applied-mask snapshots and keep the legacy mutable-source chain.
  // With the key (even empty or invalid), a missing or invalid id is a deterministic 422.
  const hasSnapshotCapability = Object.hasOwn(sessionData, RECIPE_OVERRIDE_APPLIED_MASKS_KEY);
  const shape: [number, number] = [materialMatrixOverride.shape[0], materialMatrixOverride.shape[1]];

  // The legacy fallback of resolve_recipe_override_masks is synchronous here, so the select-all masks it may ask
  // for (in override order, until one cannot be recovered) are loaded first.
  const legacyRecoveredMasks = new Map<string, NdArray<"bool">>();
  if (!hasSnapshotCapability) {
    for (const item of recipeOverrides) {
      const regionId = pyStr(item.region_id);
      if (isNdArray(liveRegionMasks.get(regionId))) continue;
      const mask = await recoverSelectAllColorRegionMask({ cache, cacheRef, regionId });
      if (mask === null) break;
      legacyRecoveredMasks.set(regionId, mask);
    }
  }

  let resolvedOverrideMasks: Map<string, NdArray<"bool">>;
  try {
    resolvedOverrideMasks = resolveRecipeOverrideMasks(sessionData, recipeOverrides, shape, {
      legacyFallback: hasSnapshotCapability ? null : (regionId) => legacyRecoveredMasks.get(regionId) ?? null,
    });
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    if (hasSnapshotCapability) {
      log.warning("Applied recipe-override snapshots are invalid; rejecting generation", {
        event: "recipe_override_snapshot_invalid",
        session_id: sid,
        error_type: "invalid_applied_mask_snapshot",
        error_message: error.message,
        recovery_action: "reapply_color_replacement",
        region_ids: recipeOverrides.map((item) => pyStr(item.region_id ?? null)),
      });
      throw new HTTPException(422, `${error.message}. Re-apply the color replacement, then generate again.`);
    }
    throw new HTTPException(422, error.message);
  }
  // Only the masks the fallback actually returned are kept, as in Python.
  const usedLegacy = [...legacyRecoveredMasks].filter(([regionId]) => resolvedOverrideMasks.has(regionId) &&
    !isNdArray(liveRegionMasks.get(regionId)));
  if (usedLegacy.length) {
    for (const [regionId, mask] of usedLegacy) liveRegionMasks.set(regionId, mask);
    store.put(sid, "selected_region_masks", liveRegionMasks);
  }

  for (const item of recipeOverrides) {
    const regionId = item.region_id;
    const regionMask = resolvedOverrideMasks.get(pyStr(regionId))!;
    if (hasSnapshotCapability) {
      log.debug("Recipe override mask resolved from applied-time snapshot", {
        event: "recipe_override_mask_snapshot_resolved", session_id: sid, region_id: pyStr(regionId),
      });
    }
    let recipe = convertRecipeBetweenOrders(item.recipe, item.layer_order, metadataOrder);
    if (recipe.length < targetLayers) {
      const padding = new Array(targetLayers - recipe.length).fill(baseChannelIdx);
      recipe = metadataOrder === "Top2Bottom" ? [...recipe, ...padding] : [...padding, ...recipe];
    } else if (recipe.length > targetLayers) {
      throw new HTTPException(422, `Recipe override has ${recipe.length} layers but target mode is ${targetLayers}`);
    }
    materialMatrixOverride = ensureMaterialMatrixSignedCapacity(materialMatrixOverride, recipe, baseChannelIdx);
    setPixels(materialMatrixOverride, boolBytes(regionMask), recipe);
  }

  const mmTempPath = await writeFile(saveNpy(materialMatrixOverride), ".npy");
  store.registerTempFile(sid, mmTempPath);

  let recipeOverrideMasksPath: string | null = null;
  if (resolvedOverrideMasks.size) {
    recipeOverrideMasksPath = await writeFile(saveRecipeOverrideMasks(resolvedOverrideMasks), ".npz");
    store.registerTempFile(sid, recipeOverrideMasksPath);
  }
  return [mmTempPath, recipeOverrideMasksPath];
}

/** Whether fridge-magnet cavities are explicitly requested. */
export function hasRequestedFridgeMagnetCavities(request: ConvertGenerateRequest): boolean {
  return pyBool(request.enable_fridge_magnet);
}

/** Reject native SVG relief branches that would otherwise export flat. */
export function validateNativeVectorReliefCompatibility(
  request: ConvertGenerateRequest, materialSource: unknown = "lut",
): void {
  if (!request.enable_relief || request.modeling_mode !== ModelingMode.VECTOR) return;
  if (request.structure_mode !== StructureMode.SINGLE_SIDED ||
    isFiveColorExtendedMode(request.color_mode, materialSource)) {
    throw new HTTPException(422, "Native SVG relief supports only single-sided, non-5-Color Extended models.");
  }
}

/** Reject heightmap relief generation when the session heightmap is gone (`_require_heightmap_for_relief`). */
export function requireHeightmapForRelief(
  sessionData: SessionData, request: { enable_relief: boolean; height_mode: string | null },
): void {
  if (!request.enable_relief) return;
  if ((request.height_mode || "color") !== "heightmap") return;
  if ((sessionData.heightmap_grayscale ?? null) === null) {
    throw new HTTPException(409, "Heightmap missing. Upload heightmap before generating relief models.");
  }
}

/** Emit a structured log entry; a logging failure never reaches the response (`_safe_log`). */
export function safeLog(level: "debug" | "info" | "warning" | "error", event: string, fields: Record<string, unknown>): void {
  try {
    (log[level] ?? log.info)(event, { event, ...fields });
  } catch {
    // ignored
  }
}

/** `model_dump(exclude_none=True)` of a flat model. */
export function withoutNulls(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null && item !== undefined));
}

/** The material revisions of the preview, or null when the session has none. Throws when a material has changed. */
async function requireLockedMaterialRevisions(sessionData: SessionData): Promise<unknown> {
  const locked: unknown = sessionData.selected_material_revisions ?? null;
  if (!Array.isArray(locked) || !locked.length) return locked;
  const names = materialOutputNames(
    sessionData.selected_materials || [], sessionData.material_backing_material_dir_name ?? null,
  );
  let materials: Awaited<ReturnType<typeof loadMaterials>>;
  try {
    materials = await loadMaterials(names, { materialsDir: sessionData.project_materials_dir || undefined });
  } catch (error) {
    if (!(error instanceof Error) || error instanceof ResourceLoadError) throw error;
    throw withCause(new HTTPException(409,
      `Selected materials are no longer available or valid since preview: ${error.message}`), error);
  }
  const mismatch = verifyLockedMaterialRevisions(locked, materials);
  if (mismatch !== null) throw new HTTPException(409, mismatch);
  return locked;
}

// ---------------------------------------------------------------- POST /generate

/** Generate a printable 3MF model in a compute task. */
router.post("/generate", { body: GenerateBody, response: GenerateResponse }, async ({ body, request: httpRequest }) => {
  const releases: (() => void)[] = [];
  try {
    return await convertGenerate(body, httpRequest.signal, releases);
  } catch (error) {
    if (error instanceof NotImplementedError) throw new HTTPException(501, error.message);
    throw error;
  } finally {
    for (const release of releases) release();
  }
});

/** `releases` gets the functions that end the protection of the input files. */
async function convertGenerate(
  body: t.Infer<typeof GenerateBody>, signal: AbortSignal, releases: (() => void)[],
): Promise<GenerateResponse> {
  const store = sessionStore;
  const registry = fileRegistry;
  const apiStarted = performance.now();

  // 1. Session validation and immutable input snapshot.
  let request: ConvertGenerateRequest = body.params;
  const projectRevision = await revisionBytes(request.project_revision_file_id, registry);
  const [sessionData, committedContentRevision, committedSelectionRevision] = await captureGenerationSnapshot(
    store, body.session_id, {
      requestedRevision: request.editor_content_revision,
      requestedSelectionRevision: request.selection_revision,
      revisionMismatchDetail:
        "Visible content changed before generation started (editor content revision mismatch); " +
        "refresh the editor state and try again.",
    },
  );
  validateCloisonneOptions(request, [pyStr(sessionData.image_path || "")]);
  const wireMap = await pinSessionWireMap(request, store, body.session_id);
  releases.push(wireMap.release);
  const [cache, cacheRef] = requirePreviewCacheForGenerate(sessionData);
  request = applySvgPreviewRasterMode(request, sessionData, cache);
  await validateExportDeviceSelection({
    printerId: request.printer_id, slicer: request.slicer, nozzleSize: request.nozzle_size,
    deviceProfileId: request.device_profile_id, buildPlateId: request.build_plate_id,
    custom3mfTemplateId: request.custom_3mf_template_id, supportsCustomTemplate: true,
  });
  validateNativeVectorReliefCompatibility(request, sessionData.material_source ?? "lut");
  await requireMaterialSelection(request, sessionData);

  // Paths stored during preview.
  let imagePath: string | null = sessionData.image_path ?? null;
  let lutPath: string | null = sessionData.lut_path ?? null;
  const sessionMaterialSource: string = sessionData.material_source ?? "lut";
  if (!imagePath || !(await pathExists(imagePath))) throw previewSessionExpired(SOURCE_IMAGE_UNAVAILABLE_DETAIL);
  validateSvgHoleCompensation({
    enabled: request.svg_hole_compensation_enabled, imagePath, modelingMode: request.modeling_mode,
  });
  if (sessionMaterialSource !== "material_archive") {
    if (!lutPath || !(await nativeFileExists(lutPath))) throw previewSessionExpired(LUT_DATA_UNAVAILABLE_DETAIL);
  } else {
    lutPath = "__material_archive__";
  }

  // Resolve the preview-session contract before any generated SVG or temporary file is created.
  let coreModelingMode: string = request.modeling_mode;
  const dynamicMaterialSettings = resolveSessionDynamicMaterialSettings({
    sessionData,
    request: request as unknown as Record<string, unknown>,
    fieldsSet: t.modelFieldsSet(request),
    materialSource: pyStr(sessionMaterialSource || "lut"),
    nativeSvgVector: coreModelingMode === ModelingMode.COLOR_CARD ||
      (coreModelingMode === ModelingMode.VECTOR && imagePath.toLowerCase().endsWith(".svg")),
  });
  if (coreModelingMode === ModelingMode.COLOR_CARD && dynamicMaterialSettings[0]) {
    throw new HTTPException(422,
      "Dynamic material layer count does not support generated color-card SVGs. Use a native uploaded SVG instead.");
  }
  if (sessionMaterialSource === "material_archive" && dynamicMaterialSettings[0]) {
    // Keep generation defensive: a restored or legacy session must not reach the exact solver ambiguously.
    validateUniqueDynamicMaterialSelection(sessionData.selected_materials || []);
  }

  // Replacement regions: the session's, unless the request body has its own.
  let replacementRegions: Record<string, unknown>[] | null = pyBool(sessionData.replacement_regions)
    ? sessionData.replacement_regions : null;
  if (request.replacement_regions !== null) {
    replacementRegions = request.replacement_regions.map(withoutNulls);
  }
  const recipeOverrides = resolveRecipeOverrides(sessionData, request);
  const previewRecipeOverrides = backfillRecipeOverrideVirtualMaterials(
    sessionData, normalizeRecipeOverrides(pyBool(sessionData.recipe_overrides) ? sessionData.recipe_overrides : null),
  );

  let freeColorSet: unknown = pyBool(sessionData.free_color_set) ? sessionData.free_color_set : null;
  if (request.free_color_set !== null) freeColorSet = request.free_color_set;
  const [editStateMatches, editStateReason] = previewEditStateMatches({
    previewReplacementRegions: sessionData.replacement_regions ?? null,
    generatedReplacementRegions: replacementRegions,
    previewRecipeOverrides,
    generatedRecipeOverrides: recipeOverrides,
    previewFreeColorSet: sessionData.free_color_set ?? null,
    generatedFreeColorSet: freeColorSet,
  });

  // Colour-card mode: generate an SVG from the cached palette and use the vector branch.
  let generatedColorCardSvg = false;
  if (coreModelingMode === ModelingMode.COLOR_CARD) {
    const colorPalette = pyBool(cache.color_card_source_palette) ? cache.color_card_source_palette : cache.color_palette;
    if (!pyBool(colorPalette)) throw previewSessionExpired(PREVIEW_COLOR_PALETTE_UNAVAILABLE_DETAIL);
    const hexColors = (colorPalette as Record<string, unknown>[]).filter((e) => "hex" in e).map((e) => e.hex as string);
    if (!hexColors.length) throw previewSessionExpired("color_palette has no hex entries.");
    const svgPath = await generateColorCardSvg(hexColors, { showLabels: true });
    store.registerTempFile(body.session_id, svgPath);
    imagePath = svgPath;
    coreModelingMode = ModelingMode.VECTOR;
    generatedColorCardSvg = true;
  }

  let vectorParseClipCachePath: string | null = null;
  if (coreModelingMode === ModelingMode.VECTOR && !generatedColorCardSvg) {
    const candidate = cache.vector_parse_clip_cache_path;
    if (typeof candidate === "string" && (await pathExists(candidate))) vectorParseClipCachePath = candidate;
  }

  // Relief branching.
  const heightMode = request.height_mode || "color";
  requireHeightmapForRelief(sessionData, request);
  validateMaterialArchiveReliefMinimumHeight({
    enableRelief: request.enable_relief,
    materialSource: pyStr(sessionMaterialSource || "lut"),
    heightMode,
    colorHeightMap: request.color_height_map,
    heightmapMaxHeight: request.heightmap_max_height,
    layerHeightMm: request.layer_height_mm,
    sessionData,
    cache,
    cacheRef,
    requestedColorLayers: request.color_layers,
    recipeOverrides,
  });

  // Heightmap mode: the worker reads the session heightmap from a temporary PNG.
  let heightmapPath: string | null = null;
  if (request.enable_relief && heightMode === "heightmap") {
    const heightmapGrayscale = sessionData.heightmap_grayscale ?? null;
    if (heightmapGrayscale !== null) {
      heightmapPath = await writeFile(await imageToPngBytes(heightmapGrayscale), ".png");
      store.registerTempFile(body.session_id, heightmapPath);
    }
  }

  // 2a. Cached analysis files for the worker.
  let matchedRgbPath: string | null = null;
  let originalMatchedRgbPath: string | null = null;
  let heightIdentityRgbPath: string | null = null;
  let maskSolidPath: string | null = null;
  let materialMatrixPath: string | null = null;
  let originalMaterialMatrixPath: string | null = null;
  let quantizedImagePath: string | null = null;
  let generationAnalysisTargetWidthMm: number = request.target_width_mm;
  if (shouldUseModelSurfaceOverlay(sessionData)) {
    const surfaceTargetWidthMm = sessionData.surface_target_width_mm ?? null;
    if (surfaceTargetWidthMm !== null) {
      try {
        generationAnalysisTargetWidthMm = pyFloatValue(surfaceTargetWidthMm);
      } catch (error) {
        if (error instanceof PyTypeError || error instanceof ValueError || error instanceof OverflowError) {
          throw previewSessionExpired(MODEL_SURFACE_CONFIG_UNAVAILABLE_DETAIL);
        }
        throw error;
      }
      if (!Number.isFinite(generationAnalysisTargetWidthMm) || generationAnalysisTargetWidthMm <= 0) {
        throw previewSessionExpired(MODEL_SURFACE_CONFIG_UNAVAILABLE_DETAIL);
      }
    }
  }
  const previewTargetWidthMatches = previewAnalysisParamMatches(
    cache, "target_width_mm", generationAnalysisTargetWidthMm, { kind: "float" },
  );
  const cachedEditProjectionRequired = !previewTargetWidthMatches && request.use_cached_matched_rgb;
  const recipeMaskProjectionRequired = !previewTargetWidthMatches && pyBool(recipeOverrides) &&
    !request.use_cached_matched_rgb;
  const editProjectionRequired = cachedEditProjectionRequired || recipeMaskProjectionRequired;
  const requiresDynamicQuantizedAnalysis = dynamicMaterialSettings[0] && !editProjectionRequired &&
    (coreModelingMode === ModelingMode.HIGH_FIDELITY || coreModelingMode === ModelingMode.PIXEL);
  const previewColorLayers = sessionGet(sessionData, "color_layers");
  const previewLayerHeightMm = sessionGet(sessionData, "layer_height_mm");
  let [reusePreviewAnalysis, reusePreviewAnalysisReason] = await canReusePreviewAnalysis({
    cache, cacheRef, request, coreModelingMode, sessionMaterialSource, replacementRegions, recipeOverrides,
    freeColorSet, previewColorLayers, previewLayerHeightMm,
  });
  const [reusePlanarVectorPreviewGlb, reusePlanarVectorPreviewGlbReason] = canReusePlanarVectorPreviewGlb({
    cache, request, coreModelingMode, sessionMaterialSource: pyStr(sessionMaterialSource || "lut"),
    isNativeSvg: !generatedColorCardSvg && imagePath.toLowerCase().endsWith(".svg"),
    usesModelSurfaceOverlay: shouldUseModelSurfaceOverlay(sessionData),
    previewEditStateMatches: editStateMatches, previewEditStateReason: editStateReason,
    previewColorLayers, previewLayerHeightMm,
  });
  let editProjection: { mode: string; source_shape: [number, number] } | null;
  if (request.use_cached_matched_rgb) {
    [matchedRgbPath, maskSolidPath, materialMatrixPath, quantizedImagePath] =
      await resolveValidatedLargeFormatCachedAnalysisPaths({
        cache, cacheRef, sid: body.session_id, store,
        requireQuantizedImage: requiresDynamicQuantizedAnalysis,
        dynamicMaxLayerCount: dynamicMaterialSettings[0] ? dynamicMaterialSettings[2] : null,
        invalidDetail: STANDARD_CACHED_ANALYSIS_INVALID_DETAIL,
      });
    requireStandardCachedAnalysisSemantics({
      cache, request, coreModelingMode, sessionMaterialSource: pyStr(sessionMaterialSource || "lut"),
      analysisTargetWidthMm: generationAnalysisTargetWidthMm, previewColorLayers, previewLayerHeightMm,
    });
    if (cachedEditProjectionRequired) {
      const [originalRgb, originalMaterial, sourceShape] = await resolveValidatedEditProjectionPaths({
        cache, cacheRef, sid: body.session_id, store, matchedRgbPath, materialMatrixPath,
        invalidDetail: STANDARD_CACHED_ANALYSIS_INVALID_DETAIL,
      });
      originalMatchedRgbPath = originalRgb;
      originalMaterialMatrixPath = originalMaterial;
      editProjection = buildEditProjectionMetadata({
        cache, sourceShape, mode: "delta", invalidDetail: STANDARD_CACHED_ANALYSIS_INVALID_DETAIL,
      });
    } else {
      editProjection = null;
    }
  } else if (recipeMaskProjectionRequired) {
    editProjection = buildEditProjectionMetadata({
      cache, sourceShape: null, mode: "recipe_masks", invalidDetail: STANDARD_CACHED_ANALYSIS_INVALID_DETAIL,
    });
  } else {
    editProjection = null;
  }
  if (reusePreviewAnalysis || request.use_cached_matched_rgb) {
    const [effectiveColorLayers, effectiveLayerHeightMm] = resolveEffectiveCachedLayerSettings({
      cache, request, previewColorLayers, previewLayerHeightMm,
    });
    // model_copy(update=…): the fields set are not needed after this point.
    request = { ...request, color_layers: effectiveColorLayers, layer_height_mm: effectiveLayerHeightMm };
  }
  if (reusePreviewAnalysis && requiresDynamicQuantizedAnalysis && !request.use_cached_matched_rgb) {
    [matchedRgbPath, maskSolidPath, materialMatrixPath, quantizedImagePath] =
      await resolveValidatedLargeFormatCachedAnalysisPaths({
        cache, cacheRef, sid: body.session_id, store, requireQuantizedImage: true,
        dynamicMaxLayerCount: dynamicMaterialSettings[2], invalidDetail: STANDARD_CACHED_ANALYSIS_INVALID_DETAIL,
      });
  }
  const shouldForwardCachedAnalysis = reusePreviewAnalysis || request.use_cached_matched_rgb ||
    sessionMaterialSource === "material_archive";
  if ((shouldForwardCachedAnalysis || pyBool(recipeOverrides)) &&
    (request.svg_hole_compensation_enabled || pyBool(cache.svg_hole_compensation_enabled ?? false))) {
    // Material archives and recipe region masks use preview geometry even without explicit cache reuse.
    requireStandardCachedAnalysisSemantics({
      cache, request, coreModelingMode, sessionMaterialSource: pyStr(sessionMaterialSource || "lut"),
      analysisTargetWidthMm: generationAnalysisTargetWidthMm, previewColorLayers, previewLayerHeightMm,
    });
  }
  const requireCachedMaterialAnalysis = sessionMaterialSource === "material_archive";
  log.debug(
    `Cached matched RGB input state resolved: use_cached_matched_rgb=${request.use_cached_matched_rgb ? "True" : "False"}, ` +
    `has_replacement_regions=${pyBool(replacementRegions) ? "True" : "False"}`,
    {
      event: "converter_generate_cached_input_state",
      use_cached_matched_rgb: request.use_cached_matched_rgb,
      has_replacement_regions: pyBool(replacementRegions),
      reuse_preview_analysis: reusePreviewAnalysis,
      reuse_preview_analysis_reason: reusePreviewAnalysisReason,
      reuse_planar_vector_preview_glb: reusePlanarVectorPreviewGlb,
      reuse_planar_vector_preview_glb_reason: reusePlanarVectorPreviewGlbReason,
    },
  );
  const field = (fieldName: string) => cacheFieldPathOrTempfile({ cache, cacheRef, fieldName, sid: body.session_id, store });
  if (shouldForwardCachedAnalysis) {
    if (matchedRgbPath === null) matchedRgbPath = await field("matched_rgb");
    if (requireCachedMaterialAnalysis) {
      matchedRgbPath = await requireLoadableMaterialArchiveCachePath(matchedRgbPath, "matched_rgb");
    }
    heightIdentityRgbPath = await field("height_identity_rgb");
    if (heightIdentityRgbPath === null) heightIdentityRgbPath = await field("original_matched_rgb");
    if (heightIdentityRgbPath === null) heightIdentityRgbPath = matchedRgbPath;
    if (matchedRgbPath !== null) {
      const cachedMatchedRgb = cache.matched_rgb;
      const fieldRef = cacheRef !== null ? ((cacheRef.fields ?? {}).matched_rgb ?? {}) : {};
      log.debug("Cached matched RGB prepared for worker", {
        event: "converter_generate_cached_matched_rgb_prepared",
        matched_rgb_shape: isNdArray(cachedMatchedRgb) ? [...cachedMatchedRgb.shape] : (fieldRef.shape ?? null),
        matched_rgb_dtype: isNdArray(cachedMatchedRgb) ? cachedMatchedRgb.dtype : (fieldRef.dtype ?? null),
        artifact_backed: cacheRef !== null,
      });
      // Forward mask_solid with matched_rgb so the native vector branch can project region edits.
      if (maskSolidPath === null) maskSolidPath = await field("mask_solid");
      if (requireCachedMaterialAnalysis) {
        maskSolidPath = await requireLoadableMaterialArchiveCachePath(maskSolidPath, "mask_solid");
      }
      if (materialMatrixPath === null) materialMatrixPath = await field("material_matrix");
      if (requireCachedMaterialAnalysis) {
        materialMatrixPath = await requireLoadableMaterialArchiveCachePath(materialMatrixPath, "material_matrix");
      }
    }
  }

  if (reusePreviewAnalysis && !(matchedRgbPath && maskSolidPath && materialMatrixPath)) {
    reusePreviewAnalysis = false;
    reusePreviewAnalysisReason = "analysis_paths_unavailable";
  }

  const reusePreviewGlb = reusePreviewAnalysis || reusePlanarVectorPreviewGlb;
  const previewGlbPath = await resolveReusablePreviewGlbPath({
    cache, request, sid: body.session_id, registry, reusePreviewGlb,
  });

  const [overrideMaterialMatrixPath, recipeOverrideMasksPath] = await prepareRecipeOverrideWorkerInputs({
    cache, cacheRef, sessionData, recipeOverrides, request, sid: body.session_id, store,
  });
  if (overrideMaterialMatrixPath !== null) materialMatrixPath = overrideMaterialMatrixPath;

  let cachedReplacementsAreFinal = false;
  if (
    sessionMaterialSource === "material_archive" &&
    (coreModelingMode === ModelingMode.HIGH_FIDELITY || coreModelingMode === ModelingMode.PIXEL) &&
    matchedRgbPath && maskSolidPath && materialMatrixPath && editStateMatches && !editProjectionRequired
  ) {
    [cachedReplacementsAreFinal] = previewAnalysisParamsMatch({
      cache, request, coreModelingMode, sessionMaterialSource, targetWidthMm: generationAnalysisTargetWidthMm,
      previewColorLayers, previewLayerHeightMm,
    });
  }

  // 2b. Scalar parameters for the worker.
  const params: Record<string, unknown> = {
    ...buildGenerationWorkerParams(request),
    target_width_mm: request.target_width_mm,
    modeling_mode: coreModelingMode,
    // Confirmed preview RGB and recipes already contain these edits.
    replacement_regions:
      cachedReplacementsAreFinal || (request.use_cached_matched_rgb && dynamicMaterialSettings[0])
        ? null : replacementRegions,
    recipe_overrides: recipeOverrides !== null ? recipeOverrides.map(serializeRecipeOverrideForWorker) : null,
    recipe_override_masks_path: recipeOverrideMasksPath,
    height_mode: heightMode,
    heightmap_path: heightmapPath,
    ...wireMap.params,
    free_color_set: freeColorSet,
    matched_rgb_path: matchedRgbPath,
    original_matched_rgb_path: originalMatchedRgbPath,
    height_identity_rgb_path: heightIdentityRgbPath,
    mask_solid_path: maskSolidPath,
    material_matrix_path: materialMatrixPath,
    original_material_matrix_path: originalMaterialMatrixPath,
    quantized_image_path: quantizedImagePath,
    reuse_preview_analysis: request.use_cached_matched_rgb && !editProjectionRequired
      ? REQUIRED_PREVIEW_ANALYSIS_REUSE : reusePreviewAnalysis,
    edit_projection: editProjection,
    preview_glb_path: previewGlbPath,
    vector_parse_clip_cache_path: vectorParseClipCachePath,
    material_source: sessionMaterialSource,
    materials_dir: sessionData.project_materials_dir ?? null,
    material_dynamic_layer_count_enabled: dynamicMaterialSettings[0],
    material_min_layer_count: dynamicMaterialSettings[1],
    material_max_layer_count: dynamicMaterialSettings[2],
    material_delta_e00_tolerance: dynamicMaterialSettings[3],
    ...(generatedColorCardSvg ? { embed_lumina_materials_metadata: false } : {}),
  };
  const cachedScale = cache.pixel_scale;
  if (
    pyBool(params.reuse_preview_analysis) && previewTargetWidthMatches &&
    (coreModelingMode === ModelingMode.HIGH_FIDELITY || coreModelingMode === ModelingMode.PIXEL) &&
    (typeof cachedScale === "number" || typeof cachedScale === "boolean") &&
    Number.isFinite(Number(cachedScale)) && Number(cachedScale) > 0
  ) {
    params.cached_raster_pixel_scale = Number(cachedScale);
  }
  if (sessionMaterialSource === "material_archive") {
    const lockedRevisions = await requireLockedMaterialRevisions(sessionData);
    params.material_backing_material_dir_name = sessionData.material_backing_material_dir_name ?? null;
    params.selected_materials = sessionData.selected_materials || [];
    if (lockedRevisions !== null) params.selected_material_revisions = lockedRevisions;
    params.material_layer_count = sessionData.material_layer_count ?? null;
    params.material_layer_height_mm = sessionData.material_layer_height_mm ?? null;
    // The exhaustive-cache grid resolution chosen at preview time; null keeps the low-tier default.
    params.material_grid_resolution = sessionData.material_grid_resolution ?? null;
    params.material_backing_material_index = resolveSessionMaterialBackingIndex(sessionData, request);
  }

  let usesSurfaceWorker = false;
  let workerParams = params;
  if (shouldUseModelSurfaceOverlay(sessionData)) {
    if (request.backing_output !== "same_project") {
      throw new HTTPException(422, "Independent backing projects are not supported for model surface generation.");
    }
    if (request.backing_infill_density_percent < 100) {
      throw new HTTPException(422,
        "Sparse backing infill is not supported for model surface generation; use 100% backing infill.");
    }
    usesSurfaceWorker = true;
    workerParams = await prepareModelSurfaceOverlayWorkerParams(sessionData, params);
  }

  // Detach worker scalars and nested edit metadata from the session snapshot.
  workerParams = deepCopy(workerParams);
  releases.push(await holdExportInputs(
    imagePath, lutPath, workerParams,
    projectRevision === null ? null : (await registry.getEntry(request.project_revision_file_id!))?.path,
  ));

  // Re-read the editor revision after every path was assembled; reject a mixed snapshot.
  await assertEditorSnapshotCurrent(store, body.session_id, committedContentRevision, {
    expectedSelectionRevision: committedSelectionRevision,
  });

  // 3. The computation runs in a compute task (only paths and scalars).
  const workerStarted = performance.now();
  let result: ModelWorkerResult;
  try {
    result = await workerPool.submit(
      usesSurfaceWorker ? "converter.model_surface" : "converter.model",
      { image_path: imagePath, lut_path: lutPath!, params: workerParams }, { signal },
    );
  } catch (error) {
    if (EXPORT_INPUT_ERRORS.some((cls) => error instanceof cls)) throw toHttpException(error, "3MF inputs");
    if (error instanceof ModelSurfaceError) {
      const detail = publicModelSurfaceErrorDetail(error);
      if (detail === null) throw withCause(toHttpException(error, "model_surface"), error);
      throw new HTTPException(422, detail);
    }
    if (error instanceof DynamicMaterialCandidateError || error instanceof DynamicMaterialSolverError) {
      handleCoreError(error, "3MF generation");
    }
    if (error instanceof CachedPreviewAnalysisError) throw previewSessionExpired(STANDARD_CACHED_ANALYSIS_INVALID_DETAIL);
    if (error instanceof NotImplementedError) throw error;
    if (isRouterHandledError(error)) throw withCause(toHttpException(error, "export"), error);
    throw error;
  }
  const workerElapsed = performance.now() - workerStarted;

  // 4. Result processing.
  let threemfPath: string | null = result.threemf_path ?? null;
  let glbPath: string | null = result.glb_path ?? null;
  const statusMsg: string = result.status_msg ?? "";
  const glbReusesPreviewPath = pathsReferToSameFile(glbPath, previewGlbPath);

  if (!threemfPath || !(await pathExists(threemfPath))) {
    if (glbPath && !glbReusesPreviewPath) {
      await removeTempPath(glbPath);
      glbPath = null;
    }
    const usesSurfaceOverlay = shouldUseModelSurfaceOverlay(sessionData);
    throw modelGenerationFailureException(statusMsg, {
      sourceIsUserUpload: !usesSurfaceOverlay && !generatedColorCardSvg,
      modelingMode: request.modeling_mode,
      sourcePath: imagePath,
      surfaceOverlay: usesSurfaceOverlay,
    });
  }

  try {
    await assertEditorSnapshotCurrent(store, body.session_id, committedContentRevision, {
      expectedSelectionRevision: committedSelectionRevision, allowMissingSession: true,
    });
  } catch (error) {
    if (error instanceof HTTPException) {
      await removeTempPath(threemfPath);
      if (glbPath && !glbReusesPreviewPath) await removeTempPath(glbPath);
    }
    throw error;
  }

  const exportWarnings = await readExportWarnings(threemfPath);

  // Register the download (not owned by the session, so it outlives it until its TTL).
  const sid = body.session_id;
  let preview3dUrl: string | null = null;
  let downloadId: string | null = null;
  let generatedGlbId: string | null = null;
  let registrationComplete = false;
  try {
    try {
      // The storage name is random, so the worker reports the name of the file.
      let downloadFilename: string | null = result.threemf_filename ?? null;
      if (body.preserve_upload_filename_for_3mf && !generatedColorCardSvg) {
        const preservedName = generatePreservedUpload3mfFilename(sessionData.source_basename ?? null);
        if (preservedName) downloadFilename = withSuffix(preservedName, pathSuffix(threemfPath));
      }
      threemfPath = await embedProjectRevision(threemfPath, projectRevision);
      downloadId = await registry.registerPath(crypto.randomUUID(), threemfPath, downloadFilename ?? undefined, {
        ttlSeconds: BATCH_DOWNLOAD_TTL_SECONDS,
      });
    } catch (error) {
      if (!isRouterHandledError(error)) throw error;
      safeLog("error", "converter_generate_download_registration_failed", {
        session_id: sid,
        artifact_role: "threemf_download",
        error_type: error.name,
        error_message: error.message,
        path: threemfPath,
      });
      throw withCause(toHttpException(error, "export"), error);
    }

    if (glbReusesPreviewPath) {
      const latestSessionData = store.get(sid);
      const latestCacheValue = latestSessionData !== null ? latestSessionData.preview_cache : null;
      if (isDict(latestCacheValue)) {
        const latestCache = isPreviewCacheArtifactRef(latestCacheValue)
          ? getPreviewCacheMetadata(latestCacheValue) : latestCacheValue;
        const currentPreview = await resolveRegisteredPreviewGlb(latestCache, sid, registry);
        if (currentPreview !== null && pathsReferToSameFile(currentPreview.path, glbPath)) preview3dUrl = currentPreview.url;
      }
      log.debug("Generated model reused the registered preview GLB", {
        event: "converter_generate_glb_reused", session_id: sid, preview_url_current: preview3dUrl !== null,
      });
    } else if (request.enable_cloisonne && glbPath && (await pathExists(glbPath))) {
      generatedGlbId = await registry.registerPath(crypto.randomUUID(), glbPath, undefined, {
        ttlSeconds: BATCH_DOWNLOAD_TTL_SECONDS,
      });
      preview3dUrl = `/api/files/${generatedGlbId}`;
    }
    registrationComplete = true;
  } finally {
    if (downloadId === null) await removeTempPath(threemfPath);
    else if (!registrationComplete) await registry.cleanupFile(downloadId).catch(() => 0);
    if (glbPath && !glbReusesPreviewPath && generatedGlbId === null) await removeTempPath(glbPath);
  }

  const apiTotal = performance.now() - apiStarted;
  // pool.submit_timed is not available: the pool's own timings are 0.
  const workerPoolTiming: Record<string, number> = {};
  const ms = (value: number) => pyRound(value, 3);
  const performanceTiming = {
    total_ms: ms(apiTotal),
    worker_ms: ms(workerElapsed),
    endpoint_to_enqueue_ms: ms(workerStarted - apiStarted),
    queue_wait_ms: ms((workerPoolTiming.queue_wait_s ?? 0.0) * 1000),
    worker_execution_ms: ms((workerPoolTiming.worker_execution_s ?? 0.0) * 1000),
    result_delivery_ms: ms((workerPoolTiming.result_delivery_s ?? 0.0) * 1000),
    endpoint_post_worker_ms: ms(Math.max(0.0, apiTotal - (workerStarted - apiStarted) - workerElapsed)),
    overhead_ms: ms(apiTotal - workerElapsed),
  };
  log.info("Generate endpoint timing", {
    event: "converter_generate_timing",
    duration_ms: performanceTiming.total_ms,
    worker_ms: performanceTiming.worker_ms,
    endpoint_to_enqueue_ms: performanceTiming.endpoint_to_enqueue_ms,
    queue_wait_ms: performanceTiming.queue_wait_ms,
    worker_execution_ms: performanceTiming.worker_execution_ms,
    result_delivery_ms: performanceTiming.result_delivery_ms,
    endpoint_post_worker_ms: performanceTiming.endpoint_post_worker_ms,
    overhead_ms: performanceTiming.overhead_ms,
  });

  if (sessionMaterialSource === "material_archive" && !sessionData.project_materials_dir) {
    await recordMaterialArchiveUsageSafe({ selectedMaterials: sessionData.selected_materials, colorMode: request.color_mode });
  }

  return GenerateResponse.create({
    status: "ok",
    message: statusMsg || "Model generated",
    download_url: `/api/files/${downloadId}`,
    preview_3d_url: preview3dUrl,
    threemf_disk_path: null,
    warnings: exportWarnings,
    // Missing timing fields get their defaults, as in PerformanceTimingResponse.
    performance_timing: performanceTiming as never,
    editor_content_revision: committedContentRevision,
    selection_revision: committedSelectionRevision,
  });
}
