// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Level E against Pillow 13.0.0 (macOS arm64), fixed before any result was seen: mode, size and every
 * pixel of every image operation must be equal.
 * Run native/wasm/imagecodec/build.sh first.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { ImageDraw } from '../../src/lib/pillow_draw.ts';
import { Image, alphaComposite, composite } from '../../src/lib/pillow_image.ts';
import { initImageCodec, openImage } from '../../src/lib/pillow_open.ts';
import { encodePng } from '../../src/lib/pillow_png.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';
import { attempt, describeImage } from './pillow_support.ts';

const arrays = fixtureNpz('image/arrays.npz');
const ops: any[] = fixtureJson('image/ops.json');

/** A new image every time, because some operations change it. */
function source(name: string): Image {
  const { shape, data } = arrays[name];
  const [height, width, channels = 1] = shape;
  return Image.fromArray({ data: data.slice(), height, width, channels });
}

const indexRow = (n: number) => Int32Array.from({ length: n }, (_, i) => i);

const run: Record<string, (...args: any[]) => Image> = {
  resize: (key, w, h, method) => source(key).resize(w, h, method),
  nearestRow: (n, m) =>
    Image.fromArray({ data: indexRow(n), width: n, height: 1, channels: 1 }).resize(m, 1, 'NEAREST'),
  nearestColumn: (n, m) =>
    Image.fromArray({ data: indexRow(n), width: 1, height: n, channels: 1 }).resize(1, m, 'NEAREST'),
  lanczosRow: (n, m) => {
    const data = Uint8Array.from({ length: n * 3 }, (_, i) => (i * 7919) % 251);
    return Image.fromArray({ data, width: n, height: 1, channels: 3 }).resize(m, 1, 'LANCZOS');
  },
  rotate: (key, angle) => source(key).rotateBicubicExpand(angle),
  transpose: (key, method) => source(key).transpose(method),
  crop: (key, ...box) => source(key).crop(box as [number, number, number, number]),
  convert: (key, mode) => source(key).convert(mode),
  getchannel: (key, band) => source(key).getChannel(band),
  alphaComposite: (a, b) => alphaComposite(source(a), source(b)),
  paste: (into, from, x, y, mask) => {
    const image = source(into);
    image.paste(source(from), x, y, mask ? source(mask) : undefined);
    return image;
  },
  pasteRgb: (into, from, x, y, mask) => {
    const image = source(into).convert('RGB');
    image.paste(source(from), x, y, source(mask));
    return image;
  },
  alphaCompositeInPlace: (into, from, x, y) => {
    const image = source(into);
    image.alphaCompositeInPlace(source(from), x, y);
    return image;
  },
  compositeAlpha: (key, mask) => {
    const alpha = source(key).getChannel('A');
    return composite(alpha, Image.new('L', alpha.width, alpha.height, 0), source(mask));
  },
  putalpha: (key, alpha) => {
    const image = source(key);
    image.putAlpha(source(alpha));
    return image;
  },
  savePng: (key) => openImage(encodePng(source(key))),
  draw: (mode, w, h, background, commands) => {
    const image = typeof background === 'string' ? source(background) : Image.new(mode, w, h, background);
    const draw = new ImageDraw(image);
    for (const [name, ...args] of commands) (drawCommands[name] as any)(draw, ...args);
    return image;
  },
};

const drawCommands = {
  line: (d: ImageDraw, points: any, fill: any, width: number) => d.line(points, fill, width),
  polygon: (d: ImageDraw, points: any, fill: any) => d.polygon(points, fill),
  rectangle: (d: ImageDraw, box: any, options: any) => d.rectangle(box, options),
  ellipse: (d: ImageDraw, box: any, options: any) => d.ellipse(box, options),
  rounded_rectangle: (d: ImageDraw, box: any, radius: number, options: any) =>
    d.roundedRectangle(box, radius, options),
  text: (d: ImageDraw, x: number, y: number, text: string, fill: any) => d.text(x, y, text, fill),
} as Record<string, (d: ImageDraw, ...args: any[]) => void>;

beforeAll(() => initImageCodec());

describe('image operations', () => {
  for (const name of new Set<string>(ops.map((o) => o.op))) {
    if (!run[name]) continue;
    it(name, () => {
      const failures: string[] = [];
      for (const o of ops.filter((x) => x.op === name)) {
        const actual = describeImage(run[name](...o.args));
        if (JSON.stringify(actual) !== JSON.stringify(o.expected)) {
          failures.push(`${JSON.stringify(o.args)}: ${actual} instead of ${o.expected}`);
        }
      }
      expect(failures).toEqual([]);
    });
  }
});

describe('drawing', () => {
  it('textbbox', () => {
    const draw = new ImageDraw(Image.new('RGB', 4, 4));
    for (const { args, expected } of ops.filter((o) => o.op === 'textbbox')) {
      expect(draw.textbbox(...(args as [number, number, string])), JSON.stringify(args)).toEqual(expected);
    }
  });

  it('errors', () => {
    const errors = ops.filter((o) => o.op === 'drawError');
    expect(errors.length).toBeGreaterThan(5);
    for (const { args, error } of errors) {
      const [mode, w, h, commands] = args;
      expect(attempt(() => run.draw(mode, w, h, 0, commands)), JSON.stringify(args)).toEqual({ error });
    }
  });
});

describe('encodePng', () => {
  it('keeps the pixels with every option', () => {
    for (const options of [{}, { compressLevel: 0 }, { compressLevel: 1 }, { compressLevel: 3 }, { optimize: true }]) {
      const image = openImage(encodePng(source('soft'), options));
      expect(image.mode).toBe('RGBA');
      expect(image.data).toEqual(arrays.soft.data);
    }
  });

  it('rejects modes that PNG cannot store', () => {
    expect(() => encodePng(Image.new('CMYK', 2, 2))).toThrow('cannot write mode CMYK as PNG');
    expect(() => encodePng(Image.new('RGB', 0, 2))).toThrow('cannot write empty image');
  });
});
