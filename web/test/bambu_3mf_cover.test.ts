// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact. Every output PNG is compared by decoded mode, size and pixel bytes (SHA-256) with the
// Pillow 13.0.0 reference in tests/fixtures/cover/cover_cases.json (tools/oracle/gen_cover.py); compressed bytes
// are never compared. Resize, alpha_composite and mode conversions must match Pillow exactly.
// Messages that embed a memory address (`<_io.BytesIO object at 0x...>`) are compared up to the address.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureBytes, fixtureLoads } from "./support/threemf.ts";
import {
  type PillowImage, alphaComposite, decodePng, newPillowImage, resizeLanczos, verifyPng,
} from "../src/lib/pillow_cover_ops.ts";

const cases = fixtureLoads("cover/cover_cases.json");

vi.mock("../src/utils/fatcat_metadata.ts", () => ({
  metadataResourceSpecs: (_slicerId: string) => {
    const specs = fixtureLoads("cover/cover_cases.json").specs;
    const entry = (row: any[]) => ({ path: row[3], ...(row[4] === null ? {} : { relationship: { type: row[4] } }) });
    return {
      thumbnail_package: entry(specs.thumbnails[0]), thumbnail_middle: entry(specs.thumbnails[1]),
      thumbnail_small: entry(specs.thumbnails[2]), plate_main: entry(specs.plates[0]), plate_no_light: entry(specs.plates[1]),
    };
  },
}));

const cover = await import("../src/utils/bambu_3mf_cover.ts");

const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** The xorshift32 byte generator of gen_cover.py. */
function noise(seed: number, count: number): Uint8Array {
  let x = seed >>> 0;
  const out = new Uint8Array(count);
  for (let index = 0; index < count; index += 1) {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    out[index] = x & 255;
  }
  return out;
}

function gradient(width: number, height: number, bands: number): Uint8Array {
  const out = new Uint8Array(width * height * bands);
  let index = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      for (let band = 0; band < bands; band += 1) out[index++] = (x * (3 + band) + y * (5 + 2 * band) + band * 40) & 255;
    }
  }
  return out;
}

const MODE_BANDS: Record<string, number> = { "1": 1, L: 1, LA: 2, P: 1, RGB: 3, RGBA: 4, "I;16": 2, CMYK: 4 };

function makeImage(mode: string, width: number, height: number, kind: string, seed: number, transparency = "none"): PillowImage {
  const bands = MODE_BANDS[mode]!;
  let data = kind === "noise" ? noise(seed, width * height * bands) : gradient(width, height, bands);
  if (mode === "1") data = data.map((value) => (value & 1 ? 255 : 0));
  if (mode === "RGBA" && kind === "noise") {
    data = data.slice();
    for (let index = 3; index < data.length; index += 4) {
      const third = Math.floor(index / 4) % 3;
      data[index] = third === 0 ? 0 : third === 1 ? 255 : data[index]!;
    }
  }
  if (mode === "I;16") {
    const wide = new Uint16Array(width * height);
    for (let index = 0; index < wide.length; index += 1) wide[index] = data[index * 2]! | (data[index * 2 + 1]! << 8);
    return newPillowImage("I;16", width, height, wide);
  }
  if (mode === "P") {
    const info: PillowImage["info"] = {};
    if (transparency === "int") info.transparency = seed % 7;
    else if (transparency === "bytes") info.transparency = noise(seed + 2, 40);
    return newPillowImage("P", width, height, data, { palette: noise(seed + 1, 768), info });
  }
  return newPillowImage(mode as any, width, height, data);
}

/** `Image.tobytes()`: mode 1 is bit-packed, I;16 little-endian. */
function toBytes(image: PillowImage): Uint8Array {
  if (image.mode === "1") {
    const rowBytes = Math.ceil(image.width / 8);
    const out = new Uint8Array(rowBytes * image.height);
    const data = image.data as Uint8Array;
    for (let y = 0; y < image.height; y += 1) {
      for (let x = 0; x < image.width; x += 1) if (data[y * image.width + x]) out[y * rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
    }
    return out;
  }
  if (image.mode === "I;16") {
    const wide = image.data as Uint16Array;
    const out = new Uint8Array(wide.length * 2);
    wide.forEach((value, index) => { out[index * 2] = value & 255; out[index * 2 + 1] = value >> 8; });
    return out;
  }
  return image.data as Uint8Array;
}

const pixelInfo = (image: PillowImage) => ({ mode: image.mode, size: [image.width, image.height], sha256: sha(toBytes(image)) });

describe("Pillow operations", () => {
  it("alpha_composite matches Pillow for every value/alpha pair and for non-opaque destinations", async () => {
    const rgba = new Uint8Array(256 * 256 * 4);
    for (let alpha = 0; alpha < 256; alpha += 1) {
      for (let value = 0; value < 256; value += 1) {
        const offset = (alpha * 256 + value) * 4;
        rgba[offset] = value; rgba[offset + 1] = (value * 7 + alpha * 3) & 255; rgba[offset + 2] = 255 - value; rgba[offset + 3] = alpha;
      }
    }
    const source = newPillowImage("RGBA", 256, 256, rgba);
    const white = newPillowImage("RGBA", 256, 256, new Uint8Array(256 * 256 * 4).fill(255));
    const destination = newPillowImage("RGBA", 256, 256, noise(99, 256 * 256 * 4));
    const [grid, over] = cases.ops.alphaComposite;
    expect(sha(alphaComposite(white, source).data as Uint8Array)).toBe(grid.sha256);
    expect(sha(alphaComposite(destination, source).data as Uint8Array)).toBe(over.sha256);
  });

  it("LANCZOS resize matches Pillow (RGB and premultiplied RGBA, up/down/extreme ratios)", async () => {
    expect(cases.ops.resize.length).toBeGreaterThan(80);
    for (const item of cases.ops.resize) {
      const image = makeImage(item.mode, item.source[0], item.source[1], item.kind, item.seed);
      const resized = resizeLanczos(image, item.target[0], item.target[1]);
      expect({ item: JSON.stringify(item), sha: sha(resized.data as Uint8Array) }).toEqual({ item: JSON.stringify(item), sha: item.sha256 });
    }
  });

  it("decodes every PNG colour type, depth and interlace method like Pillow", async () => {
    expect(cases.png.length).toBe(90);
    for (const item of cases.png) {
      const image = decodePng(fixtureBytes(`cover/${item.file}`));
      expect({ file: item.file, ...pixelInfo(image) }).toEqual({ file: item.file, mode: item.mode, size: item.size, sha256: item.sha256 });
      if (image.mode === "P") {
        // `info["transparency"]` is only kept for palette images (the cover only reads it there).
        const transparency = image.info.transparency;
        const actual = transparency instanceof Uint8Array ? Buffer.from(transparency).toString("hex") : typeof transparency === "number" ? transparency : null;
        expect({ file: item.file, transparency: actual }).toEqual({ file: item.file, transparency: item.transparency });
        expect(image.palette!.length).toBe(item.paletteLength);
        expect(sha(image.palette!)).toBe(item.palette);
      }
      verifyPng(fixtureBytes(`cover/${item.file}`));
    }
  });
});

const decodeBundle = (bundle: any) => {
  const outputs: Record<string, unknown> = {};
  for (const [field, name] of [
    ["thumbnail3mf", "thumbnail_3mf"], ["thumbnailMiddle", "thumbnail_middle"], ["thumbnailSmall", "thumbnail_small"],
    ["plateMain", "plate_main"], ["plateNoLight", "plate_no_light"],
  ] as const) {
    verifyPng(bundle[field]);
    outputs[name] = pixelInfo(decodePng(bundle[field]));
  }
  return { isPlaceholder: bundle.isPlaceholder, warning: bundle.warning, outputs };
};

const withoutAddress = (warning: any) =>
  warning && { ...warning, error_message: String(warning.error_message).replace(/ at 0x[0-9a-f]+>/, ">") };

describe("CoverThumbnailBuilder", () => {
  const builder = new cover.CoverThumbnailBuilder();
  beforeEach(() => {
    cover.clearCoverThumbnailCache();
    cover.setCoverImageDecoder(null);
    cover.setCoverFileSystem(null);
  });

  it("specs come from FatCat's resource table", async () => {
    const rows = (list: readonly any[]) => list.map((s) => [s.logicalName, s.width, s.height, s.zipPath, s.relationshipType]);
    expect(rows(cover.coverThumbnailSpecs())).toEqual(cases.specs.thumbnails);
    expect(rows(cover.coverPlateSpecs())).toEqual(cases.specs.plates);
  });

  it("builds every mode and size like Pillow (decoded images)", async () => {
    expect(cases.images.length).toBeGreaterThan(100);
    const mismatches: string[] = [];
    for (const item of cases.images) {
      const image = makeImage(item.mode, item.size[0], item.size[1], item.kind, item.seed, item.transparency);
      const { isPlaceholder, warning, outputs } = decodeBundle(await builder.build(image));
      const label = `${item.mode} ${item.size} ${item.transparency}`;
      try {
        expect({ label, isPlaceholder, warning, outputs }).toEqual({ label, isPlaceholder: item.isPlaceholder, warning: item.warning, outputs: item.outputs });
      } catch {
        mismatches.push(label);
      }
    }
    expect(mismatches).toEqual([]);
  }, 300_000);

  it("builds from encoded PNG bytes (every PNG mode)", async () => {
    for (const item of cases.bytes) {
      const bytes = fixtureBytes(`cover/${item.file}`);
      expect({ file: item.file, ...pixelInfo(decodePng(bytes)) }).toEqual({ file: item.file, ...item.decoded });
      const { isPlaceholder, warning, outputs } = decodeBundle(await builder.build(bytes));
      expect({ file: item.file, isPlaceholder, warning, outputs }).toEqual({ file: item.file, isPlaceholder: item.isPlaceholder, warning: item.warning, outputs: item.outputs });
    }
  }, 300_000);

  it("renders SVG paths on white", async () => {
    cover.setCoverFileSystem({
      stat: (path) => ({ size: fixtureBytes(path).length, mtimeNs: 1 }), read: (path) => fixtureBytes(path),
    });
    for (const item of cases.svg) {
      const { isPlaceholder, warning, outputs } = decodeBundle(await builder.build(item.file));
      expect({ file: item.file, isPlaceholder, warning: warning?.error_type, outputs })
        .toEqual({ file: item.file, isPlaceholder: item.isPlaceholder, warning: item.warning?.error_type, outputs: item.outputs });
    }
  });

  it("failures and placeholders", async () => {
    const png = fixtureBytes("cover/sources/RGB_none_64x48.png");
    const badCrc = png.slice();
    badCrc[40] = badCrc[40]! ^ 255;
    const sources: Record<string, unknown> = {
      none: null, "empty-bytes": new Uint8Array(0), "garbage-bytes": new TextEncoder().encode("not an image at all"),
      "truncated-png": png.slice(0, 200), "bad-crc-png": badCrc, int: 5, float: 1.5, list: [1, 2], dict: {}, bool: true,
      "missing-path": "/nonexistent/dir/cover.png",
      "zero-byte-path": "<DIR>/empty.png", "corrupt-path": "<DIR>/bad.png",
    };
    cover.setCoverFileSystem({
      stat: (path) => (path === "<DIR>/empty.png" ? { size: 0, mtimeNs: 1 } : path === "<DIR>/bad.png" ? { size: 40, mtimeNs: 1 } : null),
      read: () => new TextEncoder().encode("junk".repeat(10)),
    });
    for (const item of cases.failures) {
      const bundle = await builder.build(sources[item.name] as any);
      const actual: any = { isPlaceholder: bundle.isPlaceholder, warning: withoutAddress(bundle.warning) };
      const expected: any = { isPlaceholder: item.isPlaceholder, warning: withoutAddress(item.warning) };
      if (item.outputs) actual.outputs = decodeBundle(bundle).outputs;
      if (item.outputs) expected.outputs = item.outputs;
      expect({ name: item.name, ...actual }).toEqual({ name: item.name, ...expected });
    }
  });

  it("placeholders are cached and pure white", async () => {
    const first = await builder.build(null);
    const second = await builder.build(null);
    expect(second.thumbnail3mf).toBe(first.thumbnail3mf);
    const white = decodePng(first.plateMain);
    expect([white.mode, white.width, white.height]).toEqual(["RGB", 512, 512]);
    expect((white.data as Uint8Array).every((value) => value === 255)).toBe(true);
    expect(first.warning).toBeNull();
    expect(first.isPlaceholder).toBe(true);
  });

  it("caches unchanged path sources and rebuilds when the file changes", async () => {
    const png = fixtureBytes("cover/sources/RGB_none_64x48.png");
    let mtimeNs = 1;
    let decodes = 0;
    cover.setCoverFileSystem({ stat: () => ({ size: png.length, mtimeNs }), read: () => png });
    cover.setCoverImageDecoder((bytes, options) => { decodes += 1; return decodePng(bytes, options); });
    const first = await builder.build("/covers/a.png");
    const second = await builder.build("/covers/a.png");
    expect(decodes).toBe(1);
    expect(second.thumbnail3mf).toEqual(first.thumbnail3mf);
    expect(second).not.toBe(first);
    mtimeNs = 2;
    await builder.build("/covers/a.png");
    expect(decodes).toBe(2);
    cover.clearCoverThumbnailCache();
    await builder.build("/covers/a.png");
    expect(decodes).toBe(3);
    // The cache holds 64 entries (functools.lru_cache(maxsize=64)).
    for (let index = 0; index < 70; index += 1) await builder.build(`/covers/${index}.png`);
    decodes = 0;
    await builder.build("/covers/69.png");
    expect(decodes).toBe(0);
    await builder.build("/covers/0.png");
    expect(decodes).toBe(1);
  }, 300_000);

  it("returned warnings are independent copies", async () => {
    cover.setCoverFileSystem({ stat: () => ({ size: 3, mtimeNs: 1 }), read: () => new Uint8Array([1, 2, 3]) });
    const first = await builder.build("/x.png");
    first.warning!.error_type = "changed";
    expect((await builder.build("/x.png")).warning!.error_type).toBe("source_decode_error");
  });

  it("an unconvertible decoded image becomes source_decode_error", async () => {
    const weird = { mode: "HSV", width: 4, height: 4, data: new Uint8Array(48), info: {} } as unknown as PillowImage;
    const bundle = await builder.build(weird);
    expect(bundle.isPlaceholder).toBe(true);
    expect(bundle.warning).toEqual({
      error_type: "source_decode_error", error_message: "conversion from HSV to RGB not supported", fallback_action: "placeholder_written",
    });
  });

  it("truncate", async () => {
    for (const item of cases.truncate) expect(cover.coverInternals.truncate(item.value, item.limit)).toBe(item.output);
  });

  it("buildPlateSmallPreview matches Pillow (RGBA premultiplied LANCZOS)", async () => {
    for (const item of cases.platePreview) {
      const result = cover.buildPlateSmallPreview(fixtureBytes(`cover/${item.file}`));
      verifyPng(result);
      expect({ file: item.file, ...pixelInfo(decodePng(result)) }).toEqual({ file: item.file, mode: item.mode, size: item.size, sha256: item.sha256 });
    }
  });
});

describe("cover from the 2D preview", () => {
  it("buildPreviewCoverImage matches Pillow", () => {
    for (const item of cases.preview) {
      const [width, height] = item.size;
      const rgb = { width, height, channels: item.bands, data: gradient(width, height, item.bands) };
      let mask: any = null;
      if (item.mask !== null) {
        mask = { width, height, channels: 1, data: noise(item.seed, width * height).map((value) => (value % 3 > 0 ? 1 : 0)) };
        if (item.mask === "wrong") mask = { ...mask, width: width - 1, data: mask.data.slice(height) };
      }
      const image = cover.buildPreviewCoverImage(rgb as any, mask, { maxEdge: item.maxEdge })!;
      expect({ item: item.seed, ...pixelInfo(image) }).toEqual({ item: item.seed, mode: item.mode, size: item.outSize, sha256: item.sha256 });
    }
    expect(cases.previewNone).toEqual([true, true, true, true]);
    expect(cover.buildPreviewCoverImage(null)).toBeNull();
    for (const [width, height, channels] of [[4, 0, 3], [4, 4, 1], [4, 4, 2]] as const) {
      expect(cover.buildPreviewCoverImage({ width, height, channels, data: new Uint8Array(width * height * channels) } as any)).toBeNull();
    }
  });

  // The order of upstream tests/test_3mf_cover_uses_2d_preview_unit.py.
  it("resolveExportCoverSource prefers a separate cover, then the preview, then the paths", () => {
    const matched = { width: 2, height: 1, channels: 3, data: new Uint8Array([1, 2, 3, 4, 5, 6]) };
    const resolve = cover.resolveExportCoverSource;
    expect(resolve({ matched_rgb: matched, image_path: "/a.png" }, { piecePath: "/piece" })).toBeNull();
    expect(resolve({ matched_rgb: matched, image_path: "/a.png", cover_source_path: "/b.png" })).toBe("/b.png");
    expect((resolve({ matched_rgb: matched, image_path: "/a.png", cover_source_path: "/a.png" }) as any).mode).toBe("RGB");
    expect(resolve({ image_path: "/a.png", cover_source_path: "/a.png" })).toBe("/a.png");
    expect(resolve({ image_path: "/a.png" })).toBe("/a.png");
    expect(resolve({})).toBeNull();
  });
});

describe("plate preview", () => {
  it("draws the top and picking images like lumina_kernels.project_plate", () => {
    for (const item of cases.renderer) {
      const renderer = new cover.PlatePreviewRenderer(item.area);
      for (const [vertices, faces, color, identifyId, transform] of item.meshes) {
        renderer.addMesh(Float64Array.from(vertices.flat()), Uint32Array.from(faces.flat()), color, identifyId, transform);
      }
      expect({ name: item.name, images: renderer.pngBytes().map((png) => pixelInfo(decodePng(png))) })
        .toEqual({ name: item.name, images: item.images });
    }
    expect(pixelInfo(decodePng(cover.buildEmptyPlatePreview()))).toEqual(cases.emptyPlate);
  });

  it("rejects an unusable bed and an identify_id over 24 bits", () => {
    for (const item of cases.rendererErrors) {
      let message: string | undefined;
      try { new cover.PlatePreviewRenderer(item.area); } catch (error) { message = (error as Error).message; }
      if (item.area.every((point: number[]) => point.length === 2)) expect(message).toBe(item.message);
      else expect(message).toBeDefined();
    }
    const renderer = new cover.PlatePreviewRenderer([[0, 0], [9, 0], [9, 9]]);
    expect(() => renderer.addMesh([0, 0, 0], [0, 0, 0], [1, 2, 3], 0x1000000)).toThrow("Native picking identify_id must fit in 24 bits");
  });

  // Seen with lumina_kernels.project_plate: the transform, all indices and then all vertices are checked.
  it("rejects values that are not finite and missing vertices", () => {
    const renderer = new cover.PlatePreviewRenderer([[0, 0], [9, 0], [9, 9]]);
    const vertices = [0, 0, 0, 9, 0, 0, 0, 9, 0];
    const add = (points: number[], faces: number[], transform: number[] | null = null) => () =>
      renderer.addMesh(points, faces, [1, 2, 3], 5, transform);
    expect(add([...vertices, NaN, 0, 0], [0, 1, 2])).toThrow("vertex coordinates must be finite");
    expect(add([...vertices, NaN, 0, 0], [0, 1, 9])).toThrow("face index is out of range");
    expect(add(vertices, [0, 1, 2, 0, 1, 3])).toThrow("face index is out of range");
    expect(add(vertices, [0, 1, 9], new Array<number>(12).fill(NaN))).toThrow("transform must be finite");
  });
});

