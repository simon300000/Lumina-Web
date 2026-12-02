// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/resources.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Browse locally packaged public resources and install a selected revision. There is no offline collection in
 * Lumina-Web (plan 2.2 item 6), so `catalog` is empty, `install` reports it as unavailable and `status` says so.
 * The `local_client` dependency of upstream guards the loopback server and does not exist here (plan 3).
 */
import { installLutSeedRevision, lutSeedCatalog, lutSeedStatus, restoreLutSeed } from "../lut_seed";
import { installMaterialSeedRevision, materialSeedCatalog, materialSeedStatus, restoreMaterialSeed } from "../material_seed";
import { listMaterialRegistryCatalog } from "../../core/single_stage/material_registry_client";
import { toPlainJson } from "../../core/single_stage/python_support";
import { HTTPError } from "../../core/http_client";
import {
  defaultRegistryUrl, isStaticCatalog, lutRegistryUrl, materialRegistryUrl, resourceProvider,
} from "../../core/public_resources";
import { SeedBusyError } from "../../core/resource_seed";
import { saveSourcePreferences, sourceSettingsStatus } from "../../core/resource_sources";
import {
  AttributeError, BadZipFile, FileExistsError, FileNotFoundError, KeyError, OSError, PyTypeError, RuntimeError,
  ValueError,
} from "../../engine/errors";
import { HTTPException } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { lutRouterPort } from "../services/lut_registry_ports";
import { LutRegistryError, fetchRemoteCatalog } from "../services/lut_registry_sync";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/resources");
const log = getLogger("api.routers.resources");
type Dict = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type ResourceKind = "materials" | "luts";
const ResourceKindSchema = t.literal("materials", "luts");

export const OfflineInstallRequest = t.model(
  "OfflineInstallRequest",
  { resource_id: t.str().minLength(1), revision_id: t.str().minLength(1) },
  { extra: "forbid", stripStrings: true },
);

/** `raise … from exc`. */
function caused<T extends Error>(error: T, cause: unknown): T {
  Object.defineProperty(error, "cause", { value: cause, configurable: true, writable: true });
  return error;
}

/** `with _resource_errors(kind, action)`. */
async function resourceErrors<T>(kind: ResourceKind, action: string, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SeedBusyError) throw caused(new HTTPException(409, error.message), error);
    if (error instanceof FileNotFoundError) throw caused(new HTTPException(404, error.message), error);
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof RuntimeError ||
      error instanceof PyTypeError || error instanceof KeyError || error instanceof BadZipFile
    ) {
      // The material and LUT registry installers also hold exclusive writer locks.
      if ((error as { cause?: unknown }).cause instanceof FileExistsError) {
        throw caused(new HTTPException(409, "Another resource installation is in progress"), error);
      }
      log.warning("Offline resource operation failed", {
        event: "resource_seed_operation_failed", resource_kind: kind, operation: action,
        error_type: error.name, error_message: error.message,
      });
      throw caused(new HTTPException(422, "Verify the offline resource collection and try again."), error);
    }
    throw error;
  }
}

async function resourceStatus(): Promise<Dict> {
  const [materialUrl, lutUrl] = [await materialRegistryUrl(), await lutRegistryUrl()];
  return {
    materials: { configured: Boolean(materialUrl), provider: await resourceProvider("MATERIAL"), seed: await materialSeedStatus() },
    luts: { configured: Boolean(lutUrl), provider: await resourceProvider("LUT"), seed: await lutSeedStatus() },
    source_repository: "https://github.com/lumina-layer-studio/Lumina-materials",
    source_settings: {
      ...(await sourceSettingsStatus()),
      urls: { materials: materialUrl, luts: lutUrl },
      default_urls: { materials: defaultRegistryUrl("MATERIAL"), luts: defaultRegistryUrl("LUT") },
      default_provider: (await isStaticCatalog(defaultRegistryUrl("MATERIAL"))) ? "github" : "registry",
    },
  };
}

router.get("/status", {}, async () => toPlainJson(await resourceStatus()));

export const SourceSettingsRequest = t.model(
  "SourceSettingsRequest",
  { mode: t.literal("default", "github", "mirror"), mirror_url: t.str().maxLength(2048).default("") },
  { extra: "forbid" },
);

router.put("/source", { body: SourceSettingsRequest }, async ({ body }) => {
  try {
    await saveSourcePreferences(body.mode, body.mirror_url);
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof AttributeError) {
      throw caused(new HTTPException(422, error.message), error);
    }
    if (error instanceof OSError) {
      throw caused(new HTTPException(503, "Resource source settings could not be saved. Check local storage and retry."), error);
    }
    throw error;
  }
  return toPlainJson(await resourceStatus());
});

export const SourceCheckRequest = t.model(
  "SourceCheckRequest",
  { kind: ResourceKindSchema, expected_url: t.str().maxLength(2048) },
  { extra: "forbid" },
);

router.post("/source/check", { body: SourceCheckRequest }, async ({ body }) => {
  const url = body.kind === "materials" ? materialRegistryUrl : lutRegistryUrl;
  const source = await url();
  if (source !== body.expected_url) {
    throw new HTTPException(409, "The resource source changed. Reload the source settings and retry.");
  }
  if (!source) throw new HTTPException(503, "The resource source is not configured.");
  let result: Dict;
  try {
    result = body.kind === "materials"
      ? await listMaterialRegistryCatalog({ limit: 1, useCache: false })
      : await fetchRemoteCatalog({ limit: 1, refresh: true });
  } catch (error) {
    if (
      error instanceof LutRegistryError || error instanceof HTTPError || error instanceof ValueError ||
      error instanceof RuntimeError || error instanceof OSError
    ) {
      throw caused(
        new HTTPException(502, "The catalog could not be reached. Retry, choose another source or browse an offline pack."),
        error,
      );
    }
    throw error;
  }
  if (source !== (await url())) throw new HTTPException(409, "The resource source changed. Retry the check.");
  return { sourceUrl: source, state: result.cached ? "cached" : "ready", fetchedAt: result.fetched_at ?? null };
});

router.get("/{kind}/catalog", { path: { kind: ResourceKindSchema } }, async ({ path }) =>
  toPlainJson(await resourceErrors(path.kind, "catalog", () => (path.kind === "materials" ? materialSeedCatalog() : lutSeedCatalog()))));

router.post("/{kind}/install", { path: { kind: ResourceKindSchema }, body: OfflineInstallRequest }, async ({ path, body }) =>
  toPlainJson(await resourceErrors(path.kind, "install", async () => {
    if (path.kind === "materials") return installMaterialSeedRevision(body.resource_id, body.revision_id);
    const result = await installLutSeedRevision(body.resource_id, body.revision_id);
    if (result.installed_count) lutRouterPort().invalidateLutDetailsServiceCache();
    return result;
  })));

router.post("/{kind}/restore", { path: { kind: ResourceKindSchema } }, async ({ path }) =>
  toPlainJson(await resourceErrors(path.kind, "restore", async () => {
    const result = path.kind === "materials" ? await restoreMaterialSeed() : await restoreLutSeed();
    if (path.kind === "luts") lutRouterPort().invalidateLutDetailsServiceCache();
    return result;
  })));

