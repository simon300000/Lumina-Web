// SPDX-License-Identifier: AGPL-3.0-only
// The /api/vectorize routes and the worker, compared with the original router and worker.
// References: tools/oracle/gen_vectorizer_api.py and gen_vectorizer_files.py. Required:
// * Routes: the status, response body and parameters that reach the worker are equal.
// * Files: the size, the resolved colors and any error are equal; the SVG is within LIMITS (metrics.ts)
//   and, as in vectorizer.test.ts, identical.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../../src/api/app";
import { workerPool } from "../../src/api/dependencies";
import { VectorizeParams } from "../../src/api/schemas/vectorizer";
import { vectorizeFile, workerVectorize } from "../../src/api/workers/vectorizer_workers";
import { KeyError, MemoryError, OSError, PyTypeError, RuntimeError, ValueError } from "../../src/engine/errors";
import type { HttpResponse } from "../../src/engine/http";
import { fileExists, readFileBytes, writeFile } from "../../src/engine/storage";
import { VectorizerJob } from "../../src/wasm/vectorizer";
import { DEFAULTS } from "./helpers";
import { type Difference, LIMITS, type VectorizerOutput, compare, initRenderer } from "./metrics";
import { currentErrors } from "../support/old_errors";

const root = new URL("../../../tests/fixtures/vectorizer-files/", import.meta.url);
const read = (name: string) => new Uint8Array(readFileSync(new URL(name, root)));
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

interface ApiResult { status: number; body: unknown; worker_params: unknown }
const api = currentErrors(JSON.parse(text(read("api.json"))), { stage: "vectorizer" }) as {
  defaults: unknown;
  cases: (ApiResult & { params: string | null; filename: string; content_type: string })[];
  worker_errors: Record<string, ApiResult>;
};

async function request(
  method: string, path: string, entries?: [string, string | File][], headers = new Headers(),
): Promise<HttpResponse> {
  return handleRequest({
    method, path, query: new URLSearchParams(), headers,
    body: entries ? { kind: "form", entries } : null, signal: new AbortController().signal,
  });
}

function post(params: string | null, file: File, headers?: Headers): Promise<HttpResponse> {
  return request(
    "POST", "/api/vectorize", [["image", file], ...(params === null ? [] : [["params", params] as [string, string]])], headers,
  );
}

const json = (response: HttpResponse) => JSON.parse(response.body as string) as unknown;

beforeAll(async () => {
  startApp();
  await initRenderer();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const FAILED = {
  detail: {
    code: "internal_processing_error", message: "Processing failed. Use the request ID to locate the error.",
    recoverable: false, stage: "vectorizer",
  },
};
const OUT_OF_MEMORY = {
  detail: {
    code: "processing_out_of_memory", recoverable: true, stage: "vectorizer",
    message: "Reduce the target size or pixel density, or close other programs and retry.",
  },
};

describe("routes", () => {
  test("defaults", async () => {
    expect(json(await request("GET", "/api/vectorize/defaults"))).toEqual(api.defaults);
    expect(api.defaults).toEqual({ defaults: DEFAULTS });
  });

  test("validation, file types and worker parameters", async () => {
    for (const { params, filename, content_type, status, body, worker_params } of api.cases) {
      const submit = vi.spyOn(workerPool, "submit").mockRejectedValue(new RuntimeError("not run"));
      const response = await post(params, new File(["x"], filename, { type: content_type }));
      const label = JSON.stringify({ params, filename, content_type });
      expect(json(response), label).toEqual(body);
      expect(response.status, label).toBe(status);
      const payload = submit.mock.calls[0]?.[1] as { image_path: string; params: unknown } | undefined;
      expect(payload?.params ?? null, label).toEqual(worker_params);
      if (payload) expect(await fileExists(payload.image_path), label).toBe(false);
      submit.mockRestore();
    }
  });

  test("worker errors", async () => {
    for (const error of [new ValueError("v"), new PyTypeError("t"), new KeyError("k"), new OSError("o"), new RuntimeError("r")]) {
      vi.spyOn(workerPool, "submit").mockRejectedValue(error);
      const response = await post("{}", new File(["x"], "a.png"));
      expect([response.status, json(response)]).toEqual([api.worker_errors[error.name].status, api.worker_errors[error.name].body]);
    }
  });

  test("a JavaScript TypeError has the answer of an unexpected error", async () => {
    vi.spyOn(workerPool, "submit").mockRejectedValue(new TypeError("bug"));
    const response = await post("{}", new File(["x"], "a.png"));
    expect([response.status, json(response)]).toEqual([500, FAILED]);
  });

  test("a picture becomes a downloadable SVG", async () => {
    const file = new File([read("files/rgb.png").slice()], "rgb.png", { type: "image/png" });
    const response = await post('{"num_colors": 5}', file);
    expect(response.status).toBe(200);
    const body = json(response) as VectorizerOutput & { svg_url: string; message: string; status: string };
    expect(body).toMatchObject({
      status: "ok", width: 180, height: 140, num_colors: 5, message: `Vectorized: ${body.num_shapes} shapes, 5 colors`,
    });
    const download = await request("GET", body.svg_url);
    expect(download.status).toBe(200);
    const svg = await new Response(download.body).text();
    expect(svg).toContain('<svg data-lumina-origin="image-vectorizer" xmlns=');
    expect(svg).toContain('stroke-width="0.5" stroke-linejoin="round" paint-order="stroke fill"');
  }, 30_000);

  test("running out of memory has the same response as on the desktop", async () => {
    const params = VectorizeParams.create({});
    const error = await vectorizeFile(read("files/rgb.png"), params, 1000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuntimeError);
    vi.spyOn(workerPool, "submit").mockRejectedValue(error);
    const response = await post("{}", new File(["x"], "a.png"));
    expect([response.status, json(response)]).toEqual([500, FAILED]);
  });

  // Upstream e31d78c8 answers 507 to MemoryError (it was "Internal server error" in ec3df716). Real failed allocations in C++ are
  // tested in vectorizer.test.ts.
  test.each([
    [new MemoryError("std::bad_alloc"), MemoryError, 507, OUT_OF_MEMORY],
    [new RuntimeError("cv::Mat"), RuntimeError, 500, FAILED],
    [new WebAssembly.RuntimeError("unreachable"), RuntimeError, 500, FAILED],
    [new RangeError("Array buffer allocation failed"), RuntimeError, 500, FAILED],
  ])("%s in the module goes through the worker and the route", async (thrown, type, status, body) => {
    vi.spyOn(VectorizerJob.prototype, "run").mockImplementation(() => { throw thrown; });
    const dispose = vi.spyOn(VectorizerJob.prototype, "dispose");
    const error = await vectorizeFile(read("files/rgb.png"), VectorizeParams.create({})).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(type);
    expect((error as Error).message).toBe(thrown.message);
    expect(dispose).toHaveBeenCalledTimes(1);

    vi.spyOn(workerPool, "submit").mockRejectedValue(error);
    for (const headers of [new Headers(), new Headers({ "X-Lumina-Async": "1" })]) {
      const response = await post("{}", new File(["x"], "a.png"), headers);
      expect([response.status, json(response)]).toEqual([status, body]);
    }
  });
});

type FileResult = Omit<VectorizerOutput, "svg"> & { svg: string; input_removed: boolean; error?: string; message?: string };
const files = JSON.parse(text(gunzipSync(read("expected.json.gz")))) as Record<string, FileResult>;

describe("files", () => {
  test.each(Object.keys(files))("%s", async (name) => {
    const expected = files[name];
    const path = await writeFile(read(`files/${name}`), ".img");
    const params = VectorizeParams.create({ num_colors: 5, svg_enable_stroke: false });
    const run = workerVectorize({ image_path: path, params });
    if (expected.error) {
      await expect(run).rejects.toMatchObject({ name: expected.error, message: expected.message });
    } else {
      const { svg_path, ...rest } = await run;
      const actual = { ...rest, svg: text(await readFileBytes(svg_path)) };
      expect([actual.width, actual.height, actual.num_colors]).toEqual([expected.width, expected.height, expected.num_colors]);
      const difference = compare(expected, actual);
      const failures = (Object.keys(LIMITS) as (keyof Difference)[])
        .filter((key) => difference[key] > LIMITS[key](expected))
        .map((key) => `${key}: ${difference[key]}`);
      expect(failures).toEqual([]);
      expect(actual.svg === expected.svg, "the SVG is identical to the desktop worker").toBe(true);
      expect(actual.palette).toEqual(expected.palette);
    }
    expect(await fileExists(path)).toBe(!expected.input_removed);
  }, 30_000);
});

// SHA-256 of our own default output. Node checks it here, and tests/e2e/vectorizer.spec.ts checks it in each
// browser. After an intended change, rewrite the file with VECTORIZER_UPDATE=1.
const BROWSER_FILES = ["rgba.png", "wide_gamut.jpg", "cmyk_profile.jpg", "rgb.webp", "rgb.bmp"];

test("the default output has the recorded bytes", async () => {
  const hashes: Record<string, string> = {};
  for (const name of BROWSER_FILES) {
    const image_path = await writeFile(read(`files/${name}`), ".img");
    const { svg_path } = await workerVectorize({ image_path, params: VectorizeParams.create({}) });
    hashes[name] = createHash("sha256").update(await readFileBytes(svg_path)).digest("hex");
  }
  if (process.env.VECTORIZER_UPDATE) {
    writeFileSync(new URL("web-output.json", root), JSON.stringify(hashes, null, 1) + "\n");
  }
  expect(hashes).toEqual(JSON.parse(text(read("web-output.json"))));
}, 60_000);
