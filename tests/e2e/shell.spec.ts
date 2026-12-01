// SPDX-License-Identifier: AGPL-3.0-only
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2E_DIST, api, apiJson, expect, openApp, test } from "./fixtures";

test("first visit reloads once, isolates the page and shows the main interface", async ({ page, site }) => {
  let navigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations += 1;
  });
  await openApp(page, site);
  expect(navigations).toBe(2);
  await page.waitForTimeout(1500);
  expect(navigations).toBe(2);

  const health = await apiJson<{ worker_pool: { healthy: boolean } }>(page, "GET", "/api/health");
  expect(health.worker_pool.healthy).toBe(true);
  const headers = (await page.reload())!.headers();
  expect(headers).toMatchObject({
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
    "cross-origin-resource-policy": "same-origin",
  });
  expect(navigations).toBe(3);
});

test("does not start or reload repeatedly without a service worker", async ({ page, site }) => {
  let loads = 0;
  page.on("load", () => {
    // Firefox also reports the initial about:blank page.
    if (page.url().startsWith(site.url)) loads += 1;
  });
  // Act like a forced reload, where the service worker does not control the page.
  await page.addInitScript(() => {
    Object.defineProperty(ServiceWorkerContainer.prototype, "controller", { get: () => null });
  });
  await page.goto(site.url);
  const error = page.locator("#lumina-startup-error");
  await expect(error).toContainText("does not control this page", { timeout: 20_000 });
  await page.waitForTimeout(1500);
  expect(loads).toBe(2);
});

test("explains why it cannot start without cross-origin isolation", async ({ page, site }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "crossOriginIsolated", { get: () => false });
  });
  await page.goto(site.url);
  await expect(page.locator("#lumina-startup-error")).toContainText("Cross-origin isolation is not active", {
    timeout: 20_000,
  });
});

test("opens again offline with saved data and cached static files", async ({ page, site }) => {
  await openApp(page, site);
  await apiJson(page, "POST", "/api/e2e/library", { "materials/a/material.json": "saved" });
  await apiJson(page, "PUT", "/api/e2e/large/cache?text=large");
  const image = "/api/system/machine-registry/assets/build_plates/bed_cool.png";
  expect(await api(page, "GET", image)).toMatchObject({ status: 200, headers: { "content-type": "image/png" } });
  await page.waitForTimeout(500);

  await site.stop();
  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  expect((await api(page, "GET", image)).status).toBe(200);
  expect((await api(page, "GET", "/data/machine_registry/registry.json")).status).toBe(200);
  expect(await apiJson(page, "GET", "/api/e2e/library?path=materials/a/material.json")).toEqual({ text: "saved" });
  expect(await apiJson(page, "GET", "/api/e2e/large/cache")).toEqual({ text: "large" });
  await site.start();
});

test("unknown API, data and image paths never return the page", async ({ page, site }) => {
  await openApp(page, site);
  expect(await api(page, "GET", "/api/unknown")).toMatchObject({ status: 501 });
  expect(await api(page, "POST", "/api/convert/unknown", {})).toMatchObject({ status: 501 });
  expect(await api(page, "GET", "/api/system/machine-registry/assets/none.png")).toMatchObject({
    status: 404, text: '{"detail":"Machine registry asset not found"}',
  });
  expect((await api(page, "GET", "/data/none.json")).status).toBe(404);
  // An image request does not use the page's fetch, so it reaches the engine through the service worker.
  const loaded = await page.evaluate(() => new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(true);
    image.onerror = () => resolve(false);
    image.src = "/api/e2e/bytes";
  }));
  expect(loaded).toBe(false);
  expect(site.requests.filter((request) => request.includes("/api/"))).toEqual([]);
});

test("a new version waits for old tabs and does not reload them", async ({ context, page, site }) => {
  const next = mkdtempSync(join(tmpdir(), "lumina-e2e-"));
  cpSync(E2E_DIST, next, { recursive: true });
  const integrity = (text: string) => `sha256-${createHash("sha256").update(text).digest("base64")}`;
  const html = readFileSync(join(next, "index.html"), "utf8");
  const nextHtml = html.replace("<title>Lumina Studio</title>", "<title>Lumina Studio 2</title>");
  const worker = readFileSync(join(next, "sw.js"), "utf8");
  expect(worker).toContain(integrity(html));
  writeFileSync(join(next, "index.html"), nextHtml);
  writeFileSync(join(next, "sw.js"), worker.replace(integrity(html), integrity(nextHtml)));

  await openApp(page, site);
  let navigations = 0;
  page.on("framenavigated", () => {
    navigations += 1;
  });
  site.directory = next;
  await page.evaluate(async () => {
    const registration = (await navigator.serviceWorker.getRegistration())!;
    await registration.update();
    while (!registration.waiting) await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(navigations).toBe(0);
  await page.reload();
  await expect(page).toHaveTitle("Lumina Studio");

  await page.close();
  const reopened = await context.newPage();
  await expect(async () => {
    await reopened.goto("about:blank");
    await reopened.waitForTimeout(500);
    await reopened.goto(site.url);
    await expect(reopened).toHaveTitle("Lumina Studio 2", { timeout: 1000 });
  }).toPass({ timeout: 20_000 });
  await expect(reopened.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
});
