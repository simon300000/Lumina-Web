// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_five_color.py (the original api/routers/five_color.py with api/schemas/five_color.py
// on a LUT library made of tests/fixtures/five_color/library and LUTs shipped in upstream/tests/fixtures).
//
// Pass criteria, fixed before the implementation was written (level E):
// - Every case runs through the app (`handleRequest`) in the order of the reference (the router keeps an engine
//   cache and clear-cache empties it).
// - Status code and JSON body equal after JSON parsing; 422 validation bodies compared as loc, msg and type. Only
//   `/api/files/<id>` ids are masked. An exception the router does not handle is the app's 500
//   an internal error on both sides (support/old_errors.ts; its type and text are information only).
// - Log records of api.routers.five_color: level and `event`, in order, exact.
// - generate-swatch: the exporter arguments (without the scene; output_path with the timestamp masked) and the
//   scene exact, as in five_color_combination.test.ts; the registered download is named
//   `RecipeSwatch_<n>x_<YYYYmmdd_HHMMSS>.3mf`; the preview PNG decodes to the legend pixels of the same recipes
//   (recorded by the generator from the original's registered preview).
import { beforeAll, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app.ts";
import { fileRegistry, sessionStore } from "../src/api/dependencies.ts";
import type { EngineRequest, RequestBody } from "../src/engine/http.ts";
import { readFileBytes } from "../src/engine/storage.ts";
import { decodePng } from "../src/lib/pillow_cover_ops.ts";
import { expected, installLibrary, maskTimestamp, sha256 } from "./support/five_color.ts";
import { installMachineRegistry } from "./support/threemf_package.ts";
import { currentErrors } from "./support/old_errors.ts";

const state = vi.hoisted(() => ({ events: [] as [string, unknown][], exports: [] as any[] }));

vi.mock("../src/api/structured_logging.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api/structured_logging.ts")>();
  const record = (level: string) => (_message: string, extra: Record<string, unknown> = {}) => {
    state.events.push([level, extra.event ?? null]);
  };
  return {
    ...original,
    getLogger: (name: string) => (name === "api.routers.five_color"
      ? { debug: record("debug"), info: record("info"), warning: record("warning"), error: record("error") }
      : original.getLogger(name)),
  };
});

vi.mock("../src/utils/bambu_3mf_writer.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils/bambu_3mf_writer.ts")>();
  const { describeScene, exporterKwargs } = await import("./support/five_color.ts");
  return {
    ...original,
    exportSceneWithBambuMetadata: (options: any) => {
      state.exports.push({ kwargs: exporterKwargs(options), scene: describeScene(options.scene) });
      return original.exportSceneWithBambuMetadata(options);
    },
  };
});

interface Case {
  id: string;
  method: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  json?: unknown;
  status: number;
  body: unknown;
  events: [string, unknown][];
  unhandled?: [string, string];
  exports?: unknown[];
  download_filename?: string;
  preview?: unknown[];
}
const cases = currentErrors(expected.routes as Case[], { stage: "five_color" });

beforeAll(async () => {
  installMachineRegistry();
  await installLibrary();
  for (const [id, data] of Object.entries(expected.sessions as Record<string, Record<string, unknown>>)) {
    expect(sessionStore.create(id)).toBe(id);
    for (const [key, value] of Object.entries(data)) sessionStore.put(id, key, structuredClone(value));
  }
});

function buildRequest(c: Case): EngineRequest {
  const headers = new Headers(c.headers);
  let body: RequestBody = null;
  if (c.json !== undefined) {
    body = { kind: "text", text: JSON.stringify(c.json) };
    headers.set("content-type", "application/json");
  }
  return {
    method: c.method, path: c.path, query: new URLSearchParams(c.query), headers, body,
    signal: new AbortController().signal,
  };
}

const FILE_URL = /\/api\/files\/([0-9a-f-]{32,36})/g;
const maskFiles = (text: string) => text.replace(FILE_URL, "/api/files/<id>");

it("has every reference case", () => {
  expect(cases.length).toBe(400);
});

// The cases share the engine cache, so they run in order in one test file.
it.each(cases.map((c) => [c.id, c] as const))("%s", async (_id, c) => {
  state.events.length = 0;
  state.exports.length = 0;
  const response = await handleRequest(buildRequest(c));
  const text = await new Response(response.body as BodyInit).text();
  const body = JSON.parse(maskFiles(text)) as unknown;
  expect({ status: response.status, body }).toEqual({ status: c.status, body: c.body });
  expect(state.events, "log events").toEqual(c.events);
  if (c.exports !== undefined) {
    expect(state.exports, "exporter calls").toEqual(c.exports);
  }
  if (c.download_filename !== undefined) {
    const ids = [...text.matchAll(FILE_URL)].map((match) => match[1]!);
    const download = await fileRegistry.resolve(ids[0]!);
    expect(download!.filename).toMatch(/^RecipeSwatch_\d+x_\d{8}_\d{6}\.3mf$/);
    expect(maskTimestamp(download!.filename)).toBe(c.download_filename);
    const preview = await fileRegistry.resolve(ids[1]!);
    expect(preview!.filename).toBe("swatch_legend.png");
    const image = decodePng(await readFileBytes(preview!.path));
    expect([image.mode, image.width, image.height, sha256(image.data as Uint8Array)]).toEqual(c.preview);
  }
});
