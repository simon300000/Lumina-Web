// SPDX-License-Identifier: AGPL-3.0-only

/** Routes for the browser tests. They are only included with `LUMINA_E2E=1`. */
import { publishLargeFile, readLargeFile } from "../../engine/large_files";
import { changeUserFiles, readUserFileText } from "../../engine/user_files";
import { HttpResponse } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { getEngineId, newTempPath, openFileWriter, writeFile } from "../../engine/storage";
import { fileRegistry, sessionStore, workerPool } from "../dependencies";
import { setEnv } from "../environ";
import { createE2eCommunityRouter } from "./e2e_community";
import { createE2eRegistryRouter } from "./e2e_registry";

/** A function, so that the normal build can remove these routes. */
export function createE2eRouter(): APIRouter {
  const router = new APIRouter("/api/e2e");
  router.include(createE2eRegistryRouter());
  router.include(createE2eCommunityRouter());

  /** Set environment values in this engine, such as the address of a mock server. */
  router.put("/env", { body: t.dict(t.str().nullable()) }, ({ body }) => {
    for (const [name, value] of Object.entries(body)) setEnv(name, value);
    return { ok: true };
  });

  router.post("/upload", {
    query: { scale: t.int().ge(1) },
    form: { file: t.file(), names: t.list(t.str()).default(() => []), ratio: t.float().default(0.5) },
  }, async ({ form, query }) => ({
    name: form.file.name,
    size: form.file.size,
    text: await form.file.text(),
    names: form.names,
    ratio: form.ratio,
    scale: query.scale,
  }));

  router.get("/bytes", {}, () =>
    new HttpResponse(new Uint8Array([0, 1, 254, 255]), {
      mediaType: "application/octet-stream", headers: { "X-Test": "yes" },
    }));

  router.post("/files", {
    query: {
      filename: t.str(), session_id: t.str().nullable().default(null), ttl: t.int().nullable().default(null),
      size: t.int().default(0), base64: t.str().nullable().default(null),
    },
  }, async ({ query }) => {
    const data = query.base64 !== null ? Uint8Array.from(atob(query.base64), (char) => char.charCodeAt(0))
      : query.size > 0 ? new Uint8Array(query.size).map((_, index) => index % 251) : "0123456789";
    const id = await fileRegistry.registerBytes(query.session_id, data, query.filename, { ttlSeconds: query.ttl });
    return { url: `/api/files/${id}`, file_id: id };
  });

  router.post("/session", {}, () => ({ session_id: sessionStore.create(), engine_id: getEngineId() }));

  router.post("/task", { body: t.dict(t.any()) }, async ({ body, request }) => ({
    result: await workerPool.submit(body.task as "e2e.spin", body.payload as never, {
      signal: request.signal, maxThreads: (body.threads as number | undefined) ?? 1,
    }),
  }));

  router.post("/library", { body: t.dict(t.str()) }, async ({ body }) => {
    await changeUserFiles(async (files) => {
      for (const [path, text] of Object.entries(body)) await files.write(path, text);
    });
    return { ok: true };
  });

  router.get("/library", { query: { path: t.str() } }, async ({ query }) => ({
    text: await readUserFileText(query.path),
  }));

  router.put("/large/{key}", { query: { text: t.str() } }, async ({ path, query }) =>
    publishLargeFile(`e2e/${path.key}`, await writeFile(query.text, ".bin")));

  router.get("/large/{key}", {}, async ({ path }) => ({
    text: (await (await readLargeFile(`e2e/${path.key}`))?.file.text()) ?? null,
  }));

  /** Start writing a file and never finish it. */
  router.post("/partial", {}, async () => {
    const writer = await openFileWriter(newTempPath(".partial"));
    writer.write(new Uint8Array(1000));
    return { path: writer.path };
  });

  router.post("/crash-engine", {}, () => {
    self.close();
    return { ok: true };
  });

  return router;
}
