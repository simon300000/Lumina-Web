// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The 30 files of the vectorizer, with the rules of tests/fixtures/imageformats/rules_open_order.json. The
 * reference is tests/fixtures/vectorizer-open/plugin-order.json of the vectorizer branch (rules and generator
 * 08711718, reference c0779d13), unchanged. It records every call that Pillow 13.0.0 made in a new worker
 * process of the original, which has no HEIF. Level E: the same calls in the same order, and the same plugin
 * opens the file. Committed before the options `extension` and `heif` existed.
 *
 * Here, each plugin of Pillow is replaced by one that gives the recorded result, so this compares the order
 * and not the decoders. The original does not open the PNG files with Pillow. Not verified: later tasks in
 * one process, as on systems other than macOS.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PySyntaxError, UnidentifiedImageError } from '../../src/engine/errors.ts';
import { initImageFile } from '../../src/lib/pillow_file.ts';
import { Image } from '../../src/lib/pillow_image.ts';
import { openImageAsync, registerImagePlugin } from '../../src/lib/pillow_open.ts';

type Call = [format: string, step: 'accept' | 'open', result: unknown];
interface Case {
  content: string;
  extension: string;
  opened_by: string | null;
  calls: Call[];
  without_accept: string[];
}
const read = (path: string) => JSON.parse(readFileSync(new URL(`../../../tests/fixtures/${path}`, import.meta.url), 'utf8'));
const files: Record<string, Case> = read('vectorizer-open/plugin-order.json').files;
const { orders }: { orders: string[][] } = read('imageformats_open/order.json');
const formats = [...new Set(orders.flat())];

describe('the files of the vectorizer', () => {
  it('has 30 files, and 20 of them are opened', () => {
    const all = Object.values(files);
    expect(all.length).toBe(30);
    expect(all.filter((c) => c.calls.length > 0).length).toBe(20);
  });

  for (const [name, c] of Object.entries(files)) {
    if (!c.calls.length) continue; // The original does not open this file with Pillow.
    it(name, async () => {
      const calls: Call[] = [];
      const recorded = (format: string, step: Call[1]) => c.calls.find(([f, s]) => f === format && s === step)?.[2];
      for (const format of formats) {
        registerImagePlugin({
          format,
          accept: c.without_accept.includes(format) ? null : () => {
            const result = recorded(format, 'accept') === true;
            calls.push([format, 'accept', result]);
            return result;
          },
          open: () => {
            const result = recorded(format, 'open');
            calls.push([format, 'open', result]);
            return initImageFile(() => {
              if (result !== format) throw new PySyntaxError('not this format');
              const image = new Image('RGB', 5, 4);
              image.format = format;
              return image;
            });
          },
        });
      }
      const bytes = new Uint8Array(32);
      const options = { extension: c.extension, heif: false };
      if (c.opened_by === null) {
        await expect(openImageAsync(bytes, options)).rejects.toBeInstanceOf(UnidentifiedImageError);
      } else {
        expect((await openImageAsync(bytes, options)).format).toBe(c.opened_by);
      }
      expect(calls).toEqual(c.calls);
    });
  }
});
