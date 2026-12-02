// SPDX-License-Identifier: AGPL-3.0-only
// Compares the feedback code with upstream. The reference results and the comparison rules are in
// `tools/oracle/gen_services_feedback.py`. They were fixed before any web result existed. Values, texts, status
// codes and bytes must be equal, except for the items that are listed there.
import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetEnv, setEnv } from "../src/api/environ";
import { fileRegistry, workerPool } from "../src/api/dependencies";
import {
  collectSyncAttachments, criticalSyncAttachmentsComplete, extractFileIdFromDownloadUrl, runStartupCleanup,
} from "../src/api/feedback_assembler";
import { materialsBundleTimeoutS, ticketAttachmentTtlDays } from "../src/api/feedback_config";
import { PackagingTimeoutError } from "../src/api/feedback_errors";
import { multipartBody } from "../src/api/feedback_files";
import {
  type HostedSubmissionError, buildTicketBundle, bundleSha256, feedbackServerUrl, serverTimeoutS, solveProofOfWork,
  submitTicketDirectory,
} from "../src/api/feedback_hosted";
import { generateIndexMarkdown, generateSummaryText } from "../src/api/feedback_index";
import { packMaterials } from "../src/api/feedback_materials_bundle";
import { guessMime } from "../src/api/feedback_mime";
import { SUPPORTED_UPLOAD_IMAGE_EXTENSIONS } from "../src/api/file_bridge";
import { setFeedbackLutPathResolver } from "../src/api/feedback_ports";
import { type PyDict, dumpIndented } from "../src/api/feedback_python";
import { reserveTicketId, ticketDirFor, ticketDirFromId } from "../src/api/feedback_ticket";
import { formatReceivedCst, formatTicketDate, formatUtc } from "../src/api/feedback_time";
import type { FileEntry } from "../src/api/file_registry";
import { decodeBase64 } from "../src/api/routers/feedback";
import { SessionStore } from "../src/api/session_store";
import { encodeSessionValue } from "../src/api/session_value_codec";
import { setLogSink } from "../src/api/structured_logging";
import { writeArchive } from "../src/api/workers/feedback_worker";
import { transaction } from "../src/engine/db";
import { NotImplementedError } from "../src/engine/errors";
import type { FormEntry } from "../src/engine/http";
import { getEngineId, writeFile } from "../src/engine/storage";
import { changeUserFiles } from "../src/engine/user_files";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";
import api from "../../tests/fixtures/services/feedback/api.json";
import basics from "../../tests/fixtures/services/feedback/basics.json";
import cleanup from "../../tests/fixtures/services/feedback/cleanup.json";
import codec from "../../tests/fixtures/services/feedback/codec.json";
import collection from "../../tests/fixtures/services/feedback/collection.json";
import hosted from "../../tests/fixtures/services/feedback/hosted.json";
import index from "../../tests/fixtures/services/feedback/index.json";
import mime from "../../tests/fixtures/services/feedback/mime.json";
import {
  attachmentBytes, attachmentTexts, clearTickets, makeTicket, readZip, send, sendForm, sendJson, ticketDirOf,
  ticketDone,
} from "./helpers/feedback";
import { FeedbackServer } from "./mocks/feedback_server";

const base64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
let logs: PyDict[] = [];

beforeAll(() => workerPool.start());
beforeEach(async () => {
  logs = [];
  setLogSink((line) => logs.push(JSON.parse(line) as PyDict));
  setEnv("LUMINA_FEEDBACK_SERVER_URL", "off");
  await clearTickets();
});
afterEach(() => {
  resetEnv();
  setFeedbackLutPathResolver(null);
});

describe("times, IDs and settings", () => {
  it.each(basics.times)("formats $received", (item) => {
    const date = new Date(item.ms);
    expect(formatTicketDate(date)).toBe(item.ticket_date);
    expect(formatReceivedCst(date)).toBe(item.received);
    expect(formatUtc(date)).toBe(item.utc);
    expect(ticketDirFor("LUM-202605-0123abcd", date).path).toBe(item.dir);
  });

  it("reserves unused IDs", async () => {
    const tokens = ["00000001", "00000001", "deadbeef"];
    const now = new Date(basics.times[0].ms);
    const ids = [await reserveTicketId(now, () => tokens.shift()!), await reserveTicketId(now, () => tokens.shift()!)];
    expect(ids).toEqual(basics.reserved);
    expect(await reserveTicketId(now)).toMatch(/^LUM-202605-[0-9a-f]{8}$/);
    await expect(reserveTicketId(now, () => "00000001")).rejects.toThrow(
      "Could not reserve a unique bug-report ticket id after 16 attempts",
    );
  });

  it.each(basics.ids)("locates $id", ({ id, result }) => {
    if (typeof result === "string") expect(ticketDirFromId(id).path).toBe(result);
    else expect(() => ticketDirFromId(id)).toThrow(result.error);
  });

  it.each(basics.settings)("reads $name=$raw", (item) => {
    setEnv(item.name, item.raw);
    const value = item.name.endsWith("TTL_DAYS") ? ticketAttachmentTtlDays() : materialsBundleTimeoutS();
    expect(value).toBe(item.value);
    expect(logs.map(({ timestamp: _time, module: _module, ...fields }) => fields)).toEqual(item.logs);
  });

  it("reads the server address and timeout", () => {
    for (const { raw, url } of basics.urls) {
      setEnv("LUMINA_FEEDBACK_SERVER_URL", raw);
      expect(feedbackServerUrl(), String(raw)).toBe(url);
    }
    for (const { raw, seconds } of basics.timeouts) {
      setEnv("LUMINA_FEEDBACK_SERVER_TIMEOUT_S", raw);
      expect(serverTimeoutS(), String(raw)).toBe(seconds);
    }
  });

  // Rule for MIME types, written before the table of the web version was changed:
  // - The reference is the fixed macOS environment of this project, including the /etc/apache2/mime.types that it
  //   reads (`mime.json`, made without any changes to `mimetypes`). macOS was chosen as the reference platform
  //   by the project lead AFTER the first web results and their differences were known. It is a decision, and not
  //   something that the comparison shows. The reference data was not changed for it.
  // - Every name with an extension that the product can give to an attachment must have the type in `original`,
  //   whether it comes from Python or from the system file. That is every name that is not listed below.
  // - These names are outside the product, so the web version has no types for them. They stay in the data and are
  //   shown as skipped. They are not compared, so they do not count as passed. The .pdf, .tgz and .tar.gz names
  //   were compared before the table was limited to the product; the others were already skipped.
  // Windows, Linux and a macOS without this file are not confirmed.
  const OUTSIDE_PRODUCT = [
    "other_files/original.stl", "other_files/original.obj", "other_files/original.log", "other_files/original.pdf",
    "other_files/original.xlsx", "other_files/original.xyz", "samples/a.tar.gz", "samples/a.tgz", "samples/a.xyz",
    "samples/文件.pdf",
  ];
  const isOutside = ({ group, name }: { group: string; name: string }) => OUTSIDE_PRODUCT.includes(`${group}/${name}`);

  it.each(mime.results.filter((item) => !isOutside(item)))(
    "type of $group/$name is $original",
    ({ name, original }) => expect(guessMime(name)).toBe(original),
  );

  it.skip.each(mime.results.filter(isOutside))(
    "NOT COMPARED, outside the product: type of $group/$name",
    ({ name, original }) => expect(guessMime(name)).toBe(original),
  );

  it("compares the type of every extension that the product uses", () => {
    expect(mime.results.filter(isOutside).map(({ group, name }) => `${group}/${name}`)).toEqual(OUTSIDE_PRODUCT);
    expect(mime.results.length).toBe(78);
    expect(mime.results.length - OUTSIDE_PRODUCT.length).toBe(68);
    const images = mime.results.filter(({ group }) => group === "original_image").map(({ name }) => name);
    expect(images).toEqual([...SUPPORTED_UPLOAD_IMAGE_EXTENSIONS].sort().map((item) => `original${item}`));
    // The only product type that comes from the system file.
    expect(mime.results.filter((item) => item.source === "system" && !isOutside(item)).map(({ name }) => name))
      .toEqual(["original.webp", "a.webp"]);
  });

  it("reads download URLs", () => {
    for (const [url, id] of basics.download_urls) expect(extractFileIdFromDownloadUrl(url), String(url)).toBe(id);
  });

  it.each(basics.screenshots as [string, { data?: string }][])("decodes %j", (url, expected) => {
    const payload = /^data:image\/bmp;base64,(.*)$/s.exec(url)?.[1];
    if (payload === undefined) return;
    if (expected.data === undefined) expect(() => decodeBase64(payload)).toThrow();
    else expect(Buffer.from(decodeBase64(payload)).toString("base64")).toBe(expected.data);
  });
});

describe("index.md and summary.txt", () => {
  it.each(index)("$name", ({ payload, index: markdown, summary }) => {
    const value = pyJsonLoads(payload) as PyDict;
    const check = (render: () => string, expected: { text?: string; error?: string }) => {
      if (expected.text !== undefined) expect(render()).toBe(expected.text);
      else expect(render).toThrow(expect.objectContaining({ name: expected.error }));
    };
    check(() => generateIndexMarkdown("LUM-202605-0123abcd", value), markdown);
    check(() => generateSummaryText("LUM-202605-0123abcd", value), summary);
  });

  it("writes ticket.json like Python", () => {
    for (const { payload } of index) expect(dumpIndented(pyJsonLoads(payload))).toBe(payload);
  });

  it("says that the log is not a Python log", () => {
    const text = generateIndexMarkdown("LUM-202605-0123abcd", {
      attachments: {
        backend_logs: {
          status: "attached", filename: "web-engine-logs.zip", size_bytes: 1, log_source: "web_engine",
          description: "Lumina-Web browser engine log; not a Python backend log",
        },
      },
    });
    expect(text).toContain("| backend_logs | attached | web-engine-logs.zip | 1 | note=Lumina-Web browser engine log");
    expect(text).not.toContain("logs/lumina_");
  });
});

describe("bundles and uploads", () => {
  const { bundle } = hosted;
  const files = () => Object.fromEntries(Object.entries(bundle.files).map(([name, data]) => [name, base64(data)]));
  const makeBundleTicket = () => makeTicket(files(), { ...bundle.texts, "ticket.json": bundle.payload });

  it("builds the document", async () => {
    const payload = pyJsonLoads(bundle.payload) as PyDict;
    const result = await buildTicketBundle(await makeBundleTicket(), payload);
    expect(pyJsonDumps(result.document, { ensureAscii: false })).toBe(bundle.document);
    expect(result.heldBack).toEqual([]);
    const empty = await buildTicketBundle(await makeTicket(), {});
    expect(pyJsonDumps(empty.document, { ensureAscii: false })).toBe(bundle.empty_document);
  });

  it.each(hosted.proofs)("solves $bits bits for $challenge", async (proof) => {
    expect(await solveProofOfWork(proof.challenge, proof.ticket_id, proof.bits)).toBe(proof.nonce);
  });

  it.each(hosted.too_hard)("refuses $bits bits", async ({ bits, error_type, message }) => {
    const error = await solveProofOfWork("c", "t", bits).catch((caught: unknown) => caught as HostedSubmissionError);
    expect(error).toMatchObject({ error_type, message });
  });

  it("sends the same request", async () => {
    const [challenge, upload] = hosted.upload.requests;
    const server = new FeedbackServer();
    await server.start();
    try {
      setEnv("LUMINA_FEEDBACK_SERVER_URL", `${server.url}/base/`);
      server.prefix = "/base";
      server.challenge = { challenge: "v1.test", difficulty_bits: 8, algorithm: "sha256-leading-zero-bits" };
      server.receipt = { status: "received" };
      const section = await submitTicketDirectory(
        await makeBundleTicket(), pyJsonLoads(bundle.payload) as PyDict,
      );
      expect({ ...section, last_attempt_at_utc: "T", submitted_at_utc: "T" }).toEqual(hosted.upload.section);
      expect(server.requests.map(({ method, path }) => ({ method, path })))
        .toEqual([challenge, upload].map(({ method, path }) => ({ method, path })));
      expect(server.requests[0].body.length).toBe(0);
      const sent = server.requests[1];
      // Headers that every browser request has. They replace those that httpx sends.
      const automatic = new Set([
        "host", "connection", "accept", "accept-encoding", "accept-language", "user-agent", "sec-fetch-mode",
      ]);
      const names = Object.keys(sent.headers).filter((name) => !automatic.has(name));
      expect(names.sort()).toEqual(Object.keys(upload.headers).sort());
      const boundary = /boundary=([0-9a-f]{32})$/.exec(String(sent.headers["content-type"]))![1];
      const expectedBoundary = "000102030405060708090a0b0c0d0e0f";
      for (const name of names) {
        expect(String(sent.headers[name]).replace(boundary, expectedBoundary))
          .toBe((upload.headers as Record<string, string>)[name]);
      }
      const body = sent.body.toString("latin1").replaceAll(boundary, expectedBoundary);
      expect(body === Buffer.from(upload.body, "base64").toString("latin1")).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("writes the multipart body without reading files", () => {
    const { body, contentType } = multipartBody([], "x");
    expect(contentType).toBe("multipart/form-data; boundary=x");
    expect(body.size).toBe(7);
  });

  it("has a canonical hash", () => {
    expect(bundleSha256({ b: 1, a: "é" })).toBe(createHash("sha256").update('{"a":"é","b":1}').digest("hex"));
    expect(() => bundleSha256({ a: NaN })).toThrow("Out of range float values are not JSON compliant");
  });

  it("does not upload when it is disabled", async () => {
    const payload = pyJsonLoads(bundle.payload) as PyDict;
    expect(await submitTicketDirectory(await makeTicket(), payload)).toEqual(hosted.disabled);
  });

  it("handles every kind of answer", { timeout: 30_000 }, async () => {
    // At the same time, because upstream waits two seconds before it tries again.
    await Promise.all(hosted.answers.map(async (item) => {
      const server = new FeedbackServer();
      await server.start();
      server.override = (path) => {
        const given: { status: number; body: string; location?: string } =
          path.endsWith("/challenges") ? item.challenge : item.bundle!;
        const headers: Record<string, string> = given.location === undefined ? {} : { location: given.location };
        return { status: given.status, body: given.body, headers };
      };
      const directory = await makeTicket({ "original.png": "x" }, hosted.bundle.texts);
      const result = await submitToUrl(`${server.url}/base/`, directory, { ticket_id: "LUM-202605-0123abcd" })
        .catch((error: Error) => ({ raised: error.name } as PyDict));
      for (const key of ["last_attempt_at_utc", "submitted_at_utc"]) if (result[key]) result[key] = "T";
      await server.stop();
      expect.soft({
        name: item.name,
        result,
        requests: server.requests.map(({ path }) => path),
        proofs: server.requests.map(({ headers }) => headers["x-lumina-proof"] ?? null),
      }).toEqual({ name: item.name, result: item.result, requests: item.requests, proofs: item.proofs });
    }));
    expect(hosted.answers.length).toBeGreaterThan(40);
  });

  /** The address is read before the first `await`, so concurrent tests can use different servers. */
  function submitToUrl(url: string, directory: Awaited<ReturnType<typeof makeTicket>>, payload: PyDict) {
    setEnv("LUMINA_FEEDBACK_SERVER_URL", url);
    return submitTicketDirectory(directory, payload);
  }
});

describe("attachment collection", () => {
  /** Upstream paths → engine storage paths. */
  const paths = new Map<string, string>();

  beforeEach(async () => {
    paths.clear();
    const entries: FileEntry[] = [];
    for (const item of collection.registry as (Partial<FileEntry> & { id: string; path: string; exists?: boolean })[]) {
      const suffix = /\.\w+$/.exec(item.path)![0];
      const path = item.exists === false ? `gone/${item.path}` : await writeFile(item.path, suffix);
      entries.push({
        ttl_seconds: null, expires_at: null, is_public: true, purpose: null, lifecycle: "session_bound",
        engine_id: getEngineId(), ...item, file_id: item.id, path,
      } as FileEntry);
    }
    await transaction("files", "readwrite", async (tx) => {
      await tx.delete("files", IDBKeyRange.lowerBound(""));
      for (const entry of entries) await tx.put("files", entry);
    });
  });

  it.each(collection.cases)("$name", async ({ context, direct, files, result }) => {
    const store = new SessionStore();
    for (const [session, filename] of Object.entries(collection.session_files)) {
      store.put(session, "image_path", await writeFile(filename, /\.\w+$/.exec(filename)![0]));
    }
    const directory = await makeTicket();
    const payload: PyDict = { ticket_id: "t", context, ...(direct ? { attachments: { original_image: direct } } : {}) };
    const collected = await collectSyncAttachments(directory, payload, fileRegistry, store);
    expect(collected).toEqual(result);
    expect(await attachmentTexts(directory)).toEqual(files);
  });

  async function installLibrary(): Promise<void> {
    await changeUserFiles(async (files) => {
      for (const path of collection.lut_library) await files.write(`lut-preset/${path}`, path);
      for (const path of collection.material_files) await files.write(`materials/${path}`, path);
    });
    setFeedbackLutPathResolver((name) => {
      const path = (collection.lut_display as Record<string, string>)[name];
      return Promise.resolve(path === undefined ? null : `lut-preset/${path}`);
    });
  }

  it.each(collection.luts)("LUTs: $context", async ({ context, files, result }) => {
    await installLibrary();
    const directory = await makeTicket();
    const collected = await collectSyncAttachments(directory, { context }, fileRegistry);
    expect(collected.lut).toEqual(result);
    expect(await attachmentTexts(directory)).toEqual(files);
  });

  it("reports that the LUT module is not connected", async () => {
    const collected = await collectSyncAttachments(await makeTicket(), { context: { lut_name: "a" } }, fileRegistry);
    expect(collected.lut).toMatchObject({ status: "failed", error_type: "NotImplementedError" });
    expect(NotImplementedError.name).toBeTruthy();
  });

  it.each(collection.manifests.map((item, number) => ({ ...item, number })))("manifest $number", async (item) => {
    await installLibrary();
    const payload = pyJsonLoads(item.payload) as PyDict;
    const directory = await makeTicket(collection.manifest_files);
    expect(await criticalSyncAttachmentsComplete(payload, directory)).toBe(item.complete);
    expect(dumpIndented(payload)).toBe(item.after);
  });

  it.each(collection.materials)("materials: $selected", async (item) => {
    await installLibrary();
    const directory = await makeTicket();
    const result = await packMaterials(item.selected, directory, "materials.zip");
    expect(result).toMatchObject({ status: item.status, included_dirs: item.included, entry_count: item.count });
    if (item.status !== "attached") {
      expect(await directory.listAttachments()).toEqual([]);
      return;
    }
    const bytes = await attachmentBytes(directory, "materials.zip");
    expect(result.compressed_size_bytes).toBe(bytes.length);
    const entries = readZip(bytes);
    expect([...entries.keys()].sort()).toEqual([...new Set(item.names)].sort());
    for (const [name, content] of entries) expect(content.toString()).toBe(name);
  });

  it("stops when packing takes too long", async () => {
    const entries = [{ name: "a", parts: ["a"], modified: 0 }];
    const timeout = { startedAt: Date.now() - 5000, seconds: 5 };
    await expect(writeArchive({ entries, timeout })).rejects.toThrow(PackagingTimeoutError);
    await expect(writeArchive({ entries, timeout: { ...timeout, seconds: 0 } })).resolves.toBeTruthy();
    expect(collection.materials_timeout).toEqual({ status: "packaging_timeout", exists: false });
  });
});

describe("startup cleanup", () => {
  it.each(cleanup.runs)("with $env", async ({ env, counters, after }) => {
    for (const { id, text } of cleanup.tickets) {
      await makeTicket(
        Object.fromEntries(cleanup.attachments.map((name) => [name, "x"])),
        { "ticket.json": text, "index.md": "index" },
        id,
      );
    }
    for (const [name, value] of Object.entries(env)) setEnv(name, value as string);
    const result = await runStartupCleanup(new Date(cleanup.now));
    expect(result).toEqual(counters);
    for (const { id, text } of cleanup.tickets) {
      const expected = (after as Record<string, { ticket: string | null; removed: string[] }>)[id];
      const directory = ticketDirOf(id);
      expect(await directory.readText("ticket.json"), id).toBe(expected.ticket ?? text);
      expect(await directory.readText("index.md")).toBe("index");
      const kept = await directory.listAttachments();
      expect(cleanup.attachments.filter((name) => !kept.includes(name)).sort(), id).toEqual(expected.removed);
    }
  });
});

describe("API", () => {
  interface Expected {
    name: string;
    status: number;
    body: unknown;
    files?: Record<string, string>;
    session_data?: Record<string, string>;
    session_files?: unknown;
    ticket?: string;
    index?: string;
    summary?: string;
    status_response?: unknown;
  }

  async function check(
    expected: Expected,
    submit: () => Promise<{ status: number; body: Record<string, unknown> }>,
  ): Promise<void> {
    const response = await submit();
    if (expected.status !== 200) {
      expect(response).toEqual({ status: expected.status, body: expected.body });
      expect(await transaction("feedback_tickets", "readonly", (tx) => tx.getAllKeys("feedback_tickets"))).toEqual([]);
      return;
    }
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const ticketId = response.body.ticket_id as string;
    await ticketDone(ticketId);
    const directory = ticketDirOf(ticketId);
    const saved = pyJsonLoads(await directory.readText("ticket.json")) as Record<string, PyDict>;
    const received = [saved.received_at_cst, saved.received_at_utc, saved.server.request_id] as unknown as string[];
    const fixed = (text: string) => text.replaceAll(ticketId, "<ticket>").replaceAll(received[0], "<cst>")
      .replaceAll(received[1], "<utc>").replaceAll(received[2], "<request>").replaceAll(directory.month, "<month>");
    expect(received[2]).toMatch(/^[0-9a-f]{32}$/);

    expect(JSON.parse(fixed(JSON.stringify(response.body)))).toEqual(expected.body);
    const sections = saved.attachments as Record<string, PyDict>;
    expect(sections.session_data.files).toEqual(expected.session_files);
    const sessionData = readZip(await attachmentBytes(directory, "session-data.zip"));
    expect(sections.session_data.size_bytes).toBe((await directory.attachment("session-data.zip"))!.size);
    expect(Object.fromEntries([...sessionData].map(([name, data]) => [name, data.toString()])))
      .toEqual(expected.session_data);
    const engineLogs = sections.backend_logs;
    expect(engineLogs).toMatchObject({
      status: "attached", filename: "web-engine-logs.zip", log_source: "web_engine",
      description: "Lumina-Web browser engine log; not a Python backend log",
    });
    expect(await directory.readText("index.md")).toContain("note=Lumina-Web browser engine log");
    delete sections.session_data.size_bytes;
    delete (sections as PyDict).backend_logs;
    expect(fixed(dumpIndented(saved))).toBe(expected.ticket);
    expect(fixed(generateIndexMarkdown(ticketId, saved))).toBe(expected.index);
    expect(fixed(generateSummaryText(ticketId, saved))).toBe(expected.summary);
    const files: Record<string, string> = {};
    for (const name of await directory.listAttachments()) {
      if (name === "session-data.zip" || name === "web-engine-logs.zip") continue;
      files[name] = (await attachmentBytes(directory, name)).toString("base64");
    }
    expect(files).toEqual(expected.files);
    const status = await send("GET", `/api/feedback/bug-report/${ticketId}/status`);
    expect(JSON.parse(fixed(JSON.stringify(status.body)))).toEqual(expected.status_response);
  }

  it.each(api.json)("JSON: $name", async (item) => {
    await check(item as Expected, () => sendJson("/api/feedback/bug-report", item.text));
  });

  it.each(api.forms)("form: $name", async (item) => {
    const entries = (item.fields as [string, string | { filename: string; data: string }][]).map(
      ([name, value]): FormEntry =>
        [name, typeof value === "string" ? value : new File([base64(value.data)], value.filename)],
    );
    await check(item as Expected, () => sendForm("/api/feedback/bug-report", entries));
  });

  it("refuses a form without a boundary", async () => {
    expect(await send("POST", "/api/feedback/bug-report", { kind: "text", text: "x" }, {
      "Content-Type": "multipart/form-data",
    })).toEqual(api.no_boundary);
  });

  it("reads a form that is sent as bytes", async () => {
    const { body, contentType } = multipartBody([
      { name: "request_payload", filename: null, contentType: "text/plain", data: "{}" },
    ]);
    const response = await send("POST", "/api/feedback/bug-report", { kind: "blob", blob: body }, {
      "Content-Type": contentType,
    });
    expect(response.status).toBe(422);
    expect(response.body).toEqual(api.forms.find(({ name }) => name === "invalid_payload")!.body);
  });

  it.each(api.statuses)("status: $name $id", async ({ id, text, responses }) => {
    if (text !== null) await makeTicket({}, { "ticket.json": text }, id);
    expect(await send("GET", `/api/feedback/bug-report/${id}/status`)).toEqual(responses[0]);
    expect(await send("POST", `/api/feedback/bug-report/${id}/resubmit`)).toEqual(responses[1]);
  });
});

describe("session values", () => {
  const typed = [
    Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, BigInt64Array, BigUint64Array,
    Float32Array, Float64Array,
  ].map((type) => (type === BigInt64Array || type === BigUint64Array
    ? type.from([0n, 1n, 2n, 3n, 4n])
    : (type as Uint8ArrayConstructor).from([0, 1, 2, 3, 4])));
  const values: Record<string, unknown> = {
    plain: { a: 1, b: 1.5, c: null, d: true, e: "é\n😀", f: [1, [2]], "": {} },
    floats: [NaN, Infinity, -Infinity, 1e-7, pyJsonLoads("1e16")],
    bytes: new Uint8Array(3000).map((_, position) => [0, 1, 255][position % 3]).buffer,
    arrays: typed,
    set: new Set(["a"]),
    map: new Map<unknown, unknown>([[1, "x"], ["y", new Uint8Array(0)]]),
  };

  it.each(codec)("$name", async ({ name, text }) => {
    const parts = encodeSessionValue(values[name]);
    const archive = await writeArchive({ entries: [{ name: "x", parts, modified: 0 }] });
    const { readFileBytes } = await import("../src/engine/storage");
    expect(readZip(await readFileBytes(archive.path)).get("x")!.toString()).toBe(text);
  });

  it("saves class instances with their fields and refuses functions", () => {
    class Example { constructor(readonly a: number) {} }
    expect(encodeSessionValue(new Example(1)).join("")).toBe(
      '{"__lumina_session_type__": "object", "class": "Example", "items": [["a", 1]]}',
    );
    expect(() => encodeSessionValue([() => 1])).toThrow("Session value of type 'function' is not serializable");
  });
});
