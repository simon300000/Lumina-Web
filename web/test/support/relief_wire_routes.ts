// SPDX-License-Identifier: AGPL-3.0-only
// Shared by relief_routes.test.ts and wire_map_routes.test.ts: the reference of tools/oracle/gen_relief_wire_routes.py
// (comparison rules at its top) and the sessions it describes.
import { readFileSync } from "node:fs";
import { handleRequest } from "../../src/api/app";
import { sessionStore } from "../../src/api/dependencies";
import { externalizePreviewCacheToArtifacts } from "../../src/api/preview_cache_artifacts";
import type { HttpResponse } from "../../src/engine/http";

export type Json = any;
export const cases: Json = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/relief-wire-routes/cases.json", import.meta.url), "utf8"));

const array = (spec: Json) => ({
  dtype: spec.dtype, shape: spec.shape, data: spec.dtype === "int16" ? Int16Array.from(spec.data) : Uint8Array.from(spec.data),
});

export async function sessionWith(kind: string | null, metadata: Json = {}, session: Json = {}): Promise<string> {
  if (kind === "missing") return "missing";
  const sid = sessionStore.create();
  if (kind !== null) {
    let cache: Record<string, unknown> = structuredClone({ ...cases.cache.metadata, ...metadata });
    for (const [name, spec] of Object.entries(cases.cache.arrays)) cache[name] = array(spec);
    if (kind === "artifact") {
      const [ref, paths] = await externalizePreviewCacheToArtifacts(cache);
      for (const path of paths) sessionStore.registerTempFile(sid, path);
      cache = ref as unknown as Record<string, unknown>;
    }
    sessionStore.put(sid, "preview_cache", cache);
  }
  for (const [key, value] of Object.entries(session as Record<string, Json>)) {
    sessionStore.put(sid, key, value !== null && typeof value === "object"
      ? { data: Uint8Array.from(value.data), height: value.shape[0], width: value.shape[1], channels: 1 } : value);
  }
  return sid;
}

export function request(method: string, path: string, init: {
  query?: Record<string, unknown>; json?: unknown; entries?: [string, string | File][];
} = {}): Promise<HttpResponse> {
  const query = new URLSearchParams(Object.entries(init.query ?? {}).map(([key, value]) => [key, String(value)]));
  return handleRequest({
    method, path: `/api/convert${path}`, query,
    headers: new Headers(init.json === undefined ? {} : { "content-type": "application/json" }),
    body: init.entries ? { kind: "form", entries: init.entries }
      : init.json === undefined ? null : { kind: "text", text: JSON.stringify(init.json) },
    signal: new AbortController().signal,
  });
}

export const bodyOf = (response: HttpResponse): Json => JSON.parse(response.body as string);
