// SPDX-License-Identifier: AGPL-3.0-only
// Image.quantize() against Pillow 13.0.0: every index and palette byte must be equal (tools/oracle/gen_pillow_quantize.py).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ValueError } from '../../src/engine/errors.ts';
import { quantize, quantizeToPalette } from '../../src/lib/pillow_quantize.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

const arrays = fixtureNpz('pillow_quantize.npz');
const names = Object.keys(arrays).filter((key) => key.endsWith('_rgb')).map((key) => key.slice(0, -4));

const image = (name: string) => {
  const { data, shape } = arrays[`${name}_rgb`]!;
  return { data: data as Uint8Array, height: shape[0]!, width: shape[1]!, channels: 3 };
};

const digest = (data: Uint8Array, shape: readonly number[]): string =>
  createHash('sha256').update(`|u1|${shape.join(',')}|`).update(data).digest('hex');

describe.each(names)('%s', (name) => {
  it.each([2, 5, 24, 48, 64, 256])('%i colours', { timeout: 60_000 }, (colors) => {
    const { codes, palette } = quantize(image(name), colors);
    const key = `${name}_${colors}`;
    expect(palette).toEqual(arrays[`${key}_palette`]!.data);
    expect(codes).toEqual(arrays[`${key}_codes`]!.data);
    expect(quantizeToPalette(image(name), arrays[`${key}_half`]!.data)).toEqual(arrays[`${key}_mapped`]!.data);
  });
});

it('drops low bits of images with very many colours', () => {
  const { rgb, colors } = fixtureJson('pillow_quantize.json');
  const data = new Uint8Array(420_000 * 3);
  for (let i = 0; i < 420_000; i++) {
    const color = (Math.imul(i, 2654435761) >>> 0) >>> 8;
    data.set([color >> 16, (color >> 8) & 255, color & 255], i * 3);
  }
  expect(digest(data, [600, 700, 3])).toBe(rgb);
  for (const [count, expected] of Object.entries<any>(colors)) {
    const { codes, palette } = quantize({ data, height: 600, width: 700, channels: 3 }, Number(count));
    expect([...palette]).toEqual(expected.palette);
    expect(digest(codes, [600, 700])).toBe(expected.codes);
  }
});

it('rejects a bad number of colours', () => {
  expect(() => quantize(image('one'), 0)).toThrow(ValueError);
  expect(() => quantize(image('one'), 257)).toThrow('bad number of colors');
});
