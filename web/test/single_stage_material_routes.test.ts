// SPDX-License-Identifier: AGPL-3.0-only
// The material-workbench routes of api/routers/single_stage.py (/material-recipe-preview, /generate-material-swatch,
// /material-solver-caches, /material-solver-cache/*, /material-solver-runtime/*, /material-gamut/*,
// /material-cache/overview, /material-dynamic-cache/*) against tests/fixtures/single_stage_material_routes/routes.json
// (tools/oracle/gen_single_stage_material_routes.py: upstream's routes through TestClient, generated once). The
// material library is tests/fixtures/material_solver/materials, written to the user's files as "materials/".
//
// Pass criteria, fixed with the reference and before the routes were written (level E):
// - Every record runs through the app (handleRequest) in order, in one engine, so later requests see the caches
//   that earlier ones built, as in the reference.
// - The status is identical. A list detail (request validation) is compared as loc, msg and type; every other body
//   is compared in full (strings, integers and floats exactly) after the same masking as the reference: cache ids
//   (palette_hash values that are not the palette JSON), built_at, build_time_seconds, cache_file_size_bytes (the
//   .npz bytes differ by design, see core/material_cache.ts), the elapsed time and message of a dynamic-cache build,
//   a saved catalog's size and time, and file ids in download and preview URLs.
// - A swatch's download URL must resolve to a 3MF (ZIP) file and its preview URL to a PNG.
// Not in the reference (checked here only): a request cancelled while it waits for the material-compute slot
// gives 499 {"detail": "Request cancelled"}.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { fileRegistry, workerPool } from "../src/api/dependencies";
import type { EngineRequest, FormEntry } from "../src/engine/http";
import { readFileBytes } from "../src/engine/storage";
import { changeUserFiles } from "../src/engine/user_files";
import { installMachineRegistry } from "./support/threemf_package";
import { currentErrors } from "./support/old_errors";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/", import.meta.url));
const { records } = currentErrors(JSON.parse(
  readFileSync(join(fixtures, "single_stage_material_routes/routes.json"), "utf8"),
) as { records: any[] }, { stage: "extractor" });
const library = join(fixtures, "material_solver/materials");

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

beforeAll(async () => {
  // The printer profiles of the swatch 3MF (published site data in the app).
  installMachineRegistry();
  workerPool.start();
  await changeUserFiles(async (changes) => {
    for (const file of files(library)) {
      await changes.write(`materials/${relative(library, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)));
    }
  });
});

const MASKED_KEYS = new Set(["built_at", "build_time_seconds", "cache_file_size_bytes"]);

/** The masking of gen_single_stage_material_routes.py. */
function mask(value: any, key: string | null = null): any {
  if (Array.isArray(value)) return value.map((item) => mask(item));
  if (value !== null && typeof value === "object") {
    const out: any = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(v, k)]));
    if (out.built === true && "elapsed_seconds" in out) {
      out.elapsed_seconds = "<varies>";
      out.message = String(out.message).replace(/in [0-9.]+s$/, "in <varies>s");
    }
    if (out.catalog !== null && typeof out.catalog === "object") out.catalog = "<saved file>";
    return out;
  }
  if (key !== null && MASKED_KEYS.has(key) && value !== null) return "<varies>";
  if (key === "palette_hash" && typeof value === "string" && !value.startsWith("[")) return "<cache id>";
  if ((key === "download_url" || key === "preview_url") && typeof value === "string") {
    return value.replace(/\/api\/files\/[0-9a-f-]+$/, "/api/files/<id>");
  }
  return value;
}

function request(record: any, signal = new AbortController().signal): EngineRequest {
  const base = { path: `/api/extractor${record.route}`, query: new URLSearchParams(), signal };
  if (record.method === "GET") return { ...base, method: "GET", headers: new Headers(), body: null };
  if (record.json !== undefined) {
    return {
      ...base, method: "POST", headers: new Headers({ "content-type": "application/json" }),
      body: { kind: "text", text: JSON.stringify(record.json) },
    };
  }
  const entries: FormEntry[] = Object.entries((record.form ?? {}) as Record<string, string>);
  return { ...base, method: "POST", headers: new Headers(), body: { kind: "form", entries } };
}

async function resolved(url: string): Promise<Uint8Array> {
  const entry = await fileRegistry.resolve(url.slice("/api/files/".length));
  expect(entry, url).not.toBeNull();
  return readFileBytes(entry!.path);
}

it.each(records.map((r) => [r.label, r]))("%s", async (_label, record) => {
  const response = await handleRequest(request(record));
  const body = JSON.parse(String(response.body));
  expect(response.status, String(response.body).slice(0, 500)).toBe(record.status);
  if (Array.isArray(record.body.detail)) {
    const strip = (detail: any[]) => detail.map(({ loc, msg, type }) => ({ loc, msg, type }));
    expect(strip(body.detail)).toEqual(strip(record.body.detail));
    return;
  }
  expect(mask(body)).toEqual(record.body);
  if (record.route === "/generate-material-swatch" && record.status === 200) {
    const model = await resolved(body.download_url);
    expect([...model.slice(0, 2)]).toEqual([0x50, 0x4b]);
    const preview = await resolved(body.preview_url);
    expect([...preview.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  }
}, 600_000);

it("a request cancelled while waiting for the material-compute slot gives 499", async () => {
  const dynamic = {
    material_directory_names: JSON.stringify(["PLA White", "PLA Red", "Brand/PLA Blue"]), layer_mode: "dynamic",
    min_layer_count: "5", max_layer_count: "6", layer_height_mm: "0.08", substrate: "white",
    backing_material_directory_name: "PLA White",
  };
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const realSubmit = workerPool.submit.bind(workerPool);
  const submit = vi.spyOn(workerPool, "submit").mockImplementation((async (name: string, ...rest: any[]) => {
    if (name === "material_workbench.material_cache_delete") {
      await held;
      return false;
    }
    return (realSubmit as any)(name, ...rest);
  }) as any);
  try {
    const busy = handleRequest(request({ route: "/material-dynamic-cache/delete", method: "POST", form: dynamic }));
    await vi.waitFor(() => expect(submit).toHaveBeenCalled());
    const controller = new AbortController();
    const waiting = handleRequest(request({
      route: "/material-gamut/coverage", method: "POST", form: { ...dynamic, max_points: "128" },
    }, controller.signal));
    controller.abort();
    const cancelled = await waiting;
    expect(cancelled.status).toBe(499);
    expect(JSON.parse(String(cancelled.body))).toEqual({ detail: "Request cancelled" });
    release();
    expect((await busy).status).toBe(200);
  } finally {
    release();
    submit.mockRestore();
  }
});
