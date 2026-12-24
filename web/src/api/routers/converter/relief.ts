// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/relief.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Read-only material layers and outline for the current committed preview. Both are computed in a compute Worker.
 * `tiledFrameSchedule` serves the tiled exports.
 */
import { CoreValidationError } from "../../../core/errors";
import { type NdArray, isNdArray } from "../../../core/ndarray";
import { type FrameSchedule, type ReliefScheduleCache, reliefFrameSchedule } from "../../../core/raster_frame";
import { EOFError, KeyError, OSError, PyTypeError, ValueError } from "../../../engine/errors";
import { HTTPException, jsonResponse, withCause } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import { sessionStore, workerPool } from "../../dependencies";
import { getEditorContentRevision } from "../../editor_commit";
import { toHttpException } from "../../errors";
import { hydratePreviewCache, isPreviewCacheArtifactRef } from "../../preview_cache_artifacts";
import { replacementHistoryLock } from "../../replacement_history";
import { type ConvertGenerateRequest, OutlineFrameRequest } from "../../schemas/converter";
import type { SessionData } from "../../session_store";

import { ndarrayToImageArray } from "./common";

export const router = new APIRouter();

const ARRAYS = ["material_matrix", "mask_solid", "matched_rgb"];
const METADATA = [
  "layer_height_mm", "slot_names", "preview_colors", "color_conf", "lut_metadata", "backing_color_id", "material_source",
];
const OUTLINE_ARRAYS = ["mask_solid", "backing_mask", "keychain_vector_body"];
const OUTLINE_METADATA = [
  "keychain_vector_mm_per_unit", "slot_names", "material_source", "pixel_scale", "target_width_mm", "glb_renderer",
];

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

const isRefreshError = (error: unknown): error is Error =>
  error instanceof OSError || error instanceof EOFError || error instanceof ValueError || error instanceof PyTypeError;

/** The session, when it still has the requested revision. */
function currentSession(sessionId: string, revision: number, changed: string): SessionData {
  const session = sessionStore.get(sessionId);
  if (session === null) throw new HTTPException(404, "Preview session not found.");
  if (getEditorContentRevision(session) !== revision) throw new HTTPException(422, changed);
  return session;
}

/**
 * The preview cache of a session, reduced to what the task reads. Call it with the replacement-history lock held: the
 * copy keeps the arrays of this revision, because a colour replacement may change those of a cache in memory.
 */
function snapshotCache(session: SessionData, keys: readonly string[], missing: string): Record<string, unknown> {
  const cache = session.preview_cache ?? null;
  if (cache === null || typeof cache !== "object" || Array.isArray(cache) || cache instanceof Map) {
    throw new HTTPException(422, missing);
  }
  if (isPreviewCacheArtifactRef(cache)) return { ...cache };
  return structuredClone(Object.fromEntries(keys.filter((key) => key in cache).map((key) => [key, cache[key]])));
}

router.get("/relief-sidewall-layers/{session_id}", {
  query: { editor_content_revision: t.int().ge(0), backing_slot: t.int().ge(0).nullable().default(null) },
}, async ({ path, query, request }) => {
  const sessionId = path.session_id;
  const revision = query.editor_content_revision;
  const current = () => currentSession(
    sessionId, revision, "The material recipes changed. Request the current editor revision.");
  const lock = replacementHistoryLock(sessionId);
  const payload = await lock.run(() => {
    const session = current();
    return {
      cache: snapshotCache(session, [...ARRAYS, ...METADATA], "Run preview to load material recipes."),
      fields: ARRAYS,
      sessionLayerHeight: (session.material_layer_height_mm ?? session.layer_height_mm ?? null) as number | null,
      backingSlot: (session.material_backing_material_index ?? null) as number | null,
      requestedBackingSlot: query.backing_slot,
    };
  });
  let layers;
  try {
    layers = await workerPool.submit("converter.relief_wall_layers", payload, { signal: request.signal });
  } catch (error) {
    if (error instanceof CoreValidationError) throw withCause(toHttpException(error, "Sidewall preview"), error);
    if (!isRefreshError(error)) throw error;
    throw withCause(new HTTPException(422, "Refresh the preview to reload its material recipes."), error);
  }
  await lock.run(() => void current());
  return jsonResponse({ session_id: sessionId, editor_content_revision: revision, ...layers }, NO_STORE);
});

/** One unit-height ring and a print-space plan, reusable for either ownership. */
router.post("/outline-frame/{session_id}", { body: OutlineFrameRequest }, async ({ path, body, request }) => {
  const sessionId = path.session_id;
  const { editor_content_revision: revision, ...options } = body;
  const current = () => currentSession(sessionId, revision, "Refresh the outline for the current editor revision.");
  const relief = (options.heights !== null && Object.keys(options.heights).length > 0) || Boolean(options.heightmap_max);
  const fields = relief
    ? [...OUTLINE_ARRAYS, "material_matrix", "matched_rgb", "height_identity_rgb", "vector_relief_points"] : OUTLINE_ARRAYS;
  const lock = replacementHistoryLock(sessionId);
  const payload = await lock.run(() => {
    const session = current();
    const cache = snapshotCache(session, [...fields, ...OUTLINE_METADATA], "Run preview to load the outline.");
    const gray = options.heightmap_max ? session.heightmap_grayscale ?? null : null;
    if (options.heightmap_max && gray === null) throw new HTTPException(422, "Reload the heightmap.");
    return { cache, fields, gray, options };
  });
  let result;
  try {
    result = await workerPool.submit("converter.outline_preview", payload, { signal: request.signal });
  } catch (error) {
    if (!isRefreshError(error) && !(error instanceof KeyError)) throw error;
    throw withCause(new HTTPException(422, "Rebuild the preview to refresh the outline."), error);
  }
  await lock.run(() => void current());
  return jsonResponse({ session_id: sessionId, editor_content_revision: revision, ...result }, NO_STORE);
});

type FrameRequest = Pick<ConvertGenerateRequest,
  "enable_outline" | "enable_inner_outline" | "enable_relief" | "spacer_thick" | "color_height_map" | "height_mode" |
  "heightmap_max_height">;

/**
 * The optical layers of the whole relief, so that the outlines of all its tiles or pieces have the same layers. Null
 * when the export has no outline or no relief.
 */
export async function tiledFrameSchedule(
  cache: Record<string, unknown>, request: FrameRequest, grayscale: NdArray | null, pitch: number,
  { globalMaxHeight = null }: { globalMaxHeight?: number | null } = {},
): Promise<FrameSchedule | null> {
  if (!((request.enable_outline || request.enable_inner_outline) && request.enable_relief)) return null;
  const source = isPreviewCacheArtifactRef(cache)
    ? await hydratePreviewCache(cache, { fields: [...ARRAYS, "height_identity_rgb", "backing_mask"], mmapMode: "r" })
    : cache;
  if ((source.material_matrix ?? null) === null) return null;
  const image = (value: unknown) => (isNdArray(value) ? ndarrayToImageArray(value) : value ?? null);
  return reliefFrameSchedule({
    ...source, matched_rgb: image(source.matched_rgb), height_identity_rgb: image(source.height_identity_rgb),
  } as unknown as ReliefScheduleCache, {
    thickness: request.spacer_thick, pitch, heights: request.color_height_map,
    grayscale: request.height_mode === "heightmap" && grayscale !== null ? ndarrayToImageArray(grayscale) : null,
    maximum: request.heightmap_max_height, globalMaxHeight,
  });
}
