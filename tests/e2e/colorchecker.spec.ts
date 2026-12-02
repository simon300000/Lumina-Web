// SPDX-License-Identifier: AGPL-3.0-only
// The ColorChecker calibration routes, as the page calls them: the synthetic chart photo of tests/fixtures/colorchecker
// (scene "a", written here as a PNG) is registered with POST /api/system/preview-resources (context colorchecker), then
// /api/extractor/colorchecker-references, -detect-chart, -warp-preview, -calibrate, -touch and -confirm run on it,
// and the confirmed image is used by /api/extractor/extract. Values are compared in web/test/colorchecker.test.ts;
// this checks the routes, the coordinate scaling and the files.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { loadNpz } from "../../web/src/lib/npy";
import { REPO_DIR, expect, openApp, test } from "./fixtures";

/** An 8-bit RGB PNG of a BGR (H, W, 3) array. */
function pngOfBgr(data: Uint8Array, width: number, height: number): Uint8Array {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const o = y * (width * 3 + 1) + 1 + x * 3;
      raw[o] = data[i + 2]!;
      raw[o + 1] = data[i + 1]!;
      raw[o + 2] = data[i]!;
    }
  }
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("a chart photo goes through detection, calibration and confirmation", async ({ page, site }) => {
  test.setTimeout(240_000);
  await openApp(page, site);
  const fixtures = join(REPO_DIR, "tests/fixtures/colorchecker");
  const scene = loadNpz(new Uint8Array(readFileSync(join(fixtures, "arrays.npz")))).get("scene_a");
  const [height, width] = scene.shape as [number, number];
  const photo = [...pngOfBgr(scene.data as Uint8Array, width, height)];
  const cases = JSON.parse(readFileSync(join(fixtures, "cases.json"), "utf8"));
  const expectedCorners = cases.detection[0].result.corners as { x: number; y: number }[];

  const result = await page.evaluate(async (bytes) => {
    const post = async (url: string, body: FormData) => {
      const response = await fetch(url, { method: "POST", body });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const head = async (url: string) => {
      const response = await fetch(url);
      const data = new Uint8Array(await response.arrayBuffer());
      return response.ok ? [...data.subarray(0, 3)] : `${url} ${response.status} ${new TextDecoder().decode(data)}`;
    };
    const form = (fields: Record<string, string>) => {
      const fd = new FormData();
      for (const [key, value] of Object.entries(fields)) fd.append(key, value);
      return fd;
    };
    const upload = new FormData();
    upload.append("file", new Blob([new Uint8Array(bytes)], { type: "image/png" }), "chart.png");
    upload.append("context", "colorchecker");
    const source = await post("/api/system/preview-resources", upload);
    const sourceId = source.body.resource_id as string;
    const references = await (await fetch("/api/extractor/colorchecker-references")).json();
    const detect = await post("/api/extractor/colorchecker-detect-chart", form({
      colorchecker_source_file_id: sourceId, patch_layout: "4x6",
    }));
    if (detect.status !== 200) return { source, detect } as never;
    const corners = (detect.body.corners as { x: number; y: number }[]).map((p) => [p.x, p.y]);
    const size = { corner_points_width: String(detect.body.preview_width), corner_points_height: String(detect.body.preview_height) };
    const warp = await post("/api/extractor/colorchecker-warp-preview", form({
      colorchecker_source_file_id: sourceId, corner_points: JSON.stringify(corners), ...size,
    }));
    const calibrate = await post("/api/extractor/colorchecker-calibrate", form({
      colorchecker_source_file_id: sourceId, corner_points: JSON.stringify(corners), ...size,
      patch_points: JSON.stringify(warp.body.auto_patch_points), reference_id: "dafan",
    }));
    const fullId = calibrate.body.calibrated_full_file_id as string;
    const touch = await post("/api/extractor/colorchecker-touch", form({ file_id: fullId }));
    const confirm = await post("/api/extractor/colorchecker-confirm", form({
      file_id: fullId, preview_file_id: calibrate.body.calibrated_preview_file_id,
      source_file_id: sourceId, source_preview_file_id: source.body.preview_id,
    }));
    const extract = await post("/api/extractor/extract", form({
      corner_points: JSON.stringify([[0, 0], [799, 0], [799, 559], [0, 559]]), color_mode: "4-Color (RYBW)",
      colorchecker_calibrated_file_id: fullId, corner_points_width: "800", corner_points_height: "560",
    }));
    const heads = {
      warpHead: await head(warp.body.preview_url), calibratedHead: await head(calibrate.body.calibrated_preview_url),
      overlayHead: await head(calibrate.body.overlay_url),
    };
    const release = await post("/api/extractor/colorchecker-release", form({ file_id: sourceId }));
    const touchReleased = await post("/api/extractor/colorchecker-touch", form({ file_id: sourceId }));
    return {
      source, references, detect, warp, calibrate, touch, confirm, extract, release, touchReleased, ...heads,
    };
  }, photo);

  expect(result.source.status, JSON.stringify(result.source.body)).toBe(200);
  expect(result.references.defaultReferenceId).toBe("dafan");
  expect(result.references.references.map((r: { id: string }) => r.id)).toEqual(["dafan"]);
  expect(result.detect.status, JSON.stringify(result.detect.body)).toBe(200);
  expect(result.detect.body).toMatchObject({ detected: true, patchOrientation: "normal", full_width: 800, full_height: 560 });
  // 800x560 fits the preview, so the corners are in full-image coordinates and match the core reference.
  expect([result.detect.body.preview_width, result.detect.body.preview_height]).toEqual([800, 560]);
  result.detect.body.corners.forEach((p: { x: number; y: number }, i: number) => {
    expect(Math.abs(p.x - expectedCorners[i]!.x)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(p.y - expectedCorners[i]!.y)).toBeLessThanOrEqual(0.02);
  });
  expect(result.warp.status, JSON.stringify(result.warp.body)).toBe(200);
  expect(result.warp.body.auto_patch_points).toHaveLength(24);
  expect(result.warpHead).toEqual([0x89, 0x50, 0x4e]);
  expect(result.calibrate.status, JSON.stringify(result.calibrate.body)).toBe(200);
  expect(result.calibrate.body).toMatchObject({ full_width: 800, full_height: 560, preview_width: 800, preview_height: 560 });
  expect(result.calibrate.body.display_summary.deltaE00.mean).toBeLessThan(6);
  expect(result.calibrate.body.display_summary.settings.calibrationMode).toBe("matrix_3x3");
  expect(result.calibratedHead).toEqual([0xff, 0xd8, 0xff]);
  expect(result.overlayHead).toEqual([0xff, 0xd8, 0xff]);
  expect(result.touch).toEqual({ status: 200, body: { status: "ok", renewed: true } });
  expect(result.confirm.status, JSON.stringify(result.confirm.body)).toBe(200);
  expect(result.confirm.body).toMatchObject({ status: "ok", confirmed: true, preview_width: 800, preview_height: 560 });
  expect(result.confirm.body.source_preview_url).toMatch(/^\/api\/files\//);
  expect(result.extract.status, JSON.stringify(result.extract.body)).toBe(200);
  expect(result.release).toEqual({ status: 200, body: { status: "ok", released: true } });
  expect(result.touchReleased.status).toBe(404);
});
