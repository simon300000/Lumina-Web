// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/PIL/{JpegImagePlugin,MpoImagePlugin}.py
// (MIT-CMU, https://github.com/python-pillow/Pillow). Only the first image of an MPO file is available.

import { PyError } from './types.ts';
import {
  ByteReader, type TagValue, TiffDirectory, byteAt, i16be, i32be, i16le, i32le, loadExif, safeRead, startsWith,
} from './pillow_exif.ts';
import { ImageFile, type ImagePlugin } from './pillow_file.ts';

const SOF_MARKERS = new Set([
  0xffc0, 0xffc1, 0xffc2, 0xffc3, 0xffc5, 0xffc6, 0xffc7, 0xffc9, 0xffca, 0xffcb, 0xffcd, 0xffce, 0xffcf, 0xffde,
]);
const SKIP_MARKERS = new Set([0xffc4, 0xffcc, 0xffda, 0xffdc, 0xffdd, 0xffdf]);
const PROGRESSIVE_MARKERS = new Set([0xffc2, 0xffc6, 0xffca, 0xffce]);

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/**
 * Pillow first tries `float(value[0]) / value[1]`. That works for byte strings, and rejects the whole file
 * (IndexError) when they or strings are too short. NaN stands for its other errors, which mean 72 dpi.
 */
function resolutionValue(value: TagValue): number {
  if (typeof value === 'number') return value;
  if (value instanceof Uint8Array) {
    const denominator = byteAt(value, 1);
    return denominator === 0 ? NaN : value[0] / denominator;
  }
  if (typeof value === 'string' && (value === '' || (/^[0-9]/.test(value) && value.length < 2))) {
    throw new PyError('IndexError', 'string index out of range');
  }
  return NaN;
}

class JpegImageFile extends ImageFile {
  private hasMode = false;
  private iccParts: Uint8Array[] = [];
  private app1: Uint8Array[] = [];

  constructor(bytes: Uint8Array) {
    super(bytes);
    this.format = 'JPEG';
    const { fp } = this;
    if (!jpegPlugin.accept(fp.read(3))) throw new PyError('SyntaxError', 'not a JPEG file');
    let s: Uint8Array = Uint8Array.of(0xff);
    while (s.length) {
      if (s[0] !== 0xff) {
        s = fp.read(1);
        continue;
      }
      const next = fp.read(1);
      if (!next.length) break;
      const marker = 0xff00 | next[0];
      if (marker >= 0xffc0 && marker <= 0xfffe) {
        this.readMarker(marker);
        if (marker === 0xffda) {
          this.tiles = [
            {
              codec: { name: 'jpeg', rawMode: this.mode === 'CMYK' ? 'CMYK;I' : this.mode, jpegMode: '' },
              extents: [0, 0, this.width, this.height],
              offset: 0,
            },
          ];
          break;
        }
        s = fp.read(1);
      } else if (marker === 0xffff) {
        s = Uint8Array.of(0xff);
      } else if (marker === 0xff00) {
        s = fp.read(1);
      } else {
        throw new PyError('SyntaxError', 'no marker found');
      }
    }
    this.readDpiFromExif();
    if (!this.hasMode || Math.min(this.width, this.height) <= 0) {
      throw new PyError('SyntaxError', 'not identified by this driver');
    }
    this.detectMpo();
  }

  private readMarker(marker: number): void {
    const isApp = marker >= 0xffe0 && marker <= 0xffef;
    const isSof = SOF_MARKERS.has(marker);
    if (!isApp && !isSof && marker !== 0xfffe && marker !== 0xffdb && !SKIP_MARKERS.has(marker)) return;
    const n = i16be(this.fp.read(2)) - 2;
    const s = safeRead(this.fp, n);
    if (isApp) this.readApp(marker, s, n);
    else if (isSof) this.readSof(marker, s);
    else if (marker === 0xfffe) this.info.set('comment', s.slice());
    else if (marker === 0xffdb) {
      for (let at = 0; at < s.length; ) {
        const length = 1 + (s[at] >> 4 === 0 ? 1 : 2) * 64;
        if (s.length - at < length) throw new PyError('SyntaxError', 'bad quantization table marker');
        at += length;
      }
    }
  }

  private readApp(marker: number, s: Uint8Array, n: number): void {
    const { info } = this;
    if (marker === 0xffe1) this.app1.push(s);
    if (marker === 0xffe0 && startsWith(s, 'JFIF')) {
      const version = i16be(s, 5);
      info.set('jfif', version);
      info.set('jfif_version', [version >> 8, version & 255]);
      if (s.length >= 12) {
        const density = [i16be(s, 8), i16be(s, 10)];
        if (s[7] === 1) info.set('dpi', density);
        else if (s[7] === 2) info.set('dpi', density.map((d) => d * 2.54));
        info.set('jfif_unit', s[7]);
        info.set('jfif_density', density);
      }
    } else if (marker === 0xffe1 && startsWith(s, 'Exif\0\0')) {
      const exif = info.get('exif') as Uint8Array | undefined;
      info.set('exif', exif ? concat([exif, s.subarray(6)]) : s.slice());
    } else if (marker === 0xffe1 && startsWith(s, 'http://ns.adobe.com/xap/1.0/\0')) {
      info.set('xmp', s.slice(s.indexOf(0) + 1));
    } else if (marker === 0xffe2 && startsWith(s, 'FPXR\0')) {
      info.set('flashpix', s.slice());
    } else if (marker === 0xffe2 && startsWith(s, 'ICC_PROFILE\0')) {
      this.iccParts.push(s);
    } else if (marker === 0xffed && startsWith(s, 'Photoshop 3.0\0')) {
      this.readPhotoshop(s);
    } else if (marker === 0xffee && startsWith(s, 'Adobe')) {
      info.set('adobe', i16be(s, 5));
      if (s.length > 11) info.set('adobe_transform', s[11]);
    } else if (marker === 0xffe2 && startsWith(s, 'MPF\0')) {
      info.set('mp', s.slice(4));
      info.set('mpoffset', this.fp.position - n + 4);
    }
  }

  /** Upstream never reads the blocks, but a damaged block can make Pillow reject the file. */
  private readPhotoshop(s: Uint8Array): void {
    const blocks = new Map<number, Uint8Array>();
    this.info.set('photoshop', blocks);
    let offset = 14;
    try {
      while (startsWith(s.subarray(offset), '8BIM')) {
        offset += 4;
        const code = i16be(s, offset);
        offset += 2;
        offset += 1 + byteAt(s, offset);
        offset += offset & 1;
        const size = i32be(s, offset);
        offset += 4;
        const data = s.subarray(offset, offset + size);
        // ResolutionInfo must be complete.
        if (code === 0x03ed) i16be(data, 12);
        blocks.set(code, data.slice());
        offset += size;
        offset += offset & 1;
      }
    } catch (error) {
      if (!(error instanceof PyError && error.pyType === 'struct.error')) throw error;
    }
  }

  private readSof(marker: number, s: Uint8Array): void {
    this.width = i16be(s, 3);
    this.height = i16be(s, 1);
    const bits = byteAt(s, 0);
    if (bits !== 8) throw new PyError('SyntaxError', `cannot handle ${bits}-bit layers`);
    const layers = byteAt(s, 5);
    const mode = ({ 1: 'L', 3: 'RGB', 4: 'CMYK' } as const)[layers];
    if (!mode) throw new PyError('SyntaxError', `cannot handle ${layers}-layer images`);
    this.mode = mode;
    this.hasMode = true;
    if (PROGRESSIVE_MARKERS.has(marker)) {
      this.info.set('progressive', 1);
      this.info.set('progression', 1);
    }
    if (this.iccParts.length) {
      const parts = this.iccParts.sort(compareBytes);
      const complete = byteAt(parts[0], 13) === parts.length;
      this.info.set('icc_profile', complete ? concat(parts.map((part) => part.subarray(14))) : null);
      this.iccParts = [];
    }
    // Every layer needs three bytes.
    if (s.length > 6 && (s.length - 6) % 3) throw new PyError('IndexError', 'index out of range');
  }

  private readDpiFromExif(): void {
    const exif = this.info.get('exif') as Uint8Array | undefined;
    if (this.info.has('dpi') || !exif) return;
    let dpi = 72;
    try {
      // This is also the first use of the EXIF data: after an error here, later reads find no orientation.
      this.getOrientation();
      const directory = loadExif(exif);
      const unit = directory?.get(0x0128);
      const resolution = directory?.get(0x011a);
      if (unit !== undefined && resolution !== undefined) {
        const value = resolutionValue(resolution);
        if (Number.isFinite(value)) dpi = unit === 3 ? value * 2.54 : value;
      }
    } catch (error) {
      if (!(error instanceof PyError && (error.pyType === 'SyntaxError' || error.pyType === 'struct.error'))) {
        throw error;
      }
    }
    this.info.set('dpi', [dpi, dpi]);
  }

  /** jpeg_factory(): changes the format to MPO when the file lists several images. */
  private detectMpo(): void {
    const data = this.info.get('mp') as Uint8Array | undefined;
    if (!data) return;
    const fp = new ByteReader(data);
    const head = fp.read(8);
    let directory: TiffDirectory;
    try {
      directory = new TiffDirectory(head);
      fp.seek(Number(directory.next));
      directory.load(fp);
    } catch {
      return; // malformed: treated as a JPEG file
    }
    const count = directory.get(0xb001);
    const entries = directory.get(0xb002);
    if (typeof count !== 'number' || !(entries instanceof Uint8Array)) return;
    const big = startsWith(head, 'MM\0*');
    for (let i = 0; i < count; i++) {
      // A missing entry or an unknown image format also makes the index malformed.
      if ((i + 1) * 16 > entries.length) return;
      const attribute = big ? i32be(entries, i * 16) : i32le(entries, i * 16);
      if ((attribute >>> 24) & 7) return;
      if (big) i16be(entries, i * 16 + 14);
      else i16le(entries, i * 16 + 14);
    }
    if (count <= 1) return;
    // Ultra HDR images stay JPEG files.
    const marker = ' hdrgm:Version="';
    const contains = (s: Uint8Array) => {
      for (let at = s.indexOf(32); at >= 0; at = s.indexOf(32, at + 1)) {
        if (startsWith(s.subarray(at), marker)) return true;
      }
      return false;
    };
    if (this.app1.some(contains)) return;
    this.format = 'MPO';
    this.nFrames = count;
    this.isAnimated = true;
    this.info.delete('mpoffset');
  }
}

export const jpegPlugin: ImagePlugin = {
  format: 'JPEG',
  accept: (prefix) => startsWith(prefix, '\xff\xd8\xff'),
  open: (bytes) => new JpegImageFile(bytes),
};
