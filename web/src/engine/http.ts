// SPDX-License-Identifier: AGPL-3.0-only

import { registerError } from "./errors";

/** FastAPI `HTTPException`. The response body is `{"detail": detail}`. */
export class HTTPException extends Error {
  readonly status_code: number;
  readonly detail: unknown;
  readonly headers: Record<string, string> | undefined;

  constructor(status_code: number, detail: unknown = HTTP_PHRASES[status_code], headers?: Record<string, string>) {
    super(typeof detail === "string" ? detail : JSON.stringify(detail));
    this.status_code = status_code;
    this.detail = detail;
    this.headers = headers;
  }
}
registerError("HTTPException", HTTPException);

/**
 * Python's `raise error from cause`. `api/app.ts` uses the cause: failed allocations, a full disk and stopped
 * Workers get their own response instead of the text of `error`. Python also remembers the cause of a plain
 * `raise` in an `except` block; here it must be written: `throw withCause(new HTTPException(500, TEXT), error)`.
 */
export function withCause<T extends Error>(error: T, cause: unknown): T {
  if (cause !== error) Object.defineProperty(error, "cause", { value: cause, configurable: true, writable: true });
  return error;
}

const HTTP_PHRASES: Record<number, string> = {
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  413: "Content Too Large",
  422: "Unprocessable Content",
  500: "Internal Server Error",
  503: "Service Unavailable",
  507: "Insufficient Storage",
};

export type ResponseBody = string | Uint8Array<ArrayBuffer> | ArrayBuffer | Blob | null;

/** Starlette `Response`. Return one from a handler instead of plain data to control the response. */
export class HttpResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: ResponseBody;

  constructor(
    body: ResponseBody = null,
    options: { status?: number; headers?: HeadersInit; mediaType?: string } = {},
  ) {
    this.body = body;
    this.status = options.status ?? 200;
    this.headers = new Headers(options.headers);
    if (options.mediaType && !this.headers.has("content-type")) {
      const charset = options.mediaType.startsWith("text/") ? "; charset=utf-8" : "";
      this.headers.set("content-type", options.mediaType + charset);
    }
  }
}

export function jsonResponse(
  data: unknown,
  options: { status?: number; headers?: HeadersInit } = {},
): HttpResponse {
  // JSON.stringify writes non-finite numbers as null, like FastAPI's response encoder.
  return new HttpResponse(JSON.stringify(data ?? null), { ...options, mediaType: "application/json" });
}

export type FormEntry = [name: string, value: string | File];

export type RequestBody =
  | null
  | { kind: "text"; text: string }
  | { kind: "blob"; blob: Blob }
  | { kind: "form"; entries: FormEntry[] };

export interface EngineRequest {
  method: string;
  /** Decoded path without the query string, such as `/api/health`. */
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: RequestBody;
  /** Aborted when the caller cancels the request. Pass it to `workerPool.submit` for cancellable work. */
  signal: AbortSignal;
}
