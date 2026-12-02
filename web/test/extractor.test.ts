// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_extractor.py (core/extractor.py and the ordinary LUT routes of api/routers/extractor.py,
// upstream ec3df716) with the synthetic board photo tests/fixtures/extractor/board.png.
//
// Rules, fixed before core/extractor.ts and routers/extractor.ts were run against the reference (level E, no
// tolerance anywhere):
// - Arrays are compared by array_digest (SHA-256 of NumPy's dtype string, shape and C-order bytes): the warped photo,
//   white balance, brightness correction, rotation, the sampling geometry (float64 centers, int64 half ROI), the
//   recipe arrays (int32), the visualization and the 512 px preview of run_extraction, manual_fix_cell previews,
//   draw_corner_points and generate_simulated_reference. So perspective transform, sampling means, white balance and
//   brightness correction must give the same bytes, and the drawn markers, rectangles and text the same pixels.
// - LUT JSON files written by the extractor are compared by the SHA-256 of their bytes.
// - Status texts, messages and errors (type and text) are equal. Paths of this run are written "<dir>/<name>" by the
//   reference; here the LUT names are the same "<name>" part.
// - Routes: the requests of the reference run in the same order through the app (`handleRequest`). Status codes and
//   JSON bodies are equal after the reference's normalization (ids → "<sessionN>", "<workspaceN>", "<fileN>" in
//   order of first appearance). 422 validation bodies are compared as type, loc and msg. Each linked file is
//   compared by name and decoded pixels (PNG) or bytes (other files); the session LUT by the SHA-256 of its bytes;
//   the session fields color_mode, page, eight_color_full_export and project_extractor_merged by value.
// - After the routes, the Custom LUT folder has the same file names, and each `assets/` file of the reference is a
//   file of the extractor's `assets` folder.
// Known differences (see the router's header): none of the reference requests uses them.
// Added after the first run (the reference generator was changed, not the rule): the "name" field of a LUT written by
// save_keyed_json is the stem of its path; for a merged session that is the download copy, a random temporary name
// upstream. The session LUT is compared with that name written "<stem>" on both sides.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { beforeAll, expect, test } from "vitest";
import { handleRequest } from "../src/api/app";
import { fileRegistry, sessionStore } from "../src/api/dependencies";
import { DST_SIZE } from "../src/config/color_system";
import {
  EIGHT_COLOR_FULL_TOTAL_PAGES, applyAutoWhiteBalance, applyBrightnessCorrection, computeSamplingGeometry,
  assetsDir, drawCornerPoints, generateRecipes, generateSimulatedReference, joinDir, loadExtractorLut, lutFilePath, lutStem, manualFixCell, probeLutCell, rotateImage, runExtraction, saveExtractorLut,
} from "../src/core/extractor";
import { resolveExtractionPageLayout } from "../src/core/lut_card_layout";
import { nativeOpenCV } from "../src/core/native_reference";
import type { EngineRequest, FormEntry } from "../src/engine/http";
import { fileExists, readFileBytes } from "../src/engine/storage";
import { TempDirectory } from "../src/core/projects/temp_directory";
import { listUserFiles } from "../src/engine/user_files";
import type { NpyArray } from "../src/lib/npy";
import { initImageCodec, openImageAsync } from "../src/lib/pillow_open";
import type { ImageArray } from "../src/lib/types";
import { LUTManager } from "../src/utils/lut_manager";

type Image = ImageArray<Uint8Array>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const fixture = (name: string) => new URL(`../../tests/fixtures/extractor/${name}`, import.meta.url);
const reference = JSON.parse(readFileSync(fixture("cases.json"), "utf8")) as Json;
const core = reference.core;
const PHOTO_PNG = new Uint8Array(readFileSync(fixture("board.png")));

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function digest(dtype: string, shape: number[], bytes: Uint8Array): string {
  return createHash("sha256").update(`${dtype}|${shape.join(",")}|`).update(bytes).digest("hex");
}
const imageDigest = (img: Image) =>
  digest("|u1", img.channels === 1 ? [img.height, img.width] : [img.height, img.width, img.channels], img.data);
const f8Digest = (values: Float64Array, shape: number[]) => digest("<f8", shape, new Uint8Array(values.buffer));
const i8Digest = (values: ArrayLike<number>, shape: number[]) =>
  digest("<i8", shape, new Uint8Array(BigInt64Array.from(Array.from(values), (v) => BigInt(v)).buffer));
const i4Digest = (array: NpyArray) =>
  digest("<i4", array.shape, new Uint8Array(Int32Array.from(array.data as ArrayLike<number>).buffer));

async function decodePng(bytes: Uint8Array): Promise<Image> {
  const image = await openImageAsync(bytes);
  return image.toUint8Array();
}

let photo: Image;
let corners: number[][];

beforeAll(async () => {
  await initImageCodec();
  photo = await decodePng(PHOTO_PNG);
  corners = reference.routes.corners;
});

const errorOf = (error: unknown) => ({ type: (error as Error).name, message: (error as Error).message });

test("sampling geometry", () => {
  for (const item of core.geometry) {
    // The generator passes the seventh value positionally, so it is roi_frac (min_half_roi and padding keep their
    // defaults).
    const [grid, physical, zoom, barrel, ox, oy, roiFrac] = item.params;
    const { centersX, centersY, halfRoi } = computeSamplingGeometry(grid, physical, zoom, barrel, ox, oy, roiFrac);
    expect({
      params: item.params,
      centers_x: f8Digest(centersX, [grid, grid]),
      centers_y: f8Digest(centersY, [grid, grid]),
      half_roi: i8Digest(halfRoi, [grid, grid]),
      half_roi_values: [...new Set(halfRoi)].sort((a, b) => a - b),
    }).toEqual(item);
  }
});

test("white balance, brightness correction and rotation", async () => {
  const inputs: Record<string, Image> = { photo };
  for (const [name, data] of Object.entries(reference.inputs as Record<string, string>)) {
    inputs[name] = await decodePng(Buffer.from(data, "base64"));
  }
  const wb: Record<string, string> = {};
  for (const [name, image] of Object.entries(inputs)) wb[name] = imageDigest(await applyAutoWhiteBalance(image));
  expect(wb).toEqual(core.white_balance);

  const cv = await nativeOpenCV();
  const half = DST_SIZE / 34 / 2.0;
  const M = cv.getPerspectiveTransform(Float32Array.from(corners.flat()), Float32Array.from(
    [half, half, DST_SIZE - half, half, DST_SIZE - half, DST_SIZE - half, half, DST_SIZE - half]));
  const warped = cv.warpPerspective(photo, M, [DST_SIZE, DST_SIZE]);
  const gray = inputs.gray_tinted!;
  const tiled: Image = { data: new Uint8Array(gray.data.length * 4), height: gray.height * 2, width: gray.width * 2, channels: 3 };
  for (let y = 0; y < tiled.height; y++) {
    for (let x = 0; x < tiled.width; x++) {
      tiled.data.set(gray.data.subarray(((y % gray.height) * gray.width + (x % gray.width)) * 3,
        ((y % gray.height) * gray.width + (x % gray.width)) * 3 + 3), (y * tiled.width + x) * 3);
    }
  }
  expect({
    warped: imageDigest(warped),
    corrected: imageDigest(await applyBrightnessCorrection(warped)),
    gray_tinted: imageDigest(await applyBrightnessCorrection(tiled)),
  }).toEqual(core.brightness);

  const rotate: Record<string, string | null> = {};
  for (const label of Object.keys(core.rotate)) {
    const rotated = await rotateImage(photo, label);
    rotate[label] = rotated === null ? null : imageDigest(rotated);
  }
  expect(rotate).toEqual(core.rotate);
  expect(imageDigest(await generateSimulatedReference())).toBe(core.simulated_reference);
  expect(EIGHT_COLOR_FULL_TOTAL_PAGES).toBe(core.constants.EIGHT_COLOR_FULL_TOTAL_PAGES);
});

test("recipes", async () => {
  for (const item of core.recipes) {
    const stacks = await generateRecipes(item.mode, item.cells, item.page, item.full);
    expect({ ...item, digest: i4Digest(stacks) }).toEqual(item);
  }
});

const lutSha = async (path: string) => sha256(await readFileBytes(path));

test("run_extraction", async () => {
  for (const item of core.extraction) {
    const a = item.args;
    const [vis, prev, path, status] = await runExtraction(photo, corners, {
      offsetX: a.offset_x ?? 0, offsetY: a.offset_y ?? 0, zoom: a.zoom ?? 1.0, barrel: a.barrel ?? 0.0,
      bright: a.bright ?? false, colorMode: a.color_mode, pageChoice: a.page_choice, autoWb: a.auto_wb,
      eightColorFullExport: a.eight_color_full_export,
    });
    expect({
      args: a, vis: vis && imageDigest(vis), preview: prev && imageDigest(prev), lut_path: path && (path === lutFilePath() ? "<dir>/output/lumina_lut.json" : path), status,
      lut_sha256: await lutSha(lutFilePath()),
    }, JSON.stringify(a)).toEqual(item);
  }
  const opts = { offsetX: 0, offsetY: 0, zoom: 1.0, barrel: 0.0, bright: false };
  expect([
    { case: "no image", result: await runExtraction(null, corners, opts) },
    { case: "three points", result: await runExtraction(photo, corners.slice(0, 3), opts) },
  ]).toEqual(core.extraction_errors);
});

test("manual_fix_cell, probe_lut_cell and draw_corner_points", async () => {
  const opts = { offsetX: 0, offsetY: 0, zoom: 1.0, barrel: 0.0, bright: false };
  await runExtraction(photo, corners, { ...opts, colorMode: "4-Color (RYBW)" });

  async function runFix(c: Json, lutPath: string) {
    const pageLayout = c.page ? resolveExtractionPageLayout(c.page[0], null, { page: c.page[1] }) : null;
    try {
      const [preview, message] = await manualFixCell({
        coord: c.coord ?? null, colorInput: c.color_input, lutPath: c.lut_path ?? lutPath, rowIndex: c.row_index ?? null,
        pageLayout,
      });
      return { case: c, preview: preview && imageDigest(preview), message, lut_sha256: await lutSha(lutPath) };
    } catch (error) {
      return { case: c, error: errorOf(error) };
    }
  }

  const fixes = [];
  for (const item of core.manual_fix.slice(0, -1)) fixes.push(await runFix(item.case, lutFilePath()));
  expect(fixes).toEqual(core.manual_fix.slice(0, -1));

  const probe: Json[] = [];
  for (const item of core.probe) {
    const result = await probeLutCell(item.path ?? lutFilePath(), item.click);
    probe.push(item.path ? { click: item.click, path: item.path, result } : { click: item.click, result });
  }
  expect(probe).toEqual(core.probe);

  await runExtraction(photo, corners, { ...opts, colorMode: "8-Color Max", pageChoice: "Page 2" });
  const page = TempDirectory.create("pages").path("temp_8c_page_2.json");
  const { rgb, stacks, metadata } = await loadExtractorLut(lutFilePath());
  await saveExtractorLut(page, rgb, stacks, metadata);
  const last = core.manual_fix.at(-1);
  const eight: Json = await runFix(last.case, page);
  eight.assets_copy_sha256 = await lutSha(joinDir(assetsDir(), "temp_8c_page_2.json"));
  expect(eight).toEqual(last);

  for (const item of core.draw_corner_points) {
    const drawn = await drawCornerPoints(photo, [...corners, [400, 400]], item.mode, item.page);
    expect({ ...item, digest: imageDigest(drawn!) }).toEqual(item);
  }
});

// ---------------------------------------------------------------- routes

const ids = new Map<string, string>();
function nameId(value: string, kind: string): string {
  if (!ids.has(value)) ids.set(value, `<${kind}${[...ids.values()].filter((v) => v.startsWith(`<${kind}`)).length}>`);
  return ids.get(value)!;
}

async function describeFile(fileId: string): Promise<Json> {
  const resolved = await fileRegistry.resolve(fileId);
  if (resolved === null) return { missing: true };
  const data = await readFileBytes(resolved.path);
  if (resolved.filename.endsWith(".png")) return { filename: resolved.filename, pixels: imageDigest(await decodePng(data)) };
  return { filename: resolved.filename, sha256: sha256(data) };
}

async function normalize(value: Json, files: Record<string, Json>): Promise<Json> {
  if (Array.isArray(value)) return Promise.all(value.map((v) => normalize(v, files)));
  if (value !== null && typeof value === "object") {
    const out: Json = {};
    for (const [k, v] of Object.entries(value)) out[k] = await normalize(v, files);
    return out;
  }
  if (typeof value === "string") {
    const match = /^\/api\/files\/([0-9a-f-]+)$/.exec(value);
    if (match) {
      const key = nameId(match[1]!, "file");
      files[key] = await describeFile(match[1]!);
      return `/api/files/${key}`;
    }
    return ids.get(value) ?? value;
  }
  return value;
}

interface Call {
  name: string;
  path: string;
  query?: Record<string, string>;
  json?: Json;
  form?: Record<string, string>;
  image?: [string, Uint8Array];
  sessionKey?: () => string;
}

const log: Json[] = [];

/** The session LUT's SHA-256, with its "name" written "<stem>" when it is the stem of the path (see the header). */
async function sessionLutSha(path: string): Promise<string> {
  const stem = lutStem(path);
  const text = new TextDecoder().decode(await readFileBytes(path));
  return sha256(text.replace(`"name": ${JSON.stringify(stem)}`, '"name": "<stem>"'));
}

async function call(c: Call): Promise<Json> {
  const headers = new Headers();
  let body: EngineRequest["body"] = null;
  if (c.json !== undefined) {
    body = { kind: "text", text: JSON.stringify(c.json) };
    headers.set("content-type", "application/json");
  } else if (c.form || c.image) {
    const entries: FormEntry[] = Object.entries(c.form ?? {});
    if (c.image) entries.push(["image", new File([c.image[1] as Uint8Array<ArrayBuffer>], c.image[0], { type: "image/png" })]);
    body = { kind: "form", entries };
  }
  const response = await handleRequest({
    method: "POST", path: c.path, query: new URLSearchParams(c.query), headers, body,
    signal: new AbortController().signal,
  });
  let data = JSON.parse(response.body as string);
  if (response.status === 422 && Array.isArray(data.detail)) {
    data = { detail: data.detail.map((d: Json) => ({ type: d.type, loc: d.loc, msg: d.msg })) };
  }
  if (typeof data.session_id === "string") nameId(data.session_id, "session");
  if (typeof data.workspace_session_id === "string") nameId(data.workspace_session_id, "workspace");
  const files: Record<string, Json> = {};
  const entry: Json = { name: c.name, status: response.status, body: await normalize(data, files), files };
  const sid = c.sessionKey ? c.sessionKey() : data.session_id;
  if (typeof sid === "string") {
    const session = sessionStore.get(sid);
    entry.session_lut_sha256 = session?.lut_path ? await sessionLutSha(session.lut_path) : null;
    entry.session = Object.fromEntries(Object.entries(session ?? {}).filter(([k]) =>
      ["color_mode", "page", "eight_color_full_export", "project_extractor_merged"].includes(k)));
  }
  log.push(entry);
  return data;
}

test("routes", async () => {
  const form = (fields: Record<string, unknown> = {}) => {
    const out: Record<string, string> = { corner_points: JSON.stringify(corners) };
    for (const [k, v] of Object.entries(fields)) out[k] = k === "corner_points" ? JSON.stringify(v) : String(v);
    return out;
  };
  const image: [string, Uint8Array] = ["board.png", PHOTO_PNG];
  const E = "/api/extractor";

  await call({ name: "rotate default", path: `${E}/rotate`, image });
  await call({ name: "rotate cw", path: `${E}/rotate`, query: { direction: " CW " }, image });
  await call({ name: "rotate bad", path: `${E}/rotate`, query: { direction: "up" }, image });
  await call({ name: "rotate not image", path: `${E}/rotate`, image: ["x.png", new TextEncoder().encode("not an image")] });
  await call({ name: "preview-wb", path: `${E}/preview-wb`, image });

  await call({ name: "extract bad json", path: `${E}/extract`, form: { corner_points: "[[1,2]," }, image });
  await call({ name: "extract three points", path: `${E}/extract`, form: form({ corner_points: corners.slice(0, 3) }), image });
  await call({ name: "extract bad point", path: `${E}/extract`, form: form({ corner_points: [[1, "a"], [2, 3], [4, 5], [6, 7]] }), image });
  await call({ name: "extract no image", path: `${E}/extract`, form: form() });
  await call({ name: "extract bad zoom", path: `${E}/extract`, form: form({ zoom: "abc" }), image });

  const main = await call({
    name: "extract 4-color", path: `${E}/extract`, image, form: form({
      corner_points: reference.routes.corner_floats, color_mode: "4-Color (RYBW)", offset_x: 2, zoom: 1.01,
      distortion: 0.02, vignette_correction: true,
    }),
  });
  const sid: string = main.session_id;
  const s = () => sid;
  await call({ name: "resolve-cell", path: `${E}/resolve-cell`, json: { session_id: sid, x: 0.51, y: 0.27 }, sessionKey: s });
  await call({ name: "resolve-cell edge", path: `${E}/resolve-cell`, json: { session_id: sid, x: 1.0, y: 0.5 }, sessionKey: s });
  await call({ name: "resolve-cell card", path: `${E}/resolve-cell`, json: { session_id: sid, x: 0.5, y: 0.5, card_index: 3 }, sessionKey: s });
  await call({ name: "resolve-cell unknown", path: `${E}/resolve-cell`, json: { session_id: "nope", x: 0.5, y: 0.5 } });
  await call({ name: "manual-fix row", path: `${E}/manual-fix`, json: { session_id: sid, row_index: 17, override_color: "#11aa22" }, sessionKey: s });
  await call({ name: "manual-fix coord", path: `${E}/manual-fix`, json: { session_id: sid, cell_coord: [1, 2], override_color: "rgb(5, 6, 7)" }, sessionKey: s });
  await call({ name: "manual-fix bad color", path: `${E}/manual-fix`, json: { session_id: sid, row_index: 1, override_color: "#gg0000" }, sessionKey: s });
  await call({ name: "manual-fix out of range", path: `${E}/manual-fix`, json: { session_id: sid, row_index: 5000, override_color: "#000000" }, sessionKey: s });
  await call({ name: "manual-fix no locator", path: `${E}/manual-fix`, json: { session_id: sid, override_color: "#000000" } });
  await call({ name: "manual-fix nothing", path: `${E}/manual-fix`, json: { row_index: 1, override_color: "#000000" } });
  await call({ name: "manual-fix unknown", path: `${E}/manual-fix`, json: { session_id: "nope", row_index: 1, override_color: "#000000" } });
  await call({ name: "confirm blank", path: `${E}/confirm-palette`, json: { session_id: sid, palette: [{ color: "  ", material: "PLA" }] } });
  await call({ name: "confirm unknown", path: `${E}/confirm-palette`, json: { session_id: "nope", palette: [{ color: "White" }] } });
  await call({ name: "confirm empty", path: `${E}/confirm-palette`, json: { session_id: sid, palette: [] } });
  await call({ name: "install before confirm", path: `${E}/${sid}/install-lut`, sessionKey: s });
  await call({
    name: "confirm", path: `${E}/confirm-palette`, sessionKey: s, json: {
      session_id: sid, manufacturer: "  bambu lab ", type: "",
      palette: [{ color: "White", material: " PETG ", hex_color: "#ffffff", color_name: " Jade " },
        { color: "Red", material: "", color_name: "  " }, { color: "Yellow" }, { color: "Blue", material: "PLA Matte" }],
    },
  });
  await call({ name: "install", path: `${E}/${sid}/install-lut`, sessionKey: s });
  await call({ name: "install again", path: `${E}/${sid}/install-lut`, sessionKey: s });
  await call({ name: "install unknown", path: `${E}/nope/install-lut` });

  await call({ name: "merge 5c missing", path: `${E}/merge-5color-extended` });
  await call({ name: "merge 8c missing", path: `${E}/merge-8color`, json: { eight_color_full_export: true } });
  const first = await call({ name: "extract 5c page 1", path: `${E}/extract`, image, form: form({ color_mode: "5-Color Extended", page: "Page 1", workspace_session_id: "new" }) });
  const workspace: string = first.workspace_session_id;
  await call({ name: "extract 5c page 2", path: `${E}/extract`, image, form: form({ color_mode: "5-Color Extended", page: "Page 2", workspace_session_id: workspace, auto_wb: true }) });
  await call({ name: "merge 5c unknown workspace", path: `${E}/merge-5color-extended`, query: { workspace_session_id: "nope" } });
  const merged5 = await call({ name: "merge 5c", path: `${E}/merge-5color-extended`, query: { workspace_session_id: workspace } });
  await call({ name: "manual-fix merged 5c", path: `${E}/manual-fix`, json: { session_id: merged5.session_id, row_index: 2000, override_color: "#102030" }, sessionKey: () => merged5.session_id });
  await call({ name: "resolve-cell merged 5c", path: `${E}/resolve-cell`, json: { session_id: merged5.session_id, x: 0.2, y: 0.9, card_index: 1 } });

  const p1 = await call({ name: "extract 8c page 1", path: `${E}/extract`, image, form: form({ color_mode: "8-Color Max", page: "Page 1" }) });
  await call({ name: "manual-fix 8c page 1", path: `${E}/manual-fix`, json: { session_id: p1.session_id, row_index: 100, override_color: "#a0b0c0" }, sessionKey: () => p1.session_id });
  await call({ name: "extract 8c page 2", path: `${E}/extract`, image, form: form({ color_mode: "8-Color Max", page: "Page 2", offset_y: -3 }) });
  await call({ name: "merge 8c", path: `${E}/merge-8color` });
  await call({ name: "extract 6c rybw", path: `${E}/extract`, image, form: form({ color_mode: "6-Color (RYBWGK 1296)" }) });
  await call({ name: "extract bw", path: `${E}/extract`, image, form: form({ color_mode: "BW" }) });
  await call({ name: "extract legacy mode", path: `${E}/extract`, image, form: form({ color_mode: "CMYW" }) });

  const expected = reference.routes.requests;
  expect(log.map((entry) => entry.name)).toEqual(expected.map((entry: Json) => entry.name));
  const differences = log.filter((entry, i) => !isDeepStrictEqual(entry, expected[i]))
    .map((entry) => ({ actual: entry, expected: expected.find((e: Json) => e.name === entry.name) }));
  for (const { actual, expected: wanted } of differences) expect(actual, actual.name).toEqual(wanted);
  expect(differences).toEqual([]);

  const custom = LUTManager.customLutDir();
  expect((await listUserFiles(custom)).map((file) => file.path.slice(custom.length + 1))).toEqual(reference.routes.installed);
  for (const name of reference.routes.assets) expect(await fileExists(joinDir(assetsDir(), name)), name).toBe(true);
}, 300_000);
