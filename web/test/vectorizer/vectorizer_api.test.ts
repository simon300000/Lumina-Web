// SPDX-License-Identifier: AGPL-3.0-only
// The /api/vectorize routes and the worker, compared with the original router and worker.
// References: tools/oracle/gen_vectorizer_api.py and gen_vectorizer_files.py. Required:
// * Routes: the status, response body and parameters that reach the worker are equal.
// * Options: the native library gets the same options for old and new parameters.
// * Files: the size, the mode and method, and any error are equal; the picture is within LIMITS (metrics.ts).

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../../src/api/app";
import { workerPool } from "../../src/api/dependencies";
import { VectorizeParams, VectorizeRequest } from "../../src/api/schemas/vectorizer";
import { UnsupportedVectorizerOptions, buildVectorizerOptions } from "../../src/api/workers/vectorizer_compat";
import { type VectorizeWorkerResult, workerVectorize } from "../../src/api/workers/vectorizer_workers";
import {
  KeyError, MemoryError, OSError, PySyntaxError, PyTypeError, RuntimeError, UnidentifiedImageError, ValueError, ZlibError,
} from "../../src/engine/errors";
import type { HttpResponse } from "../../src/engine/http";
import { fileExists, readFileBytes, writeFile } from "../../src/engine/storage";
import { excludeNone } from "../../src/engine/schema";
import { LIMITS, compare, initRenderer } from "./metrics";

const root = new URL("../../../tests/fixtures/vectorizer-files/", import.meta.url);
const read = (name: string) => new Uint8Array(readFileSync(new URL(name, root)));
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

interface ApiResult { status: number; body: unknown; worker_params: unknown }
const api = JSON.parse(text(read("api.json"))) as {
  defaults: unknown;
  cases: (ApiResult & { params: string | null; filename: string; content_type: string })[];
  worker_errors: (ApiResult & { error: string; message: string; errno: number | null })[];
  results: { result: Omit<VectorizeWorkerResult, "svg_path">; status: number; body: object }[];
  configs: (
    { params: Partial<VectorizeRequest>; options?: object; warnings?: string[]; error?: string; message?: string; response?: ApiResult }
  )[];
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

/** The answer of the whole app: create_app() of the original replaces the text of each 500 answer. */
const answer = ({ status, body }: { status: number; body: unknown }) => [status, status === 500 ? FAILED : body];

describe("routes", () => {
  test("defaults", async () => {
    expect(json(await request("GET", "/api/vectorize/defaults"))).toEqual(api.defaults);
  });

  test("validation, file types and worker parameters", async () => {
    for (const { params, filename, content_type, status, body, worker_params } of api.cases) {
      const submit = vi.spyOn(workerPool, "submit").mockRejectedValue(new RuntimeError("not run"));
      const response = await post(params, new File(["x"], filename, { type: content_type }));
      const label = JSON.stringify({ params, filename, content_type });
      expect([response.status, json(response)], label).toEqual(answer({ status, body }));
      const payload = submit.mock.calls[0]?.[1] as { image_path: string; params: unknown } | undefined;
      expect(payload?.params ?? null, label).toEqual(worker_params);
      if (payload) expect(await fileExists(payload.image_path), label).toBe(false);
      submit.mockRestore();
    }
  });

  test("worker errors, and which of them mean that the image cannot be read", async () => {
    const classes = {
      ValueError, TypeError: PyTypeError, KeyError, OSError, RuntimeError, UnidentifiedImageError,
      SyntaxError: PySyntaxError, error: ZlibError,
    };
    const statuses = new Set<number>();
    for (const item of api.worker_errors) {
      const error = item.errno !== null
        ? new OSError(item.errno, "image file is truncated")
        : item.error === "KeyError" ? new KeyError("k") : new classes[item.error as "OSError"](item.message);
      expect(error.message).toBe(item.message);
      vi.spyOn(workerPool, "submit").mockRejectedValue(error);
      const response = await post("{}", new File(["x"], "a.png"));
      expect([response.status, json(response)], `${item.error}: ${item.message}`).toEqual(answer(item));
      statuses.add(response.status);
    }
    expect([...statuses]).toEqual([500, 422]);
  });

  test("results: metadata is optional, and empty fields are left out", async () => {
    for (const { result, ...expected } of api.results) {
      const svg_path = await writeFile("<svg/>", ".svg");
      vi.spyOn(workerPool, "submit").mockResolvedValue({ svg_path, ...result });
      const response = await post("{}", new File(["x"], "a.png"));
      const { svg_url, ...body } = json(response) as { svg_url?: string };
      expect([response.status, body]).toEqual(answer(expected));
      expect(await fileExists(svg_path)).toBe(response.status === 200);
      if (response.status === 200) expect(svg_url).toMatch(/^\/api\/files\//);
    }
  });

  test("old options that version 0.3 does not have are a 422 with their names", async () => {
    const { params, response: expected } = api.configs.find(({ error }) => error)!;
    const response = await post(JSON.stringify(params), new File([read("files/rgb.png").slice()], "a.png"));
    expect([response.status, json(response)]).toEqual([422, expected!.body]);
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
    const body = json(response) as { svg_url: string; num_shapes: number; num_colors: number };
    expect(body).toMatchObject({
      status: "ok", width: 180, height: 140, num_colors: 4, message: `Vectorized: ${body.num_shapes} shapes, 4 colors`,
      metadata: { resolved_mode: "flat_graphic", resolved_method: "abutting", warnings: [] },
    });
    const download = await request("GET", body.svg_url);
    expect(download.status).toBe(200);
    const svg = await new Response(download.body).text();
    expect(svg).toContain('<svg data-lumina-origin="image-vectorizer" xmlns=');
  }, 30_000);

  test("an image that cannot be decoded is a 422", async () => {
    for (const name of ["rgb_damaged.png", "truncated.webp", "garbage.png"]) {
      const response = await post("{}", new File([read(`files/${name}`).slice()], name));
      expect([response.status, json(response)]).toMatchObject([422, { detail: { code: "vectorizer_image_decode_failed" } }]);
    }
  });

  // Upstream e31d78c8 answers 507 to MemoryError (it was "Internal server error" in ec3df716).
  test.each([
    [new MemoryError("std::bad_alloc"), 507, OUT_OF_MEMORY],
    [new RuntimeError("unreachable"), 500, FAILED],
  ])("%s of the module goes through the route", async (error, status, body) => {
    vi.spyOn(workerPool, "submit").mockRejectedValue(error);
    for (const headers of [new Headers(), new Headers({ "X-Lumina-Async": "1" })]) {
      const response = await post("{}", new File(["x"], "a.png"), headers);
      expect([response.status, json(response)]).toEqual([status, body]);
    }
  });
});

test("the native options of old and new parameters", () => {
  for (const { params, options, warnings, error, message } of api.configs) {
    const build = () => buildVectorizerOptions(excludeNone(VectorizeRequest.create(params)));
    if (error) {
      expect(build).toThrow(UnsupportedVectorizerOptions);
      expect(build).toThrow(message);
    } else {
      expect(build(), JSON.stringify(params)).toEqual({ options, warnings });
    }
  }
});

test("compute_quality, which this build does not have, does not stop the task", async () => {
  const image_path = await writeFile(read("files/rgb.png"), ".png");
  const { metadata } = await workerVectorize({ image_path, params: { compute_quality: true } }, { threads: 1 });
  expect(metadata!.warnings).toEqual(["compute_quality is not available in the web version."]);
});

type FileResult = Omit<VectorizeWorkerResult, "svg_path"> & {
  svg: string; input_removed: boolean; error?: string; message?: string;
};
const files = JSON.parse(text(gunzipSync(read("expected.json.gz")))) as Record<string, FileResult>;

describe("files", () => {
  test.each(Object.keys(files))("%s", async (name) => {
    const expected = files[name];
    const path = await writeFile(read(`files/${name}`), name.slice(name.lastIndexOf(".")));
    const params = VectorizeParams.create({ num_colors: 5 });
    const run = workerVectorize({ image_path: path, params }, { threads: 2 });
    if (expected.error) {
      await expect(run).rejects.toMatchObject({ name: expected.error, message: expected.message });
    } else {
      const { svg_path, ...actual } = await run;
      const { width, height, metadata } = expected;
      expect(actual).toMatchObject({
        width, height,
        metadata: { resolved_mode: metadata!.resolved_mode, resolved_method: metadata!.resolved_method, warnings: [] },
      });
      expect(Object.keys(actual.metadata!).sort()).toEqual([...Object.keys(metadata!), "elapsed_ms"].sort());
      const difference = compare(expected.svg, text(await readFileBytes(svg_path)), width, height);
      for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
        expect(difference[key], key).toBeLessThanOrEqual(LIMITS[key]);
      }
    }
    expect(await fileExists(path)).toBe(!expected.input_removed);
  }, 30_000);
});

// SHA-256 of our own default output. Node checks it here, and tests/e2e/vectorizer.spec.ts checks it in each
// browser. After an intended change, rewrite the file with VECTORIZER_UPDATE=1.
const BROWSER_FILES = ["rgba.png", "wide_gamut.jpg", "cmyk_profile.jpg", "rgb.webp", "rgb.bmp", "orientation.jpg"];

test("the default output has the recorded bytes", async () => {
  const hashes: Record<string, string> = {};
  for (const name of BROWSER_FILES) {
    const image_path = await writeFile(read(`files/${name}`), ".img");
    const { svg_path } = await workerVectorize({ image_path, params: VectorizeParams.create({}) }, { threads: 2 });
    hashes[name] = createHash("sha256").update(await readFileBytes(svg_path)).digest("hex");
  }
  if (process.env.VECTORIZER_UPDATE) {
    writeFileSync(new URL("web-output.json", root), JSON.stringify(hashes, null, 1) + "\n");
  }
  expect(hashes).toEqual(JSON.parse(text(read("web-output.json"))));
}, 60_000);
