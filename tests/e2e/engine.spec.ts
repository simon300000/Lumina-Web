// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import {
  CORE_VALIDATION, OUT_OF_MEMORY, WORKER_STOPPED, api, apiJson, expect, openApp, test, type Page,
} from "./fixtures";

interface StoredFile {
  url: string;
  file_id: string;
}

const createFile = (page: Page, query: string) => apiJson<StoredFile>(page, "POST", `/api/e2e/files?${query}`);
const createSession = (page: Page) =>
  apiJson<{ session_id: string; engine_id: string }>(page, "POST", "/api/e2e/session");

async function runTask(page: Page, task: string, payload: unknown, threads = 1) {
  return api(page, "POST", "/api/e2e/task", { task, payload, threads });
}

test.beforeEach(async ({ page, site }) => {
  await openApp(page, site);
});

// The engine answers the page, and the service worker answers all other requests, such as those of a Worker.
for (const from of ["page", "Worker"]) test(`serves stored files with upstream's GET, HEAD and Range behaviour to a ${from}`, async ({ page }) => {
  const { url } = await createFile(page, `filename=${encodeURIComponent("模型.3mf")}&ttl=600`);
  const requests = await page.evaluate(async ([target, inWorker]) => {
    const request = async (address: string, init?: RequestInit) => {
      const response = await fetch(address, init);
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers) as Record<string, string>,
        text: init?.method === "HEAD" ? "" : await response.text(),
      };
    };
    const script = `const request = ${request}; onmessage = async ({ data }) => postMessage(await request(...data));`;
    const worker = inWorker ? new Worker(URL.createObjectURL(new Blob([script], { type: "text/javascript" }))) : null;
    const send = (init?: RequestInit): ReturnType<typeof request> => {
      const address = new URL(target as string, location.href).href;
      if (worker === null) return request(address, init);
      worker.postMessage([address, init]);
      return new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve(data);
        worker.onerror = () => reject(new Error("The Worker failed"));
      });
    };
    return {
      get: await send(),
      head: await send({ method: "HEAD" }),
      range: await send({ headers: { Range: "bytes=2-4" } }),
      invalid: await send({ headers: { Range: "bytes=50-60" } }),
    };
  }, [url, from === "Worker"] as const);
  expect(requests.get).toMatchObject({
    status: 200,
    text: "0123456789",
    headers: {
      "content-type": "application/vnd.ms-package.3dmanufacturing-3dmodel+xml",
      "content-disposition": "attachment; filename*=utf-8''%E6%A8%A1%E5%9E%8B.3mf",
      "cache-control": "no-cache, no-store, must-revalidate",
      "accept-ranges": "bytes",
      "content-length": "10",
      ...(from === "Worker" ? { "cross-origin-resource-policy": "same-origin" } : {}),
    },
  });
  expect(requests.head).toMatchObject({ status: 405, headers: { allow: "GET" } });
  expect(requests.range).toMatchObject({
    status: 206, text: "234", headers: { "content-range": "bytes 2-4/10", "content-length": "3" },
  });
  expect(requests.invalid).toMatchObject({ status: 416, headers: { "content-range": "bytes */10" } });
  expect(await api(page, "GET", "/api/files/none")).toMatchObject({
    status: 404, text: '{"detail":"File not found or expired"}',
  });
});

test("reads a large file completely", async ({ page }) => {
  const size = 20_000_000;
  const { url } = await createFile(page, `filename=large.3mf&ttl=600&size=${size}`);
  const result = await page.evaluate(async (target) => {
    const bytes = new Uint8Array(await (await fetch(target)).arrayBuffer());
    return { size: bytes.length, valid: bytes.every((value, index) => value === index % 251) };
  }, url);
  expect(result).toEqual({ size, valid: true });
});

test("saves download links with the stored content and name", async ({ page }) => {
  const size = 5_000_000;
  const { url } = await createFile(page, `filename=${encodeURIComponent("模型 1.3mf")}&ttl=600&size=${size}`);
  // `SlicerSelector` clicks a link outside the document. Other panels show a link in the page.
  for (const attached of [false, true]) {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.evaluate(([target, inPage]) => {
        const link = document.createElement("a");
        link.href = target as string;
        link.download = "";
        const child = link.appendChild(document.createElement("span"));
        if (!inPage) return link.click();
        document.body.append(link);
        child.click();
      }, [url, attached] as const),
    ]);
    expect(download.suggestedFilename()).toBe("模型 1.3mf");
    const content = readFileSync(await download.path());
    expect(content.length).toBe(size);
    expect(content.every((value, index) => value === index % 251)).toBe(true);
  }

  const [dialog] = await Promise.all([
    page.waitForEvent("dialog").then(async (shown) => {
      await shown.dismiss();
      return shown;
    }),
    page.evaluate(() => {
      const link = document.createElement("a");
      link.href = "/api/files/none";
      link.download = "";
      link.click();
    }),
  ]);
  expect(dialog.message()).toContain("HTTP 404");
});

test("session files need their session, and kept downloads stay after the tab closes", async ({ context, page, site }) => {
  const session = await createSession(page);
  const preview = await createFile(page, `filename=a.png&session_id=${session.session_id}`);
  const result = await createFile(page, `filename=a.3mf&session_id=${session.session_id}`);
  expect((await api(page, "GET", preview.url)).status).toBe(200);

  const other = await context.newPage();
  await openApp(other, site);
  // The other tab can also read it while the owner is running.
  expect((await api(other, "GET", preview.url)).status).toBe(200);
  expect(await api(other, "POST", "/api/session/heartbeat", { session_id: session.session_id })).toMatchObject({
    status: 404, text: '{"detail":"Session not found"}',
  });

  await page.evaluate(([sessionId, fileId]) => {
    addEventListener("pagehide", () => {
      navigator.sendBeacon("/api/session/close", new Blob(
        [JSON.stringify({ session_id: sessionId, keep_file_ids: [fileId] })], { type: "application/json" },
      ));
    });
  }, [session.session_id, result.file_id]);
  await page.close({ runBeforeUnload: true });
  await expect.poll(async () => (await api(other, "GET", preview.url)).status).toBe(404);
  expect(await api(other, "GET", result.url)).toMatchObject({ status: 200, text: "0123456789" });
});

test("handles uploads, 422 errors, response types and headers through axios", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const http = window.__luminaAxios;
    const form = new FormData();
    form.append("file", new File(["内容"], "图.txt"));
    form.append("names", "a");
    form.append("names", "b");
    const progress: [number, number | undefined][] = [];
    const upload = await http.post("/api/e2e/upload", form, {
      params: { scale: "2" },
      onUploadProgress: (event) => progress.push([event.loaded, event.total]),
    });
    const invalid = await http.post("/api/e2e/upload?scale=0", new FormData(), { validateStatus: () => true });
    const rejected = await http.post("/api/e2e/upload?scale=0", new FormData())
      .catch((error) => ({ code: error.code, message: error.message, status: error.response.status }));
    const buffer = await http.get("/api/e2e/bytes", { responseType: "arraybuffer" });
    const blob = await http.get("/api/e2e/bytes", { responseType: "blob" });
    return {
      upload: upload.data as unknown,
      progress,
      invalid: [invalid.status, invalid.data as unknown],
      rejected,
      bytes: [...new Uint8Array(buffer.data as ArrayBuffer)],
      blob: [(blob.data as Blob).size, (blob.data as Blob).type],
      header: String(buffer.headers["x-test"]),
      requestId: String(buffer.headers["x-request-id"]),
    };
  });
  expect(result.upload).toEqual({ name: "图.txt", size: 6, text: "内容", names: ["a", "b"], ratio: 0.5, scale: 2 });
  expect(result.progress.at(-1)).toEqual([8, 8]);
  expect(result.invalid).toEqual([422, {
    detail: [
      { loc: ["query", "scale"], msg: "Input should be greater than or equal to 1", type: "greater_than_equal" },
      { loc: ["body", "file"], msg: "Field required", type: "missing" },
    ],
  }]);
  expect(result.rejected).toEqual({
    code: "ERR_BAD_REQUEST", message: "Request failed with status code 422", status: 422,
  });
  expect(result.bytes).toEqual([0, 1, 254, 255]);
  expect(result.blob).toEqual([4, "application/octet-stream"]);
  expect(result.header).toBe("yes");
  expect(result.requestId).toMatch(/^[0-9a-f]{32}$/);
});

test("cancels and times out requests, and the engine keeps its sessions", async ({ page }) => {
  const session = await createSession(page);
  const outcome = await page.evaluate(async () => {
    const http = window.__luminaAxios;
    const run = async (task: string, options: object, cancelAfter?: number) => {
      const controller = new AbortController();
      if (cancelAfter !== undefined) setTimeout(() => controller.abort(), cancelAfter);
      const started = performance.now();
      const code = await http.post("/api/e2e/task", { task, payload: { ms: 30_000 } }, {
        signal: controller.signal, ...options,
      }).then(() => "done", (error) => error.code as string);
      return { code, quick: performance.now() - started < 5000 };
    };
    const results = [
      await run("e2e.spin", {}, 300),
      await run("e2e.block", {}, 300),
      await run("e2e.spin", { timeout: 300 }),
    ];
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const name = await fetch("/api/e2e/task", {
      method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "e2e.block", payload: { ms: 30_000 } }),
    }).then(() => "done", (error) => (error as Error).name);
    return { results, name };
  });
  expect(outcome).toEqual({
    results: [
      { code: "ERR_CANCELED", quick: true },
      { code: "ERR_CANCELED", quick: true },
      { code: "ECONNABORTED", quick: true },
    ],
    name: "AbortError",
  });

  // Four blocked tasks would use every Worker if cancelled tasks were not terminated.
  const started = Date.now();
  const results = await Promise.all(Array.from({ length: 5 }, () => runTask(page, "e2e.spin", { ms: 100 })));
  expect(results.map((result) => result.status)).toEqual([200, 200, 200, 200, 200]);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect((await api(page, "POST", "/api/session/heartbeat", session)).status).toBe(200);
});

test("recovers from task errors, full memory and Worker crashes", async ({ page }) => {
  const session = await createSession(page);
  const [crash, other] = await Promise.all([
    runTask(page, "e2e.crash", null),
    runTask(page, "e2e.spin", { ms: 500 }),
  ]);
  expect(crash).toMatchObject(WORKER_STOPPED);
  expect(other.status).toBe(200);
  expect(await runTask(page, "e2e.fail", null)).toMatchObject(CORE_VALIDATION);
  expect(await runTask(page, "e2e.memory", null)).toMatchObject(OUT_OF_MEMORY);
  expect((await runTask(page, "e2e.spin", { ms: 1 })).status).toBe(200);
  expect((await api(page, "POST", "/api/session/heartbeat", session)).status).toBe(200);
});

test("runs parts of a task in helper Workers within the thread limit", async ({ page }) => {
  for (const threads of [1, 2]) {
    const { status, text } = await runTask(page, "e2e.map", { count: 6 }, threads);
    expect(status, text).toBe(200);
    const { result } = JSON.parse(text) as { result: { threads: number; values: number[] } };
    expect(result.threads).toBeLessThanOrEqual(threads);
    expect(result.values).toEqual([0.5, 1.5, 2.5, 3.5, 4.5, 5.5]);
  }
});

test("never shows an unfinished file and deletes it after the next start", async ({ page }) => {
  const listFiles = () => page.evaluate(async () => {
    const names: string[] = [];
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("lumina", { create: true });
    for await (const [directory, handle] of root.entries()) {
      for await (const name of (handle as FileSystemDirectoryHandle).keys()) names.push(`${directory}/${name}`);
    }
    return names;
  });
  const kept = await createFile(page, "filename=kept.3mf&ttl=600");
  await apiJson(page, "PUT", "/api/e2e/large/cache?text=first");
  const { path } = await apiJson<{ path: string }>(page, "POST", "/api/e2e/partial");
  expect(await listFiles()).toContain(path);

  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(listFiles).not.toContain(path);
  expect((await api(page, "GET", kept.url)).text).toBe("0123456789");
  expect(await apiJson(page, "GET", "/api/e2e/large/cache")).toEqual({ text: "first" });
});

test("starts a new engine after a crash and reports lost sessions", async ({ page }) => {
  const session = await createSession(page);
  await api(page, "POST", "/api/e2e/crash-engine").catch(() => null);
  await expect.poll(async () => (await api(page, "GET", "/api/health").catch(() => null))?.status).toBe(200);
  await expect.poll(async () =>
    (await api(page, "POST", "/api/session/heartbeat", session).catch(() => null))?.text,
  ).toBe('{"detail":"Session not found"}');
});

test("keeps the old database when another tab blocks an upgrade", async ({ context, page, site }) => {
  await apiJson(page, "POST", "/api/e2e/library", { "materials/a.json": "saved" });
  const other = await context.newPage();
  await other.goto(`${site.url}/data-license.html`);
  const blocked = await other.evaluate(() => new Promise((resolve) => {
    const request = indexedDB.open("lumina-web", 999);
    request.onupgradeneeded = () => request.transaction!.abort();
    request.onerror = (event) => event.preventDefault();
    request.onblocked = () => resolve(true);
    request.onsuccess = () => resolve(false);
  }));
  expect(blocked).toBe(true);
  // The tab that was already open can still use its data.
  expect(await apiJson(page, "GET", "/api/e2e/library?path=materials/a.json")).toEqual({ text: "saved" });
});
