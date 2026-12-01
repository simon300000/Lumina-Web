// SPDX-License-Identifier: AGPL-3.0-only
// Small stand-in for the parts of `httpx` that the feedback and community code use. It adds nothing else:
// no proxy, no cookies, no custom headers except the ones the caller passes, and no redirects unless asked.
import { registerError } from "../engine/errors";

export class HTTPError extends Error {}
export class TransportError extends HTTPError {}
export class TimeoutException extends TransportError {}
export class ConnectError extends TransportError {}
export class HTTPStatusError extends HTTPError {
  constructor(message: string, readonly response: HttpxResponse) {
    super(message);
  }
}
/** The response is larger than `maxBytes`. It is not an httpx error. */
export class ResponseTooLarge extends Error {}
registerError("ResponseTooLarge", ResponseTooLarge);
registerError("httpx.HTTPError", HTTPError);
registerError("httpx.TransportError", TransportError);
registerError("httpx.TimeoutException", TimeoutException);
registerError("httpx.ConnectError", ConnectError);
registerError("httpx.HTTPStatusError", HTTPStatusError);

export interface HttpxRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  json?: unknown;
  body?: Uint8Array | Blob | FormData | string;
  /** Milliseconds for the whole request. */
  timeoutMs?: number;
  /**
   * Milliseconds without receiving response data. After the headers, this is httpx's read timeout.
   *
   * Until the headers, this is NOT the same as in httpx, which has separate limits for connecting, for each
   * write and for waiting. `fetch` does not show these steps or the upload progress, so one timer covers all
   * of them. `uploadMs` is added to it: an estimate for sending the body. Leave it out without a body.
   */
  idleTimeoutMs?: number;
  uploadMs?: number;
  /** Stop with `ResponseTooLarge` as soon as the response body is larger. */
  maxBytes?: number;
  signal?: AbortSignal;
  credentials?: RequestCredentials;
  redirect?: RequestRedirect;
  referrerPolicy?: ReferrerPolicy;
  /**
   * Default: `no-store`, because httpx has no cache. With it, browsers add `Cache-Control` and `Pragma` headers
   * and never use a saved reply. Requests for resource catalogs must pass `no-cache` (the browser then asks
   * the server whether its saved copy is still current).
   */
  cache?: RequestCache;
}

export interface HttpxResponse {
  status_code: number;
  headers: Headers;
  content: Uint8Array;
  text: string;
  json<T = unknown>(): T;
  readonly is_success: boolean;
}

async function readBody(
  response: Response, maxBytes: number | undefined, onData: () => void,
): Promise<Uint8Array<ArrayBuffer>> {
  onData();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    onData();
    size += part.value.length;
    if (maxBytes !== undefined && size > maxBytes) throw new ResponseTooLarge("The response is too large");
    chunks.push(part.value);
  }
  const content = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.length;
  }
  return content;
}

/** Perform one request. Throws TimeoutException, ConnectError (network error, CORS block) or the caller's abort. */
export async function request(options: HttpxRequest): Promise<HttpxResponse> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = options.timeoutMs && options.timeoutMs > 0
    ? setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs)
    : null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const waitForData = (extraMs = 0) => {
    clearTimeout(idleTimer);
    if (!options.idleTimeoutMs) return;
    idleTimer = setTimeout(() => { timedOut = true; controller.abort(); }, options.idleTimeoutMs + extraMs);
  };
  const onAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) onAbort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const headers = { ...(options.headers ?? {}) };
  let body: BodyInit | undefined = options.body as BodyInit | undefined;
  if (options.json !== undefined) {
    body = JSON.stringify(options.json);
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";
  }
  try {
    waitForData(options.uploadMs);
    const response = await fetch(options.url, {
      method: options.method,
      headers,
      body,
      signal: controller.signal,
      // httpx has no cache. This also keeps account data out of the browser's cache.
      cache: options.cache ?? "no-store",
      credentials: options.credentials ?? "omit",
      redirect: options.redirect ?? "error",
      referrerPolicy: options.referrerPolicy ?? "no-referrer",
    });
    const content = await readBody(response, options.maxBytes, waitForData);
    return {
      status_code: response.status,
      headers: response.headers,
      content,
      get text() { return new TextDecoder().decode(content); },
      json<T>() { return JSON.parse(new TextDecoder().decode(content)) as T; },
      is_success: response.status >= 200 && response.status < 300,
    };
  } catch (error) {
    if (error instanceof ResponseTooLarge) {
      controller.abort();
      throw error;
    }
    if (timedOut) throw new TimeoutException("The request timed out");
    if (options.signal?.aborted) throw error;
    throw new ConnectError(error instanceof Error ? error.message : String(error));
  } finally {
    if (timer) clearTimeout(timer);
    clearTimeout(idleTimer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
