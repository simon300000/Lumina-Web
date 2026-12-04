// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The part of `httpx` that the public catalog and package code relies on: its error classes and one GET with
 * the fixed options of plan 5.2: `credentials: "omit"`, `referrerPolicy: "no-referrer"`, `cache: "no-cache"` and no
 * custom request headers. The upstream code used `httpx.Client(follow_redirects=False)`.
 *
 * Deliberate deviation from plan 5.2, decided by the user: the plan text says `redirect: "error"`; here it is
 * `redirect: "manual"`. With `"error"` the browser rejects a redirect with the same `TypeError` as an unreachable server
 * or a missing CORS header, so a redirect could not be told from a lost connection and the stale catalog would be
 * returned. With `"manual"` the redirect is not followed and shows up as an `opaqueredirect` response (status 0, the
 * real status and `Location` are hidden by the browser), which is reported like httpx does: a non-retryable
 * `HTTPStatusError` for a 3xx response (502, no stale catalog). The status in the message is always 302.
 */
import { ValueError, registerError } from "../engine/errors";

export class HTTPError extends Error {}
registerError("httpx.HTTPError", HTTPError);

/** `raise_for_status()` failure. `message` has the two lines httpx writes. */
export class HTTPStatusError extends HTTPError {
  readonly response: { status_code: number; headers: Headers; url?: string };

  constructor(message: string, response: { status_code: number; headers: Headers; url?: string }) {
    super(message);
    this.response = response;
  }
}
registerError("httpx.HTTPStatusError", HTTPStatusError);

export class TransportError extends HTTPError {}
registerError("httpx.TransportError", TransportError);
export class TimeoutException extends TransportError {}
registerError("httpx.TimeoutException", TimeoutException);
export class ConnectTimeout extends TimeoutException {}
registerError("httpx.ConnectTimeout", ConnectTimeout);
export class ReadTimeout extends TimeoutException {}
registerError("httpx.ReadTimeout", ReadTimeout);
export class NetworkError extends TransportError {}
registerError("httpx.NetworkError", NetworkError);
export class ConnectError extends NetworkError {}
registerError("httpx.ConnectError", ConnectError);
export class ReadError extends NetworkError {}
registerError("httpx.ReadError", ReadError);
export class RemoteProtocolError extends TransportError {}
registerError("httpx.RemoteProtocolError", RemoteProtocolError);

/** A body that is larger than the caller allows. A `ValueError` like the upstream size checks. */
export class ResponseTooLargeError extends ValueError {}
registerError("ResponseTooLargeError", ResponseTooLargeError);

// `httpx.codes` phrases, which httpx puts into the error text. Some differ from `http.HTTPStatus`.
const PHRASES: Record<number, string> = {
  100: "Continue", 101: "Switching Protocols", 102: "Processing", 103: "Early Hints", 200: "OK", 201: "Created",
  202: "Accepted", 203: "Non-Authoritative Information", 204: "No Content", 205: "Reset Content",
  206: "Partial Content", 207: "Multi-Status", 208: "Already Reported", 226: "IM Used", 300: "Multiple Choices",
  301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified", 305: "Use Proxy",
  307: "Temporary Redirect", 308: "Permanent Redirect", 400: "Bad Request", 401: "Unauthorized",
  402: "Payment Required", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 406: "Not Acceptable",
  407: "Proxy Authentication Required", 408: "Request Timeout", 409: "Conflict", 410: "Gone",
  411: "Length Required", 412: "Precondition Failed", 413: "Request Entity Too Large", 414: "Request-URI Too Long",
  415: "Unsupported Media Type", 416: "Requested Range Not Satisfiable", 417: "Expectation Failed",
  418: "I'm a teapot", 421: "Misdirected Request", 422: "Unprocessable Entity", 423: "Locked", 424: "Failed Dependency",
  425: "Too Early", 426: "Upgrade Required", 428: "Precondition Required", 429: "Too Many Requests",
  431: "Request Header Fields Too Large", 451: "Unavailable For Legal Reasons", 500: "Internal Server Error",
  501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
  505: "HTTP Version Not Supported", 506: "Variant Also Negotiates", 507: "Insufficient Storage",
  508: "Loop Detected", 510: "Not Extended", 511: "Network Authentication Required",
};

/** `str(httpx.URL(url))`. Unlike `URL.href`, it keeps an empty path and `^`. */
function httpxUrl(url: string): string {
  const { protocol, host } = new URL(url);
  const path = url.replace(/^[^:]*:\/\/[^/?#]*/, "");
  return `${protocol}//${host}${path.replace(/[^!-~]|["<>`{}]|%(?![0-9A-Fa-f]{2})/gu, encodeURIComponent)}`;
}

/** The error `httpx.Response.raise_for_status()` raises, or null for a 2xx status. */
export function statusError(status: number, headers: Headers, url: string): HTTPStatusError | null {
  if (status >= 200 && status < 300) return null;
  const kind =
    status >= 100 && status < 200
      ? "Informational response"
      : status >= 300 && status < 400
        ? "Redirect response"
        : status >= 400 && status < 500
          ? "Client error"
          : status >= 500 && status < 600
            ? "Server error"
            : "Invalid status code";
  const message =
    `${kind} '${status} ${PHRASES[status] ?? ""}' for url '${httpxUrl(url)}'\n` +
    `For more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/${status}`;
  return new HTTPStatusError(message, { status_code: status, headers, url });
}

export interface GetOptions {
  /** The body may not be larger. The read stops at the first chunk that crosses the limit. */
  maxBytes?: number;
  /** Longest wait for the response headers and between two chunks, like `httpx.Timeout(read=…)`. */
  timeoutMs?: number;
  /** Longest time of the whole request, from now. */
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Called with the headers before the body is read. An error cancels the request and is thrown as it is. */
  onResponse?: (headers: Headers, status: number) => void;
  /** Called with the number of bytes read after every chunk, before `maxBytes` is checked. Same error rule. */
  onProgress?: (total: number) => void;
}

export interface GetResult {
  status: number;
  headers: Headers;
  body: Uint8Array<ArrayBuffer>;
  url: string;
}

/**
 * One GET of a public document. Throws `HTTPStatusError` for a non-2xx status (the body is not read),
 * `TimeoutException` when a wait is too long and `ConnectError` when `fetch` fails. A failure while the body
 * is read is a `ReadError`.
 */
export async function publicGet(url: string, options: GetOptions = {}): Promise<GetResult> {
  const controller = new AbortController();
  let reason: "timeout" | "deadline" | "caller" | null = null;
  const stop = (why: "timeout" | "deadline" | "caller") => {
    reason ??= why;
    controller.abort();
  };
  const onCallerAbort = () => stop("caller");
  if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  let idle: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(idle);
    if (options.timeoutMs !== undefined) idle = setTimeout(() => stop("timeout"), options.timeoutMs);
  };
  const deadline = options.deadlineMs === undefined ? undefined : setTimeout(() => stop("deadline"), options.deadlineMs);
  let phase: "connect" | "read" = "connect";
  const fail = (error: unknown): never => {
    if (reason === null && error instanceof DOMException && error.name === "TimeoutError") reason = "timeout";
    if (reason === "caller") throw options.signal?.reason ?? error;
    if (reason !== null) {
      const text = reason === "deadline" ? "The request deadline was exceeded" : "The read operation timed out";
      throw phase === "connect" ? new ConnectTimeout(text, { cause: error }) : new ReadTimeout(text, { cause: error });
    }
    if (phase === "connect") throw new ConnectError(String((error as Error)?.message ?? error), { cause: error });
    throw new ReadError(String((error as Error)?.message ?? error), { cause: error });
  };
  try {
    arm();
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        cache: "no-cache",
        credentials: "omit",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
    } catch (error) {
      return fail(error);
    }
    phase = "read";
    // `redirect: "manual"` gives an opaque response without status or headers, or (non-browser fetch) the real 3xx.
    const failure =
      response.type === "opaqueredirect" ? statusError(302, response.headers, url) : statusError(response.status, response.headers, url);
    if (failure) {
      await response.body?.cancel().catch(() => undefined);
      throw failure;
    }
    try {
      options.onResponse?.(response.headers, response.status);
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      throw error;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          arm();
          let step: ReadableStreamReadResult<Uint8Array>;
          try {
            step = await reader.read();
          } catch (error) {
            return fail(error);
          }
          if (step.done) break;
          total += step.value.byteLength;
          options.onProgress?.(total);
          if (options.maxBytes !== undefined && total > options.maxBytes) {
            throw new ResponseTooLargeError(`Response exceeds maximum size: ${total} > ${options.maxBytes}`);
          }
          chunks.push(step.value);
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
      }
    }
    const body = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      body.set(chunk, at);
      at += chunk.byteLength;
    }
    return { status: response.status, headers: response.headers, body, url };
  } finally {
    clearTimeout(idle);
    clearTimeout(deadline);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}

