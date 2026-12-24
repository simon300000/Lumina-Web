// SPDX-License-Identifier: AGPL-3.0-only
// Images over the pixel limit (413), an unavailable ColorChecker (503), and the machine images that trim=true cuts.
// Reference: tools/oracle/gen_image_too_large.py (upstream e31d78c8). The 503 texts are written here.
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { COLORCHECKER_FULL_PURPOSE, COLORCHECKER_SOURCE_PURPOSE, loadColorcheckerFullRgb } from "../src/api/colorchecker_artifacts";
import { fileRegistry, workerPool } from "../src/api/dependencies";
import { ensurePngTempfile, uploadToNdarray } from "../src/api/file_bridge";
import { prepareBrowserPreview } from "../src/api/workers/system_images";
import { toHttpException } from "../src/api/errors";
import * as adapter from "../src/core/colorchecker_adapter";
import { colorCheckerPorts } from "../src/core/colorchecker_adapter";
import type { FormEntry } from "../src/engine/http";
import { HTTPException } from "../src/engine/http";
import { listFilePaths, writeFile } from "../src/engine/storage";
import { crc32 } from "../src/lib/crc32";
import { initImageCodec, openImageAsync } from "../src/lib/pillow_open";
import { alphaBounds } from "../src/sw/trim";

const hook = vi.hoisted(() => ({ unavailable: false }));
vi.mock("../src/core/colorchecker_adapter", async (load) => {
  const actual = await load<typeof adapter>();
  const decodeColorcheckerFile: typeof actual.decodeColorcheckerFile = async (...args) => {
    if (hook.unavailable) throw new actual.ColorCheckerUnavailableError("x");
    return actual.decodeColorcheckerFile(...args);
  };
  return { ...actual, decodeColorcheckerFile };
});

type Outcome = { error?: string; message?: string; status: number; detail: unknown };
const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/image-too-large/cases.json", import.meta.url), "utf8"),
) as { cases: Record<string, { size: [number, number] } & Record<string, Outcome>>; trim: Record<string, number[] | null> };

/** A PNG header that only claims its size, as in the generator. */
function png([width, height]: [number, number]): Uint8Array<ArrayBuffer> {
  const chunk = (kind: string, data: number[]) => {
    const body = Uint8Array.from([...kind].map((c) => c.charCodeAt(0)).concat(data));
    const out = new Uint8Array(body.length + 8);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(body, 4);
    new DataView(out.buffer).setUint32(body.length + 4, crc32(body));
    return [...out];
  };
  const word = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk("IHDR", [...word(width), ...word(height), 8, 2, 0, 0, 0]),
    ...chunk("IDAT", [0x78, 0x9c, 3, 0, 0, 0, 0, 1]), ...chunk("IEND", []),
  ]);
}

async function outcome(work: () => Promise<unknown>): Promise<Pick<Outcome, "status" | "detail">> {
  try {
    await work();
  } catch (error) {
    const { status_code: status, detail } = error instanceof HTTPException ? error : toHttpException(error as Error, "x");
    return { status, detail };
  }
  throw new Error("no error");
}

async function post(path: string, entries: FormEntry[]) {
  const { status, body } = await handleRequest({
    method: "POST", path, query: new URLSearchParams(), headers: new Headers(), body: { kind: "form", entries },
    signal: new AbortController().signal,
  });
  return { status, body: typeof body === "string" ? JSON.parse(body) as unknown : body };
}

beforeAll(async () => {
  workerPool.start();
  await initImageCodec();
});
afterEach(() => {
  vi.restoreAllMocks();
  hook.unavailable = false;
});

describe.each(Object.entries(reference.cases))("%s", (_label, expected) => {
  const data = png(expected.size);
  const part = ({ status, detail }: Outcome) => ({ status, detail });

  test("functions", async () => {
    expect(await outcome(() => uploadToNdarray(new File([data], "a.png")))).toEqual(part(expected.upload_to_ndarray));
    expect(await outcome(() => ensurePngTempfile(new File([data], "a.heic")))).toEqual(part(expected.ensure_png_tempfile));
    const path = await writeFile(data, ".png");
    expect(await outcome(() => adapter.decodeColorcheckerFile(path, { file_name: "a.png", mime_type: "image/png" })))
      .toEqual(part(expected.decode_colorchecker_file));
    expect(await outcome(() => prepareBrowserPreview({ path }))).toEqual(part(expected.prepare_browser_preview));
    const id = await fileRegistry.registerPath("s", path, "a.png", { isPublic: false, purpose: COLORCHECKER_FULL_PURPOSE });
    expect(await outcome(() => loadColorcheckerFullRgb(fileRegistry, id))).toEqual(part(expected.load_colorchecker_full_rgb));
    await fileRegistry.clearAll();
    expect(await listFilePaths()).toEqual([]);
  });

  test("routes", async () => {
    const { status, detail } = expected.upload_to_ndarray;
    const answer = { status, body: { detail } };
    const file = new File([data], "a.png", { type: "image/png" });
    expect(await post("/api/extractor/rotate", [["image", file]])).toEqual(answer);
    expect(await post("/api/extractor/preview-wb", [["image", file]])).toEqual(answer);
    expect(await post("/api/system/image-preview", [["file", file]])).toEqual(answer);
    expect(await post("/api/system/image-preview", [["file", new File([data], "a.heic")]])).toEqual(answer);
    expect(await post("/api/system/preview-resources", [["file", file], ["context", "colorchecker"]])).toEqual(answer);
    const path = await writeFile(data, ".png");
    const id = await fileRegistry.registerPath("s", path, "a.png", { isPublic: false, purpose: COLORCHECKER_SOURCE_PURPOSE });
    expect(await post("/api/system/preview-artifacts", [["resource_id", id], ["context", "colorchecker"]])).toEqual(answer);
    const corners = JSON.stringify([[0, 0], [9, 0], [9, 9], [0, 9]]);
    for (const route of ["warp-preview", "detect-chart", "calibrate"]) {
      expect(await post(`/api/extractor/colorchecker-${route}`,
        [["colorchecker_source_file_id", id], ["corner_points", corners]]), route).toEqual(answer);
    }
    await fileRegistry.clearAll();
    expect(await listFilePaths()).toEqual([]);
  });
});

test("an unavailable ColorChecker is 503", async () => {
  vi.spyOn(colorCheckerPorts, "decodeColorcheckerFile").mockImplementation(() => {
    throw new adapter.ColorCheckerUnavailableError("x");
  });
  const file = new File([new Uint8Array(1)], "a.png", { type: "image/png" });
  expect(await post("/api/system/preview-resources", [["file", file], ["context", "colorchecker"]])).toEqual({
    status: 503,
    body: { detail: {
      code: "colorchecker_unavailable", recoverable: true,
      message: "ColorChecker preview service is unavailable. Check the server ColorChecker dependencies and try again.",
    } },
  });
  hook.unavailable = true;
  const id = await fileRegistry.registerPath("s", await writeFile(new Uint8Array(1), ".png"), "a.png",
    { isPublic: false, purpose: COLORCHECKER_SOURCE_PURPOSE });
  const corners = JSON.stringify([[0, 0], [9, 0], [9, 9], [0, 9]]);
  for (const route of ["warp-preview", "detect-chart", "calibrate"]) {
    expect(await post(`/api/extractor/colorchecker-${route}`,
      [["colorchecker_source_file_id", id], ["corner_points", corners]]), route).toEqual({
      status: 503,
      body: { detail: {
        code: "colorchecker_unavailable", recoverable: true,
        message: "ColorChecker processing service is unavailable. Check the server ColorChecker dependencies and try again.",
      } },
    });
  }
  await fileRegistry.clearAll();
  expect(await listFilePaths()).toEqual([]);
});

test("trim=true keeps the same part of the machine images as Pillow", async () => {
  const root = new URL("../../upstream/machine_registry/", import.meta.url);
  const entries = Object.entries(reference.trim);
  // Every image that stays as it is, and a tenth of the others.
  const checked = entries.filter(([, box], i) => box === null || i % 10 === 0);
  expect(checked.length).toBeGreaterThan(25);
  for (const [name, box] of checked) {
    const image = (await openImageAsync(new Uint8Array(readFileSync(new URL(name, root))))).convert("RGBA");
    const { data, width, height } = image.toUint8Array();
    const bounds = alphaBounds(new Uint8ClampedArray(data), width, height);
    const whole = bounds === null || (bounds[2] - bounds[0] === width && bounds[3] - bounds[1] === height);
    expect(whole ? null : bounds, name).toEqual(box);
  }
});
