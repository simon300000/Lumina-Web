// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_api_errors.py. Level E: status codes and details must match Python.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  editorProjectError, internalProcessingError, previewSessionExpired, processingStage, resourceError, toHttpException,
} from "../src/api/errors";
import { handleRequest } from "../src/api/app";
import { router as healthRouter } from "../src/api/routers/health";
import { CoreProcessingError, CoreValidationError, ExportStorageError } from "../src/core/errors";
import { ConnectError, HTTPStatusError, ReadTimeout } from "../src/core/http_client";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../src/core/material_dynamic_errors";
import { WorkshopBackendError } from "../src/core/workshop/errors";
import { ZipBudgetError } from "../src/core/zip_budget";
import { BrokenProcessPool } from "../src/engine/compute_client";
import { StorageQuotaError } from "../src/engine/db";
import {
  FileNotFoundError, MemoryError, OSError, PermissionError, TimeoutError, ValueError, deserializeError, serializeError,
} from "../src/engine/errors";
import { HTTPException, withCause } from "../src/engine/http";
import { ResourceLoadError } from "../src/engine/site_files";
import { type CoreErrorCase, createCoreError } from "./support/core_errors";

// The frontend's own reader of error responses, without its texts.
vi.mock("../../upstream/frontend/src/i18n/runtime", () => ({ tRuntime: (key: string) => key }));

// Not a static path, so that `tsc` does not check the frontend with the settings of this project.
const ERROR_DETAILS = fileURLToPath(new URL("../../upstream/frontend/src/api/errorDetails.ts", import.meta.url));
const { extractApiErrorMeta } = await import(ERROR_DETAILS) as {
  extractApiErrorMeta: (error: unknown) => Record<string, unknown>;
};

type Response = { status: number; detail: unknown };
const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/api_errors.json", import.meta.url), "utf8"),
) as {
  core: CoreErrorCase[];
  other: ({ case: string; context: string } & Response)[];
  stages: Record<string, string>;
  preview_session_expired: Response;
  preview_session_expired_message: Response;
  internal_processing_error: Response;
  editor_project_error: Response[];
};

const plain = (exc: HTTPException) => ({ status: exc.status_code, detail: exc.detail });
const transfer = (error: Error) => deserializeError(structuredClone(serializeError(error)));

const OTHER: Record<string, Error> = {
  MemoryError: new MemoryError("x"),
  ENOMEM: new OSError(12, "Cannot allocate memory"),
  ENOSPC: new StorageQuotaError(28, "No space left on device"),
  EBUSY: new OSError(16, "Resource busy"),
  PermissionError: new PermissionError(13, "Permission denied"),
  PermissionErrorText: new PermissionError("x"),
  OSError: new OSError("x"),
  FileNotFoundError: new FileNotFoundError(2, "No such file or directory"),
  TimeoutError: new TimeoutError("x"),
  BrokenProcessPool: new BrokenProcessPool(),
  ValueError: new ValueError("x"),
  ZipBudgetError: new ZipBudgetError("too large", "zip_archive_too_large"),
  WorkshopNotFound: new WorkshopBackendError("task-not-found", "x"),
  WorkshopOther: new WorkshopBackendError("other", "x"),
  DynamicMaterialSolverError: new DynamicMaterialSolverError("x"),
  DynamicNoCandidate: new DynamicMaterialCandidateError("x", {
    layer_count: 3, phase: "exact_search", target_srgb: [1, 2, 3],
  }),
  DynamicUnavailable: new DynamicMaterialCandidateError("x", { layer_count: 3, phase: "catalog" }),
};
// The browser has no subprocesses; network errors have their own classes (tested below).
const NOT_IN_BROWSER = new Set(["CalledProcessError", "ConnectionError"]);

describe("HTTP errors", () => {
  it.each(reference.core)("$class $args", (item) => {
    expect(plain(toHttpException(transfer(createCoreError(item)), item.http.context)))
      .toEqual({ status: item.http.status, detail: item.http.detail });
  });

  it.each(reference.other.filter((item) => !NOT_IN_BROWSER.has(item.case)))(
    "$case in $context", ({ case: name, context, status, detail }) => {
      expect(plain(toHttpException(transfer(OTHER[name]), context))).toEqual({ status, detail });
    },
  );

  it("has the same stages", () => {
    expect(Object.fromEntries(Object.keys(reference.stages).map((path) => [path, processingStage(path)])))
      .toEqual(reference.stages);
    expect(processingStage("/api/constructor/x")).toBe("api");
  });

  it("creates the same details", () => {
    expect(plain(previewSessionExpired())).toEqual(reference.preview_session_expired);
    expect(plain(previewSessionExpired("m"))).toEqual(reference.preview_session_expired_message);
    expect(plain(internalProcessingError("export"))).toEqual(reference.internal_processing_error);
    expect([
      editorProjectError(new ValueError("bad")), editorProjectError(new ValueError("bad"), { exporting: true }),
      editorProjectError(OTHER.ENOSPC),
    ].map(plain)).toEqual(reference.editor_project_error);
  });

  it("maps network errors of the material registry only in that stage", () => {
    const response = (code: number) => new HTTPStatusError("x", { status_code: code, headers: new Headers() });
    const codes = [ConnectError, ReadTimeout].map((type) => new type("x")).concat([response(503), response(504)])
      .map((error) => (resourceError(error, "material_sync")?.detail as { code: string }).code);
    expect(codes).toEqual([
      "material_registry_network", "material_registry_timeout", "material_registry_network", "material_registry_timeout",
    ]);
    expect(resourceError(response(404), "material_sync")).toBeNull();
    expect(resourceError(new ConnectError("x"), "export")).toBeNull();
  });

  it("recognises browser errors", () => {
    expect(resourceError(new DOMException("full", "QuotaExceededError"), "export"))
      .toMatchObject({ status_code: 507, detail: { code: "insufficient_storage", stage: "export" } });
    expect(resourceError(new RangeError("Array buffer allocation failed"), "crop"))
      .toMatchObject({ status_code: 507, detail: { code: "processing_out_of_memory", stage: "crop" } });
    expect(resourceError(new ResourceLoadError("wasm/x"), "crop"))
      .toMatchObject({ status_code: 503, detail: { code: "resource_load_failed", recoverable: true } });
    expect(resourceError(new DOMException("x", "AbortError"), "crop")).toBeNull();
  });
});

describe("app error handler", () => {
  let failure: unknown;
  const route = healthRouter.routes.find((item) => item.path === "/api/health")!;
  const { handler, path, pattern } = route;
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    route.handler = () => { throw failure; };
  });
  afterEach(() => {
    Object.assign(route, { handler, path, pattern });
    vi.restoreAllMocks();
  });

  /** Send a request to `url`, whose handler throws `error`. */
  async function send(url: string, error: unknown) {
    failure = error;
    Object.assign(route, { path: url, pattern: new RegExp(`^${url}$`) });
    const response = await handleRequest({
      method: "GET", path: url, query: new URLSearchParams(), headers: new Headers(), body: null,
      signal: new AbortController().signal,
    });
    const { detail } = JSON.parse(response.body as string) as { detail: Record<string, unknown> };
    return { status: response.status, detail, headers: response.headers };
  }

  it.each<[string, unknown, number, Record<string, unknown> | string]>([
    ["an unknown error", new TypeError("x"), 500, { code: "internal_processing_error", stage: "large_format" }],
    ["a text 500", new HTTPException(500, "3MF failed"), 500, { code: "internal_processing_error", stage: "large_format" }],
    ["a text 500 after a failed allocation", withCause(new HTTPException(500, "3MF failed"), new MemoryError()),
      507, { code: "processing_out_of_memory", stage: "large_format" }],
    ["any text after a full disk", withCause(new HTTPException(422, "bad"), new StorageQuotaError(28, "full")),
      507, { code: "insufficient_storage" }],
    ["a text 500 after a core error", withCause(new HTTPException(500, "x"), new CoreValidationError("bad value")),
      422, { code: "core_validation_error", message: "bad value" }],
    ["a detail with its own code", withCause(new HTTPException(422, { code: "own" }), new MemoryError()), 422, { code: "own" }],
    ["a text 409", new HTTPException(409, "busy"), 409, "busy"],
    ["the stage of a label", toHttpException(new CoreProcessingError("x"), "3MF inputs"), 500, { stage: "large_format" }],
    ["the stage of a surface", internalProcessingError("model_surface"), 500, { stage: "model_surface" }],
    ["a failed export", toHttpException(new ExportStorageError("export_write_failed", "a", "write", "disk", null, 5), "export"),
      500, { code: "export_write_failed", stage: "write" }],
    ["a core error", new CoreValidationError("bad value"), 422, { code: "core_validation_error" }],
    ["a stopped Worker", new BrokenProcessPool(), 503, { code: "processing_worker_unavailable" }],
    ["a failed allocation", new RangeError("Out of memory"), 507, { code: "processing_out_of_memory" }],
    ["a missing program file", new ResourceLoadError("wasm/x"), 503, { code: "resource_load_failed" }],
  ])("%s", async (_, error, status, detail) => {
    const response = await send("/api/convert/generate-large-format", error);
    expect(response.status).toBe(status);
    if (typeof detail === "string") expect(response.detail).toBe(detail);
    else expect(response.detail).toMatchObject(detail);
    expect(response.headers.get("X-Request-ID")).toBeTruthy();
  });

  it("lets the frontend offer a new preview", async () => {
    const { status, detail, headers } = await send("/api/convert/generate", previewSessionExpired("gone"));
    expect(extractApiErrorMeta({ response: { status, data: { detail }, headers } })).toMatchObject({
      code: "preview_session_expired", statusCode: 409, recoverable: true, action: "rerun_preview",
    });
    const crash = await send("/api/convert/generate", new TypeError("x"));
    expect(extractApiErrorMeta({ response: { status: 500, data: { detail: crash.detail }, headers: {} } }))
      .toMatchObject({ code: "internal_processing_error", recoverable: false, stage: "export", action: null });
  });
});
