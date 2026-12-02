// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/convert/prepare-material-catalog in the browser: the form is validated by the route, and the
// "converter.prepare_material_catalog" task runs in a compute Worker, where a missing material archive raises
// FileNotFoundError, which must come back through the Worker as that type (404, upstream's text). Building a
// catalog is compared with upstream in Node (web/test/material_dynamic_layers.test.ts); this browser has no material
// archives installed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeZip } from "../../web/src/lib/zip";
import { type Page, REPO_DIR, expect, openApp, test } from "./fixtures";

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

// A valid catalog request: the material archives come as `project_materials` (a ZIP of two archives of
// tests/fixtures/material_solver/materials). The first request builds and saves the catalog in a compute Worker;
// the second finds the saved one.
test("prepare-material-catalog builds the catalog once and then finds it", async ({ page, site }) => {
  const library = join(REPO_DIR, "tests/fixtures/material_solver/materials");
  const names = ["PLA White", "PLA Red"];
  const archive = writeZip(names.flatMap((name) => ["material.json", "stage_A_parameters.json"].map((file) => ({
    name: `materials/${name}/${file}`, data: new Uint8Array(readFileSync(join(library, name, file))),
  }))));
  await openApp(page, site);
  const post = () => page.evaluate(async ([target, selected, zip]) => {
    const body = new FormData();
    for (const name of selected) body.append("selected_materials", name);
    body.append("material_min_layer_count", "5");
    body.append("material_max_layer_count", "6");
    body.append("material_layer_height_mm", "0.08");
    body.append("project_materials", new File([new Uint8Array(zip)], "materials.zip", { type: "application/zip" }));
    const response = await fetch(target, { method: "POST", body });
    return { status: response.status, text: await response.text() };
  }, [URL, names, [...archive]] as const);

  const first = await post();
  expect(first.status, first.text).toBe(200);
  expect(JSON.parse(first.text)).toEqual({ cached: false });
  const second = await post();
  expect(second.status, second.text).toBe(200);
  expect(JSON.parse(second.text)).toEqual({ cached: true });
});
