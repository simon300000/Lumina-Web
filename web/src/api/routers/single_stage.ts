// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/single_stage.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The /api/extractor routes of the single-stage material workbench. This part: the material library routes
// (GET, DELETE and PATCH /gradient-card-materials, export and import) and POST /save-gradient-card-material.
//
// Differences from the server version:
// - `_enforce_material_library_request` (the local-origin check of the material library) is not needed: only this
//   page can reach the engine, as in api/routers/feedback.ts and system.ts.
// - With include_file_urls, the material files are copied into this engine's temporary files and registered there
//   (`/api/files/<id>`, 600 s TTL); upstream registers the library files themselves. The same for PATCH.
// - The library functions change the library in one transaction (core/single_stage/material_library.ts), so a failed
//   change writes nothing and upstream's directory backups and rollbacks are not needed. One case is not undone: if
//   registering the files of an updated material fails after the update was saved, the update stays (upstream
//   restores the backup); the response is the same 500.
import { canonicalizeLutManufacturer } from "../../core/lut_details/identity";
import { rethrowSiteErrors } from "../../core/native_reference";
import * as materialFiles from "../../core/single_stage/material_files";
import {
  deleteSavedStageAMaterialArchive, exportSavedStageAMaterialArchives, importSavedStageAMaterialArchives,
  listSavedStageAMaterialArchives, saveStageAMaterialArchive, updateSavedStageAMaterialArchiveMetadata,
} from "../../core/single_stage/material_library";
import { MaterialTree, baseName, joinPath } from "../../core/single_stage/material_tree";
import { FileNotFoundError, OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { HTTPException, withCause } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { removeFile } from "../../engine/storage";
import { readUserFileBytes } from "../../engine/user_files";
import { pyStrip } from "../../lib/py_builtins";
import { fileRegistry, sessionStore } from "../dependencies";
import { captureCalibration, ownsCalibration } from "../services/contribution_queue";
import {
  GradientCardMaterialBulkExportResponse, GradientCardMaterialBulkImportResponse, GradientCardMaterialDeleteResponse,
  GradientCardMaterialLibraryResponse, GradientCardMaterialSaveResponse, GradientCardMaterialUpdateResponse,
  publicMaterialResponseItem,
} from "../schemas/responses";
import { GradientCardMaterialUpdateRequest, MaterialLibraryBulkExportRequest } from "../schemas/single_stage";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/extractor");
const log = getLogger("api.routers.single_stage");

export const MATERIAL_LIBRARY_FILE_TTL_SECONDS = 600;
export const GRADIENT_CARD_MATERIAL_LIBRARY_LIST_FAILED_DETAIL =
  "Gradient-card material library could not be loaded. Check saved material storage and try again.";
export const GRADIENT_CARD_MATERIAL_IMPORT_UNSAFE_PATH_DETAIL = "Material import ZIP contains an unsafe file path.";
export const GRADIENT_CARD_MATERIAL_IMPORT_FAILED_DETAIL = "Material import failed. Check the server log for details.";
export const GRADIENT_CARD_MATERIAL_SAVE_FAILED_DETAIL =
  "Gradient card material save failed. Check the server log for details.";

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
      throw withCause(new HTTPException(500, GRADIENT_CARD_MATERIAL_LIBRARY_LIST_FAILED_DETAIL), error);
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
    throw withCause(new HTTPException(500, GRADIENT_CARD_MATERIAL_LIBRARY_LIST_FAILED_DETAIL), error);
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
import { readFileBytes } from "../../engine/storage";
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
  throw withCause(new HTTPException(500, `${context} failed. Check the server log for details.`), error);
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

// ---- material library helpers ----
/** `_saved_material_directory_name()`: the directory name of a result summary, or the fallback. */
function savedMaterialDirectoryName(materialSummary: unknown, fallback: string): string {
  if (materialSummary !== null && typeof materialSummary === "object") {
    const directoryName = (materialSummary as Item).directory_name;
    if (typeof directoryName === "string" && pyStrip(directoryName)) return pyStrip(directoryName);
  }
  return fallback;
}

/** `_register_gradient_card_material_files()`: the IDs of a saved material's archive and Stage A file. */
async function registerGradientCardMaterialFiles(options: {
  registrySession: string;
  archivePath: string;
  stageAParamsPath: string;
  event: string;
  sessionId?: string | null;
}): Promise<[materialId: string, stageAId: string]> {
  const registered: string[] = [];
  try {
    for (const path of [options.archivePath, options.stageAParamsPath]) {
      const url = await registerLibraryFile(options.registrySession, path);
      registered.push(url.slice("/api/files/".length));
    }
  } catch (error) {
    rethrowSiteErrors(error);
    for (const id of registered.reverse()) await fileRegistry.cleanupFile(id).catch(() => undefined);
    raiseFileRegistrationError(error, {
      context: "Gradient card material file registration", event: options.event, sessionId: options.sessionId,
    });
  }
  return [registered[0]!, registered[1]!];
}

// ---- material library edits ----

/** Delete a saved gradient-card material archive. */
router.delete("/gradient-card-materials/{directory_name:path}", { response: GradientCardMaterialDeleteResponse },
  async ({ path: { directory_name: directoryName } }) => {
    let result;
    try {
      result = await deleteSavedStageAMaterialArchive({ directoryName });
    } catch (error) {
      if (error instanceof FileNotFoundError) throw new HTTPException(404, error.message);
      if (error instanceof ValueError) throw new HTTPException(422, error.message);
      if (error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError) {
        raiseInternalRouteError(error, {
          context: "Gradient card material delete", event: "extractor_delete_gradient_card_material_failed",
        });
      }
      throw error;
    }
    log.info("Gradient card material deleted", {
      event: "extractor_delete_gradient_card_material_done",
      directory_name: result.directory_name,
      material_name: result.material_name,
    });
    return {
      status: "ok",
      message: "Gradient card material deleted successfully",
      directory_name: result.directory_name,
      material_name: result.material_name,
    };
  });

/** Update saved gradient-card material metadata. */
router.patch("/gradient-card-materials/{directory_name:path}", {
  body: GradientCardMaterialUpdateRequest,
  response: GradientCardMaterialUpdateResponse,
}, async ({ path: { directory_name: directoryName }, body: payload }) => {
  let result;
  try {
    result = await updateSavedStageAMaterialArchiveMetadata({
      directoryName,
      materialName: payload.material_name,
      brand: payload.brand,
      ...(payload.estimated_rgb === null ? {} : { estimatedRgb: payload.estimated_rgb }),
    });
  } catch (error) {
    if (error instanceof FileNotFoundError) throw new HTTPException(404, error.message);
    if (error instanceof ValueError || error instanceof PyTypeError) throw new HTTPException(422, error.message);
    if (error instanceof OSError || error instanceof RuntimeError) {
      raiseInternalRouteError(error, {
        context: "Gradient card material update", event: "extractor_update_gradient_card_material_failed",
      });
    }
    throw error;
  }

  const registrySession = `material-library:${crypto.randomUUID().replaceAll("-", "")}`;
  const normalizedDirectoryName = savedMaterialDirectoryName(result.material_summary, directoryName);
  const [materialId, stageAId] = await registerGradientCardMaterialFiles({
    registrySession,
    archivePath: result.archive_path,
    stageAParamsPath: result.stage_a_params_path,
    event: "extractor_update_gradient_card_material_registration_failed",
  });
  const summary = result.material_summary as Item;
  const materialName = payload.material_name;
  const metadataKeysUpdated = [payload.material_name, payload.brand, payload.estimated_rgb]
    .filter((value) => value !== null).length;
  log.info("Gradient card material metadata updated", {
    event: "extractor_update_gradient_card_material_done",
    directory_name: normalizedDirectoryName,
    material_name: materialName,
    metadata_keys_updated: metadataKeysUpdated,
  });
  return {
    status: "ok",
    message: "Gradient card material updated successfully",
    material: {
      ...publicMaterialResponseItem(summary),
      material_file_url: `/api/files/${materialId}`,
      stage_a_params_url: `/api/files/${stageAId}`,
    },
  };
});

/** Export multiple saved gradient-card materials as one ZIP archive. */
router.post("/gradient-card-materials/export", {
  body: MaterialLibraryBulkExportRequest,
  response: GradientCardMaterialBulkExportResponse,
}, async ({ body: payload }) => {
  let result;
  try {
    result = await exportSavedStageAMaterialArchives({ directoryNames: payload.directory_names });
  } catch (error) {
    if (error instanceof FileNotFoundError) throw new HTTPException(404, error.message);
    if (error instanceof ValueError) throw new HTTPException(422, error.message);
    if (error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError) {
      raiseInternalRouteError(error, {
        context: "Gradient card material export", event: "extractor_export_gradient_card_materials_failed",
      });
    }
    throw error;
  }

  const registrySession = `material-export:${crypto.randomUUID().replaceAll("-", "")}`;
  let downloadId: string;
  try {
    downloadId = await fileRegistry.registerPath(registrySession, result.archive_path, result.download_filename, {
      ttlSeconds: MATERIAL_LIBRARY_FILE_TTL_SECONDS,
    });
  } catch (error) {
    await removeFile(result.archive_path).catch(() => false);
    if (
      error instanceof OSError || error instanceof RuntimeError || error instanceof ValueError ||
      error instanceof PyTypeError
    ) {
      raiseFileRegistrationError(error, {
        context: "Gradient card material export file registration",
        event: "extractor_export_gradient_card_materials_registration_failed",
        sessionId: registrySession,
      });
    }
    throw error;
  }
  log.info("Gradient card materials exported", {
    event: "extractor_export_gradient_card_materials_done",
    exported_count: result.exported_directory_names.length,
    download_id: downloadId,
    download_filename: result.download_filename,
  });
  return {
    status: "ok",
    message: `Exported ${result.exported_directory_names.length} saved materials`,
    download_url: `/api/files/${downloadId}`,
    filename: result.download_filename,
    exported_count: result.exported_directory_names.length,
    exported_directory_names: result.exported_directory_names,
  };
});

/** `_rollback_imported_materials()`: delete what an import added, newest first; errors are ignored. */
async function rollbackImportedMaterials(directoryNames: readonly string[]): Promise<void> {
  for (const directoryName of [...directoryNames].reverse()) {
    try {
      await deleteSavedStageAMaterialArchive({ directoryName });
    } catch (error) {
      if (
        !(error instanceof FileNotFoundError || error instanceof ValueError || error instanceof PyTypeError ||
          error instanceof OSError || error instanceof RuntimeError)
      ) {
        throw error;
      }
    }
  }
}

/** `_gradient_card_material_import_error_detail()`: the safe detail of an unsafe archive path, or null. */
function gradientCardMaterialImportErrorDetail(error: ValueError): string | null {
  const message = pyStrip(error.message);
  if (
    message.startsWith("Unsafe zip entry:") || message.startsWith("Unsafe material bundle file path:") ||
    message.startsWith("Material bundle file is outside material directory:")
  ) {
    return GRADIENT_CARD_MATERIAL_IMPORT_UNSAFE_PATH_DETAIL;
  }
  return null;
}

/** Import one or more saved-material ZIP archives into the material library. */
router.post("/gradient-card-materials/import", {
  form: { archives: t.list(t.file()) },
  response: GradientCardMaterialBulkImportResponse,
}, async ({ form: { archives } }) => {
  if (archives.length === 0) throw new HTTPException(422, "At least one archive must be uploaded");
  const importedMaterials: Item[] = [];
  const importedDirectoryNames: string[] = [];
  const failed = (status: number, error: unknown) => log.warning("Gradient card materials import failed", {
    event: "extractor_import_gradient_card_materials_failed",
    status_code: status,
    ...errorFields(error),
    archives_received: archives.length,
    imported_directory_names_count: importedDirectoryNames.length,
  });
  try {
    for (const archive of archives) {
      const filename = archive.name;
      if (!filename.toLowerCase().endsWith(".zip")) {
        throw new HTTPException(422, `Uploaded file must be a ZIP archive: ${filename || "<unnamed>"}`);
      }
      const result = await importSavedStageAMaterialArchives({ archiveBytes: new Uint8Array(await archive.arrayBuffer()) });
      importedMaterials.push(...result.imported_materials);
      for (const item of result.imported_materials) {
        const name = item.directory_name;
        if (typeof name === "string" && pyStrip(name)) importedDirectoryNames.push(name);
      }
    }
  } catch (error) {
    if (error instanceof HTTPException) {
      await rollbackImportedMaterials(importedDirectoryNames);
      throw error;
    }
    if (error instanceof FileNotFoundError) {
      await rollbackImportedMaterials(importedDirectoryNames);
      throw new HTTPException(404, error.message);
    }
    if (error instanceof ValueError) {
      await rollbackImportedMaterials(importedDirectoryNames);
      const safeDetail = gradientCardMaterialImportErrorDetail(error);
      if (safeDetail !== null) {
        failed(422, error);
        throw new HTTPException(422, safeDetail);
      }
      throw new HTTPException(422, error.message);
    }
    if (error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError) {
      await rollbackImportedMaterials(importedDirectoryNames);
      failed(500, error);
      throw withCause(new HTTPException(500, GRADIENT_CARD_MATERIAL_IMPORT_FAILED_DETAIL), error);
    }
    throw error;
  }
  log.info("Gradient card materials imported", {
    event: "extractor_import_gradient_card_materials_done",
    imported_count: importedMaterials.length,
    imported_directory_names_count: importedDirectoryNames.length,
    archives_received: archives.length,
  });
  return {
    status: "ok",
    message: `Imported ${importedMaterials.length} saved materials`,
    imported_count: importedMaterials.length,
    imported_materials: importedMaterials.map(publicMaterialResponseItem),
  };
});

// ---- save ----

/** `_gradient_card_material_save_error_detail()`: the message when it is safe to show, else the generic detail. */
function gradientCardMaterialSaveErrorDetail(error: Error): string {
  const message = pyStrip(error.message);
  if (message === "material_name is required" || message === "Existing material archive is not valid UTF-8 JSON") {
    return message;
  }
  if (message.startsWith("Cannot merge gradient-card captures from different image sources:")) return message;
  for (const prefix of ["Saved material directory not found:", "Saved material archive not found:"]) {
    if (message.startsWith(prefix) && isSafeRelativeDetailFragment(pyStrip(message.slice(prefix.length)))) return message;
  }
  return GRADIENT_CARD_MATERIAL_SAVE_FAILED_DETAIL;
}

/** `_raise_gradient_card_material_save_client_error()` */
function raiseGradientCardMaterialSaveClientError(error: Error, statusCode: number, sessionId: string): never {
  log.warning("Gradient card material save failed", {
    event: "extractor_save_gradient_card_material_failed",
    context: "Gradient card material save",
    status_code: statusCode,
    ...errorFields(error),
    session_id: sessionId,
  });
  throw new HTTPException(statusCode, gradientCardMaterialSaveErrorDetail(error));
}

/**
 * The check of `_create_material_directory_backup_or_raise()`: the target directory must exist. (The backup itself
 * is not needed, see the file header.)
 */
async function requireSavedMaterialDir(directoryName: string, sessionId: string): Promise<void> {
  try {
    const root = materialFiles.MATERIALS_DIR;
    materialFiles.resolveSavedMaterialDir(await MaterialTree.load(root), root, directoryName);
  } catch (error) {
    if (error instanceof FileNotFoundError) throw new HTTPException(404, error.message);
    if (error instanceof ValueError || error instanceof PyTypeError) throw new HTTPException(422, error.message);
    if (error instanceof OSError || error instanceof RuntimeError) {
      raiseInternalRouteError(error, {
        context: "Gradient card material backup",
        event: "extractor_save_gradient_card_material_backup_failed",
        sessionId,
      });
    }
    throw error;
  }
}

/** `_create_new_material_candidate_snapshot()`: whether directories for this name already exist. */
async function newMaterialCandidatesExist(materialName: string, brand: string | null): Promise<boolean> {
  const root = materialFiles.MATERIALS_DIR;
  const tree = await MaterialTree.load(root);
  const stem = materialFiles.sanitizeMaterialDirname(materialName);
  const parent = brand === null ? root : joinPath(root, materialFiles.sanitizeMaterialDirname(brand));
  if (!tree.isDir(parent)) return false;
  return tree.children(parent).some((child) => {
    const name = baseName(child);
    return tree.isDir(child) && (name === stem || name.startsWith(`${stem}_`));
  });
}

/** Persist a computed gradient-card Stage A material archive. */
router.post("/save-gradient-card-material", {
  form: {
    session_id: t.str(),
    material_name: t.str(),
    target_directory_name: t.str().nullable().default(null),
    save_mode: t.str().default("merge"),
    brand: t.str().nullable().default(null),
  },
  response: GradientCardMaterialSaveResponse,
}, async ({ form }) => {
  const sessionId = form.session_id;
  const sessionData = sessionStore.get(sessionId);
  if (sessionData === null) throw new HTTPException(404, `Session ${sessionId} not found`);
  const cleanedMaterialName = pyStrip(form.material_name);
  if (!cleanedMaterialName) throw new HTTPException(422, "material_name is required");

  const isObject = (value: unknown): value is Item =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const paramsPayload = sessionData.gradient_card_stage_a_params;
  const fitSummary = sessionData.gradient_card_fit_summary;
  const materialSummary = sessionData.gradient_card_material_summary;
  const sourceSummary = sessionData.gradient_card_source_summary;
  if (!isObject(paramsPayload) || !isObject(fitSummary) || !isObject(materialSummary) || !isObject(sourceSummary)) {
    throw new HTTPException(400, "Session does not contain a computed gradient-card Stage A result");
  }

  let validatedSaveMode = pyStrip(form.save_mode).toLowerCase();
  if (validatedSaveMode !== "merge" && validatedSaveMode !== "override") validatedSaveMode = "merge";
  const target = form.target_directory_name;
  const existingDirectoryName = target !== null && pyStrip(target) ? pyStrip(target) : null;
  const cleanedBrand = form.brand !== null && pyStrip(form.brand) ? pyStrip(form.brand) : null;
  const ownsPrevious = existingDirectoryName !== null && await ownsCalibration("materials", existingDirectoryName);
  let candidatesExisted = false;
  if (existingDirectoryName !== null) await requireSavedMaterialDir(existingDirectoryName, sessionId);
  else candidatesExisted = await newMaterialCandidatesExist(cleanedMaterialName, cleanedBrand);

  let result;
  try {
    result = await saveStageAMaterialArchive({
      materialName: cleanedMaterialName,
      paramsPayload: structuredClone(paramsPayload),
      fitSummary: structuredClone(fitSummary),
      sourceSummary: structuredClone(sourceSummary),
      materialSummary: structuredClone(materialSummary),
      existingDirectoryName,
      saveMode: validatedSaveMode,
      brand: cleanedBrand,
    });
  } catch (error) {
    if (error instanceof FileNotFoundError) raiseGradientCardMaterialSaveClientError(error, 404, sessionId);
    if (error instanceof ValueError || error instanceof PyTypeError) {
      raiseGradientCardMaterialSaveClientError(error, 422, sessionId);
    }
    if (error instanceof OSError || error instanceof RuntimeError) {
      raiseInternalRouteError(error, {
        context: "Gradient card material save", event: "extractor_save_gradient_card_material_failed", sessionId,
      });
    }
    throw error;
  }

  const registrySession = `material:${crypto.randomUUID().replaceAll("-", "")}`;
  const summary = result.material_summary as Item;
  const verificationCount = Number(summary.verification_count || 1);
  const archiveName = baseName(result.archive_path);
  const directoryName = savedMaterialDirectoryName(
    summary, archiveName.includes(".") ? archiveName.slice(0, archiveName.lastIndexOf(".")) : archiveName,
  );
  const [materialId, stageAId] = await registerGradientCardMaterialFiles({
    registrySession,
    archivePath: result.archive_path,
    stageAParamsPath: result.stage_a_params_path,
    event: "extractor_save_gradient_card_material_registration_failed",
    sessionId,
  });
  log.info("Gradient card material saved", {
    event: "extractor_save_gradient_card_material_done",
    session_id: sessionId,
    material_name: cleanedMaterialName,
    directory_name: directoryName,
    verification_count: verificationCount,
    save_mode: validatedSaveMode,
    material_id: materialId,
  });
  const contribution = await captureCalibration("materials", directoryName, {
    newCalibration: ownsPrevious || (existingDirectoryName === null && !candidatesExisted),
  });
  return {
    status: "ok",
    message: verificationCount > 1
      ? `Gradient card verification saved successfully (${verificationCount} runs aggregated)`
      : "Gradient card material saved successfully",
    material_file_url: `/api/files/${materialId}`,
    stage_a_params_url: `/api/files/${stageAId}`,
    material_summary: publicMaterialResponseItem(summary),
    contribution: contribution as Item | null,
  };
});

// ==============================================================================================================
// Material workbench (material-dynamic): recipe preview and swatch, solver caches and candidate runtimes, colour
// suggestions, gamut coverage, cache overview and the dynamic-layer cache.
// Differences from the server version:
// - `require_local_app_origin` is not needed (only this page can reach the engine, see the file header).
// - The work that upstream runs in a thread or in the process pool runs as "material_workbench.*" compute tasks
//   (api/workers/material_workbench_workers.ts); metadata reads, lookups and chart payloads run here, as upstream
//   runs them in the request. `_RUNTIME_BUILD_GLOBAL_SEMAPHORE` and the per-key runtime build locks are kept per
//   engine (one tab), not across tabs.
// - A save OSError of /material-solver-cache/build reaches the route as a RuntimeError (same 500 answer).
// - The gamut and dynamic-cache tasks get the material library root ("materials") and the default cache root
//   (null; upstream passes the parent of its default cache directory, which means the same directory).
// - cache_file_size_bytes is the size of this engine's .npz, which differs from upstream's (core/material_cache.ts).
// - Integers above 2 ** 53 (total_combinations, estimated_peak_bytes of very large palettes) lose precision in the
//   JSON answer, like every int field of this engine.
// ==============================================================================================================
import { CoreValidationError } from "../../core/errors";
import {
  ALLOWED_GRID_RESOLUTIONS, DEFAULT_GRID_RESOLUTION, cacheFilePath, deleteCachedEntry, describePalette,
  exhaustiveCacheBuildPolicy, listCachedEntries, loadMaterialSolverCache, loadMaterialSolverCacheWithFallback,
  validateExhaustiveCacheBuild,
} from "../../core/material_cache";
import {
  type DynamicLayerCacheOverview, type DynamicLayerCachePrepareResult, describeDynamicLayerCaches,
  describeFixedLayerCaches, dynamicOverviewIsReady,
} from "../../core/material_cache_overview";
import {
  type MaterialSolverCacheDetails, buildMaterialCacheDetails, buildMaterialRuntimeDetails,
} from "../../core/material_cache_visualization";
import {
  DEFAULT_CANDIDATE_BUILD_WORKERS, DEFAULT_PERSISTED_CANDIDATE_BUDGET, MAX_PERSISTED_CANDIDATE_BUDGET,
  type MaterialCandidateRuntimeMetadata, deleteMaterialCandidateRuntime, loadMaterialCandidateRuntime,
  loadMaterialCandidateRuntimeMetadata,
} from "../../core/material_candidate_cache";
import {
  ALLOWED_LAYER_HEIGHTS_MM, type ColorSuggestion, DEFAULT_SUGGEST_MIN_SPACING, DEFAULT_SUGGEST_TOP_K,
  MAX_LAYER_COUNT as SOLVER_MAX_LAYER_COUNT, MIN_LAYER_COUNT as SOLVER_MIN_LAYER_COUNT,
  MITM_MAX_LAYER_COUNT as SOLVER_MITM_MAX_LAYER_COUNT, type MaterialParams, predictMaterialRecipeSrgb,
} from "../../core/material_color_solver";
import { DynamicMaterialCandidateError } from "../../core/material_dynamic_errors";
import {
  type GamutContributionResult, type GamutCoverageResult, type MatchAccuracy, SRGB_COVERAGE_CELL_SIZE,
  type SrgbCoverage, srgbCoveragePercent,
} from "../../core/material_gamut_coverage";
import { loadMultipleMaterials } from "../../core/material_lut_synthesis";
import { type MaterialRecipeSwatchItem, generateMaterialRecipeSwatch } from "../../core/material_recipe_swatch";
import { nativeOpenCV } from "../../core/native_reference";
import { KeyError, isMemoryError } from "../../engine/errors";
import { readLargeFile } from "../../engine/large_files";
import { formatFixed, pyBool, pyFloatValue, pyIntNumber, pyRepr } from "../../lib/py_builtins";
import { floatRepr, pyJsonDumps } from "../../lib/python_json";
import { workerPool } from "../dependencies";
import { previewSessionExpired, toHttpException } from "../errors";
import { validateExportDeviceSelection } from "../export_device_validation";
import {
  MaterialCacheOverviewResponse, MaterialColorSuggestionsResponse, MaterialDynamicCacheDeleteResponse,
  MaterialDynamicCachePrepareResponse, MaterialGamutContributionsResponse, MaterialGamutCoverageResponse,
  MaterialRecipePreviewResponse, MaterialSolverCacheBuildResponse, MaterialSolverCacheDeleteResponse,
  MaterialSolverCacheDetailsResponse, MaterialSolverCacheListResponse, MaterialSolverCacheStatusResponse,
  MaterialSolverRuntimeBuildResponse, MaterialSolverRuntimeDeleteResponse, MaterialSolverRuntimeDetailsResponse,
  MaterialSolverRuntimeStatusResponse,
} from "../schemas/responses";
import {
  MaterialRecipePreviewRequest, MaterialRecipeSwatchRequest, MaterialRecipeSwatchResponse,
} from "../schemas/single_stage";
import type { MaterialWorkbenchParams } from "../workers/material_workbench_workers";
import { MATERIALS_DIR as WORKBENCH_MATERIALS_DIR } from "../../core/single_stage/material_files";

export const MATERIAL_SWATCH_EXPORT_TTL_SECONDS = 8 * 60 * 60;
export const MATERIAL_SOLVER_CACHE_LIST_FAILED_DETAIL =
  "Material solver caches could not be listed. Check cache storage and try again.";
export const MATERIAL_SOLVER_CACHE_BUILD_FAILED_DETAIL =
  "Material solver cache could not be built. Check material inputs and cache storage, then try again.";
export const MATERIAL_SOLVER_RUNTIME_BUILD_FAILED_DETAIL =
  "Material solver runtime could not be built. Check material inputs and cache storage, then try again.";
export const MATERIAL_SWATCH_EXPORT_FAILED_DETAIL =
  "Material swatch export failed. Check the selected material recipes and export settings, then try again.";
export const MATERIAL_GAMUT_FAILED_DETAIL =
  "Gamut coverage could not be computed. Check the selected materials and cache storage, then try again.";
export const MATERIAL_DYNAMIC_CACHE_FAILED_DETAIL =
  "The dynamic layer cache could not be updated. Check the selected materials and cache storage, then try again.";
const MATERIAL_COMPUTE_QUEUE_TIMEOUT_MS = 30_000;
const MATERIAL_COMPUTE_POLL_MS = 50;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `threading.BoundedSemaphore(1)` / `threading.Lock` for async callers: acquire polls like upstream's queue. */
class BuildSlot {
  private busy = false;

  tryAcquire(): boolean {
    if (this.busy) return false;
    this.busy = true;
    return true;
  }

  async acquire(): Promise<void> {
    while (!this.tryAcquire()) await sleep(MATERIAL_COMPUTE_POLL_MS);
  }

  release(): void {
    this.busy = false;
  }
}

/** `_RUNTIME_BUILD_GLOBAL_SEMAPHORE`: at most one heavy material build at a time. */
const runtimeBuildGlobalSemaphore = new BuildSlot();
/** `_RUNTIME_BUILD_LOCKS` */
const runtimeBuildLocks = new Map<string, BuildSlot>();

const rgbHex = (rgb: ArrayLike<number>) =>
  `#${Array.from(rgb, (c) => Math.trunc(c).toString(16).toUpperCase().padStart(2, "0")).join("")}`;

/** `_parse_material_directory_names()` */
function parseMaterialDirectoryNames(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = pyJsonLoads(raw);
  } catch (error) {
    if (error instanceof JSONDecodeError) throw new HTTPException(422, `Invalid material_directory_names JSON: ${error.message}`);
    throw error;
  }
  if (!Array.isArray(parsed) || !parsed.every((name) => typeof name === "string" && pyStrip(name))) {
    throw new HTTPException(422, "material_directory_names must be a JSON array of non-empty strings");
  }
  const cleaned = (parsed as string[]).map((name) => pyStrip(name));
  if (cleaned.length === 0) throw new HTTPException(422, "material_directory_names must contain at least one entry");
  return cleaned;
}

/** `_validate_cache_parameters()` */
function validateCacheParameters(layerCount: number, layerHeightMm: number, substrate: string): void {
  if (layerCount < SOLVER_MIN_LAYER_COUNT || layerCount > SOLVER_MAX_LAYER_COUNT) {
    throw new HTTPException(422,
      `layer_count must be in [${SOLVER_MIN_LAYER_COUNT}, ${SOLVER_MAX_LAYER_COUNT}], got ${layerCount}`);
  }
  if (!ALLOWED_LAYER_HEIGHTS_MM.includes(layerHeightMm)) {
    throw new HTTPException(422,
      `layer_height_mm must be one of [${ALLOWED_LAYER_HEIGHTS_MM.map(floatRepr).join(", ")}], ` +
      `got ${floatRepr(layerHeightMm)}`);
  }
  if (substrate !== "white" && substrate !== "black") {
    throw new HTTPException(422, `substrate must be 'white' or 'black', got ${pyRepr(substrate)}`);
  }
}

/** `_validate_grid_resolution()` */
function validateGridResolution(gridResolution: number): void {
  if (!ALLOWED_GRID_RESOLUTIONS.includes(Math.trunc(gridResolution))) {
    throw new HTTPException(422,
      `grid_resolution must be one of [${ALLOWED_GRID_RESOLUTIONS.join(", ")}], got ${gridResolution}`);
  }
}

/** `_load_palette_or_raise()` */
async function loadPaletteOrRaise(directoryNames: readonly string[]): Promise<MaterialParams[]> {
  try {
    return await loadMultipleMaterials(directoryNames);
  } catch (error) {
    if (error instanceof FileNotFoundError) throw new HTTPException(404, error.message);
    if (error instanceof ValueError || error instanceof PyTypeError) throw new HTTPException(422, error.message);
    throw error;
  }
}

/** `metadata.get(key, fallback)` */
const metaGet = (metadata: Item, key: string, fallback: unknown = null): unknown =>
  (Object.hasOwn(metadata, key) ? metadata[key] : fallback);

/** `metadata[key]` */
function metaItem(metadata: Item, key: string): unknown {
  if (!Object.hasOwn(metadata, key)) throw new KeyError(key);
  return metadata[key];
}

function canonicalDirectoryNames(metadata: Item): string[] {
  const canonical = metaGet(metadata, "canonical_materials");
  const entries = pyBool(canonical) && Array.isArray(canonical) ? canonical : [];
  return entries
    .filter((entry): entry is Item => entry !== null && typeof entry === "object" && !Array.isArray(entry) &&
      pyBool(metaGet(entry as Item, "directory_name")))
    .map((entry) => String(entry.directory_name));
}

/** `_cache_entry_from_metadata()` */
function cacheEntryFromMetadata(metadata: Item, cacheFileSizeBytes: number): Item {
  return {
    palette_hash: String(metaItem(metadata, "cache_id")),
    material_directory_names: canonicalDirectoryNames(metadata),
    layer_count: pyIntNumber(metaGet(metadata, "layer_count", 0)),
    layer_height_mm: pyFloatValue(metaGet(metadata, "layer_height_mm", 0.0)),
    substrate: String(metaGet(metadata, "substrate", "white")),
    grid_resolution: pyIntNumber(metaGet(metadata, "grid_resolution", DEFAULT_GRID_RESOLUTION)),
    total_combinations: pyIntNumber(metaGet(metadata, "total_combinations", 0)),
    valid_cell_count: pyIntNumber(metaGet(metadata, "valid_cell_count", 0)),
    total_cell_count: pyIntNumber(metaGet(metadata, "total_cell_count", 0)),
    mean_delta_e: pyFloatValue(metaGet(metadata, "mean_delta_e", 0.0)),
    max_delta_e: pyFloatValue(metaGet(metadata, "max_delta_e", 0.0)),
    build_time_seconds: pyFloatValue(metaGet(metadata, "build_time_seconds", 0.0)),
    built_at: metaGet(metadata, "built_at"),
    cache_file_size_bytes: Math.trunc(cacheFileSizeBytes),
  };
}

/** `_validate_candidate_budget()` */
function validateCandidateBudget(candidateBudget: number): void {
  if (candidateBudget <= 0 || candidateBudget > MAX_PERSISTED_CANDIDATE_BUDGET) {
    throw new HTTPException(422,
      `candidate_budget must be in [1, ${MAX_PERSISTED_CANDIDATE_BUDGET}], got ${candidateBudget}`);
  }
}

/** `_runtime_entry_from_metadata()` */
function runtimeEntryFromMetadata(metadata: Item, cacheFileSizeBytes: number): Item {
  const inverseRaw = metaGet(metadata, "inverse_refinement");
  const inverse = (pyBool(inverseRaw) ? inverseRaw : {}) as Item;
  return {
    palette_hash: String(metaItem(metadata, "cache_id")),
    material_directory_names: canonicalDirectoryNames(metadata),
    layer_count: pyIntNumber(metaGet(metadata, "layer_count", 0)),
    layer_height_mm: pyFloatValue(metaGet(metadata, "layer_height_mm", 0.0)),
    substrate: String(metaGet(metadata, "substrate", "white")),
    mode: String(metaGet(metadata, "mode", "candidate_hybrid")),
    candidate_budget: pyIntNumber(metaGet(metadata, "candidate_budget", 0)),
    candidate_count: pyIntNumber(metaGet(metadata, "candidate_count", metaGet(metadata, "valid_cell_count", 0))),
    candidate_pool_multiplier: pyIntNumber(metaGet(metadata, "candidate_pool_multiplier", 8)),
    batch_recipe_count: pyIntNumber(metaGet(metadata, "batch_recipe_count", 0)),
    lab_grid_resolution: pyIntNumber(metaGet(metadata, "lab_grid_resolution", metaGet(metadata, "grid_resolution", 64))),
    seed: pyIntNumber(metaGet(metadata, "seed", 0)),
    inverse_refinement_enabled: pyBool(metaGet(inverse, "enabled", false)),
    built_at: metaGet(metadata, "built_at"),
    cache_file_size_bytes: Math.trunc(cacheFileSizeBytes),
  };
}

/** `_runtime_entry_from_metadata_record()` */
const runtimeEntryFromMetadataRecord = (record: MaterialCandidateRuntimeMetadata): Item =>
  runtimeEntryFromMetadata(record.metadata as Item, record.cacheFileSizeBytes);

/** `_palette_cache_identity()` */
async function paletteCacheIdentity(materials: readonly MaterialParams[]): Promise<string> {
  return pyJsonDumps(await describePalette(materials), { sortKeys: true, separators: [",", ":"] });
}

/** `_runtime_build_key()` (`f"{layer_height_mm:.12g}"` only names the key; String() names it as well). */
const runtimeBuildKey = (
  paletteHash: string, layerCount: number, layerHeightMm: number, substrate: string, candidateBudget: number,
) => JSON.stringify([paletteHash, Math.trunc(layerCount), String(layerHeightMm), substrate, Math.trunc(candidateBudget)]);

/** `_get_runtime_build_lock()` */
function getRuntimeBuildLock(key: string): BuildSlot {
  let lock = runtimeBuildLocks.get(key);
  if (lock === undefined) {
    lock = new BuildSlot();
    runtimeBuildLocks.set(key, lock);
  }
  return lock;
}

/** Size of a saved large file, or 0 (`npz_path.stat().st_size` with `except OSError: 0`). */
async function savedFileSize(key: string): Promise<number> {
  try {
    return (await readLargeFile(key))?.record.size ?? 0;
  } catch (error) {
    if (error instanceof OSError) return 0;
    throw error;
  }
}

/** The chart fields of the LUT details response (`_chart_response_fields()`). */
function chartResponseFields(details: MaterialSolverCacheDetails): Item {
  return {
    coverage_stats: details.coverage_stats,
    lab_points: details.lab_points,
    lab_points_3d: details.lab_points_3d,
    lab_hull: details.lab_hull.map(([x, y]) => ({ x, y })),
    rgb_points: details.rgb_points,
  };
}

const workbenchErrorFields = (error: unknown) => (error instanceof Error
  ? { error_type: error.name.replace(/^Py/, ""), error_message: error.message }
  : { error_type: typeof error, error_message: String(error) });

const cacheForm = {
  material_directory_names: t.str(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str().default("white"),
  grid_resolution: t.int().default(DEFAULT_GRID_RESOLUTION),
};

const runtimeForm = {
  material_directory_names: t.str(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str().default("white"),
  candidate_budget: t.int().default(DEFAULT_PERSISTED_CANDIDATE_BUDGET),
};

const maxPointsField = () => t.int().ge(128).le(50000).default(8000);

// ---- recipe preview and swatch ----

/** Forward-simulate a stacked-material recipe to predict its visible color. */
router.post("/material-recipe-preview", {
  body: MaterialRecipePreviewRequest, response: MaterialRecipePreviewResponse,
}, async ({ body: payload }) => {
  const materials = await loadPaletteOrRaise(payload.directory_names);
  const recipe = Int32Array.from(materials, (_, index) => index);
  const predictedRgb = [...predictMaterialRecipeSrgb(recipe, materials, payload.layer_height_mm, payload.substrate)];
  const predictedHex = rgbHex(predictedRgb);
  const layers = materials.map((mat, index) => {
    const rgb = [...mat.estimated_rgb.slice(0, 3)];
    return {
      layer_index: index, directory_name: mat.directory_name, material_name: mat.name, estimated_rgb: rgb,
      estimated_hex: rgbHex(rgb),
    };
  });
  log.info("Material recipe preview computed", {
    event: "extractor_material_recipe_preview_done", layer_count: materials.length,
    layer_height_mm: payload.layer_height_mm, substrate: payload.substrate, predicted_hex: predictedHex,
  });
  return {
    status: "ok", layer_count: materials.length, layer_height_mm: payload.layer_height_mm,
    substrate: payload.substrate, predicted_rgb: predictedRgb, predicted_hex: predictedHex, layers,
  };
});

/** Generate a 3MF swatch file from collected material-archive recipes. */
router.post("/generate-material-swatch", {
  body: MaterialRecipeSwatchRequest, response: MaterialRecipeSwatchResponse,
}, async ({ body: payload, request }) => {
  await validateExportDeviceSelection({
    printerId: payload.printer_id, slicer: payload.slicer, nozzleSize: payload.nozzle_size,
    deviceProfileId: payload.device_profile_id, buildPlateId: payload.build_plate_id,
    custom3mfTemplateId: payload.custom_3mf_template_id,
  });
  const items: MaterialRecipeSwatchItem[] = [];
  for (const recipeRequest of payload.recipes) {
    const materials = await loadPaletteOrRaise(recipeRequest.directory_names);
    items.push({
      directory_names: recipeRequest.directory_names,
      material_names: materials.map((m) => m.name),
      material_hexes: materials.map((m) => rgbHex(m.estimated_rgb.slice(0, 3))),
      result_hex: recipeRequest.result_hex,
      layer_height_mm: recipeRequest.layer_height_mm,
      substrate: recipeRequest.substrate,
      material_types: materials.map((material) => material.material_type),
    });
  }

  let outputPath: string | null;
  let legendImg: Awaited<ReturnType<typeof generateMaterialRecipeSwatch>>[1];
  let statusMsg: string;
  let outputFilename: string | null;
  try {
    [outputPath, legendImg, statusMsg, outputFilename] = await generateMaterialRecipeSwatch(items, {
      blockSizeMm: payload.block_size_mm, gapMm: payload.gap_mm, cols: payload.cols,
      structureMode: payload.structure_mode, printerId: payload.printer_id, slicer: payload.slicer,
      nozzleSize: payload.nozzle_size, deviceProfileId: payload.device_profile_id, buildPlateId: payload.build_plate_id,
    });
  } catch (error) {
    if (error instanceof CoreValidationError) throw toHttpException(error, "Material recipe swatch export");
    throw error;
  }
  if (!outputPath) {
    log.warning("Material recipe swatch export failed", {
      event: "extractor_material_swatch_failed", recipe_count: items.length, status_code: 500,
      error_type: "MaterialSwatchGenerationFailed", error_message: statusMsg || "Material swatch generation failed",
    });
    throw new HTTPException(500, MATERIAL_SWATCH_EXPORT_FAILED_DETAIL);
  }

  const requestId = request.headers.get("x-request-id");
  const uniqueSuffix = crypto.randomUUID().replaceAll("-", "");
  const sid = requestId ? `material-recipe-swatch:${requestId}:${uniqueSuffix}` : `material-recipe-swatch:${uniqueSuffix}`;
  let previewUrl: string | null = null;
  let downloadId: string;
  const isRegistrationError = (error: unknown) =>
    error instanceof OSError || error instanceof RuntimeError || error instanceof ValueError || error instanceof PyTypeError;
  try {
    downloadId = await fileRegistry.registerPath(sid, outputPath, outputFilename ?? undefined, {
      ttlSeconds: MATERIAL_SWATCH_EXPORT_TTL_SECONDS,
    });
  } catch (error) {
    if (!isRegistrationError(error)) throw error;
    // `_rollback_swatch_registration()` with no registered files: remove the generated file.
    await removePathSafely(outputPath);
    raiseFileRegistrationError(error, {
      context: "Material swatch file registration", event: "extractor_material_swatch_registration_failed",
      sessionId: sid,
    });
  }

  if (legendImg !== null) {
    try {
      const previewId = await fileRegistry.registerBytes(sid, encodePng(legendImg), "material_swatch_legend.png", {
        ttlSeconds: MATERIAL_SWATCH_EXPORT_TTL_SECONDS,
      });
      previewUrl = `/api/files/${previewId}`;
    } catch (error) {
      if (!isRegistrationError(error)) throw error;
      log.warning("Material swatch preview registration failed", {
        event: "extractor_material_swatch_registration_failed", context: "Material swatch preview registration",
        ...workbenchErrorFields(error), registration_stage: "preview", download_id: downloadId,
        recipe_count: items.length, session_id: sid,
      });
    }
  }
  log.info("Material recipe swatch generated", {
    event: "extractor_material_swatch_done", recipe_count: items.length, download_id: downloadId,
    block_size_mm: payload.block_size_mm, gap_mm: payload.gap_mm, cols: payload.cols,
  });
  return {
    status: "ok", message: statusMsg, download_url: `/api/files/${downloadId}`, preview_url: previewUrl,
    recipe_count: items.length,
  };
});

// ---- exhaustive solver caches ----

/** List every persisted solver-cache entry with its metadata. */
router.get("/material-solver-caches", { response: MaterialSolverCacheListResponse }, async () => {
  let rawEntries: Item[];
  try {
    rawEntries = (await listCachedEntries()) as Item[];
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError) {
      log.error("Material solver cache list failed", {
        event: "material_solver_cache_list_failed", ...workbenchErrorFields(error),
      });
      throw withCause(new HTTPException(500, MATERIAL_SOLVER_CACHE_LIST_FAILED_DETAIL), error);
    }
    throw error;
  }
  const entries = rawEntries.map((entry) =>
    cacheEntryFromMetadata(entry, pyIntNumber(metaGet(entry, "cache_file_size_bytes", 0))));
  return { status: "ok", message: `Loaded ${entries.length} cache entries`, entries };
});

/** Check whether a cache exists for the given palette & parameters. */
router.post("/material-solver-cache/status", {
  form: cacheForm, response: MaterialSolverCacheStatusResponse,
}, async ({ form }) => {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  validateCacheParameters(form.layer_count, form.layer_height_mm, form.substrate);
  validateGridResolution(form.grid_resolution);
  const materials = await loadPaletteOrRaise(dirNames);
  let paletteHash = await paletteCacheIdentity(materials);
  const [cache, actualGrid] = await loadMaterialSolverCacheWithFallback(
    materials, form.layer_count, form.layer_height_mm, form.substrate, { gridResolution: form.grid_resolution },
  );
  if (cache !== null) paletteHash = String(metaItem(cache.metadata as Item, "cache_id"));
  const npzKey = await cacheFilePath(materials, form.layer_count, form.layer_height_mm, form.substrate, {
    gridResolution: cache !== null && actualGrid !== null ? actualGrid : form.grid_resolution,
  });
  log.info("Material solver cache status checked", {
    event: "material_solver_cache_status_done", cached: cache !== null, palette_hash: paletteHash,
    material_count: dirNames.length, layer_count: form.layer_count, layer_height_mm: form.layer_height_mm,
    substrate: form.substrate, grid_resolution: form.grid_resolution, actual_grid_resolution: actualGrid,
  });
  const common = {
    status: "ok", build_policy: exhaustiveCacheBuildPolicy(dirNames.length, form.layer_count),
    palette_hash: paletteHash, layer_count: form.layer_count, layer_height_mm: form.layer_height_mm,
    substrate: form.substrate,
  };
  if (cache === null) return { ...common, message: "No cache found for this combination", cached: false, entry: null };
  const entry = cacheEntryFromMetadata(cache.metadata as Item, await savedFileSize(npzKey));
  return { ...common, message: "Cache found", cached: true, entry };
});

/** Build an admitted exhaustive cache; larger searches use candidate runtimes. */
router.post("/material-solver-cache/build", {
  form: cacheForm, response: MaterialSolverCacheBuildResponse,
}, async ({ form }) => {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  validateCacheParameters(form.layer_count, form.layer_height_mm, form.substrate);
  try {
    validateExhaustiveCacheBuild(dirNames.length, form.layer_count);
  } catch (error) {
    if (error instanceof ValueError) throw new HTTPException(422, error.message);
    throw error;
  }
  validateGridResolution(form.grid_resolution);
  const materials = await loadPaletteOrRaise(dirNames);
  const totalCombinations = dirNames.length ** form.layer_count;
  log.info("Material solver cache build started", {
    event: "material_solver_cache_build_started", material_count: dirNames.length, layer_count: form.layer_count,
    total_combinations: totalCombinations, grid_resolution: form.grid_resolution,
  });

  let built;
  try {
    await runtimeBuildGlobalSemaphore.acquire();
    try {
      built = await workerPool.submit("material_workbench.material_solver_cache_build", {
        materials, layer_count: form.layer_count, layer_height_mm: form.layer_height_mm, substrate: form.substrate,
        grid_resolution: form.grid_resolution,
      });
    } finally {
      runtimeBuildGlobalSemaphore.release();
    }
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError) {
      log.warning("Material solver cache build rejected", {
        event: "material_solver_cache_build_failed", ...workbenchErrorFields(error), material_count: dirNames.length,
        layer_count: form.layer_count, total_combinations: totalCombinations,
      });
      throw new HTTPException(422, error.message);
    }
    if (error instanceof RuntimeError || isMemoryError(error)) {
      log.error("Material solver cache build failed", {
        event: "material_solver_cache_build_failed", ...workbenchErrorFields(error), material_count: dirNames.length,
        layer_count: form.layer_count, layer_height_mm: form.layer_height_mm, substrate: form.substrate,
        grid_resolution: form.grid_resolution,
      });
      throw withCause(new HTTPException(500, MATERIAL_SOLVER_CACHE_BUILD_FAILED_DETAIL), error);
    }
    throw error;
  }

  const entry = cacheEntryFromMetadata(built.metadata, built.cache_file_size_bytes);
  log.info("Material solver cache built", {
    event: "material_solver_cache_build_done", material_count: dirNames.length, layer_count: form.layer_count,
    layer_height_mm: form.layer_height_mm, substrate: form.substrate, grid_resolution: form.grid_resolution,
    valid_cell_count: entry.valid_cell_count, total_cell_count: entry.total_cell_count,
    mean_delta_e: entry.mean_delta_e, cache_file_size_bytes: entry.cache_file_size_bytes,
  });
  return {
    status: "ok",
    message: `Built material solver cache for ${dirNames.length} materials, N=${form.layer_count}, ` +
      `t=${floatRepr(form.layer_height_mm)} mm, substrate=${form.substrate} ` +
      `(${entry.valid_cell_count}/${entry.total_cell_count} cells, ` +
      `mean ΔE=${formatFixed(entry.mean_delta_e as number, 2)})`,
    entry,
  };
});

/** Delete a persisted solver cache entry. */
router.post("/material-solver-cache/delete", {
  form: cacheForm, response: MaterialSolverCacheDeleteResponse,
}, async ({ form }) => {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  validateCacheParameters(form.layer_count, form.layer_height_mm, form.substrate);
  validateGridResolution(form.grid_resolution);
  const materials = await loadPaletteOrRaise(dirNames);
  const paletteHash = await paletteCacheIdentity(materials);
  const deleted = await deleteCachedEntry(materials, form.layer_count, form.layer_height_mm, form.substrate, {
    gridResolution: form.grid_resolution,
  });
  log.info("Material solver cache delete checked", {
    event: "material_solver_cache_delete_done", deleted, palette_hash: paletteHash, material_count: dirNames.length,
    layer_count: form.layer_count, layer_height_mm: form.layer_height_mm, substrate: form.substrate,
    grid_resolution: form.grid_resolution,
  });
  return {
    status: "ok", message: deleted ? "Cache deleted" : "No cache entry found for the given parameters", deleted,
    palette_hash: paletteHash, layer_count: form.layer_count, layer_height_mm: form.layer_height_mm,
    substrate: form.substrate,
  };
});

// ---- candidate runtimes ----

/** Check whether a persisted hybrid candidate runtime exists. */
router.post("/material-solver-runtime/status", {
  form: runtimeForm, response: MaterialSolverRuntimeStatusResponse,
}, async ({ form }) => {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  validateCacheParameters(form.layer_count, form.layer_height_mm, form.substrate);
  validateCandidateBudget(form.candidate_budget);
  const materials = await loadPaletteOrRaise(dirNames);
  let paletteHash = await paletteCacheIdentity(materials);
  const record = await loadMaterialCandidateRuntimeMetadata(
    materials, form.layer_count, form.layer_height_mm, form.substrate, { candidateBudget: form.candidate_budget },
  );
  if (record !== null) paletteHash = String(metaItem(record.metadata as Item, "cache_id"));
  log.info("Material solver runtime status checked", {
    event: "material_solver_runtime_status_done", cached: record !== null, palette_hash: paletteHash,
    material_count: dirNames.length, layer_count: form.layer_count, layer_height_mm: form.layer_height_mm,
    substrate: form.substrate, candidate_budget: form.candidate_budget,
  });
  const common = {
    status: "ok", palette_hash: paletteHash, layer_count: form.layer_count, layer_height_mm: form.layer_height_mm,
    substrate: form.substrate, candidate_budget: form.candidate_budget,
  };
  if (record === null) {
    return { ...common, message: "No hybrid runtime found for this combination", cached: false, entry: null };
  }
  return { ...common, message: "Hybrid runtime found", cached: true, entry: runtimeEntryFromMetadataRecord(record) };
});

/** Build and persist a hybrid candidate runtime. */
router.post("/material-solver-runtime/build", {
  form: runtimeForm, response: MaterialSolverRuntimeBuildResponse,
}, async ({ form }) => {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  validateCacheParameters(form.layer_count, form.layer_height_mm, form.substrate);
  validateCandidateBudget(form.candidate_budget);
  const materials = await loadPaletteOrRaise(dirNames);
  const paletteHash = await paletteCacheIdentity(materials);
  const buildKey = runtimeBuildKey(
    paletteHash, form.layer_count, form.layer_height_mm, form.substrate, form.candidate_budget);
  const loadExistingMetadata = () => loadMaterialCandidateRuntimeMetadata(
    materials, form.layer_count, form.layer_height_mm, form.substrate, { candidateBudget: form.candidate_budget },
  );

  /** `_run_build_or_reuse()` */
  const runBuildOrReuse = async (): Promise<[Item, boolean]> => {
    const keyLock = getRuntimeBuildLock(buildKey);
    await keyLock.acquire();
    try {
      let record = await loadExistingMetadata();
      if (record !== null) return [runtimeEntryFromMetadataRecord(record), false];
      await runtimeBuildGlobalSemaphore.acquire();
      try {
        record = await loadExistingMetadata();
        if (record !== null) return [runtimeEntryFromMetadataRecord(record), false];
        const built = await workerPool.submit("material_workbench.material_solver_runtime_build", {
          materials, layer_count: form.layer_count, layer_height_mm: form.layer_height_mm, substrate: form.substrate,
          candidate_budget: form.candidate_budget,
        }, { maxThreads: DEFAULT_CANDIDATE_BUILD_WORKERS });
        return [runtimeEntryFromMetadata(built.metadata, built.cache_file_size_bytes), true];
      } finally {
        runtimeBuildGlobalSemaphore.release();
      }
    } finally {
      keyLock.release();
    }
  };

  const totalCombinations = dirNames.length ** form.layer_count;
  log.info("Material solver runtime build started", {
    event: "material_solver_runtime_build_started", material_count: dirNames.length, layer_count: form.layer_count,
    total_combinations: totalCombinations, candidate_budget: form.candidate_budget,
  });
  let entry: Item;
  let built: boolean;
  try {
    [entry, built] = await runBuildOrReuse();
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError) {
      log.warning("Material solver runtime build rejected", {
        event: "material_solver_runtime_build_failed", ...workbenchErrorFields(error), material_count: dirNames.length,
        layer_count: form.layer_count, total_combinations: totalCombinations,
      });
      throw new HTTPException(422, error.message);
    }
    if (error instanceof RuntimeError || isMemoryError(error)) {
      log.error("Material solver runtime build failed", {
        event: "material_solver_runtime_build_failed", ...workbenchErrorFields(error), material_count: dirNames.length,
        layer_count: form.layer_count, layer_height_mm: form.layer_height_mm, substrate: form.substrate,
        candidate_budget: form.candidate_budget,
      });
      throw withCause(new HTTPException(500, MATERIAL_SOLVER_RUNTIME_BUILD_FAILED_DETAIL), error);
    }
    throw error;
  }
  log.info("Material solver runtime build checked", {
    event: "material_solver_runtime_build_done", built, material_count: dirNames.length, layer_count: form.layer_count,
    layer_height_mm: form.layer_height_mm, substrate: form.substrate, candidate_budget: form.candidate_budget,
    candidate_count: entry.candidate_count, cache_file_size_bytes: entry.cache_file_size_bytes,
  });
  const head = built
    ? `Built hybrid material solver runtime for ${dirNames.length} materials`
    : `Hybrid material solver runtime already exists for ${dirNames.length} materials`;
  return {
    status: "ok",
    message: `${head}, N=${form.layer_count}, t=${floatRepr(form.layer_height_mm)} mm, ` +
      `substrate=${form.substrate}, budget=${form.candidate_budget} (${entry.candidate_count} candidates)`,
    entry,
  };
});

/** Delete a persisted hybrid candidate runtime entry. */
router.post("/material-solver-runtime/delete", {
  form: runtimeForm, response: MaterialSolverRuntimeDeleteResponse,
}, async ({ form }) => {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  validateCacheParameters(form.layer_count, form.layer_height_mm, form.substrate);
  validateCandidateBudget(form.candidate_budget);
  const materials = await loadPaletteOrRaise(dirNames);
  const paletteHash = await paletteCacheIdentity(materials);
  const deleted = await deleteMaterialCandidateRuntime(
    materials, form.layer_count, form.layer_height_mm, form.substrate, { candidateBudget: form.candidate_budget },
  );
  log.info("Material solver runtime delete checked", {
    event: "material_solver_runtime_delete_done", deleted, palette_hash: paletteHash, material_count: dirNames.length,
    layer_count: form.layer_count, layer_height_mm: form.layer_height_mm, substrate: form.substrate,
    candidate_budget: form.candidate_budget,
  });
  return {
    status: "ok",
    message: deleted ? "Hybrid runtime deleted" : "No hybrid runtime entry found for the given parameters",
    deleted, palette_hash: paletteHash, layer_count: form.layer_count, layer_height_mm: form.layer_height_mm,
    substrate: form.substrate, candidate_budget: form.candidate_budget,
  };
});

/** Return a LUT-details-shaped payload for a built hybrid runtime. */
router.post("/material-solver-runtime/details", {
  form: { ...runtimeForm, max_points: maxPointsField() }, response: MaterialSolverRuntimeDetailsResponse,
}, async ({ form }) => {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  validateCacheParameters(form.layer_count, form.layer_height_mm, form.substrate);
  validateCandidateBudget(form.candidate_budget);
  const materials = await loadPaletteOrRaise(dirNames);
  const runtime = await loadMaterialCandidateRuntime(
    materials, form.layer_count, form.layer_height_mm, form.substrate, { candidateBudget: form.candidate_budget },
  );
  if (runtime === null) {
    throw new HTTPException(404,
      "No hybrid runtime found for this combination. Build the runtime first via /material-solver-runtime/build.");
  }
  const details = buildMaterialRuntimeDetails(runtime, { maxPoints: form.max_points });
  const paletteHash = String(metaItem(runtime.metadata as Item, "cache_id"));
  log.info("Material solver runtime details rendered", {
    event: "material_solver_runtime_details_done", palette_hash: paletteHash, material_count: dirNames.length,
    layer_count: form.layer_count, layer_height_mm: form.layer_height_mm, substrate: form.substrate,
    candidate_budget: form.candidate_budget, candidate_count: details.candidate_count,
    plotted_point_count: details.coverage_stats.plotted_point_count,
  });
  return {
    status: "ok", message: `Runtime details for ${dirNames.length} materials, budget=${form.candidate_budget}`,
    palette_hash: paletteHash, material_directory_names: [...dirNames], layer_count: form.layer_count,
    layer_height_mm: form.layer_height_mm, substrate: form.substrate, grid_resolution: details.grid_resolution,
    valid_cell_count: details.valid_cell_count, total_cell_count: details.total_cell_count,
    candidate_budget: details.candidate_budget, candidate_count: details.candidate_count,
    ...chartResponseFields(details),
  };
});

// ---- colour suggestions ----

/** `_parse_target_hex()`: the lowercase hex without "#" and the colour. */
function parseTargetHex(raw: string): [string, [number, number, number]] {
  let cleaned = pyLower(pyStrip(raw).replace(/^#+/, ""));
  if (cleaned.length === 3) cleaned = [...cleaned].map((ch) => ch + ch).join("");
  if (cleaned.length !== 6 || [...cleaned].some((c) => !"0123456789abcdef".includes(c))) {
    throw new HTTPException(422, `target_hex must be #RRGGBB or #RGB, got ${pyRepr(raw)}`);
  }
  return [cleaned, [0, 2, 4].map((i) => parseInt(cleaned.slice(i, i + 2), 16)) as [number, number, number]];
}

/** `_validate_suggest_parameters()` */
function validateSuggestParameters(topK: number, minSpacing: number): void {
  if (topK <= 0 || topK > 100) throw new HTTPException(422, `top_k must be in [1, 100], got ${topK}`);
  if (minSpacing < 0.0 || minSpacing > 50.0) {
    throw new HTTPException(422, `min_spacing must be in [0, 50], got ${floatRepr(minSpacing)}`);
  }
}

/** `_suggestions_to_response_items()` */
function suggestionsToResponseItems(suggestions: readonly ColorSuggestion[]): Item[] {
  return suggestions.map((suggestion) => {
    const rgb = [...suggestion.matched_rgb];
    const recipe = [...suggestion.recipe];
    return {
      hex: rgbHex(rgb), rgb, delta_e: suggestion.delta_e, recipe, recipe_display: `[${recipe.join(",")}]`,
    };
  });
}

/** Return Lab-grid visualization data for a built cache. */
router.post("/material-solver-cache/details", {
  form: { ...cacheForm, max_points: maxPointsField() }, response: MaterialSolverCacheDetailsResponse,
}, async ({ form }) => {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  validateCacheParameters(form.layer_count, form.layer_height_mm, form.substrate);
  validateGridResolution(form.grid_resolution);
  const materials = await loadPaletteOrRaise(dirNames);
  const [cache, actualGrid] = await loadMaterialSolverCacheWithFallback(
    materials, form.layer_count, form.layer_height_mm, form.substrate, { gridResolution: form.grid_resolution },
  );
  if (cache === null) {
    throw new HTTPException(404,
      "No solver cache found for this combination. Build the cache first via /material-solver-cache/build.");
  }
  const effectiveGrid = actualGrid !== null ? Math.trunc(actualGrid) : Math.trunc(form.grid_resolution);
  const paletteHash = String(metaItem(cache.metadata as Item, "cache_id"));
  const details = buildMaterialCacheDetails(cache, {
    paletteHash, gridResolution: effectiveGrid, maxPoints: form.max_points,
  });
  log.info("Material solver cache details rendered", {
    event: "material_solver_cache_details_done", palette_hash: paletteHash, material_count: dirNames.length,
    layer_count: form.layer_count, layer_height_mm: form.layer_height_mm, substrate: form.substrate,
    grid_resolution: effectiveGrid, valid_cell_count: details.valid_cell_count,
    plotted_point_count: details.coverage_stats.plotted_point_count,
  });
  return {
    status: "ok", message: `Cache details for ${dirNames.length} materials, grid=${effectiveGrid}`,
    palette_hash: paletteHash, material_directory_names: [...dirNames], layer_count: form.layer_count,
    layer_height_mm: form.layer_height_mm, substrate: form.substrate, grid_resolution: effectiveGrid,
    valid_cell_count: details.valid_cell_count, total_cell_count: details.total_cell_count,
    ...chartResponseFields(details),
  };
});

/** Return up to `top_k` achievable colors near `target_hex`. */
router.post("/material-solver-cache/suggest-colors", {
  form: {
    ...cacheForm,
    target_hex: t.str(),
    top_k: t.int().default(DEFAULT_SUGGEST_TOP_K),
    min_spacing: t.float().default(DEFAULT_SUGGEST_MIN_SPACING),
    session_id: t.str().nullable().default(null),
  },
  response: MaterialColorSuggestionsResponse,
}, async ({ form }) => {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  validateCacheParameters(form.layer_count, form.layer_height_mm, form.substrate);
  validateGridResolution(form.grid_resolution);
  validateSuggestParameters(form.top_k, form.min_spacing);
  const [targetHexClean, targetRgb] = parseTargetHex(form.target_hex);
  let materials: MaterialParams[];
  if (form.session_id) {
    const session = sessionStore.get(form.session_id);
    if (session === null) throw previewSessionExpired();
    const selected = session.selected_materials;
    if (!(Array.isArray(selected) && selected.length === dirNames.length && selected.every((v, i) => v === dirNames[i]))) {
      throw new HTTPException(422, "Material selection differs from the project preview");
    }
    const projectDir = session.project_materials_dir;
    materials = await loadMultipleMaterials(dirNames, { materialsDir: typeof projectDir === "string" ? projectDir : null });
  } else {
    materials = await loadPaletteOrRaise(dirNames);
  }
  const paletteHash = await paletteCacheIdentity(materials);
  const suggestPayload = {
    materials, layer_count: form.layer_count, layer_height_mm: form.layer_height_mm, substrate: form.substrate,
    target_rgb: [...targetRgb], top_k: form.top_k, min_spacing: form.min_spacing,
  };
  const target = { data: Uint8Array.from(targetRgb), shape: [3] };
  const lookup = async (run: () => Promise<ColorSuggestion[]>) => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ValueError) throw new HTTPException(422, error.message);
      throw error;
    }
  };

  let suggestions: ColorSuggestion[];
  let source: string;
  let message: string;
  const cache = await loadMaterialSolverCache(materials, form.layer_count, form.layer_height_mm, form.substrate, {
    gridResolution: form.grid_resolution,
  });
  if (cache !== null) {
    const cv = await nativeOpenCV();
    suggestions = await lookup(() => cache.lookupTopK(cv, target, materials, {
      topK: form.top_k, minSpacing: form.min_spacing,
    }));
    source = "cache";
    message = `Returned ${suggestions.length} achievable colors (via solver cache, ${cache.validCellCount} cells).`;
  } else {
    const runtime = await loadMaterialCandidateRuntime(materials, form.layer_count, form.layer_height_mm, form.substrate, {
      candidateBudget: DEFAULT_PERSISTED_CANDIDATE_BUDGET,
    });
    if (runtime !== null) {
      const cv = await nativeOpenCV();
      suggestions = await lookup(() => runtime.lookupTopK(cv, target, materials, {
        topK: form.top_k, minSpacing: form.min_spacing,
      }));
      source = "runtime";
      message = `Returned ${suggestions.length} achievable colors (via hybrid runtime, ${runtime.validCellCount} candidates).`;
    } else if (form.layer_count > SOLVER_MITM_MAX_LAYER_COUNT) {
      // MITM cannot enumerate deep stacks; build a preview runtime instead (in a compute Worker, with its lookup).
      const result = await workerPool.submit(
        "material_workbench.material_preview_runtime_suggest", suggestPayload,
        { maxThreads: DEFAULT_CANDIDATE_BUILD_WORKERS },
      );
      if ("lookup_error" in result) throw new HTTPException(422, result.lookup_error);
      suggestions = result.suggestions;
      source = "runtime";
      message = `Returned ${suggestions.length} achievable colors (via hybrid runtime, ${result.valid_cell_count} candidates).`;
    } else {
      suggestions = await lookup(() => workerPool.submit("material_workbench.material_suggest_colors", suggestPayload));
      source = "mitm";
      message = `Returned ${suggestions.length} achievable colors (via MITM fallback).`;
    }
  }

  log.info("Material solver cache color suggestions returned", {
    event: "material_solver_cache_suggest_colors_done", source, palette_hash: paletteHash,
    material_count: dirNames.length, target_hex: `#${targetHexClean.toUpperCase()}`,
    suggestions_count: suggestions.length, top_k: form.top_k,
  });
  return {
    status: "ok", message, source, palette_hash: paletteHash, layer_count: form.layer_count,
    layer_height_mm: form.layer_height_mm, substrate: form.substrate, target_hex: `#${targetHexClean.toUpperCase()}`,
    target_rgb: [...targetRgb], suggestions: suggestionsToResponseItems(suggestions),
  };
});

// ---- gamut coverage, cache overview and the dynamic-layer cache ----

/** `_MaterialComboRequest`: a validated material combination. */
interface MaterialComboRequest {
  dirNames: string[];
  materials: MaterialParams[];
  layerMode: string;
  layerCount: number;
  minLayerCount: number | null;
  layerHeightMm: number;
  substrate: string;
  backingIndex: number | null;
}

/** `_MaterialComboRequest.worker_params()`: material library root and default cache root (see the header). */
const comboWorkerParams = (combo: MaterialComboRequest, maxPoints = 8000): MaterialWorkbenchParams => ({
  directory_names: [...combo.dirNames],
  materials_dir: WORKBENCH_MATERIALS_DIR,
  cache_root: null,
  layer_mode: combo.layerMode,
  layer_count: combo.layerCount,
  min_layer_count: combo.minLayerCount,
  backing_index: combo.backingIndex,
  layer_height_mm: combo.layerHeightMm,
  substrate: combo.substrate,
  max_points: maxPoints,
});

const comboBackingDirName = (combo: MaterialComboRequest) =>
  (combo.backingIndex === null ? null : combo.dirNames[combo.backingIndex]!);

const comboLogFields = (combo: MaterialComboRequest) => ({
  material_count: combo.dirNames.length, layer_mode: combo.layerMode, layer_count: combo.layerCount,
  min_layer_count: combo.minLayerCount, layer_height_mm: combo.layerHeightMm, substrate: combo.substrate,
});

interface ComboForm {
  material_directory_names: string;
  layer_mode: string;
  layer_count?: number | null;
  min_layer_count: number | null;
  max_layer_count: number | null;
  layer_height_mm: number;
  substrate: string;
  backing_material_directory_name: string | null;
}

/** `_parse_material_combo()` */
async function parseMaterialCombo(form: ComboForm, layerCount: number | null): Promise<MaterialComboRequest> {
  const dirNames = parseMaterialDirectoryNames(form.material_directory_names);
  if (new Set(dirNames).size !== dirNames.length) {
    throw new HTTPException(422, "material_directory_names must not repeat a material");
  }
  let effectiveMax: number;
  let effectiveMin: number | null;
  let backingIndex: number | null;
  if (form.layer_mode === "fixed") {
    if (layerCount === null) throw new HTTPException(422, "layer_count is required in fixed mode");
    validateCacheParameters(layerCount, form.layer_height_mm, form.substrate);
    [effectiveMax, effectiveMin, backingIndex] = [Math.trunc(layerCount), null, null];
  } else if (form.layer_mode === "dynamic") {
    const { min_layer_count: minLayers, max_layer_count: maxLayers } = form;
    if (minLayers === null || maxLayers === null) {
      throw new HTTPException(422, "min_layer_count and max_layer_count are required in dynamic mode");
    }
    validateCacheParameters(maxLayers, form.layer_height_mm, form.substrate);
    if (!(SOLVER_MIN_LAYER_COUNT <= minLayers && minLayers <= maxLayers)) {
      throw new HTTPException(422, `min_layer_count must be in [${SOLVER_MIN_LAYER_COUNT}, ${maxLayers}], got ${minLayers}`);
    }
    const backing = pyStrip(form.backing_material_directory_name || "");
    if (!dirNames.includes(backing)) {
      throw new HTTPException(422, "backing_material_directory_name must be one of the selected materials");
    }
    [effectiveMax, effectiveMin, backingIndex] = [Math.trunc(maxLayers), Math.trunc(minLayers), dirNames.indexOf(backing)];
  } else {
    throw new HTTPException(422, `layer_mode must be 'fixed' or 'dynamic', got ${pyRepr(form.layer_mode)}`);
  }
  return {
    dirNames, materials: await loadPaletteOrRaise(dirNames), layerMode: form.layer_mode, layerCount: effectiveMax,
    minLayerCount: effectiveMin, layerHeightMm: form.layer_height_mm, substrate: form.substrate, backingIndex,
  };
}

/** `_require_dynamic_layer_mode()` */
function requireDynamicLayerMode(layerMode: string): void {
  if (layerMode !== "dynamic") throw new HTTPException(422, "layer_mode must be 'dynamic'");
}

/** `_coverage_value()` */
const coverageValue = (coverage: SrgbCoverage) => ({
  reached_cell_count: coverage.reached_cell_count, reference_cell_count: coverage.reference_cell_count,
  percent: srgbCoveragePercent(coverage),
});

/** `_accuracy_value()` */
const accuracyValue = (accuracy: MatchAccuracy) => ({
  groups: accuracy.groups.map((entry) => ({
    group: entry.group, target_count: entry.target_count, mean_delta_e: entry.mean_delta_e,
  })),
  darkest_lightness: accuracy.darkest_lightness,
  lightest_lightness: accuracy.lightest_lightness,
});

/** `_dynamic_overview_response()` */
const dynamicOverviewResponse = (overview: DynamicLayerCacheOverview) => ({
  candidate_budget: overview.candidate_budget,
  is_ready: dynamicOverviewIsReady(overview),
  catalog: overview.catalog === null
    ? null
    : { size_bytes: overview.catalog.size_bytes, modified_at: overview.catalog.modified_at },
  saved_layer_counts: [...overview.saved_layer_counts],
  missing_layer_counts: [...overview.missing_layer_counts],
  prepared_layer_counts: [...overview.prepared_layer_counts],
});

/** Starlette's `ClientDisconnect` while a request waits for the material-compute slot. */
class MaterialRequestDisconnected extends Error {}

/**
 * `_run_material_compute()`: run work, optionally holding the global build slot. A request (`queueRequest`) waits
 * for the slot while it stays connected; otherwise the wait ends after 30 s with a busy-queue error. Once started,
 * the work keeps the slot until it completes, even if the requester disconnects.
 */
async function runMaterialCompute<T>(
  work: () => Promise<T>,
  { combo, failedEvent, failedDetail, serializeBuilds = false, queueRequest = null }: {
    combo: MaterialComboRequest; failedEvent: string; failedDetail: string; serializeBuilds?: boolean;
    queueRequest?: { signal: AbortSignal } | null;
  },
): Promise<T> {
  try {
    if (!serializeBuilds) return await work();
    const deadline = Date.now() + MATERIAL_COMPUTE_QUEUE_TIMEOUT_MS;
    while (!runtimeBuildGlobalSemaphore.tryAcquire()) {
      if (queueRequest !== null) {
        if (queueRequest.signal.aborted) throw new MaterialRequestDisconnected();
        await sleep(MATERIAL_COMPUTE_POLL_MS);
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new DynamicMaterialCandidateError("material computation queue is busy; retry after the active build", {
          layer_count: combo.layerCount, phase: "material_compute_queue",
        });
      }
      await sleep(Math.min(MATERIAL_COMPUTE_POLL_MS, remaining));
    }
    try {
      return await work();
    } finally {
      runtimeBuildGlobalSemaphore.release();
    }
  } catch (error) {
    if (error instanceof MaterialRequestDisconnected) throw new HTTPException(499, "Request cancelled");
    const queueBusy = error instanceof DynamicMaterialCandidateError && error.phase === "material_compute_queue";
    (queueBusy ? log.warning : log.error)("Material combination computation failed", {
      event: failedEvent, ...workbenchErrorFields(error), ...comboLogFields(combo),
    });
    const httpError = toHttpException(error, "Material combination computation");
    if (httpError.status_code === 500) throw withCause(new HTTPException(500, failedDetail, httpError.headers), error);
    throw httpError;
  }
}

const comboForm = (layerMode: string, withLayerCount: boolean) => ({
  material_directory_names: t.str(),
  layer_mode: t.str().default(layerMode),
  ...(withLayerCount ? { layer_count: t.int().nullable().default(null) } : {}),
  min_layer_count: t.int().nullable().default(null),
  max_layer_count: t.int().nullable().default(null),
  layer_height_mm: t.float(),
  substrate: t.str().default("white"),
  backing_material_directory_name: t.str().nullable().default(null),
});

/** Measure which share of sRGB a material combination can print. */
router.post("/material-gamut/coverage", {
  form: { ...comboForm("fixed", true), max_points: maxPointsField() }, response: MaterialGamutCoverageResponse,
}, async ({ form, request }) => {
  const combo = await parseMaterialCombo(form, form.layer_count ?? null);
  const result: GamutCoverageResult = await runMaterialCompute(
    () => workerPool.submit("material_workbench.material_gamut_coverage", comboWorkerParams(combo, form.max_points), {
      maxThreads: DEFAULT_CANDIDATE_BUILD_WORKERS,
    }),
    {
      combo, failedEvent: "material_gamut_coverage_failed", failedDetail: MATERIAL_GAMUT_FAILED_DETAIL,
      serializeBuilds: true, queueRequest: request,
    },
  );
  const percent = srgbCoveragePercent(result.coverage);
  log.info("Material gamut coverage measured", {
    event: "material_gamut_coverage_done", ...comboLogFields(combo), coverage_percent: percent,
    color_count: result.color_count, source_kind: result.source.kind, is_complete: result.source.is_complete,
    was_cached: result.source.was_cached,
  });
  return {
    status: "ok",
    message: `sRGB coverage ${floatRepr(percent)}% for ${combo.dirNames.length} materials`,
    material_directory_names: [...combo.dirNames], layer_mode: combo.layerMode, layer_count: combo.layerCount,
    min_layer_count: combo.minLayerCount, layer_height_mm: combo.layerHeightMm, substrate: combo.substrate,
    backing_material_directory_name: comboBackingDirName(combo), cell_size_delta_e: SRGB_COVERAGE_CELL_SIZE,
    coverage: coverageValue(result.coverage), accuracy: accuracyValue(result.accuracy),
    color_count: result.color_count,
    source: {
      kind: result.source.kind, candidate_budget: result.source.candidate_budget,
      is_complete: result.source.is_complete, was_cached: result.source.was_cached,
    },
    layer_cap_coverage: result.layer_cap_coverage.map((cap) => ({
      layer_count: cap.layer_count, coverage: coverageValue(cap.coverage),
    })),
    ...chartResponseFields(result.chart_details),
  };
});

/** Coverage and accuracy each material adds, by removing it in turn (read-only). */
router.post("/material-gamut/contributions", {
  form: comboForm("fixed", true), response: MaterialGamutContributionsResponse,
}, async ({ form, request }) => {
  const combo = await parseMaterialCombo(form, form.layer_count ?? null);
  const result: GamutContributionResult = await runMaterialCompute(
    () => workerPool.submit("material_workbench.material_gamut_contributions", comboWorkerParams(combo), {
      maxThreads: DEFAULT_CANDIDATE_BUILD_WORKERS,
    }),
    {
      combo, failedEvent: "material_gamut_contributions_failed", failedDetail: MATERIAL_GAMUT_FAILED_DETAIL,
      serializeBuilds: true, queueRequest: request,
    },
  );
  log.info("Material gamut contributions measured", {
    event: "material_gamut_contributions_done", ...comboLogFields(combo),
    baseline_percent: srgbCoveragePercent(result.baseline), is_complete: result.is_complete,
  });
  return {
    status: "ok",
    message: `Contributions for ${combo.dirNames.length} materials at ${result.layer_count} layers`,
    layer_count: result.layer_count, cell_size_delta_e: SRGB_COVERAGE_CELL_SIZE,
    baseline: coverageValue(result.baseline), baseline_accuracy: accuracyValue(result.baseline_accuracy),
    is_complete: result.is_complete,
    items: result.contributions.map((item) => ({
      directory_name: combo.dirNames[item.material_index]!,
      material_name: String(combo.materials[item.material_index]!.name),
      coverage_without: coverageValue(item.coverage_without),
      drop_percent: item.drop_percent,
      accuracy_without: accuracyValue(item.accuracy_without),
      largest_loss_group: item.largest_loss_group,
      largest_loss_delta_e: item.largest_loss_delta_e,
    })),
  };
});

/** Report which caches are saved for a combination (read-only, metadata only). */
router.post("/material-cache/overview", {
  form: comboForm("fixed", true), response: MaterialCacheOverviewResponse,
}, async ({ form }) => {
  const combo = await parseMaterialCombo(form, form.layer_count ?? null);
  const describe = async (): Promise<Item> => {
    if (combo.layerMode === "dynamic") {
      const overview = await describeDynamicLayerCaches(
        combo.materials, Math.trunc(combo.backingIndex!), combo.layerHeightMm, combo.substrate,
        Math.trunc(combo.minLayerCount!), combo.layerCount,
      );
      return {
        status: "ok",
        message: dynamicOverviewIsReady(overview) ? "Dynamic layer cache ready" : "Dynamic layer cache not prepared",
        layer_mode: "dynamic", dynamic: dynamicOverviewResponse(overview),
      };
    }
    const fixed = await describeFixedLayerCaches(combo.materials, combo.layerCount, combo.layerHeightMm, combo.substrate);
    return {
      status: "ok", message: "Fixed layer cache overview", layer_mode: "fixed",
      fixed: {
        exhaustive_grid_resolutions: [...fixed.exhaustive_grid_resolutions],
        saved_runtime_budgets: [...fixed.saved_runtime_budgets],
      },
    };
  };
  const response = await runMaterialCompute(describe, {
    combo, failedEvent: "material_cache_overview_failed", failedDetail: MATERIAL_GAMUT_FAILED_DETAIL,
  });
  const dynamic = response.dynamic as { is_ready: boolean } | undefined;
  const fixed = response.fixed as { saved_runtime_budgets: number[] } | undefined;
  log.info("Material cache overview checked", {
    event: "material_cache_overview_done", ...comboLogFields(combo), dynamic_ready: Boolean(dynamic?.is_ready),
    saved_runtime_budget_count: fixed ? fixed.saved_runtime_budgets.length : 0,
  });
  return response;
});

/** Build and save every candidate a dynamic conversion needs. */
router.post("/material-dynamic-cache/prepare", {
  form: comboForm("dynamic", false), response: MaterialDynamicCachePrepareResponse,
}, async ({ form }) => {
  requireDynamicLayerMode(form.layer_mode);
  const combo = await parseMaterialCombo(form, null);
  const result: DynamicLayerCachePrepareResult = await runMaterialCompute(
    () => workerPool.submit("material_workbench.material_cache_prepare", comboWorkerParams(combo), {
      maxThreads: DEFAULT_CANDIDATE_BUILD_WORKERS,
    }),
    {
      combo, failedEvent: "material_dynamic_cache_prepare_failed", failedDetail: MATERIAL_DYNAMIC_CACHE_FAILED_DETAIL,
      serializeBuilds: true,
    },
  );
  log.info("Material dynamic cache prepared", {
    event: "material_dynamic_cache_prepare_done", ...comboLogFields(combo), built: result.built,
    elapsed_seconds: result.elapsed_seconds, saved_layer_count: result.overview.saved_layer_counts.length,
  });
  return {
    status: "ok",
    message: result.built
      ? `Prepared dynamic layer cache in ${formatFixed(result.elapsed_seconds, 1)}s`
      : "Dynamic layer cache was already prepared",
    built: result.built, elapsed_seconds: result.elapsed_seconds, dynamic: dynamicOverviewResponse(result.overview),
  };
});

/** Delete the merged catalog and prepared per-layer data for these settings. */
router.post("/material-dynamic-cache/delete", {
  form: comboForm("dynamic", false), response: MaterialDynamicCacheDeleteResponse,
}, async ({ form }) => {
  requireDynamicLayerMode(form.layer_mode);
  const combo = await parseMaterialCombo(form, null);
  const deleted: boolean = await runMaterialCompute(
    () => workerPool.submit("material_workbench.material_cache_delete", comboWorkerParams(combo)),
    {
      combo, failedEvent: "material_dynamic_cache_delete_failed", failedDetail: MATERIAL_DYNAMIC_CACHE_FAILED_DETAIL,
      serializeBuilds: true,
    },
  );
  log.info("Material dynamic cache deleted", {
    event: "material_dynamic_cache_delete_done", ...comboLogFields(combo), deleted,
  });
  return {
    status: "ok", message: deleted ? "Prepared dynamic layer cache deleted" : "No prepared dynamic layer cache found",
    deleted,
  };
});
