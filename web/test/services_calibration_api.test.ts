// SPDX-License-Identifier: AGPL-3.0-only
// Compares api/routers/calibration.ts with upstream ec3df716 (tests/fixtures/services/calibration/api.json from
// tools/oracle/gen_services_calibration_api.py), through the engine's handleRequest.
//
// Rules (those of the reference script, fixed before the first Web run; exact unless stated):
// - status code and JSON body; 422 bodies as loc, msg and type. In a 200 body, /api/files/<id> URLs are compared by
//   role (download, preview, layers in order), not by id;
// - each registered file: filename, ttl_seconds, lifecycle, is_public, purpose, first part of the owner id;
// - the download: 3MF by threemf_common.describe, ZIP by member names, order, method and member descriptions;
//   PNG files and members by decoded mode, size and pixel SHA-256;
// - Stats.increment calls; the number of registered files after the request.
// UUIDs inside the 3MF files are the fixed sequence of threemf_common (restarted per request); the clock is
// 2026-01-02 03:04:05. The single-stage kit itself (core/single_stage/kit.ts) is not merged yet: its success case
// is a todo, and the route answers 501 until then.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app.ts";
import { fileRegistry, workerPool } from "../src/api/dependencies.ts";
import { transaction } from "../src/engine/db.ts";
import type { RequestBody } from "../src/engine/http.ts";
import { readFileBytes } from "../src/engine/storage.ts";
import { decodePng } from "../src/lib/pillow_cover_ops.ts";
import { openZipFile } from "../src/lib/zip_file.ts";
import { Stats } from "../src/utils/stats.ts";
import { describePackage, fixedUuids, installMachineRegistry } from "./support/threemf_package.ts";

const state = vi.hoisted(() => ({ uuid4: null as null | (() => string) }));

vi.mock("../src/utils/bambu_3mf_writer.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils/bambu_3mf_writer.ts")>();
  return {
    ...original,
    exportSceneWithBambuMetadata: (options: any) =>
      original.exportSceneWithBambuMetadata({ ...options, uuid4: state.uuid4 ?? undefined }),
  };
});

const reference = JSON.parse(readFileSync(
  new URL("../../tests/fixtures/services/calibration/api.json", import.meta.url), "utf8",
)) as any;

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

function describePng(data: Uint8Array): any[] {
  const image = decodePng(data);
  return [image.mode, image.width, image.height, sha256(image.data as Uint8Array)];
}

async function describeFile(name: string, data: Uint8Array<ArrayBuffer>): Promise<any> {
  if (data[0] === 0x89 && data[1] === 0x50) return { png: describePng(data) };
  const lower = name.toLowerCase();
  if (lower.endsWith(".3mf")) return { package: await describePackage(data) };
  if (lower.endsWith(".zip")) {
    const archive = await openZipFile(new Blob([data]));
    const members: any[] = [];
    for (const info of archive.entries) {
      const content = await archive.read(info.name) as Uint8Array<ArrayBuffer>;
      const member: any = { name: info.name, method: info.method };
      if (info.name.toLowerCase().endsWith(".3mf")) member.package = await describePackage(content);
      else if (content[0] === 0x89 && content[1] === 0x50) member.png = describePng(content);
      else {
        member.size = content.length;
        member.sha256 = sha256(content);
      }
      members.push(member);
    }
    return { zip: members };
  }
  return { size: data.length, sha256: sha256(data) };
}

async function describeEntry(url: string): Promise<any> {
  expect(url.startsWith("/api/files/")).toBe(true);
  const entry = await fileRegistry.getEntry(url.slice("/api/files/".length));
  expect(entry).not.toBeNull();
  return {
    filename: entry!.filename,
    ttl_seconds: entry!.ttl_seconds,
    lifecycle: entry!.lifecycle,
    is_public: entry!.is_public,
    purpose: entry!.purpose,
    owner: entry!.session_id!.split(":")[0],
    ...(await describeFile(entry!.filename, await readFileBytes(entry!.path))),
  };
}

const URL_FIELDS = ["download_url", "preview_url", "kit_download_url", "manifest_url"];
const statsCalls: string[] = [];

async function send(item: any): Promise<any> {
  const body: RequestBody = { kind: "text", text: item.raw ?? JSON.stringify(item.body) };
  const headers = new Headers({ "content-type": "application/json" });
  const uuids = fixedUuids();
  state.uuid4 = uuids.next;
  try {
    const response = await handleRequest({
      method: "POST", path: item.path, query: new URLSearchParams(), headers, body,
      signal: new AbortController().signal,
    });
    return { status: response.status, body: JSON.parse(response.body as string) };
  } finally {
    state.uuid4 = null;
  }
}

beforeAll(() => {
  workerPool.start();
  installMachineRegistry();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 5));
  vi.spyOn(Stats, "increment").mockImplementation(async (key: string) => {
    statsCalls.push(key);
    return 1;
  });
});

afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("calibration routes match upstream", () => {
  for (const item of reference.cases) {
    if (item.name === "kit_two_colors") {
      it.todo(`${item.name}: needs generateSingleStageKit (core/single_stage/kit.ts, calibration-kit)`);
      it(`${item.name}: answers 501 until core/single_stage/kit.ts is merged`, async () => {
        const answer = await send(item);
        expect(answer.status).toBe(501);
        expect(answer.body.detail).toContain("core/single_stage/kit.ts");
      });
      continue;
    }
    it(item.name, async () => {
      statsCalls.length = 0;
      await fileRegistry.clearAll();
      const answer = await send(item);
      const body = answer.body;
      const files: any = {};
      if (answer.status === 200) {
        for (const field of URL_FIELDS) {
          if (body[field]) {
            files[field] = await describeEntry(body[field]);
            body[field] = `<${field}>`;
          }
        }
        if (body.layer_urls) {
          files.layer_urls = [];
          for (const url of body.layer_urls) files.layer_urls.push(await describeEntry(url));
          body.layer_urls = body.layer_urls.map((_: unknown, index: number) => `<layer ${index}>`);
        }
      }
      const registered = (await transaction("files", "readonly", (tx) => tx.getAll("files"))).length;

      expect(answer.status).toBe(item.status);
      expect(body).toEqual(item.response);
      if (item.files) expect(files).toEqual(item.files);
      expect(statsCalls).toEqual(item.stats);
      expect(registered).toBe(item.registered);
    }, 600_000);
  }
});
