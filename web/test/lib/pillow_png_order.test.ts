// SPDX-License-Identifier: AGPL-3.0-only
/**
 * PNG files with image data before the header, against Pillow 13.0.0, with the rules of
 * tests/fixtures/imageformats/rules_png_order.json. Level E: open (with info and frames), load (with pixels
 * and info), verify, and the type and text of errors. Committed before pillow_png.ts was changed.
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { initImageCodec, openImage } from '../../src/lib/pillow_open.ts';
import { attempt, describeImage, infoOf } from './pillow_support.ts';

const cases: any[] = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/imageformats_open/png_order.json', import.meta.url), 'utf8'),
);

beforeAll(() => initImageCodec());

describe('PNG image data before the header', () => {
  for (const c of cases) {
    const bytes = () => new Uint8Array(Buffer.from(c.file, 'hex'));

    it(`${c.name}: open`, () => {
      const result = attempt(() => {
        const image = openImage(bytes());
        return {
          format: image.format, mode: image.mode, size: image.size, info: infoOf(image),
          frames: [image.nFrames, image.isAnimated],
        };
      });
      expect(result).toEqual(c.open);
    });

    it(`${c.name}: load`, () => {
      const result = attempt(() => {
        const image = openImage(bytes());
        image.load();
        return [...describeImage(image), infoOf(image)];
      });
      expect(result).toEqual(c.load);
    });

    it(`${c.name}: verify`, () => {
      expect(attempt(() => openImage(bytes()).verify())).toEqual(c.verify);
    });
  }
});
