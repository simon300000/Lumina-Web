// SPDX-License-Identifier: AGPL-3.0-only
// The entry points that api/ports_wiring.ts connects, in the real engine and compute Workers: heightmap
// validation and image previews (compute tasks), and the print photo check of contribution submissions
// (lib/pillow_open.ts). Expected answers come from the original (tests/fixtures/services/ports/).
import { readFileSync } from "node:fs";
import { REPO_DIR, expect, openApp, test, type Page } from "./services_fixtures";

interface UploadCase { name: string; filename: string; type: string; data: string; status: number; body: Record<string, unknown> }

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(`${REPO_DIR}/tests/fixtures/services/ports/${name}.json`, "utf8")) as T;
const pick = <T extends { name: string }>(cases: T[], names: string[]) =>
  names.map((name) => cases.find((c) => c.name === name)!);

/** POST one file as multipart form data from the page, like the frontend's upload calls. */
function upload(page: Page, path: string, c: UploadCase) {
  return page.evaluate(async ({ path, c }) => {
    const bytes = Uint8Array.from(atob(c.data), (char) => char.charCodeAt(0));
    const form = new FormData();
    form.append("file", new File([bytes], c.filename, { type: c.type }));
    const response = await fetch(path, { method: "POST", body: form });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }, { path, c });
}

test("validate-heightmap answers like the original", async ({ page, site }) => {
  await openApp(page, site);
  const cases = pick(fixture<UploadCase[]>("heightmap"),
    ["png_l", "png_16bit", "jpeg_cmyk", "tiff_float", "gif_named_png", "large", "truncated_png", "text", "gif_suffix"]);
  for (const c of cases) {
    expect(await upload(page, "/api/system/validate-heightmap", c), c.name).toEqual({ status: c.status, body: c.body });
  }
});

test("image-preview answers like the original and serves a PNG the browser can show", async ({ page, site }) => {
  await openApp(page, site);
  const cases = pick(fixture<UploadCase[]>("browser_preview"),
    ["png_rgb", "jpeg_orientation_6", "jpeg_cmyk", "gif_p", "tiff_16bit", "truncated_jpeg", "svg", "unsupported_suffix"]);
  for (const c of cases) {
    const answer = await upload(page, "/api/system/image-preview", c);
    if (c.status !== 200) {
      expect(answer, c.name).toEqual({ status: c.status, body: c.body });
      continue;
    }
    const { preview_url: url, ...body } = answer.body;
    expect({ status: answer.status, body }, c.name).toEqual({ status: c.status, body: c.body });
    const shown = await page.evaluate(async (src) => {
      const response = await fetch(src);
      const bitmap = await createImageBitmap(await response.blob());
      return { type: response.headers.get("content-type"), width: bitmap.width, height: bitmap.height };
    }, url as string);
    expect(shown, c.name).toEqual({ type: "image/png", width: c.body.width, height: c.body.height });
  }
});

test("contribution submissions check print photos with the real decoder", async ({ page, site }) => {
  await openApp(page, site);
  const photos = fixture<{ name: string; value?: string; result: { ok: string } | { error: [string, string] } }[]>("print_photos");
  // The photos are checked while the request body is read, before the connection is used.
  const submit = (value: string) => page.evaluate(async (photo) => {
    const response = await fetch("/api/contributions/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Lumina-Contribution": "1" },
      body: JSON.stringify({
        kind: "materials", key: "Brand/Red", fingerprint: "0".repeat(64), name: "Red",
        product: { brand: "Brand", material_type: "PLA" }, consent: true, account_id: "maker",
        attribution: { relationship: "original" }, print_images: [photo],
      }),
    });
    return { status: response.status, body: (await response.json()) as { detail: unknown } };
  }, value);
  for (const c of pick(photos, ["png_rgb", "jpeg", "webp_lossy", "animated_png", "pixels_over_16m", "bomb_warning",
    "bomb_error", "truncated_jpeg", "text"])) {
    const answer = await submit(c.value!);
    const photoError = answer.status === 422 && JSON.stringify(answer.body.detail).includes("print_images");
    if ("ok" in c.result) {
      expect(photoError, c.name).toBe(false);
    } else {
      expect(answer.status, c.name).toBe(422);
      expect(JSON.stringify(answer.body.detail), c.name).toContain(`Value error, ${c.result.error[1]}`);
    }
  }
});
