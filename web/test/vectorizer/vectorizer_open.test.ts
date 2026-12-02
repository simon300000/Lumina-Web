// SPDX-License-Identifier: AGPL-3.0-only
// How the vectorizer worker opens TIFF and WebP files, and which errors it handles
// (_transcode_for_native_loader in upstream/api/workers/vectorizer_workers.py).
//
// The original opens these files by path, so Pillow first uses the plugin for the file extension, and its worker
// process has no HEIF plugin. The worker passes the extension of the temporary file and `heif: false` to
// openImageAsync(). plugin_order.test.ts checks the recorded order itself. Only small generated files were
// opened, each in a new child process. Windows and Linux, where a child runs several tasks, were not checked.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fileExtension, uploadToTempfile } from "../../src/api/file_bridge";
import { transcodeForNativeLoader } from "../../src/api/workers/vectorizer_workers";
import {
  DecompressionBombError, MemoryError, OSError, PySyntaxError, RuntimeError, UnidentifiedImageError, ValueError,
} from "../../src/engine/errors";
import { initImageCodec, openImageAsync } from "../../src/lib/pillow_open";
import { tiffPlugin } from "../../src/lib/pillow_tiff";

interface Plugins { plugins: string[]; pillow_heif: boolean }
interface Opened {
  content: string;
  opened_by: string;
  plugins_at_start: Plugins;
  plugins_with_worker_module: Plugins;
  plugins_after: string[];
}
const { inputs, files } = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/vectorizer-open/open-order.json", import.meta.url), "utf8",
)) as { inputs: Record<string, string>; files: Record<string, Opened> };
const input = (kind: string) => new Uint8Array(Buffer.from(inputs[kind], "base64"));

afterEach(() => {
  vi.restoreAllMocks();
  delete tiffPlugin.ready;
  delete tiffPlugin.prepare;
});

describe("files", () => {
  test("the original worker starts without plugins and without HEIF, and uses the extension first", () => {
    expect(Object.keys(files)).toHaveLength(30);
    for (const [name, file] of Object.entries(files)) {
      expect(file.plugins_at_start, name).toEqual({ plugins: [], pillow_heif: false });
      expect(file.plugins_with_worker_module, name).toEqual({ plugins: [], pillow_heif: false });
      expect(file.plugins_after, name).not.toContain("HEIF");
    }
    expect(files["tiff.tif"].plugins_after).toEqual(["TIFF"]);
    expect(files["webp.webp"].plugins_after).toEqual(["WEBP"]);
    expect(files["tiff.png"].plugins_after[0]).toBe("PNG");
  });

  test.each(Object.entries(files))("%s", async (name, { content, opened_by }) => {
    const png = await transcodeForNativeLoader(input(content), fileExtension(name));
    if (opened_by === "not opened") {
      expect(png).toBeNull();
      return;
    }
    await initImageCodec();
    expect(opened_by.split(" ")[1]).toBe((await openImageAsync(input(content), { extension: fileExtension(name), heif: false })).format);
    const image = await openImageAsync(png!);
    expect([image.format, image.width, image.height]).toEqual(["PNG", 5, 4]);
  });
});

test("the temporary file keeps the suffix of the upload, which the worker passes on", async () => {
  // os.path.splitext(filename)[1] or ".tmp", with the case of the upload
  for (const [name, suffix] of [["a.TIF", ".TIF"], ["photo.webp", ".webp"], [".tif", ".tmp"], ["x", ".tmp"]]) {
    const path = await uploadToTempfile(new File(["x"], name));
    expect(fileExtension(path), name).toBe(suffix);
  }
});

describe("errors", () => {
  const fallback = [new DecompressionBombError("bomb"), new OSError("broken"), new UnidentifiedImageError("unknown")];
  const thrown = [
    new MemoryError("memory"), new RuntimeError("runtime"), new ValueError("value"), new TypeError("a bug"),
  ];

  test.each(fallback)("opening: %s uses the original file", async (error) => {
    vi.spyOn(tiffPlugin, "open").mockImplementation(() => { throw error; });
    expect(await transcodeForNativeLoader(input("TIFF"), ".tif")).toBeNull();
  });

  test("opening: a SyntaxError means another format, so this is an unidentified image", async () => {
    vi.spyOn(tiffPlugin, "open").mockImplementation(() => { throw new PySyntaxError("not a TIFF file"); });
    expect(await transcodeForNativeLoader(input("TIFF"), ".tif")).toBeNull();
  });

  test.each(thrown)("opening: %s is not handled", async (error) => {
    vi.spyOn(tiffPlugin, "open").mockImplementation(() => { throw error; });
    await expect(transcodeForNativeLoader(input("TIFF"), ".tif")).rejects.toBe(error);
  });

  async function failingLoad(error: Error) {
    await initImageCodec();
    const image = await openImageAsync(input("TIFF"));
    vi.spyOn(image, "load").mockImplementation(() => { throw error; });
    vi.spyOn(tiffPlugin, "open").mockReturnValue(image);
    return transcodeForNativeLoader(input("TIFF"), ".tif");
  }

  test.each(fallback)("decoding: %s uses the original file", async (error) => {
    expect(await failingLoad(error)).toBeNull();
  });

  test.each([...thrown, new PySyntaxError("syntax")])("decoding: %s is not handled", async (error) => {
    await expect(failingLoad(error)).rejects.toBe(error);
  });

  test("errors after decoding are not handled", async () => {
    await initImageCodec();
    const image = await openImageAsync(input("TIFF"));
    image.load();
    vi.spyOn(image, "load").mockReturnValue(undefined as never);
    vi.spyOn(image, "mode", "get").mockReturnValue("CMYK");
    const error = new OSError("conversion");
    vi.spyOn(image, "convert").mockImplementation(() => { throw error; });
    vi.spyOn(tiffPlugin, "open").mockReturnValue(image);
    await expect(transcodeForNativeLoader(input("TIFF"), ".tif")).rejects.toBe(error);
  });

  test("a module that cannot be loaded is not a broken image", async () => {
    const error = new TypeError("Failed to fetch dynamically imported module");
    tiffPlugin.ready = () => false;
    tiffPlugin.prepare = () => Promise.reject(error);
    await expect(transcodeForNativeLoader(input("TIFF"), ".tif")).rejects.toBe(error);
  });
});
