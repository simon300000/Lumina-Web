// SPDX-License-Identifier: AGPL-3.0-only
// Adds the same headers as web/src/sw/sw.ts, or with ?coep=all, COEP and COOP to every response. It records
// each request, and marks the requests that it sends to the server with "via=sw".
const everywhere = new URL(location.href).searchParams.get("coep") === "all";
const embedders = ["document", "iframe", "frame", "worker", "sharedworker"];
const log = [];

addEventListener("install", () => skipWaiting());
addEventListener("activate", (event) => event.waitUntil(clients.claim()));

async function answer(request, url) {
  url.searchParams.set("via", "sw");
  const response = await fetch(url.href, { cache: "no-cache" });
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  if (everywhere || request.mode === "navigate" || embedders.includes(request.destination)) {
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  }
  return new Response(response.body, { status: response.status, headers });
}

addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname === "/log") return event.respondWith(Response.json(log));
  if (url.pathname === "/whoami") return event.respondWith(Response.json("sw"));
  log.push({
    time: performance.timeOrigin + performance.now(), path: url.pathname + url.search,
    destination: request.destination, mode: request.mode, client: event.clientId,
  });
  event.respondWith(answer(request, url));
});
