// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The order of the plugins for paths and for processes without HEIF, against new processes with Pillow
 * 13.0.0, with the rules of tests/fixtures/imageformats/rules_open_order.json. Level E: the complete order.
 * Committed before the options `extension` and `heif` existed. The 30 files of the vectorizer follow when
 * that team has committed their references.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { PySyntaxError, UnidentifiedImageError } from '../../src/engine/errors.ts';
import { openImage, openImageAsync, registerImagePlugin } from '../../src/lib/pillow_open.ts';

interface Reference {
  orders: string[][];
  heif: Record<string, number>;
  no_heif: Record<string, number>;
}
const reference: Reference = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/imageformats_open/order.json', import.meta.url), 'utf8'),
);
const formats = [...new Set(reference.orders.flat())];
const DATA = new Uint8Array(64).fill(0xfe);

let tried: string[] = [];
beforeEach(() => {
  tried = [];
  // These replace the real plugins in this test file. They are registered in another order than Pillow's.
  for (const format of [...formats].sort()) {
    registerImagePlugin({
      format,
      accept: () => {
        tried.push(format);
        return false;
      },
      open: () => {
        throw new Error('not accepted');
      },
    });
  }
});

describe('the order of the plugins', () => {
  for (const heif of [true, false]) {
    for (const [extension, index] of Object.entries(reference[heif ? 'heif' : 'no_heif'])) {
      it(`${JSON.stringify(extension)}, ${heif ? 'with' : 'without'} HEIF`, async () => {
        const options = { heif, ...(extension !== 'bytes' && { extension }) };
        await expect(openImageAsync(DATA, options)).rejects.toBeInstanceOf(UnidentifiedImageError);
        expect(tried).toEqual(reference.orders[index]);
      });
    }
  }

  it('does not change without the options, also after calls with them', async () => {
    const expected = reference.orders[reference.heif.bytes];
    await expect(openImageAsync(DATA, { extension: '.ico', heif: false })).rejects.toThrow();
    tried = [];
    await expect(openImageAsync(DATA)).rejects.toThrow();
    expect(tried).toEqual(expected);
    tried = [];
    expect(() => openImage(DATA)).toThrow(UnidentifiedImageError);
    expect(tried).toEqual(expected);
  });

  it('is separate for calls at the same time', async () => {
    const events: Record<string, string[]> = { first: [], second: [] };
    const first = new Uint8Array(64).fill(1);
    const second = new Uint8Array(64).fill(2);
    let release = () => {};
    const wait = new Promise<void>((resolve) => { release = resolve; });
    for (const format of formats) {
      registerImagePlugin({
        format,
        accept: (prefix) => {
          events[prefix[0] === 1 ? 'first' : 'second'].push(format);
          return format === 'HEIF';
        },
        ready: () => false,
        prepare: () => wait,
        open: () => {
          throw new PySyntaxError('not this format');
        },
      });
    }
    const waiting = openImageAsync(first, { extension: '.tif' });
    await expect(openImageAsync(second, { extension: '.webp', heif: false })).rejects.toBeInstanceOf(UnidentifiedImageError);
    expect(events.first).toEqual(['HEIF']);
    release();
    await expect(waiting).rejects.toBeInstanceOf(UnidentifiedImageError);
    expect(events.first).toEqual(reference.orders[reference.heif['.tif']]);
    expect(events.second).toEqual(reference.orders[reference.no_heif['.webp']]);
  });
});
