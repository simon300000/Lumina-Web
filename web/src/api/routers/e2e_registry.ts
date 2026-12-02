// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Routes for the registry browser tests. Only included with `LUMINA_E2E=1`.
 */
import { startMaterialSyncAutoRefreshTasks } from "../material_sync_scheduler";
import { snapshotActivity } from "../../core/public_catalog";
import { lutRegistryUrl } from "../../core/public_resources";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";

export function createE2eRegistryRouter(): APIRouter {
  const router = new APIRouter("/registry");

  router.post("/connect", {}, () => {
    // Every port, also core/material_lut_synthesis, is connected by `api/ports_wiring.ts`, like in the normal site.
    return { ok: true };
  });

  /** The test builds do not refresh the public catalogs by themselves (see `global-setup.ts`). Start it like the engine does. */
  router.post("/start-refresh", {}, async () => {
    await startMaterialSyncAutoRefreshTasks();
    return { ok: true };
  });

  /** `resource_activity.py` will call this function. Its routes are not ported yet. */
  router.get("/activity", { query: { id: t.str() } }, async ({ query }) =>
    snapshotActivity({ base: await lutRegistryUrl(), kind: "luts", ids: [query.id] }));

  return router;
}
