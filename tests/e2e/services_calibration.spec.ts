// SPDX-License-Identifier: AGPL-3.0-only
// Calibration boards in the browser: POST /api/calibration/generate for each mode runs the generator in a compute
// Worker, writes the 3MF or ZIP to OPFS and serves it through the service worker. Rules, set before any result
// (the exact contents are compared in Node by web/test/services_calibration_*.test.ts):
// - the answer has the status and message of tests/fixtures/services/calibration/api.json, as many layer images,
//   and no warnings beyond the reference;
// - the download has the reference file name (the timestamp in it is replaced), and the same ZIP structure: entry
//   names and order, compression methods, and the uncompressed size of every non-PNG entry (also inside the 3MF
//   files of a kit). UUIDs and the timestamp differ in content but not in length;
// - the preview and layer files are PNGs with the reference mode and size;
// - /api/system/stats counts the calibrations of the reference;
// - the single-stage kit route checks its request (422) and gives the reference kit structure, manifest and preview.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR } from "./fixtures";
import { api, apiJson, expect, openApp, test, type Page } from "./services_fixtures";

const reference = JSON.parse(
  readFileSync(join(REPO_DIR, "tests/fixtures/services/calibration/api.json"), "utf8"),
) as { cases: any[] };
const referenceCase = (name: string): any => reference.cases.find((item) => item.name === name);
const withoutTime = (name: string): string => name.replace(/\d{8}_\d{6}/g, "<time>");

interface Entry { name: string; method: number; size: number; inner?: Entry[] }
interface Downloaded { status: number; filename: string | null; entries: Entry[] | null; png: unknown[] | null }

/** Fetch a file in the page and describe it there: ZIP entries (nested stored 3MF files too), or PNG header. */
function fetchFile(page: Page, url: string): Promise<Downloaded> {
  return page.evaluate(async (target) => {
    const response = await fetch(target);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const disposition = response.headers.get("content-disposition") ?? "";
    // `filename*=utf-8''<quoted>` for non-ASCII names, else `filename="<name>"` (api/file_response.ts).
    const encoded = /filename\*=utf-8''([^;]+)/i.exec(disposition);
    const plain = /filename="([^"]*)"/.exec(disposition);
    const filename = encoded ? decodeURIComponent(encoded[1]!) : plain ? plain[1]! : null;
    const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
    const zipEntries = (data: Uint8Array): Entry[] => {
      const dv = view(data);
      let end = data.length - 22;
      while (end >= 0 && dv.getUint32(end, true) !== 0x06054b50) end -= 1;
      const count = dv.getUint16(end + 10, true);
      let at = dv.getUint32(end + 16, true);
      const entries: Entry[] = [];
      for (let index = 0; index < count; index++) {
        const method = dv.getUint16(at + 10, true);
        const compressed = dv.getUint32(at + 20, true);
        const size = dv.getUint32(at + 24, true);
        const nameLength = dv.getUint16(at + 28, true);
        const extraLength = dv.getUint16(at + 30, true);
        const commentLength = dv.getUint16(at + 32, true);
        const offset = dv.getUint32(at + 42, true);
        const name = new TextDecoder().decode(data.subarray(at + 46, at + 46 + nameLength));
        const entry: Entry = { name, method, size };
        if (name.toLowerCase().endsWith(".3mf") && method === 0) {
          const start = offset + 30 + dv.getUint16(offset + 26, true) + dv.getUint16(offset + 28, true);
          entry.inner = zipEntries(data.subarray(start, start + compressed));
        }
        entries.push(entry);
        at += 46 + nameLength + extraLength + commentLength;
      }
      return entries;
    };
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
    return {
      status: response.status,
      filename,
      entries: isPng ? null : zipEntries(bytes),
      png: isPng
        ? [bytes[25] === 6 ? "RGBA" : bytes[25] === 2 ? "RGB" : String(bytes[25]), view(bytes).getUint32(16), view(bytes).getUint32(20)]
        : null,
    };
  }, url);
}

/** The reference description of a download as the same structure (PNG entries without their size). */
function expectedEntries(description: any): unknown[] {
  const describe = (entries: any[]): unknown[] => entries.map((entry) => ({
    name: withoutTime(entry.name),
    ...(entry.method === undefined ? {} : { method: entry.method }),
    ...(entry.size === undefined ? {} : { size: entry.size }),
    // Only stored 3MF members can be read without inflating them in the page.
    ...(entry.package && entry.method === 0 ? { inner: describe(entry.package.entries) } : {}),
  }));
  return describe(description.zip ?? description.package.entries);
}

function actualEntries(entries: Entry[], expected: unknown[]): unknown[] {
  return entries.map((entry, index) => {
    const reference = (expected[index] ?? {}) as Record<string, unknown>;
    return {
      name: withoutTime(entry.name),
      ...("method" in reference ? { method: entry.method } : {}),
      ...("size" in reference ? { size: entry.size } : {}),
      ...(entry.inner ? { inner: actualEntries(entry.inner, (reference.inner ?? []) as unknown[]) } : {}),
    };
  });
}

const getStats = (page: Page) => apiJson<Record<string, number>>(page, "GET", "/api/system/stats");

for (const name of ["bw", "rybw", "six_cmyw", "eight", "five_extended", "eight_full"]) {
  test(`calibration board ${name}: generate, download and preview`, async ({ page, site }) => {
    test.setTimeout(600_000);
    const item = referenceCase(name);
    await openApp(page, site);
    const before = (await getStats(page)).calibrations!;
    const answer = await api(page, "POST", "/api/calibration/generate", item.body);
    expect(answer.status, answer.text).toBe(item.status);
    const body = JSON.parse(answer.text);
    expect(body.status).toBe("ok");
    expect(body.message).toBe(item.response.message);
    expect(body.threemf_disk_path).toBeNull();
    expect(body.warnings).toEqual(item.response.warnings);
    expect(body.layer_urls.length).toBe(item.files.layer_urls.length);

    const download = await fetchFile(page, body.download_url);
    expect(download.status).toBe(200);
    expect(withoutTime(download.filename ?? "")).toBe(withoutTime(item.files.download_url.filename));
    const expected = expectedEntries(item.files.download_url);
    expect(actualEntries(download.entries ?? [], expected)).toEqual(expected);

    const previews = [item.files.preview_url, ...item.files.layer_urls];
    const urls = [body.preview_url, ...body.layer_urls];
    for (const [index, url] of urls.entries()) {
      const file = await fetchFile(page, url);
      expect(file.status).toBe(200);
      expect(file.filename).toBe(previews[index].filename);
      expect(file.png).toEqual(previews[index].png.slice(0, 3));
    }
    expect((await getStats(page)).calibrations).toBe(before + item.stats.length);
  });
}

test("request checks of both calibration routes", async ({ page, site }) => {
  await openApp(page, site);
  for (const name of ["block_size_low", "color_mode_unknown", "body_array", "kit_empty_palette", "kit_layer_low"]) {
    const item = referenceCase(name);
    const answer = await api(page, "POST", item.path, item.body);
    expect(answer.status, name).toBe(item.status);
    expect(JSON.parse(answer.text), name).toEqual(item.response);
  }
});

test("single-stage kit: generate and download the kit, manifest and preview", async ({ page, site }) => {
  test.setTimeout(300_000);
  const item = referenceCase("kit_two_colors");
  await openApp(page, site);
  const answer = await api(page, "POST", item.path, item.body);
  expect(answer.status, answer.text).toBe(200);
  const body = JSON.parse(answer.text);
  expect(body.message).toBe(item.response.message);
  expect(body.jobs).toEqual(item.response.jobs);
  const kit = await fetchFile(page, body.kit_download_url);
  expect(kit.status).toBe(200);
  expect(withoutTime(kit.filename ?? "")).toBe(withoutTime(item.files.kit_download_url.filename));
  const expected = expectedEntries(item.files.kit_download_url);
  expect(actualEntries(kit.entries ?? [], expected)).toEqual(expected);
  const manifest = await api(page, "GET", body.manifest_url);
  expect(manifest.status).toBe(200);
  expect(new TextEncoder().encode(manifest.text).length).toBe(item.files.manifest_url.size);
  const preview = await fetchFile(page, body.preview_url);
  expect(preview.filename).toBe(item.files.preview_url.filename);
  expect(preview.png).toEqual(item.files.preview_url.png.slice(0, 3));
});
