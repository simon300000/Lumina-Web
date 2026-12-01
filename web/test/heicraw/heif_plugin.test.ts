// SPDX-License-Identifier: AGPL-3.0-only
// HEIF through the shared Image.open(), as in upstream processes that register it and open from bytes. The
// references are heif.json (f3cda2d5) and heif_open.json (1b7487ca), each committed before the code it
// checks. Everything must be equal, also the lossy pixels, for which rules.json allows a difference. Only
// this test file registers the plugin; see heif_not_registered.test.ts. Files that upstream opens by path,
// and uploads, are not tested here.
import { beforeAll, describe, expect, test, vi } from "vitest";
import { DecompressionBombError, MemoryError, PySyntaxError } from "../../src/engine/errors";
import { heifPlugin } from "../../src/lib/pillow_heif";
import { initImageCodec, openImage, openImageAsync, registerImagePlugin } from "../../src/lib/pillow_open";
import * as heifModule from "../../src/wasm/heif";
import { describeArray, FIXTURES, readBytes, readJson } from "./helpers";

const reference = readJson("heif_upload.json");
const rgb = () => readBytes(new URL("heif/rgb.heic", FIXTURES));

beforeAll(async () => {
  await initImageCodec();
  registerImagePlugin(heifPlugin);
});

// This must run before any other test loads libheif.
describe("loading libheif", () => {
  test("is only needed for files that the plugin accepts, and reports its own errors", async () => {
    const load = vi.spyOn(heifPlugin, "prepare");
    expect(heifPlugin.ready!(rgb())).toBe(false);

    // Another format does not load it.
    const png = Uint8Array.from(reference.png_content.bytes);
    expect((await openImageAsync(png)).format).toBe("PNG");
    expect(load).not.toHaveBeenCalled();

    // The synchronous function neither loads it nor says that the file is unknown.
    expect(() => openImage(rgb())).toThrow("The modules of the HEIF plugin are not loaded");

    // A failed download is neither converted nor remembered, and no other plugin is tried.
    const failure = new TypeError("Failed to fetch dynamically imported module");
    load.mockRejectedValueOnce(failure);
    await expect(openImageAsync(rgb())).rejects.toBe(failure);
    expect(heifPlugin.ready!(rgb())).toBe(false);

    // Files that are opened at the same time.
    const images = await Promise.all([openImageAsync(rgb()), openImageAsync(rgb()), openImageAsync(rgb())]);
    expect(images.map((image) => image.format)).toEqual(["HEIF", "HEIF", "HEIF"]);
    expect(heifPlugin.ready!(rgb())).toBe(true);
    expect(openImage(rgb()).format).toBe("HEIF");
    load.mockRestore();
  });
});

describe("Image.open()", () => {
  const files = { ...readJson("heif.json").cases };
  const PATH = /^(cannot identify image file <_io.BytesIO object).*$/;

  test.each(Object.keys(files))("%s", async (name) => {
    const bytes = readBytes(new URL(`heif/${name}`, FIXTURES));
    const { open, load } = files[name].memory;
    if (open.error) {
      const error = await openImageAsync(bytes).then(() => null, (e: Error) => e);
      expect({ error: error?.name, message: error?.message.replace(PATH, "$1") }).toEqual(open);
      return;
    }
    const image = await openImageAsync(bytes);
    expect({
      format: image.format, mode: image.mode, size: image.size, n_frames: image.nFrames, tag: image.getOrientation(),
    }).toEqual({
      format: open.format, mode: open.mode, size: open.size, n_frames: open.n_frames,
      tag: open.orientation_tag ?? undefined,
    });
    if (load.error) {
      for (let i = 0; i < 2; i++) {
        expect(() => image.load()).toThrow(expect.objectContaining({ name: load.error, message: load.message }));
      }
      return;
    }
    const { data } = image.load();
    expect({ mode: image.mode, size: image.size }).toEqual({ mode: load.mode, size: load.size });
    expect(describeArray(data as Uint8Array, load.shape)).toEqual(
      { shape: load.shape, dtype: load.dtype, sha256: load.sha256 },
    );
  });

  test.each(Object.entries(readJson("heif_open.json").cases as Record<string, { pillow: { error?: string } }>))(
    "open check: %s", async (name, { pillow }) => {
      const result = openImageAsync(readBytes(new URL(`heif_open/${name}`, FIXTURES)));
      if (pillow.error) await expect(result).rejects.toMatchObject({ name: pillow.error });
      else expect((await result).format).toBe("HEIF");
    },
  );
});

describe("errors of HeifFile()", () => {
  test("a lack of memory is not a file of another format", async () => {
    const spy = vi.spyOn(heifModule.HeifFile.prototype as unknown as { use(): never }, "use")
      .mockImplementationOnce(() => { throw new MemoryError(""); });
    await expect(openImageAsync(rgb())).rejects.toBeInstanceOf(MemoryError);
    spy.mockRestore();
  });

  test("its ValueError becomes SyntaxError, with the same text", () => {
    const bytes = readBytes(new URL("heif_open/bad_aux_no_decoder.heic", FIXTURES));
    expect(() => heifPlugin.open(bytes)).toThrow(PySyntaxError);
    expect(() => heifPlugin.open(bytes)).toThrow("Invalid input: No 'hvcC' box");
  });

  test("the size limit is not converted", async () => {
    const bytes = readBytes(new URL("heif/bad_claims_30000x30000.heic", FIXTURES));
    await expect(openImageAsync(bytes)).rejects.toBeInstanceOf(DecompressionBombError);
  });
});
