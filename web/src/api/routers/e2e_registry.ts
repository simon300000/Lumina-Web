// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Connects the functions of other modules that installing public resources needs, until those modules are
 * ported. Only included with `LUMINA_E2E=1`, and only used after a test calls the route. The browser tests
 * install `.npy` LUTs, so the loaders of other formats are not needed and fail.
 */
import { startMaterialSyncAutoRefreshTasks } from "../material_sync_scheduler";
import { snapshotActivity } from "../../core/public_catalog";
import { lutRegistryUrl } from "../../core/public_resources";
import { setMaterialLutSynthesis } from "../../core/single_stage/material_ports";
import { get, isDict } from "../../core/single_stage/python_support";
import { ValueError } from "../../engine/errors";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { listUserFiles } from "../../engine/user_files";
import { toNumber } from "../../lib/python_json";
import { setLutManager, setLutRouter } from "../services/lut_registry_ports";

function notNeeded(): never {
  throw new Error("The registry browser tests do not use this function");
}

async function getAllLutFiles(): Promise<Map<string, string>> {
  const paths = (await listUserFiles("lut-preset")).map(({ path }) => path);
  return new Map(
    paths
      .filter((path) => path.endsWith(".npy") && !path.startsWith("lut-preset/_sync/"))
      .map((path) => [path.slice("lut-preset/".length, -".npy".length).replaceAll("/", " - "), path]),
  );
}

/** `_solver_vector` in `core/material_lut_synthesis.py`. */
function checkVector(value: unknown, valid: (number: number) => boolean, label: string): void {
  if (!Array.isArray(value) || value.length !== 3 || !value.every((item) => valid(toNumber(item as number)))) {
    throw new ValueError(`Material '${label}' has invalid Stage A parameters`);
  }
}

/** The checks of `validate_stage_a_solver_parameters` for the parameters in these tests. */
function validateStageASolverParameters(stageA: unknown, { materialLabel }: { materialLabel: string }): void {
  const parameters: unknown = isDict(stageA) ? get(stageA, "parameters") : null;
  const channels: unknown = isDict(parameters) ? get(parameters, "channels") : null;
  const substrates: unknown = isDict(parameters) ? get(parameters, "substrates") : null;
  const channel: unknown = Array.isArray(channels) ? channels[0] : null;
  const white: unknown = Array.isArray(substrates)
    ? (substrates as unknown[]).find((item) => isDict(item) && get(item, "substrate_id") === "white")
    : null;
  const unit = (number: number) => number >= 0 && number <= 1;
  checkVector(isDict(channel) ? get(channel, "E") : null, unit, materialLabel);
  checkVector(isDict(channel) ? get(channel, "k") : null, (number) => number > 0 && Number.isFinite(number), materialLabel);
  checkVector(isDict(white) ? get(white, "C0") : null, unit, materialLabel);
}

export function createE2eRegistryRouter(): APIRouter {
  const router = new APIRouter("/registry");

  router.post("/connect", {}, () => {
    setLutManager({
      getAllLutFiles,
      invalidatePresetCache: () => undefined, // `getAllLutFiles` has no cache.
      isModelPackagePayload: notNeeded,
      loadKeyedJsonFlatList: notNeeded,
      loadKeyedPayload: notNeeded,
    });
    setLutRouter({ invalidateLutDetailsServiceCache: () => undefined }); // The LUT details are not ported yet.
    setMaterialLutSynthesis({ loadMaterialParams: notNeeded, validateStageASolverParameters });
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
