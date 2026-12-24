// SPDX-License-Identifier: AGPL-3.0-only
// The converter preview routes (/api/convert/preview, layer-images, glb-status, gradient-groups,
// cleanup-session-files) and worker_generate_preview, compared with the original.
// Reference: tools/oracle/gen_converter_preview.py (rules at its top, fixed before the Web results):
// * status codes and error details are equal; 422 validation bodies keep type, loc and msg;
// * responses are equal after normalisation (session id, file URLs, timing values);
// * session fields are equal after normalisation (arrays → dtype/shape/SHA-256, temp paths → aliases in
//   order of appearance, random revisions/tokens/times → placeholders);
// * layer images are equal as decoded RGBA pixels;
// * the worker receives the same arguments.
// Both sides replace generate_preview_cached with the same fixed cache, and generate_segmented_glb fails
// with NotImplementedError.
// Known differences (listed below; their strict tests are skipped, a separate test checks the list):
// no cache pickle is written (the manifest carries the metadata), so one temp file fewer and
// cleanup-session-files cleans one file fewer.
// Node-only tests: failure rollback, cancellation during the task and during publication, and a GLB
// result that arrives after the session was closed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry, sessionStore, workerPool } from "../src/api/dependencies";
import { buildPreviewResponsePalette } from "../src/api/preview_response_payload";
import { RECENT_MESH, waitForGlbJobs } from "../src/api/routers/converter/async_glb";
import { PREVIEW_WORKER_ARGS } from "../src/api/workers/converter_workers";
import * as converter from "../src/core/converter";
import { TaskCancelled } from "../src/core/task_cancellation";
import { OSError } from "../src/engine/errors";
import type { HttpResponse } from "../src/engine/http";
import { fileExists, getEngineId, readFileBytes } from "../src/engine/storage";
import { Image } from "../src/lib/pillow_image";
import { initImageCodec, openImageAsync } from "../src/lib/pillow_open";
import { encodePng } from "../src/lib/pillow_png";

// As tools/oracle/gen_converter_preview.py:141-145 (fake_generate_segmented_glb): the segmented GLB raises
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
const cases = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/converter-preview/cases.json", import.meta.url), "utf8"));

// ---------------------------------------------------------------- the fixed pipeline result

const TYPED: Record<string, (values: number[]) => ArrayBufferView> = {
  uint8: (v) => Uint8Array.from(v), bool: (v) => Uint8Array.from(v), int16: (v) => Int16Array.from(v),
};

function fixedPreview(): [unknown, Record<string, unknown>, string] {
  const arrays: Record<string, { dtype: string; shape: number[]; data: ArrayBufferView }> = {};
  for (const [name, spec] of Object.entries(cases.inputs.arrays as Record<string, Json>)) {
    arrays[name] = { dtype: spec.dtype, shape: spec.shape, data: TYPED[spec.dtype](spec.data) };
  }
  // The pipeline keeps 2-D images as ImageArray (P04); the material matrix is a NumPy-style array.
  const image = (name: string) => {
    const { shape, data } = arrays[name];
    return { data, height: shape[0], width: shape[1], channels: shape[2] ?? 1 };
  };
  const metadata = structuredClone(cases.inputs.metadata);
  metadata.color_conf.preview = new Map(metadata.color_conf.preview.$int_keys);
  const cache = {
    ...metadata,
    // The order of the generator: it decides which file each field gets.
    matched_rgb: image("matched_rgb"),
    quantized_image: image("quantized_image"),
    mask_solid: image("mask_solid"),
    material_matrix: arrays.material_matrix,
    preview_rgba: image("preview_rgba"),
    height_identity_rgb: image("height_identity_rgb"),
  };
  return [arrays.display_image, cache, cases.inputs.status_msg];
}

// ---------------------------------------------------------------- requests and normalisation

let png: Uint8Array;

async function request(
  method: string, path: string, init: { entries?: [string, string | File][]; json?: unknown; signal?: AbortSignal } = {},
): Promise<HttpResponse> {
  const body = init.entries ? { kind: "form" as const, entries: init.entries }
    : init.json !== undefined ? { kind: "text" as const, text: JSON.stringify(init.json) } : null;
  const headers = new Headers(init.json !== undefined ? { "content-type": "application/json" } : {});
  return handleRequest({
    method, path, query: new URLSearchParams(), headers, body, signal: init.signal ?? new AbortController().signal,
  });
}
const json = (response: HttpResponse): Json => JSON.parse(response.body as string);

/** The form and files of a case; the file contents are those of the generator. */
function previewEntries(
  form: Record<string, string>, files: Record<string, [string, string]> | null, caseName = "",
): [string, string | File][] {
  const entries: [string, string | File][] = Object.entries(form);
  const content = (field: string): Uint8Array =>
    caseName === "unreadable_png" ? new TextEncoder().encode("not a png")
      : caseName === "unsupported_extension" ? new TextEncoder().encode("hello")
      : field === "project_lut" || field === "project_editor" ? new TextEncoder().encode("x")
      : png;
  for (const [field, [name, type]] of Object.entries(files ?? { image: ["a.png", "image/png"] })) {
    entries.push([field, new File([content(field).slice()], name, { type })]);
  }
  return entries;
}

const RANDOM_KEYS = new Set(["preview_cache_revision", "glb_job_token", "request_id"]);
const TIME_KEYS = new Set(["glb_started_at", "glb_completed_at"]);

class Aliases {
  private readonly names = new Map<string, string>();
  get(path: string): string {
    if (!this.names.has(path)) this.names.set(path, `<path${this.names.size}>`);
    return this.names.get(path)!;
  }
}

const isTempPath = (value: string) => value.startsWith(`${getEngineId()}/`);
const sha256 = (view: ArrayBufferView) =>
  createHash("sha256").update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)).digest("hex");

function norm(value: unknown, aliases: Aliases, key: string | null = null): unknown {
  if (value !== null && typeof value === "object" && "dtype" in value && "shape" in value && "data" in value) {
    const array = value as { dtype: string; shape: number[]; data: ArrayBufferView };
    return { $array: array.dtype, shape: array.shape, sha256: sha256(array.data) };
  }
  if (key !== null && RANDOM_KEYS.has(key) && typeof value === "string") return "<random>";
  if (key !== null && TIME_KEYS.has(key) && typeof value === "number") return "<time>";
  if (typeof value === "string" && isTempPath(value)) return aliases.get(value);
  if (typeof value === "string" && value.startsWith("/api/files/")) return "<file>";
  if (value instanceof Set) return { $set: [...value].map((v) => norm(v, aliases)).sort() };
  if (value instanceof Map) {
    if ([...value.keys()].some((k) => typeof k !== "string")) {
      return { $int_keys: [...value].map(([k, v]) => [k, norm(v, aliases)]) };
    }
    return Object.fromEntries([...value].map(([k, v]) => [k, norm(v, aliases, k)]));
  }
  if (Array.isArray(value)) return value.map((v) => norm(v, aliases));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, norm(v, aliases, k)]));
  }
  return value;
}

function normResponse(body: Json, sessionId: string | null): Json {
  const walk = (value: Json, key: string | null = null): Json => {
    if (key === "performance_timing" && value !== null && typeof value === "object") return { $keys: Object.keys(value).sort() };
    if ((key === "job_token" || key === "request_id") && typeof value === "string") return "<random>";
    if (typeof value === "string") {
      if (sessionId && value === sessionId) return "<session>";
      return value.startsWith("/api/files/") ? "<file>" : value;
    }
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
    }
    return value;
  };
  return walk(body);
}

async function decodedLayers(body: Json): Promise<Json[]> {
  const out: Json[] = [];
  for (const layer of body.layers ?? []) {
    const entry = (await fileRegistry.resolve(layer.url.split("/").at(-1)))!;
    const image = await openImageAsync(await readFileBytes(entry.path));
    const rgba = image.convert("RGBA").toArray();
    out.push({
      layer_index: layer.layer_index, name: layer.name, mode: image.mode, size: [image.width, image.height],
      rgba_sha256: sha256(rgba.data), filename: entry.filename,
    });
  }
  return out;
}

const mocked = vi.mocked(converter.generatePreviewCached);

beforeAll(async () => {
  startApp();
  await initImageCodec();
  png = encodePng(Image.new("RGB", 2, 2, [10, 20, 30]));
});
afterEach(async () => {
  await waitForGlbJobs();
  vi.restoreAllMocks();
  mocked.mockReset();
});

// ---------------------------------------------------------------- known differences

const KNOWN_SESSION_DIFFERENCES: string[] = [];
const KNOWN_EXTRA_SESSION_FIELDS: string[] = [];
/** The cache pickle of the original worker. */
const KNOWN_MISSING_TEMP_FILES = 1;

describe("compared with the original", () => {
  test("preview request errors", async () => {
    for (const item of cases.preview_errors) {
      const entries = previewEntries(item.form, item.files, item.name);
      const response = await request("POST", "/api/convert/preview", { entries });
      expect([response.status, json(response)], item.name).toEqual([item.status, item.body]);
    }
    expect(mocked).not.toHaveBeenCalled();
  });

  async function runPreview() {
    mocked.mockImplementation(async () => fixedPreview() as never);
    const submit = vi.spyOn(workerPool, "submit");
    const expected = cases.preview_ok;
    const response = await request("POST", "/api/convert/preview", {
      entries: previewEntries(expected.form, null),
    });
    const body = json(response);
    await waitForGlbJobs();
    const call = submit.mock.calls.find(([name]) => name === "converter.preview")!;
    const payload = call[1] as Record<string, unknown>;
    return { response, body, payload, expected };
  }

  test("a full preview: response, worker arguments, session and glb-status", async () => {
    const { response, body, payload, expected } = await runPreview();
    expect(response.status).toBe(expected.status);
    const sessionId = body.session_id as string;
    expect(normResponse(body, sessionId)).toEqual(expected.response);
    const aliases = new Aliases();
    expect(norm(PREVIEW_WORKER_ARGS.map((name) => payload[name]), aliases)).toEqual(expected.worker_args);
    const session = sessionStore.get(sessionId)!;
    const actual: Record<string, unknown> = {};
    for (const key of Object.keys(session).sort()) actual[key] = norm(session[key], aliases, key);
    const wanted = { ...expected.session };
    for (const key of KNOWN_SESSION_DIFFERENCES) delete wanted[key];
    for (const key of KNOWN_EXTRA_SESSION_FIELDS) delete actual[key];
    expect(actual).toEqual(wanted);
    const temps = sessionStore.getTempFilePaths(sessionId).map((p) => aliases.get(p));
    expect(temps).toEqual(expected.temp_files.slice(0, expected.temp_files.length - KNOWN_MISSING_TEMP_FILES));
    const glb = await request("GET", `/api/convert/glb-status/${sessionId}`);
    expect({ status: glb.status, body: normResponse(json(glb), sessionId) }).toEqual(expected.glb_status);

    const layers = await request("GET", `/api/convert/layer-images/${sessionId}`);
    const first = json(layers);
    expect(layers.status).toBe(cases.layer_images_preview.status);
    expect(normResponse(first, sessionId)).toEqual(cases.layer_images_preview.response);
    expect(await decodedLayers(first)).toEqual(cases.layer_images_preview.decoded);
    const again = json(await request("GET", `/api/convert/layer-images/${sessionId}`));
    expect(normResponse(again, sessionId)).toEqual(cases.layer_images_preview.again);
    expect(await decodedLayers(again)).toEqual(cases.layer_images_preview.again_decoded);

    const cleanup = await request("POST", "/api/convert/cleanup-session-files", {
      json: { session_id: sessionId, keep_file_ids: [] },
    });
    expect(cleanup.status).toBe(cases.cleanup.status);
    expect(json(cleanup).cleaned).toBe(cases.cleanup.response.cleaned - KNOWN_MISSING_TEMP_FILES);
    expect(sessionStore.getTempFilePaths(sessionId).map((p) => aliases.get(p))).toEqual(cases.cleanup.remaining);
    await sessionStore.close(sessionId);
  });

  test("a preview with an independent backing and an inner outline", async () => {
    const expected = cases.preview_independent_backing;
    mocked.mockImplementation(async () => fixedPreview() as never);
    const submit = vi.spyOn(workerPool, "submit");
    const response = await request("POST", "/api/convert/preview", { entries: previewEntries(expected.form, null) });
    expect(response.status).toBe(expected.status);
    const payload = submit.mock.calls.find(([name]) => name === "converter.preview")![1] as Record<string, unknown>;
    expect(norm(PREVIEW_WORKER_ARGS.map((name) => payload[name]), new Aliases())).toEqual(expected.worker_args);
    const sessionId = json(response).session_id as string;
    const session = sessionStore.get(sessionId)!;
    for (const [key, value] of Object.entries(expected.session)) expect(session[key], key).toEqual(value);
    await waitForGlbJobs();
    await sessionStore.close(sessionId);
  });

  test("a workshop form is refused before the preview starts", async () => {
    const response = await request("POST", "/api/convert/preview", {
      entries: previewEntries({ ...cases.preview_ok.form, workshop_form_plan: '{"schema_version":1}' }, null),
    });
    expect(response.status).toBe(422);
    expect(json(response).detail.code).toBe("workshop_form_unsupported");
    expect(mocked).not.toHaveBeenCalled();
  });

  test.skip("known differences: temp files and cleanup count are identical", () => {});

  test("known differences are exactly the listed ones", async () => {
    const { body, expected } = await runPreview();
    const sessionId = body.session_id as string;
    await waitForGlbJobs();
    const session = sessionStore.get(sessionId)!;
    const missing = Object.keys(expected.session).filter((key) => !(key in session)).sort();
    const extra = Object.keys(session).filter((key) => !(key in expected.session));
    expect({ missing, extra }).toEqual({ missing: KNOWN_SESSION_DIFFERENCES, extra: KNOWN_EXTRA_SESSION_FIELDS });
    expect(expected.temp_files.length - sessionStore.getTempFilePaths(sessionId).length).toBe(KNOWN_MISSING_TEMP_FILES);
    const groups = json(await request("GET", `/api/convert/gradient-groups/${sessionId}`));
    expect(normResponse(groups, sessionId)).toEqual(cases.gradient_groups_preview.response);
    await sessionStore.close(sessionId);
  });

  test("glb-status, layer-images and gradient-groups on hand-made sessions", async () => {
    const small = cases.small;
    const missing = "00000000-0000-0000-0000-000000000000";
    const sid = sessionStore.create();
    const get = (path: string) => request("GET", path);
    expect(normResponse(json(await get(`/api/convert/glb-status/${sid}`)), sid)).toEqual(small.glb_status_no_cache);
    for (const item of small.glb_status_unavailable) {
      sessionStore.put(sid, "preview_cache", { glb_job_token: "token", ...item.cache });
      const answer = await get(`/api/convert/glb-status/${sid}`);
      expect([answer.status, normResponse(json(answer), sid)]).toEqual([item.status, item.body]);
    }
    sessionStore.put(sid, "preview_cache", null);
    let r = await get(`/api/convert/glb-status/${missing}`);
    expect([r.status, json(r)]).toEqual([small.glb_status_missing.status, small.glb_status_missing.body]);
    r = await get(`/api/convert/layer-images/${sid}`);
    expect([r.status, json(r)]).toEqual([small.layer_images_no_cache.status, small.layer_images_no_cache.body]);
    sessionStore.put(sid, "preview_cache", [1, 2]);
    r = await get(`/api/convert/layer-images/${sid}`);
    expect([r.status, json(r)]).toEqual([small.layer_images_not_dict.status, small.layer_images_not_dict.body]);
    sessionStore.put(sid, "preview_cache", { target_w: 4 });
    r = await get(`/api/convert/layer-images/${sid}`);
    expect([r.status, json(r)]).toEqual([small.layer_images_no_color_conf.status, small.layer_images_no_color_conf.body]);
    const [, cache] = fixedPreview() as unknown as [unknown, Record<string, any>];
    const ndMask = { dtype: "bool", shape: [3, 4], data: cache.mask_solid.data };
    sessionStore.put(sid, "preview_cache", { color_conf: cache.color_conf, mask_solid: ndMask });
    r = await get(`/api/convert/layer-images/${sid}`);
    expect(r.status).toBe(small.layer_images_no_matrix.status);
    sessionStore.put(sid, "preview_cache", {
      color_conf: cache.color_conf, mask_solid: ndMask, material_matrix: cache.material_matrix,
      preview_colors: new Map<string | number, number[]>([["White", [1, 2, 3, 255]], [2, [4, 5, 6, 255]]]),
      slot_names: ["White", "Red", "Blue", "Extra"],
    });
    r = await get(`/api/convert/layer-images/${sid}`);
    expect(r.status).toBe(small.layer_images_memory.status);
    expect(normResponse(json(r), sid)).toEqual(small.layer_images_memory.response);
    expect(await decodedLayers(json(r))).toEqual(small.layer_images_memory.decoded);
    r = await get(`/api/convert/layer-images/${missing}`);
    expect([r.status, json(r)]).toEqual([small.layer_images_missing.status, small.layer_images_missing.body]);
    sessionStore.put(sid, "preview_cache", null);
    expect(normResponse(json(await get(`/api/convert/gradient-groups/${sid}`)), sid)).toEqual(small.gradient_groups_none.response);
    await sessionStore.close(sid);
  });

  test("build_preview_response_palette", () => {
    const { input } = cases.palette;
    const array = (values: number[], shape: number[], dtype: string) => ({ dtype, shape, data: Uint8Array.from(values) });
    const cache = {
      matched_rgb: array(input.matched_rgb, input.shape, "uint8"),
      quantized_image: array(input.quantized_image, input.shape, "uint8"),
      mask_solid: array(input.mask_solid, input.shape.slice(0, 2), "bool"),
      color_palette: input.color_palette,
    };
    expect(buildPreviewResponsePalette(cache)).toEqual(cases.palette.output);
    expect(buildPreviewResponsePalette({ ...cache, quantized_image: null })).toEqual(cases.palette.without_quantized);
    const id = cases.palette_identity;
    const base = {
      matched_rgb: array(id.matched_rgb, id.shape, "uint8"), mask_solid: array(id.mask_solid, id.shape.slice(0, 2), "bool"),
      color_palette: id.color_palette,
    };
    const build = (values: number[], shape: number[]) =>
      buildPreviewResponsePalette({ ...base, height_identity_rgb: array(values, shape, "uint8") });
    expect(build(id.height_identity_rgb, id.shape)).toEqual(id.output);
    expect(build(id.matched_rgb, id.shape)).toEqual(id.same);
    expect(build(id.height_identity_rgb.slice(0, 9), [1, 3, 3])).toEqual(id.other_shape);
  });
});

describe("sessions, cancellation and late results", () => {
  const form = { ...cases.preview_ok.form };

  async function tempFilesOf(paths: string[]): Promise<boolean[]> {
    return Promise.all(paths.map((path) => fileExists(path)));
  }

  test("a failure while publishing closes the session and deletes every file", async () => {
    mocked.mockImplementation(async () => fixedPreview() as never);
    const create = vi.spyOn(sessionStore, "create");
    const submit = vi.spyOn(workerPool, "submit");
    vi.spyOn(fileRegistry, "registerPath").mockRejectedValueOnce(new OSError("disk full"));
    const response = await request("POST", "/api/convert/preview", { entries: previewEntries(form, null) });
    expect(response.status).toBe(500);
    const sessionId = create.mock.results[0].value as string;
    expect(sessionStore.exists(sessionId)).toBe(false);
    const result = await submit.mock.results.find((r, i) => submit.mock.calls[i][0] === "converter.preview")!.value;
    const paths = [result.preview_png_path, result.raw_preview_png_path,
      ...Object.values(result.cache_artifact_ref.fields).map((f: any) => f.path)];
    const image = (submit.mock.calls.find(([name]) => name === "converter.preview")![1] as { image_path: string }).image_path;
    expect(await tempFilesOf([image, ...paths])).toEqual(new Array(paths.length + 1).fill(false));
  });

  test("cancelling during the compute task deletes the upload and creates no session", async () => {
    // A pipeline that stops at its next checkpoint after the cancellation. (Inline tasks share one
    // cancellation variable with other inline tasks of earlier tests, so the checkpoint reads the signal.)
    const controller = new AbortController();
    let released = false;
    mocked.mockImplementation(async () => {
      while (!released) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (controller.signal.aborted) throw new TaskCancelled();
      }
      return fixedPreview() as never;
    });
    const create = vi.spyOn(sessionStore, "create");
    const submit = vi.spyOn(workerPool, "submit");
    const pending = request("POST", "/api/convert/preview", { entries: previewEntries(form, null), signal: controller.signal });
    await vi.waitFor(() => expect(mocked).toHaveBeenCalled());
    controller.abort();
    const response = await pending;
    expect(response.status).toBe(500);
    expect(create).not.toHaveBeenCalled();
    const image = (submit.mock.calls[0][1] as { image_path: string }).image_path;
    expect(await fileExists(image)).toBe(false);
    released = true;
  });

  test("cancelling during publication waits for it and then rolls the session back", async () => {
    mocked.mockImplementation(async () => fixedPreview() as never);
    const create = vi.spyOn(sessionStore, "create");
    const controller = new AbortController();
    const original = fileRegistry.registerPath.bind(fileRegistry);
    vi.spyOn(fileRegistry, "registerPath").mockImplementation(async (...args) => {
      controller.abort();
      return original(...args);
    });
    const response = await request("POST", "/api/convert/preview", { entries: previewEntries(form, null), signal: controller.signal });
    expect(response.status).toBe(500);
    const sessionId = create.mock.results[0].value as string;
    expect(sessionStore.exists(sessionId)).toBe(false);
    expect((await fileRegistry.getSessionEntries(sessionId)).size).toBe(0);
  });

  test("a GLB result that arrives after the session closed is discarded", async () => {
    mocked.mockImplementation(async () => fixedPreview() as never);
    let finish!: (value: unknown) => void;
    let outputPath = "";
    const realSubmit = workerPool.submit.bind(workerPool);
    vi.spyOn(workerPool, "submit").mockImplementation(((name: string, payload: any, options: any) => {
      if (name !== "converter.preview_glb") return (realSubmit as (...args: unknown[]) => Promise<unknown>)(name, payload, options);
      outputPath = payload.outputPath;
      return new Promise((resolve) => {
        finish = resolve;
      });
    }) as never);
    const response = await request("POST", "/api/convert/preview", { entries: previewEntries(form, null) });
    const sessionId = json(response).session_id as string;
    await vi.waitFor(() => expect(outputPath).not.toBe(""));
    await sessionStore.close(sessionId);
    const { writeFile } = await import("../src/engine/storage");
    const written = await writeFile(new Uint8Array([1, 2, 3]), ".glb");
    finish({ path: written, renderer: "segmented", fallback_reason: null, has_color_contours: false,
      segmented_glb_timings: null, reused: false, key: "k" });
    await waitForGlbJobs();
    expect(await fileExists(written)).toBe(false);
    const entries = [...(await fileRegistry.getSessionEntries(sessionId)).values()];
    expect(entries.map((entry) => entry.path)).not.toContain(written);
    await RECENT_MESH.clear();
  });
});
