// SPDX-License-Identifier: AGPL-3.0-only

/** Connect the few upstream requests that do not use axios to the same engine. */
import {
  type ApiRequestMessage, type ServiceWorkerInput, type ServiceWorkerOutput, type ServiceWorkerReply,
  isApiPath, isResourcePath, toBrowserResponse,
} from "../engine/protocol";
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
