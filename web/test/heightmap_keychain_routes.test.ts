// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/convert/upload-heightmap and POST /api/convert/keychain-anchor (api/routers/converter/preview.py,
// api/workers/keychain.py), compared with the original.
// Reference: tools/oracle/gen_heightmap_keychain_routes.py. Rules (at its top, fixed before the Web results):
// * status codes and error details are equal (E); the temporary upload path in a detail is "<temp>";
// * upload-heightmap: the response is equal after /api/files/<id> → "<file>" (E, every color_height_map value);
//   the decoded thumbnail pixels and the session fields heightmap_grayscale (pixel SHA-256 and shape),
//   heightmap_original_size, heightmap_max_relief_height and heightmap_color_height_map are equal (E);
// * keychain-anchor: x and y within 1e-9 mm (N: the loop footprint uses sin/cos).
// Both sides write the same preview cache to artifact files and store the manifest in a new session.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry, sessionStore } from "../src/api/dependencies";
import { externalizePreviewCacheToArtifacts } from "../src/api/preview_cache_artifacts";
import type { HttpResponse } from "../src/engine/http";
import { readFileBytes } from "../src/engine/storage";
import { initImageCodec, openImageAsync } from "../src/lib/pillow_open";

type Json = any;
const cases = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/heightmap-keychain/cases.json", import.meta.url), "utf8"));
const KEYCHAIN_TOLERANCE_MM = 1e-9;

const TYPED: Record<string, (values: number[]) => Uint8Array> = {
  uint8: (v) => Uint8Array.from(v), bool: (v) => Uint8Array.from(v),
};

async function request(
  method: string, path: string, init: { entries?: [string, string | File][]; json?: unknown } = {},
): Promise<HttpResponse> {
  const body = init.entries ? { kind: "form" as const, entries: init.entries }
    : init.json !== undefined ? { kind: "text" as const, text: JSON.stringify(init.json) } : null;
  const headers = new Headers(init.json !== undefined ? { "content-type": "application/json" } : {});
  return handleRequest({
    method, path, query: new URLSearchParams(), headers, body, signal: new AbortController().signal,
  });
}

/** The response as the generator records it. */
function recorded(response: HttpResponse): Json {
  const walk = (value: Json): Json => {
    if (typeof value === "string") {
      if (value.startsWith("/api/files/")) return "<file>";
      return value.replace(/^(无法读取高度图文件: )\S+/, "$1<temp>");
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    }
    return value;
  };
  return { status: response.status, body: walk(JSON.parse(response.body as string)) };
}

async function sessionWith(spec: Json | null): Promise<string> {
  const sid = sessionStore.create();
  if (spec === null) return sid;
  const cache: Record<string, unknown> = structuredClone(spec.metadata);
  for (const [name, array] of Object.entries(spec.arrays as Record<string, Json>)) {
    cache[name] = { dtype: array.dtype, shape: array.shape, data: TYPED[array.dtype]!(array.data) };
  }
  const [ref, paths] = await externalizePreviewCacheToArtifacts(cache);
  for (const path of paths) sessionStore.registerTempFile(sid, path);
  sessionStore.put(sid, "preview_cache", ref);
  return sid;
}

const sha256 = (data: ArrayBufferView) =>
  createHash("sha256").update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");

function upload(name: string): File {
  const file = cases.heightmap_files[name];
  return new File([Uint8Array.from(file.bytes)], file.filename, { type: file.content_type });
}

beforeAll(async () => {
  startApp();
  await initImageCodec();
});

test("upload-heightmap", async () => {
  for (const run of cases.heightmap_runs) {
    const label = `${run.file} ${run.max_relief_height}`;
    const sid = await sessionWith(cases.heightmap_cache);
    const response = await request("POST", "/api/convert/upload-heightmap", {
      entries: [["session_id", sid], ["max_relief_height", String(run.max_relief_height)], ["heightmap", upload(run.file)]],
    });
    expect(recorded(response), label).toEqual({ status: run.status, body: run.body });
    if (run.status !== 200) continue;
    const thumbId = JSON.parse(response.body as string).thumbnail_url.split("/").pop();
    const entry = (await fileRegistry.resolve(thumbId))!;
    const thumb = await openImageAsync(await readFileBytes(entry.path));
    expect({ mode: thumb.mode, size: [thumb.width, thumb.height], sha256: sha256(thumb.toUint8Array().data) }, label)
      .toEqual(run.thumbnail);
    const data = sessionStore.get(sid)!;
    const grid = data.heightmap_grayscale;
    expect({
      heightmap_grayscale: { shape: [grid.height, grid.width], sha256: sha256(grid.data) },
      heightmap_original_size: [...data.heightmap_original_size],
      heightmap_max_relief_height: data.heightmap_max_relief_height,
      heightmap_color_height_map: data.heightmap_color_height_map,
    }, label).toEqual(run.session);
  }
});

test("upload-heightmap with other layer heights", async () => {
  expect(cases.layer_height_runs).toHaveLength(3);
  for (const run of cases.layer_height_runs) {
    const metadata = { ...cases.heightmap_cache.metadata, ...(run.cache !== null && { layer_height_mm: run.cache }) };
    const sid = await sessionWith({ ...cases.heightmap_cache, metadata });
    if (run.session !== null) sessionStore.put(sid, "layer_height_mm", run.session);
    const response = await request("POST", "/api/convert/upload-heightmap", {
      entries: [["session_id", sid], ["max_relief_height", "2.0"], ["heightmap", upload("gray_10x13")]],
    });
    expect(recorded(response), `${run.cache} ${run.session}`).toEqual({ status: run.status, body: run.body });
  }
});

test("keychain-anchor", async () => {
  const sessions = new Map<string, string>();
  for (const name of Object.keys(cases.keychain_caches)) sessions.set(name, await sessionWith(cases.keychain_caches[name]));
  for (const run of cases.keychain_runs) {
    const label = `${run.cache} ${run.preset} ${JSON.stringify(run.profile)}`;
    const response = await request("POST", "/api/convert/keychain-anchor", {
      json: { session_id: sessions.get(run.cache), preset: run.preset, ...run.profile },
    });
    const got = recorded(response);
    expect(got.status, label).toBe(run.status);
    if (run.status !== 200) {
      expect(got.body, label).toEqual(run.body);
      continue;
    }
    expect(Object.keys(got.body).sort(), label).toEqual(["x", "y"]);
    expect(Math.abs(got.body.x - run.body.x), `${label} x`).toBeLessThanOrEqual(KEYCHAIN_TOLERANCE_MM);
    expect(Math.abs(got.body.y - run.body.y), `${label} y`).toBeLessThanOrEqual(KEYCHAIN_TOLERANCE_MM);
  }
}, 120_000);

test("errors", async () => {
  const errors = cases.errors;
  let response = await request("POST", "/api/convert/upload-heightmap", {
    entries: [["session_id", "missing"], ["heightmap", upload("gray_10x13")]],
  });
  expect(recorded(response)).toEqual(errors.missing_session);
  response = await request("POST", "/api/convert/upload-heightmap", {
    entries: [["session_id", await sessionWith(null)], ["heightmap", upload("gray_10x13")]],
  });
  expect(recorded(response)).toEqual(errors.no_preview_cache);
  response = await request("POST", "/api/convert/keychain-anchor", {
    json: { session_id: await sessionWith(null), preset: "top-center", ...cases.keychain_runs[0].profile },
  });
  expect(recorded(response)).toEqual(errors.keychain_no_preview_cache);
  response = await request("POST", "/api/convert/keychain-anchor", {
    json: { session_id: "missing", preset: "top-center", ...cases.keychain_runs[0].profile },
  });
  expect(recorded(response)).toEqual(errors.keychain_missing_session);
});
