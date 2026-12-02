// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The license page is a static page of the site, not the application. All of its texts are published with the
 * site, cached with its version, and open online and offline, in builds and on the development server.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_DIST, PRODUCTION_DIST, expect, openApp, test, type Page } from "./fixtures";

function links(directory: string): string[] {
  const html = readFileSync(join(directory, "licenses/index.html"), "utf8");
  return [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => href).filter((href) => href.startsWith("files/"));
}

async function openAll(page: Page, hrefs: string[]): Promise<void> {
  const results = await page.evaluate(async (paths) => Promise.all(paths.map(async (path) => {
    const response = await fetch(new URL(path, location.href));
    return [path, response.status, response.headers.get("content-type") ?? ""] as const;
  })), hrefs);
  for (const [path, status, type] of results) {
    expect(status, path).toBe(200);
    expect(type, path).not.toContain("text/html");
  }
}

test("the published license texts match the page", () => {
  for (const directory of [PRODUCTION_DIST, E2E_DIST]) {
    const hrefs = links(directory);
    expect(hrefs.length).toBeGreaterThan(50);
    expect(hrefs).toContain("files/repo/LICENSE.txt");
    expect(hrefs).toContain("files/npm/_react-three/fiber_9.6.1/LICENSE.txt");
    for (const href of hrefs) expect(readFileSync(join(directory, "licenses", href)).length, href).toBeGreaterThan(0);
  }
});

test("the license page opens online and offline", async ({ page, site }) => {
  await openApp(page, site);
  await page.goto(new URL("/licenses/index.html", page.url()).href);
  await expect(page.getByRole("heading", { level: 1, name: "Licenses" })).toBeVisible();
  const hrefs = links(site.directory);
  await openAll(page, hrefs);

  await site.stop();
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Licenses" })).toBeVisible();
  await openAll(page, hrefs);
  await page.getByRole("link", { name: "Back to the application" }).click();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await site.start();
});

test("the development server shows the license page", async ({ page }) => {
  await page.goto(new URL("/licenses/index.html", process.env.LUMINA_DEV_URL!).href);
  await expect(page.getByRole("heading", { level: 1, name: "Licenses" })).toBeVisible();
  await openAll(page, await page.evaluate(() =>
    [...document.querySelectorAll("a")].map((a) => a.getAttribute("href")!).filter((href) => href.startsWith("files/"))));
});
