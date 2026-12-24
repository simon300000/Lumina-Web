// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/preview.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// All endpoints of preview.py. Differences:
// - Publication is async (file writes); a request cancelled while it publishes waits for it and then rolls
//   the session back, as the original does. Cancelling during the compute task deletes the inputs.
// - Layer images are encoded in a compute task instead of a thread pool.
// - The preview cache memory profile log, bind_session_id and the pickle cache path are not used. Colour-card
//   previews have no artifact cache, so they are not available here.
// - A preview with a workshop form is refused (see generation_params.ts).
import { CloisonneBudgetError, CoreError, CoreValidationError, InvalidWireMapError } from "../../../core/errors";
import * as heightmapLoader from "../../../core/heightmap_loader";
import { FileNotFoundError } from "../../../engine/errors";
import { mean } from "../../../lib/np_reduce";
import { pyFloatValue, pyInt, pyRound } from "../../../lib/py_builtins";
import { loadOpenCV } from "../../../wasm/opencv";
import { HeightmapUploadResponse } from "../../schemas/responses";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../../../core/material_dynamic_errors";
import { materialOutputNames } from "../../../core/material_lut_synthesis";
import { sanitize, stripTempPrefix } from "../../../core/naming";
import type { NdArray } from "../../../core/ndarray";
import { resolveLayerHeightMm } from "../../../core/print_layers";
import { TaskCancelled } from "../../../core/task_cancellation";
import { BedManager } from "../../../config/bed_manager";
import { PrinterConfig } from "../../../config/printer_config";
import { generateEmptyBedGlb } from "../../../core/pipeline/s11_glb_preview";
import { inspectSvgLargeFormatSupport } from "../../../core/vector_large_format";
import { editorProjectPreviewParams } from "../../editor_project";
import { ImagePreprocessor } from "../../../core/image_preprocessor";
import { BrokenProcessPool } from "../../../engine/compute_client";
import {
  EOFError, KeyError, NotImplementedError, OSError, ParseError, PyTypeError, RuntimeError, ValueError,
} from "../../../engine/errors";
import { HTTPException, HttpResponse, withCause } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import { fileExists, getEngineId, readFile, readFileBytes, removeFile, writeFile } from "../../../engine/storage";
import { LUTManager, type SourceSelection } from "../../../utils/lut_manager";
import { loadNpy } from "../../../lib/npy";
import { initImageCodec, openImageAsync } from "../../../lib/pillow_open";
import { type Element, initElementTree, parse as parseElementTree } from "../../../lib/element_tree";
import { pyFloatFromString, pyRoundInt, pyStrip } from "../../../lib/py_builtins";
import { fileRegistry, sessionStore, workerPool } from "../../dependencies";
import { dynamicMaterialResultFromCache } from "../../dynamic_material_response";
import {
  editorProjectError, internalProcessingError, previewSessionExpired, resourceError, toHttpException,
} from "../../errors";
import { ensurePngTempfile } from "../../file_bridge";
import type { FileRegistry } from "../../file_registry";
import {
  type PreviewCacheRef, deepCopy, estimatePreviewCacheBytes, getPreviewCacheFieldPath, getPreviewCacheMaxBytes,
  getPreviewCacheMetadata, hydratePreviewCache, isPreviewCacheArtifactRef,
} from "../../preview_cache_artifacts";
import { meshInputDigest } from "../../preview_mesh_cache";
import { buildPreviewResponsePalette } from "../../preview_response_payload";
import { type ProjectResources, discardProjectResources, stageProjectResources } from "../../project_resources";
import { clearReplacementHistory } from "../../replacement_history";
import {
  BedSizeListResponse, ColorReplacementItem, KeychainAnchorRequest, KeychainAnchorResponse,
  VectorPreviewRendererRequest, VectorPreviewRendererResponse,
} from "../../schemas/converter";
import { LutSourceSelection } from "../../schemas/lut";
import { AutoDetectColorsResponse, CropResponse, PreviewResponse, WireMapUploadResponse } from "../../schemas/responses";
import { type SessionStore, sessionAssetLock } from "../../session_store";
import { getLogger } from "../../structured_logging";
import { scheduleVisibleRegionCachePrewarm, visibleRegionInput } from "../../visible_region_cache";
import type { PreviewWorkerParams, PreviewWorkerResult } from "../../workers/converter_workers";
import { getGlbStatus, glbStatusException, scheduleGlbBuild } from "./async_glb";
import {
  EPHEMERAL_PREVIEW_TTL_SECONDS, LUT_SOURCE_SELECTION_INVALID_DETAIL, PREVIEW_CACHE_UNAVAILABLE_DETAIL,
  handleCoreError, imageToPngBytes,
  isNonFatalGlbError, isRouterHandledError, publicPipelineValidationDetail, recomputeGradientGroupsIntoSession,
  requireSession, resolveMaterialBacking, validateDynamicMaterialSettings, validateMaterialSource,
  validateSvgHoleCompensation, validateUniqueDynamicMaterialSelection,
} from "./common";
import { rejectWorkshopForm } from "./generation_params";
import { resolveSurfacePreviewConfig } from "./model_surface";
import { ConverterSourceValidationError, validateConverterSource } from "./source_validation";
import { retireWireMap, swapWireMap } from "./wire_map_assets";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.preview");

const PREVIEW_GENERATION_FAILED_DETAIL = "Preview generation failed. Re-run preview and try again.";
export const AUTO_DETECT_COLORS_FAILED_DETAIL = "颜色分析失败，请重新上传图片，或手动设置颜色数后继续。";
export const LARGE_FORMAT_SVG_PREVIEW_CACHE_MAX_BYTES_ENV = "LUMINA_LARGE_FORMAT_SVG_PREVIEW_CACHE_MAX_BYTES";
const LAYER_IMAGES_PREVIEW_CACHE_UNAVAILABLE_DETAIL =
  "Layer image preview cache is unavailable. Re-run preview before viewing layer images.";
export const VECTOR_PARSE_CLIP_CACHE_MAX_BYTES_ENV = "LUMINA_VECTOR_PARSE_CLIP_CACHE_MAX_BYTES";
export const DEFAULT_VECTOR_PARSE_CLIP_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const PREVIEW_RESPONSE_CACHE_FIELDS = ["matched_rgb", "mask_solid", "preview_rgba", "quantized_image"];
// config.py
const SVG_PIXELS_PER_MM_DEFAULT = 10.0;
const SVG_PIXELS_PER_MM_MIN = 2.0;
const SVG_PIXELS_PER_MM_MAX = 50.0;
const MIN_DYNAMIC_LAYER_COUNT = 5;
const MAX_DYNAMIC_LAYER_COUNT = 30;

/** No environment variables in the browser: the optional limits are unset. */
const getEnv = (_name: string): string | undefined => undefined;


function getLargeFormatSvgPreviewCacheMaxBytes(): number | null {
  const raw = getEnv(LARGE_FORMAT_SVG_PREVIEW_CACHE_MAX_BYTES_ENV);
  if (raw === undefined || raw.trim() === "") return null;
  const parsed = Number.parseInt(raw, 10);
  if (!/^\s*[+-]?\d+\s*$/.test(raw)) return null;
  return parsed > 0 ? parsed : null;
}

function getVectorParseClipCacheMaxBytes(): number {
  const raw = getEnv(VECTOR_PARSE_CLIP_CACHE_MAX_BYTES_ENV);
  if (raw === undefined || raw.trim() === "") return DEFAULT_VECTOR_PARSE_CLIP_CACHE_MAX_BYTES;
  if (!/^\s*[+-]?\d+\s*$/.test(raw)) return DEFAULT_VECTOR_PARSE_CLIP_CACHE_MAX_BYTES;
  return Math.max(1, Number.parseInt(raw, 10));
}

/** config.normalize_svg_pixels_per_mm for a number that the form already parsed. */
function normalizeSvgPixelsPerMm(value: number): number {
  if (!Number.isFinite(value)) throw new ValueError("svg_pixels_per_mm must be a finite number");
  if (value < SVG_PIXELS_PER_MM_MIN || value > SVG_PIXELS_PER_MM_MAX) {
    throw new ValueError(`svg_pixels_per_mm must be between ${SVG_PIXELS_PER_MM_MIN} and ${SVG_PIXELS_PER_MM_MAX}`);
  }
  // Decimal(str(value)): the shortest repr has at most one decimal for 0.1 steps.
  const text = String(value);
  const decimals = /\.(\d+)$/.exec(text)?.[1] ?? "";
  if (decimals.length > 1 || /e/i.test(text)) throw new ValueError("svg_pixels_per_mm must use 0.1 increments");
  return value;
}

function previewCacheArtifactPaths(ref: unknown): string[] {
  if (!isPreviewCacheArtifactRef(ref)) return [];
  const paths: string[] = [];
  for (const fieldRef of Object.values(((ref as PreviewCacheRef).fields ?? {}) as Record<string, unknown>)) {
    const path = fieldRef !== null && typeof fieldRef === "object" ? (fieldRef as { path?: unknown }).path : null;
    if (typeof path !== "string" || !path || paths.includes(path)) continue;
    paths.push(path);
  }
  return paths;
}

function withOriginalPreviewCacheRefs(ref: PreviewCacheRef): PreviewCacheRef {
  const fields: Record<string, Record<string, unknown>> = {};
  for (const [name, fieldRef] of Object.entries((ref.fields ?? {}) as Record<string, Record<string, unknown>>)) {
    fields[name] = { ...fieldRef };
  }
  const updated: PreviewCacheRef = {
    schema: ref.schema,
    manifest_revision: Number(ref.manifest_revision ?? 0),
    fields,
    metadata: deepCopy(ref.metadata ?? {}),
  };
  const setDefault = (target: Record<string, unknown>, key: string, value: () => unknown) => {
    if (!Object.hasOwn(target, key)) target[key] = value();
  };
  if ("matched_rgb" in fields) {
    setDefault(fields, "original_matched_rgb", () => ({ ...fields.matched_rgb }));
    setDefault(fields, "height_identity_rgb", () => ({ ...fields.original_matched_rgb }));
  }
  if ("material_matrix" in fields) setDefault(fields, "original_material_matrix", () => ({ ...fields.material_matrix }));
  if ("quantized_image" in fields) setDefault(fields, "original_quantized_image", () => ({ ...fields.quantized_image }));
  const metadata = updated.metadata as Record<string, unknown>;
  if ("material_dynamic_layer_info" in metadata) {
    setDefault(metadata, "original_material_dynamic_layer_info", () => deepCopy(metadata.material_dynamic_layer_info));
  }
  if ("material_solver_info" in metadata) {
    setDefault(metadata, "original_material_solver_info", () => deepCopy(metadata.material_solver_info));
  }
  return updated;
}

/** os.path.splitext(name)[0] */
function splitextRoot(name: string): string {
  const match = /^(\.*[^.].*?)(\.[^.]*)?$/s.exec(name);
  return match ? match[1] : name;
}

function normalizeLargeFormatSourceBasename(sourceBasename: string | null): string {
  const base = pyStrip(String(sourceBasename ?? ""));
  if (!base) return "";
  return pyStrip(stripTempPrefix(sanitize(base)), " ._");
}

/** Resolve a stable source basename from upload metadata across path styles. */
function resolveUploadSourceBasename(filename: string | null, tempPath: string): string {
  const candidate = pyStrip(String(filename ?? ""));
  if (candidate) {
    const normalized = candidate.replaceAll("\\", "/");
    const sourceBasename = normalizeLargeFormatSourceBasename(splitextRoot(normalized.split("/").at(-1)!));
    if (sourceBasename) return sourceBasename;
  }
  const fallback = splitextRoot(tempPath.split("/").at(-1)!);
  return normalizeLargeFormatSourceBasename(fallback) || fallback;
}

function estimatePreviewLayers({
  colorLayers, materialLayerCount, materialDynamicLayerCountEnabled, materialMaxLayerCount, materialSource,
}: {
  colorLayers: number | null; materialLayerCount: number | null; materialDynamicLayerCountEnabled: boolean;
  materialMaxLayerCount: number; materialSource: string;
}): number {
  if (materialSource === "material_archive") {
    if (materialDynamicLayerCountEnabled) return Math.max(1, materialMaxLayerCount);
    if (materialLayerCount) return Math.max(1, materialLayerCount);
  }
  if (colorLayers) return Math.max(1, colorLayers);
  return 5;
}

const SIGNED_ITEMSIZE: [number, number, number][] = [[1, -128, 127], [2, -32768, 32767], [4, -(2 ** 31), 2 ** 31 - 1]];

function estimateMaterialMatrixItemsize(materialSource: string, selectedMaterialCount: number | null): number {
  let maxIndex: number;
  if (materialSource === "material_archive") {
    if (selectedMaterialCount === null) return 2;
    maxIndex = Math.max(0, selectedMaterialCount - 1);
  } else {
    maxIndex = 7;
  }
  return SIGNED_ITEMSIZE.find(([, min, max]) => -1 >= min && maxIndex <= max)?.[0] ?? 8;
}

const VECTOR_PREVIEW_CACHE_MAX_WIDTH_PX = 1600;

/** `_parse_svg_length`: the leading number of a length ("12mm" is 12); null for "%" or no number. */
function parseSvgLength(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const value = pyStrip(raw);
  if (!value || value.endsWith("%")) return null;
  // str.isdigit() (decimal digits) or one of ".+-eE", up to the first other character.
  const chars = /^[\p{Nd}.+\-eE]*/u.exec(value)![0];
  if (!chars) return null;
  try {
    return pyFloatFromString(chars);
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
}

/** `_parse_svg_aspect_ratio`: height/width from the root viewBox, else from width and height; null otherwise. */
async function parseSvgAspectRatio(svgPath: string): Promise<number | null> {
  let root: Element;
  try {
    await initElementTree();
    root = parseElementTree(await readFileBytes(svgPath));
  } catch (error) {
    if (error instanceof ParseError || error instanceof OSError) return null;
    throw error;
  }
  const viewBox = root.attrib.get("viewBox") || root.attrib.get("viewbox");
  if (viewBox) {
    // str.split(): runs of white space.
    const parts = pyStrip(viewBox.replaceAll(",", " ")).split(/\s+/).filter(Boolean);
    if (parts.length === 4) {
      let width: number;
      let height: number;
      try {
        width = pyFloatFromString(parts[2]!);
        height = pyFloatFromString(parts[3]!);
      } catch (error) {
        if (error instanceof ValueError) return null;
        throw error;
      }
      if (width > 0 && height > 0) return height / width;
    }
  }
  const width = parseSvgLength(root.attrib.get("width"));
  const height = parseSvgLength(root.attrib.get("height"));
  if (width === null || height === null || width <= 0 || height <= 0) return null;
  return height / width;
}

async function estimatePreviewTargetDimensions(
  imagePath: string,
  { targetWidthMm, modelingMode, svgPixelsPerMm }:
    { targetWidthMm: number; modelingMode: string; svgPixelsPerMm: number },
): Promise<[number, number] | null> {
  if (imagePath.toLowerCase().endsWith(".svg")) {
    const pixelsPerMm = modelingMode === "high-fidelity" ? svgPixelsPerMm : SVG_PIXELS_PER_MM_DEFAULT;
    let width = Math.max(1, Math.trunc(targetWidthMm * pixelsPerMm));
    const aspectRatio = await parseSvgAspectRatio(imagePath);
    if (aspectRatio === null) return null;
    let height = Math.max(1, Math.trunc(width * aspectRatio));
    if (modelingMode === "vector" && width > VECTOR_PREVIEW_CACHE_MAX_WIDTH_PX) {
      const ratio = VECTOR_PREVIEW_CACHE_MAX_WIDTH_PX / width;
      width = VECTOR_PREVIEW_CACHE_MAX_WIDTH_PX;
      height = Math.max(1, pyRoundInt(height * ratio));
    }
    return [width, height];
  }
  let sourceWidth: number;
  let sourceHeight: number;
  try {
    await initImageCodec();
    const image = await openImageAsync(await readFileBytes(imagePath));
    [sourceWidth, sourceHeight] = image.size;
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError) return null;
    throw error;
  }
  if (sourceWidth <= 0 || sourceHeight <= 0) return null;
  let width = modelingMode === "high-fidelity"
    ? Math.trunc(targetWidthMm * 10)
    : Math.trunc(targetWidthMm / PrinterConfig.NOZZLE_WIDTH);
  width = Math.max(1, width);
  const height = Math.max(1, Math.trunc((width * sourceHeight) / sourceWidth));
  return [width, height];
}

/** `svg_vector_requires_raster_compositing`, in a compute task for a vector SVG. */
async function svgRequiresRaster(imagePath: string, modelingMode: string): Promise<boolean> {
  if (modelingMode !== "vector" || !imagePath.toLowerCase().endsWith(".svg")) return false;
  return workerPool.submit("converter.svg_requires_raster", { imagePath, modelingMode });
}

async function enforcePreviewCacheSizeLimit(options: {
  imagePath: string; targetWidthMm: number; modelingMode: string; svgPixelsPerMm: number;
  colorLayers: number | null; materialLayerCount: number | null; materialDynamicLayerCountEnabled: boolean;
  materialMaxLayerCount: number; materialSource: string; selectedMaterialCount: number | null; maxBytes: number | null;
}): Promise<void> {
  if (options.maxBytes === null) return;
  const modelingMode = await svgRequiresRaster(options.imagePath, options.modelingMode)
    ? "high-fidelity" : options.modelingMode;
  const dimensions = await estimatePreviewTargetDimensions(options.imagePath, { ...options, modelingMode });
  if (dimensions === null) return;
  const [width, height] = dimensions;
  const layers = estimatePreviewLayers(options);
  const estimateBytes = estimatePreviewCacheBytes(width, height, layers, {
    includeOriginal: true,
    matrixItemsize: estimateMaterialMatrixItemsize(options.materialSource, options.selectedMaterialCount),
  });
  if (estimateBytes <= options.maxBytes) return;
  throw new HTTPException(422, {
    error: "preview_cache_size_limit_exceeded",
    message: "Estimated preview cache arrays exceed the configured limit.",
    estimate_bytes: estimateBytes,
    max_bytes: options.maxBytes,
    estimated_width: width,
    estimated_height: height,
    estimated_layers: layers,
  });
}

/** Best-effort cleanup for temp files created before a session exists. */
async function cleanupPreSessionTempPaths(...paths: (string | null | undefined)[]): Promise<void> {
  const seen = new Set<string>();
  for (const path of paths) {
    if (!path || seen.has(path)) continue;
    seen.add(path);
    try {
      await removeFile(path);
    } catch (error) {
      if (!(error instanceof OSError)) throw error;
      log.warning("Failed to clean pre-session temp file", {
        event: "converter_preview_temp_cleanup_failed",
        temp_path: path,
        error_type: error.name,
        error_message: error.message,
      });
    }
  }
}

/** Best-effort rollback for preview sessions that never reach the client. */
async function rollbackPreviewSessionAfterFailure({ sessionId, store, registry, extraTempPaths = [] }: {
  sessionId: string; store: SessionStore; registry: FileRegistry; extraTempPaths?: (string | null | undefined)[];
}): Promise<void> {
  for (const [target, cleanup] of [
    // Invalidate GLB ownership first: a late background result must fail its checks.
    ["session_store", () => store.close(sessionId)],
    ["file_registry", () => registry.cleanupSession(sessionId)],
  ] as const) {
    try {
      await cleanup();
    } catch (error) {
      if (!isRouterHandledError(error)) throw error;
      log.warning("Failed to roll back preview session after response assembly error", {
        event: "converter_preview_session_rollback_failed",
        session_id: sessionId,
        cleanup_target: target,
        error_type: error.name,
        error_message: error.message,
      });
    }
  }
  await cleanupPreSessionTempPaths(...extraTempPaths);
}

/** `json.loads` for the list forms, or null on a JSONDecodeError. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Normalize native DB names from form inputs (repeated fields, a JSON array or a plain string). */
export function normalizeDbNames(dbNames: string[] | string | null): string[] {
  if (dbNames === null) return [];
  if (typeof dbNames === "string") {
    const value = pyStrip(dbNames);
    if (!value) return [];
    if (value.startsWith("[") && value.endsWith("]")) {
      const parsed = parseJson(value);
      if (parsed === undefined) return [dbNames];
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
    }
    return [dbNames];
  }
  const normalized = [...dbNames];
  if (normalized.length === 1 && typeof normalized[0] === "string") {
    const value = pyStrip(normalized[0]);
    if (value.startsWith("[") && value.endsWith("]")) {
      const parsed = parseJson(value);
      if (parsed === undefined) return normalized;
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
    }
  }
  return normalized;
}

/** `str(item)` for a JSON value. */
const jsonStr = (item: unknown): string =>
  typeof item === "string" ? item : item === null ? "None" : typeof item === "boolean" ? (item ? "True" : "False")
    : typeof item === "number" ? String(item) : JSON.stringify(item);

/** Normalize the selected-materials field (repeated fields, a JSON array or comma-separated text). */
export function parseSelectedMaterials(value: string[] | string | null): string[] {
  if (value === null) return [];
  const fromJsonList = (text: string): string[] | null => {
    const parsed = parseJson(text);
    if (!Array.isArray(parsed)) return null;
    return parsed.map((item) => pyStrip(jsonStr(item))).filter((item) => item);
  };
  if (typeof value === "string") {
    const stripped = pyStrip(value);
    if (!stripped) return [];
    if (stripped.startsWith("[") && stripped.endsWith("]")) {
      const parsed = fromJsonList(stripped);
      if (parsed !== null) return parsed;
    }
    return stripped.split(",").map((s) => pyStrip(s)).filter((s) => s);
  }
  const normalized = value.filter((item) => pyStrip(item));
  if (normalized.length === 1) {
    const stripped = pyStrip(normalized[0]);
    if (stripped.startsWith("[") && stripped.endsWith("]")) {
      const parsed = fromJsonList(stripped);
      if (parsed !== null) return parsed;
    }
  }
  return normalized.map((s) => pyStrip(s)).filter((s) => s);
}

router.post("/prepare-material-catalog", {
  form: {
    selected_materials: t.list(t.str()),
    material_min_layer_count: t.int().ge(MIN_DYNAMIC_LAYER_COUNT).le(MAX_DYNAMIC_LAYER_COUNT),
    material_max_layer_count: t.int().ge(MIN_DYNAMIC_LAYER_COUNT).le(MAX_DYNAMIC_LAYER_COUNT),
    material_layer_height_mm: t.float().gt(0).finite(),
    material_backing_material_index: t.int().nullable().default(null),
    project_materials: t.file().nullable().default(null),
    material_backing_material_dir_name: t.str().nullable().default(null),
  },
}, async ({ form }) => {
  const names = parseSelectedMaterials(form.selected_materials);
  if (!names.length || form.material_min_layer_count > form.material_max_layer_count) {
    throw new HTTPException(422, "Select materials and an ordered dynamic layer range.");
  }
  validateUniqueDynamicMaterialSelection(names);
  const [backing, independent] = resolveMaterialBacking(
    names, form.material_backing_material_index, form.material_backing_material_dir_name,
  );
  const resources = await stageProjectResources(null, form.project_materials, materialOutputNames(names, independent));
  try {
    // No abort signal: upstream shields the job and waits for it when the request is cancelled, because the
    // worker may still be reading the staged material archive.
    return {
      cached: await workerPool.submit("converter.prepare_material_catalog", {
        names, backing_index: backing, layer_height_mm: form.material_layer_height_mm,
        min_layers: form.material_min_layer_count, max_layers: form.material_max_layer_count,
        materials_dir: resources ? resources.materials_dir : null, independent,
      }),
    };
  } catch (error) {
    if (error instanceof FileNotFoundError) throw new HTTPException(404, "Selected material archive was not found.");
    if (error instanceof CoreValidationError) throw toHttpException(error, "material catalog inputs");
    if (error instanceof ValueError) throw new HTTPException(422, error.message);
    if (error instanceof CoreError || error instanceof OSError || error instanceof RuntimeError) {
      handleCoreError(error, "Material catalog preparation");
    }
    throw error;
  } finally {
    await discardProjectResources(resources);
  }
});

/** Parse the workshop form of a preview. Any form is refused, because this version cannot build it. */
function rejectPreviewWorkshopForm(value: string | null): void {
  if (value === null || !pyStrip(value)) return;
  const plan = parseJson(value);
  if (plan === undefined) throw new HTTPException(422, "Invalid workshop_form_plan JSON payload.");
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
    throw new HTTPException(422, "workshop_form_plan must be a JSON object.");
  }
  rejectWorkshopForm(plan as Record<string, unknown>);
}

/** Parse preview replay replacement regions from form JSON. */
function parsePreviewReplacementRegions(value: string | null): Record<string, unknown>[] | null {
  if (value === null) return null;
  const stripped = pyStrip(value);
  if (!stripped) return null;
  const parsed = parseJson(stripped);
  if (parsed === undefined || !Array.isArray(parsed)) {
    throw new HTTPException(422, "replacement_regions must be a JSON array");
  }
  try {
    return parsed.map((item) => t.excludeNone(ColorReplacementItem.parse(item)) as Record<string, unknown>);
  } catch (error) {
    if (error instanceof t.ValidationError) throw new HTTPException(422, "replacement_regions contains invalid items");
    throw error;
  }
}

router.get("/bed-sizes", { response: BedSizeListResponse }, () => {
  const beds = BedManager.getAllBedOptions().map(([label, w, h, printerId]) => ({
    label, width_mm: w, height_mm: h, is_default: label === BedManager.DEFAULT_BED, printer_id: printerId,
  }));
  return { beds };
});

router.get("/bed-preview", { query: { bed_label: t.str().default(BedManager.DEFAULT_BED) } }, async ({ query }) => {
  const [bedW, bedH] = BedManager.getBedSize(query.bed_label);
  let glbPath: string | null = null;
  try {
    glbPath = await generateEmptyBedGlb(bedW, bedH);
  } catch (error) {
    if (isRouterHandledError(error)) handleCoreError(error, "Bed preview generation");
    throw error;
  }
  if (glbPath === null) throw internalProcessingError("bed_preview");
  let glbId: string;
  try {
    glbId = await fileRegistry.registerPath(crypto.randomUUID(), glbPath, undefined, {
      ttlSeconds: EPHEMERAL_PREVIEW_TTL_SECONDS,
    });
  } catch (error) {
    try {
      await removeFile(glbPath);
    } catch (cleanupError) {
      if (!(cleanupError instanceof OSError)) throw cleanupError;
      log.warning("Failed to clean unregistered bed preview GLB", {
        event: "converter_bed_preview_cleanup_failed",
        path: glbPath,
        error_type: cleanupError.name,
        error_message: cleanupError.message,
      });
    }
    throw error;
  }
  return { preview_3d_url: `/api/files/${glbId}` };
});

router.post("/auto-detect-colors", {
  form: { image: t.file(), target_width_mm: t.float().default(60.0) },
  response: AutoDetectColorsResponse,
}, async ({ form }) => {
  const tempPath = await ensurePngTempfile(form.image);
  let result: Awaited<ReturnType<typeof ImagePreprocessor.analyzeRecommendedColors>>;
  try {
    result = await ImagePreprocessor.analyzeRecommendedColors(tempPath, form.target_width_mm);
  } catch (error) {
    if (
      error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError ||
      error instanceof RuntimeError
    ) {
      log.warning("Auto-detect color count failed", {
        event: "converter_auto_detect_colors_failed",
        image_filename: form.image.name || "",
        target_width_mm: form.target_width_mm,
        error_type: error.name,
        error_message: error.message,
      });
      throw new HTTPException(422, AUTO_DETECT_COLORS_FAILED_DETAIL);
    }
    throw error;
  } finally {
    await removeFile(tempPath).catch((error: unknown) => {
      log.warning("Failed to clean auto-detect temp file", {
        event: "converter_auto_detect_temp_cleanup_failed",
        path: tempPath,
        error_type: (error as Error).name,
        error_message: (error as Error).message,
      });
    });
  }
  const { recommended = 48, max_safe: maxSafe = 64, unique_colors: uniqueColors = 0, complexity_score: score = 0 } =
    result;
  log.info("Auto-detected color count", {
    event: "converter_auto_detect_colors_done",
    image_filename: form.image.name || "",
    target_width_mm: form.target_width_mm,
    recommended,
    max_safe: maxSafe,
    unique_colors: uniqueColors,
    complexity_score: score,
  });
  return { recommended, max_safe: maxSafe, unique_colors: uniqueColors, complexity_score: score };
});

router.post("/crop", {
  form: {
    image: t.file(),
    x: t.int().default(0),
    y: t.int().default(0),
    width: t.int().ge(1).default(100),
    height: t.int().ge(1).default(100),
  },
  response: CropResponse,
}, async ({ form }) => {
  let tempPath: string | null = null;
  let croppedPath: string | null = null;
  let registeredResult = false;
  try {
    tempPath = await ensurePngTempfile(form.image);
    try {
      await ImagePreprocessor.getImageDimensions(tempPath);
    } catch (error) {
      if (error instanceof ValueError) throw new HTTPException(422, "Invalid image file");
      throw error;
    }
    try {
      croppedPath = await ImagePreprocessor.cropImage(tempPath, form.x, form.y, form.width, form.height);
    } catch (error) {
      if (error instanceof ValueError) throw new HTTPException(422, error.message);
      throw error;
    }
    const [w, h] = await ImagePreprocessor.getImageDimensions(croppedPath);
    let fileId: string;
    try {
      fileId = await fileRegistry.registerPath(crypto.randomUUID(), croppedPath, undefined, {
        ttlSeconds: EPHEMERAL_PREVIEW_TTL_SECONDS,
      });
    } catch (error) {
      if (
        error instanceof OSError || error instanceof RuntimeError || error instanceof PyTypeError ||
        error instanceof ValueError
      ) {
        log.error("Crop result registration failed", {
          event: "converter_crop_registration_failed", error_type: error.name, error_message: error.message,
        });
        throw withCause(toHttpException(error, "crop"), error);
      }
      throw error;
    }
    registeredResult = true;
    return { status: "ok", message: "Image cropped successfully", cropped_url: `/api/files/${fileId}`, width: w, height: h };
  } finally {
    if (registeredResult) {
      if (tempPath !== croppedPath) await cleanupPreSessionTempPaths(tempPath);
    } else {
      await cleanupPreSessionTempPaths(tempPath, croppedPath);
    }
  }
});

const optionalStr = () => t.str().nullable().default(null);
const optionalList = () => t.list(t.str()).nullable().default(null);

router.post("/preview", {
  form: {
    image: t.file(),
    project_lut: t.file().nullable().default(null),
    project_materials: t.file().nullable().default(null),
    project_editor: t.file().nullable().default(null),
    source_kind: t.str().default("legacy_single"),
    lut_name: optionalStr(),
    lut_names: optionalList(),
    material_type: optionalStr(),
    vendor: optionalStr(),
    db_names: optionalList(),
    target_width_mm: t.float().default(60.0),
    color_mode: t.str().default("4-Color (RYBW)"),
    modeling_mode: t.str().default("high-fidelity"),
    color_layers: t.int().nullable().default(null),
    layer_height_mm: t.float().nullable().default(null),
    model_enable: t.bool().default(false),
    model_only: t.bool().default(false),
    model_threshold: t.float().nullable().default(null),
    model_margin: t.float().nullable().default(null),
    quantize_colors: t.int().default(48),
    enable_cleanup: t.bool().default(true),
    svg_hole_compensation_enabled: t.bool().default(false),
    svg_hole_max_area_mm2: t.float().ge(0.0).finite().default(0.5),
    svg_hole_max_width_mm: t.float().ge(0.0).finite().default(0.1),
    enable_outline: t.bool().default(false),
    outline_width: t.float().ge(0.5).le(10.0).default(2.0),
    enable_inner_outline: t.bool().nullable().default(null),
    inner_outline_width: t.float().ge(0.5).le(10.0).finite().default(2.0),
    svg_pixels_per_mm: t.float().ge(SVG_PIXELS_PER_MM_MIN).le(SVG_PIXELS_PER_MM_MAX).default(SVG_PIXELS_PER_MM_DEFAULT),
    hue_weight: t.float().default(0.0),
    chroma_gate: t.float().default(15.0),
    use_lut_constrained: t.bool().default(false),
    auto_dynamic_range: t.bool().default(false),
    high_precision_3d_preview: t.bool().default(false),
    enable_smooth_vector_preview: t.bool().default(true),
    is_dark: t.bool().default(true),
    material_source: t.str().default("lut"),
    selected_materials: optionalList(),
    material_layer_count: t.int().nullable().default(null),
    material_dynamic_layer_count_enabled: t.bool().default(false),
    material_min_layer_count: t.int().default(5),
    material_max_layer_count: t.int().default(10),
    material_delta_e00_tolerance: t.float().default(0.5),
    material_layer_height_mm: t.float().nullable().default(null),
    material_grid_resolution: t.int().nullable().default(null),
    material_backing_material_dir_name: optionalStr(),
    material_backing_material_index: t.int().nullable().default(null),
    large_format_enabled: t.bool().default(false),
    replacement_regions: optionalStr(),
    surface_model_file_id: optionalStr(),
    surface_selection_json: optionalStr(),
    surface_footprint_json: optionalStr(),
    surface_placement_json: optionalStr(),
    surface_model_transform_json: optionalStr(),
    workshop_form_plan: optionalStr(),
  },
  response: PreviewResponse,
}, async ({ form, request }) => {
  const store = sessionStore;
  const registry = fileRegistry;
  const apiStarted = performance.now();
  const image = form.image;
  let targetWidthMm = form.target_width_mm;
  const modelingMode = form.modeling_mode;
  let tempPath: string | null = null;
  let surfaceOriginalImagePath: string | null = null;
  let surfaceConfig: Record<string, any> | null = null;
  let tempNativeBundlePath: string | null = null;
  let projectResources: ProjectResources | null = null;
  let svgLargeFormatPolicy: Record<string, unknown> | null = null;
  const materialSource = validateMaterialSource(form.material_source);
  const [
    materialDynamicLayerCountEnabled, materialMinLayerCount, materialMaxLayerCount, materialDeltaE00Tolerance,
  ] = validateDynamicMaterialSettings({
    materialSource,
    enabled: form.material_dynamic_layer_count_enabled,
    minLayerCount: form.material_min_layer_count,
    maxLayerCount: form.material_max_layer_count,
    deltaE00Tolerance: form.material_delta_e00_tolerance,
    hueWeight: form.hue_weight,
    nativeSvgVector: modelingMode === "vector" && (image.name || "").toLowerCase().endsWith(".svg"),
  });
  let svgPixelsPerMm: number;
  try {
    svgPixelsPerMm = normalizeSvgPixelsPerMm(form.svg_pixels_per_mm);
  } catch (error) {
    if (error instanceof ValueError) throw new HTTPException(422, error.message);
    throw error;
  }
  const parsedReplacementRegions = parsePreviewReplacementRegions(form.replacement_regions);
  rejectPreviewWorkshopForm(form.workshop_form_plan);

  let selectedMats: string[] | null = null;
  let materialBackingIndex = 0;
  let independentBacking: string | null = null;
  if (materialSource === "material_archive") {
    selectedMats = form.selected_materials !== null ? parseSelectedMaterials(form.selected_materials) : [];
    [materialBackingIndex, independentBacking] = resolveMaterialBacking(
      selectedMats, form.material_backing_material_index, form.material_backing_material_dir_name,
    );
    if (materialDynamicLayerCountEnabled) validateUniqueDynamicMaterialSelection(selectedMats);
  }

  let lutSelection: LutSourceSelection;
  let lutPath: string;
  let resolvedLutName: string;
  if (materialSource === "material_archive") {
    lutSelection = LutSourceSelection.parse({
      source_kind: "legacy_single", lut_name: "__material_archive__", lut_names: [], material_type: null,
      vendor: null, db_names: [],
    });
    lutPath = "__material_archive__";
    resolvedLutName = "__material_archive__";
  } else {
    try {
      lutSelection = LutSourceSelection.parse({
        source_kind: form.source_kind,
        lut_name: form.lut_name,
        lut_names: normalizeDbNames(form.lut_names),
        material_type: form.material_type,
        vendor: form.vendor,
        db_names: normalizeDbNames(form.db_names),
      });
    } catch (error) {
      if (error instanceof t.ValidationError) throw new HTTPException(422, LUT_SOURCE_SELECTION_INVALID_DETAIL);
      throw error;
    }
    try {
      const sourceKwargs: SourceSelection = {
        source_kind: lutSelection.source_kind,
        lut_name: lutSelection.lut_name,
        material_type: lutSelection.material_type,
        vendor: lutSelection.vendor,
        db_names: lutSelection.db_names,
      };
      if (lutSelection.source_kind === "legacy_multi") sourceKwargs.lut_names = lutSelection.lut_names;
      if (form.project_lut !== null) {
        lutPath = "";
        resolvedLutName = lutSelection.lut_name || "Project source";
      } else {
        [lutPath, resolvedLutName] = await LUTManager.resolveSourceSelection(sourceKwargs);
      }
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      const detail = error.message;
      throw new HTTPException(detail.startsWith("LUT not found:") ? 404 : 422, detail);
    }
  }
  // A native bundle or legacy_multi selection written to a temporary file belongs to this request.
  if (
    form.project_lut === null && (lutSelection.source_kind === "native_bundle" ||
      lutSelection.source_kind === "legacy_multi") && lutPath.startsWith(`${getEngineId()}/`)
  ) {
    tempNativeBundlePath = lutPath;
  }

  const previewSessionId = crypto.randomUUID();
  let workerCompleted = false;
  let result!: PreviewWorkerResult;
  let uploadMs = 0;
  let workerStarted = performance.now();
  let workerMs = 0;
  try {
    if (
      (form.project_lut !== null && materialSource === "material_archive") ||
      (form.project_materials !== null && materialSource !== "material_archive")
    ) {
      throw new HTTPException(422, "Project resources do not match the selected color source");
    }
    projectResources = await stageProjectResources(
      form.project_lut, form.project_materials, materialOutputNames(selectedMats, independentBacking),
    );
    if (projectResources?.lut_path) lutPath = projectResources.lut_path;
    const uploadStarted = performance.now();
    tempPath = await ensurePngTempfile(image);
    try {
      await validateConverterSource(tempPath);
    } catch (error) {
      if (error instanceof ConverterSourceValidationError) {
        log.warning("Converter source upload rejected", {
          event: "converter_source_upload_rejected",
          error_type: error.name,
          error_message: error.public_message,
          reason: error.error_code,
          status_code: error.status_code,
        });
        throw new HTTPException(error.status_code, error.detail);
      }
      if (error instanceof NotImplementedError) throw new HTTPException(501, error.message);
      throw error;
    }
    surfaceConfig = await resolveSurfacePreviewConfig({
      registry,
      modelFileId: form.surface_model_file_id,
      selectionJson: form.surface_selection_json,
      footprintJson: form.surface_footprint_json,
      placementJson: form.surface_placement_json,
      sourcePath: tempPath,
      transformJson: form.surface_model_transform_json,
      signal: request.signal,
    });
    if (surfaceConfig !== null) {
      surfaceOriginalImagePath = tempPath;
      tempPath = surfaceConfig.surface_artwork_path as string;
      targetWidthMm = pyFloatValue(surfaceConfig.target_width_mm);
    }
    if (form.project_editor !== null) {
      let editorParams: Record<string, number>;
      try {
        editorParams = await editorProjectPreviewParams(form.project_editor, {
          imagePath: tempPath, modelingMode, requiresRasterCompositing: svgRequiresRaster,
        });
      } catch (error) {
        if (error instanceof ValueError) throw withCause(editorProjectError(error), error);
        throw error;
      }
      targetWidthMm = editorParams.target_width_mm!;
      svgPixelsPerMm = editorParams.svg_pixels_per_mm ?? svgPixelsPerMm;
    }
    uploadMs = performance.now() - uploadStarted;
    const isSvgUpload = tempPath.toLowerCase().endsWith(".svg");
    validateSvgHoleCompensation({ enabled: form.svg_hole_compensation_enabled, imagePath: tempPath, modelingMode });
    const useLargeFormatSvgGuard = form.large_format_enabled && modelingMode === "vector" && isSvgUpload;
    const previewCacheMaxBytes = useLargeFormatSvgGuard
      ? getLargeFormatSvgPreviewCacheMaxBytes()
      : getPreviewCacheMaxBytes(getEnv);
    await enforcePreviewCacheSizeLimit({
      imagePath: tempPath, targetWidthMm, modelingMode, svgPixelsPerMm,
      colorLayers: form.color_layers, materialLayerCount: form.material_layer_count,
      materialDynamicLayerCountEnabled, materialMaxLayerCount, materialSource,
      selectedMaterialCount: (selectedMats ?? []).length, maxBytes: previewCacheMaxBytes,
    });
    if (modelingMode === "vector" && isSvgUpload) {
      await initElementTree();
      svgLargeFormatPolicy = {
        ...inspectSvgLargeFormatSupport(await readFileBytes(tempPath)),
        inspection_source: "preview-vector-svg",
      };
    }

    log.debug("Submitting preview worker task", {
      event: "converter_preview_submit",
      hue_weight: form.hue_weight,
      lut_name: resolvedLutName,
      source_kind: lutSelection.source_kind,
      color_mode: form.color_mode,
      replacement_count: (parsedReplacementRegions ?? []).length,
    });
    const params: PreviewWorkerParams = {
      image_path: tempPath,
      lut_path: materialSource !== "material_archive" ? lutPath : "__material_archive__",
      target_width_mm: targetWidthMm,
      color_mode: form.color_mode,
      modeling_mode: modelingMode,
      color_layers: form.color_layers,
      layer_height_mm: form.layer_height_mm,
      quantize_colors: form.quantize_colors,
      enable_cleanup: form.enable_cleanup,
      enable_outline: form.enable_outline,
      outline_width: form.outline_width,
      is_dark: form.is_dark,
      model_enable: form.model_enable,
      model_only: form.model_only,
      model_threshold: form.model_threshold,
      model_margin: form.model_margin,
      hue_weight: form.hue_weight,
      chroma_gate: form.chroma_gate,
      use_lut_constrained: form.use_lut_constrained,
      material_source: materialSource,
      selected_materials: selectedMats,
      material_layer_count: form.material_layer_count,
      material_layer_height_mm: form.material_layer_height_mm,
      material_grid_resolution: form.material_grid_resolution,
      auto_dynamic_range: form.auto_dynamic_range,
      high_precision_3d_preview: form.high_precision_3d_preview,
      svg_pixels_per_mm: svgPixelsPerMm,
      replacement_regions: parsedReplacementRegions,
      material_backing_material_index: materialBackingIndex,
      material_dynamic_layer_count_enabled: materialDynamicLayerCountEnabled,
      material_min_layer_count: materialMinLayerCount,
      material_max_layer_count: materialMaxLayerCount,
      material_delta_e00_tolerance: materialDeltaE00Tolerance,
      svg_hole_compensation_enabled: form.svg_hole_compensation_enabled,
      svg_hole_max_area_mm2: form.svg_hole_max_area_mm2,
      svg_hole_max_width_mm: form.svg_hole_max_width_mm,
      materials_dir: projectResources ? projectResources.materials_dir : null,
      material_backing_material_dir_name: independentBacking,
      enable_inner_outline: form.enable_inner_outline,
      inner_outline_width: form.inner_outline_width,
    };
    workerStarted = performance.now();
    result = await workerPool.submit("converter.preview", params, { signal: request.signal });
    workerMs = performance.now() - workerStarted;
    workerCompleted = true;
  } catch (error) {
    if (error instanceof CoreValidationError) throw toHttpException(error, "preview inputs");
    if (error instanceof DynamicMaterialCandidateError || error instanceof DynamicMaterialSolverError) {
      handleCoreError(error, "preview generation");
    }
    if (error instanceof BrokenProcessPool) throw withCause(toHttpException(error, "preview"), error);
    if (isRouterHandledError(error)) {
      const publicDetail = publicPipelineValidationDetail(error, {
        sourceIsUserUpload: surfaceConfig === null,
        modelingMode,
        sourcePath: surfaceOriginalImagePath ?? tempPath,
        surfaceOverlay: surfaceConfig !== null,
      });
      if (publicDetail !== null) {
        log.warning("Converter preview input rejected", {
          event: "converter_preview_input_rejected",
          error_type: error.name,
          error_message: publicDetail.message,
          reason: publicDetail.error,
        });
        throw new HTTPException(422, publicDetail);
      }
      log.error("Preview generation failed", {
        event: "converter_preview_worker_error",
        error_type: error.name,
        error_message: PREVIEW_GENERATION_FAILED_DETAIL,
        error,
      });
      throw withCause(toHttpException(error, "preview"), error);
    }
    throw error;
  } finally {
    if (!workerCompleted) {
      await discardProjectResources(projectResources);
      await cleanupPreSessionTempPaths(tempPath, surfaceOriginalImagePath, tempNativeBundlePath);
    }
  }

  const sourceFilename = image.name;
  // The prewarm reads the cache, so it starts only when the response can no longer be rolled back.
  let prewarmCache: Record<string, any> | null = null;

  /** Adopt worker artifacts and assemble the response. */
  const publishPreviewResult = async (): Promise<Record<string, unknown>> => {
    let sessionId: string | null = null;
    let publicationSucceeded = false;
    let workerResultPaths: string[] = [];
    let workerArtifactPaths: string[] = [];
    try {
      workerResultPaths = (
        ["preview_png_path", "raw_preview_png_path", "cache_data_path", "vector_parse_clip_cache_path",
          "gradient_region_id_map_path"] as const
      ).map((key) => result[key]).filter((path): path is string => typeof path === "string");
      workerArtifactPaths = previewCacheArtifactPaths(result.cache_artifact_ref);
      const workerPreviewPngPath = result.preview_png_path;
      const workerRawPreviewPngPath = typeof result.raw_preview_png_path === "string" ? result.raw_preview_png_path : null;
      const workerCacheDataPath = result.cache_data_path;
      const workerCacheArtifactRef = isPreviewCacheArtifactRef(result.cache_artifact_ref)
        ? result.cache_artifact_ref : null;
      let workerVectorParseClipCachePath = typeof result.vector_parse_clip_cache_path === "string"
        ? result.vector_parse_clip_cache_path : null;
      const workerResponsePalette = Array.isArray(result.response_palette) ? result.response_palette : null;
      let workerGradientGroups: Record<string, unknown>[] | null = null;
      let workerGradientRegionIdMapPath: string | null = null;
      let workerGradientRegionIdMap: NdArray | null = null;
      const candidateGroups = result.gradient_groups;
      const candidateRegionMapPath = result.gradient_region_id_map_path;
      if (Array.isArray(candidateGroups) && typeof candidateRegionMapPath === "string" &&
        (await fileExists(candidateRegionMapPath))) {
        try {
          const loaded = loadNpy(await readFileBytes(candidateRegionMapPath));
          if (loaded.dtype !== "uint32") throw new ValueError(`gradient_region_id_map must be uint32, not ${loaded.dtype}`);
          workerGradientRegionIdMap = loaded as NdArray;
          workerGradientGroups = candidateGroups;
          workerGradientRegionIdMapPath = candidateRegionMapPath;
        } catch (error) {
          if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError)) throw error;
          log.warning("Worker gradient-group artifact load failed", {
            event: "worker_gradient_groups_adopt_failed",
            error_type: error.name,
            error_message: error.message,
            path: candidateRegionMapPath,
          });
        }
      }
      if (workerPreviewPngPath === null) throw internalProcessingError("preview");

      const loadStarted = performance.now();
      let cacheData: Record<string, any>;
      if (workerCacheArtifactRef !== null) {
        const fields = new Set(PREVIEW_RESPONSE_CACHE_FIELDS);
        if (workerRawPreviewPngPath && (await fileExists(workerRawPreviewPngPath))) fields.delete("preview_rgba");
        if (workerResponsePalette !== null && workerGradientRegionIdMap !== null) {
          for (const name of ["matched_rgb", "mask_solid", "quantized_image"]) fields.delete(name);
        }
        cacheData = await hydratePreviewCache(workerCacheArtifactRef, { fields, mmapMode: "r" });
      } else {
        if (workerCacheDataPath === null) throw internalProcessingError("preview");
        throw new NotImplementedError("A preview cache without artifacts (pickle) is not used in Lumina-Web");
      }
      const loadMs = performance.now() - loadStarted;

      const statusMsg = result.status_msg;
      delete cacheData.vector_parse_clip_cache_blob;

      sessionId = store.create(previewSessionId);
      let cacheSessionValue: PreviewCacheRef | null = null;
      if (workerCacheArtifactRef !== null) {
        cacheSessionValue = withOriginalPreviewCacheRefs(workerCacheArtifactRef);
        for (const path of previewCacheArtifactPaths(cacheSessionValue)) store.registerTempFile(sessionId, path);
      }
      const vectorCacheMaxBytes = getVectorParseClipCacheMaxBytes();
      if (workerVectorParseClipCachePath && (await fileExists(workerVectorParseClipCachePath))) {
        try {
          const file = await readFile(workerVectorParseClipCachePath);
          const vectorCacheBytes = file?.size ?? 0;
          if (vectorCacheBytes <= vectorCacheMaxBytes) {
            store.registerTempFile(sessionId, workerVectorParseClipCachePath);
            if (cacheSessionValue !== null) {
              cacheSessionValue.metadata.vector_parse_clip_cache_path = workerVectorParseClipCachePath;
            }
            cacheData.vector_parse_clip_cache_path = workerVectorParseClipCachePath;
          } else {
            await cleanupPreSessionTempPaths(workerVectorParseClipCachePath);
            log.debug("Vector parse/clip cache artifact persist skipped", {
              event: "vector_parse_clip_cache_persist_skipped",
              reason: "cache_artifact_too_large",
              cache_bytes: vectorCacheBytes,
              max_bytes: vectorCacheMaxBytes,
            });
            workerVectorParseClipCachePath = null;
          }
        } catch (error) {
          if (!isRouterHandledError(error)) throw error;
          log.debug("Vector parse/clip cache artifact persist skipped", {
            event: "vector_parse_clip_cache_persist_skipped",
            error_type: error.name,
            error_message: error.message,
            max_bytes: vectorCacheMaxBytes,
          });
          await cleanupPreSessionTempPaths(workerVectorParseClipCachePath);
          workerVectorParseClipCachePath = null;
        }
      }
      if (cacheSessionValue !== null) {
        const rendererMetadata = cacheSessionValue.metadata;
        if (rendererMetadata !== null && typeof rendererMetadata === "object") {
          rendererMetadata.enable_smooth_vector_preview = Boolean(form.enable_smooth_vector_preview);
        }
      }
      store.put(sessionId, "preview_cache", cacheSessionValue);
      if (workerGradientGroups !== null && workerGradientRegionIdMap !== null) {
        store.put(sessionId, "gradient_groups", workerGradientGroups);
        store.put(sessionId, "gradient_region_id_map", workerGradientRegionIdMap);
        log.debug("Gradient groups adopted from worker", {
          event: "gradient_groups_adopted_from_worker",
          group_count: workerGradientGroups.length,
          region_id_map_shape: workerGradientRegionIdMap.shape,
        });
      } else {
        await recomputeGradientGroupsIntoSession(cacheData, sessionId, store);
      }
      store.put(sessionId, "image_path", tempPath);
      store.put(sessionId, "source_basename", resolveUploadSourceBasename(sourceFilename, tempPath!));
      if (surfaceConfig !== null) {
        store.put(sessionId, "surface_overlay_enabled", true);
        store.put(sessionId, "surface_model_file_id", surfaceConfig.surface_model_file_id);
        store.put(sessionId, "surface_model_path", surfaceConfig.surface_model_path);
        store.put(sessionId, "surface_selection", surfaceConfig.surface_selection);
        store.put(sessionId, "surface_footprint", surfaceConfig.surface_footprint);
        store.put(sessionId, "surface_placement", surfaceConfig.surface_placement);
        store.put(sessionId, "surface_model_transform", surfaceConfig.surface_model_transform);
        store.put(sessionId, "surface_artwork_path", surfaceConfig.surface_artwork_path);
        store.put(sessionId, "surface_target_width_mm", surfaceConfig.target_width_mm);
        store.put(sessionId, "surface_target_height_mm", surfaceConfig.target_height_mm);
        if (surfaceOriginalImagePath !== null) {
          store.put(sessionId, "surface_source_image_path", surfaceOriginalImagePath);
        }
      }
      store.put(sessionId, "lut_path", lutPath);
      if (projectResources !== null) {
        store.put(sessionId, "project_materials_dir", projectResources.materials_dir);
        for (const path of projectResources.root) store.registerTempFile(sessionId, path);
      }
      store.put(sessionId, "lut_name", resolvedLutName);
      store.put(sessionId, "lut_source_kind", lutSelection.source_kind);
      store.put(sessionId, "lut_names", [...lutSelection.lut_names]);
      store.put(sessionId, "lut_material_type", lutSelection.material_type);
      store.put(sessionId, "lut_vendor", lutSelection.vendor);
      store.put(sessionId, "lut_db_names", [...lutSelection.db_names]);
      store.put(sessionId, "color_mode", form.color_mode);
      store.put(sessionId, "modeling_mode", modelingMode);
      store.put(sessionId, "color_layers", form.color_layers);
      store.put(sessionId, "layer_height_mm", form.layer_height_mm);
      store.put(sessionId, "model_enable", form.model_enable);
      store.put(sessionId, "model_only", form.model_only);
      store.put(sessionId, "model_threshold", form.model_threshold);
      store.put(sessionId, "model_margin", form.model_margin);
      store.put(sessionId, "material_source", materialSource);
      store.put(sessionId, "material_dynamic_layer_count_enabled", materialDynamicLayerCountEnabled);
      store.put(sessionId, "material_min_layer_count", materialMinLayerCount);
      store.put(sessionId, "material_max_layer_count", materialMaxLayerCount);
      store.put(sessionId, "material_delta_e00_tolerance", materialDeltaE00Tolerance);
      if (materialSource === "material_archive") {
        store.put(sessionId, "material_backing_material_dir_name", independentBacking);
        store.put(sessionId, "selected_materials", selectedMats ?? []);
        store.put(sessionId, "selected_material_revisions", result.selected_material_revisions ?? []);
        store.put(sessionId, "material_layer_count", form.material_layer_count);
        store.put(sessionId, "material_layer_height_mm", form.material_layer_height_mm);
        store.put(sessionId, "material_grid_resolution", form.material_grid_resolution);
        store.put(sessionId, "material_backing_material_index", materialBackingIndex);
      }
      store.put(sessionId, "replacement_regions", parsedReplacementRegions ?? []);
      clearReplacementHistory(sessionId, store);
      store.put(sessionId, "free_color_set", new Set());
      if (svgLargeFormatPolicy !== null) store.put(sessionId, "svg_large_format_policy", svgLargeFormatPolicy);
      store.registerTempFile(sessionId, tempPath!);
      if (surfaceOriginalImagePath !== null) store.registerTempFile(sessionId, surfaceOriginalImagePath);
      if (tempNativeBundlePath !== null) store.registerTempFile(sessionId, tempNativeBundlePath);
      store.registerTempFile(sessionId, workerPreviewPngPath);
      if (workerRawPreviewPngPath !== null) store.registerTempFile(sessionId, workerRawPreviewPngPath);
      if (workerCacheDataPath !== null) store.registerTempFile(sessionId, workerCacheDataPath);
      if (workerGradientRegionIdMapPath !== null) store.registerTempFile(sessionId, workerGradientRegionIdMapPath);

      const previewId = await registry.registerPath(sessionId, workerPreviewPngPath, "preview.png");
      let previewRawUrl: string | null = null;
      if (workerRawPreviewPngPath && (await fileExists(workerRawPreviewPngPath))) {
        const rawId = await registry.registerPath(sessionId, workerRawPreviewPngPath, "preview_raw.png");
        previewRawUrl = `/api/files/${rawId}`;
      } else if (cacheData && "preview_rgba" in cacheData) {
        const rawId = await registry.registerBytes(sessionId, await imageToPngBytes(cacheData.preview_rgba), "preview_raw.png");
        previewRawUrl = `/api/files/${rawId}`;
      }

      const glbStarted = performance.now();
      const previewGlbUrl: string | null = null;
      try {
        scheduleGlbBuild(sessionId, store, registry, cacheSessionValue !== null ? cacheSessionValue : cacheData);
      } catch (error) {
        if (!isNonFatalGlbError(error)) throw error;
        log.warning("Segmented GLB scheduling failed", {
          event: "converter_segmented_glb_failed", error_type: error.name, error_message: error.message,
        });
      }
      const glbMs = performance.now() - glbStarted;

      const paletteStarted = performance.now();
      const palette = workerResponsePalette ?? buildPreviewResponsePalette(cacheData);
      let dimensions: Record<string, unknown> = {};
      if (cacheData && Object.keys(cacheData).length) {
        const targetW = cacheData.target_w ?? 0;
        const targetH = cacheData.target_h ?? 0;
        dimensions = {
          width: targetW,
          height: targetH,
          width_mm: targetWidthMm,
          height_mm: (targetWidthMm * targetH) / Math.max(1, targetW),
        };
      }
      if (previewRawUrl) dimensions.preview_raw_url = previewRawUrl;
      const paletteMs = performance.now() - paletteStarted;
      const contoursData = cacheData && "color_contours" in cacheData ? cacheData.color_contours : null;
      const dynamicResult = dynamicMaterialResultFromCache(cacheData);

      const totalMs = performance.now() - apiStarted;
      const round3 = (value: number) => Math.round(value * 1000) / 1000;
      const performanceTiming = {
        total_ms: round3(totalMs),
        upload_ms: round3(uploadMs),
        worker_ms: round3(workerMs),
        endpoint_to_enqueue_ms: round3(workerStarted - apiStarted),
        queue_wait_ms: 0.0,
        worker_execution_ms: round3(workerMs),
        result_delivery_ms: 0.0,
        endpoint_post_worker_ms: round3(Math.max(0, totalMs - (workerStarted - apiStarted) - workerMs)),
        pickle_load_ms: round3(loadMs),
        segmented_glb_ms: round3(glbMs),
        palette_ms: round3(paletteMs),
      };
      log.info("Preview endpoint timing", {
        event: "converter_preview_timing", duration_ms: performanceTiming.total_ms, ...performanceTiming,
      });
      const lutMatchInfo = cacheData.lut_match_info ?? null;
      const response = {
        session_id: sessionId,
        status: "ok",
        message: statusMsg || "Preview generated",
        preview_url: `/api/files/${previewId}`,
        preview_glb_url: previewGlbUrl,
        svg_hole_compensation_enabled: Boolean(cacheData.svg_hole_compensation_enabled ?? false),
        lut_match_mode: (lutMatchInfo || {}).match_mode ?? null,
        lut_match_info: lutMatchInfo,
        palette,
        dimensions,
        contours: contoursData,
        warnings: [...(((svgLargeFormatPolicy ?? {}) as { warnings?: string[] }).warnings ?? [])],
        performance_timing: performanceTiming,
        ...dynamicResult,
      };
      prewarmCache = cacheData;
      publicationSucceeded = true;
      return response;
    } finally {
      if (!publicationSucceeded) {
        await discardProjectResources(projectResources);
        const extraTempPaths = [
          tempPath, surfaceOriginalImagePath, tempNativeBundlePath, ...workerResultPaths, ...workerArtifactPaths,
        ];
        if (sessionId === null) await cleanupPreSessionTempPaths(...extraTempPaths);
        else await rollbackPreviewSessionAfterFailure({ sessionId, store, registry, extraTempPaths });
      }
    }
  };

  const response = await publishPreviewResult();
  // A request cancelled during publication: the session never reaches the client, so roll it back.
  if (request.signal.aborted) {
    await rollbackPreviewSessionAfterFailure({ sessionId: response.session_id as string, store, registry });
    throw new TaskCancelled();
  }
  scheduleVisibleRegionCachePrewarm(response.session_id as string, store, prewarmCache as never, {
    generation: 0,
    build: (input, generation) =>
      workerPool.submit("converter.visible_regions", { previewCache: visibleRegionInput(input), generation }),
  });
  return response;
});

/** Python `repr` stand-in for the layer cache key: equal values give equal text. */
function keyText(value: unknown): string {
  if (value instanceof Map) return `Map(${[...value].map(([k, v]) => `${keyText(k)}:${keyText(v)}`).join(",")})`;
  if (Array.isArray(value)) return `[${value.map(keyText).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}:${keyText(v)}`).join(",")}}`;
  }
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

async function computeLayerImagesCacheKey(
  materialMatrix: NdArray | null,
  previewColors: unknown,
  slots: unknown,
  materialMatrixRef: Record<string, unknown> | null,
): Promise<string> {
  let source: string;
  if (materialMatrixRef !== null) {
    source = keyText([
      materialMatrixRef.path ?? null, materialMatrixRef.shape ?? [], materialMatrixRef.dtype ?? null,
      materialMatrixRef.revision ?? null,
    ]);
  } else {
    if (materialMatrix === null) throw new ValueError("material_matrix is required for legacy layer cache keys");
    source = `${materialMatrix.shape.join(",")}|${materialMatrix.dtype}|${await meshInputDigest(materialMatrix)}`;
  }
  return keyText([source, keyText(previewColors), keyText(slots)]);
}

function requirePreviewCacheForLayerImages(sessionData: Record<string, any>): [Record<string, any>, PreviewCacheRef | null] {
  const cache = sessionData.preview_cache ?? null;
  if (cache === null) throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  if (typeof cache !== "object" || Array.isArray(cache) || cache instanceof Map) {
    throw previewSessionExpired("Invalid preview cache");
  }
  if (isPreviewCacheArtifactRef(cache)) return [getPreviewCacheMetadata(cache), cache];
  return [cache, null];
}

async function requirePreviewCacheForHeightmap(sessionData: Record<string, any>): Promise<Record<string, any>> {
  const [cache, cacheRef] = requirePreviewCacheForLayerImages(sessionData);
  if (cacheRef === null) return cache;
  try {
    const hydrated = await hydratePreviewCache(cacheRef, { fields: ["matched_rgb", "mask_solid"], mmapMode: "r" });
    return Object.assign(cache, hydrated);
  } catch (error) {
    if (isCacheLoadError(error)) {
      throw previewSessionExpired("Preview cache is unavailable. Re-run preview before uploading a heightmap.");
    }
    throw error;
  }
}

const isCacheLoadError = (error: unknown): boolean =>
  error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
  error instanceof KeyError || error instanceof EOFError;

/** `key in mapping`, `mapping[key]` for a dict with str keys (object) or with int keys (Map). */
function lookup(mapping: unknown, key: string | number): unknown {
  if (mapping instanceof Map) return mapping.has(key) ? mapping.get(key) : undefined;
  if (mapping !== null && typeof mapping === "object" && typeof key === "string" && Object.hasOwn(mapping, key)) {
    return (mapping as Record<string, unknown>)[key];
  }
  return undefined;
}

const truthy = (value: unknown): boolean =>
  value instanceof Map ? value.size > 0 : Array.isArray(value) ? value.length > 0
    : value !== null && typeof value === "object" ? Object.keys(value).length > 0 : Boolean(value);

const opticalLayerName = (index: number) => `Optical layer ${index + 1}`;

/** One image for each optical layer, from the viewing face inward. */
router.get("/layer-images/{session_id}", {}, async ({ path }) => {
  const sessionId = path.session_id;
  const store = sessionStore;
  const registry = fileRegistry;
  const sessionData = requireSession(store, sessionId);
  const [cache, cacheRef] = requirePreviewCacheForLayerImages(sessionData);
  const colorConf = cache.color_conf ?? null;
  if (colorConf === null) throw previewSessionExpired("Preview cache missing required data");
  let previewColors = cache.preview_colors ?? null;
  let slots = cache.slot_names ?? null;
  if (previewColors === null || slots === null) {
    previewColors = lookup(colorConf, "preview") ?? {};
    slots = lookup(colorConf, "slots") ?? [];
  }
  const materialMatrixRef = cacheRef !== null ? (cacheRef.fields?.material_matrix ?? null) : null;
  const inMemoryMatrix = cacheRef !== null ? null : (cache.material_matrix ?? null);
  const cacheKey = await computeLayerImagesCacheKey(inMemoryMatrix, previewColors, slots, materialMatrixRef);
  const slotNames = slots as string[];

  const cachedEntry = sessionData.layer_images_cache;
  if (cachedEntry !== null && typeof cachedEntry === "object" && cachedEntry.key === cacheKey &&
    Array.isArray(cachedEntry.layers)) {
    const layersOut: Record<string, unknown>[] = [];
    let valid = true;
    let refreshed = false;
    for (const [idx, item] of (cachedEntry.layers as Record<string, unknown>[]).entries()) {
      const name = opticalLayerName(idx);
      const cachedId = typeof item.url === "string" ? item.url.split("/").at(-1)! : null;
      const entry = cachedId ? await registry.getEntry(cachedId) : null;
      if (entry !== null && entry.session_id === sessionId && (await registry.resolve(cachedId!)) !== null) {
        layersOut.push({ layer_index: idx, name, url: item.url });
        continue;
      }
      const pngPath = item.path;
      if (typeof pngPath !== "string" || !(await fileExists(pngPath))) {
        valid = false;
        break;
      }
      const fileId = await registry.registerPath(sessionId, pngPath, `layer_${idx}.png`, { purpose: "layer_image" });
      const url = `/api/files/${fileId}`;
      if (item.url !== url) {
        item.url = url;
        refreshed = true;
      }
      layersOut.push({ layer_index: idx, name, url });
    }
    if (valid && layersOut.length) {
      if (refreshed) store.put(sessionId, "layer_images_cache", cachedEntry);
      log.debug("layer-images cache hit", { event: "converter_layer_images_cache_hit", n_layers: layersOut.length });
      return { session_id: sessionId, layers: layersOut };
    }
  }

  const colors: [number, number[]][] = [];
  if (truthy(slots) && truthy(previewColors)) {
    slotNames.forEach((slotName, matId) => {
      const byName = lookup(previewColors, slotName);
      const value = byName !== undefined ? byName : lookup(previewColors, matId);
      if (value !== undefined) colors.push([matId, [...(value as number[])].slice(0, 3)]);
    });
  }
  let built: { paths: string[]; missing: boolean };
  try {
    built = await workerPool.submit("converter.layer_images", {
      cacheRef,
      materialMatrix: inMemoryMatrix,
      maskSolid: cacheRef !== null ? null : (cache.mask_solid ?? null),
      colors,
    });
  } catch (error) {
    if (cacheRef !== null && isCacheLoadError(error)) {
      const resource = resourceError(error, "layer_images");
      if (resource !== null) throw withCause(resource, error);
      throw previewSessionExpired(LAYER_IMAGES_PREVIEW_CACHE_UNAVAILABLE_DETAIL);
    }
    throw error;
  }
  if (built.missing) throw previewSessionExpired("Preview cache missing required data");
  const layers: Record<string, unknown>[] = [];
  const cachedLayers: Record<string, unknown>[] = [];
  // The registry owns the PNG files, so the end of the session does not delete a file that is still registered.
  for (const [layerIdx, pngPath] of built.paths.entries()) {
    let fileId: string;
    try {
      fileId = await registry.registerPath(sessionId, pngPath, `layer_${layerIdx}.png`, { purpose: "layer_image" });
    } catch (error) {
      await cleanupPreSessionTempPaths(...built.paths.slice(layerIdx));
      throw error;
    }
    const url = `/api/files/${fileId}`;
    layers.push({ layer_index: layerIdx, name: opticalLayerName(layerIdx), url });
    cachedLayers.push({ url, path: pngPath });
  }
  store.put(sessionId, "layer_images_cache", { key: cacheKey, layers: cachedLayers });
  log.debug("layer-images cache miss", { event: "converter_layer_images_cache_miss", n_layers: built.paths.length });
  return { session_id: sessionId, layers };
});

router.get("/glb-status/{session_id}", {}, async ({ path }) => {
  const sessionId = path.session_id;
  const [cache, snapshot] = await sessionAssetLock(sessionId).run(async () => {
    const stored = requireSession(sessionStore, sessionId).preview_cache ?? null;
    const isCache = stored !== null && typeof stored === "object" && !Array.isArray(stored) && !(stored instanceof Map);
    return [stored, await getGlbStatus(isCache ? stored : {}, sessionId, fileRegistry)] as const;
  });
  if (snapshot.status === "error") throw glbStatusException(cache, snapshot.job_token);
  const cacheState = isPreviewCacheArtifactRef(cache) ? (cache.metadata ?? {}) : cache;
  return {
    session_id: sessionId,
    ...snapshot,
    color_contours: snapshot.status === "ready" ? (cacheState.color_contours ?? null) : null,
  };
});

router.post("/keychain-anchor", { body: KeychainAnchorRequest, response: KeychainAnchorResponse }, async ({ body }) => {
  const session = requireSession(sessionStore, body.session_id);
  const cache = session.preview_cache ?? null;
  if (cache === null || typeof cache !== "object" || Array.isArray(cache)) {
    throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  }
  const metadata = getPreviewCacheMetadata(cache);
  const isVector = metadata.modeling_mode === "vector";
  const field = isVector ? "keychain_vector_body" : "mask_solid";
  const path = getPreviewCacheFieldPath(cache, field);
  if (path === null) throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  let pixelScale = metadata.pixel_scale;
  if (!pixelScale) {
    if (!("target_width_mm" in metadata)) throw new KeyError("target_width_mm");
    if (!("target_w" in metadata)) throw new KeyError("target_w");
    pixelScale = pyFloatValue(metadata.target_width_mm) / Number(pyInt(metadata.target_w));
  }
  let vectorMmPerUnit: number | null = null;
  if (isVector) {
    if (!("keychain_vector_mm_per_unit" in metadata)) throw new KeyError("keychain_vector_mm_per_unit");
    vectorMmPerUnit = pyFloatValue(metadata.keychain_vector_mm_per_unit);
  }
  const glbRenderer = metadata.glb_renderer ?? null;
  const useRasterPreviewCenter = isVector && (
    glbRenderer === "segmented" || (glbRenderer === null && metadata.enable_smooth_vector_preview === false)
  );
  try {
    const [x, y] = await workerPool.submit("converter.keychain_anchor", {
      path,
      backingPath: getPreviewCacheFieldPath(cache, "backing_mask"),
      pixelScale: pyFloatValue(pixelScale),
      vectorMmPerUnit,
      profile: { width: body.width, length: body.length, hole: body.hole, angle: body.angle },
      preset: body.preset,
      previewMaskPath: useRasterPreviewCenter ? getPreviewCacheFieldPath(cache, "mask_solid") : null,
      useRasterPreviewCenter,
      outlineWidth: body.outline_width,
    });
    return { x, y };
  } catch (error) {
    if (error instanceof FileNotFoundError) throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
    if (error instanceof CoreValidationError) throw toHttpException(error, "Keychain attachment");
    throw error;
  }
});

router.post("/vector-preview-renderer", {
  body: VectorPreviewRendererRequest, response: VectorPreviewRendererResponse,
}, async ({ body }) => {
  const store = sessionStore;
  const sessionData = requireSession(store, body.session_id);
  const cache = sessionData.preview_cache ?? null;
  if (cache === null || typeof cache !== "object" || Array.isArray(cache)) {
    throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  }
  const metadata = getPreviewCacheMetadata(cache);
  const modelingMode = pyStrip(String(metadata.modeling_mode || "")).toLowerCase();
  if (modelingMode !== "vector") {
    throw new HTTPException(409, "The active session is not a native Vector preview.");
  }
  const requested = body.enable_smooth_vector_preview ? "vector_analytic" : "segmented";
  const jobToken = scheduleGlbBuild(body.session_id, store, fileRegistry, cache, {
    metadataUpdates: { enable_smooth_vector_preview: body.enable_smooth_vector_preview },
  });
  log.info("Vector preview renderer rebuild scheduled", {
    event: "converter_vector_preview_renderer_done",
    session_id: body.session_id,
    requested_renderer: requested,
    job_token: jobToken,
  });
  const snapshot = await sessionAssetLock(body.session_id).run(() => {
    const latestCache = store.get(body.session_id)?.preview_cache ?? null;
    return latestCache !== null && typeof latestCache === "object" && !Array.isArray(latestCache)
      ? getGlbStatus(latestCache, body.session_id, fileRegistry) : null;
  });
  if (snapshot !== null && snapshot.job_token === jobToken) return { session_id: body.session_id, ...snapshot };
  // A later edit may have superseded this job before the acknowledgement.
  return { session_id: body.session_id, job_token: jobToken, requested_renderer: requested };
});

router.post("/upload-heightmap", {
  form: { heightmap: t.file(), session_id: t.str(), max_relief_height: t.float().default(2.0) },
  response: HeightmapUploadResponse,
}, async ({ form }) => {
  const sessionId = form.session_id;
  const maxReliefHeight = form.max_relief_height;
  const sessionData = requireSession(sessionStore, sessionId);
  const cache = await requirePreviewCacheForHeightmap(sessionData);
  const tempPath = await ensurePngTempfile(form.heightmap);
  sessionStore.registerTempFile(sessionId, tempPath);

  // 4. Load and validate the heightmap.
  const result = await heightmapLoader.loadAndValidate(tempPath);
  if (!result.success) throw new HTTPException(422, result.error || "Invalid heightmap file");
  const grayscale = result.grayscale!;
  const originalSize = result.original_size!;
  const thumbnail = result.thumbnail;
  const warnings = [...result.warnings];

  // 5. Aspect ratio against the matched image.
  if (!("matched_rgb" in cache)) throw new KeyError("matched_rgb");
  const matchedRgb = cache.matched_rgb as NdArray;
  const [targetH, targetW] = matchedRgb.shape as [number, number];
  const [hmW, hmH] = originalSize;
  const arWarning = heightmapLoader.checkAspectRatio(hmW, hmH, targetW, targetH);
  if (arWarning) warnings.push(arWarning);

  // 6. Resize to the target size, 7. average height per palette colour.
  const grayscaleResized = heightmapLoader.resizeToTarget(await loadOpenCV(), grayscale, targetW, targetH);
  const baseThickness = resolveLayerHeightMm({ ...cache, ...sessionData });
  const maskSolid = (cache.mask_solid ?? null) as NdArray | null;
  const heightMatrix = heightmapLoader.mapGrayscaleToHeight(grayscaleResized.data, maxReliefHeight, baseThickness);
  const colorHeightMap: Record<string, number> = {};
  const paletteData = ("color_palette" in cache ? cache.color_palette : []) as Record<string, any>[];
  const rgb = matchedRgb.data as ArrayLike<number>;
  const pixels = targetH * targetW;
  for (const entry of paletteData) {
    const [r, g, b] = Uint8Array.from(entry.color as number[]);
    const hexKey = (entry.hex as string).replace(/^#+/, "").toLowerCase();
    const selected: number[] = [];
    for (let i = 0; i < pixels; i++) {
      if (rgb[3 * i] !== r || rgb[3 * i + 1] !== g || rgb[3 * i + 2] !== b) continue;
      if (maskSolid !== null && !maskSolid.data[i]) continue;
      selected.push(heightMatrix[i]!);
    }
    if (selected.length === 0) {
      colorHeightMap[hexKey] = baseThickness;
      continue;
    }
    const height = mean(Float32Array.from(selected)) as number;
    colorHeightMap[hexKey] = pyRound(height, 4);
  }

  // 8. Store the heightmap in the session.
  sessionStore.put(sessionId, "heightmap_grayscale", grayscaleResized);
  sessionStore.put(sessionId, "heightmap_original_size", originalSize);
  sessionStore.put(sessionId, "heightmap_max_relief_height", maxReliefHeight);
  sessionStore.put(sessionId, "heightmap_color_height_map", colorHeightMap);

  // 9. Register the thumbnail.
  let thumbnailUrl = "";
  if (thumbnail !== null) {
    const thumbBytes = await imageToPngBytes(thumbnail);
    const thumbId = await fileRegistry.registerBytes(sessionId, thumbBytes, "heightmap_thumb.png");
    thumbnailUrl = `/api/files/${thumbId}`;
  }
  return {
    status: "ok",
    message: "Heightmap uploaded and processed",
    thumbnail_url: thumbnailUrl,
    original_size: originalSize,
    color_height_map: colorHeightMap,
    warnings,
  };
});

const WIRE_MAP_MAX_BYTES = 64 * 1024 * 1024;
/** `FORMATS` of core/cloisonne_wire_map, and SVG. */
const WIRE_MAP_SUFFIXES = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".svg"]);

/** The size, or only the proportions, of the artwork of a session. */
async function wireMapTargetSize(session: Record<string, any>): Promise<[number, number]> {
  if ((session.preview_cache ?? null) !== null) {
    const [cache] = requirePreviewCacheForLayerImages(session);
    if (cache.target_w && cache.target_h) return [cache.target_w, cache.target_h];
    const rgb = (await requirePreviewCacheForHeightmap(session)).matched_rgb as NdArray | null | undefined;
    if (rgb) return [rgb.shape[1]!, rgb.shape[0]!];
  }
  const path = session.image_path as string | null | undefined;
  if (path && await fileExists(path)) {
    if (path.toLowerCase().endsWith(".svg")) {
      const ratio = await parseSvgAspectRatio(path);
      if (ratio) return [1, ratio];
    } else {
      await initImageCodec();
      return (await openImageAsync(await readFileBytes(path))).size;
    }
  }
  throw previewSessionExpired("请先预览主图。 / Preview the artwork before uploading a wire map.");
}

/** The extension of an uploaded wire map. The name must be a plain file name of an accepted type. */
function wireMapSuffix({ name, type }: File): string {
  const dot = name.lastIndexOf(".");
  // pathlib: neither ".svg" nor "map." has an extension.
  let suffix = dot > 0 && dot < name.length - 1 ? name.slice(dot).toLowerCase() : "";
  if (!suffix && type === "image/svg+xml") suffix = ".svg";
  if (!name || name === "." || /[/\\\0]/.test(name) || !WIRE_MAP_SUFFIXES.has(suffix)) {
    throw toHttpException(new InvalidWireMapError(), "upload_wire_map");
  }
  return suffix;
}

router.post("/upload-cloisonne-wire-map", {
  form: { wire_map: t.file(), session_id: t.str() }, response: WireMapUploadResponse,
}, async ({ form, request }) => {
  const { wire_map: upload, session_id: sessionId } = form;
  const [targetW, targetH] = await wireMapTargetSize(requireSession(sessionStore, sessionId));
  const suffix = wireMapSuffix(upload);
  let ownedPath: string | null = null;
  try {
    if (upload.size > WIRE_MAP_MAX_BYTES) throw new CloisonneBudgetError("Reduce the wire map file to 64 MiB or less.");
    const path = await writeFile(upload, suffix);
    ownedPath = path;
    const { png, size } = await workerPool.submit(
      "converter.wire_map_thumbnail", { path, suffix }, { signal: request.signal },
    );
    const kind = suffix === ".svg" ? "svg" as const : "raster" as const;
    const url = await sessionAssetLock(sessionId).run(async () => {
      const thumbnailId = await fileRegistry.registerBytes(sessionId, png, "wire_map_thumb.png");
      const thumbnailUrl = `/api/files/${thumbnailId}`;
      let retired;
      try {
        retired = swapWireMap(sessionStore, sessionId, {
          cloisonne_wire_map_path: path, cloisonne_wire_map_kind: kind, cloisonne_wire_map_size: size,
          cloisonne_wire_map_filename: upload.name, cloisonne_wire_map_thumbnail_url: thumbnailUrl,
        });
      } catch (error) {
        await fileRegistry.cleanupFile(thumbnailId);
        throw error;
      }
      ownedPath = null;
      await retireWireMap(sessionStore, fileRegistry, sessionId, retired);
      return thumbnailUrl;
    });
    const warnings = heightmapLoader.checkAspectRatio(size[0], size[1], targetW, targetH, { maxDeviation: 0.05 })
      ? ["掐丝图与主图比例相差超过 5%，生成时会拉伸对齐。 / " +
        "Aspect ratios differ by more than 5%. The wire map will stretch to fit the artwork."] : [];
    return { thumbnail_url: url, original_size: size, kind, warnings };
  } catch (error) {
    if (error instanceof CoreError) throw toHttpException(error, "upload_wire_map");
    throw error;
  } finally {
    if (ownedPath !== null) await removeFile(ownedPath);
  }
});

router.delete("/cloisonne-wire-map/{session_id}", {}, async ({ path: { session_id: sessionId } }) => {
  await sessionAssetLock(sessionId).run(async () => {
    requireSession(sessionStore, sessionId);
    await retireWireMap(sessionStore, fileRegistry, sessionId, swapWireMap(sessionStore, sessionId, {}));
  });
  return new HttpResponse(null, { status: 204 });
});
