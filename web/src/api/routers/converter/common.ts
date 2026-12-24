// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/common.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Differences: `bind_session_id` has no contextvar here, so `requireSession` does not bind; pickle is not
// used, so `UnpicklingError` is not one of the handled errors; `_require_preview_cache` and the colour
// lookup and `load_session_lut_runtime` are async because files and OpenCV are.
import { inferMaterialArchiveBaseChannelIdx, materialOutputNames } from "../../../core/material_lut_synthesis";
import { CoreValidationError } from "../../../core/errors";
import type { NdArray } from "../../../core/ndarray";
import { resolveLayerHeightMm } from "../../../core/print_layers";
import { validateSvgCompensationScope } from "../../../core/svg_hole_compensation";
import { lutPathExists } from "../../lut_path";
import {
  KeyError, NotImplementedError, OSError, PyTypeError, RuntimeError, ValueError, EOFError,
} from "../../../engine/errors";
import { HTTPException } from "../../../engine/http";
import { modelCopy } from "../../../engine/schema";
import { initImageCodec } from "../../../lib/pillow_open";
import { Image } from "../../../lib/pillow_image";
import { encodePng } from "../../../lib/pillow_png";
import { pyCasefold, pyFloatValue, pyInt, pyStr, pyStrip } from "../../../lib/py_builtins";
import type { ImageArray } from "../../../lib/types";
import type { KDTree } from "../../../lib/kdtree";
import { COLOR_RGB2LAB, Cv2Error, loadOpenCV } from "../../../wasm/opencv";
import { type LoadedLutData, loadLut } from "../../../core/pipeline/processing_ops/lut_loader";
import { normalizeDynamicMaterialSettings } from "../../dynamic_material_settings";
import { previewSessionExpired, resourceError, toHttpException } from "../../errors";
import { computeGradientGroupPayload } from "../../gradient_group_payload";
import { hydratePreviewCache, isPreviewCacheArtifactRef } from "../../preview_cache_artifacts";
import type { ConvertGenerateRequest } from "../../schemas/converter";
import type { SessionData, SessionStore } from "../../session_store";
import { getLogger } from "../../structured_logging";
import {
  SOURCE_SVG_NO_RENDERABLE_GEOMETRY_DETAIL,
  SOURCE_SVG_NO_RENDERABLE_GEOMETRY_ERROR,
} from "./source_validation";

export { RECIPE_OVERRIDE_APPLIED_MASKS_KEY } from "../../selection_state";

export const EPHEMERAL_PREVIEW_TTL_SECONDS = 600;
export const BATCH_DOWNLOAD_TTL_SECONDS = 3600;
export const VECTOR_NATIVE_REQUIRES_SVG_ERROR = "vector_native_requires_svg";
/** core/pipeline/_input_validation_common.VECTOR_NATIVE_REQUIRES_SVG_DETAIL */
export const VECTOR_NATIVE_REQUIRES_SVG_DETAIL =
  "⚠️ Vector Native mode requires SVG files!\n\n" +
  "Your file is not an SVG. Please either:\n" +
  "• Upload an SVG file, or\n" +
  "• Switch to 'High-Fidelity' or 'Pixel Art' mode";

// core/model_surface/validation.py and types.py
export const MODEL_SURFACE_MESH_NOT_WATERTIGHT = "model_surface_mesh_not_watertight";
export const MODEL_SURFACE_MESH_NOT_VOLUME = "model_surface_mesh_not_volume";
export const MODEL_SURFACE_EMPTY_GEOMETRY = "model_surface_empty_geometry";
export const MODEL_SURFACE_INVALID_FILE = "model_surface_invalid_file";
export const MODEL_SURFACE_THICKNESS_UNKNOWN = "model_surface_thickness_unknown";
export const MODEL_SURFACE_INSUFFICIENT_THICKNESS = "model_surface_insufficient_thickness";
export const MODEL_SURFACE_BOOLEAN_FAILED = "model_surface_boolean_failed";
export const MODEL_SURFACE_ARTWORK_NO_OVERLAP = "model_surface_artwork_no_overlap";
export const MODEL_SURFACE_NO_PLANAR_REGION = "model_surface_no_planar_region";
export const MODEL_SURFACE_AREA_TOO_SMALL = "model_surface_area_too_small";
export const MODEL_SURFACE_INVALID_FACE_INDEX = "model_surface_invalid_face_index";
export const MODEL_SURFACE_MULTI_ISLAND_UNSUPPORTED = "model_surface_multi_island_unsupported";
export const MODEL_SURFACE_CONCAVITY_UNSUPPORTED = "model_surface_concavity_unsupported";
export const MODEL_SURFACE_SELECTION_TOO_COMPLEX = "model_surface_selection_too_complex";

export const MODEL_SURFACE_PUBLIC_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  [MODEL_SURFACE_EMPTY_GEOMETRY]:
    "The model file does not contain triangle geometry. Export a non-empty STL or OBJ and upload it again.",
  [MODEL_SURFACE_INVALID_FILE]:
    "The model file could not be read. Check that it is a valid STL or OBJ and upload it again.",
  [MODEL_SURFACE_MESH_NOT_WATERTIGHT]:
    "The model is not a closed solid and cannot be cut safely. Repair the mesh and upload it again.",
  [MODEL_SURFACE_MESH_NOT_VOLUME]:
    "The model has invalid solid orientation. Repair its normals and upload it again.",
  [MODEL_SURFACE_THICKNESS_UNKNOWN]:
    "The selected surface thickness could not be determined. Choose another surface or repair the model.",
  [MODEL_SURFACE_INSUFFICIENT_THICKNESS]:
    "The selected surface is too thin for the current colour stack. " +
    "Use fewer layers, a smaller layer height, or a thicker surface.",
  [MODEL_SURFACE_BOOLEAN_FAILED]:
    "Model-surface pocket calculation failed. Submit a bug report with the model and artwork attached.",
  [MODEL_SURFACE_ARTWORK_NO_OVERLAP]:
    "The artwork does not cover the selected model surface. Move it onto the surface and preview again.",
  [MODEL_SURFACE_NO_PLANAR_REGION]:
    "No flat or gently curved patch could be formed at this click point. " +
    "Try increasing the angle/flatness tolerance or clicking an adjacent flatter face.",
  [MODEL_SURFACE_AREA_TOO_SMALL]:
    "The selected patch is too small for surface overlay. Increase the tolerance or select a larger face.",
  [MODEL_SURFACE_INVALID_FACE_INDEX]:
    "The clicked face index is out of range for this model. Reload the model and click a visible surface again.",
  [MODEL_SURFACE_MULTI_ISLAND_UNSUPPORTED]:
    "Disconnected multi-island surface selection is not supported in single-surface mode. " +
    "Select one connected surface at a time.",
  [MODEL_SURFACE_CONCAVITY_UNSUPPORTED]:
    "The selected surface is too concave for the pattern to embed securely without floating. " +
    "Reduce the angle/flatness tolerance or select a flatter surface.",
  [MODEL_SURFACE_SELECTION_TOO_COMPLEX]:
    "The selected surface or model exceeds the processing complexity budget. " +
    "Reduce the selection area, tighten the tolerance, or simplify the mesh.",
};
export const PREVIEW_CACHE_UNAVAILABLE_DETAIL = "Preview data is unavailable. Re-run preview and try again.";
export const PREVIEW_CACHE_INVALID_DETAIL = "Preview data is unavailable. Re-run preview before trying again.";
export const SOURCE_IMAGE_UNAVAILABLE_DETAIL =
  "Source image is unavailable. Re-upload the image, run preview, and try again.";
export const LUT_DATA_UNAVAILABLE_DETAIL =
  "Color lookup data is unavailable. Re-select the LUT or materials, run preview, and try again.";
export const LUT_SOURCE_SELECTION_INVALID_DETAIL =
  "Choose a valid LUT or complete native material source, then try again.";
export const PREVIEW_COLOR_PALETTE_UNAVAILABLE_DETAIL =
  "Preview color palette is unavailable. Re-run preview and try again.";
export const REGION_SELECTION_REQUIRED_DETAIL =
  "No replacement region is selected. Select a region or choose a gradient group, then try again.";
export const GRADIENT_REGION_METADATA_UNAVAILABLE_DETAIL =
  "Gradient region data is unavailable: gradient_region_id_map is missing. Re-run preview and try again.";
export const GRADIENT_REGION_METADATA_STALE_DETAIL =
  "Gradient region data no longer matches the preview. Re-run preview and try again.";
export const MATCHED_COLORS_UNAVAILABLE_DETAIL = "Preview matched colors are unavailable. Re-run preview and try again.";
export const MATERIAL_SOLVER_CACHE_UNAVAILABLE_DETAIL =
  "Material solver data is unavailable. Re-run preview and try again.";

const log = getLogger("api.routers.converter.common");

/** Generate from the raster preview when the vector preview of an SVG had to be composited as pixels. */
export function applySvgPreviewRasterMode<
  T extends Pick<ConvertGenerateRequest, "modeling_mode" | "svg_hole_compensation_enabled">,
>(request: T, session: SessionData, cache: Record<string, any>): T {
  if (
    request.modeling_mode === "vector" && session.modeling_mode === "vector" &&
    cache.modeling_mode === "high-fidelity" &&
    pyStr(session.image_path ?? "").toLowerCase().endsWith(".svg")
  ) {
    return modelCopy(request, { modeling_mode: "high-fidelity", svg_hole_compensation_enabled: false } as Partial<T>);
  }
  return request;
}

/** Map unsupported SVG compensation scope to an actionable request error. */
export function validateSvgHoleCompensation(
  { enabled, imagePath, modelingMode }: { enabled: unknown; imagePath: string; modelingMode: unknown },
): void {
  try {
    validateSvgCompensationScope({ enabled: Boolean(enabled), imagePath, modelingMode });
  } catch (error) {
    if (error instanceof CoreValidationError) throw toHttpException(error, "SVG hole compensation");
    if (error instanceof ValueError) throw new HTTPException(422, error.message);
    throw error;
  }
}

const VALID_MATERIAL_SOURCES = new Set(["lut", "material_archive"]);
const RELIEF_HEIGHT_EPSILON_MM = 1e-9;
const DYNAMIC_MATERIAL_SETTING_FIELDS = [
  "material_dynamic_layer_count_enabled",
  "material_min_layer_count",
  "material_max_layer_count",
  "material_delta_e00_tolerance",
] as const;

/** `except ROUTER_HANDLED_ERRORS` (pickle is not used here, so UnpicklingError cannot occur). */
export function isRouterHandledError(error: unknown): error is Error {
  return (
    error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError ||
    error instanceof OSError || error instanceof RuntimeError || error instanceof Cv2Error
  );
}

/** `except NON_FATAL_GLB_ERRORS` */
export function isNonFatalGlbError(error: unknown): error is Error {
  return (
    error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError ||
    error instanceof RuntimeError || error instanceof Cv2Error
  );
}

/** str.splitlines() boundaries */
const LINE_BREAKS = new RegExp("\\r\\n|[\\n\\r\\v\\f\\x1c\\x1d\\x1e\\x85\\u2028\\u2029]", "u");

const SVG_NO_GEOMETRY_STATUS_LINES = new Set([
  "[VECTOR_PREVIEW] No valid shapes found in SVG",
  "[VECTOR_PREVIEW] No valid filled shapes found in SVG.",
  "Vector processing failed: No valid shapes found in SVG",
  "Vector processing failed: No valid filled shapes found in SVG.",
]);
const VECTOR_NATIVE_REQUIRES_SVG_STATUS_LINES = new Set(["⚠️ Vector Native mode requires SVG files!"]);

/** `str(status_msg or "")`: an exception is its message. */
function statusText(statusMsg: unknown): string {
  if (statusMsg instanceof Error) return statusMsg.message;
  return statusMsg ? pyStr(statusMsg) : "";
}

/** Return a public detail for known pipeline validation failures. */
export function publicPipelineValidationDetail(
  statusMsg: unknown,
  {
    sourceIsUserUpload = false,
    modelingMode = null,
    sourcePath = null,
    surfaceOverlay = false,
  }: { sourceIsUserUpload?: boolean; modelingMode?: unknown; sourcePath?: unknown; surfaceOverlay?: boolean } = {},
): { error: string; message: string } | null {
  const rawStatus = pyStrip(statusText(statusMsg));
  const firstLine = rawStatus.split(LINE_BREAKS)
    .map((line) => pyStrip(line)).find((line) => line) ?? "";
  if (
    firstLine ===
    "[ERROR] 3MF export failed: PrusaSlicer 3: selected materials exceed " +
      "this hardware's native material slots; select an MMU/multi-tool configuration"
  ) {
    return {
      error: "export_material_capacity_exceeded",
      message: "The selected Prusa device has too few material slots. " +
        "Select an MMU or multi-tool configuration with enough slots, or reduce the palette.",
    };
  }
  if (
    firstLine ===
    "[ERROR] 3MF export failed: PrusaSlicer 3: material type differs from native " +
      "preset; provide a config exported with that material"
  ) {
    return {
      error: "export_native_material_mismatch",
      message: "The selected Prusa preset uses a different material. " +
        "Import a PrusaSlicer project with the required native material settings.",
    };
  }
  const normalizedMode = pyStrip(statusText(modelingMode)).toLowerCase();
  const normalizedSource = pyStrip(statusText(sourcePath)).toLowerCase();
  if (
    sourceIsUserUpload && !surfaceOverlay && normalizedMode === "vector" && normalizedSource &&
    !normalizedSource.endsWith(".svg") && VECTOR_NATIVE_REQUIRES_SVG_STATUS_LINES.has(firstLine)
  ) {
    return { error: VECTOR_NATIVE_REQUIRES_SVG_ERROR, message: VECTOR_NATIVE_REQUIRES_SVG_DETAIL };
  }
  if (
    sourceIsUserUpload && !surfaceOverlay && normalizedMode === "vector" &&
    normalizedSource.endsWith(".svg") && SVG_NO_GEOMETRY_STATUS_LINES.has(firstLine)
  ) {
    return { error: SOURCE_SVG_NO_RENDERABLE_GEOMETRY_ERROR, message: SOURCE_SVG_NO_RENDERABLE_GEOMETRY_DETAIL };
  }
  return null;
}

/** Return a public detail for an allowlisted model-surface error. */
export function publicModelSurfaceErrorDetail(error: unknown): { error: string; message: string } | null {
  const text = statusText(error);
  const index = text.indexOf(":");
  const code = pyStrip(index < 0 ? text : text.slice(0, index));
  const message = Object.hasOwn(MODEL_SURFACE_PUBLIC_ERROR_MESSAGES, code) ? MODEL_SURFACE_PUBLIC_ERROR_MESSAGES[code] : undefined;
  if (message === undefined) return null;
  return { error: code, message };
}

const INT_BOUNDS: [string, bigint, bigint][] = [
  ["int8", -(2n ** 7n), 2n ** 7n - 1n],
  ["int16", -(2n ** 15n), 2n ** 15n - 1n],
  ["int32", -(2n ** 31n), 2n ** 31n - 1n],
  ["int64", -(2n ** 63n), 2n ** 63n - 1n],
];

/** `_material_matrix_dtype_for_bounds`: the smallest signed dtype that holds the range. */
export function materialMatrixDtypeForBounds(minValue: bigint, maxValue: bigint): string {
  for (const [dtype, min, max] of INT_BOUNDS) {
    if (minValue >= min && maxValue <= max) return dtype;
  }
  return "int64";
}

function arrayValues(array: NdArray): Iterable<number | bigint> {
  return array.data as Iterable<number | bigint>;
}

/** `_integer_value_bounds` for a NumPy array, a number or a (nested) list of numbers. */
function integerValueBounds(value: unknown): [bigint, bigint] | null {
  if (value === null || value === undefined) return null;
  let items: Iterable<unknown>;
  let integral = false;
  if (value !== null && typeof value === "object" && "dtype" in value && "data" in value) {
    const array = value as NdArray;
    items = arrayValues(array);
    integral = /^u?int/.test(array.dtype) || array.dtype === "bool";
  } else if (Array.isArray(value)) {
    items = (value as unknown[]).flat(Infinity);
  } else {
    items = [value];
  }
  let min: bigint | null = null;
  let max: bigint | null = null;
  for (const item of items) {
    let number: bigint;
    if (typeof item === "bigint") number = item;
    else if (typeof item === "boolean") number = item ? 1n : 0n;
    else if (typeof item === "number") {
      // astype(np.int64) of NaN/inf gives an undefined value in NumPy; treat it as unusable here.
      if (!Number.isFinite(item)) return null;
      number = BigInt(integral ? item : Math.trunc(item));
    } else return null;
    if (min === null || number < min) min = number;
    if (max === null || number > max) max = number;
  }
  return min === null || max === null ? null : [min, max];
}

const DTYPE_SIZES: Record<string, number> = { int8: 1, int16: 2, int32: 4, int64: 8 };

/** Return a signed matrix dtype wide enough for pending material ids (a copy only when it changes). */
export function ensureMaterialMatrixSignedCapacity(materialMatrix: NdArray, ...candidateValues: unknown[]): NdArray {
  let [minValue, maxValue] = integerValueBounds(materialMatrix) ?? [0n, 0n];
  for (const value of candidateValues) {
    const bounds = integerValueBounds(value);
    if (bounds === null) continue;
    if (bounds[0] < minValue) minValue = bounds[0];
    if (bounds[1] > maxValue) maxValue = bounds[1];
  }
  const target = materialMatrixDtypeForBounds(minValue, maxValue);
  const signed = materialMatrix.dtype in DTYPE_SIZES;
  if (signed && materialMatrix.dtype === target) return materialMatrix;
  if (signed && DTYPE_SIZES[materialMatrix.dtype] > DTYPE_SIZES[target]) return materialMatrix;
  const Target = { int8: Int8Array, int16: Int16Array, int32: Int32Array, int64: BigInt64Array }[target]!;
  const data = target === "int64"
    ? BigInt64Array.from(arrayValues(materialMatrix), (v) => BigInt(v))
    : (Target as Int32ArrayConstructor).from(arrayValues(materialMatrix), (v) => Number(v));
  return { dtype: target, shape: [...materialMatrix.shape], data } as NdArray;
}

/** `int(value)` that returns null where Python raises TypeError or ValueError. */
function tryInt(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  try {
    return pyInt(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
}

/** Validate converter color-source selector from API form inputs. */
export function validateMaterialSource(materialSource: string): string {
  if (!VALID_MATERIAL_SOURCES.has(materialSource)) {
    const expected = [...VALID_MATERIAL_SOURCES].sort().join(", ");
    throw new HTTPException(422, `Invalid material_source: ${materialSource}. Expected one of: ${expected}.`);
  }
  return materialSource;
}

/** Validate dynamic material settings and map failures to HTTP 422. */
export function validateDynamicMaterialSettings(settings: {
  materialSource: string;
  enabled: unknown;
  minLayerCount: unknown;
  maxLayerCount: unknown;
  deltaE00Tolerance: unknown;
  hueWeight: unknown;
  nativeSvgVector?: boolean;
}): [boolean, number, number, number] {
  try {
    return normalizeDynamicMaterialSettings({
      material_source: settings.materialSource,
      enabled: settings.enabled,
      min_layer_count: settings.minLayerCount,
      max_layer_count: settings.maxLayerCount,
      delta_e00_tolerance: settings.deltaE00Tolerance,
      hue_weight: settings.hueWeight,
      native_svg_vector: settings.nativeSvgVector ?? false,
    });
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) throw new HTTPException(422, error.message);
    throw error;
  }
}

/**
 * Resolve canonical preview-session dynamic settings for generation. `fieldsSet` is the request's
 * `model_fields_set`.
 */
export function resolveSessionDynamicMaterialSettings({
  sessionData, request, fieldsSet, materialSource, nativeSvgVector = false,
}: {
  sessionData: SessionData;
  request: Record<string, unknown>;
  fieldsSet: ReadonlySet<string>;
  materialSource: string;
  nativeSvgVector?: boolean;
}): [boolean, number, number, number] {
  const get = (key: string, fallback: unknown) => (Object.hasOwn(sessionData, key) ? sessionData[key] : fallback);
  const sessionValues: Record<string, unknown> = {
    material_dynamic_layer_count_enabled: Boolean(get("material_dynamic_layer_count_enabled", false)),
    material_min_layer_count: get("material_min_layer_count", 5),
    material_max_layer_count: get("material_max_layer_count", 10),
    material_delta_e00_tolerance: get("material_delta_e00_tolerance", 0.5),
  };
  const mismatches: string[] = [];
  for (const fieldName of DYNAMIC_MATERIAL_SETTING_FIELDS) {
    if (!fieldsSet.has(fieldName)) continue;
    const requestValue = request[fieldName];
    const sessionValue = sessionValues[fieldName];
    let matches: boolean;
    if (fieldName === "material_delta_e00_tolerance") {
      try {
        matches = Math.abs(pyFloatValue(requestValue) - pyFloatValue(sessionValue)) <= 1e-12;
      } catch (error) {
        if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
        matches = false;
      }
    } else {
      matches = requestValue === sessionValue;
    }
    if (!matches) mismatches.push(fieldName);
  }
  if (
    materialSource === "material_archive" && sessionValues.material_dynamic_layer_count_enabled &&
    fieldsSet.has("material_backing_material_index")
  ) {
    const selectedMaterials = materialOutputNames(
      sessionData.selected_materials, sessionData.material_backing_material_dir_name,
    );
    const sessionBackingIndex = resolveMaterialBackingIndex(
      selectedMaterials, sessionData.material_backing_material_index ?? null,
    );
    const requestedBackingIndex = resolveMaterialBackingIndex(
      selectedMaterials, request.material_backing_material_index ?? null,
    );
    if (requestedBackingIndex !== sessionBackingIndex) mismatches.push("material_backing_material_index");
  }
  if (mismatches.length) {
    throw new HTTPException(409, {
      code: "dynamic_material_preview_mismatch",
      action: "rerun_preview",
      recoverable: true,
      message: "Dynamic material settings differ from the preview. Re-run preview before generating.",
      fields: mismatches,
    });
  }
  return validateDynamicMaterialSettings({
    materialSource,
    enabled: sessionValues.material_dynamic_layer_count_enabled,
    minLayerCount: sessionValues.material_min_layer_count,
    maxLayerCount: sessionValues.material_max_layer_count,
    deltaE00Tolerance: sessionValues.material_delta_e00_tolerance,
    hueWeight: request.hue_weight ?? 0.0,
    nativeSvgVector,
  });
}

function materialMatrixDepthFromShape(shape: unknown): number | null {
  if (shape === null || shape === undefined || !Array.isArray(shape) || shape.length < 3) return null;
  const depth = tryInt(shape[2]);
  return depth !== null && depth > 0n ? Number(depth) : null;
}

function materialMatrixDepthFromValue(materialMatrix: unknown): number | null {
  if (materialMatrix === null || typeof materialMatrix !== "object") return null;
  return materialMatrixDepthFromShape((materialMatrix as { shape?: unknown }).shape ?? null);
}

function cacheMaterialMatrixDepth(cache: Record<string, any> | null | undefined): number | null {
  if (!cache || Object.keys(cache).length === 0) return null;
  const depth = materialMatrixDepthFromValue(cache.material_matrix);
  if (depth !== null) return depth;
  const fields = cache.fields;
  if (fields !== null && typeof fields === "object" && !Array.isArray(fields)) {
    const ref = fields.material_matrix;
    if (ref !== null && typeof ref === "object" && !Array.isArray(ref)) return materialMatrixDepthFromShape(ref.shape);
  }
  return null;
}

function positiveInt(value: unknown): number | null {
  const count = tryInt(value);
  return count !== null && count > 0n ? Number(count) : null;
}

function recipeOverrideLayerCount(recipeOverrides: unknown[] | null | undefined): number | null {
  if (!recipeOverrides || recipeOverrides.length === 0) return null;
  const counts: number[] = [];
  for (const item of recipeOverrides) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const recipe = (item as Record<string, unknown>).recipe;
    if (typeof recipe === "string" || Array.isArray(recipe)) {
      const count = [...recipe].length;
      if (count > 0) counts.push(count);
    } else if (recipe !== null && typeof recipe === "object") {
      const count = recipe instanceof Map || recipe instanceof Set ? recipe.size : Object.keys(recipe).length;
      if (count > 0) counts.push(count);
    }
  }
  return counts.length ? Math.max(...counts) : null;
}

export interface OpticalLayerInputs {
  sessionData?: SessionData | null;
  cache?: Record<string, any> | null;
  cacheRef?: Record<string, any> | null;
  materialLayerCount?: unknown;
  requestedColorLayers?: unknown;
  recipeOverrides?: unknown[] | null;
}

export function resolveMaterialArchiveOpticalLayerCount({
  sessionData = null, cache = null, cacheRef = null, materialLayerCount = null,
  requestedColorLayers = null, recipeOverrides = null,
}: OpticalLayerInputs): number | null {
  if (sessionData && Object.keys(sessionData).length && Boolean(sessionData.material_dynamic_layer_count_enabled ?? false)) {
    const dynamicMaximum = positiveInt(
      Object.hasOwn(sessionData, "material_max_layer_count") ? sessionData.material_max_layer_count : 10,
    );
    // Ignore the dormant fixed-layer setting but retain any longer custom recipe.
    return Math.max(dynamicMaximum || 10, recipeOverrideLayerCount(recipeOverrides) || 0);
  }
  const candidates: number[] = [];
  const cacheRefDepth = cacheMaterialMatrixDepth(cacheRef);
  if (cacheRefDepth !== null) candidates.push(cacheRefDepth);
  const cacheDepth = cacheMaterialMatrixDepth(cache);
  if (cacheDepth !== null) candidates.push(cacheDepth);
  let rawCount = materialLayerCount;
  if ((rawCount === null || rawCount === undefined) && sessionData !== null) rawCount = sessionData.material_layer_count;
  const sessionCount = positiveInt(rawCount);
  if (sessionCount !== null) candidates.push(sessionCount);
  const requestCount = positiveInt(requestedColorLayers);
  if (requestCount !== null) candidates.push(requestCount);
  const overrideCount = recipeOverrideLayerCount(recipeOverrides);
  if (overrideCount !== null) candidates.push(overrideCount);
  return candidates.length ? Math.max(...candidates) : null;
}

const formatMm = (value: number) => `${value.toFixed(2)} mm`;

/** Reject material-archive relief heights below the optical stack depth. */
export function validateMaterialArchiveReliefMinimumHeight({
  enableRelief, materialSource, heightMode, colorHeightMap, heightmapMaxHeight, layerHeightMm = null,
  ...layerInputs
}: {
  enableRelief: boolean;
  materialSource: string;
  heightMode: string | null;
  colorHeightMap: Record<string, unknown> | null;
  heightmapMaxHeight: number | null;
  layerHeightMm?: number | null;
} & OpticalLayerInputs): void {
  if (!enableRelief || materialSource !== "material_archive") return;
  const opticalLayers = resolveMaterialArchiveOpticalLayerCount(layerInputs);
  if (opticalLayers === null) return;
  const stored: Record<string, any> = {
    ...layerInputs.cacheRef?.metadata, ...layerInputs.cache, ...layerInputs.sessionData,
  };
  const layerHeight = resolveLayerHeightMm({
    material_source: materialSource,
    layer_height_mm: layerHeightMm || stored.layer_height_mm,
    material_layer_height_mm: stored.material_layer_height_mm,
  });
  const minHeightMm = (opticalLayers + 1) * layerHeight;
  const mode = heightMode || "color";
  if (mode === "heightmap") {
    const requested = heightmapMaxHeight || 0.0;
    if (requested + RELIEF_HEIGHT_EPSILON_MM < minHeightMm) {
      throw new HTTPException(422,
        "Material-archive relief heightmap_max_height must be at least " +
        `${formatMm(minHeightMm)} for ${opticalLayers} optical layers and one backing layer; ` +
        `received ${formatMm(requested)}.`);
    }
    return;
  }
  if (mode !== "color" || !colorHeightMap || Object.keys(colorHeightMap).length === 0) return;
  let minColorHeight: number;
  try {
    minColorHeight = Math.min(...Object.values(colorHeightMap).map((value) => pyFloatValue(value)));
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return;
    throw error;
  }
  if (minColorHeight + RELIEF_HEIGHT_EPSILON_MM < minHeightMm) {
    throw new HTTPException(422,
      "Material-archive relief color heights must be at least " +
      `${formatMm(minHeightMm)} for ${opticalLayers} optical layers and one backing layer; ` +
      `received minimum ${formatMm(minColorHeight)}.`);
  }
}

/** `_handle_core_error`: log unexpected failures, then raise the mapped HTTPException. */
export function handleCoreError(error: unknown, context: string): never {
  if ((error as { recoverable?: unknown } | null)?.recoverable) throw toHttpException(error, context);
  log.error("Converter operation failed", {
    event: "converter_error",
    error_type: error instanceof Error ? error.name : typeof error,
    error_message: error instanceof Error ? error.message : String(error),
    context,
    error,
  });
  throw toHttpException(error, context);
}

export function requireSession(store: SessionStore, sessionId: string): SessionData {
  const data = store.get(sessionId);
  if (data === null) throw previewSessionExpired();
  return data;
}

/**
 * `load_session_lut_runtime`: the LUT runtime of this session's colour matching, or null when the session has no
 * readable LUT path or colour mode.
 */
export async function loadSessionLutRuntime(
  sessionData: SessionData,
  { colorLayers, layerHeightMm }: { colorLayers: number; layerHeightMm: number },
): Promise<LoadedLutData | null> {
  const lutPath: unknown = sessionData.lut_path;
  const colorMode: unknown = sessionData.color_mode;
  if (typeof lutPath !== "string" || !lutPath || !(await lutPathExists(lutPath))) return null;
  if (typeof colorMode !== "string" || !colorMode) return null;
  const optionalFloat = (key: string) => (sessionData[key] != null ? Number(sessionData[key]) : null);
  return loadLut(await loadOpenCV(), lutPath, colorMode, {
    color_layers: Math.trunc(colorLayers),
    layer_height_mm: Number(layerHeightMm),
    model_enable: Boolean(sessionData.model_enable ?? false),
    model_only: Boolean(sessionData.model_only ?? false),
    model_threshold: optionalFloat("model_threshold"),
    model_margin: optionalFloat("model_margin"),
  });
}

/** Return the LUT row region replacement writes for each colour, or null without a lookup tree. */
export async function lutRowIndicesForColors(
  lutData: { kdtree?: KDTree | null },
  colors: ArrayLike<number>,
): Promise<BigInt64Array | null> {
  const kdtree = lutData.kdtree ?? null;
  if (kdtree === null) return null;
  const count = Math.floor(colors.length / 3);
  if (count === 0) return new BigInt64Array(0);
  const rgb = new Uint8Array(count * 3);
  for (let i = 0; i < count * 3; i++) {
    const value = Number(colors[i]);
    // np.clip(…, 0, 255).astype(np.uint8)
    rgb[i] = Number.isNaN(value) ? 0 : Math.trunc(Math.min(255, Math.max(0, value)));
  }
  const cv = await loadOpenCV();
  const lab = cv.cvtColor({ data: rgb, height: 1, width: count, channels: 3 }, COLOR_RGB2LAB);
  const { indices } = kdtree.query(Float64Array.from(lab.data));
  return BigInt64Array.from(indices, (index) => BigInt(index));
}

/**
 * Return the session preview cache, loading only `fields` from artifacts. Raises 409 when there is no
 * preview or a requested artifact is missing or unreadable.
 */
export async function requirePreviewCache(
  sessionData: SessionData,
  fields: ReadonlySet<string> | null = null,
): Promise<Record<string, any>> {
  const cache = sessionData.preview_cache ?? null;
  if (cache === null) throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  if (isPreviewCacheArtifactRef(cache)) {
    try {
      return await hydratePreviewCache(cache, { fields: fields === null ? null : new Set(fields) });
    } catch (error) {
      const resource = resourceError(error, "preview");
      if (resource !== null) throw resource;
      if (error instanceof OSError || error instanceof EOFError || error instanceof ValueError) {
        log.warning("Preview cache artifact unavailable", {
          event: "converter_preview_cache_artifact_unavailable",
          fields: fields === null ? null : [...fields].sort(),
          error_type: error.name,
          error_message: error.message,
        });
        throw previewSessionExpired(PREVIEW_CACHE_UNAVAILABLE_DETAIL);
      }
      throw error;
    }
  }
  return cache;
}

/** The backing slot of the preview session. A request that names another backing material needs a new preview. */
export function resolveSessionMaterialBackingIndex(
  sessionData: SessionData,
  request: { material_backing_material_index?: number | null; material_backing_material_dir_name?: string | null },
): number {
  const independent = sessionData.material_backing_material_dir_name ?? null;
  const requested = request.material_backing_material_dir_name ?? null;
  if (requested !== null && requested !== independent) {
    throw new HTTPException(409, "Backing material changed. Refresh preview.");
  }
  return resolveMaterialBacking(
    sessionData.selected_materials || [],
    request.material_backing_material_index ?? sessionData.material_backing_material_index ?? null,
    independent,
  )[0];
}

/**
 * `_resolve_material_backing`: the backing's output slot, and its material name when it is not one of the colour
 * materials (it then has its own slot after them).
 */
export function resolveMaterialBacking(
  names: readonly string[], index: number | null | undefined, name: string | null | undefined,
): [index: number, independent: string | null] {
  if (!name) return [resolveMaterialBackingIndex(names, index), null];
  const slot = materialOutputNames(names, name).indexOf(name);
  if (!names.length || (index !== null && index !== undefined && index !== slot)) {
    throw new HTTPException(422, "Backing material does not match the requested slot.");
  }
  return [slot, names.includes(name) ? null : name];
}

/** `_resolve_material_backing_index` */
export function resolveMaterialBackingIndex(selectedMaterials: unknown, requestedIndex: unknown): number {
  const materials = Array.isArray(selectedMaterials) ? [...selectedMaterials] : [];
  let index: bigint;
  if (requestedIndex === null || requestedIndex === undefined) {
    index = BigInt(inferMaterialArchiveBaseChannelIdx(materials, [], {}));
  } else {
    const parsed = tryInt(requestedIndex);
    if (parsed === null) throw new HTTPException(422, "material_backing_material_index must be an integer.");
    index = parsed;
  }
  if (index < 0n) {
    throw new HTTPException(422, "material_backing_material_index must be greater than or equal to 0.");
  }
  if (materials.length && index >= BigInt(materials.length)) {
    throw new HTTPException(422,
      `material_backing_material_index is outside the selected_materials range: ${index} >= ${materials.length}.`);
  }
  if (!materials.length && index !== 0n) {
    throw new HTTPException(422, "material_backing_material_index requires selected_materials.");
  }
  return Number(index);
}

/** Reject ambiguous duplicate material identities before exact solving. */
export function validateUniqueDynamicMaterialSelection(selectedMaterials: unknown): void {
  if (!Array.isArray(selectedMaterials)) return;
  const identities = selectedMaterials.map((item) => pyCasefold(pyStrip(pyStr(item))));
  if (identities.length !== new Set(identities).size) {
    throw new HTTPException(422, "Dynamic material mode does not allow duplicate selected_materials identities.");
  }
}

/** An (H, W[, C]) uint8 NumPy array as a Pillow image array. */
export function ndarrayToImageArray(array: NdArray): ImageArray {
  if (array.dtype !== "uint8" && array.dtype !== "bool") {
    throw new PyTypeError(`Cannot handle this data type: (1, 1), ${array.dtype}`);
  }
  const [height, width, channels = 1] = array.shape;
  return { data: array.data as Uint8Array, height, width, channels };
}

/** api.file_bridge.ndarray_to_png_bytes / pil_to_png_bytes */
export async function imageToPngBytes(img: unknown): Promise<Uint8Array> {
  await initImageCodec();
  if (img instanceof Image) return encodePng(img);
  if (img !== null && typeof img === "object" && "dtype" in img && "shape" in img) {
    return encodePng(Image.fromArray(ndarrayToImageArray(img as NdArray)));
  }
  if (img !== null && typeof img === "object" && "channels" in img && "data" in img) {
    return encodePng(Image.fromArray(img as ImageArray));
  }
  throw new PyTypeError(`Unsupported image type: ${typeof img}`);
}

/**
 * Analyse the preview cache for gradient-banding groups and store them in the session. Failures are logged
 * and return null, so the preview still succeeds.
 */
export async function recomputeGradientGroupsIntoSession(
  cacheData: Record<string, any> | null,
  sessionId: string,
  store: SessionStore,
): Promise<unknown[] | null> {
  if (cacheData === null) return null;
  const matchedRgb = cacheData.matched_rgb ?? null;
  const quantizedImage = cacheData.quantized_image ?? null;
  const maskSolid = cacheData.mask_solid ?? null;
  if (matchedRgb === null || quantizedImage === null || maskSolid === null) {
    log.debug("Skipping gradient-group analysis: preview cache is missing inputs", {
      event: "gradient_groups_skipped_missing_inputs",
    });
    return null;
  }
  const started = performance.now();
  let computed: Awaited<ReturnType<typeof computeGradientGroupPayload>>;
  try {
    computed = await computeGradientGroupPayload(cacheData);
  } catch (error) {
    if (error instanceof ValueError || error instanceof RuntimeError) {
      log.warning("Gradient-group analysis failed", {
        event: "gradient_groups_failed",
        error_type: error.name,
        error_message: error.message,
      });
      return null;
    }
    throw error;
  }
  if (computed === null) return null;
  const [payload, regionIdMap] = computed;
  store.put(sessionId, "gradient_groups", payload);
  store.put(sessionId, "gradient_region_id_map", regionIdMap);
  log.debug("Gradient groups computed", {
    event: "gradient_groups_computed",
    duration_ms: Math.round((performance.now() - started) * 1000) / 1000,
    group_count: payload.length,
    total_regions: payload.reduce((sum, group) => sum + ((group as { regions?: unknown[] }).regions ?? []).length, 0),
  });
  return payload;
}
