// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/wire_map_assets.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// The wire map that a session owns, and the one that a running export keeps.
import { WireMapRequiredError } from "../../../core/errors";
import { fileExists, holdFile } from "../../../engine/storage";
import { previewSessionExpired, toHttpException } from "../../errors";
import type { FileRegistry } from "../../file_registry";
import type { CloisonneOptions } from "../../schemas/converter";
import { type SessionData, type SessionStore, sessionAssetLock } from "../../session_store";
import { sessionWireMapParams } from "./generation_params";

const FIELDS = ["path", "kind", "size", "filename", "thumbnail_url"].map((key) => `cloisonne_wire_map_${key}`);

/** The registered thumbnail of the session's wire map, or "". */
export function wireMapThumbnailId(session: SessionData): string {
  return String(session.cloisonne_wire_map_thumbnail_url || "").replace(/^\/api\/files\//, "");
}

/** The file and the thumbnail that a session owned before. */
export type RetiredWireMap = [path: string | null, thumbnailId: string];

/**
 * Publish the new wire map, or none for `{}`, and return the previous one for `retireWireMap()`. Call both with
 * `sessionAssetLock(sessionId)` held.
 */
export function swapWireMap(store: SessionStore, sessionId: string, values: Record<string, unknown>): RetiredWireMap {
  const previous = store.get(sessionId) ?? {};
  const oldPath = (previous.cloisonne_wire_map_path ?? null) as string | null;
  const oldThumbnail = wireMapThumbnailId(previous);
  if (!store.updateActiveFields(sessionId, values, {
    remove: FIELDS, tempPath: (values.cloisonne_wire_map_path ?? null) as string | null, retirePath: oldPath,
  })) {
    throw previewSessionExpired("请重新预览后上传掐丝图。 / Re-run preview before uploading a wire map.");
  }
  return [oldPath, oldThumbnail];
}

export async function retireWireMap(
  store: SessionStore, registry: FileRegistry, sessionId: string, [oldPath, oldThumbnail]: RetiredWireMap,
): Promise<void> {
  // A file that an export still holds is deleted with the session.
  if (oldPath && !(await registry.unlinkIfUnreferenced(oldPath))) store.registerTempFile(sessionId, oldPath);
  if (oldThumbnail) await registry.cleanupFile(oldThumbnail);
}

/**
 * The session's wire map as a worker parameter, when the request uses one. The file stays until `release()`, also
 * when the user uploads another one. (Upstream makes a hard link in the workspace of the export.)
 */
export async function pinSessionWireMap(
  request: CloisonneOptions, store: SessionStore, sessionId: string,
): Promise<{ params: { cloisonne_wire_map_path?: string }; release: () => void }> {
  if (!request.enable_cloisonne || request.cloisonne_wire_source !== "custom") return { params: {}, release: () => {} };
  return sessionAssetLock(sessionId).run(async () => {
    const params = await sessionWireMapParams(request, store.get(sessionId) ?? {});
    const release = await holdFile(params.cloisonne_wire_map_path!);
    if (await fileExists(params.cloisonne_wire_map_path!)) return { params, release };
    release();
    throw toHttpException(new WireMapRequiredError(), "cloisonne");
  });
}
