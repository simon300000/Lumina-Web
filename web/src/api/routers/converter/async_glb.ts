// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/async_glb.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// The token/revision claims, publication checks and status are as in Python. Differences: the build runs as
// the compute task "converter.preview_glb" instead of on a thread; at most two run at once and a new job for
// a session removes its queued predecessor, like the original executor. `task_cancellation_scope(is_current)`
// becomes an abort of the task once the session no longer owns the job (checked every 100 ms and at each
// step here). The recent-mesh slot is kept here and handed to the task (see preview_mesh_cache.ts). Workshop forms
// are not available (see generation_params.ts).
import { generateSegmentedGlbFilename } from "../../../core/naming";
import { TaskCancelled } from "../../../core/task_cancellation";
import { RuntimeError } from "../../../engine/errors";
import { HTTPException } from "../../../engine/http";
import { fileExists, newTempPath, removeFile } from "../../../engine/storage";
import { workerPool } from "../../dependencies";
import { internalProcessingError, previewSessionExpired, toHttpException } from "../../errors";
import type { FileRegistry } from "../../file_registry";
import {
  PREVIEW_CACHE_REVISION_KEY, isPreviewCacheArtifactRef, mergePreviewCacheMetadata,
} from "../../preview_cache_artifacts";
import {
  GLB_CACHE_UNAVAILABLE_MESSAGE, GlbPreviewCacheUnavailableError, type PreviewGlbRenderer, RecentPreviewMesh,
  requestedRenderer,
} from "../../preview_mesh_cache";
import { type SessionStore, sessionAssetLock } from "../../session_store";
import { getLogger } from "../../structured_logging";
import type { GlbBuildResult } from "../../workers/converter_workers";

const log = getLogger("api.routers.converter.async_glb");
export const RECENT_MESH = new RecentPreviewMesh();
const GLB_BUILD_FAILED_MESSAGE = "3D preview could not be updated. Re-run preview and try again.";
const GLB_SCHEDULE_CAS_ATTEMPTS = 8;
const MAX_CONCURRENT_GLB_BUILDS = 2;
const CURRENT_CHECK_INTERVAL_MS = 100;

type Cache = Record<string, any>;
type Guard = [path: string[], revision: unknown];

function cacheState(cache: Cache): Cache {
  if (isPreviewCacheArtifactRef(cache)) {
    const metadata = cache.metadata;
    return metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
  }
  return cache;
}

const cacheValue = (cache: Cache, key: string): unknown => cacheState(cache)[key] ?? null;
const isDict = (value: unknown): value is Cache =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Map);

function cachePublicationGuard(cache: Cache): Guard {
  const revision = cacheValue(cache, PREVIEW_CACHE_REVISION_KEY);
  const artifact = isPreviewCacheArtifactRef(cache);
  if (typeof revision === "string" && revision) {
    return [artifact ? ["metadata", PREVIEW_CACHE_REVISION_KEY] : [PREVIEW_CACHE_REVISION_KEY], revision];
  }
  return [artifact ? ["metadata", "glb_job_token"] : ["glb_job_token"], cacheValue(cache, "glb_job_token")];
}

const sameGuard = (a: Guard, b: Guard | null) =>
  b !== null && a[0].length === b[0].length && a[0].every((part, i) => part === b[0][i]) && a[1] === b[1];

function withCacheMetadata(cache: Cache, metadata: Record<string, unknown>): Cache {
  if (isPreviewCacheArtifactRef(cache)) return mergePreviewCacheMetadata(cache, metadata);
  return { ...(cache as Cache), ...metadata, [PREVIEW_CACHE_REVISION_KEY]: crypto.randomUUID().replaceAll("-", "") };
}

interface GlbFailure {
  status: number;
  detail: Record<string, unknown>;
}

/** The metadata that records a failed build: the text of earlier versions and the mapped error. */
function glbFailure(error: unknown): { glb_error: string; glb_failure: GlbFailure } {
  const mapped = error instanceof GlbPreviewCacheUnavailableError
    ? previewSessionExpired(GLB_CACHE_UNAVAILABLE_MESSAGE) : toHttpException(error, "preview_3d");
  const detail = mapped.detail as Record<string, unknown>;
  return {
    glb_error: mapped.status_code === 500 ? GLB_BUILD_FAILED_MESSAGE : String(detail.message),
    glb_failure: { status: mapped.status_code, detail: { ...detail, request_id: newToken() } },
  };
}

/** The error answer of `/glb-status` for a failed or unavailable publication. */
export function glbStatusException(cache: Cache, jobToken: string | null): HTTPException {
  const state = cacheState(cache);
  const failure = state.glb_failure;
  if (isDict(failure)) {
    return new HTTPException(failure.status as number, {
      ...(failure.detail as Record<string, unknown>), job_token: jobToken,
    });
  }
  // A URL in an error snapshot failed registry validation. Older sessions can also carry the cache-unavailable
  // message without a structured error.
  const unavailable = state.glb_url || state.glb_error === GLB_CACHE_UNAVAILABLE_MESSAGE;
  const mapped = unavailable ? previewSessionExpired() : internalProcessingError("preview_3d");
  return new HTTPException(mapped.status_code, { ...(mapped.detail as Record<string, unknown>), job_token: jobToken });
}

const newToken = () => crypto.randomUUID().replaceAll("-", "");
const now = () => Date.now() / 1000;

async function cleanupUnregisteredGlb(
  path: string | null, { sessionId, jobToken, reason }: { sessionId: string; jobToken: string; reason: string },
): Promise<void> {
  if (!path) return;
  try {
    await removeFile(path);
  } catch (error) {
    log.warning("Failed to clean unregistered GLB output", {
      event: "converter_glb_unregistered_cleanup_failed",
      session_id: sessionId,
      job_token: jobToken,
      path,
      reason,
      error_type: (error as Error).name,
      error_message: (error as Error).message,
    });
  }
}

/** `_session_owns_temp_path` */
async function sessionOwnsTempPath(store: SessionStore, sessionId: string, path: unknown): Promise<boolean> {
  if (typeof path !== "string" || !path) return false;
  return store.getTempFilePaths(sessionId).includes(path) && (await fileExists(path));
}

// ---------------------------------------------------------------- job queue (the two-thread executor)

interface Job {
  key: string;
  start: () => Promise<void>;
  started: boolean;
}

const queue: Job[] = [];
const jobs = new Map<string, Job>();
let running = 0;

function pump(): void {
  while (running < MAX_CONCURRENT_GLB_BUILDS && queue.length) {
    const job = queue.shift()!;
    job.started = true;
    running += 1;
    void job.start().finally(() => {
      running -= 1;
      if (jobs.get(job.key) === job) jobs.delete(job.key);
      pump();
    });
  }
}

/** Settles once no GLB job is queued or running (for tests and shutdown). */
export async function waitForGlbJobs(): Promise<void> {
  while (running > 0 || queue.length > 0) await new Promise((resolve) => setTimeout(resolve, 10));
}

function submitGlbJob(
  sessionId: string,
  jobToken: string,
  store: SessionStore,
  registry: FileRegistry,
  scheduledAt: number,
): void {
  const key = sessionId;
  const current = store.get(sessionId);
  const currentCache = current ? current.preview_cache ?? null : null;
  if (!currentCache || cacheValue(currentCache, "glb_job_token") !== jobToken) return;
  const previous = jobs.get(key);
  if (previous !== undefined && !previous.started) queue.splice(queue.indexOf(previous), 1);
  const job: Job = {
    key, started: false, start: () => runGlbBuildJob(sessionId, jobToken, store, registry, scheduledAt),
  };
  jobs.set(key, job);
  queue.push(job);
  pump();
}

/**
 * Start a background GLB rebuild: atomically claim the latest stored cache with a fresh `glb_job_token`
 * (clearing earlier results) and queue the build. Returns the token.
 */
export function scheduleGlbBuild(
  sessionId: string,
  store: SessionStore,
  registry: FileRegistry,
  cache: Cache,
  { metadataUpdates = null }: { metadataUpdates?: Record<string, unknown> | null } = {},
): string {
  let candidateCache = cache;
  const claimedMetadata = { ...(metadataUpdates ?? {}) };
  let jobToken: string | null = null;
  let publicationGuard: Guard | null = null;
  for (let attempt = 0; attempt < GLB_SCHEDULE_CAS_ATTEMPTS; attempt++) {
    const [revisionPath, expectedRevision] = cachePublicationGuard(candidateCache);
    const candidateToken = newToken();
    const pendingCache = withCacheMetadata(candidateCache, {
      ...claimedMetadata,
      glb_job_token: candidateToken,
      // The viewer keeps showing the last publication during a rebuild. Only cleanup may use it, never status or
      // generation.
      previous_glb_url: cacheValue(candidateCache, "glb_url") || cacheValue(candidateCache, "previous_glb_url"),
      glb_url: null,
      glb_error: null,
      glb_failure: null,
      glb_renderer: null,
      glb_fallback_reason: null,
      glb_started_at: now(),
    });
    if (store.compareAndSet(sessionId, "preview_cache", pendingCache, { revisionPath, expectedRevision })) {
      jobToken = candidateToken;
      publicationGuard = cachePublicationGuard(pendingCache);
      break;
    }
    const sessionData = store.get(sessionId);
    const latestCache = sessionData ? sessionData.preview_cache ?? null : null;
    if (!isDict(latestCache)) throw new GlbPreviewCacheUnavailableError(GLB_CACHE_UNAVAILABLE_MESSAGE);
    candidateCache = latestCache;
  }
  if (jobToken === null) throw new RuntimeError("Preview cache changed repeatedly while scheduling the 3D preview.");

  let submitSucceeded = true;
  try {
    submitGlbJob(sessionId, jobToken, store, registry, performance.now());
  } catch (error) {
    submitSucceeded = false;
    log.warning("GLB build could not be scheduled", {
      event: "converter_glb_schedule_failed",
      session_id: sessionId,
      job_token: jobToken,
      error_type: (error as Error).name,
      error_message: (error as Error).message,
    });
    const latestSession = store.get(sessionId);
    const latestCache = latestSession !== null ? latestSession.preview_cache ?? null : null;
    if (
      isDict(latestCache) && cacheValue(latestCache, "glb_job_token") === jobToken &&
      sameGuard(cachePublicationGuard(latestCache), publicationGuard)
    ) {
      const failedCache = withCacheMetadata(latestCache, {
        glb_url: null, ...glbFailure(error), glb_completed_at: now(),
      });
      store.compareAndSet(sessionId, "preview_cache", failedCache, {
        revisionPath: publicationGuard![0], expectedRevision: publicationGuard![1],
      });
    }
  }
  if (submitSucceeded) {
    log.debug("GLB build scheduled", { event: "converter_glb_scheduled", session_id: sessionId, job_token: jobToken });
  }
  return jobToken;
}

/** The job body: build in a compute task, then register and publish if the claim still holds. */
async function runGlbBuildJob(
  sessionId: string,
  jobToken: string,
  store: SessionStore,
  registry: FileRegistry,
  scheduledAt: number | null = null,
): Promise<void> {
  const started = performance.now();
  const queueWaitMs = scheduledAt !== null ? Math.max(0, started - scheduledAt) : 0;
  let targetPath: string | null = null;
  let glbPath: string | null = null;
  let registeredGlbId: string | null = null;
  let adopted = false;
  let guard: Guard | null = null;
  let result: GlbBuildResult | null = null;
  try {
    let sessionData = store.get(sessionId);
    if (sessionData === null) {
      log.debug("GLB build aborted: session vanished", {
        event: "converter_glb_aborted_no_session", session_id: sessionId, job_token: jobToken,
      });
      return;
    }
    let latestCache = sessionData.preview_cache ?? null;
    if (latestCache === null) {
      log.debug("GLB build aborted: preview cache cleared", {
        event: "converter_glb_aborted_no_cache", session_id: sessionId, job_token: jobToken,
      });
      return;
    }
    if (cacheValue(latestCache, "glb_job_token") !== jobToken) {
      log.debug("GLB build aborted: superseded by newer job", {
        event: "converter_glb_aborted_superseded",
        session_id: sessionId,
        job_token: jobToken,
        current_job_token: cacheValue(latestCache, "glb_job_token"),
      });
      return;
    }
    guard = cachePublicationGuard(latestCache);
    targetPath = newTempPath(".glb");
    const isCurrent = (): boolean => {
      const current = store.get(sessionId);
      const owned = current ? current.preview_cache ?? null : null;
      return owned !== null && cacheValue(owned, "glb_job_token") === jobToken &&
        sameGuard(cachePublicationGuard(owned), guard);
    };

    const ownsVectorSource = await sessionOwnsTempPath(
      store, sessionId, cacheState(latestCache).vector_parse_clip_cache_path,
    );
    if (!isCurrent()) throw new TaskCancelled();
    const controller = new AbortController();
    const timer = setInterval(() => {
      if (!isCurrent()) controller.abort();
    }, CURRENT_CHECK_INTERVAL_MS);
    try {
      result = await workerPool.submit("converter.preview_glb", {
        sessionId, cache: latestCache, outputPath: targetPath, ownsVectorSource, recent: RECENT_MESH.snapshot(),
      }, { signal: controller.signal });
    } finally {
      clearInterval(timer);
    }
    glbPath = result.path;
    if (glbPath && result.key !== null && !result.reused) {
      await RECENT_MESH.remember(result.key, glbPath, result.color_contours);
    }
    if (!isCurrent()) throw new TaskCancelled();

    sessionData = store.get(sessionId);
    latestCache = sessionData ? sessionData.preview_cache ?? null : null;
    if (latestCache === null) return;
    if (cacheValue(latestCache, "glb_job_token") !== jobToken || !sameGuard(cachePublicationGuard(latestCache), guard)) {
      log.debug("GLB build result discarded: superseded after completion", {
        event: "converter_glb_discarded_after_build",
        session_id: sessionId,
        job_token: jobToken,
        current_job_token: cacheValue(latestCache, "glb_job_token"),
      });
      return;
    }

    // Cleanup must see either no registration or the published cache URL.
    const [built, claim] = [result, guard];
    let currentCache: Cache = latestCache;
    const published = await sessionAssetLock(sessionId).run(async () => {
      const cacheUpdates: Record<string, unknown> = {};
      if (glbPath && (await fileExists(glbPath))) {
        registeredGlbId = await registry.registerPath(sessionId, glbPath, generateSegmentedGlbFilename(sessionId));
        const registeredSession = store.get(sessionId);
        const registeredCache = registeredSession !== null ? registeredSession.preview_cache ?? null : null;
        const currentToken = isDict(registeredCache) ? cacheValue(registeredCache, "glb_job_token") : null;
        if (
          registeredCache === null || currentToken !== jobToken ||
          !sameGuard(cachePublicationGuard(registeredCache), claim)
        ) {
          log.debug("GLB registration discarded after ownership changed", {
            event: "converter_glb_discarded_after_registration",
            session_id: sessionId,
            job_token: jobToken,
            current_job_token: currentToken,
            reason: registeredCache === null ? "session_missing" : "superseded",
          });
          return null;
        }
        currentCache = registeredCache;
        cacheUpdates.glb_url = `/api/files/${registeredGlbId}`;
        cacheUpdates.previous_glb_url = null;
        cacheUpdates.glb_error = null;
        cacheUpdates.glb_failure = null;
        cacheUpdates.glb_renderer = built.renderer;
        cacheUpdates.glb_fallback_reason = built.fallback_reason;
        if (built.has_color_contours) cacheUpdates.color_contours = built.color_contours;
      } else {
        cacheUpdates.glb_url = null;
        Object.assign(cacheUpdates, glbFailure(new RuntimeError(GLB_BUILD_FAILED_MESSAGE)));
        log.warning("GLB build produced no output path", {
          event: "converter_glb_no_output",
          session_id: sessionId,
          job_token: jobToken,
          error_type: "missing_output",
          error_message: "generate_segmented_glb returned no path",
        });
      }
      cacheUpdates.glb_completed_at = now();
      const completedCache = withCacheMetadata(currentCache, cacheUpdates);
      if (!store.compareAndSet(sessionId, "preview_cache", completedCache, {
        revisionPath: claim[0], expectedRevision: claim[1],
      })) {
        log.debug("GLB result discarded during atomic publication", {
          event: "converter_glb_discarded_during_publish",
          session_id: sessionId,
          job_token: jobToken,
          reason: "session_or_revision_changed",
        });
        return null;
      }
      adopted = true;
      return cacheUpdates;
    });
    if (published === null) return;
    const executionMs = Math.max(0, performance.now() - started);
    const timings: Record<string, number> = {};
    const raw = result.segmented_glb_timings;
    if (isDict(raw)) {
      for (const name of [
        "downsample_s", "unique_s", "merge_s", "mask_build_s", "mesh_loop_s", "backing_s", "canvas_bounds_s",
        "export_s", "total_s",
      ]) {
        const value = Number(raw[name]);
        if (raw[name] !== null && raw[name] !== undefined && Number.isFinite(value) && value >= 0) {
          timings[name] = Math.round(value * 1e6) / 1e6;
        }
      }
    }
    log.info("GLB build completed", {
      event: "converter_glb_completed",
      session_id: sessionId,
      job_token: jobToken,
      duration_ms: Math.round(executionMs * 10) / 10,
      queue_wait_ms: Math.round(queueWaitMs * 1000) / 1000,
      execution_ms: Math.round(executionMs * 1000) / 1000,
      segmented_glb_timings: timings,
      renderer: (published.glb_renderer as PreviewGlbRenderer | undefined) ?? null,
      fallback_reason: result.fallback_reason,
      mesh_reused: result.reused,
      glb_url_set: published.glb_url !== null,
    });
  } catch (error) {
    if (error instanceof TaskCancelled) {
      log.debug("Superseded GLB build stopped", {
        event: "converter_glb_cancelled", session_id: sessionId, job_token: jobToken,
      });
      return;
    }
    const failure = glbFailure(error);
    log.warning("GLB build failed", {
      event: "converter_glb_build_failed",
      session_id: sessionId,
      job_token: jobToken,
      request_id: failure.glb_failure.detail.request_id,
      error_type: error instanceof Error ? error.name : typeof error,
      error_message: error instanceof Error ? error.message : String(error),
      error,
    });
    const sessionData = store.get(sessionId);
    const latestCache = sessionData ? sessionData.preview_cache ?? null : null;
    if (latestCache === null) return;
    if (guard === null || cacheValue(latestCache, "glb_job_token") !== jobToken ||
      !sameGuard(cachePublicationGuard(latestCache), guard)) {
      return;
    }
    const failedCache = withCacheMetadata(latestCache, {
      glb_url: null, ...failure, glb_completed_at: now(),
    });
    store.compareAndSet(sessionId, "preview_cache", failedCache, { revisionPath: guard[0], expectedRevision: guard[1] });
  } finally {
    if (registeredGlbId !== null && !adopted) await registry.cleanupFile(registeredGlbId);
    else if ((glbPath !== null || targetPath !== null) && !adopted) {
      await cleanupUnregisteredGlb(glbPath ?? targetPath, { sessionId, jobToken, reason: "preview_not_published" });
    }
  }
}

export interface RegisteredGlb {
  file_id: string;
  url: string;
  path: string;
}

/** The current preview GLB that this session owns. `includePrevious` also accepts the one before a rebuild. */
export async function resolveRegisteredPreviewGlb(
  cache: Cache, sessionId: string, registry: FileRegistry, { includePrevious = false } = {},
): Promise<RegisteredGlb | null> {
  let url = cacheValue(cache, "glb_url");
  if (includePrevious && !url) url = cacheValue(cache, "previous_glb_url");
  if (typeof url !== "string" || !url.trim()) return null;
  const urlPath = url.split("?", 1)[0]!.replace(/\/+$/, "");
  const fileId = urlPath.includes("/api/files/") ? urlPath.split("/").at(-1)! : "";
  if (!fileId) return null;
  const entry = await registry.getEntry(fileId);
  if (entry === null || entry.session_id !== sessionId || !entry.is_public) return null;
  const resolved = await registry.resolve(fileId);
  return resolved === null ? null : { file_id: fileId, url, path: resolved.path };
}

export interface GlbStatus {
  status: "pending" | "ready" | "error" | "idle";
  glb_url: string | null;
  job_token: string | null;
  error: string | null;
  requested_renderer: PreviewGlbRenderer | null;
  renderer: PreviewGlbRenderer | null;
  fallback_reason: string | null;
}

/**
 * Translate a session's cache into the public GLB build status. A published URL must still resolve to a file of
 * the session. Call it with `sessionAssetLock(sessionId)` held.
 */
export async function getGlbStatus(cache: Cache, sessionId: string, registry: FileRegistry): Promise<GlbStatus> {
  const state = cacheState(cache);
  const token = state.glb_job_token ?? null;
  const url = state.glb_url ?? null;
  let err = state.glb_error ?? null;
  let status: GlbStatus["status"];
  if (typeof url === "string" && url) {
    if (await resolveRegisteredPreviewGlb(cache, sessionId, registry) !== null) status = "ready";
    else {
      status = "error";
      err = GLB_CACHE_UNAVAILABLE_MESSAGE;
    }
  } else if (typeof err === "string" && err) status = "error";
  else if (typeof token === "string" && token) status = "pending";
  else status = "idle";
  return {
    status,
    glb_url: status === "ready" ? url : null,
    job_token: token || null,
    error: status === "error" ? err : null,
    requested_renderer: status !== "idle" ? requestedRenderer(state) : null,
    renderer: status === "ready" ? state.glb_renderer ?? null : null,
    fallback_reason: status === "ready" ? state.glb_fallback_reason ?? null : null,
  };
}
