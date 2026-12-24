// SPDX-License-Identifier: AGPL-3.0-only
// Compare the material library with the original (tools/oracle/gen_registry_material.py).
//
// Limits (level E), written before any Web result was seen:
// - Results must be equal in every field and type, where 1 and 1.0 are different. HTTP bodies must be equal
//   as JSON, where 1 and 1.0 are the same. The status codes must be equal.
// - Errors must have the same Python type and message. Upstream checks backings with pydantic, whose messages the
//   app does not copy ("<pydantic>"). There, the type must be ValueError.
// - After each step, the library must have the same files, with the same bytes. This includes JSON spaces
//   and key order.
// - An exported ZIP file must have the same entries, in the same order, with the same modes, compression
//   methods and contents. The compressed bytes and times are not compared.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { getMaterialUsage, recordMaterialUsage } from "../src/core/single_stage";
import * as materialFiles from "../src/core/single_stage/material_files";
import * as library from "../src/core/single_stage/material_library";
import * as materialPackage from "../src/core/single_stage/material_package";
import * as registryClient from "../src/core/single_stage/material_registry_client";
import { containsLocalPath, parseBackingRef, publicBackingFields } from "../src/core/single_stage/measurement";
import { publicCalibration } from "../src/core/resource_contribution";
import * as materialSync from "../src/core/single_stage/material_sync";
import { type Dict, pyJsonLoads, toPlainJson } from "../src/core/single_stage/python_support";
import type { RequestBody } from "../src/engine/http";
import { readFileBytes } from "../src/engine/storage";
import { ZipReader } from "../src/lib/zip";
import {
  BASE, START, type ServerReply, archive, canonical, connectReferencePorts, fixture, installFetch, readLibrary,
  resetData, server, writeLibrary,
} from "./registry_material_support";

process.env.TZ = "UTC";

interface Step {
  op?: string;
  args?: Dict;
  method?: string;
  path?: string;
  json?: unknown;
  upload?: string;
  filename?: string;
  server?: Record<string, ServerReply>;
  write?: Record<string, string | null>;
  expected?: Dict;
  files: Dict;
}

interface Case {
  name: string;
  library: Record<string, string>;
  steps: Step[];
}

const camelCase = (args: Dict): Dict =>
  Object.fromEntries(Object.entries(args).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), value as unknown,
  ]));

function text(bytes: Uint8Array): unknown {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { base64: Buffer.from(bytes).toString("base64") };
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const OPERATIONS: Record<string, (args: any) => unknown> = {
  import: ({ archive: name, ...args }) =>
    library.importSavedStageAMaterialArchives({ archiveBytes: archive(name as string), ...args }),
  validate: ({ archive: name }) => materialPackage.validateMaterialBundleArchive(archive(name as string)),
  rollback: (args) => materialSync.rollbackMaterialSyncRevision(args),
  status: () => materialSync.getMaterialSyncStatus(),
  list: () => library.listSavedStageAMaterialArchives(),
  save: async (args) => {
    let count = saveCount;
    const spy = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      count += 1;
      return `00000000-0000-0000-0000-${count.toString(16).padStart(12, "0")}`;
    });
    try {
      return await library.saveStageAMaterialArchive(args);
    } finally {
      saveCount = count;
      spy.mockRestore();
    }
  },
  update: (args) => library.updateSavedStageAMaterialArchiveMetadata(args),
  delete: (args) => library.deleteSavedStageAMaterialArchive(args),
  usage: ({ directoryNames, colorMode, ...options }) => recordMaterialUsage(directoryNames, colorMode, options),
  get_usage: ({ directory }) => getMaterialUsage(`materials/${directory}`),
  export: async (args) => {
    const result = await library.exportSavedStageAMaterialArchives(args);
    const zip = new ZipReader(await readFileBytes(result.archive_path));
    return {
      download_filename: result.download_filename,
      names: result.exported_directory_names,
      contents: zip.entries.map((item) => [
        item.name, item.externalAttr >>> 16, item.method, text(zip.read(item)),
      ]),
    };
  },
  catalog: async (args) => ({
    ...(await registryClient.listMaterialRegistryCatalog(args)), source_scope: null, fetched_at: null,
  }),
  install: (args) => registryClient.installMaterialRegistryPackage(args),
  refresh: (args) => registryClient.refreshMaterialSyncFromRegistry(args),
};
/* eslint-enable @typescript-eslint/no-explicit-any */
let saveCount = 0;

async function outcome(run: () => unknown): Promise<Dict> {
  try {
    return { result: await run() };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { error: error.name, message: error.message };
  }
}

const withoutPydanticText = (expected: Dict, actual: Dict): Dict =>
  expected.message === "<pydantic>" && "error" in actual ? { ...actual, message: "<pydantic>" } : actual;

async function callApi(step: Step): Promise<Dict> {
  const [path, query] = step.path!.split("?");
  const headers = new Headers();
  let body: RequestBody = null;
  if (step.upload !== undefined) {
    body = { kind: "form", entries: [["archive", new File([archive(step.upload)], step.filename!)]] };
  } else if (step.json !== undefined) {
    headers.set("content-type", "application/json");
    body = { kind: "text", text: JSON.stringify(toPlainJson(step.json)) };
  }
  const response = await handleRequest({
    method: step.method!,
    path: `/api/material-sync${path}`,
    query: new URLSearchParams(query),
    headers,
    body,
    signal: new AbortController().signal,
  });
  const data = pyJsonLoads(await new Response(response.body as BodyInit).text()) as Dict;
  if ("source_scope" in data) data.source_scope = null;
  return { status: response.status, body: data };
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  connectReferencePorts();
  installFetch();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("material library references", () => {
  for (const { name, library: initial, steps } of fixture("cases.json") as Case[]) {
    it(name, async () => {
      vi.advanceTimersByTime(10 * 60 * 1000); // Let the caches in memory expire.
      vi.setSystemTime(START);
      saveCount = 0;
      await resetData();
      registryClient.invalidateMaterialRegistryRemoteCatalogCache();
      await writeLibrary(initial);
      for (const [index, step] of steps.entries()) {
        const label = `step ${index + 1}: ${step.op ?? step.path ?? "setup"}`;
        vi.setSystemTime(START + (index + 1) * 1000);
        if (step.server) server.replies = step.server;
        else if (step.write) await writeLibrary(step.write);
        else if (step.method) {
          expect(canonical(toPlainJson(await callApi(step))), label).toBe(canonical(toPlainJson(step.expected)));
        } else {
          const expected = { ...step.expected };
          const actual = withoutPydanticText(expected, await outcome(() => OPERATIONS[step.op!](camelCase(step.args ?? {}))));
          expect(canonical(actual), label).toBe(canonical(expected));
        }
        expect(canonical(await readLibrary()), `${label}: files`).toBe(canonical(step.files));
      }
      expect(server.requests.every((url) => url.startsWith(`${BASE}/`))).toBe(true);
    });
  }
});

describe("material function references", () => {
  const functions: Record<string, (value: never) => unknown> = {
    sanitize: materialFiles.sanitizeMaterialDirname,
    normalize: materialFiles.normalizeRelativeDirectoryName,
    internal: materialFiles.isInternalMaterialDirectory,
    manifest_path: materialPackage.safeManifestRelativePath,
    stage_a_path: (value) =>
      materialFiles.resolveStageAParamsPath("materials", { stage_a_params_file: value }).slice("materials/".length),
    material_type: (value) => materialFiles.resolvePickerMaterialType({}, value, "x"),
    rgb: materialFiles.safeRgbTriplet,
    catalog_source: materialSync.catalogMaterialSource,
    local_path: containsLocalPath,
    public_calibration: publicCalibration,
    backing_ref: parseBackingRef,
    backing_fields: publicBackingFields,
    channels: registryClient.normalizeMaterialRegistryChannels,
  };
  const references = fixture("functions.json") as Record<string, [value: unknown, expected: unknown][]>;

  it("covers every reference", () => {
    expect(Object.keys(functions)).toEqual(Object.keys(references));
  });

  for (const [name, rows] of Object.entries(references)) {
    it(name, async () => {
      const actual = [];
      for (const [value, expected] of rows) {
        actual.push([value, withoutPydanticText(expected as Dict, await outcome(() => functions[name](value as never)))]);
      }
      expect(canonical(actual)).toBe(canonical(rows));
    });
  }
});
