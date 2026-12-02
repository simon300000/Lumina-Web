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
import { HTTPException } from "../../engine/http";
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

// ---- shared helpers ----

interface RouteErrorContext {
  context: string;
  event: string;
  sessionId?: string | null;
}

function routeErrorExtra(error: unknown, { context, event, sessionId = null }: RouteErrorContext) {
  return { event, context, ...errorFields(error), ...(sessionId ? { session_id: sessionId } : {}), error };
}

/** `_raise_internal_route_error()`: log the error with its stack and answer 500. */
export function raiseInternalRouteError(error: unknown, options: RouteErrorContext): never {
  log.error("Single-stage workflow failed", routeErrorExtra(error, options));
  throw new HTTPException(500, `${options.context} failed. Check the server log for details.`);
}

/** `_raise_file_registration_error()` */
export function raiseFileRegistrationError(error: unknown, options: RouteErrorContext): never {
  log.error("Single-stage file registration failed", routeErrorExtra(error, options));
  throw new HTTPException(500, `${options.context} failed. Check the server log for details.`);
}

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
      throw new HTTPException(500, GRADIENT_CARD_MATERIAL_IMPORT_FAILED_DETAIL);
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

/** `_is_safe_relative_detail_fragment()`: a relative path that can be shown in an error. */
function isSafeRelativeDetailFragment(value: string): boolean {
  const cleaned = pyStrip(value);
  if (!cleaned) return false;
  if (cleaned.startsWith("/") || cleaned.startsWith("\\") || cleaned.startsWith("file://")) return false;
  if (cleaned.includes("\\") || cleaned.includes("://")) return false;
  // PureWindowsPath(cleaned).drive: any character before a colon.
  if (Array.from(cleaned)[1] === ":") return false;
  // PurePosixPath(cleaned).parts drops empty and "." parts, and keeps "..".
  return cleaned.split("/").filter((part) => part !== "" && part !== ".").every((part) => part !== "..");
}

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
