// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/convert/generate (generate.py), /color-card, /export-materials and
// /project-export-materials, compared with the original.
// Reference: tools/oracle/gen_converter_generate.py (rules at its top, fixed before the Web results):
// * status codes and error details are equal; 422 validation bodies keep type, loc and msg;
// * responses are equal after normalisation (file URLs, timing values);
// * the worker receives the same arguments (paths → aliases in order of appearance: image, LUT, then the
//   parameters in sorted key order), and every .npy file and the override masks named in them hold the same
//   arrays (the masks file is an .npz here, a pickle in Python);
// * the registered download has the same filename, TTL, lifecycle, public flag and bytes and does not belong
//   to the session (a fake worker's default name is its temporary file name on both sides);
// * the material-selection recorders receive the same parameters and source context.
// Both sides use a fake worker and recorders for core/export_material_selection (threemf).
// Known differences: none at present (the list below is checked by a separate test).
// Node-only tests: a download that outlives its session, cancellation, worker failure cleanup, and a snapshot
// that changed while the worker ran.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry, sessionStore, workerPool } from "../src/api/dependencies";
import { advanceEditorContentRevision } from "../src/api/editor_commit";
import { externalizePreviewCacheToArtifacts } from "../src/api/preview_cache_artifacts";
import { packAppliedRegionMask } from "../src/api/selection_state";
import * as selection from "../src/core/export_material_selection";
import { CachedPreviewAnalysisError } from "../src/core/errors";
import type { NdArray } from "../src/core/ndarray";
import { TaskCancelled } from "../src/core/task_cancellation";
import { BrokenProcessPool } from "../src/engine/compute_client";
import { MemoryError, OSError, ValueError } from "../src/engine/errors";
import type { HttpResponse } from "../src/engine/http";
import { fileExists, getEngineId, readFileBytes, writeFile } from "../src/engine/storage";
import { loadNpy } from "../src/lib/npy";
import { loadRecipeOverrideMasks } from "../src/core/recipe_override_masks";
import { Image } from "../src/lib/pillow_image";
import { initImageCodec } from "../src/lib/pillow_open";
import { encodePng } from "../src/lib/pillow_png";
import { withoutWorkshopForm } from "./support/generation";

vi.mock("../src/core/export_material_selection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/export_material_selection")>()),
  requireExportMaterialSelection: vi.fn(),
  resolveExportMaterialSelection: vi.fn(),
}));

/** `fake_load_materials` of the generator. */
vi.mock("../src/core/material_lut_provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/material_lut_provider")>()),
  loadMaterials: async (names: readonly string[]) => {
    if (names.includes("gone")) throw new ValueError("no such material: gone");
    return names.map((name) => ({ directory_name: name, content_hash: `hash-${name}` }));
  },
}));

type Json = any;
const cases = withoutWorkshopForm(JSON.parse(
  readFileSync(new URL("../../tests/fixtures/converter-generate/cases.json", import.meta.url), "utf8")));
const MISSING_SESSION = "00000000-0000-0000-0000-000000000000";

// ---------------------------------------------------------------- inputs

const TYPED: Record<string, (values: number[]) => ArrayBufferView> = {
  uint8: (v) => Uint8Array.from(v), bool: (v) => Uint8Array.from(v), int16: (v) => Int16Array.from(v),
};
const decode = (spec: Json): NdArray =>
  ({ dtype: spec.dtype, shape: spec.shape, data: TYPED[spec.dtype](spec.data) }) as NdArray;

let png: Uint8Array;

/** A session as /preview leaves it (make_session in the generator). */
async function makeSession(session: Json = {}): Promise<string> {
  const sid = sessionStore.create();
  const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
  const imagePath = await writeFile(session.image_suffix === ".svg" ? svg : png, session.image_suffix ?? ".png");
  const lutPath = await writeFile(Uint8Array.from(cases.inputs.lut_bytes), ".npy");
  sessionStore.registerTempFile(sid, imagePath);
  sessionStore.registerTempFile(sid, lutPath);
  for (const [key, value] of Object.entries(cases.inputs.session)) sessionStore.put(sid, key, structuredClone(value));
  sessionStore.put(sid, "image_path", imagePath);
  sessionStore.put(sid, "lut_path", lutPath);
  const cacheMode = Object.hasOwn(session, "cache") ? session.cache : "artifact";
  if (cacheMode === "artifact") {
    const data: Record<string, unknown> = { ...structuredClone(cases.inputs.metadata), ...(session.cache_extra ?? {}) };
    for (const name of session.cache_fields ?? ["matched_rgb", "quantized_image", "mask_solid", "material_matrix"]) {
      data[name] = decode(cases.inputs.arrays[name]);
    }
    const [ref, paths] = await externalizePreviewCacheToArtifacts(data);
    for (const path of paths) sessionStore.registerTempFile(sid, path);
    sessionStore.put(sid, "preview_cache", ref);
  } else if (cacheMode !== null) {
    sessionStore.put(sid, "preview_cache", cacheMode);
  }
  for (const [key, value] of Object.entries(session.extra ?? {})) {
    if (key === "applied_masks") {
      const mask = decode(cases.inputs.region_mask);
      sessionStore.put(sid, "recipe_override_applied_masks",
        new Map((value as string[]).map((rid) => [rid, packAppliedRegionMask(mask)])));
    } else {
      sessionStore.put(sid, key, structuredClone(value));
    }
  }
  return sid;
}

// ---------------------------------------------------------------- fake worker and recorders

const sha256 = (view: ArrayBufferView) =>
  createHash("sha256").update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)).digest("hex");

interface WorkerCall { args: unknown[]; files: Record<string, unknown> }
let workerCalls: WorkerCall[] = [];
let workerMode: Json = "ok";
let lastThreemf: string | null = null;

async function describeFiles(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const files: Record<string, unknown> = {};
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (typeof value !== "string" || !(await fileExists(value).catch(() => false))) continue;
    if (value.endsWith(".npy")) {
      const array = loadNpy(await readFileBytes(value));
      files[key] = { dtype: array.dtype, shape: array.shape, sha256: sha256(array.data as ArrayBufferView) };
    } else if (key === "recipe_override_masks_path") {
      const masks = loadRecipeOverrideMasks(await readFileBytes(value));
      files[key] = Object.fromEntries([...masks].map(([regionId, mask]) =>
        [regionId, { shape: mask.shape, sha256: sha256(mask.data as ArrayBufferView) }]));
    }
  }
  return files;
}

function workerError(spec: Json): Error {
  if (spec.raise === "ValueError") return new ValueError(spec.message);
  if (spec.raise === "CachedPreviewAnalysisError") return new CachedPreviewAnalysisError(spec.message);
  if (spec.raise === "BrokenProcessPool") return new BrokenProcessPool();
  if (spec.raise === "MemoryError") return new MemoryError(spec.message);
  if (spec.raise === "OSError") return new OSError(5, "io");
  throw new Error(`unknown worker error ${spec.raise}`);
}

function fakePool() {
  return vi.spyOn(workerPool, "submit").mockImplementation((async (name: string, payload: Json) => {
    if (name !== "converter.model") throw new Error(`unexpected task ${name}`);
    const { image_path: imagePath, lut_path: lutPath, params } = payload;
    workerCalls.push({ args: [imagePath, lutPath, params], files: await describeFiles(params) });
    if (workerMode === "ok") {
      lastThreemf = await writeFile(cases.inputs.threemf_bytes, ".3mf");
      return { threemf_path: lastThreemf, glb_path: null, status_msg: "fake done" };
    }
    if (Array.isArray(workerMode) && workerMode[0] === "none") {
      return { threemf_path: null, glb_path: null, status_msg: workerMode[1] };
    }
    throw workerError(workerMode);
  }) as never);
}

const selectionCalls: Json[] = [];
const requireMock = vi.mocked(selection.requireExportMaterialSelection);
const resolveMock = vi.mocked(selection.resolveExportMaterialSelection);

// ---------------------------------------------------------------- requests and normalisation

async function request(
  method: string, path: string, init: { json?: unknown; form?: [string, string][]; signal?: AbortSignal } = {},
): Promise<HttpResponse> {
  const body = init.form ? { kind: "form" as const, entries: init.form }
    : init.json !== undefined ? { kind: "text" as const, text: JSON.stringify(init.json) } : null;
  const headers = new Headers(init.json !== undefined ? { "content-type": "application/json" } : {});
  return handleRequest({
    method, path, query: new URLSearchParams(), headers, body, signal: init.signal ?? new AbortController().signal,
  });
}
const json = (response: HttpResponse): Json => JSON.parse(response.body as string);

class Aliases {
  private readonly names = new Map<string, string>();
  get(path: string): string {
    if (!this.names.has(path)) this.names.set(path, `<path${this.names.size}>`);
    return this.names.get(path)!;
  }
}

const isPath = (value: string) => value.startsWith(`${getEngineId()}/`) || value.startsWith("/");

function norm(value: unknown, aliases: Aliases): unknown {
  if (value !== null && typeof value === "object" && "dtype" in value && "shape" in value && "data" in value) {
    const array = value as NdArray;
    return { $array: array.dtype, shape: array.shape, sha256: sha256(array.data as ArrayBufferView) };
  }
  if (typeof value === "string" && isPath(value)) return aliases.get(value);
  if (value instanceof Set) return { $set: [...value].map((v) => norm(v, aliases)).sort() };
  if (value instanceof Map) {
    return Object.fromEntries([...value.keys()].map(String).sort().map((k) => [k, norm(value.get(k), aliases)]));
  }
  if (Array.isArray(value)) return value.map((v) => norm(v, aliases));
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map((k) => [k, norm(object[k], aliases)]));
  }
  return value;
}

function normCall(call: WorkerCall): Json {
  const aliases = new Aliases();
  const [image, lut, params] = call.args;
  return { args: [norm(image, aliases), norm(lut, aliases), norm(params, aliases)], files: norm(call.files, aliases) };
}

function normResponse(body: Json): Json {
  const walk = (value: Json, key: string | null = null): Json => {
    if (key === "performance_timing" && value !== null && typeof value === "object") return { $keys: Object.keys(value).sort() };
    if (typeof value === "string" && value.startsWith("/api/files/")) return "<file>";
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
    return value;
  };
  return walk(body);
}

function stripValidation(body: Json): Json {
  if (Array.isArray(body?.detail)) {
    return { detail: body.detail.map((d: Json) => ({ type: d.type, loc: d.loc, msg: d.msg })) };
  }
  return body;
}

async function download(body: Json, sid: string | null): Promise<Json> {
  const fileId = (body.download_url as string).split("/").at(-1)!;
  const entry = (await fileRegistry.getEntry(fileId))!;
  const resolved = (await fileRegistry.resolve(fileId))!;
  return {
    filename: entry.filename, ttl_seconds: entry.ttl_seconds, lifecycle: entry.lifecycle, is_public: entry.is_public,
    purpose: entry.purpose, same_session: entry.session_id === sid,
    content: new TextDecoder().decode(await readFileBytes(resolved.path)), path: resolved.path,
  };
}

/** Run one generate case as the generator did. */
async function runGenerate(c: Json): Promise<Json> {
  workerCalls = [];
  selectionCalls.length = 0;
  workerMode = c.worker ?? "ok";
  let sid: string | null = null;
  let body: Json;
  if (c.body) {
    body = c.body;
  } else {
    sid = c.session === null ? MISSING_SESSION : await makeSession(c.session ?? {});
    body = { session_id: sid, params: { ...cases.base_params, ...(c.params ?? {}) } };
    if (c.preserve) body.preserve_upload_filename_for_3mf = true;
  }
  const response = await request("POST", "/api/convert/generate", { json: body });
  const result = json(response);
  return {
    status: response.status,
    response: normResponse(stripValidation(result)),
    worker_calls: workerCalls.map(normCall),
    selection_calls: selectionCalls.map((call) => norm(call, new Aliases())),
    download: response.status === 200 ? await download(result, sid) : null,
    sid,
  };
}

beforeAll(async () => {
  startApp();
  await initImageCodec();
  png = encodePng(Image.new("RGB", 2, 2, [10, 20, 30]));
});
afterEach(() => {
  vi.restoreAllMocks();
  requireMock.mockReset();
  resolveMock.mockReset();
});

function recordSelection() {
  requireMock.mockImplementation(async (params, options) => {
    selectionCalls.push({ fn: "require", params, source_context: options.sourceContext ?? null });
    return { ready: true };
  });
  resolveMock.mockImplementation(async (params, options) => {
    selectionCalls.push({ fn: "resolve", params, source_context: options.sourceContext ?? null });
    return { ready: true, fake: 1 };
  });
}

// ---------------------------------------------------------------- known differences

/** Cases whose strict test is skipped because the Web differs (none at present). */
const KNOWN_DIFFERENCES = new Set<string>();

const same = (actual: unknown, expected: unknown) => isDeepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);

/** The download as the generator recorded it; a fake worker's default file name is its own random name. */
function comparableDownload(actual: Json, c: Json): Json {
  if (actual === null) return null;
  const { path, ...rest } = actual;
  if (!c.preserve && rest.filename === path.split("/").at(-1)) rest.filename = c.download?.filename;
  return rest;
}

async function compareGenerate(c: Json): Promise<string[]> {
  fakePool();
  recordSelection();
  const actual = await runGenerate(c);
  const diffs: string[] = [];
  if (actual.status !== c.status) diffs.push("status");
  if (!same(actual.response, c.response)) diffs.push("response");
  if (!same(actual.worker_calls, c.worker_calls)) diffs.push("worker_calls");
  if (!same(actual.selection_calls, c.selection_calls)) diffs.push("selection_calls");
  if (!same(comparableDownload(actual.download, c), c.download)) diffs.push("download");
  return diffs;
}

describe("compared with the original", () => {
  for (const c of cases.generate as Json[]) {
    const known = KNOWN_DIFFERENCES.has(`generate:${c.name}`);
    (known ? test.skip : test)(`${known ? "known differences: " : ""}generate ${c.name}`, async () => {
      fakePool();
      recordSelection();
      const actual = await runGenerate(c);
      expect(actual.status).toBe(c.status);
      expect(actual.response).toEqual(c.response);
      expect(actual.worker_calls).toEqual(c.worker_calls);
      expect(actual.selection_calls).toEqual(c.selection_calls);
      expect(comparableDownload(actual.download, c)).toEqual(c.download);
    });
  }

  for (const c of cases.color_card as Json[]) {
    const known = KNOWN_DIFFERENCES.has(`color_card:${c.name}`);
    (known ? test.skip : test)(`${known ? "known differences: " : ""}color-card ${c.name}`, async () => {
      fakePool();
      workerCalls = [];
      workerMode = "ok";
      const sid = c.session === null ? MISSING_SESSION : await makeSession(c.session ?? {});
      const response = await request("POST", "/api/convert/color-card", { json: { session_id: sid, ...(c.body ?? {}) } });
      expect(response.status).toBe(c.status);
      expect(normResponse(stripValidation(json(response)))).toEqual(c.response);
      expect(workerCalls.map(normCall)).toEqual(c.worker_calls);
    });
  }

  for (const c of cases.export_materials as Json[]) {
    test(`export-materials ${c.name}`, async () => {
      recordSelection();
      selectionCalls.length = 0;
      let body: Json;
      if (c.name === "session_missing") {
        body = { session_id: MISSING_SESSION, params: cases.base_params };
      } else {
        body = { params: c.params };
        if (c.with_session) body.session_id = await makeSession();
      }
      const response = await request("POST", "/api/convert/export-materials", { json: body });
      expect(response.status).toBe(c.status);
      expect(stripValidation(json(response))).toEqual(c.response);
      expect(selectionCalls.map((call) => norm(call, new Aliases()))).toEqual(c.selection_calls);
    });
  }

  test("project-export-materials without project files", async () => {
    recordSelection();
    selectionCalls.length = 0;
    const response = await request("POST", "/api/convert/project-export-materials", {
      form: [["request_json", JSON.stringify({ params: cases.base_params })]],
    });
    const expected = cases.project_export_materials;
    expect(response.status).toBe(expected.status);
    expect(json(response)).toEqual(expected.response);
    expect(selectionCalls.map((call) => norm(call, new Aliases()))).toEqual(expected.selection_calls);
  });

  test("the known differences are exactly the listed ones", async () => {
    const differing: string[] = [];
    for (const c of cases.generate as Json[]) {
      if ((await compareGenerate(c)).length) differing.push(`generate:${c.name}`);
      vi.restoreAllMocks();
    }
    for (const c of cases.color_card as Json[]) {
      fakePool();
      const sid = c.session === null ? MISSING_SESSION : await makeSession(c.session ?? {});
      const response = await request("POST", "/api/convert/color-card", { json: { session_id: sid, ...(c.body ?? {}) } });
      if (response.status !== c.status) differing.push(`color_card:${c.name}`);
      vi.restoreAllMocks();
    }
    expect(differing.sort()).toEqual([...KNOWN_DIFFERENCES].sort());
  });
});

// ---------------------------------------------------------------- Node-only behaviour

/** An unexpected error of POST /generate (upstream e31d78c8: _internal_processing_error). */
const GENERATION_FAILED = {
  code: "internal_processing_error", stage: "export", recoverable: false,
  message: "Processing failed. Use the request ID to locate the error.",
};

describe("generate in the Web engine", () => {
  test("the download outlives its session", async () => {
    fakePool();
    recordSelection();
    workerMode = "ok";
    const sid = await makeSession();
    const response = await request("POST", "/api/convert/generate", { json: { session_id: sid, params: cases.base_params } });
    expect(response.status).toBe(200);
    const fileId = (json(response).download_url as string).split("/").at(-1)!;
    await sessionStore.close(sid);
    await fileRegistry.cleanupSession(sid);
    const resolved = await fileRegistry.resolve(fileId);
    expect(resolved).not.toBeNull();
    expect(new TextDecoder().decode(await readFileBytes(resolved!.path))).toBe(cases.inputs.threemf_bytes);
  });

  test("cancelling the request stops the task and registers nothing", async () => {
    recordSelection();
    const controller = new AbortController();
    let options: Json = null;
    vi.spyOn(workerPool, "submit").mockImplementation(((_name: string, _payload: Json, submitOptions: Json) => {
      options = submitOptions;
      return new Promise((_resolve, reject) => {
        submitOptions.signal.addEventListener("abort", () => reject(new TaskCancelled()), { once: true });
      });
    }) as never);
    const register = vi.spyOn(fileRegistry, "registerPath");
    const sid = await makeSession();
    const pending = request("POST", "/api/convert/generate", {
      json: { session_id: sid, params: cases.base_params }, signal: controller.signal,
    });
    await vi.waitFor(() => expect(options).not.toBeNull());
    controller.abort();
    const response = await pending;
    expect(response.status).toBe(500);
    expect(register).not.toHaveBeenCalled();
  });

  test("an edit that lands while the worker runs deletes the result", async () => {
    recordSelection();
    let written: string | null = null;
    let sid = "";
    vi.spyOn(workerPool, "submit").mockImplementation((async () => {
      written = await writeFile("x", ".3mf");
      advanceEditorContentRevision(sid, sessionStore, sessionStore.get(sid)!);
      return { threemf_path: written, glb_path: null, status_msg: "" };
    }) as never);
    sid = await makeSession();
    const response = await request("POST", "/api/convert/generate", { json: { session_id: sid, params: cases.base_params } });
    expect(response.status).toBe(409);
    expect(await fileExists(written!)).toBe(false);
  });

  test("the input files stay until the worker has finished, also when the session ends", async () => {
    recordSelection();
    let sid = "";
    const during: boolean[] = [];
    let inputs: string[] = [];
    vi.spyOn(workerPool, "submit").mockImplementation((async (_name: string, payload: Json) => {
      inputs = [payload.image_path, payload.lut_path, payload.params.matched_rgb_path].filter(Boolean);
      await sessionStore.close(sid);
      for (const path of inputs) during.push(await fileExists(path));
      return { threemf_path: await writeFile("x", ".3mf"), glb_path: null, status_msg: "" };
    }) as never);
    sid = await makeSession();
    await request("POST", "/api/convert/generate", { json: { session_id: sid, params: cases.base_params } });
    expect(inputs.length).toBeGreaterThanOrEqual(2);
    expect(during).toEqual(inputs.map(() => true));
    // The locks are released with the request.
    const held = (await navigator.locks.query()).held!.map((lock) => lock.name!);
    expect(held.filter((name) => inputs.some((path) => name.endsWith(path)))).toEqual([]);
  });

  test("a failed registration deletes the 3MF", async () => {
    recordSelection();
    fakePool();
    workerMode = "ok";
    vi.spyOn(fileRegistry, "registerPath").mockRejectedValueOnce(new ValueError("registry broken"));
    const sid = await makeSession();
    const response = await request("POST", "/api/convert/generate", { json: { session_id: sid, params: cases.base_params } });
    expect(response.status).toBe(500);
    expect(json(response).detail).toEqual(GENERATION_FAILED);
    expect(await fileExists(lastThreemf!)).toBe(false);
  });

  test("with the real material selection and worker, generation runs the model worker", async () => {
    const submit = vi.spyOn(workerPool, "submit");
    const actual = await vi.importActual<typeof import("../src/core/export_material_selection")>(
      "../src/core/export_material_selection");
    requireMock.mockImplementation(actual.requireExportMaterialSelection);
    const sid = await makeSession();
    const { setMachineRegistrySource } = await import("../src/core/machine_registry");
    // Nothing injects the machine registry in the engine yet: the selection fails first.
    let response = await request("POST", "/api/convert/generate", { json: { session_id: sid, params: cases.base_params } });
    expect([response.status, json(response).detail]).toEqual([422, {
      code: "core_validation_error", message: "Machine registry not found: registry.json", recoverable: true,
    }]);
    setMachineRegistrySource({
      registryJson: readFileSync(new URL("../../upstream/machine_registry/registry.json", import.meta.url), "utf8"),
      assetIndexJson: {},
    } as never);
    try {
      response = await request("POST", "/api/convert/generate", { json: { session_id: sid, params: cases.base_params } });
    } finally {
      setMachineRegistrySource(null);
    }
    // The session's image and LUT are stand-ins, so the real model worker fails like the original would.
    expect(submit.mock.calls.map(([name]) => name)).toContain("converter.model");
    expect([response.status, json(response).detail]).toEqual(
      [500, GENERATION_FAILED]);
  });
});
