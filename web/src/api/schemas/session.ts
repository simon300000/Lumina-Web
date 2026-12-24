// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/session.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import * as t from "../../engine/schema";

export const SessionRequest = t.model("SessionRequest", {
  session_id: t.str(),
  keep_file_ids: t.list(t.str()).default(() => []),
});

export const SessionHeartbeatResponse = t.model("SessionHeartbeatResponse", {
  status: t.str().default("ok"),
  expires_at: t.str(),
});

export const SessionCloseResponse = t.model("SessionCloseResponse", {
  status: t.str().default("ok"),
  cleaned_files: t.int().default(0),
});
