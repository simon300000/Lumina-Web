// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Bug reports with a mock server on 127.0.0.1. The address is set with a route that only exists in the test
 * build (`/api/e2e/env`). It is lost after a reload, so every test sets it again before it sends something.
 */
import type { Fault } from "../../web/test/mocks/base";
import { FEEDBACK_HEADERS, FeedbackServer } from "../../web/test/mocks/feedback_server";
import { type Page, type Site, api, apiJson, expect, openApp, test as base } from "./services_fixtures";

const test = base.extend<{ server: FeedbackServer; consoleText: string[] }>({
  // eslint-disable-next-line no-empty-pattern
  server: async ({}, use) => {
    const server = new FeedbackServer();
    await server.start();
    await use(server);
    await server.stop();
    expect(server.errors).toEqual([]);
  },
  consoleText: async ({ page }, use) => {
    const text: string[] = [];
    page.on("console", (message) => text.push(message.text()));
    page.on("worker", (worker) => worker.on("console", (message) => text.push(message.text())));
    await use(text);
  },
});

const REPORT = {
  description: "e2e report",
  needs_reply: false,
  context: {
    url: "http://localhost/", user_agent: "UA", screen_width: 1920, screen_height: 1080, device_pixel_ratio: 2,
    app_version: "2.0.1", language: "zh", theme: "dark", active_tab: "converter",
    active_session_ids: { converter: null, single_stage: null },
  },
};

/**
 * Playwright's WebKit does not send preflights. Chromium was not checked again since the tests use a local proxy.
 */
const sendsPreflights = (browserName: string) => browserName === "firefox";

interface Status {
  ticket_id: string;
  assembly_status: string;
  submission_status: string;
  error_type: string | null;
  uploaded_attachments: string[];
}

async function open(page: Page, site: Site, url: string): Promise<void> {
  await openApp(page, site);
  await apiJson(page, "PUT", "/api/e2e/env", { LUMINA_FEEDBACK_SERVER_URL: url });
}

const getStatus = (page: Page, ticketId: string) =>
  apiJson<Status>(page, "GET", `/api/feedback/bug-report/${ticketId}/status`);

async function waitForUpload(page: Page, ticketId: string): Promise<Status> {
  await expect.poll(async () => (await getStatus(page, ticketId)).submission_status, { timeout: 30_000 })
    .not.toBe("pending");
  return getStatus(page, ticketId);
}

async function submit(page: Page): Promise<string> {
  const response = await apiJson<Status>(page, "POST", "/api/feedback/bug-report", REPORT);
  expect(response.submission_status).toBe("pending");
  return response.ticket_id;
}

/** The welcome tour and the announcement cover the page on a first visit. */
async function closeStartupDialogs(page: Page): Promise<void> {
  const startup = page.locator('[aria-labelledby="tutorial-welcome-title"], [aria-label="版本更新"]');
  for (const remaining of [1, 0]) {
    await startup.first().waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(startup).toHaveCount(remaining, { timeout: 5_000 }).catch(() => undefined);
  }
  await expect(startup).toHaveCount(0);
}

/** Open the report form from the menu. */
async function openReportForm(page: Page) {
  await page.getByTestId("header-menu-button").click();
  await page.getByRole("button", { name: "反馈问题" }).click();
  const dialog = page.getByRole("dialog", { name: "反馈问题" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("the report form sends a complete ticket", async ({ page, site, server, consoleText, browserName }) => {
  await open(page, site, server.url);
  await closeStartupDialogs(page);
  const dialog = await openReportForm(page);
  await dialog.locator("#bug-report-description").fill("颜色不对 <b>");
  await dialog.locator("#bug-report-contact").fill("private-contact@example.com");
  await dialog.locator("#bug-report-screenshot").setInputFiles({
    name: "shot.png", mimeType: "image/png", buffer: Buffer.from("png data"),
  });
  await dialog.getByRole("button", { name: "移除截图" }).waitFor();
  await dialog.locator('button[type="submit"]').click();

  await expect(dialog.getByTestId("bug-report-upload-status")).toHaveAttribute("data-status", "submitted", {
    timeout: 30_000,
  });
  const ticketId = (await dialog.getByTestId("bug-report-ticket-id").textContent())!;
  expect(ticketId).toMatch(/^LUM-[0-9]{6}-[0-9a-f]{8}$/);
  expect(server.bundles.map((bundle) => bundle.ticketId)).toEqual([ticketId]);
  const { report, attachments } = server.bundles[0];
  expect(report.ticket).toMatchObject({
    description: "颜色不对 <b>", user_contact: "private-contact@example.com", needs_reply: true,
    context: { language: "zh", active_tab: "converter" },
  });
  expect(attachments.get("screenshot.png")!.toString()).toBe("png data");
  expect([...attachments.keys()]).toEqual(
    expect.arrayContaining(["session-data.zip", "web-engine-logs.zip"]),
  );
  expect(attachments.has("backend-logs.zip")).toBe(false);

  // The browser asked once whether it may send exactly the headers that upstream sends, and only for the bundle.
  // The challenge request needs no preflight. `multipart/form-data` does not either, so `content-type` is not
  // in the list.
  if (sendsPreflights(browserName)) {
    expect(server.preflights.map(({ path }) => path)).toEqual(["/v2/feedback/bundles"]);
    const [{ headers }] = server.preflights;
    expect(headers["access-control-request-method"]).toBe("POST");
    expect(String(headers["access-control-request-headers"]).split(",").map((name) => name.trim()).sort())
      .toEqual(FEEDBACK_HEADERS.filter((name) => name !== "content-type"));
  }
  for (const request of server.requests) {
    expect(Object.keys(request.headers).filter((name) => name.startsWith("x-")).sort())
      .toEqual(request.path.endsWith("/bundles") ? FEEDBACK_HEADERS.slice(1) : []);
    for (const name of ["cookie", "authorization", "referer"]) expect(request.headers[name], name).toBeUndefined();
    expect(request.headers.origin).toBe(site.url);
  }
  const proof = String(server.requests[1].headers["x-lumina-proof"]);
  expect(consoleText.join("\n")).not.toContain("private-contact");
  expect(consoleText.join("\n")).not.toContain(server.challenge.challenge);
  expect(proof).toMatch(/^[0-9]+$/);
});

test("a failed upload can be copied, sent by mail, and tried again", async ({ page, site, server }) => {
  server.inject({ kind: "status", status: 429 }, () => true, 1);
  await open(page, site, server.url);
  await closeStartupDialogs(page);
  const dialog = await openReportForm(page);
  await dialog.locator("#bug-report-description").fill("上传失败");
  await dialog.getByText("需要人工回复 / 修复后通知我").click();
  await dialog.locator('button[type="submit"]').click();
  const status = dialog.getByTestId("bug-report-upload-status");
  await expect(status).toHaveAttribute("data-status", "failed", { timeout: 30_000 });
  const ticketId = (await dialog.getByTestId("bug-report-ticket-id").textContent())!;

  // The copied text and the mail contain the whole report.
  const text = (await dialog.getByTestId("bug-report-submitted-fallback-text").textContent())!;
  expect(JSON.parse(text)).toMatchObject({ description: "上传失败", needs_reply: false });
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (value: string) => {
          (window as unknown as { copied: string }).copied = value;
          return Promise.resolve();
        },
      },
    });
  });
  await dialog.getByTestId("bug-report-copy-submitted-report").click();
  expect(await page.evaluate(() => (window as unknown as { copied: string }).copied)).toBe(text);
  const mail = new URL((await dialog.locator('a[href^="mailto:"]').getAttribute("href"))!);
  expect(mail.searchParams.get("subject")).toBe(`Lumina Studio bug report ${ticketId}`);
  expect(mail.searchParams.get("body")).toBe(text);
  const qqMail = dialog.locator('a[href="https://mail.qq.com/"]');
  await expect(qqMail).toHaveAttribute("rel", "noreferrer");

  await dialog.getByTestId("bug-report-upload-retry").click();
  await expect(status).toHaveAttribute("data-status", "submitted", { timeout: 30_000 });
  expect(server.bundles.map((bundle) => bundle.ticketId)).toEqual([ticketId]);
});

test("tickets and their attachments stay after a reload", async ({ page, site, server }) => {
  // Browsers can send a request again by themselves when the connection is lost, so do not count them.
  let dropConnections = true;
  server.inject({ kind: "drop" }, () => dropConnections, Infinity);
  await open(page, site, server.url);
  const ticketId = await submit(page);
  expect(await waitForUpload(page, ticketId)).toMatchObject({
    assembly_status: "done", submission_status: "failed", error_type: "ConnectError",
  });
  expect(server.bundles).toEqual([]);

  await page.reload();
  await open(page, site, server.url);
  // Wait until the files of the old engine are cleaned up.
  await page.waitForTimeout(1000);
  expect((await getStatus(page, ticketId)).submission_status).toBe("failed");
  dropConnections = false;
  const result = await apiJson<Status>(page, "POST", `/api/feedback/bug-report/${ticketId}/resubmit`);
  expect(result.submission_status).toBe("submitted");
  const { attachments } = server.bundles[0];
  expect([...attachments.keys()]).toEqual(["session-data.zip", "web-engine-logs.zip"]);
  expect(result.uploaded_attachments).toEqual([...attachments.keys()]);

  await page.reload();
  await open(page, site, server.url);
  expect((await getStatus(page, ticketId)).submission_status).toBe("submitted");
  expect((await api(page, "GET", "/api/feedback/bug-report/LUM-202001-00000000/status")).status).toBe(404);
});

test("an upload that is refused by CORS fails", async ({ page, site, server, browserName }) => {
  const sentBundle = () => server.requests.some(({ path }) => path.endsWith("/bundles"));
  const refused = { submission_status: "failed", error_type: "ConnectError" };
  // The answer to the first request cannot be read, so the report is not sent.
  server.allowOrigin = null;
  await open(page, site, server.url);
  const ticketId = await submit(page);
  expect(await waitForUpload(page, ticketId)).toMatchObject(refused);
  expect(sentBundle()).toBe(false);

  if (!sendsPreflights(browserName)) return;
  // One header is not allowed, so the browser does not send the report.
  server.allowOrigin = "*";
  server.allowHeaders = FEEDBACK_HEADERS.filter((name) => name !== "x-lumina-proof");
  expect(await apiJson<Status>(page, "POST", `/api/feedback/bug-report/${ticketId}/resubmit`)).toMatchObject(refused);
  expect(server.preflights.length).toBeGreaterThanOrEqual(1);
  expect(sentBundle()).toBe(false);
});

test("redirects are not followed", async ({ page, site, server }) => {
  const other = new FeedbackServer();
  await other.start();
  try {
    const location = `${other.url}/v2/feedback/bundles`;
    server.inject({ kind: "status", status: 307, headers: { Location: location } }, ({ path }) =>
      path.endsWith("/bundles"));
    await open(page, site, server.url);
    const ticketId = await submit(page);
    // As in upstream, the empty answer is not a valid receipt.
    expect(await waitForUpload(page, ticketId)).toMatchObject({
      submission_status: "failed", error_type: "InvalidReceipt",
    });
    expect([...other.requests, ...other.preflights]).toEqual([]);
  } finally {
    await other.stop();
  }
});

test("the page stays responsive during proof of work, which can be cancelled", async ({ page, site, server }) => {
  await open(page, site, server.url);
  const result = await page.evaluate(async () => {
    const controller = new AbortController();
    const post = (bits: number, signal?: AbortSignal) => fetch("/api/e2e/task", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task: "feedback.proof_of_work", payload: { challenge: "never-found-quickly", ticketId: "t", bits },
      }),
      signal,
    });
    const started = performance.now();
    const long = post(26, controller.signal).then(() => "finished", (error: Error) => error.name);
    const health = await fetch("/api/health");
    const responded = performance.now() - started;
    setTimeout(() => controller.abort(), 200);
    const outcome = await long;
    // The Worker is free again.
    const short = await post(4).then((response) => response.json() as Promise<{ result: string }>);
    return { health: health.status, responded, outcome, short: short.result };
  });
  expect(result).toMatchObject({ health: 200, outcome: "AbortError", short: expect.stringMatching(/^[0-9]+$/) as unknown });
  expect(result.responded).toBeLessThan(5000);
});

test("nothing is sent when uploads are off", async ({ page, site, server }) => {
  await open(page, site, "off");
  const response = await apiJson<Status>(page, "POST", "/api/feedback/bug-report", REPORT);
  expect(response.submission_status).toBe("disabled");
  expect((await waitForUpload(page, response.ticket_id)).submission_status).toBe("disabled");
  expect(await api(page, "POST", `/api/feedback/bug-report/${response.ticket_id}/resubmit`)).toMatchObject({
    status: 503, text: JSON.stringify({ detail: "Feedback upload is disabled on this installation" }),
  });
  expect(server.requests).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------
// Time limits. They are not the same as upstream's (see `timeLimits`). Upstream's results are in `timeouts.json`.
// The engine runs in a Worker, where `page.clock` has no effect, so these tests use a short setting.

const LIMIT_S = 2;
const RETRY_DELAY_MS = 2000;

/** Send a ticket with an image of this size. */
async function submitImage(page: Page, size: number): Promise<string> {
  return page.evaluate(async ([report, bytes]) => {
    const form = new FormData();
    form.append("request_payload", JSON.stringify(report));
    form.append("original_image", new File([new Uint8Array(bytes as number)], "image.png", { type: "image/png" }));
    const response = await fetch("/api/feedback/bug-report", { method: "POST", body: form });
    const ticket = await response.json() as { ticket_id: string };
    if (response.status !== 200) throw new Error(JSON.stringify(ticket));
    return ticket.ticket_id;
  }, [REPORT, size] as const);
}

/** Make all requests to `path` fail. Returns the time of every request that arrives, with its size. */
function failAll(server: FeedbackServer, path: string, fault: Fault) {
  const arrived: { path: string; time: number; size: number }[] = [];
  server.inject(fault, (request) => {
    const name = request.path.split("/").at(-1)!;
    arrived.push({ path: name, time: Date.now(), size: request.body.length });
    return name === path;
  }, Infinity);
  return arrived;
}

async function openWithTimeout(page: Page, site: Site, url: string, seconds: number): Promise<void> {
  await open(page, site, url);
  await apiJson(page, "PUT", "/api/e2e/env", { LUMINA_FEEDBACK_SERVER_TIMEOUT_S: String(seconds) });
}

test("time limits: slow answers that continue are accepted", async ({ page, site, server }) => {
  server.inject({ kind: "delay", ms: 1000 }, ({ path }) => path.endsWith("/challenges"));
  // In total this takes longer than the limit.
  const parts = ['{"sta', 'tus": "rec', 'eived"}'];
  server.inject({ kind: "drip", parts, ms: 1000, end: true }, ({ path }) => path.endsWith("/bundles"));
  await openWithTimeout(page, site, server.url, LIMIT_S);
  const ticketId = await submitImage(page, 10);
  const started = Date.now();
  expect((await waitForUpload(page, ticketId)).submission_status).toBe("submitted");
  expect(Date.now() - started).toBeGreaterThan(LIMIT_S * 1000);
});

for (const kind of ["drop", "truncate"] as const) {
  test(`time limits: a lost connection (${kind}) fails without waiting`, async ({ page, site, server }) => {
    failAll(server, "bundles", { kind });
    await openWithTimeout(page, site, server.url, 60);
    const ticketId = await submitImage(page, 10);
    // Two attempts. Waiting for the limit would take longer than `waitForUpload` allows.
    expect(await waitForUpload(page, ticketId)).toMatchObject({
      submission_status: "failed", error_type: "ConnectError",
    });
    expect(server.bundles).toEqual([]);
  });
}

// The time from the first request until the second attempt, which follows after a pause of 2 seconds.
test("time limits: no answer, without a body", async ({ page, site, server }) => {
  const arrived = failAll(server, "challenges", { kind: "hang" });
  await openWithTimeout(page, site, server.url, LIMIT_S);
  expect(await waitForUpload(page, await submit(page))).toMatchObject({
    submission_status: "failed", error_type: "TimeoutException",
  });
  expect(arrived.map(({ path }) => path)).toEqual(["challenges", "challenges"]);
  const milliseconds = arrived[1].time - arrived[0].time - RETRY_DELAY_MS;
  expect(milliseconds).toBeGreaterThan(LIMIT_S * 1000 - 700);
  expect(milliseconds).toBeLessThan(LIMIT_S * 1000 + 3000);
});

// With this image, the estimated time for the upload is at least 6 seconds. The real upload takes much less.
const IMAGE_SIZE = 96 * 1024;

test("time limits differ: no answer after an upload stops later than upstream", async ({ page, site, server }) => {
  test.setTimeout(90_000);
  const arrived = failAll(server, "bundles", { kind: "hang" });
  await openWithTimeout(page, site, server.url, LIMIT_S);
  expect(await waitForUpload(page, await submitImage(page, IMAGE_SIZE))).toMatchObject({
    submission_status: "failed", error_type: "TimeoutException",
  });
  expect(arrived.map(({ path }) => path)).toEqual(["challenges", "bundles", "challenges", "bundles"]);
  const milliseconds = arrived[2].time - arrived[1].time - RETRY_DELAY_MS;
  // Upstream stops 2 seconds after the upload.
  const limit = LIMIT_S * 1000 + arrived[1].size / 16.384;
  expect(limit).toBeGreaterThan(8000);
  expect(milliseconds).toBeGreaterThan(limit - 700);
  expect(milliseconds).toBeLessThan(limit + 3000);
});

test("time limits: an answer that stops, also after an upload", async ({ page, site, server }) => {
  const arrived = failAll(server, "bundles", { kind: "drip", parts: ['{"sta', "tus"], ms: 500, end: false });
  await openWithTimeout(page, site, server.url, LIMIT_S);
  expect(await waitForUpload(page, await submitImage(page, IMAGE_SIZE))).toMatchObject({
    submission_status: "failed", error_type: "TimeoutException",
  });
  expect(arrived.map(({ path }) => path)).toEqual(["challenges", "bundles", "challenges", "bundles"]);
  // The estimated time for the upload is not added. The limit starts again with the second part.
  const milliseconds = arrived[2].time - arrived[1].time - 1000 - RETRY_DELAY_MS;
  expect(milliseconds).toBeGreaterThan(LIMIT_S * 1000 - 700);
  expect(milliseconds).toBeLessThan(LIMIT_S * 1000 + 3000);
});
