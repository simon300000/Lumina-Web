// SPDX-License-Identifier: AGPL-3.0-only
// The community access token must never be in a bug report. This logs in to the mock community server, sends
// reports to the mock feedback server, and searches everything that is sent, saved, logged or returned. ZIP files
// are unpacked. `findSecret` also finds URL-encoded, Base64 and hexadecimal forms.
//
// These tests run in the engine. The dialog that copies the report is React code of upstream, so its two steps
// (`JSON.stringify(payload, null, 2)` and the `mailto:` link) are repeated here. It needs a test in browsers.
import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockServer } from "./mocks/base";
import { COMMUNITY_PATH, CommunityServer } from "./mocks/community_server";
import { FeedbackServer } from "./mocks/feedback_server";
import { encodedForms, findSecret } from "./mocks/token_search";

/** Unique in each test. */
let secret: string;
/** The other characters change when they are encoded. */
let marker: string;
const ZIP = Buffer.from("PK\x03\x04", "latin1");

let community: CommunityServer;
let feedback: FeedbackServer;
let engine: Engine;
let output: string[];
let replies: string[];
let copied: string[];

type Engine = Awaited<ReturnType<typeof startEngine>>;

/** Load all engine modules again, like a reload of the page. IndexedDB keeps its contents. */
async function startEngine() {
  vi.resetModules();
  const [{ handleRequest }, { setEnv, resetEnv }, logging, { workerPool }, { closeDatabase }, helpers, writer] =
    await Promise.all([
      import("../src/api/app"), import("../src/api/environ"), import("../src/api/structured_logging"),
      import("../src/api/dependencies"), import("../src/engine/db"), import("./helpers/feedback"),
      import("../src/api/workers/feedback_worker"),
    ]);
  workerPool.start();
  logging.setLogSink(logging.databaseLogSink);
  setEnv("LUMINA_CONTRIBUTION_REGISTRY_URL", community.baseUrl);
  setEnv("LUMINA_FEEDBACK_SERVER_URL", feedback.url);
  return { handleRequest, setEnv, resetEnv, logging, closeDatabase, helpers, writer };
}

async function api(method: string, path: string, body?: unknown) {
  const response = await engine.handleRequest({
    method, path, query: new URLSearchParams(),
    headers: new Headers({ "X-Lumina-Contribution": "1", "Content-Type": "application/json" }),
    body: body === undefined ? null : { kind: "text", text: JSON.stringify(body) },
    signal: new AbortController().signal,
  });
  replies.push(`${JSON.stringify([...response.headers])} ${response.body as string}`);
  return { status: response.status, body: JSON.parse(response.body as string) as Record<string, unknown> };
}

const connectionStatus = () => api("GET", "/api/contributions/connection");
const token = () => [...community.tokens.keys()].at(-1)!;

async function login(): Promise<void> {
  const started = await api("POST", "/api/contributions/connection", {});
  expect(started.body.state).toBe("pending");
  community.approve(started.body.code as string);
  expect((await connectionStatus()).body.state).toBe("connected");
  // The token is really in use, in both headers.
  expect(token()).toContain(marker);
  expect(community.requests.some(({ headers }) =>
    headers.authorization === `Bearer ${token()}` && headers["x-csrf-token"] === token())).toBe(true);
}

/** Report a problem with all replies so far in the client's logs and state. */
async function report(expectedStatus: string): Promise<string> {
  const payload = {
    description: "problem", needs_reply: false, user_email: null, user_contact: null, screenshot_data_url: null,
    context: {
      url: "http://localhost/", user_agent: "UA", screen_width: 1, screen_height: 1, device_pixel_ratio: 1,
      app_version: "2.0.1", language: "zh", theme: "dark", active_tab: "converter",
      active_session_ids: { converter: null, single_stage: null },
      recent_client_logs: replies.map((reply) => ({ level: "error", message: reply })),
      workflow_state: { replies: [...replies] },
    },
  };
  // What the dialog copies, and its link to the mail program.
  const text = JSON.stringify(payload, null, 2);
  copied.push(text, `mailto:?subject=x&body=${encodeURIComponent(text)}`);
  // As a form, because the browser sends files with it.
  const { sendForm, send, ticketDone } = engine.helpers;
  const response = await sendForm("/api/feedback/bug-report", [
    ["request_payload", JSON.stringify(payload)],
    ["original_image", new File(["image"], "image.png")],
    ["source_files", new File([text], "replies.json")],
  ]);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const ticketId = response.body.ticket_id as string;
  await ticketDone(ticketId);
  const status = await send("GET", `/api/feedback/bug-report/${ticketId}/status`);
  expect(status.body.submission_status).toBe(expectedStatus);
  replies.push(JSON.stringify(response.body), JSON.stringify(status.body));
  return ticketId;
}

/** A file and, for a ZIP file, its entries. Returns [name, contents]. */
function unpack(name: string, data: Buffer): [string, string][] {
  const files: [string, string][] = [[name, data.toString("latin1")]];
  if (!data.subarray(0, 4).equals(ZIP)) return files;
  for (const [entry, contents] of engine.helpers.readZip(data)) {
    files.push([`${name} name`, entry], ...unpack(`${name}/${entry}`, contents));
  }
  return files;
}

async function savedTicket(ticketId: string): Promise<[string, string][]> {
  const { attachmentBytes, ticketDirOf } = engine.helpers;
  const directory = ticketDirOf(ticketId);
  const files: [string, string][] = [];
  for (const name of ["ticket.json", "index.md", "summary.txt"]) files.push([name, await directory.readText(name)]);
  for (const name of await directory.listAttachments()) {
    files.push(...unpack(name, await attachmentBytes(directory, name)));
  }
  return files.map(([name, contents]) => [`${ticketId}/${name}`, contents]);
}

/** Everything in all databases, including the logs and the tickets. */
async function databases(): Promise<[string, string][]> {
  await engine.logging.flushLogs();
  const found: [string, string][] = [];
  const add = async (name: string, value: unknown): Promise<void> => {
    if (value instanceof Blob) found.push([name, Buffer.from(await value.arrayBuffer()).toString("latin1")]);
    else if (ArrayBuffer.isView(value)) {
      found.push([name, Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("latin1")]);
    } else if (value instanceof ArrayBuffer) found.push([name, Buffer.from(value).toString("latin1")]);
    else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        found.push([`${name} key`, key]);
        await add(name, item);
      }
    } else found.push([name, String(value)]);
  };
  for (const { name } of await indexedDB.databases()) {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name!);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error!);
    });
    for (const store of database.objectStoreNames) {
      const read = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error!);
      });
      const objects = database.transaction(store).objectStore(store);
      const [keys, rows] = await Promise.all([read(objects.getAllKeys()), read<unknown[]>(objects.getAll())]);
      await add(`${name}/${store}`, keys);
      await add(`${name}/${store}`, rows);
    }
    database.close();
  }
  return found;
}

/** Everything that was sent to the feedback server. */
function sent(): [string, string][] {
  const found: [string, string][] = [...feedback.requests, ...feedback.preflights].flatMap((request, index) => [
    [`request ${index} ${request.path}`, `${request.path}\n${JSON.stringify(request.headers)}`],
    [`request ${index} body`, request.body.toString("latin1")],
  ] as [string, string][]);
  for (const { ticketId, report: document, attachments } of feedback.bundles) {
    found.push([`${ticketId} sent document`, JSON.stringify(document)]);
    for (const [name, data] of attachments) found.push(...unpack(`${ticketId} sent ${name}`, data));
  }
  return found;
}

/** Search everything and return what was searched, so that tests can check that it is complete. */
async function expectNoToken(ticketIds: string[]): Promise<Map<string, string>> {
  const found = [...sent(), ...await databases()];
  for (const ticketId of ticketIds) found.push(...await savedTicket(ticketId));
  found.push(["console", output.join("\n")], ["replies", replies.join("\n")], ["copied text", copied.join("\n")]);
  const leaks = found.flatMap(([name, contents]) => [
    ...findSecret(contents, secret), ...(/Bearer(\s|%20|\+)+"?studio_/i.test(contents) ? ["bearer"] : []),
  ].map((form) => `${name}: ${form}`));
  expect([...new Set(leaks)]).toEqual([]);
  return new Map(found);
}

beforeEach(async () => {
  secret = randomBytes(16).toString("hex");
  marker = `"${secret}" /+=&%~!*'()`;
  output = [];
  replies = [];
  copied = [];
  for (const level of ["error", "warn", "debug", "log", "info", "trace", "dir"] as const) {
    vi.spyOn(console, level).mockImplementation((...values: unknown[]) => {
      output.push(values.map((value) => inspect(value, { depth: 9 })).join(" "));
    });
  }
  community = new CommunityServer();
  community.tokenMarker = marker;
  feedback = new FeedbackServer();
  await Promise.all([community.start(), feedback.start()]);
  engine = await startEngine();
  await engine.helpers.clearTickets();
  engine.logging.getLogger("test").warning("LOG_CONTROL");
});

afterEach(async () => {
  await engine.logging.flushLogs();
  engine.logging.setLogSink(() => undefined);
  engine.resetEnv();
  await engine.closeDatabase();
  vi.restoreAllMocks();
  await Promise.all([community.stop(), feedback.stop()]);
  expect(feedback.errors).toEqual([]);
});

describe("the community token and bug reports", () => {
  it("is found in every form, also in nested ZIP files", async () => {
    await login();
    const { readFileBytes } = await import("../src/engine/storage");
    const forms = encodedForms(token());
    expect(forms.length).toBeGreaterThan(30);
    for (const form of forms) {
      const inner = await engine.writer.writeArchive({ entries: [{ name: "log", parts: [form], modified: 0 }] });
      const outer = await engine.writer.writeArchive({
        entries: [{ name: "inner.zip", parts: [new Blob([await readFileBytes(inner.path)])], modified: 0 }],
      });
      const files = unpack("outer.zip", Buffer.from(await readFileBytes(outer.path)));
      expect(files.map(([name]) => name)).toContain("outer.zip/inner.zip/log");
      expect(findSecret(files.at(-1)![1], secret), form).not.toEqual([]);
    }
  });

  it("would be found in the log, the saved ticket, the upload, the replies and the copied text", async () => {
    await login();
    const leak = Buffer.from(`Bearer ${token()}`).toString("base64");
    engine.logging.getLogger("test").error(leak);
    replies.push(leak);
    const ticketId = await report("submitted");
    const error = await expectNoToken([ticketId]).then(() => "", (reason: unknown) => inspect(reason, { depth: 9 }));
    for (const name of [
      `${ticketId} sent web-engine-logs.zip/logs/0000_lumina-web-engine.log`,
      `${ticketId}/web-engine-logs.zip/logs/0000_lumina-web-engine.log`, `${ticketId} sent document`,
      `${ticketId} sent source_0000.json`, `${ticketId}/ticket.json`, "lumina-web/logs", "console", "replies",
      "copied text",
    ]) expect(error).toContain(`${name}: base64`);
  });

  it("is not in a report after login", async () => {
    await login();
    const ticketId = await report("submitted");
    expect(feedback.bundles.length).toBe(1);
    const found = await expectNoToken([ticketId]);
    // The search covers the attachments, the entries of both archives, the log and the saved ticket.
    const attachments = [...feedback.bundles[0].attachments.keys()];
    expect(attachments).toEqual([
      "original.png", "session-data.zip", "source_0000.json", "web-engine-logs.zip",
    ]);
    for (const prefix of [`${ticketId} sent `, `${ticketId}/`]) {
      for (const name of attachments) expect(found.has(prefix + name), prefix + name).toBe(true);
      expect(found.get(`${prefix}web-engine-logs.zip/logs/0000_lumina-web-engine.log`)).toContain("LOG_CONTROL");
      expect(found.has(`${prefix}session-data.zip/session-values.json`)).toBe(true);
    }
    expect(found.get("console")).toContain("LOG_CONTROL");
    expect([...found.keys()].some((name) => name.endsWith("/logs"))).toBe(true);
    expect(found.get("replies")).toContain("connect_url");
  });

  it("is not in a report while the login is waiting, or after logging out", async () => {
    const started = await api("POST", "/api/contributions/connection", {});
    expect(started.body.state).toBe("pending");
    expect(token()).toContain(marker);
    const waiting = await report("submitted");
    community.approve(started.body.code as string);
    expect((await connectionStatus()).body.state).toBe("connected");
    expect((await api("DELETE", "/api/contributions/connection")).status).toBe(200);
    await expectNoToken([waiting, await report("submitted")]);
  });

  it("is not kept when the engine starts again", async () => {
    await login();
    const before = await report("submitted");
    await expectNoToken([before]);
    const used = token();
    const count = community.requests.length;

    await engine.logging.flushLogs();
    await engine.closeDatabase();
    engine = await startEngine();
    expect((await connectionStatus()).body.state).toBe("disconnected");
    const after = await report("submitted");
    // Nothing in the new engine knows the token, and the log of the first engine is still attached.
    expect(community.requests.slice(count).filter(({ headers }) => headers.authorization ?? headers["x-csrf-token"]))
      .toEqual([]);
    const found = await expectNoToken([after]);
    expect(found.get(`${after} sent web-engine-logs.zip/logs/0000_lumina-web-engine.log`)).toContain("LOG_CONTROL");
    expect(community.tokens.has(used)).toBe(true);

    await login();
    expect(token()).not.toBe(used);
    await expectNoToken([after, await report("submitted")]);
  });

  it("is not in a report after error answers that repeat it in every form", async () => {
    await login();
    for (const status of [400, 409, 422, 429, 500, 503]) {
      for (const form of encodedForms(token())) {
        const detail = `before ${form} after`;
        community.inject({
          kind: "status", status, body: JSON.stringify({ detail }), headers: { "X-Echo": encodeURIComponent(detail) },
        });
        expect((await connectionStatus()).status).toBe(status < 500 ? status : 502);
      }
    }
    community.inject({ kind: "status", status: 200, body: `not JSON ${encodedForms(token()).join()}` });
    expect((await connectionStatus()).status).toBe(502);
    for (const kind of ["drop", "truncate"] as const) {
      community.inject({ kind });
      expect((await connectionStatus()).status).toBe(502);
    }
    // These answers end the connection.
    for (const status of [401, 403]) {
      const body = JSON.stringify({ detail: encodedForms(token()).join() });
      community.inject({ kind: "status", status, body });
      expect((await connectionStatus()).status).toBe(401);
      await login();
    }
    const ticketId = await report("submitted");
    const found = await expectNoToken([ticketId]);
    expect(found.get("replies")).toContain("before ");
    expect(found.get(`${ticketId} sent web-engine-logs.zip/logs/0000_lumina-web-engine.log`)).toContain("before ");
  });

  it("is not sent to the target of a redirect, and not in the report", async () => {
    const target = new MockServer();
    await target.start();
    try {
      await login();
      for (const status of [301, 302, 303, 307, 308]) {
        community.inject({
          kind: "status", status, headers: { Location: `${target.url}/${encodeURIComponent(token())}` },
        });
        expect((await connectionStatus()).status).toBe(502);
      }
      for (const status of [302, 307]) {
        feedback.override = (path) => (path.endsWith("/challenges")
          ? { status: 200, body: JSON.stringify(feedback.challenge) }
          : { status, body: "", headers: { Location: `${target.url}/v2/feedback/bundles` } });
        const ticketId = await report("failed");
        expect(replies.at(-1)).toContain('"error_type":"InvalidReceipt"');
        await expectNoToken([ticketId]);
      }
      expect([...target.requests, ...target.preflights]).toEqual([]);
      expect(community.requests.every(({ path }) => path.startsWith(COMMUNITY_PATH))).toBe(true);
    } finally {
      await target.stop();
    }
  });

  it("is not in the saved ticket, the copied text or the next attempt after a failed upload", async () => {
    await login();
    community.inject({ kind: "status", status: 500, body: JSON.stringify({ detail: `Bearer ${token()}` }) });
    expect((await connectionStatus()).status).toBe(502);
    feedback.inject({ kind: "status", status: 429 });
    const ticketId = await report("failed");
    expect(copied.length).toBe(2);
    expect(copied[0]).toContain("connect_url");
    await expectNoToken([ticketId]);

    const resubmitted = await engine.helpers.send("POST", `/api/feedback/bug-report/${ticketId}/resubmit`);
    expect(resubmitted.body.submission_status).toBe("submitted");
    replies.push(JSON.stringify(resubmitted.body));
    expect(feedback.bundles.length).toBe(1);
    await expectNoToken([ticketId]);
  });

  it("is not in a report that is refused", async () => {
    await login();
    const refused = await api("POST", "/api/feedback/bug-report", {});
    expect(refused.status).toBe(422);
    expect(feedback.requests).toEqual([]);
    await expectNoToken([]);
  });
});
