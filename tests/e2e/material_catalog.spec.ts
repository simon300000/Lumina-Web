// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/convert/prepare-material-catalog in the browser: the form is validated by the route, and the
// "converter.prepare_material_catalog" task runs in a compute Worker, where a missing material archive raises
// FileNotFoundError, which must come back through the Worker as that type (404, upstream's text). Building a
// catalog is compared with upstream in Node (web/test/material_dynamic_layers.test.ts); this browser has no material
// archives installed.
import { type Page, expect, openApp, test } from "./fixtures";

function postForm(page: Page, url: string, fields: [string, string][]): Promise<{ status: number; text: string }> {
  return page.evaluate(async ([target, values]) => {
    const form = new FormData();
    for (const [key, value] of values) form.append(key, value);
    const response = await fetch(target, { method: "POST", body: form });
    return { status: response.status, text: await response.text() };
  }, [url, fields] as const);
}

const URL = "/api/convert/prepare-material-catalog";

test("prepare-material-catalog validates the form and reports a missing archive", async ({ page, site }) => {
  await openApp(page, site);
  const form = (min: string, max: string, ...materials: string[]): [string, string][] => [
    ...materials.map((name): [string, string] => ["selected_materials", name]),
    ["material_min_layer_count", min], ["material_max_layer_count", max], ["material_layer_height_mm", "0.08"],
  ];

  const missing = await postForm(page, URL, form("5", "6", "No Such Material"));
  expect(missing.status, missing.text).toBe(404);
  expect(JSON.parse(missing.text)).toEqual({ detail: "Selected material archive was not found." });

  const order = await postForm(page, URL, form("7", "6", "No Such Material"));
  expect(order.status, order.text).toBe(422);
  expect(JSON.parse(order.text)).toEqual({ detail: "Select materials and an ordered dynamic layer range." });

  const duplicate = await postForm(page, URL, form("5", "6", "PLA White", "PLA White"));
  expect(duplicate.status, duplicate.text).toBe(422);
});
