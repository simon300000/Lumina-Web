// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_extractor_material_edit.py (DELETE and PATCH /api/extractor/gradient-card-materials/{dir},
// POST …/export and POST …/import of api/routers/single_stage.py). The library starts as
// tests/fixtures/extractor_materials/materials, written to the user's files as "materials/".
//
// Pass criteria, fixed before the implementation was written (level E):
// - The cases run in the reference's order through the app (`handleRequest`). Request paths are the URL-normalized
//   paths that a browser and the reference's client send ("a/../b" becomes "b").
// - Each case has the same status and JSON body; 422 bodies are compared as loc, msg and type.
// - After each case the library has the same files: JSON files with the same parsed content, other files with the
//   same SHA-256.
// - An export's ZIP file (resolved through the file registry) has the same entries in the same order, with the same
//   parsed JSON or SHA-256. A PATCH registers both material files when upstream does.
// - Masked on both sides only (they hold the current time upstream too): file IDs ("/api/files/<id>"), the time in
//   the export file name, and the "_YYYYMMDD_HHMMSS" suffix that an import adds to a taken directory name.
// - The library snapshots leave out upstream's "_sync/refresh.lock": a lock file of its file-based material sync lock,
//   which the Web version replaces by a Web Lock (as tools/oracle/gen_registry_material.py also leaves it out). Added
//   after the first run, where it was the only difference of the import cases.
// Environment as in the reference: _now_iso() is NOW (the reference's `now`), file times are 2026-01-01T00:00:00Z,
// and the public catalog cannot be fetched.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { fileRegistry } from "../src/api/dependencies";
import type { EngineRequest, RequestBody } from "../src/engine/http";
import { readFileBytes } from "../src/engine/storage";
import { changeUserFiles, listUserFiles, readUserFileBytes } from "../src/engine/user_files";
import { ZipReader } from "../src/lib/zip";
import { withNewMaterialFields } from "./support/old_errors";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/", import.meta.url));
const source = join(fixtures, "extractor_materials", "materials");
const uploads = join(fixtures, "extractor_material_edit");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = withNewMaterialFields(JSON.parse(readFileSync(join(uploads, "expected.json"), "utf8")) as any);
const FILE_MTIME = 1767225600;

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(expected.now.replace("+00:00", "Z")));
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  await changeUserFiles(async (changes) => {
    for (const file of files(source)) {
      await changes.write(`materials/${relative(source, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)), FILE_MTIME);
    }
  });
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const mask = (text: string) => text
  .replace(/\/api\/files\/[0-9a-f-]{32,36}/g, "/api/files/<id>")
  .replace(/lumina_materials_(\d+)_\d{8}_\d{6}\.zip/g, "lumina_materials_$1_<timestamp>.zip")
  .replace(/_\d{8}_\d{6}/g, "_<timestamp>");
const maskJson = (value: unknown) => JSON.parse(mask(JSON.stringify(value))) as unknown;

async function library(): Promise<unknown> {
  const result: Record<string, unknown> = {};
  const all = (await listUserFiles("materials")).map((file) => file.path).sort();
  for (const path of all) {
    const bytes = await readUserFileBytes(path);
    const key = path.slice("materials/".length);
    if (key.endsWith(".json")) {
      try {
        result[key] = { json: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
        continue;
      } catch {
        // Not JSON: compared by its hash.
      }
    }
    result[key] = { sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  return result;
}

function zipContents(bytes: Uint8Array): unknown[] {
  const reader = new ZipReader(bytes);
  return reader.entries.map((entry) => {
    const data = reader.read(entry);
    return entry.name.endsWith(".json")
      ? { name: entry.name, json: JSON.parse(new TextDecoder().decode(data)) }
      : { name: entry.name, sha256: createHash("sha256").update(data).digest("hex") };
  });
}

/** A library snapshot with masked keys and contents, keyed in sorted order. */
function maskedLibrary(value: unknown): unknown {
  const masked = maskJson(value) as Record<string, unknown>;
  delete masked["_sync/refresh.lock"];
  return Object.fromEntries(Object.entries(masked).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function request(c: { method: string; path: string; json?: unknown; files?: [string, string][] }): EngineRequest {
  const headers = new Headers();
  let body: RequestBody = null;
  if (c.json !== undefined) {
    body = { kind: "text", text: JSON.stringify(c.json) };
    headers.set("content-type", "application/json");
  } else if (c.files !== undefined) {
    body = {
      kind: "form",
      entries: c.files.map(([name, upload]) =>
        ["archives", new File([new Uint8Array(readFileSync(join(uploads, upload)))], name, { type: "application/zip" })]),
    };
  }
  const url = new URL(c.path, "http://127.0.0.1:8000");
  return {
    method: c.method, path: decodeURIComponent(url.pathname), query: url.searchParams, headers, body,
    signal: new AbortController().signal,
  };
}

it.each(expected.cases.map((c: { label: string }) => [c.label, c]) as [string, any][])("%s", async (_label, c) => {
  const response = await handleRequest(request(c));
  expect(response.status).toBe(c.status);
  const text = String(response.body);
  const body = JSON.parse(text);
  if (c.status === 422 && Array.isArray(c.body.detail)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const strip = (detail: any[]) => detail.map(({ loc, msg, type }) => ({ loc, msg, type }));
    expect(strip(body.detail)).toEqual(strip(c.body.detail));
  } else {
    expect(maskJson(body)).toEqual(maskJson(c.body));
  }
  if (c.zip !== undefined) {
    const resolved = await fileRegistry.resolve(String(body.download_url).slice("/api/files/".length));
    expect(resolved).not.toBeNull();
    expect(maskJson(zipContents(await readFileBytes(resolved!.path)))).toEqual(maskJson(c.zip));
  }
  if (c.registered !== undefined) {
    expect([body.material.material_file_url !== null, body.material.stage_a_params_url !== null]).toEqual(c.registered);
  }
  expect(maskedLibrary(await library())).toEqual(maskedLibrary(c.library));
});
