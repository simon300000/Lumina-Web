// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Level E against Pillow 13.0.0 (macOS arm64), fixed before any result was seen: format, mode, size,
 * every `info` value, every pixel, and the type and message of every error must be equal, for valid,
 * truncated and damaged files. Encoded PNG bytes may differ, but not their pixels, mode and metadata.
 * Run native/wasm/imagecodec/build.sh first.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Mode } from '../../src/lib/pillow_core.ts';
import { withBombWarningAsError } from '../../src/lib/pillow_core.ts';
import type { Image } from '../../src/lib/pillow_image.ts';
import { initImageCodec, openImage, registerImagePlugin } from '../../src/lib/pillow_open.ts';
import { encodePng } from '../../src/lib/pillow_png.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';
import { attempt, describeImage, digest, infoOf, plain } from './pillow_support.ts';

const files = fixtureNpz('image/files.npz');
const cases: any[] = fixtureJson('image/decode.json');
const bytesOf = (name: string): Uint8Array => files[name].data;

beforeAll(() => initImageCodec());

function expectOpen(image: Image) {
  const out: any = { format: image.format, mode: image.mode, size: image.size, info: infoOf(image) };
  if (['PNG', 'WEBP', 'MPO'].includes(image.format!)) out.frames = [image.nFrames, image.isAnimated];
  return out;
}

function convert(bytes: Uint8Array, mode: Mode) {
  const image = openImage(bytes).convert(mode);
  return [...describeImage(image), plain(image.info.get('transparency'))];
}

function cropAndSave(bytes: Uint8Array) {
  const image = openImage(bytes);
  const { width: w, height: h } = image;
  const box = [w >> 2, h >> 2, w - (w >> 2), h + 2] as [number, number, number, number];
  return describeImage(openImage(encodePng(image.crop(box))));
}

function transpose(bytes: Uint8Array) {
  const image = openImage(bytes).exifTranspose();
  return [...describeImage(image), plain(image.getOrientation())];
}

function saveAgain(bytes: Uint8Array) {
  const image = openImage(encodePng(openImage(bytes)));
  image.load();
  return [...describeImage(image), infoOf(image)];
}

const load = (bytes: Uint8Array) => {
  const image = openImage(bytes);
  image.load();
  return [...describeImage(image), infoOf(image)];
};

describe('complete files', () => {
  for (const c of cases.filter((c) => c.cut === undefined && c.at === undefined)) {
    it(c.file, () => {
      const bytes = bytesOf(c.file);
      expect(attempt(() => expectOpen(openImage(bytes))), 'open').toEqual(c.open);
      expect(attempt(() => load(bytes)), 'load').toEqual(c.load);
      expect(attempt(() => openImage(bytes).verify()), 'verify').toEqual(c.verify);
      if (!('RGB' in c)) return;
      for (const mode of ['RGB', 'RGBA', 'L'] as const) {
        expect(attempt(() => convert(bytes, mode)), mode).toEqual(c[mode]);
      }
      expect(attempt(() => transpose(bytes)), 'exif_transpose').toEqual(c.transpose);
      expect(attempt(() => saveAgain(bytes)), 'save').toEqual(c.png);
      expect(attempt(() => cropAndSave(bytes)), 'crop').toEqual(c.crop);
    });
  }
});

describe('truncated and damaged files', () => {
  const damaged = cases.filter((c) => c.cut !== undefined || c.at !== undefined);
  for (const name of new Set<string>(damaged.map((c) => c.file))) {
    it(name, () => {
      for (const c of damaged.filter((d) => d.file === name)) {
        const bytes = bytesOf(name).slice(0, c.cut);
        if (c.at !== undefined) bytes[c.at] = c.value;
        const label = c.at === undefined ? `cut ${c.cut}` : `byte ${c.at} = ${c.value}`;
        expect(attempt(() => openImage(bytes).size), `${label}: open`).toEqual(c.open);
        expect(attempt(() => load(bytes).slice(0, 4)), `${label}: load`).toEqual(c.load);
        expect(attempt(() => openImage(bytes).verify()), `${label}: verify`).toEqual(c.verify);
      }
    });
  }
});

describe('LAB images', () => {
  it('get the sRGB profile, whose 12 bytes of creation time are ignored', () => {
    const { args, expected } = fixtureJson('image/ops.json').find((o: any) => o.op === 'labProfile');
    const { info } = openImage(bytesOf(args[0])).convert('RGB');
    const profile: Uint8Array = info.get('icc_profile').slice().fill(0, 24, 36);
    expect([[...info.keys()], digest(profile)]).toEqual(expected);
  });
});

describe('openImage', () => {
  it('turns only the size warning into an error', () => {
    const bytes = bytesOf('png_bomb_warning');
    expect(openImage(bytes).size).toEqual([10000, 9000]);
    expect(() => withBombWarningAsError(() => openImage(bytes))).toThrow(
      'Image size (90000000 pixels) exceeds limit of 89478485 pixels, could be decompression bomb DOS attack.',
    );
    expect(openImage(bytes).size).toEqual([10000, 9000]);
  });

  it('includes the file name in the error', () => {
    expect(attempt(() => openImage(new Uint8Array(4), "/tmp/a'b.png"))).toEqual({
      error: ['UnidentifiedImageError', `cannot identify image file "/tmp/a'b.png"`],
    });
  });

  it('uses registered formats', () => {
    const source = openImage(bytesOf('png_base'));
    registerImagePlugin({ format: 'TEST', accept: (prefix) => prefix[0] === 0x99, open: () => source });
    expect(openImage(Uint8Array.of(0x99))).toBe(source);
  });
});
