// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The service worker. It caches the app files, serves stored files from `/api/files/<id>`, and adds the
 * headers for cross-origin isolation. It does no calculations and never handles cross-origin requests.
 */
import { FileRegistry, keepSessionFiles } from "../api/file_registry";
import { serveFile } from "../api/file_response";
import { SessionRequest } from "../api/schemas/session";
import { openExistingDatabase, runTransaction, type transaction } from "../engine/db";
import { HTTPException, type HttpResponse, jsonResponse } from "../engine/http";
import {
  type ServiceWorkerInput, type ServiceWorkerOutput, type ServiceWorkerReply, TOUCH_CHANNEL, type TouchMessage,
  isApiPath, toBrowserResponse,
} from "../engine/protocol";
import { holdFile, runningEngineIds } from "../engine/storage";
import type { AppManifest } from "./manifest";
import { trimmedImage } from "./trim";

const scope = self as unknown as ServiceWorkerGlobalScope;
const manifest: AppManifest | null = __APP_MANIFEST__;
const CACHE_NAME = "lumina-web-app";
const EMBEDDER_DESTINATIONS = ["document", "iframe", "frame", "worker", "sharedworker"];
const WORKER_DESTINATIONS = ["worker", "sharedworker"];

// ---------------------------------------------------------------------------------------------------------
// App files. Cache keys contain the content hash, so versions can share unchanged files and never mix.

function cacheKey(path: string, integrity: string): string {
  return `${path}?integrity=${encodeURIComponent(integrity)}`;
}

function fetchAppFile(path: string, integrity: string): Promise<Response> {
  return fetch(new Request(path, { integrity, cache: "no-cache", credentials: "same-origin", redirect: "error" }));
}

async function installAppFiles({ files }: AppManifest): Promise<void> {
  const cache = await caches.open(CACHE_NAME);
  const missing = Object.entries(files).filter(([, file]) => file.precache);
  const download = async () => {
    for (let entry = missing.shift(); entry; entry = missing.shift()) {
      const [path, { integrity }] = entry;
      const key = cacheKey(path, integrity);
      if (await cache.match(key)) continue;
      const response = await fetchAppFile(path, integrity);
      if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
      await cache.put(key, response);
    }
  };
  await Promise.all(Array.from({ length: 6 }, download));
}

async function deleteOldAppFiles({ files }: AppManifest): Promise<void> {
  const cache = await caches.open(CACHE_NAME);
  const current = new Set(
    Object.entries(files).map(([path, file]) => new URL(cacheKey(path, file.integrity), location.origin).href),
  );
  for (const request of await cache.keys()) if (!current.has(request.url)) await cache.delete(request);
}

/** Files that are being added to the cache. */
const adding = new Map<string, Promise<void>>();

/**
 * Add a file to the cache, but only once at a time. WebKit checks for an existing entry before it waits for the
 * disk, so two `put` calls for the same new file at the same time leave two entries.
 */
function addToCache(cache: Cache, key: string, response: Response): Promise<void> {
  const added = adding.get(key) ?? cache.put(key, response).catch(() => undefined).finally(() => adding.delete(key));
  adding.set(key, added);
  return added;
}

async function appFile(path: string, integrity: string, event: FetchEvent): Promise<Response> {
  const cache = await caches.open(CACHE_NAME);
  const key = cacheKey(path, integrity);
  const cached = await cache.match(key);
  if (cached) return cached;
  let response: Response;
  try {
    response = await fetchAppFile(path, integrity);
  } catch {
    // Offline, or the server already has another version. Never use a file that was not checked: code could mix
    // versions without an error, data and fonts change results, and images could belong to other data. A file
    // that did not change still passes the check. Only the page can be newer, because it then loads the files
    // of its own version.
    if (path !== "/") {
      // The script of a Worker or thread fails with an error status instead. In Firefox 159, after a network
      // error for a Worker script, no new Worker of this page could load a script through the service worker.
      if (WORKER_DESTINATIONS.includes(event.request.destination)) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return Response.error();
    }
    return fetch(path);
  }
  if (response.ok) {
    event.waitUntil(addToCache(cache, key, response.clone()));
  }
  return response;
}

function decode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Add the isolation headers to a same-origin response. */
function withIsolation(response: Response, request: Request): Response {
  if (response.type === "opaque" || response.type === "opaqueredirect" || response.type === "error") return response;
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  if (request.mode === "navigate" || EMBEDDER_DESTINATIONS.includes(request.destination)) {
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  }
  const body = [204, 205, 304].includes(response.status) ? null : response.body;
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * A WASM or data file that this version does not know. A newer page that runs with this service worker loads its
 * own files, which have their version in the URL. Never answer with the page instead.
 */
async function newerSiteFile(request: Request): Promise<Response> {
  const response = await fetch(request);
  if (response.ok && !(response.headers.get("Content-Type") ?? "").includes("text/html")) return response;
  return new Response("Not Found", { status: 404 });
}

async function site(event: FetchEvent, url: URL): Promise<Response> {
  const { request } = event;
  if (!manifest || request.method !== "GET") return fetch(request);
  const path = decode(url.pathname);
  const file = Object.hasOwn(manifest.files, path) ? manifest.files[path] : null;
  if (file) return appFile(url.pathname, file.integrity, event);
  if (request.mode === "navigate") return appFile("/", manifest.files["/"].integrity, event);
  if (path.startsWith("/data/") || path.startsWith("/wasm/")) return newerSiteFile(request);
  return fetch(request);
}

// ---------------------------------------------------------------------------------------------------------
// API resources

/** Ask the engine that owns the session to renew it. Null means that the engine or session is gone. */
async function touchSession(sessionId: string, engineId: string): Promise<number | null> {
  const channel = new BroadcastChannel(TOUCH_CHANNEL);
  const id = crypto.randomUUID();
  let checkTimer: ReturnType<typeof setInterval> | undefined;
  try {
    return await new Promise<number | null>((resolve) => {
      channel.onmessage = ({ data }: MessageEvent<TouchMessage>) => {
        if (data.type === "touched" && data.id === id) resolve(data.expiresAt);
      };
      const message: TouchMessage = { type: "touch", id, engineId, sessionId };
      channel.postMessage(message);
      // The engine may be busy, so only give up when it is no longer running.
      const check = () => void runningEngineIds().then((ids) => !ids.has(engineId) && resolve(null));
      check();
      checkTimer = setInterval(check, 1000);
    });
  } finally {
    clearInterval(checkTimer);
    channel.close();
  }
}

/** Run `fn` with a registry that uses an existing database. */
async function withRegistry<T>(fn: (registry: FileRegistry) => Promise<T>): Promise<T> {
  const database = await openExistingDatabase();
  if (database === null) throw new HTTPException(404, "File not found or expired");
  const run: typeof transaction = (stores, mode, callback) => runTransaction(database, stores, mode, callback);
  try {
    return await fn(new FileRegistry(run));
  } finally {
    database.close();
  }
}

/** Keep the stored file until the response was read completely or cancelled. */
async function streamStoredFile(response: HttpResponse, path: string): Promise<Response> {
  const body = response.body;
  if (!(body instanceof Blob) || body.size === 0) {
    return toBrowserResponse({ status: response.status, headers: [...response.headers], body });
  }
  const release = await holdFile(path);
  const reader = body.stream().getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      release();
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, headers: response.headers });
}

async function registeredFile(fileId: string, request: Request): Promise<Response> {
  try {
    const { response, path } = await withRegistry((registry) =>
      serveFile(registry, touchSession, fileId, request.headers));
    return await streamStoredFile(response, path);
  } catch (error) {
    if (!(error instanceof HTTPException)) throw error;
    return errorResponse(error.status_code, error.detail);
  }
}

function errorResponse(status: number, detail: unknown, headers: Record<string, string> = {}): Response {
  const response = jsonResponse({ detail }, { status, headers });
  return toBrowserResponse({ status, headers: [...response.headers], body: response.body });
}

/** Let the engine of the requesting page answer. A request without a page cannot use any session. */
async function askEngine(event: FetchEvent, url: URL): Promise<Response> {
  const { request } = event;
  const client = event.clientId ? await scope.clients.get(event.clientId) : undefined;
  const page = client?.type === "window" ? client : (await scope.clients.matchAll({ type: "window" }))[0];
  if (!page) return errorResponse(503, "Lumina Web is not open in any tab.");
  const hasBody = !["GET", "HEAD"].includes(request.method);
  const message: ServiceWorkerOutput = {
    type: "api-request",
    request: {
      method: request.method,
      url: url.pathname + url.search,
      headers: [...request.headers],
      body: hasBody ? { kind: "blob", blob: await request.blob() } : null,
    },
  };
  const { port1, port2 } = new MessageChannel();
  const reply = new Promise<ServiceWorkerReply>((resolve) => {
    port1.onmessage = ({ data }: MessageEvent<ServiceWorkerReply>) => resolve(data);
  });
  page.postMessage(message, [port2]);
  const result = await reply;
  port1.close();
  return "error" in result ? errorResponse(503, result.error) : toBrowserResponse(result.response);
}

async function api(event: FetchEvent, url: URL): Promise<Response> {
  const { request } = event;
  const path = decode(url.pathname);
  const fileId = /^\/api\/files\/([^/]+)$/.exec(path)?.[1];
  if (fileId !== undefined) {
    // As in upstream, the file route only accepts GET.
    if (request.method !== "GET") return errorResponse(405, "Method Not Allowed", { Allow: "GET" });
    return registeredFile(fileId, request);
  }
  if (path.startsWith("/api/system/machine-registry/assets/")) {
    if (request.method !== "GET") return errorResponse(405, "Method Not Allowed", { Allow: "GET" });
    const file = manifest && Object.hasOwn(manifest.files, path) ? manifest.files[path] : null;
    if (manifest && !file) return errorResponse(404, "Machine registry asset not found");
    const response = await (file ? site(event, url) : fetch(request));
    // FastAPI's `bool`, as far as the app uses it.
    return url.searchParams.get("trim") === "true" ? trimmedImage(response, file?.integrity ?? path) : response;
  }
  return askEngine(event, url);
}

// ---------------------------------------------------------------------------------------------------------
// Events

scope.addEventListener("install", (event) => {
  // Do not call `skipWaiting()`: a new version starts after all tabs with the old version were closed.
  if (manifest) event.waitUntil(installAppFiles(manifest));
});

scope.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    if (manifest) await deleteOldAppFiles(manifest);
    await scope.clients.claim();
  })());
});

scope.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return;
  event.respondWith((async () => {
    const response = isApiPath(url.pathname) ? await api(event, url) : await site(event, url);
    return withIsolation(response, event.request);
  })());
});

scope.addEventListener("message", (event: ExtendableMessageEvent) => {
  const message = event.data as ServiceWorkerInput;
  if (message?.type !== "close-session") return;
  event.waitUntil((async () => {
    const text = typeof message.body === "string" ? message.body : await message.body.text();
    const request = SessionRequest.safeParse(JSON.parse(text));
    if (request.issues !== null) return;
    const { session_id: sessionId, keep_file_ids: keepFileIds } = request.value;
    await withRegistry(async (registry) => {
      const kept = await keepSessionFiles(registry, sessionId, keepFileIds);
      await registry.cleanupSessionExcept(sessionId, new Set(kept.map((entry) => entry.file_id)));
    });
  })().catch(() => undefined));
});
