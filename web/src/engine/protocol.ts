// SPDX-License-Identifier: AGPL-3.0-only

/** Messages between the page and its engine Worker. */
import type { RequestBody, ResponseBody } from "./http";

export type HeaderList = [name: string, value: string][];

export interface ApiRequestMessage {
  method: string;
  /** Path and query, such as `/api/health?x=1`. */
  url: string;
  headers: HeaderList;
  body: RequestBody;
}

export interface ApiResponseMessage {
  status: number;
  headers: HeaderList;
  body: ResponseBody;
}

export type EngineInput =
  | { type: "request"; id: number; request: ApiRequestMessage }
  | { type: "abort"; id: number };

export type EngineOutput =
  | { type: "ready"; engineId: string }
  | { type: "failed"; message: string }
  | { type: "response"; id: number; response: ApiResponseMessage };

/** The service worker asks the engine that owns a session to renew its lease. */
export const TOUCH_CHANNEL = "lumina-session-touch";
export type TouchMessage =
  | { type: "touch"; id: string; engineId: string; sessionId: string }
  | { type: "touched"; id: string; expiresAt: number | null };

/** Internal response header of the engine: the stored file that the body refers to. */
export const STORAGE_PATH_HEADER = "x-lumina-storage-path";

/** Messages to and from the service worker. */
export type ServiceWorkerInput =
  /** Close a session's files after its page was closed. The body is the beacon data. */
  { type: "close-session"; body: string | Blob };

export type ServiceWorkerOutput =
  /** Ask the page's engine to answer a request. The reply goes to the message port. */
  { type: "api-request"; request: ApiRequestMessage };

export type ServiceWorkerReply = { response: ApiResponseMessage } | { error: string };

/** API paths whose GET requests the service worker answers from storage or static files. */
export function isResourcePath(path: string): boolean {
  return path.startsWith("/api/files/") || path.startsWith("/api/system/machine-registry/assets/");
}

export function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

/** Create a browser `Response`. Statuses such as 204 must not have a body. */
export function toBrowserResponse(message: ApiResponseMessage): Response {
  const body = [204, 205, 304].includes(message.status) ? null : message.body;
  return new Response(body, { status: message.status, headers: message.headers });
}
