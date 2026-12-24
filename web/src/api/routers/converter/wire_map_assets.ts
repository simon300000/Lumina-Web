// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/wire_map_assets.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only what the session cleanup needs. The upload and its helpers are not ported yet.
import type { SessionData } from "../../session_store";

/** The registered thumbnail of the session's wire map, or "". */
export function wireMapThumbnailId(session: SessionData): string {
  return String(session.cloisonne_wire_map_thumbnail_url || "").replace(/^\/api\/files\//, "");
}
