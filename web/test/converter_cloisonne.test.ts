// SPDX-License-Identifier: AGPL-3.0-only
// Cloisonné through the routes with the real worker tasks, compared with the original: /preview, the upload of a
// custom wire map, then /generate, /generate-large-format or /generate-puzzle; and /batch.
// Reference: tools/oracle/gen_converter_cloisonne.py, which has the rules of the comparison (fixed before the Web
// results were seen). LUTManager.resolveSourceSelection knows one LUT, as in the generator. The tasks run in this
// thread, but their data is copied as for a Worker (runInline in api/worker_pool.ts).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry, workerPool } from "../src/api/dependencies";
import type { FormEntry, HttpResponse } from "../src/engine/http";
import { getEngineId, openFileWriter, readFileBytes } from "../src/engine/storage";
import { decodePng } from "../src/lib/pillow_cover_ops";
import { initImageCodec } from "../src/lib/pillow_open";
import { openZipFile } from "../src/lib/zip_file";
import { LUTManager } from "../src/utils/lut_manager";
import { installMachineRegistry } from "./support/threemf_package";

type Json = any;
const fixtures = new URL("../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("converter-cloisonne/cases.json", fixtures), "utf8"));
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** The temporary names of the uploads of a batch, in order. */
let uploadNames: string[] = [];

function upload(name: string): File {
  const data = name === "lines.svg" ? new TextEncoder().encode(reference.lines_svg)
    : readFileSync(new URL(`cloisonne_pipeline/${name}`, fixtures));
  return new File([new Uint8Array(data)], name, { type: "application/octet-stream" });
}

beforeAll(async () => {
  startApp();
  installMachineRegistry();
  await initImageCodec();
  const writer = await openFileWriter(`${getEngineId()}/${crypto.randomUUID()}${reference.lut_suffix}`);
  writer.write(new Uint8Array(readFileSync(new URL(reference.lut, fixtures))));
  await writer.close();
  vi.spyOn(LUTManager, "resolveSourceSelection").mockResolvedValue([writer.path, "rybw4"]);
  const submit = workerPool.submit.bind(workerPool);
  vi.spyOn(workerPool, "submit").mockImplementation(((name: string, payload: Json, options: Json) => {
    if (name === "converter.batch_item") uploadNames.push(payload.image_path.split("/").at(-1));
    return (submit as (...args: unknown[]) => unknown)(name, payload, options);
  }) as never);
});

const post = (path: string, body: { kind: "form"; entries: FormEntry[] } | { kind: "text"; text: string }) =>
  handleRequest({
    method: "POST", path: `/api/convert/${path}`, query: new URLSearchParams(),
    headers: new Headers(body.kind === "text" ? { "content-type": "application/json" } : {}), body,
    signal: new AbortController().signal,
  });
const form = (fields: object, files: FormEntry[]) =>
  ({ kind: "form" as const, entries: [...Object.entries(fields).map(([k, v]): FormEntry => [k, String(v)]), ...files] });
const parse = (response: HttpResponse): Json => JSON.parse(response.body as string);

const stem = (name: string) => name.replace(/(?<=.)\.[^.]*$/, "");
function maskUploads(text: string): string {
  uploadNames.forEach((name, i) => { text = text.replaceAll(name, `<image${i}>`); });
  uploadNames.forEach((name, i) => { text = text.replaceAll(stem(name), `<image${i}>`); });
  uploadNames.forEach((name, i) => {
    text = text.replaceAll(`"${stem(name).replace(/^tmp[a-zA-Z0-9]{4,12}_/, "")}_Lumina_`, `"<image${i}>_Lumina_`);
  });
  return text;
}

function norm(value: Json, key: string | null = null): Json {
  if (key === "performance_timing" && value) return { $keys: Object.keys(value).sort() };
  if (typeof value === "string") {
    if (value.startsWith("/api/files/")) return "<file>";
    return value.startsWith("/") || value.startsWith(`${getEngineId()}/`) ? "<path>" : maskUploads(value);
  }
  if (Array.isArray(value)) return value.map((item) => norm(item));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, norm(v, k)]));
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
    const name = maskUploads(info.name);
    if (name.endsWith(".3mf")) {
      entries.push({ name, package: await describePackage(content) });
    } else if (content[0] === 0x89 && content[1] === 0x50) {
      const image = decodePng(content);
      entries.push({ name, png: [image.mode, image.width, image.height, sha256(image.data as Uint8Array)] });
    } else {
      const masked = maskUploads(new TextDecoder("utf-8", { fatal: true }).decode(content)
        .replace(TITLE_RE, "$1<masked>").replace(SOURCE_RE, "$1<source>\""));
      const text = masked.replace(UUID_RE, (found) => {
        const id = found.toLowerCase();
        if (!uuids.has(id)) uuids.set(id, `<uuid${uuids.size}>`);
        return uuids.get(id)!;
      });
      const size = [...text].length;
      entries.push({ name, size, sha256: sha256(new TextEncoder().encode(text)), text: size <= 2000 ? text : null });
    }
  }
  return entries;
}

const read = async (url: string) =>
  readFileBytes((await fileRegistry.resolve(url.split("/").at(-1)!))!.path);

async function run(c: Json): Promise<Json> {
  uploadNames = [];
  const record: Json = {};
  let response: HttpResponse;
  if (c.route === "batch") {
    response = await post("batch", form({ ...reference.batch, ...c.form },
      c.images.map((name: string): FormEntry => ["images", upload(name)])));
  } else {
    const params = { ...reference.base, ...c.params };
    const fields = Object.fromEntries(["target_width_mm", ...Object.keys(reference.base)].map((key) => [key, params[key]]));
    const preview = await post("preview", form(fields, [["image", upload(c.image)]]));
    expect(preview.status, preview.body as string).toBe(200);
    const sid = parse(preview).session_id;
    if (c.wire_map) {
      const wireMap = await post("upload-cloisonne-wire-map",
        form({ session_id: sid }, [["wire_map", upload(c.wire_map)]]));
      record.wire_map_response = norm(parse(wireMap));
    }
    const body = c.route === "generate" ? params : { ...c.request, params };
    response = await post(c.route, { kind: "text", text: JSON.stringify({ session_id: sid, params: body }) });
  }
  const result = parse(response);
  Object.assign(record, { status: response.status, response: norm(result) });
  if (response.status === 200) {
    record.file = await describePackage(await read(result.download_url));
    if (c.route === "generate" && result.preview_3d_url) {
      const glb = await read(result.preview_3d_url);
      record.glb = { size: glb.length, sha256: sha256(glb) };
    }
    if (c.route === "batch") {
      const glbs: Uint8Array[] = await Promise.all(result.preview_items.map((item: Json) => read(item.url)));
      record.glb = glbs.map((glb) => ({ size: glb.length, sha256: sha256(glb) }));
    }
  }
  return record;
}

test("there are references for every route", () => {
  expect(new Set(reference.cases.map((c: Json) => c.route)))
    .toEqual(new Set(["generate", "batch", "generate-large-format", "generate-puzzle"]));
});

test.each(reference.cases as Json[])("$name", { timeout: 120_000 }, async (c) => {
  const actual = JSON.parse(JSON.stringify(await run(c)));
  for (const key of ["wire_map_response", "status", "response", "file", "glb"]) {
    expect(actual[key] ?? null, key).toEqual(c[key] ?? null);
  }
});
