// SPDX-License-Identifier: AGPL-3.0-only
// Step F compared with the original: similar-recipes, and the restore of an editor project into a preview of twice
// the size. Reference: tools/oracle/gen_converter_replace_f.py (rules at its top, committed in 14725a9c before this
// code). The restores upload the export of the generator (tests/fixtures/converter-replace-f/export.lumedit)
// and the one of upstream ec3df716 (export_old.lumedit, version 1 of the format).
// The same fixed preview result makes the session; then the same requests run in order. After each request the
// visible-region prewarm and the GLB job are awaited, as the generator joins its threads.
import { createHash } from "node:crypto";
import { unzlibSync } from "fflate";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry, sessionStore } from "../src/api/dependencies";
import { waitForGlbJobs } from "../src/api/routers/converter/async_glb";
import { getVisibleRegionCacheBuildLock } from "../src/api/visible_region_cache";
import { getPreviewCacheMetadata, hydratePreviewCache, isPreviewCacheArtifactRef } from "../src/api/preview_cache_artifacts";
import { getEngineId, openFileWriter } from "../src/engine/storage";
import * as converter from "../src/core/converter";
import type { HttpResponse } from "../src/engine/http";
import { readFileBytes } from "../src/engine/storage";
import { Image } from "../src/lib/pillow_image";
import { initImageCodec, openImageAsync } from "../src/lib/pillow_open";
import { encodePng } from "../src/lib/pillow_png";

// As tools/oracle/gen_converter_replace_f.py:177-181 (fake_generate_segmented_glb): the segmented GLB raises
// NotImplementedError, so the references have no GLB and color_contours is null.
vi.mock("../src/core/pipeline/s11_glb_preview", async (importOriginal) => {
  const { NotImplementedError } = await import("../src/engine/errors");
  return {
    ...(await importOriginal<typeof import("../src/core/pipeline/s11_glb_preview")>()),
    generateSegmentedGlb: async () => {
      throw new NotImplementedError("generate_segmented_glb is not ported yet");
    },
  };
});
vi.mock("../src/core/converter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/converter")>()),
  generatePreviewCached: vi.fn(),
}));

type Json = any;
const cases = JSON.parse(readFileSync(new URL("../../tests/fixtures/converter-replace-f/cases.json", import.meta.url), "utf8"));

const TYPED: Record<string, (values: number[]) => ArrayBufferView> = {
  uint8: (v) => Uint8Array.from(v), bool: (v) => Uint8Array.from(v), int16: (v) => Int16Array.from(v),
  uint32: (v) => Uint32Array.from(v),
};
const ndarray = (spec: Json) => ({ dtype: spec.dtype, shape: spec.shape, data: TYPED[spec.dtype](spec.data) });

/** The fixed pipeline result, as in converter_preview.test.ts. */
let activeInputs: Json = cases.inputs;

function fixedPreview(): [unknown, Record<string, unknown>, string] {
  const inputs = activeInputs;
  const arrays: Record<string, Json> = {};
  for (const [name, spec] of Object.entries(inputs.arrays as Record<string, Json>)) arrays[name] = ndarray(spec);
  const image = (name: string) => {
    const { shape, data } = arrays[name];
    return { data, height: shape[0], width: shape[1], channels: shape[2] ?? 1 };
  };
  const metadata = structuredClone(inputs.metadata);
  metadata.color_conf.preview = new Map(metadata.color_conf.preview.$int_keys);
  const cache = {
    ...metadata,
    matched_rgb: image("matched_rgb"),
    quantized_image: image("quantized_image"),
    mask_solid: image("mask_solid"),
    material_matrix: arrays.material_matrix,
    preview_rgba: image("preview_rgba"),
  };
  return [arrays.display_image, cache, inputs.status_msg];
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
  "global_replacement_base_matched_rgb", "global_replacement_base_material_matrix", "merge_map",
  "recipe_override_count",
];
const CACHE_FIELDS = ["matched_rgb", "material_matrix", "quantized_image", "preview_rgba", "color_palette", "color_layers",
  "layer_height_mm", "lut_match_info", "preview_colors", "slot_names", "color_conf"];

/** ImageArrays of the pipeline are compared as NumPy arrays. */
function asNumpy(value: unknown): unknown {
  if (value !== null && typeof value === "object" && "height" in value && "width" in value && "data" in value && !("shape" in value)) {
    const { height, width, channels, data } = value as { height: number; width: number; channels?: number; data: ArrayBufferView };
    const dtype = data instanceof Uint8Array ? "uint8" : data instanceof Int16Array ? "int16" : "float32";
    return { dtype, shape: channels && channels > 1 ? [height, width, channels] : [height, width], data };
  }
  return value;
}

async function state(sessionId: string): Promise<Json> {
  const session = sessionStore.get(sessionId) ?? {};
  const out: Json = {};
  for (const key of STATE_FIELDS) if (Object.hasOwn(session, key)) out[key] = norm(asNumpy(session[key]), key);
  for (const key of ["replacement_undo_stack", "replacement_redo_stack"]) {
    out[key] = ((session[key] ?? []) as Json[]).map((entry) => [entry.kind ?? null, entry.label ?? null]);
  }
  let cache = session.preview_cache;
  if (cache !== null && typeof cache === "object") {
    if (isPreviewCacheArtifactRef(cache)) {
      const loaded = getPreviewCacheMetadata(cache);
      const fields = CACHE_FIELDS.filter((f) => Object.hasOwn(cache.fields ?? {}, f));
      Object.assign(loaded, await hydratePreviewCache(cache, { fields }));
      cache = loaded;
    }
    out.cache = Object.fromEntries(CACHE_FIELDS.filter((key) => Object.hasOwn(cache, key))
      .map((key) => [key, norm(asNumpy(cache[key]), key)]));
  }
  return out;
}

// ---------------------------------------------------------------- the run

const MISSING = "00000000-0000-0000-0000-000000000000";
const sessions: Record<string, string> = {};

async function settle(): Promise<void> {
  for (const id of Object.values(sessions)) if (id !== MISSING) await getVisibleRegionCacheBuildLock(id).run(() => undefined);
  await waitForGlbJobs();
}

async function newSession(): Promise<string> {
  const png = encodePng(Image.new("RGB", 2, 2, [10, 20, 30]));
  const entries: [string, string | File][] = Object.entries(cases.form as Record<string, string>);
  entries.push(["image", new File([png.slice()], "a.png", { type: "image/png" })]);
  const response = await handleRequest({
    method: "POST", path: "/api/convert/preview", query: new URLSearchParams(), headers: new Headers(),
    body: { kind: "form", entries }, signal: new AbortController().signal,
  });
  expect(response.status).toBe(200);
  return parse(response).session_id;
}

beforeAll(async () => {
  startApp();
  await initImageCodec();
  vi.mocked(converter.generatePreviewCached).mockImplementation(async () => fixedPreview() as never);
  // Inside this engine's folder: the abandoned-file cleanup that startApp() starts keeps it.
  const lutPath = `${getEngineId()}/replace-f-rybw4.npy`;
  const writer = await openFileWriter(lutPath);
  writer.write(new Uint8Array(readFileSync(new URL("../../tests/fixtures/common/luts/rybw4.npy", import.meta.url))));
  await writer.close();
  sessions.lut = await newSession();
  for (const [key, value] of Object.entries(cases.lut_fields as Record<string, string>)) {
    sessionStore.put(sessions.lut, key, key === "lut_path" ? lutPath : value);
  }
  sessions.archive = await newSession();
  for (const name of ["lut", "archive"]) {
    sessionStore.put(sessions[name], "gradient_region_id_map", ndarray(cases.inputs.gradient_region_id_map));
  }
  await settle();
  sessions.empty = sessionStore.create();
  sessions.missing = MISSING;
});
afterAll(async () => {
  await settle();
  for (const name of ["lut", "archive", "empty"]) await sessionStore.close(sessions[name]);
});

// ---------------------------------------------------------------- known difference: zlib bytes of colour scopes
// core/color_replay_scope.ts compresses the packed mask with fflate, upstream with zlib. For a mask without any
// pixel the two compressed streams differ (fflate: 78 9c 63 00 03 ..., zlib: 78 9c 63 60 00 01 ...); both
// decompress to the same bytes, and the scopes are only ever decompressed. The main comparison below therefore
// compares the decompressed bits; the raw comparison is the skipped strict test, and the last test checks that
// every raw difference is exactly such a stream.

/** Replace each scope's `bits` by the SHA-256 of its decompressed bytes. */
function decodedScopes(value: Json): Json {
  if (Array.isArray(value)) return value.map(decodedScopes);
  if (value !== null && typeof value === "object") {
    const out: Json = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = key === "bits" && typeof item === "string"
        ? `inflated:${createHash("sha256").update(unzlibSync(Buffer.from(item, "base64"))).digest("hex")}`
        : decodedScopes(item);
    }
    return out;
  }
  return value;
}

/** Paths where `a` and `b` differ, and the two values there. */
function differences(a: Json, b: Json, path = ""): [string, Json, Json][] {
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((key) => differences(a[key], b[key], `${path}.${key}`));
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [[path, a, b]];
}

const raw: { name: string; actual: Json; expected: Json }[] = [];

describe("step F compared with the original", () => {
  for (const step of cases.steps as Json[]) {
    if (step.name === "lut_red") test("prepare: LUT layer count", () => sessionStore.put(sessions.lut, "color_layers", 5));
    if (step.name === "lut_missing") test("prepare: archive session as LUT", () => sessionStore.put(sessions.archive, "material_source", "lut"));
    if (step.name === "edit_replace") test("prepare: archive session back", () => sessionStore.put(sessions.archive, "material_source", "material_archive"));
    if (step.file !== undefined) {
      test(step.name, async () => {
        activeInputs = cases.inputs_x2;
        sessions[step.session] = await newSession();
        for (const [key, value] of Object.entries(cases.lut_fields as Record<string, string>)) {
          sessionStore.put(sessions[step.session], key, key === "lut_path" ? sessionStore.get(sessions.lut)!.lut_path : value);
        }
        await settle();
        const data = new Uint8Array(readFileSync(new URL(`../../tests/fixtures/converter-replace-f/${step.file}`, import.meta.url)));
        const response = await handleRequest({
          method: "POST", path: `/api/convert/editor-project/${sessions[step.session]}/restore`, query: new URLSearchParams(),
          headers: new Headers(),
          body: { kind: "form", entries: [["operation_id", `restore-${step.session}`], ["file", new File([data.slice()], "edits.lumedit")]] },
          signal: new AbortController().signal,
        });
        await settle();
        const actual = { status: response.status, response: normResponse(parse(response), sessions[step.session]), images: [],
          state: await state(sessions[step.session]) };
        const expected = { status: step.status, response: step.response, images: step.images, state: step.state };
        raw.push({ name: step.name, actual, expected });
        expect(decodedScopes(actual)).toEqual(decodedScopes(expected));
      });
      continue;
    }
    test(step.name, async () => {
      const session = sessions[step.session];
      const body = { ...step.body, session_id: session };
      if (body.base_selection_revision === "current") {
        const doc = parse(await request("GET", `/api/convert/selection/${session}`));
        Object.assign(body, { base_selection_revision: doc.selection_revision, content_revision: doc.content_revision });
      }
      const response = await request("POST", step.path, body);
      await settle();
      const payload = parse(response);
      const actual = {
        status: response.status, response: normResponse(payload, session),
        images: response.status === 200 ? await images(payload) : [],
        state: step.state !== null ? await state(session) : null,
      };
      const expected = { status: step.status, response: step.response, images: step.images, state: step.state };
      raw.push({ name: step.name, actual, expected });
      expect(decodedScopes(actual)).toEqual(decodedScopes(expected));
    });
  }

  test.skip("known differences: colour scopes have the same zlib bytes", () => {});

  test("known differences are exactly the zlib streams of empty colour scopes", () => {
    expect(raw).toHaveLength(cases.steps.length);
    for (const { name, actual, expected } of raw) {
      for (const [path, mine, theirs] of differences(actual, expected)) {
        expect(path.endsWith(".bits"), `${name}${path}`).toBe(true);
        const a = unzlibSync(Buffer.from(mine, "base64"));
        const b = unzlibSync(Buffer.from(theirs, "base64"));
        expect([...a], `${name}${path}`).toEqual([...b]);
        expect(a.every((byte) => byte === 0), `${name}${path}: only empty scopes differ`).toBe(true);
      }
    }
  });
});
