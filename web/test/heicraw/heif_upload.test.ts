// SPDX-License-Identifier: AGPL-3.0-only
// HEIF through the shared Image.open(), and ensure_png_tempfile() with HEIC files, against upstream. The
// references are heif.json (f3cda2d5), heif_open.json (1b7487ca) and heif_upload.json (7702e082), each
// committed before the code it checks. Everything must be equal, except lossy pixels (rules.json; they are
// equal too) and the files that upstream leaves behind after an error that it does not catch.
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { workerPool } from "../../src/api/dependencies";
import { ensurePngTempfile } from "../../src/api/file_bridge";
import { BrokenProcessPool } from "../../src/engine/compute_client";
import { DecompressionBombError, MemoryError, PySyntaxError } from "../../src/engine/errors";
import { HTTPException } from "../../src/engine/http";
import { readFileBytes } from "../../src/engine/storage";
import { heifPlugin, registerHeifOpener } from "../../src/lib/pillow_heif";
import { initImageCodec, openImage, openImageAsync } from "../../src/lib/pillow_open";
import * as heifModule from "../../src/wasm/heif";
import { describeArray, FIXTURES, readBytes, readJson } from "./helpers";

const reference = readJson("heif_upload.json");
const rgb = () => readBytes(new URL("heif/rgb.heic", FIXTURES));

beforeAll(async () => {
  workerPool.start(); // as in api/app.ts
  await initImageCodec();
  registerHeifOpener();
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

async function upload(name: string, bytes: Uint8Array<ArrayBuffer>) {
  try {
    const path = await ensurePngTempfile(new File([bytes], name));
    const image = openImage(await readFileBytes(path));
    image.load();
    const array = image.toUint8Array();
    const info = [...image.info].map(([key, value]) => [key, value instanceof Uint8Array
      ? { bytes: value.length, sha256: createHash("sha256").update(value).digest("hex") } : value]);
    return {
      format: image.format, mode: image.mode, size: image.size, info: Object.fromEntries(info),
      sha256: describeArray(array.data, [array.height, array.width, array.channels]).sha256,
    };
  } catch (error) {
    if (error instanceof HTTPException) return { status: error.status_code, detail: error.detail };
    return { error: (error as Error).name, message: (error as Error).message };
  }
}

describe("ensure_png_tempfile()", () => {
  test("the references are complete", () => {
    expect(Object.keys(reference.cases)).toHaveLength(49);
    expect(Object.keys(reference.names)).toHaveLength(6);
  });

  test.each(Object.keys(reference.cases))("%s", async (name) => {
    const { left: _left, ...expected } = reference.cases[name];
    expect(await upload(name.split("/")[1], readBytes(new URL(name, FIXTURES)))).toEqual(expected);
  });

  test.each(Object.keys(reference.names))("name: %s", async (name) => {
    const { left: _left, ...expected } = reference.names[name];
    if (name === "heic_content.png") {
      const path = await ensurePngTempfile(new File([rgb()], name));
      const unchanged = Buffer.compare(await readFileBytes(path), rgb()) === 0;
      expect({ unchanged, suffix: path.slice(path.lastIndexOf(".")) }).toEqual(expected);
      return;
    }
    const bytes = name === "png_content.heic" ? Uint8Array.from<number>(reference.png_content.bytes) : rgb();
    expect(await upload(name, bytes)).toEqual(expected);
  });

  test.each([
    ["a crashed Worker", () => new BrokenProcessPool()],
    ["a decoder that cannot be downloaded", () => new TypeError("Failed to fetch dynamically imported module")],
  ])("%s is not reported as a damaged file", async (_name, makeError) => {
    const failure = makeError();
    const submit = vi.spyOn(workerPool, "submit").mockRejectedValueOnce(failure);
    await expect(ensurePngTempfile(new File([rgb()], "photo.heic"))).rejects.toBe(failure);
    submit.mockRestore();
  });

  test("a failed download inside the conversion is not reported as a damaged file", async () => {
    const failure = new TypeError("Failed to fetch dynamically imported module");
    const ready = vi.spyOn(heifPlugin, "ready").mockReturnValue(false);
    const prepare = vi.spyOn(heifPlugin, "prepare").mockRejectedValueOnce(failure);
    await expect(ensurePngTempfile(new File([rgb()], "photo.heic"))).rejects.toThrow(failure.message);
    prepare.mockRestore();
    ready.mockRestore();
    expect((await upload("photo.heic", rgb())).format).toBe("PNG");
  });
});
