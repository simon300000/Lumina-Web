// SPDX-License-Identifier: AGPL-3.0-only

/** Entry of the engine Worker. Each tab has one; it owns the tab's sessions and answers its API requests. */
import { handleRequest, startApp } from "../api/app";
import { sessionStore } from "../api/dependencies";
import { databaseLogSink, getLogger, setLogSink } from "../api/structured_logging";
import { initializeDatabase } from "./db";
import { type HttpResponse, jsonResponse } from "./http";
import {
  type ApiRequestMessage, type EngineInput, type EngineOutput, TOUCH_CHANNEL, type TouchMessage,
} from "./protocol";
import { engineLockName, getEngineId } from "./storage";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const log = getLogger("engine");
const active = new Map<number, AbortController>();

function post(message: EngineOutput, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

function respond(id: number, response: HttpResponse): void {
  post({
    type: "response",
    id,
    response: { status: response.status, headers: [...response.headers], body: response.body },
  });
}

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

async function handle(id: number, message: ApiRequestMessage): Promise<void> {
  const controller = new AbortController();
  active.set(id, controller);
  try {
    const url = new URL(message.url, location.origin);
    respond(id, await handleRequest({
      method: message.method.toUpperCase(),
      path: decodePath(url.pathname),
      query: url.searchParams,
      headers: new Headers(message.headers),
      body: message.body,
      signal: controller.signal,
    }));
  } catch (error) {
    log.error("Could not send an API response", { event: "engine_response_failed", error });
    respond(id, jsonResponse({ detail: "Internal server error" }, { status: 500 }));
  } finally {
    active.delete(id);
  }
}

scope.onmessage = ({ data }: MessageEvent<EngineInput>) => {
  if (data.type === "abort") active.get(data.id)?.abort();
  else void handle(data.id, data.request);
};

scope.addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  log.error("Unhandled engine error", { event: "engine_unhandled_error", error: event.reason as unknown });
});

const touchChannel = new BroadcastChannel(TOUCH_CHANNEL);
touchChannel.onmessage = ({ data }: MessageEvent<TouchMessage>) => {
  if (data.type !== "touch" || data.engineId !== getEngineId()) return;
  const reply: TouchMessage = { type: "touched", id: data.id, expiresAt: sessionStore.touch(data.sessionId) };
  touchChannel.postMessage(reply);
};

setLogSink(databaseLogSink);

// Other tabs, the service worker and our page use this lock to check that this engine is running.
void navigator.locks.request(engineLockName(getEngineId()), async () => {
  try {
    await initializeDatabase();
    startApp();
  } catch (error) {
    post({ type: "failed", message: error instanceof Error ? error.message : String(error) });
    return;
  }
  post({ type: "ready", engineId: getEngineId() });
  await new Promise(() => undefined);
});
