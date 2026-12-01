// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { serializeError } from '../../src/engine/errors.ts';
import type { PixelData } from '../../src/lib/pillow_core.ts';
import type { Image } from '../../src/lib/pillow_image.ts';

export const digest = (data: PixelData): string =>
  createHash('sha256')
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    .digest('hex')
    .slice(0, 24);

export const describeImage = (image: Image) => {
  const sha = digest(image.data);
  return [image.mode, image.width, image.height, sha];
};

/** `plain()` in gen_numerics_image.py */
export function plain(value: any): any {
  if (value instanceof Uint8Array) return { bytes: value.length, sha256: digest(value) };
  if (value instanceof Map) return { dict: [...value.keys()].map(String).sort() };
  if (Array.isArray(value)) return value.map(plain);
  return value ?? null;
}

export function infoOf(image: Image): Record<string, any> {
  return Object.fromEntries([...image.info].map(([key, value]) => [key, plain(value)]));
}

/** Python exceptions become data; other errors fail the test. */
export function attempt(call: () => any): any {
  try {
    return call() ?? null;
  } catch (error) {
    const type = serializeError(error).registered;
    if (type === null) throw error;
    return { error: [type, (error as Error).message] };
  }
}
