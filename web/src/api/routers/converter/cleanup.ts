// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/cleanup.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { APIRouter } from "../../../engine/router";
import { fileRegistry, sessionStore } from "../../dependencies";
import { lutPathExists } from "../../lut_path";
import { getPreviewCacheMetadata, isDict, isPreviewCacheArtifactRef } from "../../preview_cache_artifacts";
import { collectCheckpointArtifactPaths } from "../../replacement_history";
import { CleanupSessionFilesRequest, CleanupSessionFilesResponse } from "../../schemas/converter";
import { type SessionData, sessionAssetLock } from "../../session_store";
import { getLogger } from "../../structured_logging";
import { resolveRegisteredPreviewGlb } from "./async_glb";
import { wireMapThumbnailId } from "./wire_map_assets";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.cleanup");

/** `os.path.exists(path)`: a storage file or a library file (a session's lut_path can be a library path). */
const fileExists = lutPathExists;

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
  for (const key of ["image_path", "lut_path", "cloisonne_wire_map_path"]) {
    const path = sessionData[key];
    if (typeof path !== "string" || !path || path === "__material_archive__") continue;
    if (await fileExists(path)) keepPaths.add(path);
  }
  return keepPaths;
}

/** Delete intermediate files for a session, preserving the given file IDs (such as a downloaded 3MF). */
router.post("/cleanup-session-files", {
  body: CleanupSessionFilesRequest, response: CleanupSessionFilesResponse,
}, ({ body }) => sessionAssetLock(body.session_id).run(async () => {
  const store = sessionStore;
  const registry = fileRegistry;
  const session = store.get(body.session_id) ?? {};
  const keepFileIds = new Set(body.keep_file_ids ?? []);
  const thumbnailId = wireMapThumbnailId(session);
  if (thumbnailId) keepFileIds.add(thumbnailId);
  // A download can precede the browser's first poll for this publication.
  if (isDict(session.preview_cache)) {
    const active = await resolveRegisteredPreviewGlb(session.preview_cache, body.session_id, registry, {
      includePrevious: true,
    });
    if (active !== null) keepFileIds.add(active.file_id);
  }
  const sessionEntries = await registry.getSessionEntries(body.session_id);
  const validKeepFileIds = new Set<string>();
  const keepPaths = await collectRegenerationInputPaths(session);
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

  await registry.cleanupSessionExcept(body.session_id, validKeepFileIds);
  await store.cleanupTempFilesExcept(body.session_id, keepPaths);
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
}));
