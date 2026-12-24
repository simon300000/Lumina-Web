// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/convert/puzzle-layout-preview and /api/convert/generate-puzzle (api/routers/converter/puzzle.py) and
// the puzzle piece task (_submit_puzzle_worker), compared with the original.
// Reference: tools/oracle/gen_converter_puzzle.py. Rules (fixed before the Web results were seen):
// * status codes and error details are equal; 422 validation bodies keep type, loc and msg;
// * responses are equal after `/api/files/<id>` → "<file>";
// * overlay PNGs: decoded mode, size and pixels (SHA-256) are equal; a repeated request returns the cached file
//   exactly when the original did;
// * piece-worker arguments are equal after normalisation (paths → aliases in order of appearance: image, LUT,
//   then the parameters in sorted key order; sets → sorted lists); `export_only_3mf_path` by its file name (the
//   Web passes a name). Files named in them: .npy dtype, shape and bytes; .png decoded mode, size and pixels;
//   .json the parsed value (numbers by value);
// * the downloaded 3MF of the real case: same TTL, lifecycle, public flag and session ownership; the filename is
//   "<stem>_puzzle.3mf" (the stem is a random temporary name on both sides); the same entries in the same order;
//   PNG entries by decoded pixels; every other entry as text after masking. Masked: UUIDs (→ <uuidN> in order of
//   first appearance), the Title and dates of a model and the `source_file` names in Metadata/model_settings.config
//   (random temporary names and the local time), and the ZIP entry date/time fields (not compared). Geometry is thus equal value by value.
// The materials of the `archive` cases do not exist, so the material selection is replaced on both sides there.
// The real cases run the whole piece export and the 3MF assembly on both sides with
// tests/fixtures/common/luts/rybw4.npy and the original native material selection.
// Known differences: none at present (the list below is checked by a separate test).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry, sessionStore, workerPool } from "../src/api/dependencies";
import { externalizePreviewCacheToArtifacts } from "../src/api/preview_cache_artifacts";
import * as selection from "../src/api/routers/converter/export_materials";
import type { NdArray } from "../src/core/ndarray";
import { CloisonneSolidError } from "../src/core/errors";
import { BrokenProcessPool } from "../src/engine/compute_client";
import { MemoryError, ValueError } from "../src/engine/errors";
import type { HttpResponse } from "../src/engine/http";
import { fileExists, getEngineId, openFileWriter, readFileBytes, writeFile } from "../src/engine/storage";
import { loadNpy } from "../src/lib/npy";
import { decodePng } from "../src/lib/pillow_cover_ops";
import { Image } from "../src/lib/pillow_image";
import { initImageCodec } from "../src/lib/pillow_open";
import { encodePng } from "../src/lib/pillow_png";
import { openZipFile } from "../src/lib/zip_file";
import { withoutWorkshopForm } from "./support/generation";
import { installMachineRegistry } from "./support/threemf_package";

type Json = any;
const cases = withoutWorkshopForm(JSON.parse(
  readFileSync(new URL("../../tests/fixtures/converter-puzzle/cases.json", import.meta.url), "utf8")));
const lutBytes = new Uint8Array(readFileSync(new URL(`../../tests/fixtures/${cases.inputs.lut}`, import.meta.url)));
const MISSING_SESSION = "00000000-0000-0000-0000-000000000000";
/** GRID of the generator: the parameters of cases without their own. */
const GRID = { target_height_mm: 24.0, sizing_mode: "grid", rows: 2, cols: 2 };

// ---------------------------------------------------------------- inputs

const TYPED: Record<string, (values: number[]) => ArrayBufferView> = {
  uint8: (v) => Uint8Array.from(v), bool: (v) => Uint8Array.from(v), int32: (v) => Int32Array.from(v),
};
const decode = (spec: Json): NdArray =>
  ({ dtype: spec.dtype, shape: spec.shape, data: TYPED[spec.dtype](spec.data) }) as NdArray;

async function savePng(name: string): Promise<string> {
  const array = decode(cases.inputs.arrays[name]);
  const [height, width] = array.shape as [number, number];
  return writeFile(encodePng(Image.fromArray({ data: array.data as Uint8Array, height, width, channels: 4 })), ".png");
}

/** A session as /preview leaves it (make_session in the generator). */
async function makeSession(session: Json = {}): Promise<string> {
  const sid = sessionStore.create();
  const imagePath = await savePng("preview_rgba");
  // The generator's temporary LUT name ends with the suffix that tells the 4-colour variant apart.
  const writer = await openFileWriter(`${getEngineId()}/${crypto.randomUUID()}${cases.inputs.lut_suffix}`);
  writer.write(lutBytes);
  await writer.close();
  const lutPath = writer.path;
  sessionStore.registerTempFile(sid, imagePath);
  sessionStore.registerTempFile(sid, lutPath);
  for (const [key, value] of Object.entries(cases.inputs.session)) sessionStore.put(sid, key, structuredClone(value));
  sessionStore.put(sid, "image_path", imagePath);
  sessionStore.put(sid, "lut_path", lutPath);
  const cacheMode = Object.hasOwn(session, "cache") ? session.cache : "artifact";
  if (cacheMode === "artifact") {
    const data: Record<string, unknown> = { ...structuredClone(cases.inputs.metadata), ...session.metadata };
    data.color_conf = structuredClone(cases.inputs.color_conf);
    const maskField = session.mask_field ?? "mask_solid";
    for (const name of session.fields ?? ["matched_rgb", "mask_solid", "preview_rgba"]) {
      const key = name === maskField ? "mask_solid" : name === "backing_bad" ? "backing_mask" : name;
      data[key] = decode(cases.inputs.arrays[name]);
    }
    for (const [key, name] of Object.entries(session.arrays ?? {})) data[key] = decode(cases.inputs.arrays[name as string]);
    const [ref, paths] = await externalizePreviewCacheToArtifacts(data);
    for (const path of paths) sessionStore.registerTempFile(sid, path);
    sessionStore.put(sid, "preview_cache", ref);
  } else if (cacheMode !== null) {
    sessionStore.put(sid, "preview_cache", cacheMode);
  }
  for (const [key, value] of Object.entries((session.extra ?? {}) as Json)) {
    let item: Json = structuredClone(value);
    if (item?.$array) {
      item = decode(cases.inputs.arrays[item.$array]);
    } else if (item?.$png) {
      item = await savePng(item.$png);
      sessionStore.registerTempFile(sid, item);
    }
    sessionStore.put(sid, key, item);
  }
  return sid;
}

// ---------------------------------------------------------------- fake pool

const sha256 = (data: Uint8Array | ArrayBufferView) =>
  createHash("sha256").update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");

function describePng(data: Uint8Array): Json {
  const image = decodePng(data);
  return [image.mode, image.width, image.height, sha256(image.data as Uint8Array)];
}

interface WorkerCall { args: unknown[]; files: Record<string, unknown> }
let workerCalls: WorkerCall[] = [];
let workerMode: Json = "real";

async function describeFiles(all: Record<string, unknown>): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = { ...all, "frame_crop.path": (all.frame_crop as Json)?.path };
  const files: Record<string, unknown> = {};
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (typeof value !== "string" || !(await fileExists(value).catch(() => false))) continue;
    const bytes = await readFileBytes(value);
    if (value.endsWith(".npy")) {
      const array = loadNpy(bytes);
      files[key] = { dtype: array.dtype, shape: array.shape, sha256: sha256(array.data as ArrayBufferView) };
    } else if (value.endsWith(".png")) {
      files[key] = { png: describePng(bytes) };
    } else if (value.endsWith(".json")) {
      files[key] = { json: JSON.parse(new TextDecoder().decode(bytes)) };
    }
  }
  return files;
}

function workerError(spec: Json): Error {
  if (spec.raise === "ValueError") return new ValueError(spec.message);
  if (spec.raise === "BrokenProcessPool") return new BrokenProcessPool();
  if (spec.raise === "CloisonneSolidError") return new CloisonneSolidError(spec.message);
  if (spec.raise === "MemoryError") return new MemoryError(spec.message);
  throw new Error(`unknown worker error ${spec.raise}`);
}

function fakePool() {
  const original = workerPool.submit.bind(workerPool);
  return vi.spyOn(workerPool, "submit").mockImplementation((async (name: string, payload: Json, options: Json) => {
    if (name !== "converter.puzzle_piece") throw new Error(`unexpected task ${name}`);
    const { image_path: imagePath, lut_path: lutPath, params } = payload;
    workerCalls.push({
      args: [imagePath, lutPath, params],
      files: { image: { png: describePng(await readFileBytes(imagePath)) }, ...(await describeFiles(params)) },
    });
    if (workerMode === "real") return (original as (...args: unknown[]) => unknown)(name, payload, options);
    if (workerMode === "none") return { threemf_path: null, glb_path: null, status_msg: "boom" };
    if (workerMode === "no_transform") {
      return { threemf_path: await writeFile(new TextEncoder().encode("PK"), ".3mf"), glb_path: null, status_msg: "ok" };
    }
    throw workerError(workerMode);
  }) as never);
}

// ---------------------------------------------------------------- requests and normalisation

async function request(path: string, json: unknown): Promise<HttpResponse> {
  return handleRequest({
    method: "POST", path, query: new URLSearchParams(), headers: new Headers({ "content-type": "application/json" }),
    body: { kind: "text", text: JSON.stringify(json) }, signal: new AbortController().signal,
  });
}
const parse = (response: HttpResponse): Json => JSON.parse(response.body as string);

class Aliases {
  private readonly names = new Map<string, string>();
  get(path: string): string {
    if (!this.names.has(path)) this.names.set(path, `<path${this.names.size}>`);
    return this.names.get(path)!;
  }
}

const isPath = (value: string) => value.startsWith(`${getEngineId()}/`) || value.startsWith("/");

function norm(value: unknown, aliases: Aliases, key: string | null = null): unknown {
  if (key === "export_only_3mf_path" && typeof value === "string") return { $name: value.split("/").at(-1) };
  if (typeof value === "string" && isPath(value)) return aliases.get(value);
  if (value instanceof Set) return { $set: [...value].map((v) => norm(v, aliases)).sort() };
  if (value instanceof Map) {
    return Object.fromEntries([...value.keys()].map(String).sort().map((k) => [k, norm(value.get(k), aliases, k)]));
  }
  if (Array.isArray(value)) return value.map((v) => norm(v, aliases));
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map((k) => [k, norm(object[k], aliases, k)]));
  }
  return value;
}

function normCall(call: WorkerCall): Json {
  const aliases = new Aliases();
  const [image, lut, params] = call.args;
  return { args: [norm(image, aliases), norm(lut, aliases), norm(params, aliases)], files: norm(call.files, aliases) };
}

function normResponse(body: Json): Json {
  const walk = (value: Json): Json => {
    if (typeof value === "string" && value.startsWith("/api/files/")) return "<file>";
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return walk(body);
}

function stripValidation(body: Json): Json {
  if (Array.isArray(body?.detail)) return { detail: body.detail.map((d: Json) => ({ type: d.type, loc: d.loc, msg: d.msg })) };
  return body;
}

const TITLE_RE = /(<metadata name="(?:Title|CreationDate|ModificationDate)">)[^<]*/g;
const SOURCE_RE = /(key="source_file" value=")[^"]*"/g;
const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

async function describePackage(data: Uint8Array): Promise<Json[]> {
  const uuids = new Map<string, string>();
  const archive = await openZipFile(new Blob([data as Uint8Array<ArrayBuffer>]));
  const entries: Json[] = [];
  for (const info of archive.entries) {
    const content = await archive.read(info.name);
    if (content[0] === 0x89 && content[1] === 0x50 && content[2] === 0x4e && content[3] === 0x47) {
      entries.push({ name: info.name, png: describePng(content) });
      continue;
    }
    const masked = new TextDecoder("utf-8", { fatal: true }).decode(content)
      .replace(TITLE_RE, "$1<masked>").replace(SOURCE_RE, "$1<source>\"");
    const text = masked.replace(UUID_RE, (found) => {
      const lower = found.toLowerCase();
      if (!uuids.has(lower)) uuids.set(lower, `<uuid${uuids.size}>`);
      return uuids.get(lower)!;
    });
    const length = [...text].length;
    entries.push({
      name: info.name, size: length, sha256: sha256(new TextEncoder().encode(text)), text: length <= 20000 ? text : null,
    });
  }
  return entries;
}

async function fileInfo(fileId: string, sid: string | null): Promise<Json> {
  const entry = (await fileRegistry.getEntry(fileId))!;
  const resolved = (await fileRegistry.resolve(fileId))!;
  const data = await readFileBytes(resolved.path);
  const info: Json = {
    filename: entry.filename, ttl_seconds: entry.ttl_seconds, lifecycle: entry.lifecycle, is_public: entry.is_public,
    same_session: entry.session_id === sid,
  };
  if (data[0] === 0x89 && data[1] === 0x50) {
    info.png = describePng(data);
  } else {
    info.filename = info.filename.replace(/^.*_puzzle\.3mf$/, "<stem>_puzzle.3mf");
    info.package = await describePackage(data);
  }
  return info;
}

async function call(path: string, body: unknown, sid: string | null): Promise<Json> {
  const response = await request(path, body);
  const result = parse(response);
  const record: Json = { status: response.status, response: normResponse(stripValidation(result)) };
  if (response.status === 200) {
    const url: string = result.overlay_url ?? result.download_url;
    record.file_id = url.split("/").at(-1);
    record.file = await fileInfo(record.file_id, sid);
  }
  return record;
}

async function runLayout(c: Json): Promise<Json> {
  let sid: string | null = null;
  let body: Json;
  if (c.body) {
    body = c.body;
  } else {
    sid = c.session === null ? MISSING_SESSION : await makeSession(c.session ?? {});
    body = { session_id: sid, params: c.params };
  }
  const record = await call("/api/convert/puzzle-layout-preview", body, sid);
  record.repeats = [];
  for (const params of c.repeat ?? []) {
    const again = await call("/api/convert/puzzle-layout-preview", { session_id: sid, params }, sid);
    again.same_file = again.file_id === record.file_id;
    delete again.file_id;
    record.repeats.push(again);
  }
  delete record.file_id;
  return record;
}

async function runGenerate(c: Json): Promise<Json> {
  workerCalls = [];
  workerMode = c.worker ?? "none";
  const sid = c.session === null ? MISSING_SESSION : await makeSession(c.session ?? {});
  const params = c.params ?? { ...GRID };
  const body = { session_id: sid, params: { ...params, params: params.params ?? cases.base_params } };
  const record = await call("/api/convert/generate-puzzle", body, c.session === null ? null : sid);
  delete record.file_id;
  record.worker_calls = workerCalls.map(normCall);
  return record;
}

beforeAll(async () => {
  startApp();
  installMachineRegistry();
  await initImageCodec();
  // The generator's pool runs two pieces at a time.
  (workerPool as { maxWorkers: number }).maxWorkers = 2;
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------- comparison

/** Cases whose strict test is skipped because the Web differs (none at present). */
const KNOWN_DIFFERENCES = new Set<string>();

const same = (actual: unknown, expected: unknown) => isDeepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
const LAYOUT_KEYS = ["status", "response", "file", "repeats"];
const GENERATE_KEYS = ["status", "response", "file", "worker_calls"];

function differences(actual: Json, expected: Json, keys: string[]): string[] {
  return keys.filter((key) => !same(actual[key] ?? null, expected[key] ?? null));
}

describe("compared with the original", () => {
  for (const c of cases.layout as Json[]) {
    const known = KNOWN_DIFFERENCES.has(`layout:${c.name}`);
    (known ? test.skip : test)(`${known ? "known differences: " : ""}layout-preview ${c.name}`, async () => {
      const actual = await runLayout(c);
      for (const key of LAYOUT_KEYS) expect(JSON.parse(JSON.stringify(actual[key] ?? null)), key).toEqual(c[key] ?? null);
    });
  }
  for (const c of cases.generate as Json[]) {
    const known = KNOWN_DIFFERENCES.has(`generate:${c.name}`);
    (known ? test.skip : test)(`${known ? "known differences: " : ""}generate-puzzle ${c.name}`, async () => {
      fakePool();
      if (c.name.startsWith("archive")) {
        vi.spyOn(selection, "requireMaterialSelection").mockResolvedValue({ ready: true, materials: [] } as never);
      }
      const actual = await runGenerate(c);
      for (const key of GENERATE_KEYS) {
        expect(JSON.parse(JSON.stringify(actual[key] ?? null)), key).toEqual(c[key] ?? null);
      }
    }, 120_000);
  }
});

test("the known differences are exactly the listed ones", async () => {
  const found = new Set<string>();
  for (const c of cases.layout as Json[]) {
    if (differences(await runLayout(c), c, LAYOUT_KEYS).length) found.add(`layout:${c.name}`);
  }
  for (const c of cases.generate as Json[]) {
    if (!KNOWN_DIFFERENCES.has(`generate:${c.name}`)) continue;
    fakePool();
    if (differences(await runGenerate(c), c, GENERATE_KEYS).length) found.add(`generate:${c.name}`);
    vi.restoreAllMocks();
  }
  expect([...found].sort()).toEqual([...KNOWN_DIFFERENCES].sort());
}, 120_000);
