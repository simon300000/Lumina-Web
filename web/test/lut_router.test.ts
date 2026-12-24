// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_router.py (the original api/routers/lut.py with api/services/lut_presentation.py,
// on a copy of the LUT library fixture and the upload payloads in tests/fixtures/lut/router/uploads).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - Every case runs through the app (`handleRequest`), in the order of the reference, because uploads and merges
//   add files to the library.
// - Status code and the JSON body are equal after JSON parsing (Python floats and JavaScript numbers are the same
//   doubles; 1 and 1.0 are not told apart by the API either). Order of lists and object keys as parsed is compared
//   with toEqual; lists are compared in order. 422 bodies are compared as loc, msg and type.
// - Masked on both sides only: random opaque references (`lut-ref/<32 hex>`) and the merge timestamp. Library paths
//   must be the same `lut-preset/...` references.
// - An exception that upstream does not handle is an internal error (see support/old_errors.ts); only the
//   status and body are compared (the exception type and text are recorded as information).
// - `/project-source`: status, media type `application/zip`, the `X-Project-Filename` header, and the path given
//   to `pack_lut_source` (a library path, or a temporary file, written "<temp>"); the body is what the port
//   returned. Errors of the port are replayed. No temporary file is left (`temp_file_delta`).
// - Uploads and merges: the files added to `lut-preset/Custom` have the same names; a JSON file the same parsed
//   content; any other file the same SHA-256; loading each gives the same RGB and recipe digests and metadata.
// - Ports (lut_ports.ts) are connected to the results recorded in the reference; their calls must have the same
//   arguments (paths) and count. The two registry functions return the fixed mappings of the reference.
//
// Added after the first run (not loosened; these values are not deterministic upstream either):
// - `revision` of the details catalog is `time.monotonic_ns()` upstream; it is masked on both sides like the
//   merge timestamp; so are the digit runs of the merge timestamp in the search tokens of merged LUTs.
// - The .npz written by a merge is a zip whose members carry the time of writing (`np.savez`), so its SHA-256
//   changes on every run upstream too. For merge cases the .npz is compared by its load digests and metadata only.
//
// Known differences (see KNOWN_DIFFERENCES): those cases are reported as skipped, not passed. A separate test checks
// that exactly these cases differ, and that each differs only in the described way.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { beforeAll, expect, it } from "vitest";
import { handleRequest } from "../src/api/app";
import { sessionStore } from "../src/api/dependencies";
import {
  setLutRegistrySync, setMaterialLutSynthesis, setPipelineUtils, setPreviewCacheArtifacts, setProjectDependencies,
} from "../src/api/lut_ports";
import { PyTypeError, ValueError, KeyError, OSError } from "../src/engine/errors";
import type { EngineRequest, RequestBody } from "../src/engine/http";
import { listFilePaths } from "../src/engine/storage";
import { changeUserFiles, listUserFiles, readUserFileBytes } from "../src/engine/user_files";
import type { NpyArray } from "../src/lib/npy";
import { pyJsonDumps } from "../src/lib/python_json";
import { LUTManager } from "../src/utils/lut_manager";
import { currentErrors } from "./support/old_errors";

type Outcome = { value: unknown } | { error: [string, string] };
interface Calls {
  extract_lut_available_colors?: { path: string; value: { color: [number, number, number]; hex: string }[] }[];
  is_preview_cache_artifact_ref?: Outcome[];
  infer_material_archive_base_channel_idx?: Outcome[];
  pack_lut_source?: { path: string; error?: [string, string] }[];
}
interface Case {
  id: string;
  method: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  json?: unknown;
  upload?: { filename: string; source: string };
  status: number;
  body: unknown;
  media_type: string;
  response_headers?: Record<string, string>;
  unhandled?: [string, string];
  calls?: Calls;
  created?: Record<string, FileState | null>;
  temp_file_delta?: number;
}
interface FileState {
  sha256: string;
  json?: unknown;
  load: { rgb: string; stacks: string | null; metadata: unknown } | { error: [string, string] };
}

const fixtures = fileURLToPath(new URL("../../tests/fixtures/lut/", import.meta.url));
const expected = JSON.parse(gunzipSync(readFileSync(join(fixtures, "router", "expected.json.gz"))).toString("utf8")) as {
  installed_displays: Record<string, Record<string, unknown>>;
  installed_versions: Record<string, { current: boolean; installed_at: unknown }>;
  sessions: Record<string, Record<string, unknown>>;
  cases: Case[];
};

function listFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

const DESCR: Record<string, string> = {
  bool: "|b1", uint8: "|u1", int8: "|i1", uint16: "<u2", int16: "<i2", uint32: "<u4", int32: "<i4",
  uint64: "<u8", int64: "<i8", float32: "<f4", float64: "<f8",
};

/** array_digest() of tools/oracle/oracle_common.py. */
function digest(array: NpyArray): string {
  const data = array.data as ArrayBufferView;
  return createHash("sha256").update(`${DESCR[array.dtype]}|${array.shape.join(",")}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

const mask = (text: string) => text
  .replace(/lut-ref\/[0-9a-f]{32}/g, "lut-ref/<opaque>")
  .replace(/(Merged_[^"/]*?)_\d{8}_\d{6}/g, "$1_<timestamp>");

/**
 * Masks, in parsed JSON, the details catalog `revision` (digits) and the digit runs of the merge timestamp in the
 * search tokens of a merged LUT (an item whose name has the masked timestamp). Every other value stays (also -0).
 */
function maskRevision(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskRevision);
  if (value === null || typeof value !== "object") return value;
  const merged = typeof (value as { name?: unknown }).name === "string" && (value as { name: string }).name.includes("<timestamp>");
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (key === "revision" && typeof item === "string" && /^\d+$/.test(item)) return [key, "<revision>"];
    if (merged && key === "search_tokens" && Array.isArray(item)) {
      return [key, item.map((token) => (typeof token === "string" ? token.replace(/\d{6,}/g, "<digits>") : token))];
    }
    return [key, maskRevision(item)];
  }));
}

/**
 * Known differences: id → how the case differs. Each listed case must differ from the reference in exactly this
 * way (`relaxed` is the check that must still pass), and no other case may differ.
 */
const NEGATIVE_ZERO = "JSON.stringify writes -0 as 0 (FastAPI writes -0.0) in a details scatter coordinate";
const KNOWN_DIFFERENCES: Record<string, string> = {
  "details Custom - flat8色": NEGATIVE_ZERO,
  "details Custom - uint16": NEGATIVE_ZERO,
  "details RYBW top": NEGATIVE_ZERO,
  "colors Custom - string":
    "the reference did not record the extract_lut_available_colors call, because it raised AttributeError upstream",
  "upload 29 ''":
    "httpx leaves out an empty filename, so upstream saw a text field (422 from the form); the Web test sends a File " +
    "named \"\", which upstream receives from a browser as UploadFile with filename \"\" (\"unknown\", unsupported type)",
};
currentErrors(expected.cases, { stage: "lut" });
const isLibraryPath = (path: string) => path.startsWith("lut-preset/");

function uploadBytes(source: string): Uint8Array<ArrayBuffer> {
  if (source === "big") return new Uint8Array(50 * 1024 * 1024 + 1);
  const [kind, name] = source.split(/:(.*)/s) as [string, string];
  const folder = kind === "uploads" ? join(fixtures, "router", "uploads") : join(fixtures, "library", "lut-preset");
  return new Uint8Array(readFileSync(join(folder, name)));
}

const ERRORS: Record<string, new (message: string) => Error> = { ValueError, OSError, KeyError, TypeError: PyTypeError };

// --- ports connected to the recorded results ---
let calls: Required<Calls>;
let recorded: Calls = {};
const PACKED = new TextEncoder().encode("packed by the test port");

function replay(outcome: Outcome | undefined): unknown {
  if (outcome === undefined) throw new Error("unexpected port call");
  if ("error" in outcome) throw new (ERRORS[outcome.error[0]] ?? Error)(outcome.error[1]);
  return outcome.value;
}

function connectPorts(): void {
  setLutRegistrySync({
    installedLutDisplays: () => Promise.resolve(new Map(Object.entries(expected.installed_displays))),
    installedLutVersions: () => Promise.resolve(new Map(Object.entries(expected.installed_versions))),
  });
  setPreviewCacheArtifacts({
    isPreviewCacheArtifactRef: (value) => {
      calls.is_preview_cache_artifact_ref.push({ value });
      return replay(recorded.is_preview_cache_artifact_ref?.[calls.is_preview_cache_artifact_ref.length - 1]) as boolean;
    },
  });
  setMaterialLutSynthesis({
    inferMaterialArchiveBaseChannelIdx: (...args) => {
      calls.infer_material_archive_base_channel_idx.push({ value: args });
      const index = calls.infer_material_archive_base_channel_idx.length - 1;
      return replay(recorded.infer_material_archive_base_channel_idx?.[index]) as number;
    },
  });
  setPipelineUtils({
    extractLutAvailableColors: (path) => {
      calls.extract_lut_available_colors.push({ path, value: [] });
      const match = recorded.extract_lut_available_colors?.[calls.extract_lut_available_colors.length - 1];
      if (match === undefined) throw new Error("unexpected extract_lut_available_colors call");
      return Promise.resolve(match.value);
    },
  });
  setProjectDependencies({
    packLutSource: (path) => {
      calls.pack_lut_source.push({ path: isLibraryPath(path) ? path : "<temp>" });
      const match = recorded.pack_lut_source?.[calls.pack_lut_source.length - 1];
      if (match === undefined) throw new Error("unexpected pack_lut_source call");
      if (match.error) return Promise.reject(new (ERRORS[match.error[0]] ?? Error)(match.error[1]));
      return Promise.resolve(PACKED);
    },
  });
}

beforeAll(async () => {
  const root = join(fixtures, "library");
  await changeUserFiles(async (changes) => {
    for (const file of listFiles(join(root, "lut-preset"))) {
      await changes.write(relative(root, file).split("\\").join("/"), new Uint8Array(readFileSync(file)));
    }
  });
  LUTManager.invalidatePresetCache();
  for (const [id, data] of Object.entries(expected.sessions)) {
    expect(sessionStore.create(id)).toBe(id);
    for (const [key, value] of Object.entries(data)) sessionStore.put(id, key, structuredClone(value));
  }
  connectPorts();
});

async function customFiles(): Promise<Set<string>> {
  return new Set((await listUserFiles("lut-preset/Custom")).map((file) => file.path)
    .filter((path) => !path.slice("lut-preset/Custom/".length).includes("/")));
}

async function fileState(path: string): Promise<FileState> {
  const bytes = await readUserFileBytes(path);
  const state: FileState = { sha256: createHash("sha256").update(bytes).digest("hex"), load: { error: ["", ""] } };
  if (path.endsWith(".json")) state.json = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  try {
    const { rgb, stacks, metadata } = await LUTManager.loadLutWithMetadata(path);
    state.load = {
      rgb: digest(rgb), stacks: stacks === null ? null : digest(stacks),
      metadata: JSON.parse(mask(pyJsonDumps(metadata.toDict(), { ensureAscii: false }))) as unknown,
    };
  } catch (error) {
    state.load = { error: [(error as Error).name, (error as Error).message] };
  }
  return state;
}

function buildRequest(c: Case): EngineRequest {
  const headers = new Headers(c.headers);
  let body: RequestBody = null;
  if (c.json !== undefined) {
    body = { kind: "text", text: JSON.stringify(c.json) };
    headers.set("content-type", "application/json");
  } else if (c.upload) {
    const file = new File([uploadBytes(c.upload.source)], c.upload.filename, { type: "application/octet-stream" });
    body = { kind: "form", entries: [["file", file]] };
  }
  return {
    method: c.method, path: c.path, query: new URLSearchParams(c.query), headers, body,
    signal: new AbortController().signal,
  };
}

it("has every reference case", () => {
  expect(expected.cases.length).toBe(507);
});

interface CaseResult {
  /** Failed checks: label and the assertion error. */
  differences: { label: string; error: Error }[];
  body: unknown;
  extractPaths: string[];
}

/** Runs one case through the app and returns every check that does not match the reference. */
async function runCase(c: Case): Promise<CaseResult> {
  calls = { extract_lut_available_colors: [], is_preview_cache_artifact_ref: [], infer_material_archive_base_channel_idx: [], pack_lut_source: [] };
  recorded = c.calls ?? {};
  const before = await customFiles();
  const tempBefore = (await listFilePaths()).length;
  const differences: CaseResult["differences"] = [];
  const check = async (label: string, assertion: () => unknown) => {
    try {
      await assertion();
    } catch (error) {
      differences.push({ label, error: error as Error });
    }
  };

  const response = await handleRequest(buildRequest(c));
  let body: unknown = null;

  await check("status", () => expect(response.status).toBe(c.status));
  const mediaType = (response.headers.get("content-type") ?? "").split(";")[0];
  await check("media type", () => expect(mediaType).toBe(c.media_type));
  if (c.media_type === "application/json") {
    body = maskRevision(JSON.parse(mask(String(response.body))));
    await check("body", () => expect(body).toEqual(maskRevision(c.body)));
  } else {
    const bytes = response.body instanceof Uint8Array ? response.body : new Uint8Array(response.body as ArrayBuffer);
    await check("body", () => expect(bytes).toEqual(PACKED));
  }
  await check("headers", () => {
    for (const [name, value] of Object.entries(c.response_headers ?? {})) expect(response.headers.get(name)).toBe(value);
  });

  const extractPaths = calls.extract_lut_available_colors.map((call) => call.path);
  await check("extract_lut_available_colors calls", () =>
    expect(extractPaths).toEqual((recorded.extract_lut_available_colors ?? []).map((call) => call.path)));
  await check("pack_lut_source calls", () =>
    expect(calls.pack_lut_source.map((call) => call.path)).toEqual((recorded.pack_lut_source ?? []).map((call) => call.path)));
  await check("is_preview_cache_artifact_ref calls", () =>
    expect(calls.is_preview_cache_artifact_ref.length).toBe(recorded.is_preview_cache_artifact_ref?.length ?? 0));
  await check("infer_material_archive_base_channel_idx calls", () =>
    expect(calls.infer_material_archive_base_channel_idx.length)
      .toBe(recorded.infer_material_archive_base_channel_idx?.length ?? 0));

  if (c.created !== undefined) {
    const created = [...(await customFiles())].filter((path) => !before.has(path)).sort();
    await check("created files", () => expect(created.map(mask)).toEqual(Object.keys(c.created!).sort()));
    for (const path of created) {
      const state = await fileState(path);
      const reference = c.created[mask(path)];
      if (c.id.startsWith("merge") && path.endsWith(".npz") && reference) {
        // Zip member times make the SHA-256 differ on every run (see the criteria at the top).
        await check(`created ${mask(path)}`, () => expect({ ...state, sha256: null }).toEqual({ ...reference, sha256: null }));
      } else {
        await check(`created ${mask(path)}`, () => expect(state).toEqual(reference));
      }
    }
  }
  if (c.temp_file_delta !== undefined) {
    const delta = (await listFilePaths()).length - tempBefore;
    await check("temporary files", () => expect(delta).toBe(c.temp_file_delta));
  }
  return { differences, body, extractPaths };
}

const results = new Map<string, CaseResult>();
const caseName = (c: Case) => (Object.hasOwn(KNOWN_DIFFERENCES, c.id) ? `known differences: ${c.id}` : c.id);

it.for(expected.cases.map((c) => [caseName(c), c] as const))("%s", async ([, c], context) => {
  const result = await runCase(c);
  results.set(c.id, result);
  if (Object.hasOwn(KNOWN_DIFFERENCES, c.id)) {
    context.skip();
    return;
  }
  if (result.differences.length > 0) {
    const first = result.differences[0]!;
    first.error.message = `[${result.differences.map((d) => d.label).join(", ")}] ${first.error.message}`;
    throw first.error;
  }
});

it("differs from the reference only in the known differences, each only as described", () => {
  expect(results.size).toBe(expected.cases.length);
  const differing = [...results].filter(([, result]) => result.differences.length > 0).map(([id]) => id).sort();
  expect(differing).toEqual(Object.keys(KNOWN_DIFFERENCES).sort());

  const byId = new Map(expected.cases.map((c) => [c.id, c]));
  const negativeZero = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
  for (const id of Object.keys(KNOWN_DIFFERENCES)) {
    const result = results.get(id)!;
    const reference = byId.get(id)!;
    const labels = result.differences.map((d) => d.label);
    if (KNOWN_DIFFERENCES[id] === NEGATIVE_ZERO) {
      expect(labels).toEqual(["body"]);
      expect(negativeZero(result.body)).toEqual(negativeZero(maskRevision(reference.body)));
    } else if (id === "colors Custom - string") {
      expect(labels).toEqual(["extract_lut_available_colors calls"]);
      expect(result.extractPaths).toEqual(["lut-preset/Custom/string.json"]);
    } else if (id === "upload 29 ''") {
      expect(labels).toEqual(["body"]);
      expect(result.body).toEqual({ detail: "不支持的文件类型: ，仅支持 .npy/.json/.npz/.msgpack" });
    } else {
      throw new Error(`no check for ${id}`);
    }
  }
});
