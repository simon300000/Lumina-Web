// SPDX-License-Identifier: AGPL-3.0-only
// ensure_png_tempfile() with RAW files, against upstream (raw_upload.json, committed in 523bdbb4 before this
// was written). Everything must be equal, except that upstream leaves the uploaded file behind after the
// TypeError of monochrome images, and the Web version removes it.
// The camera files are not in Git: run `node tools/fetch-raw-samples.mjs` first.
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { workerPool } from "../../src/api/dependencies";
import { ensurePngTempfile } from "../../src/api/file_bridge";
import { BrokenProcessPool } from "../../src/engine/compute_client";
import { HTTPException } from "../../src/engine/http";
import { readFileBytes } from "../../src/engine/storage";
import { initImageCodec, openImage } from "../../src/lib/pillow_open";
import { describeArray, exists, FIXTURES, LOCAL, readBytes, readJson } from "./helpers";

const reference = readJson("raw_upload.json");

beforeAll(async () => {
  workerPool.start(); // as in api/app.ts
  await initImageCodec();
});
afterAll(() => vi.restoreAllMocks());

async function upload(name: string, bytes: Uint8Array<ArrayBuffer>) {
  try {
    const path = await ensurePngTempfile(new File([bytes], name));
    expect(path.endsWith(".png")).toBe(true);
    const image = openImage(await readFileBytes(path));
    const array = image.toUint8Array();
    return {
      format: image.format, mode: image.mode, size: image.size, info: [...image.info.keys()].sort(),
      sha256: describeArray(array.data, [array.height, array.width, array.channels]).sha256,
    };
  } catch (error) {
    if (error instanceof HTTPException) return { status: error.status_code, detail: error.detail };
    return { error: (error as Error).name, message: (error as Error).message };
  }
}

function expected({ left: _left, ...result }: Record<string, unknown>) {
  return result;
}

test("the references are complete", () => {
  expect(Object.keys(reference.generated)).toHaveLength(88);
  expect(Object.keys(reference.names)).toHaveLength(7);
  expect(Object.keys(reference.samples)).toHaveLength(28);
});

describe("generated files", () => {
  test.each(Object.keys(reference.generated))("%s", async (name) => {
    const bytes = readBytes(new URL(name, FIXTURES));
    expect(await upload(name.slice("raw/".length), bytes)).toEqual(expected(reference.generated[name]));
  });
});

describe("file names", () => {
  test.each(Object.keys(reference.names))("%s", async (name) => {
    const bytes = readBytes(new URL("raw/bayer_rggb.dng", FIXTURES));
    expect(await upload(name, bytes)).toEqual(expected(reference.names[name]));
  });
});

describe("camera files", () => {
  for (const name of Object.keys(reference.samples)) {
    const file = new URL(`raw/${name}`, LOCAL);
    test.skipIf(!exists(file))(name, async () => {
      expect(await upload(name, readBytes(file))).toEqual(expected(reference.samples[name]));
    }, 120_000);
  }
});

describe("errors that say nothing about the file", () => {
  const file = () => new File([readBytes(new URL("raw/bayer_rggb.dng", FIXTURES))], "photo.dng");

  test.each([
    ["a crashed Worker", new BrokenProcessPool()],
    ["a decoder that cannot be downloaded", new TypeError("Failed to fetch dynamically imported module")],
  ])("%s is not reported as a damaged RAW file", async (_name, failure) => {
    const submit = vi.spyOn(workerPool, "submit").mockRejectedValueOnce(failure);
    await expect(ensurePngTempfile(file())).rejects.toBe(failure);
    expect(submit).toHaveBeenCalledOnce();
    submit.mockRestore();
  });

  test("a pool that is not running is not reported as a damaged RAW file", async () => {
    workerPool.shutdown();
    try {
      await expect(ensurePngTempfile(file())).rejects.toThrow("WorkerPool not started");
    } finally {
      workerPool.start();
    }
  });

  test("an aborted request does not start the conversion", async () => {
    await expect(ensurePngTempfile(file(), { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: "TaskCancelled",
    });
  });
});
