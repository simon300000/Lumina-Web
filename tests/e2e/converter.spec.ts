// SPDX-License-Identifier: AGPL-3.0-only
// The raster main flow through the converter routes, as the page calls them: a LUT in the user's preset folder
// chosen by name (LUTManager.resolve_source_selection), POST /api/convert/preview (form) and
// POST /api/convert/generate, then the 3MF download. It checks that the routes answer 200 and that the download
// is a ZIP; the values of each step are compared in the unit tests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, REPO_DIR, apiJson, expect, openApp, test } from "./fixtures";

const LUT_NAME = "rybw4";
const COLOR_MODE = "4-Color (RYBW)";

/** Put a LUT file into the user's lut-preset folder, directly in IndexedDB. */
function installPresetLut(page: Page, name: string, bytes: number[]): Promise<void> {
  return page.evaluate(async ([fileName, data]) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("lumina-web");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error!);
    });
    const blob = new Blob([new Uint8Array(data as number[])]);
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction("user_files", "readwrite");
      tx.objectStore("user_files").put({ path: `lut-preset/${fileName}`, blob, size: blob.size, mtime: Date.now() / 1000 });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error!);
    });
    database.close();
  }, [name, bytes] as const);
}

/** POST a multipart form from the page, with a small generated PNG as `image`. */
function postPreview(page: Page, fields: Record<string, string>): Promise<{ status: number; text: string }> {
  return page.evaluate(async (values) => {
    const canvas = new OffscreenCanvas(24, 16);
    const context = canvas.getContext("2d")!;
    ["#e03030", "#30a040", "#2040d0", "#f0f0f0"].forEach((color, index) => {
      context.fillStyle = color;
      context.fillRect(index * 6, 0, 6, 16);
    });
    const form = new FormData();
    form.append("image", await canvas.convertToBlob({ type: "image/png" }), "stripes.png");
    for (const [key, value] of Object.entries(values)) form.append(key, value);
    const response = await fetch("/api/convert/preview", { method: "POST", body: form });
    return { status: response.status, text: await response.text() };
  }, fields);
}

test("a preset LUT image goes from preview to a 3MF download", async ({ page, site }) => {
  test.setTimeout(240_000);
  const logs: string[] = [];
  page.context().on("console", (message) => logs.push(message.text()));
  await openApp(page, site);
  const lut = readFileSync(join(REPO_DIR, "tests/fixtures/common/luts/rybw4.npy"));
  await installPresetLut(page, `${LUT_NAME}.npy`, [...lut]);

  const missing = await postPreview(page, { source_kind: "legacy_single", lut_name: "no such lut" });
  expect(missing).toEqual({ status: 404, text: '{"detail":"LUT not found: no such lut"}' });

  const preview = await postPreview(page, {
    source_kind: "legacy_single", lut_name: LUT_NAME, color_mode: COLOR_MODE, target_width_mm: "12",
    modeling_mode: "high-fidelity", quantize_colors: "8",
  });
  expect(preview.status, `${preview.text}\n${logs.filter((line) => /error|fail/i.test(line)).join("\n")}`).toBe(200);
  const { session_id: sessionId } = JSON.parse(preview.text) as { session_id: string };
  expect(sessionId).toBeTruthy();

  // The segmented GLB preview is built in the background.
  let glb: { status: string; glb_url?: string | null; error?: string | null } = { status: "pending" };
  for (const started = Date.now(); glb.status === "pending" && Date.now() - started < 120_000;) {
    await page.waitForTimeout(250);
    glb = await apiJson(page, "GET", `/api/convert/glb-status/${sessionId}`);
  }
  expect(glb.status, `${JSON.stringify(glb)}\n${logs.filter((line) => /glb|error/i.test(line)).join("\n")}`).toBe("ready");
  expect(glb.glb_url).toBeTruthy();

  const generated = await apiJson<{ download_url: string }>(page, "POST", "/api/convert/generate", {
    session_id: sessionId,
    params: { lut_name: LUT_NAME, target_width_mm: 12, color_mode: COLOR_MODE, modeling_mode: "high-fidelity" },
  });
  const head = await page.evaluate(async (url) => {
    const response = await fetch(url);
    return { status: response.status, bytes: [...new Uint8Array(await response.arrayBuffer()).subarray(0, 2)] };
  }, generated.download_url);
  expect(head).toEqual({ status: 200, bytes: [0x50, 0x4b] });
});
