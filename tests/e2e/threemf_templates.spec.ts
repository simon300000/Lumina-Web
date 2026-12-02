// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Custom 3MF templates in the browser: importing a real project through /api/system/3mf-templates (fatcat in
 * the engine Worker), the template kept in IndexedDB after a reload, a damaged file refused with the
 * original 400, and deleting it (a second delete is the original 404).
 *
 * Acceptance, committed before the first browser run: the import gives the name and slicer of the file and a
 * new id, and the list after the reload is exactly that metadata. The metadata itself is compared with Python
 * in Node (web/test/bambu_3mf_writer.test.ts, "imports user templates like Python").
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, api, apiJson, expect, openApp, test, type Page } from "./fixtures";

const PROJECT = readFileSync(join(REPO_DIR, "tests/fixtures/threemf/templates/BambuStudio.3mf")).toString("base64");

function upload(page: Page, base64: string, name: string): Promise<{ status: number; body: any }> {
  return page.evaluate(async ([data, fileName]) => {
    const form = new FormData();
    form.append("file", new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], fileName));
    form.append("name", "");
    const response = await fetch("/api/system/3mf-templates", { method: "POST", body: form });
    return { status: response.status, body: await response.json() };
  }, [base64, name] as const);
}

test("a custom 3MF template is imported, kept after a reload and deleted", async ({ page, site }) => {
  test.setTimeout(120_000);
  await openApp(page, site);
  expect(await apiJson(page, "GET", "/api/system/3mf-templates")).toEqual({ templates: [] });

  const imported = await upload(page, PROJECT, "My printer.3mf");
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);
  expect(imported.body).toMatchObject({ name: "My printer", slicer: "BambuStudio" });
  expect(imported.body.id).toMatch(/^[0-9a-f]{32}$/);

  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  expect(await apiJson(page, "GET", "/api/system/3mf-templates")).toEqual({ templates: [imported.body] });

  const damaged = await upload(page, Buffer.from("not a zip").toString("base64"), "bad.3mf");
  expect(damaged.status).toBe(400);

  expect((await api(page, "DELETE", `/api/system/3mf-templates/${imported.body.id}`)).status).toBe(200);
  expect(await apiJson(page, "GET", "/api/system/3mf-templates")).toEqual({ templates: [] });
  expect((await api(page, "DELETE", `/api/system/3mf-templates/${imported.body.id}`)).status).toBe(404);
});
