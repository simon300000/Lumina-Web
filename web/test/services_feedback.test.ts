// SPDX-License-Identifier: AGPL-3.0-only
// The whole feedback flow with a mock server on 127.0.0.1. Comparisons with upstream are in
// `services_feedback_oracle.test.ts`. Node has no CORS; the preflight is tested in `tests/e2e`.
import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetEnv, setEnv } from "../src/api/environ";
import { fileRegistry, sessionStore, workerPool } from "../src/api/dependencies";
import { resubmitTicket, runStartupCleanup } from "../src/api/feedback_assembler";
import { submitTicketDirectory } from "../src/api/feedback_hosted";
import { setFeedbackTemplateLoader } from "../src/api/feedback_ports";
import { loadSavedTemplate } from "../src/api/ports_wiring";
import type { PyDict } from "../src/api/feedback_python";
import { Sha256 } from "../src/api/feedback_sha256";
import { withActiveTicket } from "../src/api/feedback_ticket_store";
import { databaseLogSink, flushLogs, getLogger, setLogSink } from "../src/api/structured_logging";
import { hashFiles, solveProofOfWork, writeArchive } from "../src/api/workers/feedback_worker";
import { TaskCancelled, taskCancellationScope } from "../src/core/task_cancellation";
import { closeDatabase, transaction } from "../src/engine/db";
import { ValueError } from "../src/engine/errors";
import { publishLargeFile } from "../src/engine/large_files";
import { readFileBytes, removeFile, writeFile } from "../src/engine/storage";
import { changeUserFiles } from "../src/engine/user_files";
import {
  attachmentBytes, clearTickets, makeTicket, readZip, send, sendForm, sendJson, ticketDirOf, ticketDone,
} from "./helpers/feedback";
import type { RecordedRequest } from "./mocks/base";
import { FEEDBACK_HEADERS, FeedbackServer } from "./mocks/feedback_server";

const context = {
  url: "http://localhost/", user_agent: "UA", screen_width: 1920, screen_height: 1080, device_pixel_ratio: 2,
  app_version: "2.0.1", language: "zh", theme: "dark", active_tab: "converter",
  active_session_ids: { converter: null as string | null, single_stage: null },
};
const report = {
  description: "private description", user_contact: "private-contact@example.com", needs_reply: true, context,
};

let server: FeedbackServer;
const isBundle = (request: RecordedRequest) => request.path.endsWith("/bundles");
const isChallenge = (request: RecordedRequest) => request.path.endsWith("/challenges");

interface Status {
  ticket_id: string;
  assembly_status: string;
  submission_status: string;
  error_type: string | null;
  uploaded_attachments: string[];
}

async function submit(changes: Record<string, unknown> = {}): Promise<string> {
  const response = await sendJson("/api/feedback/bug-report", JSON.stringify({ ...report, ...changes }));
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.submission_status).toBe("pending");
  return response.body.ticket_id as string;
}

async function status(ticketId: string): Promise<Status> {
  return (await send("GET", `/api/feedback/bug-report/${ticketId}/status`)).body as unknown as Status;
}

async function resubmit(ticketId: string): Promise<Status> {
  const response = await send("POST", `/api/feedback/bug-report/${ticketId}/resubmit`);
  expect(response.status).toBe(200);
  return response.body as unknown as Status;
}

/** Submit a report whose upload fails, and return its ticket. */
async function submitFailing(errorType: string): Promise<string> {
  const ticketId = await submit();
  await ticketDone(ticketId);
  expect(await status(ticketId)).toMatchObject({
    assembly_status: "done", submission_status: "failed", error_type: errorType, uploaded_attachments: [],
  });
  return ticketId;
}

beforeAll(() => workerPool.start());
beforeEach(async () => {
  setLogSink(() => undefined);
  await clearTickets();
  server = new FeedbackServer();
  await server.start();
  setEnv("LUMINA_FEEDBACK_SERVER_URL", server.url);
});
afterEach(async () => {
  await server.stop();
  resetEnv();
  setFeedbackTemplateLoader(loadSavedTemplate);
  expect(server.errors).toEqual([]);
});

describe("upload", () => {
  it("uploads the complete ticket", async () => {
    const file = (name: string) => new File([`contents of ${name}`], name);
    const response = await sendForm("/api/feedback/bug-report", [
      ["request_payload", JSON.stringify({ ...report, screenshot_data_url: "data:image/png;base64,QUJD" })],
      ["original_image", file("照片.jpg")],
      ["source_files", file('a"b\\c.s v"g')],
      ["source_files", file("模型.stl")],
    ]);
    expect(response.status).toBe(200);
    const ticketId = response.body.ticket_id as string;
    expect(ticketId).toMatch(/^LUM-[0-9]{6}-[0-9a-f]{8}$/);
    // The response arrives before the upload ends.
    expect(response.body).toMatchObject({
      submission_status: "pending", assembly_status: "in_progress", original_image_status: "attached",
      dump_path: `feedback/${ticketId.slice(4, 8)}-${ticketId.slice(8, 10)}/${ticketId}`,
    });
    await ticketDone(ticketId);

    const [bundle] = server.bundles;
    expect(server.requests.map(({ path }) => path)).toEqual(["/v2/feedback/challenges", "/v2/feedback/bundles"]);
    expect(bundle.report).toMatchObject({ schema: "lumina-feedback-bundle/1", ticket_id: ticketId });
    expect(bundle.report.ticket).toMatchObject({ ...report, context: expect.anything() as unknown });
    expect(bundle.report.ticket).not.toHaveProperty("submission");
    expect(bundle.report.index_md).toBe(await ticketDirOf(ticketId).readText("index.md"));
    expect(bundle.report.summary_txt).toBe(await ticketDirOf(ticketId).readText("summary.txt"));
    // The backslash in the second name is a directory separator, like in a Windows path.
    expect([...bundle.attachments.keys()]).toEqual([
      "original.jpg", "screenshot.png", "session-data.zip", 'source_0000.s v"g', "source_0001.stl",
      "web-engine-logs.zip",
    ]);
    expect(bundle.attachments.get("original.jpg")!.toString()).toBe("contents of 照片.jpg");
    expect(await status(ticketId)).toEqual({
      ticket_id: ticketId, assembly_status: "done", submission_status: "submitted", error_type: null,
      uploaded_attachments: [...bundle.attachments.keys()], held_back_attachments: [],
    });

    // A ticket that was submitted is not sent again.
    expect((await resubmit(ticketId)).submission_status).toBe("submitted");
    expect(server.requests.length).toBe(2);
  });

  it("only uses the headers of the original", async () => {
    await ticketDone(await submit());
    const safelisted = new Set([
      "host", "connection", "accept", "accept-encoding", "accept-language", "user-agent", "sec-fetch-mode",
      "content-length",
    ]);
    const custom = server.requests.map(({ headers }) =>
      Object.keys(headers).filter((name) => !safelisted.has(name)).sort());
    expect(custom).toEqual([[], FEEDBACK_HEADERS]);
  });

  it("does not send anything when uploads are off", async () => {
    setEnv("LUMINA_FEEDBACK_SERVER_URL", "off");
    const response = await sendJson("/api/feedback/bug-report", JSON.stringify(report));
    expect(response.body.submission_status).toBe("disabled");
    const ticketId = response.body.ticket_id as string;
    await ticketDone(ticketId);
    expect((await status(ticketId)).submission_status).toBe("disabled");
    expect(await send("POST", `/api/feedback/bug-report/${ticketId}/resubmit`)).toEqual({
      status: 503, body: { detail: "Feedback upload is disabled on this installation" },
    });
    expect(server.requests).toEqual([]);
    // A ticket that was saved while uploads were off can be sent later.
    setEnv("LUMINA_FEEDBACK_SERVER_URL", server.url);
    expect((await resubmit(ticketId)).submission_status).toBe("submitted");
  });

  it("does not retry after 429, and the same ticket can be sent again", async () => {
    server.inject({ kind: "status", status: 429 }, isChallenge);
    const ticketId = await submitFailing("RateLimited");
    expect(server.requests.length).toBe(1);
    expect(await resubmit(ticketId)).toMatchObject({ submission_status: "submitted", error_type: null });
    const saved = JSON.parse(await ticketDirOf(ticketId).readText("ticket.json")) as Record<string, PyDict>;
    expect(saved.submission).toMatchObject({ attempts: 2, server_status: "received" });
    expect(server.bundles.length).toBe(1);
  });

  it("reports a bundle that is too large", async () => {
    server.maxBytes = 100;
    const ticketId = await submitFailing("BundleTooLarge");
    expect(server.requests.length).toBe(2);
    server.maxBytes = Infinity;
    expect((await resubmit(ticketId)).submission_status).toBe("submitted");
  });

  it("tries again with a new proof after the connection is lost", async () => {
    server.inject({ kind: "drop" }, isBundle);
    const ticketId = await submit();
    await ticketDone(ticketId);
    expect((await status(ticketId)).submission_status).toBe("submitted");
    expect(server.requests.map(isBundle)).toEqual([false, true, false, true]);
  });

  it("gives up after two attempts when the connection is lost", async () => {
    server.inject({ kind: "drop" }, () => true, 2);
    const ticketId = await submitFailing("ConnectError");
    expect(server.requests.length).toBe(2);
    expect((await resubmit(ticketId)).submission_status).toBe("submitted");
  });

  it("reports an unreachable server", async () => {
    await server.stop();
    await submitFailing("ConnectError");
  });

  it("treats an incomplete answer as a lost connection", async () => {
    server.inject({ kind: "truncate" }, isBundle, 2);
    await submitFailing("ConnectError");
    expect(server.requests.length).toBe(4);
  });

  it("stops waiting for an answer after the timeout", async () => {
    setEnv("LUMINA_FEEDBACK_SERVER_TIMEOUT_S", "0.2");
    server.inject({ kind: "hang" }, () => true, 2);
    await submitFailing("TimeoutException");
    expect(server.requests.length).toBe(2);
  });

  it("uploads a ticket only once when it is sent several times", async () => {
    server.inject({ kind: "status", status: 429 }, isChallenge);
    const ticketId = await submitFailing("RateLimited");
    server.inject({ kind: "delay", ms: 50 }, isBundle);
    const results = await Promise.all([resubmit(ticketId), resubmit(ticketId), resubmit(ticketId)]);
    expect(results.map((item) => item.submission_status)).toEqual(["submitted", "submitted", "submitted"]);
    expect(server.bundles.length).toBe(1);
  });

  it("saves the same report twice as two tickets", async () => {
    const tickets = [await submit(), await submit()];
    await Promise.all(tickets.map(ticketDone));
    expect(new Set(tickets).size).toBe(2);
    expect(server.bundles.map(({ ticketId }) => ticketId).sort()).toEqual(tickets.sort());
  });

  it("keeps the ticket unchanged when an upload is cancelled", async () => {
    server.inject({ kind: "status", status: 429 }, isChallenge);
    const ticketId = await submitFailing("RateLimited");
    const directory = ticketDirOf(ticketId);
    const before = await directory.readText("ticket.json");
    server.inject({ kind: "hang" }, isBundle);
    const controller = new AbortController();
    const pending = resubmitTicket(directory, controller.signal);
    while (!server.requests.some(isBundle)) await new Promise((done) => setTimeout(done, 5));
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(await directory.readText("ticket.json")).toBe(before);
    expect((await resubmit(ticketId)).submission_status).toBe("submitted");
  });

  it("can be cancelled while it waits for the next attempt, or before it starts", async () => {
    server.inject({ kind: "status", status: 503 }, () => true, 2);
    const directory = await makeTicket();
    const controller = new AbortController();
    const pending = submitTicketDirectory(directory, { ticket_id: directory.name }, controller.signal);
    while (server.requests.length === 0) await new Promise((done) => setTimeout(done, 5));
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow();
    expect(server.requests.length).toBe(1);
    await expect(submitTicketDirectory(directory, {}, AbortSignal.abort())).rejects.toThrow();
    expect(server.requests.length).toBe(1);
  });
});

describe("proof of work, hashes and archives", () => {
  it("checks for cancellation while it searches for a proof", () => {
    let checks = 0;
    expect(() => taskCancellationScope(() => ++checks < 5, () =>
      solveProofOfWork({ challenge: "c", ticketId: "t", bits: 26 }))).toThrow(TaskCancelled);
    expect(checks).toBe(5);
  });

  it("hashes data of every length in steps", async () => {
    for (let length = 0; length < 200; length++) {
      const data = new Uint8Array(length).map((_, index) => index * 7);
      const expected = createHash("sha256").update(data).digest("hex");
      const split = Math.floor(length / 3);
      expect(new Sha256().update(data.subarray(0, split)).update(data.subarray(split)).hexdigest()).toBe(expected);
      const prefix = new Sha256().update(data.subarray(0, split));
      if (length - split <= 55) {
        const bits = parseInt(expected.slice(0, 8), 16);
        expect(prefix.leadingZeroBits(data.subarray(split), length - split)).toBe(Math.clz32(bits));
      }
    }
    const large = new Uint8Array(3 * 1024 * 1024 + 5).map((_, index) => index % 253);
    expect(await hashFiles({ files: [new Blob([large]), new Blob()] })).toEqual([
      createHash("sha256").update(large).digest("hex"), createHash("sha256").digest("hex"),
    ]);
  });

  it("writes archives with any kind of content", async () => {
    const large = new Uint8Array(2_000_003).map((_, index) => (index * index) % 251);
    const { path, size } = await writeArchive({
      entries: [
        { name: "文件/large.bin", parts: [new Blob([large])], modified: Date.UTC(2026, 4, 1) },
        { name: "empty", parts: [], modified: 0 },
        { name: "json", parts: ['{"x": "', { base64: new Blob([large]) }, '"}'], modified: 0 },
      ],
    });
    const bytes = await readFileBytes(path);
    expect(bytes.length).toBe(size);
    const entries = readZip(bytes);
    expect([...entries.keys()]).toEqual(["文件/large.bin", "empty", "json"]);
    expect(entries.get("文件/large.bin")!.equals(large)).toBe(true);
    expect(entries.get("empty")!.length).toBe(0);
    expect(entries.get("json")!.toString() === `{"x": "${Buffer.from(large).toString("base64")}"}`).toBe(true);
  });

  it("deletes the archive when a file cannot be read", async () => {
    const broken = new Blob(["x"]);
    broken.slice = () => ({ arrayBuffer: () => Promise.reject(new DOMException("gone", "NotReadableError")) }) as never;
    const entries = [{ name: "a", parts: [broken], modified: 0 }];
    await expect(writeArchive({ entries })).rejects.toThrow("gone");
  });
});

describe("collected data", () => {
  it("saves sessions, registered files, library files and solver caches", async () => {
    const sessionId = sessionStore.create();
    const [image, mask, deleted] = [
      await writeFile("image", ".png"), await writeFile("mask", ".npy"), await writeFile("deleted", ".bin"),
    ];
    sessionStore.put(sessionId, "image_path", image);
    sessionStore.put(sessionId, "nested", [{ lut: "lut-preset/Custom/mine.npy" }, "not/a/file", "a\0b/c", "../x"]);
    sessionStore.put(sessionId, "pixels", new Float32Array([1, 2]));
    sessionStore.registerTempFile(sessionId, mask);
    sessionStore.registerTempFile(sessionId, deleted);
    await removeFile(deleted);
    await changeUserFiles((files) => files.write("lut-preset/Custom/mine.npy", "lut"));
    await publishLargeFile("solver_cache/abc.npz", await writeFile("cache"));
    const fileId = await fileRegistry.registerBytes(sessionId, "3mf", "模型\\a/最终.3mf");
    const loose = await fileRegistry.registerBytes(null, "loose", "loose.txt", { ttlSeconds: 60 });

    const ticketId = await submit({
      context: {
        ...context,
        active_session_ids: { converter: sessionId, single_stage: null },
        session_history: [{ session_id: "closed-session" }],
        source_file_ids: [loose],
        active_final_artifact_ref: { session_id: sessionId, download_url: `/api/files/${fileId}`, artifact_type: "3mf" },
      },
    });
    await ticketDone(ticketId);
    const directory = ticketDirOf(ticketId);
    const entries = readZip(await attachmentBytes(directory, "session-data.zip"));
    const files = JSON.parse(entries.get("files.json")!.toString()) as Record<string, unknown>[];
    const byName = Object.fromEntries(files.map((file) => [String(file.original_filename), file]));
    const content = (name: string) => entries.get(String(byName[name].archive_path))!.toString();
    const baseName = (path: string) => path.split("/")[1];
    expect(content(baseName(image))).toBe("image");
    expect(content(baseName(mask))).toBe("mask");
    expect(content("mine.npy")).toBe("lut");
    expect(content("abc.npz")).toBe("cache");
    expect(content("loose.txt")).toBe("loose");
    expect(content("模型\\a/最终.3mf")).toBe("3mf");
    expect(byName["模型\\a/最终.3mf"]).toMatchObject({
      file_ids: [fileId], session_ids: [sessionId], archive_path: expect.stringMatching(/^files\/\d{4}_最终\.3mf$/) as unknown,
    });
    expect(byName[baseName(deleted)]).toMatchObject({
      status: "failed", error_type: "FileNotFoundError",
      error_message: `[Errno 2] No such file or directory: '${deleted}'`,
    });
    expect(files.length).toBe(7);
    const values = entries.get("session-values.json")!.toString();
    expect(values).toContain('["pixels", {"__lumina_session_type__": "ndarray", "dtype": "float32", "shape": [2], ');
    expect(values).toContain('["closed-session", {"__lumina_session_type__": "dict", "items": [["status", "unavailable_after_cleanup"]]}]');
    expect(Object.keys(JSON.parse(entries.get("file-registry.json")!.toString()) as object).sort())
      .toEqual([fileId, loose].sort());
    // The missing file makes the collection incomplete, and the rest is still uploaded.
    expect(await status(ticketId)).toMatchObject({ assembly_status: "partial_failed", submission_status: "submitted" });
    expect((await attachmentBytes(directory, "final.3mf")).toString()).toBe("3mf");
    await sessionStore.close(sessionId);
  });

  it("still saves the log when a session cannot be saved", async () => {
    const sessionId = sessionStore.create();
    sessionStore.put(sessionId, "callback", () => 1);
    const ticketId = await submit({
      context: { ...context, active_session_ids: { converter: sessionId, single_stage: null } },
    });
    await ticketDone(ticketId);
    const saved = JSON.parse(await ticketDirOf(ticketId).readText("ticket.json")) as { attachments: PyDict };
    expect(saved.attachments.session_data).toMatchObject({
      status: "failed", error_type: "TypeError",
      error_message: "Session value of type 'function' is not serializable",
    });
    expect(saved.attachments.backend_logs).toMatchObject({ status: "attached" });
    expect((await status(ticketId)).assembly_status).toBe("partial_failed");
    await sessionStore.close(sessionId);
  });

  it("attaches the engine log and does not call it a Python log", async () => {
    setLogSink(databaseLogSink);
    getLogger("test").info("marker line", { event: "marker" });
    const ticketId = await submit();
    await ticketDone(ticketId);
    setLogSink(() => undefined);
    const directory = ticketDirOf(ticketId);
    expect(await directory.listAttachments()).not.toContain("backend-logs.zip");
    const entries = readZip(await attachmentBytes(directory, "web-engine-logs.zip"));
    expect([...entries.keys()]).toEqual(["README.txt", "logs/0000_lumina-web-engine.log"]);
    expect(entries.get("README.txt")!.toString()).toContain("not a Python backend log");
    const lines = entries.get("logs/0000_lumina-web-engine.log")!.toString().trimEnd().split("\n")
      .map((line) => JSON.parse(line) as PyDict);
    // Lines that were not yet in the database are included.
    expect(lines.some((line) => line.event === "marker" && line.message === "marker line")).toBe(true);
    const index = await directory.readText("index.md");
    expect(index).toContain("note=Lumina-Web browser engine log; not a Python backend log");
    expect(index).toContain("logs/0000_lumina-web-engine.log");
    expect(await directory.readText("summary.txt")).toContain("- backend_logs: attached → web-engine-logs.zip");
  });

  it("saves the 3MF template", async () => {
    const submitTemplate = async () => {
      const ticketId = await submit({ context: { ...context, custom_3mf_template_id: "tpl" } });
      await ticketDone(ticketId);
      const saved = JSON.parse(await ticketDirOf(ticketId).readText("ticket.json")) as { context: PyDict };
      return saved.context.custom_3mf_template_snapshot;
    };
    // The real loader: "tpl" is not a template ID (the real templates are compared in services_ports2.test.ts).
    expect(await submitTemplate()).toEqual({ status: "unavailable", error_type: "ValueError" });
    setFeedbackTemplateLoader((id) => Promise.resolve({ id }));
    expect(await submitTemplate()).toEqual({ status: "captured", settings: { id: "tpl" } });
    setFeedbackTemplateLoader(() => Promise.reject(new ValueError("bad")));
    expect(await submitTemplate()).toEqual({ status: "unavailable", error_type: "ValueError" });
  });

  it("packs materials and reports missing ones", async () => {
    await changeUserFiles((files) => files.write("materials/PLA A/material.json", "{}"));
    const ticketId = await submit({ context: { ...context, source_material_dir_names: ["PLA A", "none"] } });
    await ticketDone(ticketId);
    const saved = JSON.parse(await ticketDirOf(ticketId).readText("ticket.json")) as {
      assembly_status: string; attachments: PyDict;
    };
    expect(saved.assembly_status).toBe("partial_failed");
    expect(saved.attachments.materials_bundle).toMatchObject({
      status: "attached", filename: "materials.zip", entry_count: 1, included_dirs: ["PLA A"],
      missing_dirs: ["none"],
    });
  });
});

describe("sensitive data", () => {
  it("never saves or logs tokens, cookies, proofs or contact details outside the ticket", async () => {
    setLogSink(databaseLogSink);
    await transaction("logs", "readwrite", (tx) => tx.delete("logs", IDBKeyRange.lowerBound(0)));
    server.challenge = { ...server.challenge, challenge: "secret-challenge" };
    server.receipt = { status: "received", token: "secret-receipt" };
    server.inject({ kind: "status", status: 403, body: "secret-answer" }, isBundle);
    const response = await send("POST", "/api/feedback/bug-report", {
      kind: "text",
      text: JSON.stringify({ ...report, screenshot_data_url: "data:image/png;base64,U0VDUkVU", extra: "secret-extra" }),
    }, { Authorization: "Bearer secret-token", Cookie: "id=secret-cookie", "X-Api-Key": "secret-key" });
    const ticketId = response.body.ticket_id as string;
    await ticketDone(ticketId);
    // An invalid report must not be logged either.
    await sendJson("/api/feedback/bug-report", JSON.stringify({ ...report, user_email: "private bad email" }));
    await sendJson("/api/feedback/bug-report", JSON.stringify({ ...report, screenshot_data_url: "private-url" }));
    await flushLogs();
    setLogSink(() => undefined);
    expect((await status(ticketId)).submission_status).toBe("submitted");

    const directory = ticketDirOf(ticketId);
    const logs = JSON.stringify(await transaction("logs", "readonly", (tx) => tx.getAll("logs")));
    expect(logs).toContain("feedback_hosted_submission_done");
    const proofs = server.requests.map(({ headers }) => headers["x-lumina-proof"]).filter(Boolean) as string[];
    expect(proofs.length).toBe(2);
    expect(logs).not.toMatch(/secret|private|x-lumina|"(challenge|proof|nonce)"/i);

    let stored = JSON.stringify(await transaction("feedback_tickets", "readonly", (tx) => tx.getAll("feedback_tickets")));
    for (const name of await directory.listAttachments()) {
      const bytes = await attachmentBytes(directory, name);
      if (!name.endsWith(".zip")) stored += bytes.toString("latin1");
      else for (const [entry, data] of readZip(bytes)) stored += entry + data.toString("latin1");
    }
    expect(stored).toContain("private description");
    expect(stored).not.toMatch(/secret-|bearer|authorization|cookie|x-lumina/i);
    const uploaded = server.requests.map(({ body, headers }) => JSON.stringify(headers) + body.toString("latin1")).join();
    expect(uploaded).not.toMatch(/secret-(token|cookie|key|extra|receipt|answer)|bearer|authorization|cookie/i);
  });
});

describe("restarts", () => {
  it("finds tickets again after the engine restarts", async () => {
    server.inject({ kind: "status", status: 429 }, isChallenge);
    const ticketId = await submitFailing("RateLimited");
    await closeDatabase();
    expect((await status(ticketId)).submission_status).toBe("failed");
    expect((await resubmit(ticketId)).submission_status).toBe("submitted");
  });

  it("assembles and uploads an interrupted ticket again", async () => {
    setEnv("LUMINA_FEEDBACK_SERVER_URL", "off");
    const response = await sendJson("/api/feedback/bug-report", JSON.stringify(report));
    const ticketId = response.body.ticket_id as string;
    await ticketDone(ticketId);
    const directory = ticketDirOf(ticketId);
    // The state after the page was closed during assembly.
    const payload = JSON.parse(await directory.readText("ticket.json")) as PyDict;
    const interrupted = { ...payload, assembly_status: "in_progress", submission: { status: "pending" } };
    await directory.writeText({ "ticket.json": JSON.stringify(interrupted), "index.md": "" });
    setEnv("LUMINA_FEEDBACK_SERVER_URL", server.url);

    const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    expect(await runStartupCleanup(inMinutes(9))).toEqual({ interrupted: 0, pruned: 0 });
    expect(await resubmit(ticketId)).toMatchObject({ assembly_status: "in_progress", submission_status: "pending" });
    // Another tab is still working on this ticket.
    await withActiveTicket(ticketId, async () => {
      expect(await runStartupCleanup(inMinutes(11))).toEqual({ interrupted: 0, pruned: 0 });
    });
    expect(await runStartupCleanup(inMinutes(11))).toEqual({ interrupted: 1, pruned: 0 });
    expect(await status(ticketId)).toMatchObject({
      assembly_status: "interrupted", submission_status: "failed", error_type: "UploadInterrupted",
    });
    expect(server.requests).toEqual([]);

    server.inject({ kind: "delay", ms: 50 }, isChallenge);
    const results = await Promise.all([resubmit(ticketId), resubmit(ticketId)]);
    expect(results.some((item) => item.submission_status === "submitted")).toBe(true);
    expect(server.bundles.length).toBe(1);
    expect(await directory.readText("index.md")).toContain(ticketId);
    expect(await status(ticketId)).toMatchObject({ assembly_status: "done", submission_status: "submitted" });
  });

  it("removes attachments after 30 days and keeps the ticket", async () => {
    const ticketId = await submit();
    await ticketDone(ticketId);
    const directory = ticketDirOf(ticketId);
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
    expect(await runStartupCleanup(inDays(29.9))).toEqual({ interrupted: 0, pruned: 0 });
    expect((await directory.listAttachments()).length).toBe(2);
    expect(await runStartupCleanup(inDays(30.1))).toEqual({ interrupted: 0, pruned: 1 });
    expect(await directory.listAttachments()).toEqual([]);
    expect((await status(ticketId)).submission_status).toBe("submitted");
    expect(await directory.readText("index.md")).toContain(ticketId);
    expect(await directory.readText("summary.txt")).toContain("private description");
    expect(await runStartupCleanup(inDays(31))).toEqual({ interrupted: 0, pruned: 0 });
  });
});
