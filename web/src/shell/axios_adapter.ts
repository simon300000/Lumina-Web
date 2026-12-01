// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The network adapter at the bottom of upstream's axios adapter chain. Requests to `/api` go to the engine.
 * Other requests use the original adapter. Behaviour follows axios's XHR adapter.
 */
import axios, {
  AxiosError,
  AxiosHeaders,
  CanceledError,
  type AxiosAdapter,
  type AxiosProgressEvent,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import type { RequestBody } from "../engine/http";
import { type ApiResponseMessage, type HeaderList, isApiPath } from "../engine/protocol";
import { type EngineClient, EngineStoppedError } from "./engine_client";

/** Convert a fetch or axios body. Files are passed by reference and are not copied. */
export function toRequestBody(data: unknown): RequestBody {
  if (data === undefined || data === null) return null;
  if (data instanceof FormData) return { kind: "form", entries: [...data.entries()] };
  if (data instanceof Blob) return { kind: "blob", blob: data };
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return { kind: "blob", blob: new Blob([data as BufferSource]) };
  }
  return { kind: "text", text: String(data as string) };
}

function bodySize(body: RequestBody): number {
  if (body === null) return 0;
  if (body.kind === "blob") return body.blob.size;
  const encoder = new TextEncoder();
  if (body.kind === "text") return encoder.encode(body.text).length;
  return body.entries.reduce(
    (total, [, value]) => total + (typeof value === "string" ? encoder.encode(value).length : value.size), 0,
  );
}

function completedProgress(direction: "upload" | "download", size: number): AxiosProgressEvent {
  return {
    loaded: size,
    total: size,
    progress: size > 0 ? 1 : undefined,
    bytes: size,
    rate: undefined,
    estimated: undefined,
    event: new ProgressEvent("progress", { lengthComputable: true, loaded: size, total: size }),
    lengthComputable: true,
    [direction]: true,
  };
}

async function responseData(message: ApiResponseMessage, responseType: string | undefined): Promise<unknown> {
  const { body } = message;
  const type = message.headers.find(([name]) => name === "content-type")?.[1] ?? "";
  if (responseType === "blob") return new Blob(body === null ? [] : [body], { type });
  if (responseType === "arraybuffer") {
    if (body instanceof ArrayBuffer) return body;
    return new Blob(body === null ? [] : [body]).arrayBuffer();
  }
  // For JSON, axios parses the text in `transformResponse`.
  return typeof body === "string" ? body : new Blob(body === null ? [] : [body]).text();
}

async function sendToEngine(
  engine: EngineClient,
  config: InternalAxiosRequestConfig,
  url: URL,
): Promise<AxiosResponse> {
  const controller = new AbortController();
  const cancel = () => controller.abort(new CanceledError(undefined, config));
  if (config.signal?.aborted) throw new CanceledError(undefined, config);
  config.signal?.addEventListener?.("abort", cancel);
  // axios's types hide this method of its older cancellation API.
  const cancelToken = config.cancelToken as
    | { subscribe(listener: () => void): void; unsubscribe(listener: () => void): void }
    | undefined;
  cancelToken?.subscribe(cancel);

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (config.timeout) {
    timer = setTimeout(() => {
      controller.abort(new AxiosError(
        config.timeoutErrorMessage || `timeout of ${config.timeout}ms exceeded`,
        config.transitional?.clarifyTimeoutError ? AxiosError.ETIMEDOUT : AxiosError.ECONNABORTED,
        config,
      ));
    }, config.timeout);
  }

  try {
    const body = toRequestBody(config.data);
    const headers: HeaderList = [];
    for (const [name, value] of Object.entries(AxiosHeaders.from(config.headers).toJSON())) {
      // A browser sets the form boundary itself. The engine receives the form fields directly.
      if (body?.kind === "form" && name.toLowerCase() === "content-type") continue;
      if (value !== null && value !== undefined) headers.push([name, String(value)]);
    }
    const pending = engine.request(
      { method: (config.method ?? "get").toUpperCase(), url: url.pathname + url.search, headers, body },
      controller.signal,
    );
    if (body !== null) config.onUploadProgress?.(completedProgress("upload", bodySize(body)));
    const message = await pending;
    const data = await responseData(message, config.responseType);
    if (config.onDownloadProgress) {
      const size = typeof data === "string" ? new TextEncoder().encode(data).length
        : data instanceof Blob ? data.size : (data as ArrayBuffer).byteLength;
      config.onDownloadProgress(completedProgress("download", size));
    }
    return {
      data,
      status: message.status,
      statusText: "",
      headers: new AxiosHeaders(Object.fromEntries(message.headers)),
      config,
      request: undefined,
    };
  } catch (error) {
    if (error instanceof EngineStoppedError || !axios.isAxiosError(error) && !axios.isCancel(error)) {
      const network = new AxiosError("Network Error", AxiosError.ERR_NETWORK, config);
      network.cause = error as Error;
      throw network;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    config.signal?.removeEventListener?.("abort", cancel);
    cancelToken?.unsubscribe(cancel);
  }
}

/** Reject error statuses in the same way as axios. */
function settle(response: AxiosResponse): AxiosResponse {
  const { validateStatus } = response.config;
  if (!response.status || !validateStatus || validateStatus(response.status)) return response;
  throw new AxiosError(
    `Request failed with status code ${response.status}`,
    response.status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
    response.config,
    response.request,
    response,
  );
}

export function createEngineAdapter(engine: EngineClient, network: AxiosAdapter): AxiosAdapter {
  return async (config) => {
    const url = new URL(axios.getUri(config), location.href);
    if (url.origin !== location.origin || !isApiPath(url.pathname)) return network(config);
    return settle(await sendToEngine(engine, config, url));
  };
}
