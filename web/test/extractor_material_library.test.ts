// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_extractor_material_library.py (GET /api/extractor/gradient-card-materials of
// api/routers/single_stage.py), with the library of tests/fixtures/extractor_materials/materials written to the
// user's files as "materials/".
//
// Pass criteria, fixed before the implementation was written (level E):
// - Every case runs through the app (`handleRequest`): the same status, and the same JSON body. The materials are
//   compared sorted by directory_name: the route keeps the order of list_saved_stage_a_material_archives (newest
//   directory first), and the directory times of the reference's files and of the test's library are not the same.
//   That order is checked by the material library's own tests.
// - File URLs are masked as "/api/files/<id>"; with include_file_urls, each URL must resolve (fileRegistry) to a file
//   with the same bytes as the material's material.json or Stage A file.
// - 422 bodies are compared as loc, msg and type.
// Environment, as in the reference: every library file has the modification time 2026-01-01T00:00:00Z; the current
// time is 2026-01-02T00:00:00Z (the captured_at of a seeded verification run without archive times); and the public material catalog cannot be fetched (the oracle only reaches
// loopback; here fetch fails like a refused connection).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { fileRegistry } from "../src/api/dependencies";
import type { EngineRequest } from "../src/engine/http";
import { readFileBytes } from "../src/engine/storage";
import { changeUserFiles } from "../src/engine/user_files";
import { withNewMaterialFields } from "./support/old_errors";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/extractor_materials/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = withNewMaterialFields(JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any);
const root = join(fixtures, "materials");

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const FILE_MTIME = 1767225600;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  await changeUserFiles(async (changes) => {
    for (const file of files(root)) {
      await changes.write(
        `materials/${relative(root, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)), FILE_MTIME,
      );
    }
  });
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function request(params: Record<string, string> | null): EngineRequest {
  return {
    method: "GET", path: "/api/extractor/gradient-card-materials", query: new URLSearchParams(params ?? {}),
    headers: new Headers(), body: null, signal: new AbortController().signal,
  };
}

const byDirectory = (items: { directory_name: string }[]) =>
  [...items].sort((a, b) => (a.directory_name < b.directory_name ? -1 : a.directory_name > b.directory_name ? 1 : 0));

it.each(expected.cases.map((c: { label: string }) => [c.label, c]) as [string, any][])("%s", async (_label, c) => {
  if (c.library === "missing") {
    await changeUserFiles(async (changes) => changes.removeDirectory("materials"));
  }
  const response = await handleRequest(request(c.params));
  expect(response.status).toBe(c.status);
  const text = String(response.body);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body = JSON.parse(text.replace(/\/api\/files\/[0-9a-f-]{32,36}/g, "/api/files/<id>")) as any;
  if (c.status === 422) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const strip = (detail: any[]) => detail.map(({ loc, msg, type }) => ({ loc, msg, type }));
    expect(strip(body.detail)).toEqual(strip(c.body.detail));
    return;
  }
  expect({ ...body, materials: byDirectory(body.materials) })
    .toEqual({ ...c.body, materials: byDirectory(c.body.materials) });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = JSON.parse(text) as { materials: any[] };
  for (const item of raw.materials) {
    for (const [key, file] of [["material_file_url", "material.json"], ["stage_a_params_url", "stage_A_parameters.json"]]) {
      const url = item[key!] as string | null;
      if (url === null) continue;
      const resolved = await fileRegistry.resolve(url.slice("/api/files/".length));
      expect(resolved, `${item.directory_name} ${key}`).not.toBeNull();
      expect(await readFileBytes(resolved!.path))
        .toEqual(new Uint8Array(readFileSync(join(root, item.directory_name, file!))));
    }
  }
});
