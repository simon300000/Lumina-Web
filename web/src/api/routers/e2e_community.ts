// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Routes to use the contribution queue directly. They are only included with `LUMINA_E2E=1`.
 */
import type { ResourceKind } from "../../core/resource_contribution";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { captureCalibration, processOne } from "../services/contribution_queue";
import { connection } from "../services/resource_contribution";

export function createE2eCommunityRouter(): APIRouter {
  const router = new APIRouter("/community");

  // Every library function is the real one that `api/ports_wiring.ts` registers.
  router.post("/setup", {}, () => {
    return { ok: true };
  });

  router.post("/capture", {
    body: t.model("Capture", { kind: t.literal("materials", "luts"), key: t.str(), print_images: t.list(t.any()) }),
  }, ({ body }) => captureCalibration(body.kind as ResourceKind, body.key, { printImages: body.print_images }));

  router.post("/process-one", {}, async () => {
    await processOne();
    return { ok: true };
  });

  /** What a page could see of the connection object. */
  router.get("/connection-object", {}, () => ({ text: JSON.stringify(connection) }));

  return router;
}
