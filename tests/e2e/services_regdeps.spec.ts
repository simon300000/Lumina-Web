// SPDX-License-Identifier: AGPL-3.0-only
// The site's machine registry file cannot be downloaded: like the original `_try_load_machine_registry()`, the system
// router treats the registry as absent. Reference: tools/oracle/gen_services_regdeps.py
// (tests/fixtures/services/regdeps/printers.json, case "read_oserror"). Rule, fixed before any web result: status code
// and JSON body of /api/system/printers and of the bed model exactly equal.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_DIST, REPO_DIR, api, expect, openApp, registryPath, test } from "./services_fixtures";

interface Answer { status: number; body: unknown }
interface Case { name: string; printers: Answer; bed_model: Answer }

const reference = JSON.parse(readFileSync(join(REPO_DIR, "tests/fixtures/services/regdeps/printers.json"), "utf8")) as
  { bed_query: string; cases: Case[] };
const expected = reference.cases.find((item) => item.name === "read_oserror")!;
const REGISTRY = registryPath(E2E_DIST);

for (const failure of ["status 500", "aborted"] as const) {
  test(`printers fall back to the base list when registry.json cannot be downloaded (${failure})`, async ({ page, site }) => {
    await openApp(page, site);
    // The site's own file, not an external service. The site fails it, because Playwright cannot route the
    // requests of the service worker in Firefox and WebKit.
    site.failures.set(REGISTRY, failure);
    const before = site.requests.filter((request) => request === `GET ${REGISTRY}`).length;
    // Remove the copy that the service worker installed, then start a new engine.
    await page.evaluate(async (path) => {
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          if (new URL(request.url).pathname === path) await cache.delete(request);
        }
      }
    }, REGISTRY);
    await page.reload();
    await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });

    const printers = await api(page, "GET", "/api/system/printers");
    expect({ status: printers.status, body: JSON.parse(printers.text) as unknown }).toEqual(expected.printers);
    const bed = await api(page, "GET", `/api/system/machine-registry/bed-model?${reference.bed_query}`);
    expect({ status: bed.status, body: JSON.parse(bed.text) as unknown }).toEqual(expected.bed_model);
    expect(site.requests.filter((request) => request === `GET ${REGISTRY}`).length).toBeGreaterThan(before);
  });
}
