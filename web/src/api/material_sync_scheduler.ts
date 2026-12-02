// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/material_sync_scheduler.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Background refresh of the public catalogs. It only refreshes the catalogs: installing a package stays an explicit
 * action. It runs inside the engine Worker of an open page, once at start and then every 6 hours, as long as the page
 * lives (a closed page cannot run it). The two variables of upstream
 * (`LUMINA_MATERIAL_SYNC_STARTUP_REFRESH`, `LUMINA_MATERIAL_SYNC_REFRESH_INTERVAL_S`) are read with `getEnv`, so they
 * can only come from the build (`VITE_<NAME>`) or a test; normally the defaults apply. The refresh lock is a Web Lock (`tryLock`): when another open
 * tab is refreshing, this tab skips the run like `_REFRESH_LOCK.acquire(blocking=False)`.
 */
import { listMaterialRegistryCatalog } from "../core/single_stage";
import { lutRegistryUrl, materialRegistryUrl } from "../core/public_resources";
import { tryLock } from "../engine/db";
import { pyFloatFromString, pyStrip } from "../lib/py_builtins";
import { getEnv } from "./environ";
import { OSError, PyTypeError, RuntimeError, ValueError } from "../engine/errors";
import { fetchRemoteCatalog } from "./services/lut_registry_sync";
import { getLogger } from "./structured_logging";

const log = getLogger("api.material_sync_scheduler");
type Dict = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const DEFAULT_REFRESH_INTERVAL_S = 6 * 60 * 60;
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

async function materialRegistryUrlConfigured(): Promise<boolean> {
  return Boolean((await materialRegistryUrl()) || (await lutRegistryUrl()));
}

/** Refresh catalog caches; package installation remains an explicit action. */
async function checkResourceCatalogs(): Promise<Dict> {
  const catalogs: Dict = {};
  if (await materialRegistryUrl()) catalogs.materials = await listMaterialRegistryCatalog({ useCache: false });
  if (await lutRegistryUrl()) catalogs.luts = await fetchRemoteCatalog();
  return {
    checked_count: Object.values(catalogs).reduce<number>(
      (sum, value: Dict) => sum + Number(value.total_count ?? value.total ?? value.count ?? 0), 0),
    installed_count: 0,
    catalogs,
  };
}

/** Whether app startup should trigger one refresh. */
export async function materialSyncStartupRefreshEnabled(): Promise<boolean> {
  const raw = getEnv("LUMINA_MATERIAL_SYNC_STARTUP_REFRESH");
  if (raw === undefined || !pyStrip(raw)) return materialRegistryUrlConfigured();
  const normalized = pyStrip(raw).toLowerCase();
  if (FALSE_VALUES.has(normalized)) return false;
  return TRUE_VALUES.has(normalized);
}

/** The periodic refresh interval in seconds; 0 when disabled. */
export async function materialSyncRefreshIntervalS(): Promise<number> {
  const raw = getEnv("LUMINA_MATERIAL_SYNC_REFRESH_INTERVAL_S");
  if (raw === undefined || !pyStrip(raw)) return (await materialRegistryUrlConfigured()) ? DEFAULT_REFRESH_INTERVAL_S : 0;
  let interval: number;
  try {
    interval = pyFloatFromString(raw);
  } catch (error) {
    if (error instanceof ValueError) return 0;
    throw error;
  }
  return interval > 0 ? interval : 0;
}

/** Run one non-overlapping public resource catalog check. Null when skipped or failed. */
export async function runMaterialSyncRefreshOnce(reason: string): Promise<Dict | null> {
  const outcome = await tryLock("material-sync-refresh", async () => {
    try {
      return { result: await checkResourceCatalogs() };
    } catch (error) {
      if (
        error instanceof OSError || error instanceof RuntimeError || error instanceof PyTypeError ||
        error instanceof ValueError
      ) {
        log.warning("Material sync auto refresh failed", {
          event: "material_sync_auto_refresh_failed", reason, error_type: error.name, error_message: error.message,
        });
        return { result: null };
      }
      throw error;
    }
  });
  if (outcome === null) {
    log.debug("Material sync auto refresh skipped because another refresh is running", {
      event: "material_sync_auto_refresh_skipped", reason, skip_reason: "already_running",
    });
    return null;
  }
  const { result } = outcome;
  if (result === null) return null;
  log.info("Material sync auto refresh completed", {
    event: "material_sync_auto_refresh_done", reason, channels: result.channels,
    checked_count: result.checked_count, installed_count: result.installed_count,
    skipped_count: result.skipped_count, failed_count: result.failed_count,
    catalog_not_modified: Boolean(result.catalog_not_modified),
  });
  return result;
}

/** Start the background tasks. The returned function stops them. */
export async function startMaterialSyncAutoRefreshTasks(): Promise<() => void> {
  const startupEnabled = await materialSyncStartupRefreshEnabled();
  const intervalS = await materialSyncRefreshIntervalS();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let taskCount = 0;
  const report = (error: unknown) =>
    log.error("Material sync auto refresh stopped", { event: "material_sync_auto_refresh_crashed", error });
  if (startupEnabled) {
    taskCount += 1;
    void runMaterialSyncRefreshOnce("startup").catch(report);
  }
  if (intervalS > 0) {
    taskCount += 1;
    const loop = () => {
      timer = setTimeout(() => {
        void runMaterialSyncRefreshOnce("scheduled").then(() => {
          if (!stopped) loop();
        }, report);
      }, intervalS * 1000);
    };
    loop();
  }
  if (taskCount > 0) {
    log.info("Material sync auto refresh scheduled", {
      event: "material_sync_auto_refresh_scheduled", startup_enabled: startupEnabled, interval_s: intervalS,
      task_count: taskCount,
    });
  }
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
