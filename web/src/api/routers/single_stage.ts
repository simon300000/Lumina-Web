// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/single_stage.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The /api/extractor routes of the single-stage material workbench. Ported so far: GET /gradient-card-materials.
//
// Differences from the server version:
// - `_enforce_material_library_request` (the local-origin check of the material library) is not needed: only this
//   page can reach the engine, as in api/routers/feedback.ts and system.ts.
// - With include_file_urls, the material files are copied into this engine's temporary files and registered there
//   (`/api/files/<id>`, 600 s TTL); upstream registers the library files themselves.
import { canonicalizeLutManufacturer } from "../../core/lut_details/identity";
import { rethrowSiteErrors } from "../../core/native_reference";
import { listSavedStageAMaterialArchives } from "../../core/single_stage/material_library";
import { OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { HTTPException } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { readUserFileBytes } from "../../engine/user_files";
import { pyStrip } from "../../lib/py_builtins";
import { fileRegistry } from "../dependencies";
import { GradientCardMaterialLibraryResponse, publicMaterialResponseItem } from "../schemas/responses";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/extractor");
const log = getLogger("api.routers.single_stage");

export const MATERIAL_LIBRARY_FILE_TTL_SECONDS = 600;
export const GRADIENT_CARD_MATERIAL_LIBRARY_LIST_FAILED_DETAIL =
  "Gradient-card material library could not be loaded. Check saved material storage and try again.";

type Item = Record<string, unknown>;

/** Return a response item with the LUT-canonical brand label. */
async function canonicalizeSavedMaterialBrand(item: Item): Promise<Item> {
  const brand = item.brand;
  if (typeof brand === "string" && pyStrip(brand)) return { ...item, brand: await canonicalizeLutManufacturer(brand) };
  return item;
}

const errorFields = (error: unknown) => (error instanceof Error
  ? { error_type: error.name.replace(/^Py/, ""), error_message: error.message }
  : { error_type: typeof error, error_message: String(error) });

/** A library file, copied into this engine's temporary files and registered for `/api/files/<id>`. */
async function registerLibraryFile(sessionId: string, path: string): Promise<string> {
  const id = await fileRegistry.registerBytes(sessionId, await readUserFileBytes(path), path.slice(path.lastIndexOf("/") + 1), {
    ttlSeconds: MATERIAL_LIBRARY_FILE_TTL_SECONDS,
  });
  return `/api/files/${id}`;
}

/** List saved gradient-card material archives. */
router.get("/gradient-card-materials", {
  query: { include_file_urls: t.bool().default(false) },
  response: GradientCardMaterialLibraryResponse,
}, async ({ query: { include_file_urls: includeFileUrls } }) => {
  let materials: Item[];
  try {
    materials = await listSavedStageAMaterialArchives();
  } catch (error) {
    if (
      error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError ||
      error instanceof RuntimeError
    ) {
      log.error("Gradient card material library failed", {
        event: "extractor_gradient_card_material_library_failed",
        include_file_urls: includeFileUrls,
        ...errorFields(error),
      });
      throw new HTTPException(500, GRADIENT_CARD_MATERIAL_LIBRARY_LIST_FAILED_DETAIL);
    }
    throw error;
  }

  const sessionId = includeFileUrls ? `material-library:${crypto.randomUUID().replaceAll("-", "")}` : null;
  const responseItems: Item[] = [];
  try {
    for (const item of materials) {
      const materialFileUrl = sessionId === null ? null : await registerLibraryFile(sessionId, String(item.archive_path));
      const stageAPath = item.stage_a_params_path;
      const stageAParamsUrl = sessionId !== null && typeof stageAPath === "string" && stageAPath
        ? await registerLibraryFile(sessionId, stageAPath)
        : null;
      responseItems.push(await canonicalizeSavedMaterialBrand({
        ...publicMaterialResponseItem(item),
        material_file_url: materialFileUrl,
        stage_a_params_url: stageAParamsUrl,
      }));
    }
  } catch (error) {
    // A site file that could not be loaded (the manufacturer aliases) stays a 503, as elsewhere.
    rethrowSiteErrors(error);
    log.error("Gradient card material library file registration failed", {
      event: "extractor_gradient_card_material_library_registration_failed",
      include_file_urls: includeFileUrls,
      material_count: materials.length,
      ...errorFields(error),
    });
    throw new HTTPException(500, GRADIENT_CARD_MATERIAL_LIBRARY_LIST_FAILED_DETAIL);
  }

  return {
    status: "ok",
    message: `Loaded ${responseItems.length} saved materials`,
    materials: responseItems,
  };
});

// ==============================================================================================================
// Gradient card Stage A extraction (material-calibration). The shared helpers below follow upstream; other routes
// of this file use them instead of their own copies.
// Differences: bind_session_id has no contextvar here. The params download keeps upstream's file name pattern
// (stage_a_material_<hex>.json); the file itself has a storage path.
// ==============================================================================================================
import { extractStageAMaterialFromGradientCards } from "../../core/single_stage/material_calibration";
import { FileNotFoundError } from "../../engine/errors";
import { readFileBytes, removeFile } from "../../engine/storage";
import { pyLower } from "../../lib/py_builtins";
import { encodePng } from "../../lib/pillow_png";
import { Image } from "../../lib/pillow_image";
import { JSONDecodeError } from "../../engine/errors";
import { pyJsonLoads } from "../../lib/python_json";
import { toPlainJson } from "../../core/single_stage/python_support";
import type { ImageArray } from "../../lib/types";
import { loadColorcheckerFullRgb, scaleCornerPoints } from "../colorchecker_artifacts";
import { uploadToNdarray, uploadToTempfile } from "../file_bridge";
import type { FileRegistry } from "../file_registry";
import type { SessionStore } from "../session_store";
import { sessionStore } from "../dependencies";
import { GradientCardStageAExtractResponse } from "../schemas/responses";

export const GRADIENT_CARD_PREVIEW_TTL_SECONDS = 600;
export const STAGE_A_PARAMS_DOWNLOAD_TTL_SECONDS = 8 * 60 * 60;

/** `_parse_corner_points` */
function parseCornerPoints(rawPoints: string, fieldName: string): unknown[] {
  let points: unknown;
  try {
    points = pyJsonLoads(rawPoints);
  } catch (error) {
    if (error instanceof JSONDecodeError) throw new HTTPException(422, `Invalid ${fieldName} JSON: ${error.message}`);
    throw error;
  }
  if (!Array.isArray(points) || points.length !== 4) {
    throw new HTTPException(422, `${fieldName} must contain exactly 4 points`);
  }
  return points;
}

const VALID_MANUAL_ORIENTATION_LABELS: ReadonlySet<string> = new Set([
  "identity", "rotate_90_cw", "rotate_180", "rotate_90_ccw", "flip_horizontal", "flip_vertical", "transpose",
  "transverse",
]);
const GRADIENT_CARD_ALLOWED_IMAGE_SOURCES = ["raw", "restored"] as const;

/** `_normalize_image_source`: null for an empty value, otherwise the validated lowercase tag. */
function normalizeImageSource(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = pyLower(pyStrip(raw));
  if (!cleaned) return null;
  if (!(GRADIENT_CARD_ALLOWED_IMAGE_SOURCES as readonly string[]).includes(cleaned)) {
    const allowed = GRADIENT_CARD_ALLOWED_IMAGE_SOURCES.map((s) => `'${s}'`).join(", ");
    throw new HTTPException(422, `Unsupported image_source '${raw}'. Stage A accepts ${allowed}.`);
  }
  return cleaned;
}

/** `_normalize_manual_orientation`: empty, "auto", "none" and "null" mean no override. */
function normalizeManualOrientation(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = pyLower(pyStrip(raw));
  if (!cleaned || ["auto", "none", "null"].includes(cleaned)) return null;
  if (!VALID_MANUAL_ORIENTATION_LABELS.has(cleaned)) {
    const valid = [...VALID_MANUAL_ORIENTATION_LABELS].sort().join(", ");
    throw new HTTPException(422, `Invalid manual orientation label '${raw}'; expected one of: ${valid}`);
  }
  return cleaned;
}

/** `_remove_path_safely` */
export async function removePathSafely(path: string | null): Promise<void> {
  if (!path) return;
  try {
    await removeFile(path);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
  }
}

/** `_register_stage_a_params_download`: a copy of the params file, registered for 8 hours. */
export async function registerStageAParamsDownload(
  registry: FileRegistry, sourcePath: string, filename = "stage_A_parameters.json",
): Promise<string> {
  const data = await readFileBytes(sourcePath);
  return registry.registerBytes(`stage-a-params:${crypto.randomUUID().replaceAll("-", "")}`, data, filename, {
    ttlSeconds: STAGE_A_PARAMS_DOWNLOAD_TTL_SECONDS,
    purpose: "stage_a_params_download",
  });
}

/** `_close_session_safely` */
export async function closeSessionSafely(store: SessionStore, sessionId: string | null): Promise<void> {
  if (!sessionId) return;
  try {
    await store.close(sessionId);
  } catch (error) {
    if (!(error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError)) {
      throw error;
    }
  }
}

/** `_cleanup_registry_session_safely` */
export async function cleanupRegistrySessionSafely(registry: FileRegistry, sessionId: string | null): Promise<void> {
  if (!sessionId) return;
  try {
    await registry.cleanupSession(sessionId);
  } catch {
    // upstream: except Exception
  }
}

interface RouteErrorContext {
  context: string;
  event: string;
  sessionId?: string | null;
}

function raiseLogged(message: string, error: unknown, { context, event, sessionId }: RouteErrorContext): never {
  const extra: Record<string, unknown> = { event, context, ...errorFields(error) };
  if (sessionId) extra.session_id = sessionId;
  log.error(message, { ...extra, error });
  throw new HTTPException(500, `${context} failed. Check the server log for details.`);
}

/** `_raise_internal_route_error` */
export function raiseInternalRouteError(error: unknown, options: RouteErrorContext): never {
  return raiseLogged("Single-stage workflow failed", error, options);
}

/** `_raise_file_registration_error` */
export function raiseFileRegistrationError(error: unknown, options: RouteErrorContext): never {
  return raiseLogged("Single-stage file registration failed", error, options);
}

/** `ndarray_to_png_bytes` */
const ndarrayToPngBytes = (array: ImageArray<Uint8Array>): Uint8Array => encodePng(Image.fromArray(array));

const optionalFloat = () => t.float().nullable().default(null);
const optionalText = () => t.str().nullable().default(null);

/** Extract Stage A material data from dual gradient-card images. */
router.post("/extract-gradient-card-stage-a", {
  form: {
    white_image: t.file().nullable().default(null),
    black_image: t.file().nullable().default(null),
    dataset_zip: t.file(),
    white_corner_points: t.str(),
    black_corner_points: t.str(),
    white_colorchecker_file_id: optionalText(),
    black_colorchecker_file_id: optionalText(),
    white_corner_points_width: optionalFloat(),
    white_corner_points_height: optionalFloat(),
    black_corner_points_width: optionalFloat(),
    black_corner_points_height: optionalFloat(),
    manual_white_orientation: optionalText(),
    manual_black_orientation: optionalText(),
    image_source: optionalText(),
  },
  response: GradientCardStageAExtractResponse,
}, async ({ form }) => {
  const store = sessionStore;
  const registry = fileRegistry;
  if (!pyLower(form.dataset_zip.name || "").endsWith(".zip")) {
    throw new HTTPException(422, "Gradient card kit must be uploaded as a ZIP file");
  }
  let whitePoints: unknown[] = parseCornerPoints(form.white_corner_points, "white_corner_points");
  let blackPoints: unknown[] = parseCornerPoints(form.black_corner_points, "black_corner_points");
  const manualWhite = normalizeManualOrientation(form.manual_white_orientation);
  const manualBlack = normalizeManualOrientation(form.manual_black_orientation);
  const validatedImageSource = normalizeImageSource(form.image_source);
  const hasWhiteColorchecker = Boolean(form.white_colorchecker_file_id);
  const hasBlackColorchecker = Boolean(form.black_colorchecker_file_id);
  if (validatedImageSource === "restored" && !(hasWhiteColorchecker && hasBlackColorchecker)) {
    throw new HTTPException(422,
      "image_source='restored' requires both white_colorchecker_file_id and black_colorchecker_file_id");
  }
  if ((hasWhiteColorchecker || hasBlackColorchecker) && validatedImageSource !== "restored") {
    throw new HTTPException(422, "ColorChecker calibrated images require image_source='restored'");
  }
  let zipPath: string | null = null;
  let sessionId: string | null = null;
  let result;
  try {
    const load = async (side: "white" | "black", points: unknown[]): Promise<[ImageArray<Uint8Array>, unknown[]]> => {
      const fileId = form[`${side}_colorchecker_file_id`];
      if (fileId) {
        const rgb = await loadColorcheckerFullRgb(registry, fileId);
        return [rgb, scaleCornerPoints(points as number[][], {
          sourceWidth: form[`${side}_corner_points_width`],
          sourceHeight: form[`${side}_corner_points_height`],
          targetWidth: rgb.width,
          targetHeight: rgb.height,
        })];
      }
      const image = form[`${side}_image`];
      if (image === null) throw new HTTPException(422, `${side}_image is required`);
      return [await uploadToNdarray(image), points];
    };
    let whiteRgb: ImageArray<Uint8Array>;
    let blackRgb: ImageArray<Uint8Array>;
    [whiteRgb, whitePoints] = await load("white", whitePoints);
    [blackRgb, blackPoints] = await load("black", blackPoints);

    zipPath = await uploadToTempfile(form.dataset_zip, ".zip");
    result = await extractStageAMaterialFromGradientCards({
      whiteImageRgb: whiteRgb,
      blackImageRgb: blackRgb,
      whiteCornerPoints: whitePoints,
      blackCornerPoints: blackPoints,
      datasetZipPath: zipPath,
      manualWhiteOrientation: manualWhite,
      manualBlackOrientation: manualBlack,
      imageSource: validatedImageSource,
    });
    sessionId = store.create();
    store.registerTempFile(sessionId, zipPath);
    store.registerTempFile(sessionId, result.params_path);
    store.put(sessionId, "gradient_card_stage_a_params", result.params_payload);
    store.put(sessionId, "gradient_card_fit_summary", result.fit_summary);
    store.put(sessionId, "gradient_card_material_summary", result.material_summary);
    store.put(sessionId, "gradient_card_source_summary", result.source_summary);
  } catch (error) {
    const options = { context: "Gradient card Stage A extraction", event: "extractor_extract_gradient_card_stage_a_failed", sessionId };
    if (error instanceof FileNotFoundError) raiseInternalRouteError(error, options);
    if (error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError) raiseInternalRouteError(error, options);
    if (error instanceof ValueError) throw new HTTPException(422, error.message);
    throw error;
  } finally {
    if (zipPath !== null && sessionId === null) await removePathSafely(zipPath);
  }

  let whiteWarpId: string;
  let blackWarpId: string;
  let stageAId: string;
  try {
    whiteWarpId = await registry.registerBytes(sessionId, ndarrayToPngBytes(result.white_warp_rgb), "white_gradient_warp.png", {
      ttlSeconds: GRADIENT_CARD_PREVIEW_TTL_SECONDS,
    });
    blackWarpId = await registry.registerBytes(sessionId, ndarrayToPngBytes(result.black_warp_rgb), "black_gradient_warp.png", {
      ttlSeconds: GRADIENT_CARD_PREVIEW_TTL_SECONDS,
    });
    // os.path.basename of upstream's TEMP_DIR/stage_a_material_<hex>.json
    stageAId = await registerStageAParamsDownload(
      registry, result.params_path, `stage_a_material_${crypto.randomUUID().replaceAll("-", "")}.json`,
    );
  } catch (error) {
    await cleanupRegistrySessionSafely(registry, sessionId);
    await closeSessionSafely(store, sessionId);
    raiseFileRegistrationError(error, {
      context: "Gradient card Stage A file registration",
      event: "extractor_extract_gradient_card_stage_a_registration_failed",
      sessionId,
    });
  }

  log.info("Gradient card Stage A material extracted", {
    event: "extractor_extract_gradient_card_stage_a_done",
    session_id: sessionId,
    warning_count: result.warnings.length,
    material_summary_count: Object.keys(result.material_summary).length,
    manual_white_orientation: manualWhite,
    manual_black_orientation: manualBlack,
    stage_a_id: stageAId,
  });
  const fitSummary = toPlainJson(result.fit_summary);
  return {
    session_id: sessionId,
    status: "ok",
    message: "Gradient card Stage A material extracted successfully",
    stage_a_params_url: `/api/files/${stageAId}`,
    white_warp_preview_url: `/api/files/${whiteWarpId}`,
    black_warp_preview_url: `/api/files/${blackWarpId}`,
    fit_summary: fitSummary,
    material_summary: toPlainJson(result.material_summary),
    orientation_ranking: fitSummary.orientation_ranking ?? null,
    warnings: [...result.warnings],
  };
});

// ==============================================================================================================
// Single-stage dataset extraction and Stage A fitting (material-calibration). Without reference/ChromaPrint3D,
// which the user decided not to port, both end where the standard install ends (HTTP 500 after the input
// checks); see core/single_stage/processing.ts. The code after that point is not ported.
// ==============================================================================================================
import { extractSingleStageDataset, fitStageAFromStageJson } from "../../core/single_stage/processing";
import { fileExists } from "../../engine/storage";
import { BadZipFile } from "../../engine/errors";

const FIT_STAGE_A_EXPIRED_STAGE_JSON_DETAIL =
  "Extracted single-stage dataset has expired. Re-run extraction before fitting Stage A.";
const SINGLE_STAGE_DATASET_MALFORMED_ZIP_DETAIL = "Malformed ZIP archive";
const SINGLE_STAGE_DATASET_INVALID_LAYOUT_DETAIL = "Dataset zip must contain {substrate_id}/{color_name}/ directories.";
const SINGLE_STAGE_DATASET_UNSAFE_ZIP_DETAIL = "Dataset ZIP contains an unsafe file path.";
const SINGLE_STAGE_DATASET_MISSING_LABELME_PREFIX = "Missing LabelMe JSON files in dataset directory: ";
const SINGLE_STAGE_DATASET_MISSING_LABELME_DETAIL = "Dataset ZIP is missing LabelMe JSON files.";

/** `_is_missing_stage_json_path` */
async function isMissingStageJsonPath(path: unknown): Promise<boolean> {
  return typeof path !== "string" || !pyStrip(path) || !(await fileExists(path));
}

/** `_expired_stage_json_exception` */
const expiredStageJsonException = () => new HTTPException(409, FIT_STAGE_A_EXPIRED_STAGE_JSON_DETAIL);

/** `_is_safe_relative_detail_fragment` */
export function isSafeRelativeDetailFragment(value: string): boolean {
  const cleaned = pyStrip(value);
  if (!cleaned) return false;
  if (cleaned.startsWith("/") || cleaned.startsWith("\\") || cleaned.startsWith("file://")) return false;
  if (cleaned.includes("\\") || cleaned.includes("://")) return false;
  // PureWindowsPath(cleaned).drive: a letter and a colon (UNC paths start with "\\", handled above)
  if (/^[A-Za-z]:/.test(cleaned)) return false;
  // PurePosixPath(cleaned).parts drops empty and "." parts, so only ".." can be left
  return !cleaned.split("/").filter((part) => part !== "" && part !== ".").includes("..");
}

/** `_single_stage_dataset_input_error_detail` */
function singleStageDatasetInputErrorDetail(error: ValueError): string | null {
  const message = pyStrip(error.message);
  if (message === SINGLE_STAGE_DATASET_MALFORMED_ZIP_DETAIL) return SINGLE_STAGE_DATASET_MALFORMED_ZIP_DETAIL;
  if (message === SINGLE_STAGE_DATASET_INVALID_LAYOUT_DETAIL) return SINGLE_STAGE_DATASET_INVALID_LAYOUT_DETAIL;
  if (message.startsWith("Unsafe zip entry:")) return SINGLE_STAGE_DATASET_UNSAFE_ZIP_DETAIL;
  if (message.startsWith(SINGLE_STAGE_DATASET_MISSING_LABELME_PREFIX)) {
    const missingDir = message.slice(SINGLE_STAGE_DATASET_MISSING_LABELME_PREFIX.length);
    if (isSafeRelativeDetailFragment(missingDir)) return `${SINGLE_STAGE_DATASET_MISSING_LABELME_PREFIX}${pyStrip(missingDir)}`;
    return SINGLE_STAGE_DATASET_MISSING_LABELME_DETAIL;
  }
  return null;
}

/** Extract a single-stage dataset zip into stage JSON. */
router.post("/extract-single-stage", {
  form: { dataset_zip: t.file() },
}, async ({ form }) => {
  if (!pyLower(form.dataset_zip.name || "").endsWith(".zip")) {
    throw new HTTPException(422, "Single-stage dataset must be uploaded as a ZIP file");
  }
  const options = { context: "Single-stage dataset extraction", event: "extractor_extract_single_stage_failed", sessionId: null };
  let zipPath: string | null = null;
  try {
    zipPath = await uploadToTempfile(form.dataset_zip, ".zip");
    // Always throws: see processing.ts. Upstream then creates the session and registers the stage JSON.
    return await extractSingleStageDataset(zipPath);
  } catch (error) {
    if (error instanceof FileNotFoundError) raiseInternalRouteError(error, options);
    if (error instanceof BadZipFile) throw new HTTPException(422, SINGLE_STAGE_DATASET_MALFORMED_ZIP_DETAIL);
    if (error instanceof ValueError) {
      const detail = singleStageDatasetInputErrorDetail(error);
      if (detail !== null) throw new HTTPException(422, detail);
      raiseInternalRouteError(error, options);
    }
    if (error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError) {
      raiseInternalRouteError(error, options);
    }
    throw error;
  } finally {
    // No session is created before the error.
    if (zipPath !== null) await removePathSafely(zipPath);
  }
});

/** Fit Stage A parameters from single-stage JSON or session state. */
router.post("/fit-stage-a", {
  form: { session_id: t.str().nullable().default(null), stage_json: t.file().nullable().default(null) },
}, async ({ form: { session_id: sessionId, stage_json: stageJson } }) => {
  const store = sessionStore;
  let stageJsonPath: string;
  let sidForRegistry: string;
  let sourceMode: "session" | "upload";
  let createdSessionForUpload = false;
  if (sessionId) {
    const sessionData = store.get(sessionId);
    if (sessionData === null) throw new HTTPException(404, `Session ${sessionId} not found`);
    const path = sessionData.single_stage_stage_json_path;
    if (!path) throw new HTTPException(400, "Session does not contain an extracted single-stage dataset");
    if (await isMissingStageJsonPath(path)) throw expiredStageJsonException();
    stageJsonPath = path as string;
    sidForRegistry = sessionId;
    sourceMode = "session";
  } else if (stageJson !== null) {
    stageJsonPath = await uploadToTempfile(stageJson, ".json");
    sidForRegistry = store.create();
    createdSessionForUpload = true;
    store.registerTempFile(sidForRegistry, stageJsonPath);
    store.put(sidForRegistry, "single_stage_stage_json_path", stageJsonPath);
    sourceMode = "upload";
  } else {
    throw new HTTPException(422, "Provide either session_id or a stage_json upload");
  }
  const options = { context: "Stage A fitting", event: "extractor_fit_stage_a_failed", sessionId: sidForRegistry };
  try {
    // Always throws: see processing.ts. Upstream then registers the parameters and returns the fit summary.
    return await fitStageAFromStageJson(stageJsonPath);
  } catch (error) {
    if (error instanceof FileNotFoundError) {
      if (sourceMode === "session" && (await isMissingStageJsonPath(stageJsonPath))) throw expiredStageJsonException();
      if (createdSessionForUpload) await closeSessionSafely(store, sidForRegistry);
      raiseInternalRouteError(error, options);
    }
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError) {
      if (createdSessionForUpload) await closeSessionSafely(store, sidForRegistry);
      raiseInternalRouteError(error, options);
    }
    throw error;
  }
});
