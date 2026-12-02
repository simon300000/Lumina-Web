// SPDX-License-Identifier: AGPL-3.0-only
// The LUT extraction flow through the extractor routes, as the page calls them: the synthetic board photo of
// tests/fixtures/extractor is uploaded to POST /api/extractor/extract, one cell is corrected with /manual-fix, the
// palette is confirmed and the LUT is installed into the local library with /{session_id}/install-lut. It checks
// that the routes answer 200 and that the files are a PNG and a LUT JSON; the values are compared in
// web/test/extractor.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, expect, openApp, test } from "./fixtures";

test("a board photo goes from extraction to an installed LUT", async ({ page, site }) => {
  test.setTimeout(240_000);
  await openApp(page, site);
  const photo = [...readFileSync(join(REPO_DIR, "tests/fixtures/extractor/board.png"))];
  const { corners } = (JSON.parse(readFileSync(join(REPO_DIR, "tests/fixtures/extractor/cases.json"), "utf8")) as {
    routes: { corners: number[][] };
  }).routes;

  const result = await page.evaluate(async ([bytes, points]) => {
    const post = async (url: string, body: FormData | object) => {
      const response = await fetch(url, body instanceof FormData
        ? { method: "POST", body }
        : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const head = async (url: string) => {
      const response = await fetch(url);
      const data = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, head: [...data.subarray(0, 4)], text: new TextDecoder().decode(data.subarray(0, 1)) };
    };
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array(bytes)], { type: "image/png" }), "board.png");
    form.append("corner_points", JSON.stringify(points));
    form.append("color_mode", "4-Color (RYBW)");
    form.append("page", "Page 1");
    form.append("vignette_correction", "true");
    const extract = await post("/api/extractor/extract", form);
    const sessionId = extract.body.session_id as string;
    const warp = await head(extract.body.warp_view_url as string);
    const lut = await head(extract.body.lut_download_url as string);
    const fix = await post("/api/extractor/manual-fix", { session_id: sessionId, row_index: 5, override_color: "#ff0000" });
    const preview = await head(fix.body.lut_preview_url as string);
    const confirm = await post("/api/extractor/confirm-palette", {
      session_id: sessionId, manufacturer: "Test", palette: ["White", "Red", "Yellow", "Blue"].map((color) => ({ color })),
    });
    const install = await post(`/api/extractor/${encodeURIComponent(sessionId)}/install-lut`, {});
    const luts = await (await fetch("/api/lut/list")).json() as { luts: { name: string }[] };
    return { extract, warp, lut, fix, preview, confirm, install, names: luts.luts.map((item) => item.name) };
  }, [photo, corners] as const);

  expect(result.extract.status, JSON.stringify(result.extract.body)).toBe(200);
  expect(result.extract.body.message).toBe("[OK] Extraction complete: 32x32, 1024 colors, LUT saved");
  expect([result.warp.status, result.warp.head]).toEqual([200, [0x89, 0x50, 0x4e, 0x47]]);
  expect([result.lut.status, result.lut.text]).toEqual([200, "{"]);
  expect(result.fix.status, JSON.stringify(result.fix.body)).toBe(200);
  expect([result.preview.status, result.preview.head]).toEqual([200, [0x89, 0x50, 0x4e, 0x47]]);
  expect(result.confirm).toEqual({ status: 200, body: { status: "ok", message: "调色板已确认" } });
  expect(result.install.status, JSON.stringify(result.install.body)).toBe(200);
  const name = result.install.body.name as string;
  expect(name).toMatch(/^Custom - Calibration-[0-9a-f]{16}$/);
  expect(result.names).toContain(name);
});
