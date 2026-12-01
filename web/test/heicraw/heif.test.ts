// SPDX-License-Identifier: AGPL-3.0-only
// HEIF decoding against pillow-heif 1.9.0. The rules are in tests/fixtures/heicraw/rules.json (3034c8c4) and
// the references in f3cda2d5, both before the first build: everything except lossy RGB pixels must be equal.
// Lossy pixels may differ by 1 in 0.5% of the channels, lossless ones not at all. HEIF_REPORT=<file> records
// the measured differences. This tests the decoder. Choosing a Pillow plugin and the upload route come later.
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test } from "vitest";
import { EOFError, IndexError, OSError, PySyntaxError, RuntimeError, ValueError } from "../../src/engine/errors";
import { decompressionBombCheck } from "../../src/lib/pillow_core";
import { loadNpz } from "../../src/lib/npy";
import { type HeifInfoValue, type HeifModule, isSupportedHeif, loadHeif, openHeif } from "../../src/wasm/heif";
import { attempt, describeArray, FIXTURES, readBytes, readJson } from "./helpers";

const reference = readJson("heif.json");
const arrays = loadNpz(readBytes(new URL("heif.npz", FIXTURES)));
const names = Object.keys(reference.cases);
/** The keys that HeifImage.info leaves out. */
const OMITTED = new Set(["thumbnails", "depth_images", "aux", "tiling", "heif", "entity_groups"]);

let module: HeifModule;
beforeAll(async () => {
  module = await loadHeif();
});

function value(item: HeifInfoValue | Map<string, HeifInfoValue>): unknown {
  if (item instanceof Uint8Array) {
    return { bytes: item.length, sha256: createHash("sha256").update(item).digest("hex") };
  }
  if (item instanceof Map) return Object.fromEntries([...item].map(([key, v]) => [key, value(v)]));
  if (Array.isArray(item)) return item.map(value);
  if (item !== null && typeof item === "object") {
    return Object.fromEntries(Object.entries(item).map(([key, v]) => [key, value(v as HeifInfoValue)]));
  }
  return item;
}

test("the references are complete and from the expected versions", () => {
  expect(module.UTF8ToString(module._hf_version())).toBe("1.23.7");
  expect(reference.libheif).toBe("1.23.7");
  expect(names).toHaveLength(37);
  expect(names.filter((name) => reference.cases[name].memory.load?.array)).toHaveLength(26);
});

describe("files", () => {
  test.each(names)("%s", (name) => {
    const bytes = readBytes(new URL(`heif/${name}`, FIXTURES));
    const { open, load } = reference.cases[name].memory;

    if (open.error === "UnidentifiedImageError") {
      // Either the plugin does not accept the file, or opening it fails with an error that Pillow skips.
      if (!isSupportedHeif(bytes.subarray(0, 16))) return;
      let error: unknown;
      try {
        openHeif(module, bytes);
      } catch (e) {
        error = e;
      }
      const skipped = [OSError, ValueError, PySyntaxError, RuntimeError, EOFError, IndexError];
      expect(skipped.some((type) => error instanceof type), String(error)).toBe(true);
      return;
    }
    expect(isSupportedHeif(bytes.subarray(0, 16))).toBe(true);
    const file = openHeif(module, bytes);
    const image = file.images[file.primaryIndex];
    if (open.error) {
      expect(open.error).toBe("DecompressionBombError");
      expect(attempt(() => decompressionBombCheck(image.width, image.height))).toEqual(open);
      return;
    }

    expect({ mode: image.mode, size: [image.width, image.height] }).toEqual({ mode: open.mode, size: open.size });
    expect({ n: file.images.length, frame: file.primaryIndex }).toEqual({ n: open.n_frames, frame: open.frame });
    expect(value(image.info)).toEqual(
      Object.fromEntries(Object.entries(open.info).filter(([key]) => !OMITTED.has(key))),
    );

    if (load.error) {
      expect(attempt(() => file.load())).toEqual(load);
      return;
    }
    const pixels = file.load();
    expect({ mode: image.mode, size: [pixels.width, pixels.height] }).toEqual({ mode: load.mode, size: load.size });
    const expected = arrays.get(load.array).data as Uint8Array | Uint16Array;
    const actual = describeArray(pixels.data, load.shape);
    expect(actual.dtype).toBe(load.dtype);
    expect(pixels.data.length).toBe(expected.length);
    expect(expected.length).toBeGreaterThan(0);
    let max = 0, changed = 0, alpha = 0;
    const hasAlpha = load.shape[2] === 4;
    for (let i = 0; i < expected.length; i++) {
      const difference = Math.abs(expected[i] - pixels.data[i]);
      if (difference) changed++;
      if (difference && hasAlpha && i % 4 === 3) alpha++;
      max = Math.max(max, difference);
    }
    const same = actual.sha256 === load.sha256;
    if (process.env.HEIF_REPORT) {
      appendFileSync(process.env.HEIF_REPORT, JSON.stringify({ name, same, max, changed, alpha }) + "\n");
    }
    const lossless = name.includes("lossless");
    expect(max).toBeLessThanOrEqual(lossless || load.dtype === "uint16" ? 0 : 1);
    expect(changed / expected.length).toBeLessThanOrEqual(0.005);
    expect(alpha).toBe(0);
  });
});

// The rule "open_errors" and the references were committed in 1b7487ca, before the code for them.
describe("files with thumbnails, depth images and auxiliary images", () => {
  const { cases } = readJson("heif_open.json");
  test("the references are complete", () => expect(Object.keys(cases)).toHaveLength(12));

  test.each(Object.keys(cases))("%s", (name) => {
    const bytes = readBytes(new URL(`heif_open/${name}`, FIXTURES));
    const { heif_file: direct, pillow } = cases[name];
    expect(isSupportedHeif(bytes.subarray(0, 16))).toBe(true);
    if (direct.error) {
      expect(attempt(() => openHeif(module, bytes))).toEqual(direct);
      // Pillow skips this error, and no other plugin accepts the file.
      expect(pillow.error).toBe("UnidentifiedImageError");
      return;
    }
    const file = openHeif(module, bytes);
    expect({ images: file.images.length, primary: file.primaryIndex }).toEqual(
      { images: direct.images, primary: direct.primary },
    );
    const { mode, width, height } = file.images[file.primaryIndex];
    expect({ mode, size: [width, height] }).toEqual({ mode: pillow.mode, size: pillow.size });
    expect(describeArray(file.load().data, pillow.load.shape).sha256).toBe(pillow.load.sha256);
  });

  test("only the check of the auxiliary images rejects bad_aux_no_decoder.heic", () => {
    const bytes = readBytes(new URL("heif_open/bad_aux_no_decoder.heic", FIXTURES));
    const unchecked = Object.create(module, { _hf_check: { value: () => 0 } }) as HeifModule;
    expect(openHeif(unchecked, bytes).images).toHaveLength(1);
    expect(() => openHeif(module, bytes)).toThrow("No 'hvcC' box");
  });
});

test("AV1 in a mif1 or msf1 file opens as HEIF, and fails when it is decoded", () => {
  for (const name of ["av1_brand_mif1.heic", "av1_brand_msf1.heic"]) {
    const bytes = readBytes(new URL(`heif/${name}`, FIXTURES));
    const file = openHeif(module, bytes);
    expect(() => file.load()).toThrow(RuntimeError);
    expect(() => file.load()).toThrow("Support for this compression format has not been built in: AV1");
    const avif = bytes.slice();
    avif.set(new TextEncoder().encode("avif"), 8);
    expect(isSupportedHeif(avif)).toBe(false);
  }
});

test("repeated decoding does not keep memory", () => {
  const bytes = readBytes(new URL("heif/rgb_large.heic", FIXTURES));
  const run = () => openHeif(module, bytes).load();
  run();
  const before = module.HEAPU8.length;
  for (let i = 0; i < 20; i++) run();
  expect(module.HEAPU8.length).toBe(before);
});
