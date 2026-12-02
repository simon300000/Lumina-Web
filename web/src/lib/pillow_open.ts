// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Image.open() in Pillow 13.0.0 src/PIL/Image.py
// (MIT-CMU, https://github.com/python-pillow/Pillow).

import { IndexError, PySyntaxError, PyTypeError, StructError, UnidentifiedImageError } from '../engine/errors.ts';
import { initImageCodec } from '../wasm/imagecodec.ts';
import { decompressionBombCheck, withBombWarningAsError } from './pillow_core.ts';
import type { ImagePlugin } from './pillow_file.ts';
import { bmpPlugin, gifPlugin, webpPlugin } from './pillow_formats.ts';
import { heifPlugin } from './pillow_heif.ts';
import type { Image } from './pillow_image.ts';
import { jpegPlugin } from './pillow_jpeg.ts';
import { pngPlugin } from './pillow_png.ts';
import { tiffPlugin } from './pillow_tiff.ts';

export { initImageCodec };

/**
 * Pillow's order when the first file that the process opens is opened from bytes: HEIF, which the product
 * usually registers at the start, and then the plugins of preinit() and init(). What a process opened before
 * is not copied.
 */
const ORDER = [
  'HEIF', 'BMP', 'DIB', 'GIF', 'JPEG', 'PPM', 'PNG', 'AVIF', 'BLP', 'BUFR', 'CUR', 'PCX', 'DCX', 'DDS', 'EPS',
  'FITS', 'FLI', 'FTEX', 'GBR', 'GRIB', 'HDF5', 'JPEG2000', 'ICNS', 'ICO', 'IM', 'IMT', 'IPTC', 'MCIDAS', 'MPEG',
  'TIFF', 'MSP', 'PCD', 'PIXAR', 'PSD', 'QOI', 'SGI', 'SPIDER', 'SUN', 'TGA', 'WEBP', 'WMF', 'XBM', 'XPM',
  'XVTHUMB',
];

/**
 * The plugins that Pillow imports first for the extension of a path, with the plugins that they import. They
 * come after HEIF and before the others. Together with ORDER, this gives all lists of
 * tests/fixtures/imageformats_open/order.json.
 */
const FIRST: Record<string, string[]> = {};
for (const [formats, extensions] of [
  ['PNG', '.apng .png'], ['AVIF', '.avif .avifs'], ['BLP', '.blp'], ['BUFR', '.bufr'],
  ['SGI', '.bw .rgb .rgba .sgi'], ['BMP DIB CUR', '.cur'], ['PCX DCX', '.dcx'], ['DDS', '.dds'],
  ['WMF', '.emf .wmf'], ['EPS', '.eps .ps'], ['FITS', '.fit .fits'], ['FLI', '.flc .fli'], ['FTEX', '.ftc .ftu'],
  ['GBR', '.gbr'], ['GIF', '.gif'], ['GRIB', '.grib'], ['HDF5', '.h5 .hdf'], ['TGA', '.icb .tga .vda .vst'],
  ['PNG JPEG2000 ICNS', '.icns'], ['BMP DIB PNG ICO', '.ico'], ['IPTC', '.iim'], ['IM', '.im'],
  ['JPEG2000', '.j2c .j2k .jp2 .jpc .jpf .jpx'], ['JPEG', '.jfif .jpe .jpeg .jpg'], ['MPEG', '.mpeg .mpg'],
  ['JPEG TIFF', '.mpo'], ['MSP', '.msp'], ['PPM', '.pbm .pfm .pgm .pnm .ppm'], ['PCD', '.pcd'], ['PCX', '.pcx'],
  ['PSD', '.psd'], ['PIXAR', '.pxr'], ['QOI', '.qoi'], ['SUN', '.ras'], ['TIFF', '.tif .tiff'],
  ['WEBP', '.webp'], ['XBM', '.xbm'], ['XPM', '.xpm'],
]) {
  for (const extension of extensions.split(' ')) FIRST[extension] = formats.split(' ');
}

const plugins: ImagePlugin[] = [];

/** Plugins with formats that are not in the list come last. */
function position(plugin: ImagePlugin): number {
  const index = ORDER.indexOf(plugin.format.toUpperCase());
  return index < 0 ? ORDER.length : index;
}

/**
 * Image.register_open(). The order of the calls does not matter (see ORDER). Registering a format again
 * replaces it.
 */
export function registerImagePlugin(plugin: ImagePlugin): void {
  const index = plugins.findIndex((p) => p.format === plugin.format);
  if (index >= 0) plugins[index] = plugin;
  else plugins.push(plugin);
  plugins.sort((a, b) => position(a) - position(b));
}

// Upstream registers HEIF in most of its processes (register_heif_opener() in api/file_bridge.py and in several
// core modules). Callers that open files in a process without it pass `heif: false`. This does not load
// libheif: the plugin loads it in prepare(), only for a file that it accepts.
for (const plugin of [heifPlugin, bmpPlugin, gifPlugin, jpegPlugin, pngPlugin, tiffPlugin, webpPlugin]) {
  registerImagePlugin(plugin);
}

/** The errors after which Image.open() tries the next plugin. initImageFile() makes some others SyntaxError. */
function isNotThisFormat(error: unknown): boolean {
  return (
    error instanceof PySyntaxError || error instanceof IndexError || error instanceof PyTypeError ||
    error instanceof StructError
  );
}

/** The plugins for one call, in its order. The shared list does not change. */
function pluginsFor({ extension = '', heif = true }: OpenOptions): ImagePlugin[] {
  const first = FIRST[extension.toLowerCase()] ?? [];
  const rank = (plugin: ImagePlugin): number => {
    const format = plugin.format.toUpperCase();
    if (format === 'HEIF') return -2;
    return first.includes(format) ? -1 + first.indexOf(format) / first.length : position(plugin);
  };
  return plugins.filter((plugin) => heif || plugin.format !== 'HEIF').sort((a, b) => rank(a) - rank(b));
}

/** Runs one step of Image.open(). Returns undefined if the next plugin is to be tried. */
function step<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch (error) {
    if (isNotThisFormat(error)) return undefined;
    throw error;
  }
}

const accepts = (plugin: ImagePlugin, prefix: Uint8Array): boolean =>
  step(() => plugin.accept === null || plugin.accept(prefix)) ?? false;

const openAndCheck = (plugin: ImagePlugin, bytes: Uint8Array): Image | undefined =>
  step(() => {
    const image = plugin.open(bytes);
    decompressionBombCheck(image.width, image.height);
    return image;
  });

const isReady = (plugin: ImagePlugin, bytes: Uint8Array): boolean => !plugin.ready || plugin.ready(bytes);

function unidentified(filename: string | undefined): UnidentifiedImageError {
  const name = filename === undefined ? '<_io.BytesIO object>' : pyRepr(filename);
  return new UnidentifiedImageError(`cannot identify image file ${name}`);
}

export interface OpenOptions {
  /**
   * The extension of the path that the original opens, with its dot, for example ".tif". Pillow tries the
   * plugin of this extension early. Leave it out where the original opens bytes or a file object.
   */
  extension?: string;
  /** False where the process of the original has not registered HEIF. */
  heif?: boolean;
  /** Only appears in the error message. */
  filename?: string;
  /**
   * Raises DecompressionBombWarning, as `warnings.simplefilter("error", Image.DecompressionBombWarning)`
   * does around Image.open(). Do not call openImageAsync() inside withBombWarningAsError(), which ends at the
   * first `await`. For a later `load()`, use withBombWarningAsError() around that call.
   */
  bombWarningIsError?: boolean;
}

/**
 * Image.open(BytesIO(bytes)) for all formats, or Image.open(path) in the order for `extension`, as the first
 * file that a new process opens. Files on a disk can also differ from BytesIO in other ways, which are not
 * copied, such as memory maps and seeking before the start. This function loads the modules of a plugin only when Pillow would open the
 * file with it. An error of this loading is thrown unchanged, and the next call tries again. Otherwise like
 * `openImage()`. Call `await initImageCodec()` first.
 */
export async function openImageAsync(bytes: Uint8Array, options: OpenOptions = {}): Promise<Image> {
  const { filename, bombWarningIsError = false } = options;
  const prefix = bytes.subarray(0, 16);
  for (const plugin of pluginsFor(options)) {
    if (!accepts(plugin, prefix)) continue;
    // Not inside step(): no error of the loading says anything about the file.
    if (!isReady(plugin, bytes)) await plugin.prepare!(bytes);
    // There is no await in this step, so the setting cannot reach other calls.
    const image = bombWarningIsError
      ? withBombWarningAsError(() => openAndCheck(plugin, bytes))
      : openAndCheck(plugin, bytes);
    if (image) return image;
  }
  throw unidentified(filename);
}

/**
 * Image.open(BytesIO(bytes)), or Image.open(filename) when `filename` is given; it only appears in the
 * error message. Call `await initImageCodec()` first. Reads the header and checks the size limit.
 * Do not change `bytes` before the pixels are loaded.
 *
 * Only use this function if the modules for the file are certainly loaded, for example for PNG data that the
 * program has made. Otherwise use `openImageAsync()`. If a module is missing, this function throws an
 * internal error, which is not a Python error, and does not try other plugins.
 */
export function openImage(bytes: Uint8Array, filename?: string): Image {
  const prefix = bytes.subarray(0, 16);
  for (const plugin of plugins) {
    if (!accepts(plugin, prefix)) continue;
    if (!isReady(plugin, bytes)) {
      throw new Error(`The modules of the ${plugin.format} plugin are not loaded: use openImageAsync()`);
    }
    const image = openAndCheck(plugin, bytes);
    if (image) return image;
  }
  throw unidentified(filename);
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
