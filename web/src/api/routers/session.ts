// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/session.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { HTTPException } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import { fileExists } from "../../engine/storage";
import { fileRegistry, sessionStore } from "../dependencies";
import { keepSessionFiles } from "../file_registry";
import { SessionCloseResponse, SessionHeartbeatResponse, SessionRequest } from "../schemas/session";
import { sessionAssetLock } from "../session_store";

export const router = new APIRouter("/api/session");

/** Renew a session lease. */
router.post("/heartbeat", { body: SessionRequest, response: SessionHeartbeatResponse }, ({ body }) => {
  const expiresAt = sessionStore.touch(body.session_id);
  if (expiresAt === null) throw new HTTPException(404, "Session not found");
  return { status: "ok", expires_at: new Date(expiresAt * 1000).toISOString().replace("Z", "+00:00") };
});

/** Close a session immediately and clean its registered files. */
router.post("/close", { body: SessionRequest, response: SessionCloseResponse }, ({ body }) =>
  sessionAssetLock(body.session_id).run(async () => {
    const entries = await fileRegistry.getSessionEntries(body.session_id);
    const kept = await keepSessionFiles(fileRegistry, body.session_id, body.keep_file_ids);
    const keepIds = new Set(kept.map((entry) => entry.file_id));
    const keepPaths = new Set(kept.map((entry) => entry.path));

    const candidates = new Set([
      ...sessionStore.getTempFilePaths(body.session_id).filter((path) => !keepPaths.has(path)),
      ...[...entries.values()].filter((entry) => !keepIds.has(entry.file_id)).map((entry) => entry.path),
    ]);
    const existing: string[] = [];
    for (const path of candidates) if (await fileExists(path)) existing.push(path);

    await fileRegistry.cleanupSessionExcept(body.session_id, keepIds);
    await sessionStore.closeExcept(body.session_id, keepPaths);

    let cleanedFiles = 0;
    for (const path of existing) if (!(await fileExists(path))) cleanedFiles += 1;
    return { status: "ok", cleaned_files: cleanedFiles };
  }));
