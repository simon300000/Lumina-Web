// SPDX-License-Identifier: AGPL-3.0-only

/** Connect the few upstream requests that do not use axios to the same engine. */
import {
  type ApiRequestMessage, type ServiceWorkerInput, type ServiceWorkerOutput, type ServiceWorkerReply,
  STORAGE_PATH_HEADER, isApiPath, isResourcePath, toBrowserResponse,
} from "../engine/protocol";
import { holdFile } from "../engine/storage";
import { toRequestBody } from "./axios_adapter";
import type { EngineClient } from "./engine_client";

function apiUrl(input: RequestInfo | URL): URL | null {
  const url = new URL(input instanceof Request ? input.url : input, document.baseURI);
  return url.origin === location.origin && isApiPath(url.pathname) ? url : null;
}

/** Send `fetch("/api/…")` to the engine. The service worker answers requests for files. */
export function installFetch(engine: EngineClient): void {
  const browserFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = apiUrl(input);
    if (url === null || isResourcePath(url.pathname)) return browserFetch(input, init);
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const body = init?.body instanceof FormData
      ? toRequestBody(init.body)
      : request.body === null && !["POST", "PUT", "PATCH", "DELETE"].includes(request.method)
        ? null
        : toRequestBody(await request.blob());
    try {
      return toBrowserResponse(await engine.request({
        method: request.method,
        url: url.pathname + url.search,
        headers: [...request.headers],
        body,
      }, request.signal));
    } catch (error) {
      if (request.signal.aborted) throw request.signal.reason;
      throw new TypeError("Failed to fetch", { cause: error });
    }
  };
}

/** Send `navigator.sendBeacon("/api/…")` to the engine and, for a closing page, to the service worker. */
export function installBeacon(engine: EngineClient): void {
  const browserBeacon = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (target, data) => {
    const url = apiUrl(target);
    if (url === null) return browserBeacon(target, data);
    const type = data instanceof Blob ? data.type : "text/plain;charset=UTF-8";
    const request: ApiRequestMessage = {
      method: "POST",
      url: url.pathname + url.search,
      headers: type ? [["content-type", type]] : [],
      body: toRequestBody(data),
    };
    engine.notify(request);
    if (url.pathname === "/api/session/close" && (typeof data === "string" || data instanceof Blob)) {
      // The engine stops with the page, possibly before it can keep the session's downloads.
      const message: ServiceWorkerInput = { type: "close-session", body: data };
      navigator.serviceWorker.controller?.postMessage(message);
    }
    return true;
  };
}

/** Answer API requests from the service worker, such as images that the engine creates on demand. */
export function installServiceWorkerRequests(engine: EngineClient): void {
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<ServiceWorkerOutput>) => {
    if (event.data?.type !== "api-request") return;
    const reply = (message: ServiceWorkerReply) => event.ports[0].postMessage(message);
    engine.request(event.data.request).then(
      (response) => reply({ response }),
      (error: unknown) => reply({ error: String(error) }),
    );
  });
  navigator.serviceWorker.startMessages();
}

/** How long a finished file stays available after the browser started to save it. */
const DOWNLOAD_HOLD_MS = 60_000;

function dispositionFilename(value: string): string | null {
  const encoded = /filename\*=utf-8''([^;]+)/i.exec(value)?.[1];
  return encoded ? decodeURIComponent(encoded) : (/filename="([^"]*)"/.exec(value)?.[1] ?? null);
}

/**
 * Save `<a href="/api/…" download>` links. Browsers do not send these requests through the service worker, so
 * the static host would return its own page. The engine checks the request and returns a reference to the
 * stored file, which the browser saves without copying it into memory.
 */
export function installDownloads(engine: EngineClient): void {
  const browserClick = HTMLElement.prototype.click;

  const downloadUrl = (link: HTMLAnchorElement): URL | null => {
    if (!link.hasAttribute("download") || !link.href) return null;
    const url = apiUrl(link.href);
    return url?.pathname.startsWith("/api/system/machine-registry/assets/") ? null : url;
  };

  const save = async (url: URL, fallbackName: string): Promise<void> => {
    const message = await engine.request({ method: "GET", url: url.pathname + url.search, headers: [], body: null });
    const response = toBrowserResponse({ ...message, body: null });
    if (!response.ok) throw new Error(`HTTP ${message.status}`);
    const path = response.headers.get(STORAGE_PATH_HEADER);
    const release = path === null ? () => {} : await holdFile(path);
    const type = response.headers.get("content-type") ?? "";
    const blob = message.body instanceof Blob ? message.body.slice(0, message.body.size, type)
      : new Blob(message.body === null ? [] : [message.body], { type });
    const target = document.createElement("a");
    target.href = URL.createObjectURL(blob);
    target.download = dispositionFilename(response.headers.get("content-disposition") ?? "")
      || fallbackName || url.pathname.split("/").at(-1)!;
    browserClick.call(target);
    setTimeout(() => {
      URL.revokeObjectURL(target.href);
      release();
    }, DOWNLOAD_HOLD_MS);
  };

  const start = (url: URL, link: HTMLAnchorElement) => {
    save(url, link.download).catch((error: unknown) => {
      console.error("Download failed", error);
      // A browser shows a failed download itself, but it does not know about this one.
      const reason = error instanceof Error ? error.message : String(error);
      window.alert(`下载失败，请重试。 / Download failed. Please try again. (${reason})`);
    });
  };

  // After the click handlers of the interface, which can cancel the click.
  window.addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a") : null;
    const url = link && !event.defaultPrevented ? downloadUrl(link) : null;
    if (!link || !url) return;
    event.preventDefault();
    start(url, link);
  });
  // Events of a link outside the document do not reach `window`.
  HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) {
    const url = this.isConnected ? null : downloadUrl(this);
    if (url) start(url, this);
    else browserClick.call(this);
  };
}
