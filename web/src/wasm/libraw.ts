// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Follows rawpy 0.28.0 (MIT, https://github.com/letmaik/rawpy).

/**
 * rawpy 0.28.0 with LibRaw 0.22.2, for the parameters that Lumina uses. `native/wasm/libraw/build.sh`
 * writes the module to build/wasm/libraw/. It is only loaded when a RAW file is decoded. Use it in
 * compute Workers: decoding takes seconds and cannot be interrupted, except by ending the Worker.
 *
 *   const libraw = await loadLibRaw();
 *   const rgb = withRaw(libraw, bytes, (raw) => raw.postprocess({ useCameraWb: true, outputBps: 8 }));
 */
import { BuiltinError, OSError, registerError, RuntimeError } from "../engine/errors";
import type { ImageArray } from "../lib/types";
import { type EmscriptenModule, loadWasm } from "./loader";

export const RAWPY_VERSION = "0.28.0";

export class LibRawError extends BuiltinError {}
registerError("LibRawError", LibRawError);
export class LibRawFatalError extends LibRawError {}
registerError("LibRawFatalError", LibRawFatalError);
export class LibRawNonFatalError extends LibRawError {}
registerError("LibRawNonFatalError", LibRawNonFatalError);
export class LibRawUnspecifiedError extends LibRawNonFatalError {}
registerError("LibRawUnspecifiedError", LibRawUnspecifiedError);
export class LibRawFileUnsupportedError extends LibRawNonFatalError {}
registerError("LibRawFileUnsupportedError", LibRawFileUnsupportedError);
export class LibRawRequestForNonexistentImageError extends LibRawNonFatalError {}
registerError("LibRawRequestForNonexistentImageError", LibRawRequestForNonexistentImageError);
export class LibRawOutOfOrderCallError extends LibRawNonFatalError {}
registerError("LibRawOutOfOrderCallError", LibRawOutOfOrderCallError);
export class LibRawNotImplementedError extends LibRawNonFatalError {}
registerError("LibRawNotImplementedError", LibRawNotImplementedError);
export class LibRawInputClosedError extends LibRawNonFatalError {}
registerError("LibRawInputClosedError", LibRawInputClosedError);
export class LibRawUnsufficientMemoryError extends LibRawFatalError {}
registerError("LibRawUnsufficientMemoryError", LibRawUnsufficientMemoryError);
export class LibRawDataError extends LibRawFatalError {}
registerError("LibRawDataError", LibRawDataError);
export class LibRawIOError extends LibRawFatalError {}
registerError("LibRawIOError", LibRawIOError);
export class LibRawCancelledByCallbackError extends LibRawFatalError {}
registerError("LibRawCancelledByCallbackError", LibRawCancelledByCallbackError);
export class LibRawBadCropError extends LibRawFatalError {}
registerError("LibRawBadCropError", LibRawBadCropError);
export class LibRawTooBigError extends LibRawFatalError {}
registerError("LibRawTooBigError", LibRawTooBigError);
export class LibRawMemPoolOverflowError extends LibRawFatalError {}
registerError("LibRawMemPoolOverflowError", LibRawMemPoolOverflowError);

const OUT_OF_MEMORY = -100007;
// The thumbnail errors (-5 and -6) cannot happen: thumbnails are never read.
const ERRORS: Readonly<Record<number, new (message: string) => LibRawError>> = {
  [-1]: LibRawUnspecifiedError,
  [-2]: LibRawFileUnsupportedError,
  [-3]: LibRawRequestForNonexistentImageError,
  [-4]: LibRawOutOfOrderCallError,
  [-7]: LibRawInputClosedError,
  [-8]: LibRawNotImplementedError,
  [OUT_OF_MEMORY]: LibRawUnsufficientMemoryError,
  [-100008]: LibRawDataError,
  [-100009]: LibRawIOError,
  [-100010]: LibRawCancelledByCallbackError,
  [-100011]: LibRawBadCropError,
  [-100012]: LibRawTooBigError,
  [-100013]: LibRawMemPoolOverflowError,
};

export interface LibRawModule extends EmscriptenModule {
  UTF8ToString(pointer: number): string;
  _raw_version(): number;
  _raw_new(): number;
  _raw_delete(raw: number): void;
  _raw_strerror(code: number): number;
  _raw_error_count(raw: number): number;
  _raw_open(raw: number, bytes: number, size: number): number;
  _raw_sizes(raw: number, out: number): void;
  _raw_unpack(raw: number): number;
  _raw_channels(raw: number): number;
  _raw_levels(raw: number, out: number): void;
  _raw_color_desc(raw: number): number;
  _raw_process(raw: number, values: number): number;
  _raw_image(raw: number, out: number): number;
}

export const loadLibRaw = () => loadWasm<LibRawModule>("libraw");

/** rawpy.ColorSpace */
export const ColorSpace = { raw: 0, sRGB: 1 } as const;
/** rawpy.DemosaicAlgorithm */
export const DemosaicAlgorithm = { AHD: 3 } as const;

/** The rawpy.Params that Lumina uses, with the same default values. `bright` is always 1. */
export interface PostprocessParams {
  demosaicAlgorithm?: number;
  useCameraWb?: boolean;
  userWb?: readonly [number, number, number, number];
  outputColor?: number;
  outputBps?: 8 | 16;
  noAutoBright?: boolean;
  noAutoScale?: boolean;
  gamma?: readonly [number, number];
}

export interface RawSizes {
  rawWidth: number;
  rawHeight: number;
  width: number;
  height: number;
  topMargin: number;
  leftMargin: number;
  filters: number;
  colors: number;
  fujiWidth: number;
  pixelAspect: number;
}

/** A wasm32 module cannot use more. Some space is kept for small buffers and fragmentation. */
export const MAX_RAW_MEMORY = 4 * 2 ** 30 - 64 * 2 ** 20;

/** Bytes for the file and the sensor data, which exist together while unpacking. */
export function estimateUnpackMemory(fileSize: number, sizes: RawSizes): number {
  const pixels = Math.max(sizes.rawWidth, sizes.width) * (Math.max(sizes.rawHeight, sizes.height) + 8);
  return fileSize + pixels * (sizes.filters || sizes.colors === 1 ? 2 : 8);
}

/** Bytes for the sensor data, LibRaw's image and the result, which exist together while postprocessing. */
export function estimateProcessMemory(sizes: RawSizes, outputBps: 8 | 16): number {
  // dcraw_process() uses four 16-bit values per pixel, twice while it rotates or stretches the image.
  const pixels = sizes.width * sizes.height;
  const copies = sizes.fujiWidth || Math.abs(sizes.pixelAspect - 1) > 0.005 ? 2 : 1;
  return estimateUnpackMemory(0, sizes) + pixels * 8 + Math.max(pixels * 8 * (copies - 1), pixels * 3 * (outputBps / 8));
}

/** rawpy.RawPy. Use `withRaw`, which also releases the memory. */
export class RawPy {
  private unpacked = false;
  readonly sizes: RawSizes;

  /** rawpy.imread(io.BytesIO(bytes)) */
  constructor(
    private readonly module: LibRawModule,
    private readonly handle: number,
    private readonly bytes: Uint8Array,
  ) {
    const input = module._malloc(Math.max(1, bytes.length)) >>> 0;
    if (!input) this.fail(OUT_OF_MEMORY);
    module.HEAPU8.set(bytes, input);
    this.check(module._raw_open(handle, input, bytes.length));
    const values = this.readDoubles(10, (out) => module._raw_sizes(handle, out));
    this.sizes = {
      rawWidth: values[0], rawHeight: values[1], width: values[2], height: values[3],
      topMargin: values[4], leftMargin: values[5], filters: values[6], colors: values[7],
      fujiWidth: values[8], pixelAspect: values[9],
    };
  }

  private fail(code: number): never {
    // rawpy passes the C string as bytes, so str(error) is its repr.
    const message = `b'${this.module.UTF8ToString(this.module._raw_strerror(code))}'`;
    throw new (ERRORS[code] ?? (code < -10000 ? LibRawFatalError : LibRawNonFatalError))(message);
  }

  /** RawPy.handle_error() */
  private check(code: number): void {
    // The only positive code is ENOMEM; this is its number and text on macOS.
    if (code > 0) throw new OSError("(12, 'Cannot allocate memory')");
    if (code < 0) this.fail(code);
    if (this.module._raw_error_count(this.handle) > 0) {
      throw new LibRawDataError("Data error or unsupported file format");
    }
  }

  private withBuffer<T>(size: number, body: (pointer: number) => T): T {
    const pointer = this.module._malloc(size) >>> 0;
    if (!pointer) this.fail(OUT_OF_MEMORY);
    try {
      return body(pointer);
    } finally {
      this.module._free(pointer);
    }
  }

  private readDoubles(count: number, write: (pointer: number) => void): Float64Array {
    return this.withBuffer(count * 8, (pointer) => {
      write(pointer);
      return new Float64Array(this.module.HEAPU8.buffer.slice(pointer, pointer + count * 8));
    });
  }

  /**
   * Checks the memory before each step, not once at the start, so that a damaged file or one above
   * LibRaw's own limit (2048 MiB) still gives LibRaw's error.
   */
  private ensureUnpack(): void {
    if (this.unpacked) return;
    const needed = estimateUnpackMemory(this.bytes.length, this.sizes);
    if (needed - this.bytes.length <= 2048 * 2 ** 20 && needed > MAX_RAW_MEMORY) this.fail(OUT_OF_MEMORY);
    this.check(this.module._raw_unpack(this.handle));
    this.unpacked = true;
  }

  /** raw_image_visible.shape */
  get rawImageVisibleShape(): number[] {
    this.ensureUnpack();
    const channels = this.module._raw_channels(this.handle);
    if (!channels) throw new RuntimeError("unsupported raw data");
    const { rawWidth, rawHeight, width, height, topMargin, leftMargin } = this.sizes;
    const length = (start: number, size: number, end: number) => Math.max(0, Math.min(start + size, end) - start);
    const shape = [length(topMargin, height, rawHeight), length(leftMargin, width, rawWidth)];
    return channels === 1 ? shape : [...shape, channels];
  }

  private levels(): Float64Array {
    this.ensureUnpack();
    return this.readDoubles(9, (out) => this.module._raw_levels(this.handle, out));
  }

  get blackLevelPerChannel(): number[] {
    return [...this.levels().subarray(0, 4)];
  }

  get whiteLevel(): number {
    return this.levels()[4];
  }

  get cameraWhitebalance(): number[] {
    return [...this.levels().subarray(5, 9)];
  }

  get colorDesc(): string {
    return this.module.UTF8ToString(this.module._raw_color_desc(this.handle));
  }

  /** The result has one channel for monochrome cameras, and can have four with `ColorSpace.raw`. */
  postprocess(params: PostprocessParams & { outputBps: 16 }): ImageArray<Uint16Array>;
  postprocess(params: PostprocessParams & { outputBps?: 8 }): ImageArray<Uint8Array>;
  postprocess(params: PostprocessParams): ImageArray<Uint8Array> | ImageArray<Uint16Array> {
    const bps = params.outputBps ?? 8;
    this.ensureUnpack();
    if (estimateProcessMemory(this.sizes, bps) > MAX_RAW_MEMORY) this.fail(OUT_OF_MEMORY);
    const [power, slope] = params.gamma ?? [2.222, 4.5];
    const values = new Float64Array([
      params.demosaicAlgorithm ?? -1, Number(params.useCameraWb ?? false), ...(params.userWb ?? [0, 0, 0, 0]),
      params.outputColor ?? ColorSpace.sRGB, bps, Number(params.noAutoBright ?? false),
      Number(params.noAutoScale ?? false), 1 / power, slope,
    ]);
    this.check(this.withBuffer(values.byteLength, (pointer) => {
      this.module.HEAPU8.set(new Uint8Array(values.buffer), pointer);
      return this.module._raw_process(this.handle, pointer);
    }));
    const [width, height, channels, bits, address] = this.withBuffer(20, (pointer) => {
      this.check(this.module._raw_image(this.handle, pointer));
      return new Uint32Array(this.module.HEAPU8.buffer.slice(pointer, pointer + 20));
    });
    const size = width * height * channels * (bits / 8);
    const data = this.module.HEAPU8.slice(address, address + size);
    return bits === 8
      ? { data, width, height, channels }
      : { data: new Uint16Array(data.buffer), width, height, channels };
  }
}

/** `with rawpy.imread(io.BytesIO(bytes)) as raw: return body(raw)` */
export function withRaw<T>(module: LibRawModule, bytes: Uint8Array, body: (raw: RawPy) => T): T {
  const handle = module._raw_new();
  if (!handle) throw new LibRawUnsufficientMemoryError("b'Unsufficient memory'");
  try {
    return body(new RawPy(module, handle, bytes));
  } finally {
    module._raw_delete(handle);
  }
}
