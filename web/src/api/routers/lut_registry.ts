// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/lut_registry.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Lumina Studio API — Cloud LUT Registry Router. */
import { resourceContributionPort } from "../../core/single_stage/material_ports";
import { toPlainJson } from "../../core/single_stage/python_support";
import { HTTPException } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { addMatchingSeedPreviews } from "../lut_seed";
import { lutRouterPort } from "../services/lut_registry_ports";
import {
  LutRegistryError,
  fetchRemoteCatalog,
  installLutPackage,
  registryStatus,
  restoreLutRevision,
} from "../services/lut_registry_sync";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/lut-registry");
const log = getLogger("api.routers.lut_registry");

/** Request body for installing one server-resolved cloud LUT revision. */
export const LutRegistryInstallRequest = t.model("LutRegistryInstallRequest", {
  lut_id: t.str().minLength(1),
  revision_id: t.str().minLength(1),
  channels: t.list(t.str()).nullable().default(null),
  account_id: t.str().maxLength(200).nullable().default(null),
});

export const LutRegistryRestoreRequest = t.model("LutRegistryRestoreRequest", {
  lut_id: t.str().minLength(1).maxLength(500),
  revision_id: t.str().minLength(1).maxLength(500),
});

function toHttpException(error: unknown): unknown {
  return error instanceof LutRegistryError ? new HTTPException(error.status_code, error.message) : error;
}

/** Return the remote LUT catalog for configured or requested channels. */
router.get("/catalog", {
  query: {
    channel: t.list(t.str()).nullable().default(null),
    limit: t.int().ge(1).default(200),
    offset: t.int().ge(0).default(0),
    refresh: t.bool().default(false),
  },
}, async ({ query }) => {
  try {
    const { channel: channels, limit, offset, refresh } = query;
    return toPlainJson(addMatchingSeedPreviews(await fetchRemoteCatalog({ channels, limit, offset, refresh })));
  } catch (error) {
    throw toHttpException(error);
  }
});

/** Install one cloud LUT package resolved from the server-side catalog. */
router.post("/install", { body: LutRegistryInstallRequest }, async ({ body }) => {
  let record;
  try {
    record = await installLutPackage(body.lut_id, body.revision_id, body.channels);
    lutRouterPort().invalidateLutDetailsServiceCache();
  } catch (error) {
    throw toHttpException(error);
  }
  log.info("Cloud LUT installed", {
    event: "lut_registry_install_done",
    lut_id: record.lut_id as unknown,
    revision_id: record.revision_id as unknown,
    content_hash: record.content_hash as unknown,
  });
  // `record_download` does nothing without an account.
  const activityRecorded = body.account_id
    ? await resourceContributionPort().recordDownload("luts", record, body.account_id)
    : null;
  return toPlainJson({ ...record, activity_recorded: activityRecorded });
});

/** Fetch only the authorized catalog artwork for the displayed page. */
router.get("/previews", {
  query: {
    lut_id: t.list(t.str()).minLength(1).maxLength(24),
    channel: t.list(t.str()).nullable().default(null),
  },
}, async ({ query }) => {
  try {
    const { lut_id: previewIds, channel: channels } = query;
    return toPlainJson(await fetchRemoteCatalog({ channels, previewIds, limit: previewIds.length }));
  } catch (error) {
    throw toHttpException(error);
  }
});

router.post("/restore", { body: LutRegistryRestoreRequest }, async ({ body }) => {
  let record;
  try {
    record = await restoreLutRevision(body.lut_id, body.revision_id);
    lutRouterPort().invalidateLutDetailsServiceCache();
  } catch (error) {
    throw toHttpException(error);
  }
  log.info("Local LUT revision restored", {
    event: "lut_registry_restore_done",
    lut_id: body.lut_id,
    revision_id: body.revision_id,
  });
  return toPlainJson(record);
});

/** Return local cloud LUT registry sync status. */
router.get("/status", {}, async () => toPlainJson(await registryStatus()));
