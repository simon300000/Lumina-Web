// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Follows pillow-heif 1.9.0 (BSD-3-Clause, https://github.com/bigcat88/pillow_heif).

/**
 * HEIF files with libheif 1.23.7 and libde265 1.1.3, read like the Pillow plugin of pillow-heif 1.9.0.
 * `native/wasm/heif/build.sh` writes the module to build/wasm/heif/. It is only loaded when a HEIF file is
 * opened, has no AV1 decoder, and should be used in compute Workers.
 *
 * `openHeif` reads the headers and throws the errors of `HeifFile(...)`. The plugin turns OSError,
 * ValueError, SyntaxError, RuntimeError and EOFError from it into SyntaxError, so that Pillow tries the next
 * format. Errors from `load()` are passed on unchanged.
 */
import { EOFError, IndexError, MemoryError, PySyntaxError, RuntimeError, ValueError } from "../engine/errors";
import { type EmscriptenModule, loadWasm } from "./loader";

export interface HeifModule extends EmscriptenModule {
  UTF8ToString(pointer: number): string;
  _hf_version(): number;
  _hf_error(): number;
  _hf_new(): number;
  _hf_delete(file: number): void;
  _hf_load(file: number, bytes: number, size: number): number;
  _hf_count(file: number): number;
  _hf_info(file: number, index: number, out: number): number;
  _hf_buffer(file: number): number;
  _hf_buffer_size(file: number): number;
  _hf_type(file: number): number;
  _hf_content_type(file: number): number;
  _hf_metadata(file: number, index: number, block: number): number;
  _hf_check(file: number, index: number): number;
  _hf_color_profile(file: number, index: number, out: number): number;
  _hf_decode(file: number, index: number, out: number): number;
}

export const loadHeif = () => loadWasm<HeifModule>("heif");

const BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1"]);

/** `_is_supported_heif`. It does not accept avif and avis. */
export function isSupportedHeif(prefix: Uint8Array): boolean {
  const text = String.fromCharCode(...prefix.subarray(4, 12));
  return text.startsWith("ftyp") && BRANDS.has(text.slice(4));
}

/** A value of `info`: bytes are Uint8Array, and dicts are plain objects. */
export type HeifInfoValue =
  | boolean | number | string | null | Uint8Array | HeifInfoValue[] | { [key: string]: HeifInfoValue };

export interface HeifImage {
  width: number;
  height: number;
  mode: "L" | "I;16" | "RGB" | "RGBA" | "RGBa";
  /**
   * Pillow's `info` without `thumbnails`, `depth_images`, `aux`, `tiling`, `heif`, `entity_groups`,
   * `pixel_aspect_ratio` and the HDR values. Lumina does not use them.
   */
  info: Map<string, HeifInfoValue>;
}

export interface HeifPixels {
  /** The size can change during decoding. */
  width: number;
  height: number;
  /** Packed rows. 16-bit values for `I;16`. */
  data: Uint8Array | Uint16Array;
}

const NCLX = [
  "color_primaries", "transfer_characteristics", "matrix_coefficients", "full_range_flag",
  "color_primary_red_x", "color_primary_red_y", "color_primary_green_x", "color_primary_green_y",
  "color_primary_blue_x", "color_primary_blue_y", "color_primary_white_x", "color_primary_white_y",
];

export class HeifFile {
  readonly images: HeifImage[] = [];
  /** The frame that Pillow shows. */
  readonly primaryIndex: number;

  constructor(private readonly module: HeifModule, private readonly bytes: Uint8Array) {
    this.use((file) => {
      for (let index = 0; index < module._hf_count(file); index++) this.images.push(this.readImage(file, index));
    });
    // HeifFile.__init__ keeps 0 when no image is primary.
    this.primaryIndex = Math.max(0, this.images.findLastIndex((image) => image.info.get("primary") === true));
    // The plugin reads the primary image, outside its own `try`; Pillow then tries the next format.
    if (!this.images.length) throw new IndexError("invalid image index: 0");
  }

  /** Decodes the pixels of one image. Nothing stays in WebAssembly memory. */
  load(index = this.primaryIndex): HeifPixels {
    return this.use((file) => this.withBuffer(20, (out) => {
      this.check(this.module._hf_decode(file, index, out));
      const [width, height, stride, size, address] = this.read(out, 20, Uint32Array);
      const row = width * { L: 1, "I;16": 1, RGB: 3, RGBA: 4, RGBa: 4 }[this.images[index].mode] * size;
      const data = new Uint8Array(row * height);
      const heap = this.module.HEAPU8;
      for (let y = 0; y < height; y++) {
        const start = address + y * stride;
        data.set(heap.subarray(start, start + row), y * row);
      }
      return { width, height, data: size === 2 ? new Uint16Array(data.buffer) : data };
    }));
  }

  private use<T>(body: (file: number) => T): T {
    const { module, bytes } = this;
    const file = module._hf_new() >>> 0;
    if (!file) throw new MemoryError("");
    try {
      const input = module._malloc(Math.max(1, bytes.length)) >>> 0;
      if (!input) throw new MemoryError("");
      module.HEAPU8.set(bytes, input);
      this.check(module._hf_load(file, input, bytes.length));
      return body(file);
    } finally {
      module._hf_delete(file);
    }
  }

  /** check_error() */
  private check(status: number): void {
    if (!status) return;
    if (status === 5) throw new MemoryError("");
    const message = this.module.UTF8ToString(this.module._hf_error());
    throw new [EOFError, ValueError, PySyntaxError, RuntimeError][status - 1](message);
  }

  private withBuffer<T>(size: number, body: (pointer: number) => T): T {
    const pointer = this.module._malloc(size) >>> 0;
    if (!pointer) throw new MemoryError("");
    try {
      return body(pointer);
    } finally {
      this.module._free(pointer);
    }
  }

  private read<T>(pointer: number, size: number, type: new (buffer: ArrayBuffer) => T): T {
    return new type(this.module.HEAPU8.buffer.slice(pointer, pointer + size));
  }

  private buffer(file: number): Uint8Array {
    const start = this.module._hf_buffer(file) >>> 0;
    return this.module.HEAPU8.slice(start, start + (this.module._hf_buffer_size(file) >>> 0));
  }

  private readImage(file: number, index: number): HeifImage {
    const { module } = this;
    const [width, height, channels, bits, premultiplied, primary, chroma, blocks] = this.withBuffer(32, (out) => {
      this.check(module._hf_info(file, index, out));
      return this.read(out, 32, Int32Array);
    });
    const metadata: { type: string; content_type: string; data: Uint8Array }[] = [];
    for (let block = 0; block < blocks; block++) {
      const status = module._hf_metadata(file, index, block);
      if (status < 0) continue;
      this.check(status);
      metadata.push({
        type: latin1(module, module._hf_type(file)),
        content_type: latin1(module, module._hf_content_type(file)),
        data: this.buffer(file),
      });
    }
    this.check(module._hf_check(file, index));
    const info = new Map<string, HeifInfoValue>([
      ["primary", primary !== 0],
      ["bit_depth", bits],
      ["exif", retrieveExif(metadata)],
      ["metadata", metadata.filter(({ type }) => type !== "Exif" && type !== "mime")],
    ]);
    const xmp = metadata.filter(({ type }) => type === "mime").find(({ data }) => data.length)?.data;
    if (xmp) info.set("xmp", xmp);
    const subsampling = { 1: 420, 2: 422, 3: 444 }[chroma];
    if (subsampling) info.set("chroma", subsampling);

    const profile = this.withBuffer(13 * 8, (out) => {
      this.check(module._hf_color_profile(file, index, out));
      return this.read(out, 13 * 8, Float64Array);
    });
    if (profile[0] === 1) {
      info.set("nclx_profile", Object.fromEntries(NCLX.map((name, i) => [name, profile[i + 1]])));
    } else if (profile[0]) {
      info.set("icc_profile", this.buffer(file));
      info.set("icc_profile_type", profile[0] === 2 ? "rICC" : "prof");
    }
    info.set("original_orientation", setOrientation(info));
    const mode = channels === 1 ? (bits > 8 ? "I;16" : "L") : channels === 3 ? "RGB" : premultiplied ? "RGBa" : "RGBA";
    return { width, height, mode, info };
  }
}

/** `HeifFile(fp, convert_hdr_to_8bit=True, hdr_to_16bit=True, remove_stride=False)` */
export const openHeif = (module: HeifModule, bytes: Uint8Array) => new HeifFile(module, bytes);

function latin1(module: HeifModule, pointer: number): string {
  const end = module.HEAPU8.indexOf(0, pointer);
  return Array.from(module.HEAPU8.subarray(pointer, end), (byte) => String.fromCharCode(byte)).join("");
}

/** `_retrieve_exif` */
function retrieveExif(metadata: readonly { type: string; data: Uint8Array }[]): Uint8Array | null {
  for (const { type, data } of metadata) {
    if (type !== "Exif") continue;
    let skip = 0;
    for (const byte of data.subarray(0, 4)) skip = skip * 256 + byte;
    skip += 4;
    if (data.length - skip <= 4) skip = 4;
    else if (skip >= 6 && String.fromCharCode(...data.subarray(skip - 6, skip)) === "Exif\0\0") skip -= 6;
    const exif = data.slice(skip);
    if (exif.length) return exif;
  }
  return null;
}

/** `set_orientation`: sets the orientation in EXIF to 1, removes it from XMP, and returns the old value. */
export function setOrientation(info: Map<string, HeifInfoValue>): number | null {
  const exif = info.get("exif");
  let original: number | null = null;
  if (exif instanceof Uint8Array && exif.length) {
    const start = String.fromCharCode(...exif.subarray(0, 6)) === "Exif\0\0" ? 6 : 0;
    const tiff = new DataView(exif.buffer, exif.byteOffset + start, exif.length - start);
    try {
      const little = tiff.getUint8(0) === 0x49 && tiff.getUint8(1) === 0x49;
      const directory = tiff.getUint32(4, little);
      const count = tiff.getUint16(directory, little);
      for (let i = 0; i < count; i++) {
        const entry = directory + 2 + 12 * i;
        if (tiff.getUint16(entry, little) !== 274) continue;
        const value = tiff.getUint16(entry + 8, little);
        if (value === 1) continue;
        original = value;
        const changed = exif.slice();
        new DataView(changed.buffer).setUint16(start + entry + 8, 1, little);
        info.set("exif", changed);
        break;
      }
    } catch (error) {
      // struct.error for damaged EXIF data, which Python ignores.
      if (!(error instanceof RangeError)) throw error;
    }
  }
  const xmp = xmpOrientation(info, original);
  return xmp || original;
}

/** `_get_orientation_xmp` with reset=True */
function xmpOrientation(info: Map<string, HeifInfoValue>, exifOrientation: number | null): number | null {
  const xmp = info.get("xmp");
  let orientation = 1;
  if (xmp instanceof Uint8Array && xmp.length) {
    const end = xmp.lastIndexOf(0); // rsplit(b"\0", 1)
    const body = end < 0 ? xmp : xmp.subarray(0, end);
    if (body.length) {
      let text: string;
      let utf8 = true;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
      } catch {
        utf8 = false;
        text = Array.from(body, (byte) => String.fromCharCode(byte)).join("");
      }
      const match = /tiff:Orientation(?:="|>)([0-9])/.exec(text);
      if (match) {
        orientation = Number(match[1]);
        text = text
          .replace(/tiff:Orientation="([0-9])"/g, "")
          .replace(/<tiff:Orientation>([0-9])<\/tiff:Orientation>/g, "");
      }
      if (!utf8 || orientation !== 1) {
        const encoded = new TextEncoder().encode(text);
        const changed = new Uint8Array(encoded.length + (end < 0 ? 0 : 1));
        changed.set(encoded);
        info.set("xmp", changed);
      }
    }
  }
  return exifOrientation === null && orientation !== 1 ? orientation : null;
}
