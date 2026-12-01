// SPDX-License-Identifier: AGPL-3.0-only
// A mirror of the public catalogs on this machine, and small packages for it. All data is made here.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { saveNpy } from "../../web/src/lib/npy";
import { type ZipInput, writeZip } from "../../web/src/lib/zip";

export const MIB = 1024 * 1024;
export const ROOT = "/public/v1";
export const LUT_CATALOG = "/luts/catalog.json";
export const MATERIAL_CATALOG = "/materials/catalog.json";

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
  /** Send this many bytes without keeping them in memory, at no more than about 1 Gbit/s. */
  stream?: { bytes: number; contentLength: boolean };
  /** Answer only after this promise resolves. */
  after?: Promise<unknown>;
  /** Without this, `Mirror.cors` decides. */
  cors?: boolean;
}

export interface MirrorRequest {
  method: string;
  /** Relative to `ROOT`, or the full path when it is somewhere else. */
  path: string;
  headers: IncomingHttpHeaders;
  /** Bytes of the streamed body that were written to the connection. */
  sent: number;
  /** The connection closed before the whole body was sent. */
  aborted: boolean;
  done: boolean;
}

export class Mirror {
  readonly requests: MirrorRequest[] = [];
  readonly files = new Map<string, Reply>();
  cors = true;
  /** Keeps the same address while the server is stopped. */
  private port = 0;
  private server: Server | null = null;

  /** `127.0.0.1` is another site than the app (`localhost`). */
  url(host = "127.0.0.1"): string {
    return `http://${host}:${this.port}${ROOT}`;
  }

  async start(): Promise<void> {
    const server = createServer((request, response) => {
      const fullPath = new URL(request.url!, "http://127.0.0.1").pathname;
      const path = fullPath.startsWith(`${ROOT}/`) ? fullPath.slice(ROOT.length) : fullPath;
      const record: MirrorRequest =
        { method: request.method!, path, headers: request.headers, sent: 0, aborted: false, done: false };
      this.requests.push(record);
      response.on("close", () => {
        record.aborted = !response.writableFinished;
        record.done = true;
      });
      response.on("error", () => undefined);
      void this.answer(record, response).catch(() => response.destroy());
    });
    await new Promise<void>((done, fail) => server.once("error", fail).listen(this.port, "127.0.0.1", done));
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    server?.closeAllConnections();
    await new Promise((done) => (server ? server.close(done) : done(null)));
  }

  /** The paths of the requests that match, in order. */
  paths(match: RegExp = /./): string[] {
    return this.requests.map(({ path }) => path).filter((path) => match.test(path));
  }

  count(path: string): number {
    return this.requests.filter((request) => request.path === path).length;
  }

  private async answer(record: MirrorRequest, response: ServerResponse): Promise<void> {
    const reply = this.files.get(record.path);
    if (reply?.cors ?? this.cors) response.setHeader("Access-Control-Allow-Origin", "*");
    if (record.method !== "GET" || !reply) return void response.writeHead(record.method === "GET" ? 404 : 405).end();
    await reply.after;
    const { stream, body = "" } = reply;
    for (const [name, value] of Object.entries(reply.headers ?? {})) response.setHeader(name, value);
    if (!stream) {
      const etag = reply.headers?.ETag;
      if (etag !== undefined && record.headers["if-none-match"] === etag) return void response.writeHead(304).end();
      const bytes = Buffer.from(body as string);
      response.writeHead(reply.status ?? 200, { "Content-Length": bytes.length }).end(bytes);
      return;
    }
    if (stream.contentLength) response.setHeader("Content-Length", stream.bytes);
    response.writeHead(reply.status ?? 200);
    const chunk = Buffer.alloc(MIB, " ");
    const start = Date.now();
    while (record.sent < stream.bytes && !response.destroyed) {
      const part = chunk.subarray(0, Math.min(chunk.length, stream.bytes - record.sent));
      const more = response.write(part);
      record.sent += part.length;
      if (!more) await Promise.race([once(response, "drain"), once(response, "close")]);
      const wait = start + record.sent / (125 * MIB) * 1000 - Date.now();
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    }
    response.end();
  }
}

// --- Packages ----------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

export const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

/** The same JSON text as `json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False)` for simple values. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const items = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Json)[key])}`);
  return `{${items.join(",")}}`;
}

export interface Resource {
  entry: Json;
  package: Uint8Array;
  /** The path of the package on the mirror. */
  path: string;
  /** SHA-256 of each file that the installation must save. */
  files: string[];
}

/** A catalog entry for changed package bytes, with the correct size and hash. */
export function withPackage(resource: Resource, bytes: Uint8Array): Resource {
  return {
    ...resource,
    package: bytes,
    entry: { ...resource.entry, package_bytes: bytes.length, package_sha256: sha256(bytes) },
  };
}

export const LUT_ID = "community/e2e-lut";
export const LUT_FILE = "payload/lut.npy";
export const LUT_MANIFEST = "lumina_lut_bundle.json";

/** A LUT with two colors. Each revision has another first color. */
export function lutEntries(revision: number): ZipInput[] {
  const lut = saveNpy({ dtype: "uint8", shape: [2, 3], data: Uint8Array.of(revision, 2, 3, 250, 251, 252) });
  const file = { role: "lut_file", path: LUT_FILE, sha256: sha256(lut), bytes: lut.length, content_hash: sha256(lut) };
  return [
    { name: LUT_MANIFEST, data: encode({ schema_version: "1.0", files: [file] }) },
    { name: LUT_FILE, data: lut },
  ];
}

export function makeLut(revision = 1, entries = lutEntries(revision)): Resource {
  const hash = sha256(lutEntries(revision)[1]!.data);
  const path = `/luts/packages/lut-${revision}.zip`;
  const entry = {
    lut_id: LUT_ID, revision_id: `rev-${revision}`, content_hash: hash, channel: "community", visibility: "public",
    local_path: "Community/E2E/lut.npy", display: { name: "E2E LUT" }, compatibility: {},
    package_url: path.slice(1),
  };
  return withPackage({ entry, package: new Uint8Array(), path, files: [hash] }, writeZip(entries));
}

export const MATERIAL_ID = "mat_e2e";
export const MATERIAL_DIR = "E2E Brand/PLA White";

export function materialFiles(revision: number): ZipInput[] {
  const directory = `materials/${MATERIAL_DIR}`;
  const archive = {
    schema_version: "1.1", brand: "E2E Brand", material_name: "PLA White",
    stage_a_params_file: "stage_A_parameters.json", created_at: "2026-01-01T00:00:00+00:00",
    material_summary: { estimated_rgb: [240, 241, revision], layer_height_mm: 0.08 }, fit_summary: {},
  };
  const parameters = {
    parameters: {
      channels: [{ color_name: "PLA White", E: [0.1, 0.2, 0.3], k: [1, 1.1, 1.2] }],
      substrates: [{ substrate_id: "white", C0: [1, 0.98, 0.97] }],
    },
  };
  return [
    { name: `${directory}/material.json`, data: encode(archive) },
    { name: `${directory}/stage_A_parameters.json`, data: encode(parameters) },
  ];
}

export function makeMaterial(revision = 1, extra: ZipInput[] = []): Resource {
  const files = materialFiles(revision);
  const roles = ["material_archive", "stage_a_parameters"];
  const records = files.map(({ name, data }, index) =>
    ({ path: name, role: roles[index], sha256: sha256(data), bytes: data.length, required: true }));
  // `material_content_hash_from_file_records`
  const lines = records.map((record) => `${record.path.split("/").at(-1)!}:${record.sha256}`);
  const path = `/packages/material-${revision}.zip`;
  const identity = {
    material_id: MATERIAL_ID, revision_id: `rev_${revision}`, content_hash: `sha256:${sha256(lines.join("\n"))}`,
    channel: "community", visibility: "public", local_directory: MATERIAL_DIR,
    display: { brand: "E2E Brand", material_name: "PLA White" }, compatibility: {},
  };
  const manifest = {
    kind: "lumina_material_bundle", schema_version: "2.0", packages: [{ ...identity, files: records }],
  };
  const bytes = writeZip([...files, ...extra, { name: "lumina_material_bundle.json", data: encode(manifest) }]);
  const entry = { ...identity, package_url: path.slice(1) };
  return withPackage({ entry, package: new Uint8Array(), path, files: records.map((record) => record.sha256) }, bytes);
}

/** Change the uncompressed size that the ZIP file declares for one entry, without changing its data. */
export function declareSize(archive: Uint8Array, name: string, size: number): Uint8Array {
  const result = Buffer.from(archive);
  let changed = 0;
  for (const [signature, sizeAt, nameAt] of [["PK\x03\x04", 22, 30], ["PK\x01\x02", 24, 46]] as const) {
    for (let at = result.indexOf(signature, 0, "latin1"); at >= 0; at = result.indexOf(signature, at + 1, "latin1")) {
      if (result.toString("utf8", at + nameAt, at + nameAt + name.length) !== name) continue;
      result.writeUInt32LE(size, at + sizeAt);
      changed += 1;
    }
  }
  if (changed !== 2) throw new Error(`Found ${changed} headers of ${name} instead of 2`);
  return result;
}

/** Put these LUTs and materials on the mirror, with their catalogs. */
export function publish(mirror: Mirror, luts: Resource[], materials: Resource[] = []): void {
  for (const resource of [...luts, ...materials]) mirror.files.set(resource.path, { body: resource.package });
  const generated = { schema_version: 1, generated_at: "2026-12-02T00:00:00Z" };
  const catalog = (key: string, resources: Resource[]): Reply => {
    const body = JSON.stringify({ ...generated, [key]: resources.map(({ entry }) => entry) });
    return { body, headers: { "Content-Type": "application/json", ETag: `"${sha256(body)}"` } };
  };
  mirror.files.set(LUT_CATALOG, catalog("items", luts));
  mirror.files.set(MATERIAL_CATALOG, catalog("materials", materials));
}

/** Put the preview of a LUT on the mirror. Returns the LUT with the hash of its preview. */
export function publishPreview(mirror: Mirror, lut: Resource, board: Json): Resource {
  const { lut_id, revision_id, content_hash } = lut.entry;
  const preview = { schema_version: 1, lut_id, revision_id, content_hash, display: { lut_board_preview: board } };
  const hash = sha256(canonicalJson(preview));
  mirror.files.set(`/luts/previews/${hash}.json`, { body: JSON.stringify(preview) });
  return { ...lut, entry: { ...lut.entry, preview_sha256: hash } };
}
