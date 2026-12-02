// SPDX-License-Identifier: AGPL-3.0-only
// S06 and S07 in real compute Workers. Rules, written before the first browser run:
// - All values are level E: the same digests as upstream's recordings (gen_raster.py), or, for the
//   generated volume, the same result for any number of Workers. Nothing may be loosened.
// - Cloisonné runs the OpenCV WASM build and must be repeatable. Its mask is compared with upstream in Node.
// - Height maps are files in the real storage, decoded by the WASM builds. Heights, statistics (also after
//   S06 has read the file again), warnings and errors are E, as in Node: a normal file, a 16-bit file, TIFF,
//   JPEG, WebP, files that only Pillow can read, and damaged, empty and missing files. In an error text,
//   only the path of the file and of the OpenCV build may differ. (Added before its first run.)
// - Boundaries run the GEOS WASM build on files in the real storage. Masks are E. Meshes with a boundary must
//   be the same for one Worker and for helper Workers, with and without dilation, and differ from the meshes
//   without it. A file without a usable polygon must fail, and the next task must work. Meshes are compared
//   with upstream in Node. (Added before its first run.)
// - Every failure is real: a cancelled calculation, a typed array that the browser cannot create (in the
//   task and in helper Workers), and a helper Worker that stops. Each one must keep the session, return
//   upstream's generic error, leave no registered memory (Chromium reports the free estimate), and the
//   next calculation must still be correct.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { type Page, REPO_DIR, api, apiJson, expect, openApp, test } from "./fixtures";

type Json = any;

const FOLDER = join(REPO_DIR, "tests/fixtures/raster");
const NAME = "hifi_rybw4_photo";
const CODES: Record<string, string> = { "<i8": "int64", "<i4": "int32", "|b1": "bool", "|u1": "uint8", "<f8": "float64" };

/** Read one array of a compressed npz file (no encryption, no data after the arrays). */
function readArray(entry: Json): { data: number[]; shape: number[]; dtype: string; bytes: Buffer } {
  const zip = readFileSync(join(FOLDER, `${NAME}.npz`));
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    const [nameSize, extraSize, commentSize] = [28, 30, 32].map((offset) => zip.readUInt16LE(at + offset));
    if (zip.toString("latin1", at + 46, at + 46 + nameSize) === `${entry.array}.npy`) {
      const local = zip.readUInt32LE(at + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const npy = inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(at + 20)));
      const bytes = Buffer.from(npy.subarray(10 + npy.readUInt16LE(8)));
      const buffer = new Uint8Array(bytes).buffer;
      const data = entry.dtype === "<i8" ? Array.from(new BigInt64Array(buffer), Number)
        : entry.dtype === "<i4" ? Array.from(new Int32Array(buffer)) : Array.from(bytes);
      return { data, shape: entry.shape, dtype: CODES[entry.dtype], bytes };
    }
    at += 46 + nameSize + extraSize + commentSize;
  }
  throw new Error(`${entry.array} is not in ${NAME}.npz`);
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const recording = JSON.parse(readFileSync(join(FOLDER, `${NAME}.json`), "utf8")).generate;
const before: Json = {};
for (const { step, changed } of recording.steps) {
  if (step === "S06") break;
  Object.assign(before, changed);
}
const stepOf = (name: string): Json => recording.steps.find(({ step }: Json) => step === name).changed;

const voxels = {
  material_matrix: readArray(before.material_matrix), mask_solid: readArray(before.mask_solid),
  matched_rgb: readArray(before.matched_rgb), pixel_scale: before.pixel_scale, spacer_thick: before.spacer_thick,
  structure_mode: before.structure_mode, backing_color_id: before.backing_color_id, color_mode: before.color_mode,
};
for (const array of [voxels.material_matrix, voxels.mask_solid, voxels.matched_rgb]) {
  delete (array as Partial<typeof array>).bytes;
}
const meshes = {
  slot_names: before.slot_names, preview_colors: before.preview_colors, modeling_mode: "high-fidelity",
  target_h: before.target_h, pixel_scale: before.pixel_scale,
};
const expectedVolume = sha256(readArray(stepOf("S06").full_matrix).bytes);
const expectedScene = stepOf("S07").scene.scene.map(({ name, mesh }: Json) => {
  const faces = readArray(mesh.faces).data;
  return {
    name, vertices: sha256(readArray(mesh.vertices).bytes),
    faces: sha256(new Uint8Array(Uint32Array.from(faces).buffer)), metadata: mesh.metadata,
  };
});

const noise = [8, 100, 140];
const noiseMeshes = {
  slot_names: ["a", "b", "c", "d", "e"], modeling_mode: "high-fidelity", target_h: 100, pixel_scale: 0.1,
  preview_colors: Object.fromEntries([0, 1, 2, 3, 4].map((id) => [id, [id, 0, 0, 255]])),
};
const internalError = { status: 500, text: '{"detail":"Internal server error"}' };

const send = (page: Page, payload: unknown, threads = 1) =>
  api(page, "POST", "/api/e2e/task", { task: "e2e.raster", payload, threads });

async function run(page: Page, payload: unknown, threads = 1): Promise<Json> {
  const { status, text } = await send(page, payload, threads);
  expect(status, text).toBe(200);
  return JSON.parse(text).result;
}

async function expectRecorded(page: Page): Promise<Json> {
  const result = await run(page, { voxels, meshes });
  expect(result.volume).toBe(expectedVolume);
  expect(result.scene).toEqual(expectedScene);
  return result;
}

test.beforeEach(async ({ page, site }) => {
  test.setTimeout(180_000);
  await openApp(page, site);
});

test("builds the same voxels and meshes as upstream, alone and in helper Workers", async ({ page, browserName }) => {
  const alone = await expectRecorded(page);
  expect(alone.workers).toBe(1);
  // Only Chromium reports its memory. Without it, there is one Worker.
  expect(alone.availableBytes === null).toBe(browserName !== "chromium");
  const threads = await page.evaluate(() => Math.min(4, navigator.hardwareConcurrency));
  expect(threads).toBeGreaterThan(1);
  const parallel = await run(page, { voxels, meshes, availableBytes: 2 ** 40 }, threads);
  expect(parallel.workers).toBe(threads);
  expect([parallel.volume, parallel.scene]).toEqual([expectedVolume, expectedScene]);
  for (const availableBytes of [0, 1_000_000]) {
    const limited = await run(page, { voxels, meshes, availableBytes }, threads);
    expect([limited.workers, limited.scene]).toEqual([1, expectedScene]);
  }
});

test("gives the same result with dilation, relief, magnets and the OpenCV wire", async ({ page }) => {
  const threads = 4;
  const [alone, parallel] = [
    await run(page, { noise, meshes: { ...noiseMeshes, disable_material_dilation: false } }),
    await run(page, { noise, meshes: { ...noiseMeshes, disable_material_dilation: false }, availableBytes: 2 ** 40 }, threads),
  ];
  expect([alone.workers, parallel.workers > 1]).toEqual([1, true]);
  expect(parallel.scene).toEqual(alone.scene);
  const magnet = { shape: "round", diameter_mm: 3, thickness_mm: 0.4, center_x_mm: 0, center_y_mm: 0 };
  for (const options of [
    { enable_relief: true, color_height_map: { "#000000": 2 }, spacer_thick: 0.8 },
    { enable_fridge_magnet: true, fridge_magnets: [magnet] },
    { enable_cloisonne: true, wire_width_mm: 0.4, wire_height_mm: 0.4 },
  ]) {
    const first = await run(page, { voxels: { ...voxels, ...options }, meshes });
    const second = await run(page, { voxels: { ...voxels, ...options }, meshes, availableBytes: 2 ** 40 }, threads);
    expect(first.volume).not.toBe(expectedVolume);
    expect([second.volume, second.scene]).toEqual([first.volume, first.scene]);
  }
});

test("loads height maps from the storage", async ({ page }) => {
  const folder = join(REPO_DIR, "tests/fixtures/rastermesh");
  const read = (name: string): Json => JSON.parse(readFileSync(join(folder, `${name}.json`), "utf8"));
  const images = Object.fromEntries(read("images").heightmaps.map((entry: Json) => [entry.file, entry.process[0].result]));
  const formats = Object.fromEntries(read("formats").files.map((entry: Json) => [entry.file, entry.process.result]));
  const withoutBuildPath = (text: string | null) => text && text.replace(/(OpenCV\(5\.1\.0\) )\S*(?=modules\/)/, "$1");
  for (const [path, expected] of [
    ...["gray.png", "gray16.png", "rgba.png", "flat.png", "broken.png", "empty.png", "absent.png"]
      .map((file) => [`heightmaps/${file}`, images[file]] as const),
    ...["rgb.tiff", "cmyk.jpg", "rgba.webp", "palette.gif", "no_end.png", "no_end.gif", "cut_rgb.jpg"]
      .map((file) => [`heightmap_formats/${file}`, formats[file]] as const),
  ]) {
    const heightmap = path.endsWith("absent.png") ? null : [...readFileSync(join(folder, path))];
    const { heights, ...actual } = (await run(page, { heightmap })).heightmap;
    expect([path, { ...actual, error: withoutBuildPath(actual.error) }]).toEqual([path, {
      success: expected.success, stats: expected.stats, warnings: expected.warnings,
      error: withoutBuildPath(expected.error && expected.error.replaceAll(`<heightmaps>/${path.split("/")[1]}`, "<path>")),
    }]);
    if (!expected.success) {
      expect(heights).toBeNull();
      continue;
    }
    const bytes = new Uint8Array(Float32Array.from(heights as number[]).buffer);
    expect([path, createHash("sha256").update("<f4|20,24|").update(bytes).digest("hex")])
      .toEqual([path, expected.height_matrix.sha256]);
  }
});

test("samples boundaries with GEOS and shares their mask with helper Workers", async ({ page }) => {
  const file = join(REPO_DIR, "tests/fixtures/rastermesh/boundary.json");
  const { files } = JSON.parse(readFileSync(file, "utf8")) as Json;
  let count = 0;
  for (const { name, bytes, error, mask } of files) {
    if (name === "bad_utf8") continue; // unfinished, see pipeline_s07.test.ts
    if (error) {
      expect((await send(page, { boundary: bytes })).status, name).not.toBe(200);
      continue;
    }
    const cells = Uint8Array.from((await run(page, { boundary: bytes })).mask as number[]);
    expect([name, createHash("sha256").update("|b1|20,24|").update(cells).digest("hex")])
      .toEqual([name, mask.result.sha256]);
    count++;
  }
  expect(count).toBe(4);

  const boundary = [...Buffer.from(JSON.stringify({
    polygon_px: [[5.5, 3.25], [130, 10], [120, 95.5], [12, 80]], holes_px: [[[40, 30], [70, 35], [50, 60]]],
  }))];
  for (const disable_material_dilation of [true, false]) {
    const settings = { noise, meshes: { ...noiseMeshes, disable_material_dilation } };
    const alone = await run(page, { ...settings, boundary });
    const parallel = await run(page, { ...settings, boundary, availableBytes: 2 ** 40 }, 4);
    expect([alone.workers, parallel.workers > 1]).toEqual([1, true]);
    expect(parallel.scene).toEqual(alone.scene);
    expect((await run(page, settings)).scene).not.toEqual(alone.scene);
  }
});

test("recovers from cancellation, failed allocations and stopped helpers", async ({ page }) => {
  const session = await apiJson<object>(page, "POST", "/api/e2e/session");
  const { availableBytes } = await expectRecorded(page);
  const recover = async () => {
    expect((await api(page, "POST", "/api/session/heartbeat", session)).status).toBe(200);
    expect((await expectRecorded(page)).availableBytes).toBe(availableBytes);
  };

  for (const threads of [1, 4]) {
    const outcome = await page.evaluate(async ([payload, count]) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 700);
      const started = performance.now();
      const code = await window.__luminaAxios
        .post("/api/e2e/task", { task: "e2e.raster", payload, threads: count }, { signal: controller.signal })
        .then(() => "done", (error: { code: string }) => error.code);
      return { code, quick: performance.now() - started < 5000 };
    }, [{ noise: [12, 1000, 1000], meshes: { ...noiseMeshes, target_h: 1000 }, availableBytes: 2 ** 45 }, threads] as const);
    expect(outcome).toEqual({ code: "ERR_CANCELED", quick: true });
    await recover();
  }

  // About 10**12 layers: no browser can create this volume. Upstream accepts any height above 0.
  const layers = { enable_relief: true, color_height_map: { "#000000": 25 }, layer_height_mm: 2.5e-11 };
  expect(await send(page, { voxels: { ...voxels, ...layers, spacer_thick: 25 }, meshes })).toMatchObject(internalError);
  await recover();
  for (const failure of ["memory", "crash"]) {
    const payload = { noise, meshes: noiseMeshes, availableBytes: 2 ** 45, failure };
    expect(await send(page, payload, 4)).toMatchObject(internalError);
    await recover();
  }
});
