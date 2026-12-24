// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/PIL/{Image,ImageOps}.py, limited to what upstream uses
// (MIT-CMU, https://github.com/python-pillow/Pillow).

import { OSError, PyTypeError, ValueError } from '../engine/errors.ts';
import { labToRgb } from '../wasm/imagecodec.ts';
import type { ImageArray } from './types.ts';
import {
  type Mode, type PixelData, type Raster, bandNames, decompressionBombCheck, newRaster, pyRound,
} from './pillow_core.ts';
import { alphaCompositePixels, cropPixels, pastePixels } from './pillow_compose.ts';
import { convertFromPalette, convertPixels, convertTransparent, getBand, putBand } from './pillow_convert.ts';
import { type TagValue, ORIENTATION, bytesFromHex, latin1, loadExif, removeOrientation } from './pillow_exif.ts';
import { type Transpose, rotateBicubicExpand, transposePixels } from './pillow_geometry.ts';
import { type ResizeBox, resizeLanczos, resizeNearest } from './pillow_resize.ts';

export type Resampling = 'NEAREST' | 'LANCZOS';

/** ImagingPalette: 256 RGBA entries, of which `size` come from the file. */
export interface Palette {
  mode: 'RGB' | 'RGBA';
  size: number;
  rgba: Uint8Array;
}

export function newPalette(): Palette {
  const rgba = new Uint8Array(1024);
  for (let i = 3; i < 1024; i += 4) rgba[i] = 255;
  return { mode: 'RGB', size: 0, rgba };
}

const copyPalette = (palette: Palette): Palette => ({ ...palette, rgba: palette.rgba.slice() });

// ImageMode.getmode(mode).basemode
const BASE_MODES: Partial<Record<Mode, Mode>> = {
  P: 'P', RGB: 'RGB', RGBA: 'RGB', RGBa: 'RGB', RGBX: 'RGB', CMYK: 'RGB', YCbCr: 'RGB', LAB: 'RGB', PA: 'RGB',
};
const baseMode = (mode: Mode): Mode => BASE_MODES[mode] ?? 'L';

/** A color as Pillow accepts it: one number, or one value per band with optional alpha. */
export type Color = number | readonly number[];

/** getink() for the modes that upstream fills; returns one value per stored band. */
export function getInk(mode: Mode, color: Color): number[] {
  const bands = bandNames(mode).length;
  const clip = (v: number) => Math.min(255, Math.max(0, v));
  if (bands === 1) {
    const value = typeof color === 'number' ? color : color[0];
    if (typeof color !== 'number' && color.length !== 1) {
      throw new PyTypeError('color must be int or single-element tuple');
    }
    return [mode === 'L' || mode === 'P' || mode === '1' ? clip(value) : value];
  }
  if (typeof color === 'number') {
    return [color, color >> 8, color >> 16, color >> 24].slice(0, bands).map((v) => v & 255);
  }
  if (bands === 2) return [clip(color[0]), clip(color[1] ?? 255)];
  if (color.length !== 3 && color.length !== 4) {
    throw new PyTypeError('color must be int, or tuple of one, three or four elements');
  }
  return [color[0], color[1], color[2], color[3] ?? 255].slice(0, bands).map(clip);
}

/**
 * PIL.Image.Image. `info` uses Pillow's keys: bytes are Uint8Array, tuples are arrays and strings
 * (including iTXt) are strings. Pixels of opened files are decoded on first use or by `load()`.
 * Never modify `data` of an image that others may still use.
 */
export class Image {
  format: string | null = null;
  info = new Map<string, any>();
  /** Set for modes "P" and "PA" once the image is loaded. */
  palette: Palette | null = null;
  /** False only for an opened mode "P" file without a palette, which cannot be saved directly. */
  hasPalette = true;
  nFrames: number | undefined;
  isAnimated: boolean | undefined;
  protected raster: Raster | null;
  private exifCache: Map<number, TagValue> | undefined;

  constructor(
    public mode: Mode,
    public width: number,
    public height: number,
    data: PixelData | null = null,
  ) {
    this.raster = data && { mode, width, height, data };
  }

  /** Image.new() */
  static new(mode: Mode, width: number, height: number, color: Color = 0): Image {
    if (width < 0 || height < 0) throw new ValueError('Width and height must be >= 0');
    const { data } = newRaster(mode, width, height);
    const ink = getInk(mode, color);
    if (ink.every((v) => v === ink[0])) data.fill(ink[0]);
    else for (let i = 0; i < data.length; i++) data[i] = ink[i % ink.length];
    return Image.fromRaster({ mode, width, height, data });
  }

  /** Wraps pixels without copying them. */
  static fromRaster(raster: Raster): Image {
    const image = new Image(raster.mode, raster.width, raster.height, raster.data);
    if (raster.mode === 'P' || raster.mode === 'PA') image.palette = newPalette();
    return image;
  }

  /** Image.fromarray(): uint8 with 1 to 4 channels, or int32/float32 with 1. Does not copy the pixels. */
  static fromArray(array: ImageArray<Uint8Array> | ImageArray<Int32Array> | ImageArray<Float32Array>): Image {
    const { data, width, height, channels } = array;
    let mode: Mode | undefined;
    if (data instanceof Uint8Array) mode = ([undefined, 'L', 'LA', 'RGB', 'RGBA'] as const)[channels];
    else if (channels === 1) mode = data instanceof Int32Array ? 'I' : 'F';
    if (!mode) {
      const type = data instanceof Uint8Array ? '|u1' : data instanceof Int32Array ? '<i4' : '<f4';
      throw new PyTypeError(`Cannot handle this data type: (1, 1, ${channels}), ${type}`);
    }
    return Image.fromRaster({ mode, width, height, data });
  }

  get size(): [number, number] {
    return [this.width, this.height];
  }

  getBands(): readonly string[] {
    return bandNames(this.mode);
  }

  /** Decodes the pixels of an opened file; opened files override this. */
  load(): Raster {
    if (!this.raster) throw new OSError('cannot load this image');
    return this.raster;
  }

  /** Checks an opened file without decoding its pixels. */
  verify(): void {}

  /** The pixels, without a copy. See `Raster` for the layout. */
  get data(): PixelData {
    return this.load().data;
  }

  /** numpy.array(image) without a copy. Not for mode "1", which NumPy sees as booleans. */
  toArray(): ImageArray<PixelData> {
    const { data, width, height, mode } = this.load();
    return { data, width, height, channels: bandNames(mode).length };
  }

  /** numpy.array(image) without a copy, for modes with 8-bit bands. */
  toUint8Array(): ImageArray<Uint8Array> {
    const array = this.toArray();
    if (!(array.data instanceof Uint8Array)) throw new TypeError(`Mode ${this.mode} does not have 8-bit bands`);
    return array as ImageArray<Uint8Array>;
  }

  /** Image._new(): keeps `info` and the palette but not the format. */
  private derive(raster: Raster): Image {
    const image = Image.fromRaster(raster);
    if (image.palette && this.palette) image.palette = copyPalette(this.palette);
    image.info = new Map(this.info);
    return image;
  }

  copy(): Image {
    const raster = this.load();
    return this.derive({ ...raster, data: raster.data.slice() });
  }

  private coreConvert(raster: Raster, mode: Mode): Raster {
    if (raster.mode !== 'P' && raster.mode !== 'PA') return convertPixels(raster, mode);
    if (raster.mode === mode) return { ...raster, data: raster.data.slice() };
    return convertFromPalette(raster, mode, (this.palette ?? newPalette()).rgba);
  }

  /** Image.convert(mode), for the modes listed in pillow_convert.ts. */
  convert(mode: Mode): Image {
    const raster = this.load();
    if (mode === this.mode) return this.copy();
    let newTransparency: Color | undefined;
    let dropTransparency = false;
    if (this.info.has('transparency')) {
      const t = this.info.get('transparency');
      const isByteString = t instanceof Uint8Array;
      if (
        (['1', 'L', 'I', 'I;16'].includes(this.mode) && (mode === 'LA' || mode === 'RGBA')) ||
        (this.mode === 'RGB' && ['La', 'LA', 'RGBa', 'RGBA'].includes(mode))
      ) {
        const image = this.derive(convertTransparent(raster, mode, t));
        image.info.delete('transparency');
        return image;
      }
      if (['L', 'RGB', 'P'].includes(this.mode) && (mode === 'L' || mode === 'RGB')) {
        // "Palette images with Transparency expressed in bytes should be converted to RGBA images"
        if (isByteString) dropTransparency = true;
        else {
          const pixel = newRaster(this.mode, 1, 1);
          pixel.data.set(getInk(this.mode, t));
          const { data } = this.coreConvert(pixel, mode);
          newTransparency = mode === 'L' ? data[0] : [...data];
        }
      } else if (this.mode === 'P' && (mode === 'LA' || mode === 'PA' || mode === 'RGBA')) {
        dropTransparency = true;
        const palette = (this.palette ??= newPalette());
        // putpalettealphas() and putpalettealpha() change this image's own palette.
        if (isByteString) {
          if (t.length > 256) throw new ValueError('index outside palette');
          for (let i = 0; i < t.length; i++) palette.rgba[i * 4 + 3] = t[i];
        } else if (typeof t === 'number') {
          if (t < 0 || t >= 256) throw new ValueError('index outside palette');
          palette.rgba[t * 4 + 3] = 0;
        } else {
          throw new ValueError('Transparency for P mode should be bytes or int');
        }
        palette.mode = 'RGBA';
      }
    }
    if (this.mode === 'LAB' && (mode === 'RGB' || mode === 'RGBA')) {
      // ImageCms makes a new image, so only the output profile remains in `info`.
      const result = labToRgb(raster, mode);
      const image = Image.fromRaster(result.raster);
      image.info.set('icc_profile', result.profile);
      return image;
    }
    const image = this.derive(this.convertWithFallback(raster, mode));
    if (dropTransparency) image.info.delete('transparency');
    if (newTransparency !== undefined) image.info.set('transparency', newTransparency);
    return image;
  }

  private convertWithFallback(raster: Raster, mode: Mode): Raster {
    try {
      return this.coreConvert(raster, mode);
    } catch (error) {
      const base = baseMode(raster.mode);
      if (!(error instanceof ValueError) || base === raster.mode) throw error;
      return this.coreConvert(this.coreConvert(raster, base), mode);
    }
  }

  /** Image.crop((left, upper, right, lower)); areas outside the image are zero. */
  crop(box: readonly [number, number, number, number]): Image {
    const [left, upper, right, lower] = box;
    if (left === 0 && upper === 0 && right === this.width && lower === this.height) return this.copy();
    if (right < left) throw new ValueError("Coordinate 'right' is less than 'left'");
    if (lower < upper) throw new ValueError("Coordinate 'lower' is less than 'upper'");
    const raster = this.load();
    const [x0, y0, x1, y1] = box.map(pyRound);
    decompressionBombCheck(Math.abs(x1 - x0), Math.abs(y1 - y0));
    return this.derive(cropPixels(raster, x0, y0, x1, y1));
  }

  /** Image.resize() without reducing_gap. LANCZOS needs 8-bit bands; NEAREST has no box. */
  resize(width: number, height: number, resample: Resampling, box?: ResizeBox): Image {
    const isWhole = !box || (box[0] === 0 && box[1] === 0 && box[2] === this.width && box[3] === this.height);
    if (this.width === width && this.height === height && isWhole) return this.copy();
    const filter = this.mode === '1' || this.mode === 'P' ? 'NEAREST' : resample;
    if (filter !== 'NEAREST' && (this.mode === 'LA' || this.mode === 'RGBA')) {
      return this.convert(this.mode === 'LA' ? 'La' : 'RGBa')
        .resize(width, height, filter, box)
        .convert(this.mode);
    }
    const raster = this.load();
    if (width < 1 || height < 1) throw new ValueError('height and width must be > 0');
    if (filter === 'NEAREST') {
      if (!isWhole) throw new TypeError('NEAREST with a box is not supported');
      return this.derive(resizeNearest(raster, width, height));
    }
    return this.derive(resizeLanczos(raster, width, height, box));
  }

  /**
   * Image.thumbnail((width, height), LANCZOS), as a new image. For an image of four times the size or more, Pillow
   * first averages blocks of pixels (`reducing_gap`). That is not copied, so such pixels can differ slightly.
   */
  thumbnail(width: number, height: number): Image {
    if (width >= this.width && height >= this.height) return this.copy();
    const aspect = this.width / this.height;
    const nearest = (value: number, difference: (n: number) => number): number => {
      const [low, high] = [Math.floor(value), Math.ceil(value)];
      return Math.max(1, difference(high) < difference(low) ? high : low);
    };
    let [x, y] = [width, height];
    if (width / height >= aspect) x = nearest(height * aspect, (n) => Math.abs(aspect - n / height));
    else y = nearest(width / aspect, (n) => (n === 0 ? 0 : Math.abs(aspect - width / n)));
    return this.resize(x, y, 'LANCZOS');
  }

  transpose(method: Transpose): Image {
    return this.derive(transposePixels(this.load(), method));
  }

  /** Image.rotate(angle, resample=BICUBIC, expand=True), for images with 8-bit bands. */
  rotateBicubicExpand(angle: number): Image {
    // Python's angle % 360.0: adding 360 to a positive remainder would change its last digits.
    let degrees = angle % 360;
    if (degrees < 0) degrees += 360;
    if (degrees === 0) return this.copy();
    if (degrees === 180) return this.transpose('ROTATE_180');
    if (degrees === 90 || degrees === 270) return this.transpose(degrees === 90 ? 'ROTATE_90' : 'ROTATE_270');
    if (this.mode === 'LA' || this.mode === 'RGBA') {
      const premultiplied = this.convert(this.mode === 'LA' ? 'La' : 'RGBa');
      return premultiplied.derive(rotateBicubicExpand(premultiplied.load(), degrees)).convert(this.mode);
    }
    return this.derive(rotateBicubicExpand(this.load(), degrees));
  }

  /** Image.paste(image, (x, y), mask); changes this image. The mask must have mode "L". */
  paste(image: Image, x = 0, y = 0, mask?: Image): void {
    let source = image;
    source.load();
    if (this.mode !== source.mode && !(this.mode === 'RGB' && ['LA', 'RGBA', 'RGBa'].includes(source.mode))) {
      source = source.convert(this.mode);
    }
    let raster = source.load();
    // Pillow stores these modes in four bytes like RGB and pastes their colors unchanged.
    if (this.mode === 'RGB' && raster.mode !== 'RGB') {
      raster = convertPixels(raster.mode === 'LA' ? raster : { ...raster, mode: 'RGBA' }, 'RGB');
    }
    pastePixels(this.load(), raster, x, y, mask?.load());
  }

  /** Image.alpha_composite(image, dest); changes this image. */
  alphaCompositeInPlace(image: Image, x = 0, y = 0): void {
    const background = this.crop([x, y, x + image.width, y + image.height]);
    this.paste(alphaComposite(background, image), x, y);
  }

  getChannel(channel: number | string): Image {
    const bands = this.getBands();
    const index = typeof channel === 'number' ? channel : bands.indexOf(channel);
    if (typeof channel === 'string' && index < 0) {
      throw new ValueError(`The image has no channel "${channel}"`);
    }
    return this.derive(getBand(this.load(), index, bands.length));
  }

  split(): Image[] {
    if (this.getBands().length === 1) return [this.copy()];
    return this.getBands().map((_, i) => this.getChannel(i));
  }

  /** Image.putalpha(image) for RGBA and LA images; changes this image. The argument must have mode "L". */
  putAlpha(alpha: Image): void {
    if (alpha.mode !== 'L' || (this.mode !== 'RGBA' && this.mode !== 'LA')) {
      throw new ValueError('illegal image mode');
    }
    const bands = this.getBands().length;
    putBand(this.load(), alpha.load(), bands - 1, bands);
  }

  /** Image.getextrema() for images with one band. */
  getExtrema(): [number, number] {
    const { data } = this.load();
    let min = data[0];
    let max = data[0];
    for (let i = 1; i < data.length; i++) {
      if (data[i] < min) min = data[i];
      if (data[i] > max) max = data[i];
    }
    return [min, max];
  }

  /** Tags from the file itself when `info` has no EXIF data; TIFF files override this. */
  protected ownOrientation(): TagValue | undefined {
    return undefined;
  }

  /** Image.getexif().get(274), or undefined when there is no orientation. */
  getOrientation(): TagValue | undefined {
    if (!this.exifCache) {
      // Pillow marks the data as loaded first, so a second call after an error finds nothing.
      const cache = (this.exifCache = new Map<number, TagValue>());
      const raw = this.info.get('Raw profile type exif');
      const exif = this.info.get('exif');
      let value: TagValue | undefined;
      if (exif !== undefined && exif !== null) value = loadExif(exif)?.get(ORIENTATION);
      else if (raw !== undefined) {
        value = loadExif(bytesFromHex(String(raw).split('\n').slice(3).join('')))?.get(ORIENTATION);
      } else {
        value = this.ownOrientation();
      }
      if (value === undefined) {
        const xmp = this.info.get('XML:com.adobe.xmp') || this.info.get('xmp');
        if (xmp?.length) {
          const text = xmp instanceof Uint8Array ? latin1(xmp) : String(xmp);
          const match = /tiff:Orientation(="|>)([0-9])/.exec(text);
          if (match) value = Number(match[2]);
        }
      }
      if (Array.isArray(value) && value.length === 1) value = value[0];
      if (value !== undefined) cache.set(ORIENTATION, value);
    }
    return this.exifCache.get(ORIENTATION);
  }

  protected resetExif(): void {
    this.exifCache = undefined;
  }

  /** Removes the orientation from the EXIF cache and from `info`, as ImageOps.exif_transpose() does. */
  protected clearOrientation(): void {
    if (this.getOrientation() === undefined) return;
    this.exifCache!.delete(ORIENTATION);
    const exif = this.info.get('exif');
    const raw = this.info.get('Raw profile type exif');
    if (exif instanceof Uint8Array) this.info.set('exif', removeOrientation(exif));
    else if (raw !== undefined) {
      const data = removeOrientation(bytesFromHex(String(raw).split('\n').slice(3).join('')));
      const hex = Array.from(data, (v) => v.toString(16).padStart(2, '0')).join('');
      this.info.set('Raw profile type exif', `\nexif\n${String(data.length).padStart(8)}\n${hex}\n`);
    }
    for (const key of ['XML:com.adobe.xmp', 'xmp']) {
      const value = this.info.get(key);
      if (value === undefined) continue;
      const strip = (text: string) =>
        text.replace(/tiff:Orientation="([0-9])"/g, '').replace(/<tiff:Orientation>([0-9])<\/tiff:Orientation>/g, '');
      this.info.set(
        key,
        value instanceof Uint8Array ? Uint8Array.from(strip(latin1(value)), (c) => c.charCodeAt(0)) : strip(value),
      );
    }
  }

  /** ImageOps.exif_transpose(image): always returns a new image. */
  exifTranspose(): Image {
    this.load();
    const method = orientationMethod(this.getOrientation());
    if (!method) return this.copy();
    const image = this.transpose(method);
    image.clearOrientation();
    return image;
  }
}

export function orientationMethod(orientation: TagValue | undefined): Transpose | undefined {
  const methods: Record<number, Transpose> = {
    2: 'FLIP_LEFT_RIGHT', 3: 'ROTATE_180', 4: 'FLIP_TOP_BOTTOM', 5: 'TRANSPOSE',
    6: 'ROTATE_270', 7: 'TRANSVERSE', 8: 'ROTATE_90',
  };
  return typeof orientation === 'number' ? methods[orientation] : undefined;
}

/** Image.alpha_composite(background, overlay) */
export function alphaComposite(background: Image, overlay: Image): Image {
  const image = Image.fromRaster(alphaCompositePixels(background.load(), overlay.load()));
  image.info = new Map(background.info);
  return image;
}

/** Image.composite(image1, image2, mask): shows `image1` where the "L" mask is 255. */
export function composite(image1: Image, image2: Image, mask: Image): Image {
  const image = image2.copy();
  image.paste(image1, 0, 0, mask);
  return image;
}
