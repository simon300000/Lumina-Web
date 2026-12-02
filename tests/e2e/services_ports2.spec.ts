// SPDX-License-Identifier: AGPL-3.0-only
// The ports connected to threemf and lutcore, in the built site: printers, slicers and the bed model with the
// published machine registry (compared with tests/fixtures/services/system), the registry images that the service
// worker serves, and 3MF templates kept in IndexedDB across a reload, a second tab and the cache cleanup.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, api, apiJson, expect, openApp, test, type Page } from "./services_fixtures";

const fixture = <T>(path: string): T => JSON.parse(readFileSync(join(REPO_DIR, "tests/fixtures", path), "utf8")) as T;

interface Printer { id: string; thumbnail: string }
interface Template { id: string; name: string; slicer: string }

test("printers, slicers and the bed model come from the published registry", async ({ page, site }) => {
  await openApp(page, site);
  const printers = fixture<{ cases: { name: string; status: number; body: { printers: Printer[] } }[] }>(
    "services/system/printers.json").cases.find((item) => item.name === "default")!;
  const listed = await api(page, "GET", "/api/system/printers");
  expect(listed.status, listed.text).toBe(printers.status);
  expect(JSON.parse(listed.text)).toEqual(printers.body);
  // Every thumbnail the engine reports is served by the service worker.
  const thumbnails = [...new Set(printers.body.printers.map((printer) => printer.thumbnail).filter(Boolean))];
  expect(thumbnails.length).toBeGreaterThan(10);
  const statuses = await page.evaluate(async (paths) => Promise.all(paths.map(async (path) => {
    const response = await fetch(`/api/system/machine-registry/assets/${path}`);
    return `${response.status} ${response.headers.get("content-type")}`;
  })), thumbnails);
  for (const [index, status] of statuses.entries()) expect(status, thumbnails[index]).toMatch(/^200 image\//);

  const slicers = fixture<{ response: { status: number; body: unknown } }>("services/system/slicers.json").response;
  expect(await apiJson(page, "GET", "/api/system/slicers")).toEqual(slicers.body);
  const bed = await api(page, "GET", "/api/system/machine-registry/bed-model?device_profile_id=BambuStudio:bbl:bambu-lab-h2d:0.4");
  expect([bed.status, JSON.parse(bed.text)]).toEqual([404, { detail: "Bed model not found" }]);
});

async function importTemplate(page: Page, file: string, name: string) {
  const bytes = [...readFileSync(join(REPO_DIR, "tests/fixtures/threemf/templates", file))];
  return page.evaluate(async ([data, fileName, label]) => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(data as number[])], fileName as string));
    form.append("name", label as string);
    const response = await fetch("/api/system/3mf-templates", { method: "POST", body: form });
    return { status: response.status, body: await response.json() as Template };
  }, [bytes, file, name] as unknown[]);
}

const listTemplates = async (page: Page) =>
  (await apiJson<{ templates: Template[] }>(page, "GET", "/api/system/3mf-templates")).templates;

test("3MF templates stay in the browser across a reload, other tabs and the cache cleanup", async ({ page, context, site }) => {
  await openApp(page, site);
  expect(await listTemplates(page)).toEqual([]);
  const bambu = await importTemplate(page, "BambuStudio.3mf", "Mine");
  expect(bambu.status).toBe(200);
  expect(bambu.body).toMatchObject({ name: "Mine", slicer: "BambuStudio", printer_model: "Bambu Lab A1" });
  const prusa = await importTemplate(page, "PrusaSlicer.3mf", "");
  expect(prusa.body).toMatchObject({ name: "PrusaSlicer", slicer: "PrusaSlicer" });
  const bad = await page.evaluate(async () => {
    const form = new FormData();
    form.append("file", new File(["not a zip"], "bad.3mf"));
    const response = await fetch("/api/system/3mf-templates", { method: "POST", body: form });
    return [response.status, await response.json()];
  });
  expect(bad).toEqual([400, {
    detail: "Import a project 3MF containing printer and material settings, not a geometry-only 3MF",
  }]);

  const ids = [bambu.body.id, prusa.body.id].sort();
  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  expect((await listTemplates(page)).map((item) => item.id)).toEqual(ids);
  const second = await context.newPage();
  await openApp(second, site);
  expect((await listTemplates(second)).map((item) => item.id)).toEqual(ids);
  await apiJson(page, "POST", "/api/system/clear-cache");
  expect((await listTemplates(second)).map((item) => item.id)).toEqual(ids);

  // Deleting in one tab removes it for the other; deleting again is the original 404.
  expect(await apiJson(second, "DELETE", `/api/system/3mf-templates/${bambu.body.id}`)).toEqual({ status: "ok" });
  expect((await listTemplates(page)).map((item) => item.id)).toEqual([prusa.body.id]);
  const again = await api(page, "DELETE", `/api/system/3mf-templates/${bambu.body.id}`);
  expect([again.status, JSON.parse(again.text)]).toEqual([404, { detail: "Custom 3MF template was not found." }]);
  expect(await apiJson(page, "DELETE", `/api/system/3mf-templates/${prusa.body.id}`)).toEqual({ status: "ok" });
  expect(await listTemplates(second)).toEqual([]);
});
