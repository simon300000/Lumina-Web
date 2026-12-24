// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/convert/upload-cloisonne-wire-map and DELETE /api/convert/cloisonne-wire-map (api/routers/converter/
// preview.py, wire_map_assets.py), compared with the original. Reference and rules:
// tools/oracle/gen_relief_wire_routes.py. Node only: files after a failure, and a wire map that an export still uses.
import { createHash } from "node:crypto";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { startApp } from "../src/api/app";
import { fileRegistry, sessionStore, workerPool } from "../src/api/dependencies";
import { pinSessionWireMap } from "../src/api/routers/converter/wire_map_assets";
import type { CloisonneOptions } from "../src/api/schemas/converter";
import { fileExists, readFileBytes } from "../src/engine/storage";
import { openImageAsync } from "../src/lib/pillow_open";
import { type Json, bodyOf, cases, request, sessionWith } from "./support/relief_wire_routes";

beforeAll(() => startApp());
afterEach(() => vi.restoreAllMocks());

const file = (name: string): File => {
  const spec = cases.files[name];
  return new File([Uint8Array.from(spec.bytes)], spec.filename, { type: spec.content_type });
};
const send = (sid: string, upload: File) => request("POST", "/upload-cloisonne-wire-map", {
  entries: [["session_id", sid], ["wire_map", upload]],
});
const wirePath = (sid: string) => sessionStore.get(sid)!.cloisonne_wire_map_path as string;
const thumbnailId = (sid: string) => (sessionStore.get(sid)!.cloisonne_wire_map_thumbnail_url as string).split("/").at(-1)!;

function wireState(sid: string): Json {
  const data = sessionStore.get(sid) ?? {};
  const state: Json = {};
  for (const key of ["path", "kind", "size", "filename", "thumbnail_url"]) {
    const value = data[`cloisonne_wire_map_${key}`] ?? null;
    if (value !== null) state[key] = key === "path" ? "<path>" : key === "thumbnail_url" ? "<file>" : value;
  }
  return state;
}

async function upload(sid: string, source: File): Promise<Json> {
  const response = await send(sid, source);
  const body = bodyOf(response);
  const result: Json = { status: response.status, body };
  if (response.status === 200) {
    const entry = (await fileRegistry.resolve(body.thumbnail_url.split("/").at(-1)))!;
    const thumb = await openImageAsync(await readFileBytes(entry.path));
    result.thumbnail = {
      filename: entry.filename, mode: thumb.mode, size: [thumb.width, thumb.height],
      sha256: createHash("sha256").update(thumb.toUint8Array().data).digest("hex"),
    };
    body.thumbnail_url = "<file>";
  }
  return { ...result, session: wireState(sid) };
}

test.each((cases.uploads as Json[]).map((item): [string, Json] => [item.file, item]))("upload %s", async (name, item) => {
  const { file: _file, ...expected } = structuredClone(item);
  const got = await upload(await sessionWith("artifact"), file(name));
  if (item.body.kind === "svg") {
    delete expected.thumbnail.sha256;
    delete got.thumbnail.sha256;
  }
  expect(got).toEqual(expected);
});

test("upload without a usable session, by the matched image, and over 64 MiB", async () => {
  expect(await upload(await sessionWith(null), file("png"))).toEqual(cases.sources.no_preview);
  expect(await upload("missing", file("png"))).toEqual(cases.sources.missing_session);
  expect(await upload(await sessionWith("artifact", { target_w: null }), file("png"))).toEqual(cases.sources.matched_rgb);
  const submit = vi.spyOn(workerPool, "submit");
  const large = new File([new Uint8Array(64 * 1024 * 1024 + 1)], "map.png", { type: "image/png" });
  expect(await upload(await sessionWith("artifact"), large)).toEqual(cases.sources.too_large);
  expect(submit).not.toHaveBeenCalled();
});

test("another upload and DELETE remove the files of the previous one", async () => {
  const sid = await sessionWith("artifact");
  await send(sid, file("png"));
  const [oldPath, oldThumbnail] = [wirePath(sid), thumbnailId(sid)];
  expect(oldPath.endsWith(".png")).toBe(true);
  await send(sid, file("bmp_other_ratio"));
  expect({
    old_file: await fileExists(oldPath), old_thumbnail: (await fileRegistry.resolve(oldThumbnail)) !== null,
    session: wireState(sid),
  }).toEqual(cases.replaced);
  const path = wirePath(sid);
  const response = await request("DELETE", `/cloisonne-wire-map/${sid}`);
  const again = await request("DELETE", `/cloisonne-wire-map/${sid}`);
  const missing = await request("DELETE", "/cloisonne-wire-map/missing");
  expect({
    status: response.status, text: response.body ?? "", again: again.status, session: wireState(sid),
    file: await fileExists(path), missing: { status: missing.status, body: bodyOf(missing) },
  }).toEqual(cases.removed);
});

test("a failed upload leaves no file and keeps the previous wire map", async () => {
  const sid = await sessionWith("artifact");
  await send(sid, file("png"));
  const before = { ...sessionStore.get(sid)! };
  const run = workerPool.submit.bind(workerPool);
  const submit = vi.spyOn(workerPool, "submit");
  expect((await send(sid, file("not_an_image"))).status).toBe(422);
  expect(await fileExists((submit.mock.calls[0]![1] as { path: string }).path)).toBe(false);
  // The session closes while the file is checked.
  submit.mockImplementation((async (...args: Parameters<typeof run>) => {
    await sessionStore.close(other);
    return run(...args);
  }) as never);
  const other = await sessionWith("artifact");
  submit.mockClear();
  const closed = await send(other, file("png"));
  expect([closed.status, bodyOf(closed).detail.code]).toEqual([409, "preview_session_expired"]);
  expect(await fileExists((submit.mock.calls[0]![1] as { path: string }).path)).toBe(false);
  expect((await fileRegistry.getSessionEntries(other)).size).toBe(0);
  expect(sessionStore.get(sid)).toEqual(before);
  expect(await fileExists(wirePath(sid))).toBe(true);
});

test("a running export keeps its wire map until it is released", async () => {
  const sid = await sessionWith("artifact");
  const options = { enable_cloisonne: true, cloisonne_wire_source: "custom" } as CloisonneOptions;
  await expect(pinSessionWireMap(options, sessionStore, sid)).rejects.toMatchObject({
    status_code: 422, detail: { code: "cloisonne_wire_map_required" },
  });
  expect((await pinSessionWireMap({ ...options, cloisonne_wire_source: "palette" }, sessionStore, sid)).params).toEqual({});
  await send(sid, file("png"));
  const { params, release } = await pinSessionWireMap(options, sessionStore, sid);
  const path = params.cloisonne_wire_map_path!;
  expect(path).toBe(wirePath(sid));
  expect((await send(sid, file("bmp_other_ratio"))).status).toBe(200);
  expect(await fileExists(path)).toBe(true);
  release();
  await sessionStore.close(sid);
  expect(await fileExists(path)).toBe(false);
});
