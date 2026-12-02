// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A test replacement for the one library function that contributions need and that is not ported yet, and routes to
 * use the queue directly. They are only included with `LUMINA_E2E=1`.
 */
import type { ResourceKind } from "../../core/resource_contribution";
import { type ResourceContributionDeps, setResourceContributionDeps } from "../../core/resource_contribution_deps";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { captureCalibration, processOne } from "../services/contribution_queue";
import { connection } from "../services/resource_contribution";

/**
 * `measured_gradient_preview` (`core/single_stage/material_runs`) is not ported yet; the other library functions are
 * the real ones that `api/ports_wiring.ts` registers.
 */
const testLibrary: Partial<ResourceContributionDeps> = {
  measuredGradientPreview: () => ({}),
};

export function createE2eCommunityRouter(): APIRouter {
  const router = new APIRouter("/community");

  router.post("/setup", {}, () => {
    setResourceContributionDeps(testLibrary);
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
