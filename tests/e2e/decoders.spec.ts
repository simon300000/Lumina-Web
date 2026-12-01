// SPDX-License-Identifier: AGPL-3.0-only
// HEIF, RAW and SVG decoding in a real compute Worker of every browser. The expected hashes are from the
// desktop libraries (tests/fixtures/heicraw). The camera file is not in Git: run tools/fetch-raw-samples.mjs.
// The failures of downloads and Workers are real. A real lack of memory is not tested.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, type Page, api, expect, openApp, test } from "./fixtures";

const FIXTURES = join(REPO_DIR, "tests/fixtures/heicraw");
const CAMERAS = join(REPO_DIR, "tests/local-data/raw");
const json = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const UNREADABLE = "RAW 文件解码失败: 请重新上传有效的 RAW 图片，或先转换为 PNG/JPEG 后再试。";

async function decode(page: Page, kind: "heif" | "svg" | "strict_raw", file: string) {
  const payload = { kind, base64: readFileSync(file).toString("base64") };
  return api(page, "POST", "/api/e2e/task", { task: "e2e.decode", payload, threads: 1 });
}

/** Uploads a file to POST /api/vectorize, which converts RAW files with ensure_png_tempfile(). */
function upload(page: Page, file: string, abortAfter?: number) {
  return page.evaluate(async ([name, base64, delay]) => {
    const form = new FormData();
    const bytes = Uint8Array.from(atob(base64 as string), (char) => char.charCodeAt(0));
    form.append("image", new File([bytes], name as string));
    form.append("params", JSON.stringify({ num_colors: 2 }));
    const controller = new AbortController();
    if (delay !== undefined) setTimeout(() => controller.abort(), delay as number);
    const start = performance.now();
    try {
      const response = await fetch("/api/vectorize", { method: "POST", body: form, signal: controller.signal });
      return { status: response.status, text: await response.text(), ms: performance.now() - start };
    } catch (error) {
      return { status: 0, text: (error as Error).name, ms: performance.now() - start };
    }
  }, [file.split("/").at(-1)!, readFileSync(file).toString("base64"), abortAfter] as const);
}

test.beforeEach(async ({ page, site }) => {
  test.setTimeout(180_000);
  await openApp(page, site);
});

test("decodes HEIF, SVG and strict RAW to the same values as the desktop", async ({ page }) => {
  const heif = json("heif.json").cases;
  for (const name of ["rgb_large.heic", "rgba.heic", "orientation_6.heic"]) {
    const { status, text } = await decode(page, "heif", join(FIXTURES, "heif", name));
    expect({ name, status, text }).toEqual({ name, status: 200, text: expect.stringContaining(heif[name].memory.load.sha256) });
  }
  const svg = json("svg.json").cases;
  for (const name of ["filters.svg", "embedded_png.svg"]) {
    const { status, text } = await decode(page, "svg", join(FIXTURES, "svg", name));
    expect({ name, status, text }).toEqual(
      { name, status: 200, text: expect.stringContaining(svg[`heicraw/svg/${name}`].width_400.sha256) },
    );
  }
  const raw = json("raw.json").cases["bayer_gbrg_large.dng"].strict.linear_rgb.sha256;
  const { status, text } = await decode(page, "strict_raw", join(FIXTURES, "raw/bayer_gbrg_large.dng"));
  expect({ status, text }).toEqual({ status: 200, text: expect.stringContaining(raw) });
});

const camera = join(CAMERAS, "panasonic-lx7.rw2");
test("decodes a camera file in strict mode to the same values as the desktop", async ({ page }) => {
  test.skip(!existsSync(camera), "run tools/fetch-raw-samples.mjs");
  const expected = json("raw_samples_expected.json")["panasonic-lx7.rw2"].strict.linear_rgb.sha256;
  const { status, text } = await decode(page, "strict_raw", camera);
  expect({ status, text }).toEqual({ status: 200, text: expect.stringContaining(expected) });
});

test("uploads a RAW file, reports damaged ones, and continues after a file that claims 30000 x 30000 pixels", async ({ page }) => {
  expect((await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"))).status).toBe(200);
  for (const name of ["bad_garbage.dng", "bad_truncated.dng", "bad_claims_30000x30000.dng"]) {
    const { status, text } = await upload(page, join(FIXTURES, "raw", name));
    expect({ name, status, detail: JSON.parse(text).detail }).toEqual({ name, status: 422, detail: UNREADABLE });
  }
  expect((await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"))).status).toBe(200);
});

const slow = join(CAMERAS, "fujifilm-x-s10-xtrans.raf");
test("ends a RAW conversion that is running when its request is cancelled", async ({ page }) => {
  test.skip(!existsSync(slow), "run tools/fetch-raw-samples.mjs");
  // This file takes many seconds, and LibRaw cannot be interrupted, so the Worker must be ended.
  const cancelled = await upload(page, slow, 1500);
  expect({ status: cancelled.status, text: cancelled.text }).toEqual({ status: 0, text: "AbortError" });
  expect(cancelled.ms).toBeLessThan(10_000);
  expect((await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"))).status).toBe(200);
});

test("uses cached decoders offline", async ({ page, site }) => {
  await site.stop();
  const expected = json("heif.json").cases["rgb_large.heic"].memory.load.sha256;
  expect((await decode(page, "heif", join(FIXTURES, "heif/rgb_large.heic"))).text).toContain(expected);
  expect((await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"))).status).toBe(200);
});

test("offline without a cached decoder fails without blaming the file, and works again online", async ({ page, site }) => {
  await page.evaluate(async () => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        if (/\/wasm\/(libraw|resvg)\//.test(request.url)) await cache.delete(request);
      }
    }
  });
  await site.stop();
  const svg = join(FIXTURES, "svg/filters.svg");
  const raw = await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"));
  expect(raw.status).toBeGreaterThanOrEqual(500);
  expect(raw.text).not.toContain("RAW 文件解码失败");
  expect((await decode(page, "svg", svg)).status).toBe(500);

  await site.start();
  expect((await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"))).status).toBe(200);
  expect((await decode(page, "svg", svg)).text).toContain(
    json("svg.json").cases["heicraw/svg/filters.svg"].width_400.sha256,
  );
});
