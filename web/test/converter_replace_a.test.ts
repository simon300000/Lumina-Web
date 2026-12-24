// SPDX-License-Identifier: AGPL-3.0-only
// Step A of api/routers/converter/replace.py compared with the original: source-color-pick, color-highlight,
// region-detect, selection, selection/mutate, editor-commit, free-colors and replacement-history.
// Reference: tools/oracle/gen_converter_replace_a.py (rules at its top, committed in 301a4c63 before this code).
// The same fixed preview result makes the session; then the same requests run in order. After each request the
// visible-region prewarm and the GLB job are awaited, as the generator joins its threads.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry, sessionStore } from "../src/api/dependencies";
import { waitForGlbJobs } from "../src/api/routers/converter/async_glb";
import { getVisibleRegionCacheBuildLock } from "../src/api/visible_region_cache";
import * as converter from "../src/core/converter";
import type { HttpResponse } from "../src/engine/http";
import { readFileBytes } from "../src/engine/storage";
import { Image } from "../src/lib/pillow_image";
import { initImageCodec, openImageAsync } from "../src/lib/pillow_open";
import { encodePng } from "../src/lib/pillow_png";
import { currentErrors } from "./support/old_errors";

vi.mock("../src/core/converter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/converter")>()),
  generatePreviewCached: vi.fn(),
}));

type Json = any;
const cases = currentErrors(
  JSON.parse(readFileSync(new URL("../../tests/fixtures/converter-replace-a/cases.json", import.meta.url), "utf8")), { stage: "preview" });

const TYPED: Record<string, (values: number[]) => ArrayBufferView> = {
  uint8: (v) => Uint8Array.from(v), bool: (v) => Uint8Array.from(v), int16: (v) => Int16Array.from(v),
  uint32: (v) => Uint32Array.from(v),
};
const ndarray = (spec: Json) => ({ dtype: spec.dtype, shape: spec.shape, data: TYPED[spec.dtype](spec.data) });

/** The fixed pipeline result, as in converter_preview.test.ts. */
function fixedPreview(): [unknown, Record<string, unknown>, string] {
  const arrays: Record<string, Json> = {};
  for (const [name, spec] of Object.entries(cases.inputs.arrays as Record<string, Json>)) arrays[name] = ndarray(spec);
  const image = (name: string) => {
    const { shape, data } = arrays[name];
    return { data, height: shape[0], width: shape[1], channels: shape[2] ?? 1 };
  };
  const metadata = structuredClone(cases.inputs.metadata);
  metadata.color_conf.preview = new Map(metadata.color_conf.preview.$int_keys);
  const cache = {
    ...metadata,
    matched_rgb: image("matched_rgb"),
    quantized_image: image("quantized_image"),
    mask_solid: image("mask_solid"),
    material_matrix: arrays.material_matrix,
    preview_rgba: image("preview_rgba"),
  };
  return [arrays.display_image, cache, cases.inputs.status_msg];
}

async function request(method: string, path: string, body?: unknown): Promise<HttpResponse> {
  return handleRequest({
    method, path, query: new URLSearchParams(),
    headers: new Headers(body !== undefined ? { "content-type": "application/json" } : {}),
    body: body !== undefined ? { kind: "text" as const, text: JSON.stringify(body) } : null,
    signal: new AbortController().signal,
  });
}
const parse = (response: HttpResponse): Json => {
  try {
    return JSON.parse(response.body as string);
  } catch {
    return { $text: response.body };
  }
};

// ---------------------------------------------------------------- normalisation (as in the generator)

const RANDOM_KEYS = new Set(["preview_cache_revision", "glb_job_token"]);
const TIME_KEYS = new Set(["glb_started_at", "glb_completed_at", "updated_at", "created_at", "started_at"]);
const generatedIds = new Map<string, string>();
const generatedId = (value: string) =>
  /^[0-9a-f]{32}$/.test(value) ? (generatedIds.has(value) ? generatedIds.get(value)!
    : (generatedIds.set(value, `<op${generatedIds.size}>`), generatedIds.get(value)!)) : value;
const sha256 = (view: ArrayBufferView) =>
  createHash("sha256").update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)).digest("hex");

function norm(value: unknown, key: string | null = null): unknown {
  if (typeof value === "string") value = generatedId(value);
  if (value !== null && typeof value === "object" && "dtype" in value && "shape" in value && "data" in value) {
    const array = value as { dtype: string; shape: number[]; data: ArrayBufferView };
    return { $array: array.dtype, shape: array.shape, sha256: sha256(array.data) };
  }
  if (key !== null && RANDOM_KEYS.has(key) && typeof value === "string") return "<random>";
  if (key !== null && TIME_KEYS.has(key) && typeof value === "number") return "<time>";
  if (typeof value === "string" && value.startsWith("/api/files/")) return "<file>";
  if (value instanceof Set) return { $set: [...value].map((v) => norm(v)).sort() };
  if (value instanceof Map) {
    if ([...value.keys()].some((k) => typeof k !== "string")) return { $int_keys: [...value].map(([k, v]) => [k, norm(v)]) };
    return Object.fromEntries([...value].map(([k, v]) => [generatedId(k), norm(v, k)]));
  }
  if (Array.isArray(value)) return value.map((v) => norm(v));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [generatedId(k), norm(v, k)]));
  }
  return value;
}

function normResponse(body: Json, sessionId: string): Json {
  const walk = (value: Json, key: string | null = null): Json => {
    if (key === "performance_timing" && value !== null && typeof value === "object") return { $keys: Object.keys(value).sort() };
    if (typeof value === "string") {
      if (value === sessionId) return "<session>";
      return value.startsWith("/api/files/") ? "<file>" : generatedId(value);
    }
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [generatedId(k), walk(v, k)]));
    }
    return value;
  };
  return walk(body);
}

async function images(body: Json): Promise<Json[]> {
  const urls: string[] = [];
  const walk = (value: Json) => {
    if (typeof value === "string" && value.startsWith("/api/files/")) urls.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(body);
  const out: Json[] = [];
  for (const url of urls) {
    const entry = (await fileRegistry.resolve(url.split("/").at(-1)!))!;
    const image = await openImageAsync(await readFileBytes(entry.path));
    out.push({
      filename: entry.filename, mode: image.mode, size: [image.width, image.height],
      rgba_sha256: sha256(image.convert("RGBA").toArray().data),
    });
  }
  return out;
}

const STATE_FIELDS: string[] = [
  "editor_selection_mask", "editor_selection_revision", "editor_selection_content_generation",
  "selected_region_id", "selected_region_mask", "selected_region_masks", "selected_region_component_refs",
  "free_color_set", "editor_content_revision", "editor_commit_receipts", "visible_region_cache_generation",
  "region_replacement_count", "replacement_regions", "recipe_overrides", "preview_url",
];

function state(sessionId: string): Json {
  const session = sessionStore.get(sessionId) ?? {};
  const out: Json = {};
  for (const key of STATE_FIELDS) if (Object.hasOwn(session, key)) out[key] = norm(session[key], key);
  for (const key of ["replacement_undo_stack", "replacement_redo_stack"]) {
    out[key] = ((session[key] ?? []) as Json[]).map((entry) => [entry.kind ?? null, entry.label ?? null]);
  }
  return out;
}

// ---------------------------------------------------------------- the run

const MISSING = "00000000-0000-0000-0000-000000000000";
let sid = "";
let empty = "";

async function settle(): Promise<void> {
  for (const id of [sid, empty]) if (id) await getVisibleRegionCacheBuildLock(id).run(() => undefined);
  await waitForGlbJobs();
}

beforeAll(async () => {
  startApp();
  await initImageCodec();
  vi.mocked(converter.generatePreviewCached).mockImplementation(async () => fixedPreview() as never);
  const png = encodePng(Image.new("RGB", 2, 2, [10, 20, 30]));
  const entries: [string, string | File][] = Object.entries(cases.form as Record<string, string>);
  entries.push(["image", new File([png.slice()], "a.png", { type: "image/png" })]);
  const response = await handleRequest({
    method: "POST", path: "/api/convert/preview", query: new URLSearchParams(), headers: new Headers(),
    body: { kind: "form", entries }, signal: new AbortController().signal,
  });
  expect(response.status).toBe(200);
  sid = parse(response).session_id;
  await settle();
  empty = sessionStore.create();
});
afterAll(async () => {
  await settle();
  await sessionStore.close(sid);
  await sessionStore.close(empty);
});

function sessionFor(name: string): string {
  return name === "main" ? sid : name === "empty" ? empty : MISSING;
}

/** The body of a step, with the session id of this run. Selection steps use the current revisions. */
async function bodyFor(step: Json): Promise<Json> {
  if (step.body === null || step.body === undefined) return undefined;
  const body = structuredClone(step.body);
  if (body.session_id === "{sid}") body.session_id = sessionFor(step.session);
  return body;
}

describe("step A compared with the original", () => {
  for (const step of cases.steps as Json[]) {
    if (step.name === "undo_until_empty") {
      test(step.name, async () => {
        let undone = 0;
        for (let i = 0; i < 40; i++) {
          const response = await request("POST", "/api/convert/replacement-history", { session_id: sid, action: "undo" });
          await settle();
          if (response.status !== 200) break;
          undone++;
        }
        expect(undone).toBe(step.undone);
        expect(state(sid)).toEqual(step.state);
      });
      continue;
    }
    if (step.name === "highlight_no_region_map") {
      test("prepare: no gradient region map", () => sessionStore.put(sid, "gradient_region_id_map", null));
    }
    if (step.name === "highlight_region") {
      test("prepare: gradient region map", () =>
        sessionStore.put(sid, "gradient_region_id_map", ndarray(cases.inputs.gradient_region_id_map)));
    }
    test(step.name, async () => {
      const session = sessionFor(step.session);
      const path = String(step.path).replace("{sid}", session);
      const response = await request(step.method, path, await bodyFor(step));
      await settle();
      const payload = parse(response);
      expect({ status: response.status, response: normResponse(payload, session) })
        .toEqual({ status: step.status, response: step.response });
      expect(response.status === 200 ? await images(payload) : []).toEqual(step.images);
      expect(state(sid)).toEqual(step.state);
    });
  }
});
