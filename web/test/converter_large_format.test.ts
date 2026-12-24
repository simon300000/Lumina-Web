// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/convert/generate-large-format (api/routers/converter/generate.py), the tile planning of
// core/vector_large_format.py and the large-format workers (worker_generate_large_format_svg_native,
// worker_generate_model on raster tiles), compared with the original.
// Reference: tools/oracle/gen_converter_large_format.py. Rules (fixed before the Web results were seen):
// * status codes and error details are equal; 422 validation bodies keep type, loc and msg;
// * responses are equal after `/api/files/<id>` → "<file>";
// * worker arguments are equal after normalisation (paths → aliases in order of appearance: image, LUT, then
//   the parameters in sorted key order; sets → sorted lists). Files named in them: .npy dtype, shape and bytes;
//   .png decoded mode, size and pixels; .svg the bytes;
// * the download: same TTL, lifecycle and public flag; the filename is a mkstemp name on both sides
//   ("tmp" + 8 random characters + ".zip" → "<mkstemp>.zip"); the same ZIP entries in the same order; each entry
//   is a 3MF package with the same entries in the same order, PNG entries by decoded pixels, every other entry as
//   text after masking. Masked: the `source_file` names in Metadata/model_settings.config (random temporary names
//   and the local time on both sides; slicers only show them), the Title (that name again) and dates of a model, UUIDs (→ <uuidN> in order of first appearance in each package), the ZIP
//   date/time fields (not compared) and the download filename above. Geometry is thus equal value by value;
// * planning functions (axis counts, grid shapes, tile specs, axis boundaries, basename normalisation): values
//   equal; errors by type and message. No numeric tolerance anywhere.
// The real cases run the whole tile export on both sides with tests/fixtures/common/luts/rybw4.npy.
// Known differences: listed in KNOWN_DIFFERENCES below (checked by a separate test).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry, sessionStore, workerPool } from "../src/api/dependencies";
import { externalizePreviewCacheToArtifacts } from "../src/api/preview_cache_artifacts";
import { cacheAxisBoundaries, rasterTileAxis } from "../src/api/routers/converter/large_format";
import { CachedPreviewAnalysisError } from "../src/core/errors";
import type { NdArray } from "../src/core/ndarray";
import {
  buildTileSpecs, formatLargeFormatTileLabel, normalizeLargeFormatSourceBasename, resolveLargeFormatAxisCount,
  resolveLargeFormatGridShape,
} from "../src/core/vector_large_format";
import { BrokenProcessPool } from "../src/engine/compute_client";
import { ValueError } from "../src/engine/errors";
import { HTTPException, type HttpResponse } from "../src/engine/http";
import { fileExists, getEngineId, openFileWriter, readFileBytes, writeFile } from "../src/engine/storage";
import { loadNpy } from "../src/lib/npy";
import { decodePng } from "../src/lib/pillow_cover_ops";
import { Image } from "../src/lib/pillow_image";
import { initImageCodec } from "../src/lib/pillow_open";
import { encodePng } from "../src/lib/pillow_png";
import { ZipFileWriter, openZipFile } from "../src/lib/zip_file";
import { withoutWorkshopForm } from "./support/generation";
import { installMachineRegistry } from "./support/threemf_package";

type Json = any;
const cases = withoutWorkshopForm(JSON.parse(
  readFileSync(new URL("../../tests/fixtures/converter-large-format/cases.json", import.meta.url), "utf8")));
const lutBytes = new Uint8Array(readFileSync(new URL(`../../tests/fixtures/${cases.inputs.lut}`, import.meta.url)));
const tiny3mf = Uint8Array.from(atob(cases.inputs.tiny_3mf), (c) => c.charCodeAt(0));
const MISSING_SESSION = "00000000-0000-0000-0000-000000000000";

// ---------------------------------------------------------------- inputs

const TYPED: Record<string, (values: number[]) => ArrayBufferView> = {
  uint8: (v) => Uint8Array.from(v), bool: (v) => Uint8Array.from(v), int32: (v) => Int32Array.from(v),
};
const decode = (spec: Json): NdArray =>
  ({ dtype: spec.dtype, shape: spec.shape, data: TYPED[spec.dtype](spec.data) }) as NdArray;

/** A session as /preview leaves it (make_session in the generator). */
async function makeSession(session: Json = {}): Promise<string> {
  const sid = sessionStore.create();
  const source = session.source ?? "png";
  let imagePath: string;
  if (source === "png") {
    const rgba = decode(cases.inputs.arrays.image_rgba);
    const [height, width] = rgba.shape;
    imagePath = await writeFile(
      encodePng(Image.fromArray({ data: rgba.data as Uint8Array, height, width, channels: 4 })), ".png");
  } else {
    imagePath = await writeFile(new TextEncoder().encode(cases.inputs.svgs[source]), ".svg");
  }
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
    const data: Record<string, unknown> = { ...structuredClone(cases.inputs.metadata) };
    data.color_conf = structuredClone(cases.inputs.color_conf);
    for (const name of session.fields ?? ["matched_rgb", "mask_solid"]) data[name] = decode(cases.inputs.arrays[name]);
    const [ref, paths] = await externalizePreviewCacheToArtifacts(data);
    for (const path of paths) sessionStore.registerTempFile(sid, path);
    sessionStore.put(sid, "preview_cache", ref);
  } else if (cacheMode !== null) {
    sessionStore.put(sid, "preview_cache", structuredClone(cacheMode));
  }
  for (const [key, value] of Object.entries(session.extra ?? {})) {
    let item = value as Json;
    if (item !== null && typeof item === "object" && "$array" in item) {
      item = decode(cases.inputs.arrays[item.$array]);
    } else if (item !== null && typeof item === "object" && "$png" in item) {
      const array = decode(cases.inputs.arrays[item.$png]);
      const [height, width] = array.shape as [number, number];
      item = await writeFile(
        encodePng(Image.fromArray({ data: array.data as Uint8Array, height, width, channels: 4 })), ".png");
      sessionStore.registerTempFile(sid, item);
    }
    sessionStore.put(sid, key, structuredClone(item));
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

async function describeFile(path: string): Promise<Json> {
  const bytes = await readFileBytes(path);
  if (path.endsWith(".npy")) {
    const array = loadNpy(bytes);
    return { dtype: array.dtype, shape: array.shape, sha256: sha256(array.data as ArrayBufferView) };
  }
  if (path.endsWith(".png")) return { png: describePng(bytes) };
  if (path.endsWith(".svg")) return { svg: sha256(bytes) };
  return null;
}

async function describeFiles(all: Record<string, unknown>): Promise<Record<string, unknown>> {
  const crop = (all.frame_crop ?? {}) as Record<string, unknown>;
  const params: Record<string, unknown> = {
    ...all, "frame_crop.path": crop.path, "frame_crop.holes_path": crop.holes_path,
  };
  const files: Record<string, unknown> = {};
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (typeof value !== "string" || !(await fileExists(value).catch(() => false))) continue;
    const described = await describeFile(value);
    if (described !== null) files[key] = described;
  }
  return files;
}

interface WorkerCall { task: string; args: unknown[]; files: Record<string, unknown> }
let workerCalls: WorkerCall[] = [];
let workerModes: Record<string, Json> = {};

function workerError(spec: Json): Error {
  if (spec.raise === "ValueError") return new ValueError(spec.message);
  // The Web's BrokenProcessPool has a fixed message; only the status of the response is compared.
  if (spec.raise === "BrokenProcessPool") return new BrokenProcessPool();
  if (spec.raise === "CachedAnalysisError") return new CachedPreviewAnalysisError(spec.message);
  throw new Error(`unknown worker error ${spec.raise}`);
}

async function tinyZip(): Promise<string> {
  const writer = await openFileWriter(`${getEngineId()}/${crypto.randomUUID()}.zip`);
  const zip = new ZipFileWriter((chunk) => writer.write(chunk));
  await zip.add("A_R1C1.3mf", new Blob([tiny3mf]));
  await zip.add("A_R1C2.3mf", new Blob([tiny3mf]));
  zip.finish();
  await writer.close();
  return writer.path;
}

const TASKS: Record<string, string> = { "converter.model": "model", "converter.large_format_svg_native": "native" };

function fakePool() {
  const original = workerPool.submit.bind(workerPool);
  return vi.spyOn(workerPool, "submit").mockImplementation((async (name: string, payload: Json, options: Json) => {
    const task = TASKS[name];
    if (task === undefined) throw new Error(`unexpected task ${name}`);
    const { image_path: imagePath, lut_path: lutPath, params } = payload;
    workerCalls.push({
      task, args: [imagePath, lutPath, params],
      files: { image: await describeFile(imagePath), ...(await describeFiles(params)) },
    });
    let mode = workerModes[task];
    if (Array.isArray(mode)) mode = mode.length > 1 ? mode.shift() : mode[0];
    if (mode === "real") return (original as (...args: unknown[]) => unknown)(name, payload, options);
    if (mode === "none") return { threemf_path: null, glb_path: null, status_msg: "boom" };
    if (mode === "tiny" && task === "model") {
      return { threemf_path: await writeFile(tiny3mf, ".3mf"), glb_path: null, status_msg: "ok" };
    }
    if (mode === "tiny" && task === "native") {
      return {
        zip_path: await tinyZip(), tile_count: 2, tile_skipped_empty: 1, tile_failed_cover: 0, grid_cols: 3,
        grid_rows: 1, warnings: ["native-warning"],
      };
    }
    throw workerError(mode);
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

function norm(value: unknown, aliases: Aliases): unknown {
  if (typeof value === "string" && isPath(value)) return aliases.get(value);
  if (value instanceof Set) return { $set: [...value].map((v) => norm(v, aliases)).sort() };
  if (value instanceof Map) {
    return Object.fromEntries([...value.keys()].map(String).sort().map((k) => [k, norm(value.get(k), aliases)]));
  }
  if (Array.isArray(value)) return value.map((v) => norm(v, aliases));
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(object).sort().map((k) => [k, norm(object[k], aliases)]));
  }
  return value;
}

function normCall(call: WorkerCall): Json {
  const aliases = new Aliases();
  const [image, lut, params] = call.args;
  return {
    task: call.task, args: [norm(image, aliases), norm(lut, aliases), norm(params, aliases)],
    files: norm(call.files, aliases),
  };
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
const isPngBytes = (content: Uint8Array) =>
  content[0] === 0x89 && content[1] === 0x50 && content[2] === 0x4e && content[3] === 0x47;

async function describePackage(data: Uint8Array): Promise<Json[]> {
  const uuids = new Map<string, string>();
  const archive = await openZipFile(new Blob([data as Uint8Array<ArrayBuffer>]));
  const entries: Json[] = [];
  for (const info of archive.entries) {
    const content = await archive.read(info.name);
    if (isPngBytes(content)) {
      entries.push({ name: info.name, png: describePng(content) });
      continue;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content).replace(TITLE_RE, "$1<masked>").replace(SOURCE_RE, "$1<source>\"").replace(UUID_RE, (found) => {
      const lower = found.toLowerCase();
      if (!uuids.has(lower)) uuids.set(lower, `<uuid${uuids.size}>`);
      return uuids.get(lower)!;
    });
    const length = [...text].length;
    entries.push({
      name: info.name, size: length, sha256: sha256(new TextEncoder().encode(text)), text: length <= 4000 ? text : null,
    });
  }
  return entries;
}

async function fileInfo(fileId: string): Promise<Json> {
  const entry = (await fileRegistry.getEntry(fileId))!;
  const resolved = (await fileRegistry.resolve(fileId))!;
  const data = await readFileBytes(resolved.path);
  const info: Json = {
    filename: entry.filename.replace(/^tmp[a-z0-9_]{8}\.zip$/, "<mkstemp>.zip"),
    ttl_seconds: entry.ttl_seconds, lifecycle: entry.lifecycle, is_public: entry.is_public,
  };
  const archive = await openZipFile(new Blob([data]));
  info.zip = [];
  for (const item of archive.entries) {
    info.zip.push({ name: item.name, package: await describePackage(await archive.read(item.name)) });
  }
  return info;
}

async function call(body: unknown): Promise<Json> {
  const response = await request("/api/convert/generate-large-format", body);
  const result = parse(response);
  const record: Json = { status: response.status, response: normResponse(stripValidation(result)) };
  if (response.status === 200) record.file = await fileInfo(result.download_url.split("/").at(-1));
  return record;
}

async function runGenerate(c: Json): Promise<Json> {
  workerCalls = [];
  workerModes = { model: "none", native: "none", ...structuredClone(c.worker ?? {}) };
  let body: Json;
  if (c.body) {
    body = c.body;
  } else {
    const sid = c.session === null ? MISSING_SESSION : await makeSession(c.session ?? {});
    const params = c.params ?? cases.tiles;
    body = { session_id: sid, params: { ...params, params: params.params ?? cases.base_params } };
  }
  const record = await call(body);
  record.worker_calls = workerCalls.map(normCall);
  return record;
}

// ---------------------------------------------------------------- planning

const floats = (values: unknown[]): number[] =>
  values.map((v) => (v === "inf" ? Infinity : v === "nan" ? NaN : (v as number)));

function outcome(fn: () => unknown): Json {
  try {
    return { value: fn() };
  } catch (error) {
    if (error instanceof HTTPException) return { http: [error.status_code, error.detail] };
    return { error: (error as Error).name, message: (error as Error).message };
  }
}

const dims = ([totalWidthMm, totalHeightMm, tileWidthMm, tileHeightMm]: number[]) =>
  ({ totalWidthMm: totalWidthMm!, totalHeightMm: totalHeightMm!, tileWidthMm: tileWidthMm!, tileHeightMm: tileHeightMm! });

const PLANNING: Record<string, (input: Json) => Json> = {
  axis: (input) => outcome(() => resolveLargeFormatAxisCount(...(floats(input) as [number, number]))),
  grid: (input) => outcome(() => resolveLargeFormatGridShape(dims(floats(input)))),
  specs: (input) => outcome(() => buildTileSpecs(dims(input)).map((s) => ({
    row: s.row, col: s.col, label: s.label, x0_mm: s.x0Mm, y0_mm: s.y0Mm, x1_mm: s.x1Mm, y1_mm: s.y1Mm,
    width_mm: s.widthMm, height_mm: s.heightMm,
  }))),
  boundaries: (input) => outcome(() => {
    const tiles = rasterTileAxis(input[0], input[1], input[2]);
    return [tiles, cacheAxisBoundaries(tiles, input[0], input[3])];
  }),
  basenames: (input) => outcome(() => [
    normalizeLargeFormatSourceBasename(input), formatLargeFormatTileLabel({ sourceBasename: input, tileLabel: "R1C2" }),
  ]),
};

beforeAll(async () => {
  startApp();  installMachineRegistry();
  await initImageCodec();
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------- comparison

/** Cases whose strict test is skipped because the Web differs. None at present. */
const KNOWN_DIFFERENCES = new Set<string>([]);

const same = (actual: unknown, expected: unknown) => isDeepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
const GENERATE_KEYS = ["status", "response", "file", "worker_calls"];

function differences(actual: Json, expected: Json, keys: string[]): string[] {
  return keys.filter((key) => !same(actual[key] ?? null, expected[key] ?? null));
}

describe("planning compared with the original", () => {
  for (const [group, run] of Object.entries(PLANNING)) {
    for (const [index, item] of (cases.planning[group] as Json[]).entries()) {
      test(`${group} ${index}: ${JSON.stringify(item.in)}`, () => {
        const { in: input, ...expected } = item;
        expect(JSON.parse(JSON.stringify(run(input)))).toEqual(expected);
      });
    }
  }
});

describe("generate-large-format compared with the original", () => {
  for (const c of cases.generate as Json[]) {
    const known = KNOWN_DIFFERENCES.has(c.name);
    (known ? test.skip : test)(`${known ? "known differences: " : ""}${c.name}`, async () => {
      fakePool();
      const actual = await runGenerate(c);
      for (const key of GENERATE_KEYS) {
        expect(JSON.parse(JSON.stringify(actual[key] ?? null)), key).toEqual(c[key] ?? null);
      }
    }, 300_000);
  }
});

test("the known differences are exactly the listed ones", async () => {
  const found = new Set<string>();
  for (const c of cases.generate as Json[]) {
    if (!KNOWN_DIFFERENCES.has(c.name)) continue;
    fakePool();
    if (differences(await runGenerate(c), c, GENERATE_KEYS).length) found.add(c.name);
    vi.restoreAllMocks();
  }
  expect([...found].sort()).toEqual([...KNOWN_DIFFERENCES].sort());
}, 600_000);
