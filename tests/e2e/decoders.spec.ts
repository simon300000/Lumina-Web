// SPDX-License-Identifier: AGPL-3.0-only
// HEIF, RAW and SVG decoding in a real compute Worker of every browser. The expected hashes are from the
// desktop libraries (tests/fixtures/heicraw). The camera file is not in Git: run tools/fetch-raw-samples.mjs.
// The failures of downloads and Workers are real. A real lack of memory is not tested.
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2E_DIST, REPO_DIR, type Page, type Site, api, expect, openApp, test } from "./fixtures";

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
  // This file takes many seconds, and LibRaw cannot be interrupted, so the Worker must be ended. LibRaw is
  // already loaded, so after 4 seconds the conversion is most likely in LibRaw. There is no direct proof of it.
  expect((await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"))).status).toBe(200);
  const cancelled = await upload(page, slow, 4000);
  expect({ status: cancelled.status, text: cancelled.text }).toEqual({ status: 0, text: "AbortError" });
  expect(cancelled.ms).toBeGreaterThan(3500);
  expect(cancelled.ms).toBeLessThan(10_000);
  expect((await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"))).status).toBe(200);
});

test("uploads HEIC files and reports damaged ones", async ({ page }) => {
  for (const name of ["orientation_6.heic", "icc.heic"]) {
    expect((await upload(page, join(FIXTURES, "heif", name))).status).toBe(200);
  }
  for (const name of ["heif/bad_garbage.heic", "heif/av1_brand_mif1.heic", "heif_open/bad_aux_no_decoder.heic"]) {
    const { status, text } = await upload(page, join(FIXTURES, name));
    expect({ name, status, detail: JSON.parse(text).detail }).toEqual(
      { name, status: 422, detail: json("heif_upload.json").cases[name].detail },
    );
  }
  // Upstream does not catch the size limit, so it is a server error.
  expect((await upload(page, join(FIXTURES, "heif/bad_claims_30000x30000.heic"))).status).toBe(500);
  expect((await upload(page, join(FIXTURES, "heif/rgb.heic"))).status).toBe(200);
});

/** Requests of the modules that are only downloaded when first used. Their URLs are `/wasm/<version>/<file>`. */
const decoderRequests = (site: Site) => site.requests
  .map((request) => /\/wasm\/[^/]+\/(heif|libraw)\.(js|wasm)$/.exec(request)?.[1])
  .filter((name) => name !== undefined);

test("only downloads a decoder when a file needs it", async ({ page, site }) => {
  await page.waitForTimeout(3000);
  // The usual modules come with the site (imagecodec is bundled into the assets; geos is a module file).
  expect(site.requests.some((request) => /\/wasm\/[^/]+\/geos\.wasm$/.test(request))).toBe(true);
  expect(decoderRequests(site)).toEqual([]);
  expect((await upload(page, join(FIXTURES, "heif/rgb.heic"))).status).toBe(200);
  expect([...new Set(decoderRequests(site))]).toEqual(["heif"]);
});

test("uses a decoder offline after its first use", async ({ page, site }) => {
  const heic = join(FIXTURES, "heif/rgb_large.heic");
  const raw = join(FIXTURES, "raw/bayer_rggb.dng");
  const expected = json("heif.json").cases["rgb_large.heic"].memory.load.sha256;
  expect((await decode(page, "heif", heic)).text).toContain(expected);
  expect((await upload(page, raw)).status).toBe(200);
  await page.waitForTimeout(500);

  await site.stop();
  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  expect((await decode(page, "heif", heic)).text).toContain(expected);
  expect((await upload(page, raw)).status).toBe(200);
});

test("never uses a decoder of another version", async ({ page, site }) => {
  const next = mkdtempSync(join(tmpdir(), "lumina-e2e-"));
  cpSync(E2E_DIST, next, { recursive: true });
  // resvg is downloaded with the site. The server now has other bytes at its URL: still a valid module, with an
  // empty custom section. The checked copy of this version must be used.
  const folder = readdirSync(join(next, "wasm")).find((name) => existsSync(join(next, "wasm", name, "resvg.wasm")));
  expect(folder).toBeDefined();
  const wasm = join(next, "wasm", folder!, "resvg.wasm");
  writeFileSync(wasm, Buffer.concat([readFileSync(wasm), Buffer.from([0, 2, 1, 0x78])]));
  const svg = join(FIXTURES, "svg/filters.svg");
  const expected = json("svg.json").cases["heicraw/svg/filters.svg"].width_400.sha256;
  site.directory = next;
  expect((await decode(page, "svg", svg)).text).toContain(expected);
  site.directory = E2E_DIST;
  expect((await decode(page, "svg", svg)).text).toContain(expected);
});

test("offline before the first use of a decoder fails without blaming the file, and works again online", async ({ page, site }) => {
  await site.stop();
  const svg = join(FIXTURES, "svg/filters.svg");
  const raw = await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"));
  expect(raw.status).toBeGreaterThanOrEqual(500);
  expect(raw.text).not.toContain("RAW 文件解码失败");
  // resvg is downloaded with the site, so it also works offline.
  expect((await decode(page, "svg", svg)).text).toContain(
    json("svg.json").cases["heicraw/svg/filters.svg"].width_400.sha256,
  );

  await site.start();
  expect((await upload(page, join(FIXTURES, "raw/bayer_rggb.dng"))).status).toBe(200);
  expect((await decode(page, "svg", svg)).text).toContain(
    json("svg.json").cases["heicraw/svg/filters.svg"].width_400.sha256,
  );
});
