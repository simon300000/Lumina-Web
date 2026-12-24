// SPDX-License-Identifier: AGPL-3.0-only

// The calculations of api/routers/converter/relief.py, which run in a thread upstream.
import { LUTMetadata } from "../../config/lut_metadata";
import {
  type OutlinePreview, type OutlinePreviewCache, type OutlinePreviewOptions, buildOutlinePreview,
} from "../../core/outline_preview";
import { type ReliefWallLayers, buildReliefWallLayers } from "../../core/relief_preview_layers";
import type { ImageArray } from "../../lib/types";
import { hydratePreviewCache, isPreviewCacheArtifactRef } from "../preview_cache_artifacts";

interface CachePayload {
  /** The manifest of a preview cache, or a copy of the needed fields. */
  cache: Record<string, unknown>;
  fields: readonly string[];
}

async function loadCache({ cache, fields }: CachePayload): Promise<Record<string, unknown>> {
  return isPreviewCacheArtifactRef(cache) ? hydratePreviewCache(cache, { fields, mmapMode: "r" }) : cache;
}

/** Messages between Workers drop the class of LUTMetadata, and with it the source kind in its extensions. */
function restoreLutMetadata(value: unknown): unknown {
  return value !== null && typeof value === "object" && !(value instanceof LUTMetadata) &&
    (value as { extensions?: unknown }).extensions instanceof Map ? new LUTMetadata(value) : value;
}

export async function workerReliefWallLayers(
  { sessionLayerHeight, backingSlot, requestedBackingSlot, ...source }: CachePayload & {
    sessionLayerHeight: number | null;
    backingSlot: number | null;
    /** Static archive previews also accept a live backing selection at generation time. */
    requestedBackingSlot: number | null;
  },
): Promise<ReliefWallLayers> {
  const cache = await loadCache(source);
  return buildReliefWallLayers({ ...cache, lut_metadata: restoreLutMetadata(cache.lut_metadata) }, {
    sessionLayerHeight,
    backingSlot: requestedBackingSlot !== null && cache.material_source === "material_archive"
      ? requestedBackingSlot : backingSlot,
  });
}

export async function workerOutlinePreview(
  { gray, options, ...source }: CachePayload & { gray: ImageArray | null; options: OutlinePreviewOptions },
): Promise<OutlinePreview> {
  return buildOutlinePreview(await loadCache(source) as unknown as OutlinePreviewCache, gray, options);
}
