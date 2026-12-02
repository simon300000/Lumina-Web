// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/cleanup.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { APIRouter } from "../../../engine/router";
import { OSError } from "../../../engine/errors";
import { fileExists as storageFileExists } from "../../../engine/storage";
import { libraryPathExists } from "../../../utils/lut_manager";
import { fileRegistry, sessionStore } from "../../dependencies";
import { getPreviewCacheMetadata, isPreviewCacheArtifactRef } from "../../preview_cache_artifacts";
import { collectCheckpointArtifactPaths } from "../../replacement_history";
import { CleanupSessionFilesRequest, CleanupSessionFilesResponse } from "../../schemas/converter";
import type { SessionData } from "../../session_store";
import { getLogger } from "../../structured_logging";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.cleanup");

/**
 * `os.path.exists(path)`: a file of the engine's storage or of the user's library (a session's lut_path can be
 * a library path such as "lut-preset/Custom/x.json"). A path that is neither is false, never an error.
 */
async function fileExists(path: string): Promise<boolean> {
  try {
    if (await storageFileExists(path)) return true;
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
  }
  try {
    return await libraryPathExists(path);
  } catch (error) {
    if (error instanceof OSError) return false;
    throw error;
  }
}

/** Keep the active editor cache and history until the source session closes. */
async function collectPreviewCacheArtifactPaths(sessionData: SessionData | null): Promise<Set<string>> {
  if (!sessionData || Object.keys(sessionData).length === 0) return new Set();
  const previewCache = sessionData.preview_cache ?? null;
  const keepPaths = collectCheckpointArtifactPaths(sessionData);
  if (isPreviewCacheArtifactRef(previewCache)) {
    for (const field of Object.values((previewCache.fields ?? {}) as Record<string, { path?: unknown }>)) {
      const path = field.path;
      if (typeof path === "string" && (await fileExists(path))) keepPaths.add(path);
    }
  }
  if (previewCache !== null && typeof previewCache === "object" && !Array.isArray(previewCache)) {
    const vectorSource = getPreviewCacheMetadata(previewCache).vector_parse_clip_cache_path;
    if (typeof vectorSource === "string" && (await fileExists(vectorSource))) keepPaths.add(vectorSource);
  }
  return keepPaths;
}

/** Temp-file paths required for another generate call. */
async function collectRegenerationInputPaths(sessionData: SessionData | null): Promise<Set<string>> {
  if (!sessionData || Object.keys(sessionData).length === 0) return new Set();
  const keepPaths = await collectPreviewCacheArtifactPaths(sessionData);
  for (const key of ["image_path", "lut_path"]) {
    const path = sessionData[key];
    if (typeof path !== "string" || !path || path === "__material_archive__") continue;
    if (await fileExists(path)) keepPaths.add(path);
  }
  return keepPaths;
}

/** Delete intermediate files for a session, preserving the given file IDs (such as a downloaded 3MF). */
router.post("/cleanup-session-files", {
  body: CleanupSessionFilesRequest, response: CleanupSessionFilesResponse,
}, async ({ body }) => {
  const store = sessionStore;
  const registry = fileRegistry;
  const keepFileIds = new Set(body.keep_file_ids ?? []);
  const sessionEntries = await registry.getSessionEntries(body.session_id);
  const validKeepFileIds = new Set<string>();
  const keepPaths = await collectRegenerationInputPaths(store.get(body.session_id));
  for (const fileId of keepFileIds) {
    const entry = sessionEntries.get(fileId);
    if (entry === undefined) continue;
    const path = entry.path;
    if (!path || !(await fileExists(path))) continue;
    validKeepFileIds.add(fileId);
    keepPaths.add(path);
  }
  const candidatePaths = new Set<string>([
    ...store.getTempFilePaths(body.session_id).filter((path) => !keepPaths.has(path)),
    ...[...sessionEntries].filter(([fileId, entry]) => !validKeepFileIds.has(fileId) && entry.path)
      .map(([, entry]) => entry.path),
  ]);
  const existingPaths: string[] = [];
  for (const path of candidatePaths) if (await fileExists(path)) existingPaths.push(path);

  await store.cleanupTempFilesExcept(body.session_id, keepPaths.size ? keepPaths : null);
  await registry.cleanupSessionExcept(body.session_id, validKeepFileIds.size ? validKeepFileIds : null);
  let cleaned = 0;
  for (const path of existingPaths) if (!(await fileExists(path))) cleaned += 1;
  log.info("Session files cleaned", {
    event: "converter_cleanup_session_files_done",
    session_id: body.session_id,
    cleaned,
    keep_file_id_count: validKeepFileIds.size,
    keep_path_count: keepPaths.size,
    candidate_path_count: candidatePaths.size,
  });
  return { status: "success", cleaned };
});
