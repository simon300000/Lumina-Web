// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_extractor_material_save.py (POST /api/extractor/save-gradient-card-material of
// api/routers/single_stage.py). The library starts as tests/fixtures/extractor_materials/materials, written to the
// user's files as "materials/"; the sessions of the reference are created in the session store.
//
// Pass criteria, fixed before the implementation was written (level E):
// - The cases run in the reference's order through the app (`handleRequest`), with the same form fields.
// - Each case has the same status and JSON body; 422 bodies of request validation are compared as loc, msg and type.
//   Masked on both sides only (they hold the current time upstream too): file IDs ("/api/files/<id>") and the
//   "_YYYYMMDD_HHMMSS" suffix of a directory name that was taken; and the random material_profile_id
//   ("profile_<32 hex>", from uuid4) of a new archive (added after the first run); each returned URL must resolve (fileRegistry) to a file
//   with the same bytes as the saved material.json or Stage A file.
// - After each case the library has the same files (JSON parsed, other files by SHA-256). The reference leaves out
//   upstream's "_sync/refresh.lock" (the lock file of its file-based lock; the Web version uses a Web Lock).
// Environment as in the reference: _now_iso() is NOW, file times are 2026-01-01T00:00:00Z, the public catalog cannot
// be fetched, and no contribution queue exists (so `contribution` is null).
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { fileRegistry, sessionStore } from "../src/api/dependencies";
import type { EngineRequest } from "../src/engine/http";
import { readFileBytes } from "../src/engine/storage";
import { changeUserFiles, listUserFiles, readUserFileBytes } from "../src/engine/user_files";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/", import.meta.url));
const source = join(fixtures, "extractor_materials", "materials");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = JSON.parse(readFileSync(join(fixtures, "extractor_material_save", "expected.json"), "utf8")) as any;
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
  for (const [id, data] of Object.entries(expected.sessions as Record<string, Record<string, unknown>>)) {
    expect(sessionStore.create(id)).toBe(id);
    for (const [key, value] of Object.entries(data)) sessionStore.put(id, key, structuredClone(value));
  }
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const maskIds = (value: unknown) => JSON.parse(JSON.stringify(value)
  .replace(/\/api\/files\/[0-9a-f-]{32,36}/g, "/api/files/<id>")
  .replace(/_\d{8}_\d{6}/g, "_<timestamp>")
  .replace(/profile_[0-9a-f]{32}/g, "profile_<uuid>")) as unknown;

async function library(): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const path of (await listUserFiles("materials")).map((file) => file.path).sort()) {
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

const sorted = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

function request(form: Record<string, string>): EngineRequest {
  return {
    method: "POST", path: "/api/extractor/save-gradient-card-material", query: new URLSearchParams(),
    headers: new Headers(), body: { kind: "form", entries: Object.entries(form) },
    signal: new AbortController().signal,
  };
}

it.each(expected.cases.map((c: { label: string }) => [c.label, c]) as [string, any][])("%s", async (_label, c) => {
  const response = await handleRequest(request(c.form));
  expect(response.status).toBe(c.status);
  const body = JSON.parse(String(response.body));
  if (c.status === 422 && Array.isArray(c.body.detail)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const strip = (detail: any[]) => detail.map(({ loc, msg, type }) => ({ loc, msg, type }));
    expect(strip(body.detail)).toEqual(strip(c.body.detail));
  } else {
    expect(maskIds(body)).toEqual(maskIds(c.body));
  }
  const lib = await library();
  if (c.status === 200) {
    const directory = String(body.material_summary.directory_name);
    for (const [url, file] of [[body.material_file_url, "material.json"], [body.stage_a_params_url, "stage_A_parameters.json"]]) {
      const resolved = await fileRegistry.resolve(String(url).slice("/api/files/".length));
      expect(resolved, String(file)).not.toBeNull();
      expect(await readFileBytes(resolved!.path)).toEqual(await readUserFileBytes(`materials/${directory}/${file}`));
    }
  }
  expect(sorted(maskIds(lib) as Record<string, unknown>)).toEqual(sorted(maskIds(c.library) as Record<string, unknown>));
});
