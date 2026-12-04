// SPDX-License-Identifier: AGPL-3.0-only
// Shared code for the material library tests. The modules that other parts of the port own are replaced by
// the saved results of the original functions for the same arguments. Unknown arguments are an error.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { vi } from "vitest";
import {
  setMaterialLutSynthesis,
  setMaterialRuns,
} from "../src/core/single_stage/material_ports";
import { type MaterialTree, joinPath, relativeTo } from "../src/core/single_stage/material_tree";
import {
  type Dict, compareCodePoints, deepcopyJson, dumpJson, isDict, isoformatUtc, pyJsonDumps, pyJsonLoads,
} from "../src/core/single_stage/python_support";
import { saveSourcePreferences } from "../src/core/resource_sources";
import { transaction } from "../src/engine/db";
import { FileNotFoundError, OSError, OverflowError, PyTypeError, ValueError } from "../src/engine/errors";
import { type UserFile, changeUserFiles, listUserFiles } from "../src/engine/user_files";

export const BASE = "https://mirror.test/public/v1";
/** The fixed time of the references, before the first step. */
export const START = Date.parse("2026-01-02T03:04:05.678Z");

const FIXTURES = new URL("../../tests/fixtures/registry_material/", import.meta.url);

/** Read a reference file. Numbers keep their Python type, as in the app. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function fixture(name: string): any {
  return pyJsonLoads(readFileSync(new URL(name, FIXTURES), "utf8"));
}

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(text, "base64"));
const encodedArchives = fixture("archives.json") as Record<string, string>;

export function archive(name: string): Uint8Array<ArrayBuffer> {
  if (!Object.hasOwn(encodedArchives, name)) throw new Error(`No archive ${name}`);
  return fromBase64(encodedArchives[name]);
}

export const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

/** JSON with sorted keys, one value per line. `1` and `1.0` are different. */
export function canonical(value: unknown): string {
  const sorted = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sorted);
    if (!isDict(item)) return item ?? null;
    return Object.fromEntries(
      Object.keys(item).sort(compareCodePoints).map((key) => [key, sorted(item[key])]),
    );
  };
  return dumpJson(sorted(value));
}

// --- Modules of other parts ---

const ERRORS = { FileNotFoundError, OSError, OverflowError, TypeError: PyTypeError, ValueError };
const calls = fixture("calls.json") as Record<string, Dict>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function replay(name: string, args: unknown[]): any {
  const text = pyJsonDumps(args, { ensureAscii: false, sortKeys: true, separators: [",", ":"] });
  const saved = calls[name + sha256(text)];
  if (saved === undefined) throw new Error(`The original did not call ${name} with ${text}`);
  if ("error" in saved) {
    throw new ERRORS[saved.error as "ValueError"](saved.message as string);
  }
  return deepcopyJson(saved.result as unknown);
}

async function fileHash(tree: MaterialTree, path: string): Promise<string | null> {
  return tree.isFile(path) ? sha256(await tree.read(path)) : null;
}

export function connectReferencePorts(): void {
  setMaterialLutSynthesis({
    loadMaterialParams: async (directoryName, { tree, materialsDir }) => {
      const directory = joinPath(materialsDir, directoryName === "." ? "" : directoryName);
      const files: Dict = {};
      for (const path of tree.files(directory)) files[relativeTo(path, directory)!] = await fileHash(tree, path);
      replay("load_material_params", [directoryName, tree.isDir(directory) ? files : null]);
    },
    validateStageASolverParameters: (stageA, { materialLabel }) => {
      replay("validate_stage_a_solver_parameters", [stageA, materialLabel]);
    },
  });
  setMaterialRuns({
    loadExistingVerificationRuns: async (tree, materialDir, payload) =>
      replay("load_existing_verification_runs", [
        await fileHash(tree, joinPath(materialDir, "stage_A_parameters.json")), payload,
      ]) as Dict[],
    summarizeVerificationRuns: (runs) => replay("summarize_verification_runs", [runs]) as Dict[],
    measuredGradientPreview: (payload) => replay("measured_gradient_preview", [payload]) as Dict,
    coerceImageSource: (value) => replay("coerce_image_source", [value]) as string | null,
    collectRunImageSources: (runs) => new Set(replay("collect_run_image_sources", [runs]) as string[]),
    buildVerificationRun: (input) =>
      replay("build_verification_run", [
        input.paramsPayload, input.fitSummary, input.materialSummary, input.sourceSummary, isoformatUtc(), null,
      ]) as Dict,
    computeSessionWhiteC0Reference: (_tree, root, options) =>
      Promise.resolve(replay("compute_session_white_c0_reference", [
        options.imageSource, options.capturedAtIso, relativeTo(options.excludeDirectory, root),
      ]) as Dict | null),
    aggregateStageARuns: (input) =>
      replay("aggregate_stage_a_runs", [
        input.materialName, input.paramsPayload, input.fitSummary, input.materialSummary,
        input.verificationRuns, input.sessionWhiteC0Reference,
      ]) as [Dict, Dict, Dict],
    updateStageAPayloadMaterialName: (payload, name) =>
      replay("update_stage_a_payload_material_name", [payload, name]) as Dict,
  });
}

// --- Library and server ---

type FileContent = string | { base64: string };

let writes = 0;

/** Write files as another program would. `null` deletes a file. */
export async function writeLibrary(files: Record<string, FileContent | null>): Promise<void> {
  for (const [rawPath, data] of Object.entries(files)) {
    const path = rawPath.replace("/./", "/");
    await changeUserFiles(async (library) => {
      if (data === null) return library.remove(path);
      writes += 1;
      const mtime = Date.now() / 1000 + writes * 1e-6;
      await library.write(path, typeof data === "string" ? data : fromBase64(data.base64), mtime);
    });
  }
}

const LIBRARY_STORES = ["user_files", "material_dir_times", "kv"] as const;

/** Every record of the files, the directory times and `kv`. Nothing is left out. */
export async function readSavedData(): Promise<Record<string, unknown[]>> {
  const saved = await transaction([...LIBRARY_STORES], "readonly", async (tx) => ({
    user_files: await tx.getAll<UserFile>("user_files"),
    material_dir_times: await tx.getAll("material_dir_times"),
    kv: await tx.getAll("kv"),
  }));
  return {
    ...saved,
    user_files: await Promise.all(saved.user_files.map(async ({ blob, ...file }) => ({
      ...file, base64: Buffer.from(await blob.arrayBuffer()).toString("base64"),
    }))),
  };
}

export async function readLibrary(): Promise<Record<string, FileContent>> {
  const files: Record<string, FileContent> = {};
  for (const { path, blob } of await listUserFiles("materials")) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    try {
      files[path] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      files[path] = { base64: Buffer.from(bytes).toString("base64") };
    }
  }
  return files;
}

export interface ServerReply {
  status?: number;
  body?: string;
  archive?: string;
  headers?: Record<string, string>;
  fail?: "connect" | "timeout";
}

export const server = {
  replies: {} as Record<string, ServerReply>,
  requests: [] as string[],
};

/** Every request must use the fixed public options and no extra headers (plan §5.2). */
export function installFetch(): void {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    server.requests.push(url.href);
    const { cache, credentials, redirect, referrerPolicy } = init;
    const expected = ["no-cache", "omit", "manual", "no-referrer"];
    if ([cache, credentials, redirect, referrerPolicy].join() !== expected.join()) {
      throw new Error(`Unexpected request options: ${JSON.stringify(init)}`);
    }
    if (init.headers !== undefined || url.search !== "") throw new Error("Unexpected headers or query");
    const reply = url.href.startsWith(BASE) ? server.replies[url.href.slice(BASE.length)] : undefined;
    if (reply === undefined || reply.fail === "connect") return Promise.reject(new TypeError("Failed to fetch"));
    if (reply.fail === "timeout") {
      return Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
    }
    const body = reply.archive === undefined ? (reply.body ?? "") : archive(reply.archive);
    return Promise.resolve(new Response(body, { status: reply.status ?? 200, headers: reply.headers }));
  });
}

export async function resetData(): Promise<void> {
  server.replies = {};
  server.requests = [];
  const stores = [...LIBRARY_STORES, "catalog_cache"] as const;
  await transaction([...stores], "readwrite", async (tx) => {
    for (const store of stores) await tx.delete(store, IDBKeyRange.lowerBound(""));
  });
  await saveSourcePreferences("mirror", BASE);
}
