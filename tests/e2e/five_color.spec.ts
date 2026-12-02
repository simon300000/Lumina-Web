// SPDX-License-Identifier: AGPL-3.0-only
// The five-color routes as the page calls them: a LUT uploaded with /api/lut/upload, GET /api/five-color/base-colors,
// POST /api/five-color/query and /match-color, POST /api/five-color/generate-swatch, and the 3MF and legend downloads.
// It checks that the routes answer 200 with consistent values and that the downloads are a ZIP and a PNG; the
// values themselves are compared with the original in web/test/five_color_*.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, REPO_DIR, apiJson, expect, openApp, test } from "./fixtures";

function uploadLut(page: Page, bytes: number[]): Promise<{ status: number; text: string }> {
  return page.evaluate(async (values) => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(values)]), "rybw4.npy");
    const response = await fetch("/api/lut/upload", { method: "POST", body: form });
    return { status: response.status, text: await response.text() };
  }, bytes);
}

function download(page: Page, url: string): Promise<{ status: number; size: number; head: number[]; disposition: string | null }> {
  return page.evaluate(async (target) => {
    const response = await fetch(target);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status, size: bytes.length, head: [...bytes.subarray(0, 4)],
      disposition: response.headers.get("content-disposition"),
    };
  }, url);
}

test("five-color query, match and swatch 3MF download", async ({ page, site }) => {
  test.setTimeout(180_000);
  await openApp(page, site);
  const lut = readFileSync(join(REPO_DIR, "tests/fixtures/common/luts/rybw4.npy"));
  const uploaded = await uploadLut(page, [...lut]);
  expect(uploaded.status, uploaded.text).toBe(200);
  const lutName = (JSON.parse(uploaded.text) as { name: string }).name;
  const query = `lut_name=${encodeURIComponent(lutName)}`;

  // 1024 rows: four base colors, and every five-layer recipe decodes from the row index.
  const base = await apiJson<{ color_count: number; colors: { hex: string }[]; combinations: unknown }>(
    page, "GET", `/api/five-color/base-colors?${query}`);
  expect(base.color_count).toBe(4);
  expect(base.colors).toHaveLength(4);
  expect(base.combinations).toBeNull();

  const recipe = [0, 1, 2, 3, 0];
  const found = await apiJson<{ found: boolean; row_index: number; result_hex: string }>(
    page, "POST", "/api/five-color/query", { lut_name: lutName, selected_indices: recipe });
  // Row of the recipe in base 4: 0*256 + 1*64 + 2*16 + 3*4 + 0.
  expect([found.found, found.row_index]).toEqual([true, 108]);

  const matched = await apiJson<{ found: boolean; row_index: number; selected_indices: number[]; delta_e: number }>(
    page, "POST", "/api/five-color/match-color", { lut_name: lutName, target_hex: found.result_hex });
  expect([matched.found, matched.delta_e]).toEqual([true, 0]);

  const swatch = await apiJson<{ status: string; recipe_count: number; download_url: string; preview_url: string }>(
    page, "POST", "/api/five-color/generate-swatch", {
      lut_name: lutName,
      recipes: [{ selected_indices: recipe, result_hex: found.result_hex }, { selected_indices: [3, 3, 3, 3, 3], result_hex: "#000000" }],
    });
  expect([swatch.status, swatch.recipe_count]).toEqual(["ok", 2]);
  const threemf = await download(page, swatch.download_url);
  expect([threemf.status, threemf.head.slice(0, 2)]).toEqual([200, [0x50, 0x4b]]);
  expect(threemf.disposition).toMatch(/filename="?RecipeSwatch_2x_[^"]*\.3mf"?/);
  const legend = await download(page, swatch.preview_url);
  expect([legend.status, legend.head]).toEqual([200, [0x89, 0x50, 0x4e, 0x47]]);

  const cleared = await apiJson<{ success: boolean }>(page, "POST", "/api/five-color/clear-cache");
  expect(cleared.success).toBe(true);
});
