// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Image.open() in Pillow 13.0.0 src/PIL/Image.py
// (MIT-CMU, https://github.com/python-pillow/Pillow).

import {
  EOFError, IndexError, KeyError, PySyntaxError, PyTypeError, StructError, UnidentifiedImageError,
} from '../engine/errors.ts';
import { initImageCodec } from '../wasm/imagecodec.ts';
import { decompressionBombCheck } from './pillow_core.ts';
import type { ImagePlugin } from './pillow_file.ts';
import { bmpPlugin, gifPlugin, webpPlugin } from './pillow_formats.ts';
import type { Image } from './pillow_image.ts';
import { jpegPlugin } from './pillow_jpeg.ts';
import { pngPlugin } from './pillow_png.ts';
import { tiffPlugin } from './pillow_tiff.ts';

export { initImageCodec };

const plugins: ImagePlugin[] = [bmpPlugin, gifPlugin, jpegPlugin, pngPlugin, tiffPlugin, webpPlugin];

/** Image.register_open(), for formats such as HEIF. Registering a format again replaces it. */
export function registerImagePlugin(plugin: ImagePlugin): void {
  const index = plugins.findIndex((p) => p.format === plugin.format);
  if (index < 0) plugins.push(plugin);
  else plugins[index] = plugin;
}

// ImageFile.__init__() turns these into SyntaxError; Image.open() then tries the next format.
const NOT_THIS_FORMAT = [PySyntaxError, IndexError, PyTypeError, KeyError, EOFError, StructError];

/**
 * Image.open(BytesIO(bytes)), or Image.open(filename) when `filename` is given; it only appears in the
 * error message. Call `await initImageCodec()` first. Reads the header and checks the size limit.
 * Do not change `bytes` before the pixels are loaded.
 */
export function openImage(bytes: Uint8Array, filename?: string): Image {
  const prefix = bytes.subarray(0, 16);
  for (const plugin of plugins) {
    if (!plugin.accept(prefix)) continue;
    let image: Image;
    try {
      image = plugin.open(bytes);
    } catch (error) {
      if (NOT_THIS_FORMAT.some((errorClass) => error instanceof errorClass)) continue;
      throw error;
    }
    decompressionBombCheck(image.width, image.height);
    return image;
  }
  const name = filename === undefined ? '<_io.BytesIO object>' : pyRepr(filename);
  throw new UnidentifiedImageError(`cannot identify image file ${name}`);
}

/** repr(str) for file names */
function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  const named: Record<string, string> = { '\t': '\\t', '\n': '\\n', '\r': '\\r' };
  let out = quote;
  for (const c of text) {
    if (c === '\\' || c === quote) out += `\\${c}`;
    else if (c < ' ' || c === '\x7f') out += named[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
    else out += c;
  }
  return out + quote;
}
