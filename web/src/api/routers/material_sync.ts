// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/material_sync.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// An uploaded archive stays a `File`, so upstream's temporary copy is not needed.
import {
  getMaterialSyncStatus,
  importSavedStageAMaterialArchives,
  installMaterialRegistryPackage,
  invalidateMaterialRegistryRemoteCatalogCache,
  listMaterialRegistryCatalog,
  materialPackageMaxArchiveBytes,
  refreshMaterialSyncFromRegistry,
  rollbackMaterialSyncRevision,
} from "../../core/single_stage";
import { isValueOrTypeError } from "../../core/single_stage/material_files";
import { resourceContributionPort } from "../../core/single_stage/material_ports";
import { configuredMaterialCatalogScope } from "../../core/single_stage/material_registry_client";
import { resolveSyncDisplay } from "../../core/single_stage/material_sync";
import { type Dict, get, isDict, pyStrip, strOr, toPlainJson } from "../../core/single_stage/python_support";
import { CoreError } from "../../core/errors";
import { materialRegistryUrl } from "../../core/public_resources";
import { CatalogAccessDenied } from "../../core/registry_catalog_cache";
import { RegistryCatalogNotFoundError, mapPackageUrl } from "../../core/registry_transport";
import { FileNotFoundError, OSError, RuntimeError, ValueError } from "../../engine/errors";
import { HTTPException } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { internalProcessingError, resourceError, toHttpException } from "../errors";
import {
  MaterialRegistryCatalogResponse,
  MaterialSyncInstallResponse,
  MaterialSyncRefreshResponse,
  MaterialSyncRollbackResponse,
  MaterialSyncStatusResponse,
  publicMaterialResponseItem,
} from "../schemas/responses";
import { MaterialRegistryInstallRequest, MaterialSyncRollbackRequest } from "../schemas/single_stage";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/material-sync");
const log = getLogger("api.routers.material_sync");

const CATALOG_UNAVAILABLE =
  "Material registry catalog is unavailable. Check registry settings and try again.";
const INSTALL_UNAVAILABLE = "Material package install failed. Check the material package and try again.";
const REFRESH_UNAVAILABLE = "Material registry refresh failed. Check registry settings and try again.";
const ROLLBACK_UNAVAILABLE =
  "Material sync rollback failed. Check the installed revision and try again.";
const STATUS_UNAVAILABLE =
  "Material sync status is unavailable. Check the material library and try again.";
const URL_NOT_CONFIGURED = "Material registry URL is not configured";
const PACKAGE_NOT_IN_CATALOG =
  "Selected material registry package is not in current material registry catalog";

/** Log a failed request and throw its response. */
function raiseMaterialSyncError(
  event: string,
  error: unknown,
  statusCode: number,
  detail: unknown,
  fields: Record<string, unknown> = {},
): never {
  const exc = error as Error;
  const mapped = resourceError(error, "material_sync") ??
    (error instanceof OSError && !(error instanceof FileNotFoundError) ? internalProcessingError("material_sync") : null);
  if (mapped !== null) {
    statusCode = mapped.status_code;
    detail = mapped.detail;
  } else if ((statusCode === 502 || statusCode === 504) && typeof detail === "string") {
    const code = isValueOrTypeError(error) || error instanceof FileNotFoundError ? "material_registry_package_invalid"
      : error instanceof RegistryCatalogNotFoundError ? "material_registry_catalog_missing"
        : "material_registry_unavailable";
    detail = { code, message: detail, recoverable: true };
  }
  log.warning("Material sync request failed", {
    event,
    status_code: statusCode,
    error_type: exc.name,
    error_message: exc.message,
    ...fields,
  });
  throw new HTTPException(statusCode, detail);
}

function raiseIfCoreError(event: string, error: unknown): void {
  if (!(error instanceof CoreError)) return;
  const mapped = toHttpException(error, "Material sync");
  raiseMaterialSyncError(event, error, mapped.status_code, mapped.detail);
}

function canonicalPackageSha256(value: unknown): string {
  return pyStrip(strOr(value)).toLowerCase().replace(/^sha256:/, "");
}

function valueErrorDetail(error: ValueError, fallback: string): string {
  const detail = pyStrip(error.message);
  return detail === URL_NOT_CONFIGURED || detail === PACKAGE_NOT_IN_CATALOG ? detail : fallback;
}

async function selectCatalogInstallEntry(catalog: Dict, payload: MaterialRegistryInstallRequest): Promise<Dict> {
  const entries: unknown = get(catalog, "materials");
  if (!Array.isArray(entries)) throw new ValueError("Material registry catalog response is invalid");
  const requestedUrl = pyStrip(payload.package_url);
  const requestedSha256 = canonicalPackageSha256(payload.package_sha256);
  for (const entry of entries as unknown[]) {
    if (!isDict(entry)) continue;
    if (pyStrip(strOr(get(entry, "material_id"))) !== payload.material_id) continue;
    if (pyStrip(strOr(get(entry, "revision_id"))) !== payload.revision_id) continue;
    const catalogUrl = pyStrip(strOr(get(entry, "package_url")));
    if (catalogUrl !== requestedUrl) {
      const primary = await materialRegistryUrl();
      if (!primary) continue;
      try {
        if (mapPackageUrl(catalogUrl, primary, primary) !== mapPackageUrl(requestedUrl, primary, primary)) continue;
      } catch (error) {
        if (error instanceof ValueError) continue;
        throw error;
      }
    }
    if (canonicalPackageSha256(get(entry, "package_sha256")) === requestedSha256) return entry;
  }
  throw new ValueError(PACKAGE_NOT_IN_CATALOG);
}

/** Find one exact selection, reading more catalog pages if needed. */
async function findCatalogInstallEntry(payload: MaterialRegistryInstallRequest): Promise<Dict> {
  let catalog = await listMaterialRegistryCatalog();
  const scope: unknown = catalog.source_scope;
  for (;;) {
    let offset: number;
    try {
      return await selectCatalogInstallEntry(catalog, payload);
    } catch (error) {
      if (!(error instanceof ValueError) || error.message !== PACKAGE_NOT_IN_CATALOG) throw error;
      const entries = catalog.materials as Dict[];
      offset = (catalog.offset as number) + entries.length;
      if (entries.length === 0 || offset >= ((catalog.total_count as number) || offset)) throw error;
    }
    catalog = await listMaterialRegistryCatalog({ limit: 500, offset });
    if (catalog.source_scope !== scope || catalog.offset !== offset) throw new ValueError(PACKAGE_NOT_IN_CATALOG);
  }
}

/** Return the local sync-index status and whether the installed packages exist. */
router.get("/status", { response: MaterialSyncStatusResponse }, async () => {
  let payload: Dict;
  try {
    payload = await getMaterialSyncStatus();
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    raiseMaterialSyncError("material_sync_status_failed", error, 500, STATUS_UNAVAILABLE);
  }
  log.info("Material sync status loaded", {
    event: "material_sync_status_done",
    index_state: payload.index_state as unknown,
    installed_count: payload.installed_count as unknown,
  });
  return toPlainJson({
    status: "ok",
    message: "Material sync status loaded",
    source_scope: await configuredMaterialCatalogScope(),
    ...payload,
  });
});

/** Return the remote catalog without installing anything. */
router.get("/catalog", {
  query: {
    q: t.str().maxLength(200).nullable().default(null),
    limit: t.int().ge(1).le(500).nullable().default(null),
    offset: t.int().ge(0).default(0),
    refresh: t.bool().default(false),
  },
  response: MaterialRegistryCatalogResponse,
}, async ({ query: { q, limit, offset, refresh } }) => {
  const event = "material_sync_catalog_failed";
  let catalog: Dict;
  try {
    if (refresh) invalidateMaterialRegistryRemoteCatalogCache(await materialRegistryUrl());
    catalog = await listMaterialRegistryCatalog({ query: q, limit, offset, useCache: !refresh });
  } catch (error) {
    raiseIfCoreError(event, error);
    if (error instanceof ValueError) {
      raiseMaterialSyncError(event, error, 422, valueErrorDetail(error, CATALOG_UNAVAILABLE));
    }
    if (error instanceof RegistryCatalogNotFoundError) {
      raiseMaterialSyncError(
        event,
        error,
        502,
        "Material Registry catalog endpoint was not found (HTTP 404). " +
          "Check LUMINA_MATERIAL_REGISTRY_URL and use a Registry service " +
          "that provides /materials/catalog.",
      );
    }
    if (error instanceof RuntimeError) {
      const status = error instanceof CatalogAccessDenied ? error.status_code : 502;
      raiseMaterialSyncError(event, error, status, CATALOG_UNAVAILABLE);
    }
    if (error instanceof FileNotFoundError) raiseMaterialSyncError(event, error, 502, CATALOG_UNAVAILABLE);
    if (error instanceof OSError) raiseMaterialSyncError(event, error, 500, CATALOG_UNAVAILABLE);
    throw error;
  }
  log.info("Material registry catalog fetched for library", {
    event: "material_sync_catalog_done",
    channels: catalog.channels as unknown,
    material_count: catalog.count as unknown,
    total_count: catalog.total_count as unknown,
    offset: catalog.offset as unknown,
    limit: catalog.limit as unknown,
    query: q,
  });
  return toPlainJson(catalog);
});

/** Install one uploaded material package. */
router.post("/install", {
  form: { archive: t.file() },
  response: MaterialSyncInstallResponse,
}, async ({ form: { archive } }) => {
  const event = "material_sync_install_failed";
  if (!archive.name.toLowerCase().endsWith(".zip")) {
    throw new HTTPException(422, `Uploaded file must be a ZIP archive: ${archive.name || "<unnamed>"}`);
  }
  const maxBytes = materialPackageMaxArchiveBytes();
  if (archive.size > maxBytes) {
    throw new HTTPException(413, `Uploaded file exceeds maximum size: ${maxBytes} bytes`);
  }
  let imported: Dict[];
  try {
    const archiveBytes = new Uint8Array(await archive.arrayBuffer());
    imported = (await importSavedStageAMaterialArchives({ archiveBytes })).imported_materials;
  } catch (error) {
    raiseIfCoreError(event, error);
    if (error instanceof FileNotFoundError) raiseMaterialSyncError(event, error, 404, INSTALL_UNAVAILABLE);
    if (error instanceof OSError || error instanceof RuntimeError || isValueOrTypeError(error)) {
      raiseMaterialSyncError(event, error, 422, INSTALL_UNAVAILABLE);
    }
    throw error;
  }
  log.info("Material package installed", {
    event: "material_sync_install_done",
    installed_count: imported.length,
  });
  return toPlainJson({
    status: "ok",
    message: `Installed ${imported.length} material packages`,
    installed_count: imported.length,
    installed_materials: imported.map(publicMaterialResponseItem),
  });
});

/** Install one package that the user selected in the catalog. */
router.post("/install-from-registry", {
  body: MaterialRegistryInstallRequest,
  response: MaterialSyncInstallResponse,
}, async ({ body }) => {
  const event = "material_sync_install_from_registry_failed";
  const fields = { material_id: body.material_id, revision_id: body.revision_id };
  const raise = (error: unknown, status: number, detail = INSTALL_UNAVAILABLE): never =>
    raiseMaterialSyncError(event, error, status, detail, fields);

  let entry: Dict;
  try {
    entry = await findCatalogInstallEntry(body);
  } catch (error) {
    raiseIfCoreError(event, error);
    if (error instanceof ValueError) raise(error, 422, valueErrorDetail(error, INSTALL_UNAVAILABLE));
    if (error instanceof RuntimeError) {
      raise(error, error instanceof CatalogAccessDenied ? error.status_code : 502);
    }
    if (error instanceof FileNotFoundError) raise(error, 502);
    if (error instanceof OSError) raise(error, 500);
    throw error;
  }

  let result: Dict;
  try {
    result = await installMaterialRegistryPackage({
      packageUrl: strOr(get(entry, "package_url")),
      packageSha256: strOr(get(entry, "package_sha256")),
      materialId: body.material_id,
      revisionId: body.revision_id,
      display: resolveSyncDisplay(get(entry, "display"), get(entry, "calibration_provenance")),
      channel: get(entry, "channel") as string | null,
    });
  } catch (error) {
    raiseIfCoreError(event, error);
    if (isValueOrTypeError(error) || error instanceof RuntimeError || error instanceof FileNotFoundError) {
      raise(error, 502);
    }
    if (error instanceof OSError) raise(error, 500);
    throw error;
  }

  const installed = result.installed_materials as Dict[];
  // `record_download` does nothing without an account.
  const activityRecorded = body.account_id
    ? await resourceContributionPort().recordDownload("materials", entry, body.account_id)
    : null;
  log.info("Material registry package installed from catalog", {
    event: "material_sync_install_from_registry_done",
    material_id: result.material_id as unknown,
    revision_id: result.revision_id as unknown,
    installed_count: installed.length,
  });
  return toPlainJson({
    status: "ok",
    message: `Installed ${installed.length} material packages`,
    activity_recorded: activityRecorded,
    installed_count: installed.length,
    installed_materials: installed.map(publicMaterialResponseItem),
  });
});

/** Install and update the packages of the catalog. */
router.post("/refresh", { response: MaterialSyncRefreshResponse }, async () => {
  const event = "material_sync_refresh_failed";
  let result: Dict;
  try {
    result = await refreshMaterialSyncFromRegistry();
  } catch (error) {
    raiseIfCoreError(event, error);
    if (error instanceof ValueError) {
      raiseMaterialSyncError(event, error, 422, valueErrorDetail(error, REFRESH_UNAVAILABLE));
    }
    if (error instanceof RuntimeError) raiseMaterialSyncError(event, error, 502, REFRESH_UNAVAILABLE);
    if (error instanceof OSError) raiseMaterialSyncError(event, error, 500, REFRESH_UNAVAILABLE);
    throw error;
  }
  const counts = {
    registry_url: result.registry_url as string,
    channels: result.channels as string[],
    checked_count: result.checked_count as number,
    installed_count: result.installed_count as number,
    skipped_count: result.skipped_count as number,
    failed_count: result.failed_count as number,
  };
  log.info("Material registry refresh completed", {
    event: "material_sync_refresh_done",
    ...counts,
    catalog_not_modified: result.catalog_not_modified as boolean,
  });
  return toPlainJson({
    status: counts.failed_count === 0 ? "ok" : "partial",
    message:
      `Installed ${counts.installed_count} material packages; ` +
      `skipped ${counts.skipped_count}; failed ${counts.failed_count}`,
    ...counts,
    installed_materials: (result.installed_materials as Dict[]).map(publicMaterialResponseItem),
    failures: result.failures as Dict[],
  });
});

/** Make a previously installed revision of a material current again. */
router.post("/rollback", {
  body: MaterialSyncRollbackRequest,
  response: MaterialSyncRollbackResponse,
}, async ({ body }) => {
  const event = "material_sync_rollback_failed";
  const fields = { material_id: body.material_id, revision_id: body.revision_id };
  let result: Dict;
  try {
    result = await rollbackMaterialSyncRevision({
      materialId: body.material_id, revisionId: body.revision_id,
    });
  } catch (error) {
    raiseIfCoreError(event, error);
    const status = error instanceof FileNotFoundError ? 404
      : error instanceof ValueError ? 422
        : error instanceof OSError ? 500 : null;
    if (status === null) throw error;
    raiseMaterialSyncError(event, error, status, ROLLBACK_UNAVAILABLE, fields);
  }
  log.info("Material sync rollback completed", {
    event: "material_sync_rollback_done",
    material_id: result.material_id as unknown,
    revision_id: result.revision_id as unknown,
    channel: result.channel as unknown,
  });
  return {
    status: "ok",
    message: `Rolled back ${result.material_id as string} to ${result.revision_id as string}`,
    ...result,
  };
});
