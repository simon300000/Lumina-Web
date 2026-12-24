// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/gradient_groups.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import { sessionStore } from "../../dependencies";
import { previewSessionExpired } from "../../errors";
import { GradientGroupsResponse } from "../../schemas/converter";
import { getLogger } from "../../structured_logging";
import { requireSession } from "./common";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.gradient_groups");

/** Return the preview's gradient banding analysis cached in the session ("unavailable" without one). */
router.get("/gradient-groups/{session_id}", { response: GradientGroupsResponse }, ({ path }) => {
  const sessionId = path.session_id;
  const sessionData = requireSession(sessionStore, sessionId);
  const groups = sessionData.gradient_groups;
  if (!Array.isArray(groups)) return { session_id: sessionId, status: "unavailable", groups: [] };
  try {
    return GradientGroupsResponse.parse({ session_id: sessionId, status: "ok", groups });
  } catch (error) {
    if (!(error instanceof t.ValidationError)) throw error;
    log.warning("Cached gradient_groups payload failed validation", {
      event: "gradient_groups_payload_invalid",
      error_type: error.name,
      error_message: error.message,
    });
    throw previewSessionExpired("Cached gradient group payload is corrupted");
  }
});
