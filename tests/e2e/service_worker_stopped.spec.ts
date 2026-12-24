// SPDX-License-Identifier: AGPL-3.0-only
/**
 * API requests that the service worker does not answer. When memory is low, WebKit stops the process of the
 * service worker. The requests that it was handling then go to the static host, which knows no `/api` path and
 * returns the page. A test cannot stop this process, so here the service worker ignores these requests, which has
 * the same result in every browser. The interface must still get the files:
 * - `fetch` never uses the service worker for them.
 * - An image is loaded once more through the engine, without an error for the interface.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2E_DIST, type Page, type Site, apiJson, expect, openApp, test } from "./fixtures";

/** Open a site whose service worker passes `/api` requests on to the static host. */
async function openWithoutAnswers(page: Page, site: Site): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "lumina-e2e-"));
  cpSync(E2E_DIST, directory, { recursive: true });
  const ignore = `self.addEventListener("fetch", (event) => {
    if (new URL(event.request.url).pathname.startsWith("/api/")) event.stopImmediatePropagation();
  });\n`;
  const worker = join(directory, "sw.js");
  writeFileSync(worker, ignore + readFileSync(worker, "utf8"));
  site.directory = directory;
  await openApp(page, site);
}

/** A PNG image of 3 × 2 pixels. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mP4z8AAQQxwFgBB0gX7b/EWxwAAAABJRU5ErkJggg==";

/** Store a file with the text "0123456789", or with the bytes of `base64`. Returns its URL. */
async function store(page: Page, filename: string, base64?: string): Promise<string> {
  const { session_id } = await apiJson<{ session_id: string }>(page, "POST", "/api/e2e/session");
  const query = new URLSearchParams({ filename, session_id, ...(base64 === undefined ? {} : { base64 }) });
  return (await apiJson<{ url: string }>(page, "POST", `/api/e2e/files?${query}`)).url;
}

const apiRequests = (site: Site) => site.requests.filter((request) =>
  request.includes(" /api/") && !request.includes("/machine-registry/assets/"));

/** The static host got these requests on purpose, so `fixtures.ts` must not report them. */
function forget(site: Site, requests: string[]): void {
  site.requests.splice(0, Infinity, ...site.requests.filter((request) => !requests.includes(request)));
}

test("fetch gets stored files without the service worker", async ({ page, site }) => {
  await openWithoutAnswers(page, site);
  const url = await store(page, "a.3mf");
  const read = (range?: string) => page.evaluate(async ([target, value]) => {
    const response = await fetch(target!, value ? { headers: { Range: value } } : {});
    return [response.status, response.headers.get("content-type"), await response.text()];
  }, [url, range]);
  const type = "application/vnd.ms-package.3dmanufacturing-3dmodel+xml";
  expect(await read()).toEqual([200, type, "0123456789"]);
  expect(await read("bytes=2-4")).toEqual([206, type, "234"]);
  // The check before a download only needs the headers (`assertResourceDownloadAvailable`).
  expect(await page.evaluate(async (target) => {
    const response = await fetch(target, { headers: { Range: "bytes=0-0" } });
    await response.body!.cancel();
    return response.status;
  }, url)).toBe(206);
  // A file is only held until its body was read or cancelled.
  await expect.poll(() => page.evaluate(async () => {
    const { held = [] } = await navigator.locks.query();
    return held.filter((lock) => lock.name!.startsWith("lumina-file:")).length;
  })).toBe(0);
  expect(apiRequests(site)).toEqual([]);
});

for (const place of ["in the page", "outside the page"]) {
  test(`an image ${place} is loaded again through the engine`, async ({ page, site }) => {
    await openWithoutAnswers(page, site);
    const load = (url: string) => page.evaluate(([target, inPage]) => new Promise((resolve) => {
      const image = document.createElement("img");
      let errors = 0;
      image.onerror = () => {
        errors += 1;
        setTimeout(() => resolve({ errors, width: image.naturalWidth }), 500);
      };
      image.onload = () => resolve({ errors, width: image.naturalWidth });
      if (inPage) {
        // As React does it.
        image.setAttribute("src", target as string);
        document.body.append(image);
      } else {
        image.src = target as string;
      }
    }), [url, place === "in the page"] as const);

    const url = await store(page, "a.png", PNG);
    expect(await load(url)).toEqual({ errors: 0, width: 3 });
    // A file that does not exist is an error for the interface, once.
    expect(await load("/api/files/none")).toEqual({ errors: 1, width: 0 });
    const expected = [`GET ${url}`, "GET /api/files/none"];
    expect(apiRequests(site)).toEqual(expected);
    forget(site, expected);
  });
}
