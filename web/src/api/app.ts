// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/app.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Differences from the server version: `AsyncJobMiddleware` is not needed because requests have no proxy
// timeout, CORS and serving the frontend do not apply, and cleanup only runs while a page is open.
import { CoreError } from "../core/errors";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../core/material_dynamic_errors";
import { TaskCancelled } from "../core/task_cancellation";
import { WorkshopBackendError } from "../core/workshop/errors";
import { isMemoryError } from "../engine/errors";
import { ResourceLoadError } from "../engine/site_files";
import { type EngineRequest, HTTPException, HttpResponse, jsonResponse } from "../engine/http";
import { STORAGE_PATH_HEADER } from "../engine/protocol";
import { APIRouter, RequestValidationError, dispatch } from "../engine/router";
import * as t from "../engine/schema";
import { cleanupAbandonedFiles, getEngineId } from "../engine/storage";
import { tryLock } from "../engine/db";
import { startMaterialSyncAutoRefreshTasks } from "./material_sync_scheduler";
import { activeRequests, fileRegistry, sessionStore, workerPool } from "./dependencies";
import { internalProcessingError, processingStage, resourceError, toHttpException } from "./errors";
import { startFeedbackCleanup } from "./feedback_assembler";
import { serveFile } from "./file_response";
import { touchSession } from "./session_touch";
import { router as calibrationRouter } from "./routers/calibration";
import { router as contributionsRouter } from "./routers/contributions";
import { router as converterRouter } from "./routers/converter";
import { createE2eRouter } from "./routers/e2e";
import { router as extractorRouter } from "./routers/extractor";
import { router as feedbackRouter } from "./routers/feedback";
import { router as fiveColorRouter } from "./routers/five_color";
import { router as healthRouter } from "./routers/health";
import { router as lutRouter } from "./routers/lut";
import { router as lutRegistryRouter } from "./routers/lut_registry";
import { router as materialSyncRouter } from "./routers/material_sync";
import { router as projectsRouter } from "./routers/projects";
import { cleanupProjectMaterials } from "./project_resources";
import { router as resourceActivityRouter } from "./routers/resource_activity";
import { router as resourcesRouter } from "./routers/resources";
import { router as sessionRouter } from "./routers/session";
import { router as singleStageRouter } from "./routers/single_stage";
import { router as slicerRouter } from "./routers/slicer";
import { router as systemRouter } from "./routers/system";
import { startContributionWorker } from "./services/contribution_queue";
import { router as vectorizerRouter } from "./routers/vectorizer";
import { router as workshopPausedRouter } from "./routers/workshop_paused";
import { type LogExtra, getLogger } from "./structured_logging";
import { wirePorts } from "./ports_wiring";

const log = getLogger("api.app");

// Connect the implementations of the services ports. Here rather than in startApp(), so Node tests that only
// import the app get them too.
wirePorts();

const VALIDATION_LOG_MESSAGE_LIMIT = 1200;
const CLIENT_LOG_FIELD_LIMIT = 256;
const CLIENT_LOG_DETAILS_DEPTH = 4;
const CLIENT_LOG_DETAILS_ITEMS = 24;
const CLIENT_LOG_DETAILS_STRING_LIMIT = 1200;
const CLIENT_LOG_REDACTED_LOCAL_PATH = "<redacted:local-path>";
const WINDOWS_LOCAL_PATH = /\b[A-Za-z]:[\\/][^\s"'<>),:;]*/g;
const POSIX_LOCAL_PATH = new RegExp(
  "(^|[^A-Za-z0-9._~%-])" +
    "(/(?:Users|private|tmp|var|Volumes|home|opt|mnt|workspace|workspaces|app|data|output)" +
    "(?:/[^\\s\"'<>),:;]*)?)" +
    "(?=$|[\\s\"'<>),:;])",
  "g",
);

/** Return a bounded log message without changing the HTTP response body. */
function truncateLogMessage(message: string, limit: number): string {
  const characters = [...message];
  return characters.length <= limit ? message : `${characters.slice(0, limit).join("")}...<truncated>`;
}

/** Redact local filesystem fragments in frontend diagnostic payloads. */
function redactLocalPaths(value: string): string {
  return value
    .replace(WINDOWS_LOCAL_PATH, CLIENT_LOG_REDACTED_LOCAL_PATH)
    .replace(POSIX_LOCAL_PATH, (_match, prefix: string) => prefix + CLIENT_LOG_REDACTED_LOCAL_PATH);
}

/** Return a concise human-readable detail string for logs. */
function formatErrorDetail(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const parts: string[] = [];
    for (const item of detail as unknown[]) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const { msg, loc } = item as { msg?: unknown; loc?: unknown };
      if (!msg) continue;
      parts.push(Array.isArray(loc) && loc.length > 0 ? `${loc.join(".")}: ${String(msg)}` : String(msg));
    }
    if (parts.length > 0) return parts.join("; ");
  }
  return JSON.stringify(detail);
}

function sanitizeClientLogValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    return truncateLogMessage(redactLocalPaths(value), CLIENT_LOG_DETAILS_STRING_LIMIT);
  }
  if (depth >= CLIENT_LOG_DETAILS_DEPTH) return "<truncated:depth>";
  if (Array.isArray(value)) {
    const items = value.slice(0, CLIENT_LOG_DETAILS_ITEMS).map((item) => sanitizeClientLogValue(item, depth + 1));
    const remaining = value.length - CLIENT_LOG_DETAILS_ITEMS;
    if (remaining > 0) items.push(`<truncated:${remaining}>`);
    return items;
  }
  const sanitized: Record<string, unknown> = {};
  const entries = Object.entries(value as object);
  for (const [key, item] of entries.slice(0, CLIENT_LOG_DETAILS_ITEMS)) {
    sanitized[truncateLogMessage(redactLocalPaths(key), 120)] = sanitizeClientLogValue(item, depth + 1);
  }
  const remaining = entries.length - CLIENT_LOG_DETAILS_ITEMS;
  if (remaining > 0) sanitized.__truncated_keys = remaining;
  return sanitized;
}

const appRouter = new APIRouter();

/**
 * Serve a registered file to axios and `fetch` requests and download links. The service worker serves the same
 * URL to all other requests, such as images.
 */
appRouter.get("/api/files/{file_id}", {}, async ({ path, request }) => {
  // Another tab can also read a file. Its engine then renews the session.
  const touch = (sessionId: string, engineId: string) =>
    engineId === getEngineId() ? sessionStore.touch(sessionId) : touchSession(sessionId, engineId);
  const file = await serveFile(fileRegistry, touch, path.file_id, request.headers);
  file.response.headers.set(STORAGE_PATH_HEADER, file.path);
  return file.response;
});

/** Receive frontend timing events and write them to the log. */
appRouter.post("/api/client-log", { body: t.dict(t.any()) }, ({ body }) => {
  const field = (value: unknown) =>
    value === null || value === undefined ? null : truncateLogMessage(String(value), CLIENT_LOG_FIELD_LIMIT);
  log.debug("Client log received", {
    event: "client_log",
    client_label: field(body.label ?? "?"),
    client_scope: field(body.scope),
    client_phase: field(body.phase),
    client_details: body.details == null ? null : sanitizeClientLogValue(body.details),
    duration_ms: typeof body.elapsed_ms === "number" ? Math.round(body.elapsed_ms * 1000) / 1000 : null,
  });
  return { ok: true };
});

/**
 * Routers in upstream's order. Routes are matched from top to bottom. A new router file exports `router` and gets
 * one line here, at its place in `create_app()`. Routes below /api/convert are included by
 * `routers/converter/index.ts` instead. Upstream's library router (after `converterRouter`) is not ported.
 */
const ROUTERS: APIRouter[] = [
  converterRouter,
  projectsRouter,
  extractorRouter,
  feedbackRouter,
  calibrationRouter,
  fiveColorRouter,
  healthRouter,
  lutRouter,
  lutRegistryRouter,
  resourcesRouter,
  contributionsRouter,
  resourceActivityRouter,
  materialSyncRouter,
  sessionRouter,
  slicerRouter,
  singleStageRouter,
  systemRouter,
  vectorizerRouter,
  workshopPausedRouter,
  appRouter,
  ...(__LUMINA_E2E__ ? [createE2eRouter()] : []),
];

const isDomainError = (error: unknown): boolean =>
  error instanceof CoreError || error instanceof WorkshopBackendError ||
  error instanceof DynamicMaterialCandidateError || error instanceof DynamicMaterialSolverError ||
  isMemoryError(error);

/**
 * Local route guards may wrap an allocator, storage or domain error: use the response of the cause. Every other
 * 500 becomes `internal_processing_error` with the stage of the request.
 */
function publicException(exc: HTTPException, stage: string): HTTPException {
  const detail = exc.detail !== null && typeof exc.detail === "object" && !Array.isArray(exc.detail)
    ? exc.detail as Record<string, unknown> : null;
  const mapped = exc.cause === undefined ? null : resourceError(exc.cause, stage);
  if (mapped !== null && (detail === null || detail.code === "internal_processing_error")) return mapped;
  if (exc.status_code !== 500) return exc;
  if (isDomainError(exc.cause)) return toHttpException(exc.cause, stage);
  if (detail?.code === "internal_processing_error") {
    // A Worker can identify a surface failure inside a generic export request.
    if (detail.stage === stage || detail.stage === "model_surface") return exc;
    return new HTTPException(500, { ...detail, stage });
  }
  return detail?.code === "export_write_failed" ? exc : internalProcessingError(stage);
}

function httpExceptionResponse(original: HTTPException, context: LogExtra, stage: string): HttpResponse {
  const exc = publicException(original, stage);
  log[exc.status_code >= 500 ? "error" : "warning"]("API HTTP error", {
    event: "api_http_error",
    ...context,
    status_code: exc.status_code,
    error_type: original.name,
    error_message: truncateLogMessage(formatErrorDetail(original.detail), VALIDATION_LOG_MESSAGE_LIMIT),
  });
  return jsonResponse({ detail: exc.detail }, { status: exc.status_code, headers: original.headers });
}

async function respond(request: EngineRequest, context: LogExtra): Promise<HttpResponse> {
  const started = performance.now();
  try {
    return await dispatch(ROUTERS.flatMap((router) => router.routes), request);
  } catch (error) {
    const stage = processingStage(request.path);
    if (error instanceof HTTPException) return httpExceptionResponse(error, context, stage);
    if (error instanceof RequestValidationError) {
      const detail = error.issues.map(({ loc, msg, type }) => ({ loc, msg, type }));
      log.warning("API validation failed", {
        event: "api_validation_failed",
        ...context,
        status_code: 422,
        error_type: "RequestValidationError",
        error_message: truncateLogMessage(formatErrorDetail(detail), VALIDATION_LOG_MESSAGE_LIMIT),
        validation_error_count: detail.length,
      });
      return jsonResponse({ detail }, { status: 422 });
    }
    const mapped = toHttpException(error, stage);
    if (isDomainError(error) || error instanceof ResourceLoadError) {
      return httpExceptionResponse(mapped, context, stage);
    }
    const response = jsonResponse({ detail: mapped.detail }, { status: mapped.status_code });
    // The page gave up this request, for example because a setting changed during a preview. Python's
    // CancelledError is not an Exception, so upstream does not log it as a failure either.
    if (error instanceof TaskCancelled && request.signal.aborted) return response;
    log.error("Unhandled API exception", {
      event: "api_unhandled_exception",
      ...context,
      status_code: mapped.status_code,
      duration_ms: Math.round((performance.now() - started) * 1000) / 1000,
      error_type: error instanceof Error ? error.name : typeof error,
      error_message: truncateLogMessage(
        error instanceof Error ? error.message : String(error), VALIDATION_LOG_MESSAGE_LIMIT,
      ),
      error,
    });
    return response;
  }
}

/** Handle one API request. Errors become responses, so this never rejects. */
export async function handleRequest(request: EngineRequest): Promise<HttpResponse> {
  const requestId = request.headers.get("x-request-id") || crypto.randomUUID().replaceAll("-", "");
  // Like `request.state.request_id`.
  request.headers.set("x-request-id", requestId);
  activeRequests.add(request);
  let response: HttpResponse;
  try {
    response = await respond(request, { request_id: requestId, path: request.path, method: request.method });
  } finally {
    activeRequests.delete(request);
  }
  response.headers.set("X-Request-ID", requestId);
  return response;
}

/** Run one cleanup pass for expired sessions and files. */
export async function runCleanupPass(): Promise<void> {
  const expired = await sessionStore.cleanupExpired();
  const candidates = new Set([...expired, ...sessionStore.getRegistryCleanupCandidateSessionIds()]);
  for (const id of candidates) await fileRegistry.cleanupSession(id);
  // Files are shared, so one tab at a time is enough.
  const expiredFiles = await tryLock("file-cleanup", () => fileRegistry.cleanupExpired());
  if (expired.length > 0) {
    log.info("Expired sessions cleaned", { event: "session_cleanup", cleaned_sessions: expired.length });
  }
  const inactive = candidates.size - expired.length;
  if (inactive > 0) {
    log.info("Inactive session registry files cleaned", {
      event: "inactive_session_registry_cleanup", cleaned_sessions: inactive,
    });
  }
  if (expiredFiles) log.info("Expired files cleaned", { event: "file_cleanup", cleaned_files: expiredFiles });
}

/**
 * Startup tasks of other modules, like the upstream `lifespan` function. They start after the database is
 * ready, must not delay startup, and must catch their own errors.
 */
const STARTUP_TASKS: (() => void)[] = [
  startFeedbackCleanup,
  startContributionWorker,
  // Project materials of sessions that ended (api/project_resources.ts).
  () => void cleanupProjectMaterials().catch((error: unknown) =>
    log.warning("Project material cleanup failed", { event: "project_material_cleanup_failed", error })),
  () => void startMaterialSyncAutoRefreshTasks().catch((error: unknown) =>
    log.error("Material sync auto refresh failed to start", { event: "material_sync_auto_refresh_start_failed", error })),
];

export function startApp(): void {
  workerPool.start();
  log.info("Worker pool started", { event: "worker_pool_started", max_workers: workerPool.maxWorkers });
  const cleanup = (first: boolean) =>
    void runCleanupPass()
      .then(() => (first ? tryLock("abandoned-file-cleanup", cleanupAbandonedFiles) : null))
      .catch((error: unknown) => log.error("File cleanup failed", { event: "file_cleanup_failed", error }));
  cleanup(true);
  setInterval(() => cleanup(false), 60_000);
  for (const start of STARTUP_TASKS) start();
}
