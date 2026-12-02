// SPDX-License-Identifier: AGPL-3.0-only

/**
 * neroued_vectorizer 0.2.0 (V1) as WebAssembly: pixels in, SVG out.
 * Built by native/wasm/vectorizer/build.sh. Single-threaded; the result only depends on the input.
 */

import { MemoryError, OSError, RuntimeError, ValueError } from "../engine/errors";
import { type EmscriptenModule, loadWasm } from "./loader";

/** Same names and order as `VectorizeParams` in upstream/api/schemas/vectorizer.py. */
export const VECTORIZER_FIELDS = [
  "num_colors", "smoothness", "detail_level", "svg_enable_stroke", "svg_stroke_width",
  "thin_line_max_radius", "enable_coverage_fix", "min_coverage_ratio", "smoothing_spatial",
  "smoothing_color", "max_working_pixels", "slic_region_size", "edge_sensitivity", "refine_passes",
  "enable_antialias_detect", "aa_tolerance", "curve_fit_error", "contour_simplify",
  "merge_segment_tolerance", "min_region_area", "max_merge_color_dist", "min_contour_area",
  "min_hole_area",
] as const;

export type VectorizerConfig = Record<(typeof VECTORIZER_FIELDS)[number], number | boolean>;

/** Pixels as `cv2.imread(path, cv2.IMREAD_UNCHANGED)` returns them: gray, BGR or BGRA (not premultiplied). */
export interface VectorizerImage {
  width: number;
  height: number;
  channels: 1 | 3 | 4;
  data: Uint8Array | Int8Array | Uint16Array | Int16Array | Int32Array | Float32Array | Float64Array;
}

/** The index is the OpenCV depth (CV_8U, CV_8S, ...). */
const DEPTHS = [Uint8Array, Int8Array, Uint16Array, Int16Array, Int32Array, Float32Array, Float64Array];

export interface VectorizerResult {
  svg_content: string;
  width: number;
  height: number;
  num_shapes: number;
  resolved_num_colors: number;
  palette: [r: number, g: number, b: number][];
}

/** Status codes of the C ABI and the Python exceptions they stand for. */
const ERRORS = [RuntimeError, ValueError, OSError, RuntimeError, MemoryError] as const;

export interface VectorizerModule extends EmscriptenModule {
  HEAPF64: Float64Array<ArrayBuffer>;
  UTF8ToString(pointer: number): string;
  _nv_error(): number;
  _nv_create(width: number, height: number, channels: number, depth: number, job: number): number;
  _nv_destroy(job: number): void;
  _nv_put_rows(job: number, data: number, firstRow: number, rows: number): number;
  _nv_jpeg_icc_action(data: number, size: number): number;
  _nv_create_from_cmyk_jpeg(data: number, size: number, job: number): number;
  _nv_apply_rgb_profile(job: number, data: number, size: number, applied: number): number;
  _nv_width(job: number): number;
  _nv_height(job: number): number;
  _nv_run(job: number, params: number): number;
  _nv_svg(job: number): number;
  _nv_svg_size(job: number): number;
  _nv_num_shapes(job: number): number;
  _nv_num_colors(job: number): number;
  _nv_palette(job: number): number;
  _nv_palette_size(job: number): number;
}

/** Each image gets its own instance, so its memory can be freed afterwards. */
export const loadVectorizer = () => loadWasm<VectorizerModule>("vectorizer", { fresh: true });

/** Address space of the module: wasm32, see MAXIMUM_MEMORY in native/wasm/vectorizer/CMakeLists.txt. */
export const VECTORIZER_MEMORY_LIMIT = 2 ** 32;

/** Working size chosen by PreprocessForVectorize (float32 arithmetic). */
export function workingSize(width: number, height: number, maxWorkingPixels: number): [number, number] {
  const f = Math.fround;
  const scaled = (size: number, factor: number) => Math.max(1, Math.round(f(f(size) * factor)));
  const shortEdge = Math.min(width, height);
  const total = width * height;
  if (maxWorkingPixels > 0 && total > maxWorkingPixels) {
    const factor = f(Math.sqrt(f(f(maxWorkingPixels) / f(total))));
    const [w, h] = [scaled(width, factor), scaled(height, factor)];
    if (w < width || h < height) return [w, h];
  }
  // RunPipeline uses min(600, 400) for images with a short edge of at most 128.
  const target = shortEdge <= 128 ? 400 : 600;
  if (shortEdge < target && total < 1000000) {
    let factor = f(Math.min(shortEdge <= 128 ? 4 : 2, f(target / shortEdge)));
    let size: [number, number] = [scaled(width, factor), scaled(height, factor)];
    if (size[0] * size[1] > 4000000) {
      factor = f(Math.sqrt(f(4000000 / f(total))));
      size = [scaled(width, factor), scaled(height, factor)];
    }
    if (factor > f(1.05)) return size;
  }
  return [width, height];
}

/**
 * Estimated peak memory in bytes, from the images that RunPipeline keeps at the same time. It covers
 * everything that only depends on the sizes. Contours and shapes depend on the content and come on top:
 * if they do not fit, the run fails with the same error. The number of colors does not matter, because
 * label masks are made one at a time.
 */
export function estimateVectorizerMemory(
  image: { width: number; height: number; channels: number },
  config: VectorizerConfig,
): number {
  const { width, height } = image;
  const colors = Number(config.num_colors);
  const alpha = image.channels === 4 ? 1 : 0;
  const input = width * height;
  const [w, h] = workingSize(width, height, Number(config.max_working_pixels));
  const pixels = w * h;
  const scaled = pixels !== input;
  const superpixels = Math.max(1, Math.floor(pixels / Number(config.slic_region_size) ** 2));

  const stages = [(3 + alpha) * input];
  if (colors === 0) {
    // EstimateOptimalColors: proxy image, its Lab samples, labels, distances and components
    const shortEdge = Math.min(width, height);
    const proxy = shortEdge > 300 ? input * (300 / shortEdge) ** 2 : input;
    stages.push((3 + alpha) * input + 33 * proxy);
  }
  // Resized image; mean shift adds its output, half-size pyramids and mask
  stages.push((3 + alpha) * input + (scaled ? 3 : 0) * pixels + (colors === 1 || colors === 2 ? 0 : 5.5) * pixels);
  if (scaled) stages.push(alpha * (input + pixels) + 6 * pixels);
  if (colors === 1 || colors === 2) {
    // SegmentBinary: image, Lab, gray, threshold and labels
    stages.push((21 + alpha) * pixels);
  } else {
    // ComputeEdgeMap: both images, three Lab channels, maximum and two gradients
    stages.push((31 + alpha) * pixels);
    // SegmentBySlic: both images, edges and Lab, then three gradient images, or labels and distances
    stages.push((34 + alpha) * pixels + 40 * superpixels);
    stages.push((30 + alpha) * pixels + 100 * superpixels);
    // Fewer superpixels than colors: k-means on every pixel
    if (superpixels < (colors || 24)) stages.push((50 + alpha) * pixels);
  }
  return Math.ceil(Math.max(...stages)) + FIXED_BYTES;
}

/** Stack (8 MiB), static data, OpenCV's Lab tables, one block of rows and other small buffers. */
const FIXED_BYTES = 24 * 2 ** 20;

/**
 * Stop before anything large is allocated. cv::Mat reports a failed allocation as a RuntimeError with
 * this kind of message, so the API response is the same as when the desktop app runs out of memory.
 */
export function checkVectorizerMemory(
  image: { width: number; height: number; channels: number },
  config: VectorizerConfig,
  limit = VECTORIZER_MEMORY_LIMIT,
): number {
  const bytes = estimateVectorizerMemory(image, config);
  if (bytes > limit) {
    throw new RuntimeError(`Insufficient memory: Failed to allocate ${bytes} bytes (limit: ${limit} bytes)`);
  }
  return bytes;
}

/** Rows are copied into WASM in blocks of about this size instead of as a second full image. */
const ROW_BLOCK_BYTES = 2 ** 20;

/** One image in WASM memory. Always call `dispose`. */
export class VectorizerJob {
  private constructor(
    private readonly module: VectorizerModule,
    private pointer: number,
    readonly width: number,
    readonly height: number,
  ) {}

  static create(module: VectorizerModule, image: VectorizerImage): VectorizerJob {
    const { width, height, channels, data } = image;
    if (data.length !== width * height * channels) throw new ValueError("Image data does not match its size");
    const depth = DEPTHS.findIndex((type) => data instanceof type);
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const rowBytes = width * channels * data.BYTES_PER_ELEMENT;
    const blockRows = Math.max(1, Math.min(height, Math.floor(ROW_BLOCK_BYTES / rowBytes)));

    const pointer = withPointer(module, (job) => module._nv_create(width, height, channels, depth, job));
    const job = new VectorizerJob(module, pointer, width, height);
    try {
      withBuffer(module, blockRows * rowBytes, (buffer) => {
        for (let row = 0; row < height; row += blockRows) {
          const rows = Math.min(blockRows, height - row);
          module.HEAPU8.set(bytes.subarray(row * rowBytes, (row + rows) * rowBytes), buffer);
          check(module, module._nv_put_rows(pointer, buffer, row, rows));
        }
      });
    } catch (error) {
      job.dispose();
      throw error;
    }
    return job;
  }

  /** Decode a CMYK JPEG and convert it with its profile. Null if that is not possible. */
  static createFromCmykJpeg(module: VectorizerModule, file: Uint8Array): VectorizerJob | null {
    const pointer = withBytes(module, file, (data) =>
      withPointer(module, (job) => module._nv_create_from_cmyk_jpeg(data, file.length, job)));
    if (pointer === 0) return null;
    return new VectorizerJob(module, pointer, module._nv_width(pointer), module._nv_height(pointer));
  }

  /** Convert the image from the RGB profile of `file` to sRGB. False if that is not possible. */
  applyRgbProfile(file: Uint8Array): boolean {
    return withBytes(this.module, file, (data) =>
      withBuffer(this.module, 4, (applied) => {
        check(this.module, this.module._nv_apply_rgb_profile(this.pointer, data, file.length, applied));
        return this.module.HEAPU8[applied] === 1;
      }));
  }

  /** Consumes the image. The result does not depend on earlier runs of the same module. */
  run(config: VectorizerConfig): VectorizerResult {
    const { module, pointer } = this;
    withBuffer(module, VECTORIZER_FIELDS.length * 8, (params) => {
      module.HEAPF64.set(VECTORIZER_FIELDS.map((name) => Number(config[name])), params / 8);
      check(module, module._nv_run(pointer, params));
    });
    const heap = module.HEAPU8;
    const svg = module._nv_svg(pointer) >>> 0;
    const palette = module._nv_palette(pointer) >>> 0;
    return {
      svg_content: new TextDecoder().decode(heap.subarray(svg, svg + module._nv_svg_size(pointer))),
      width: this.width,
      height: this.height,
      num_shapes: module._nv_num_shapes(pointer),
      resolved_num_colors: module._nv_num_colors(pointer),
      palette: Array.from({ length: module._nv_palette_size(pointer) }, (_, i) => {
        const color = palette + 3 * i;
        return [heap[color], heap[color + 1], heap[color + 2]];
      }),
    };
  }

  dispose(): void {
    this.module._nv_destroy(this.pointer);
    this.pointer = 0;
  }
}

/** What to do with a JPEG color profile, see `nv_jpeg_icc_action`. */
export function jpegIccAction(module: VectorizerModule, file: Uint8Array): "none" | "cmyk" | "rgb" {
  const action = withBytes(module, file, (data) => module._nv_jpeg_icc_action(data, file.length));
  check(module, Math.max(0, -action));
  return (["none", "cmyk", "rgb"] as const)[action];
}

function check(module: VectorizerModule, status: number): void {
  if (status !== 0) throw new (ERRORS[status] ?? RuntimeError)(module.UTF8ToString(module._nv_error()));
}

function withBuffer<T>(module: VectorizerModule, size: number, use: (buffer: number) => T): T {
  const buffer = module._malloc(size) >>> 0;
  if (buffer === 0) throw new RuntimeError(`Insufficient memory: Failed to allocate ${size} bytes`);
  try {
    return use(buffer);
  } finally {
    module._free(buffer);
  }
}

/** Calls a function that returns a status and stores a pointer. */
function withPointer(module: VectorizerModule, call: (out: number) => number): number {
  return withBuffer(module, 4, (out) => {
    check(module, call(out));
    return new DataView(module.HEAPU8.buffer).getUint32(out, true);
  });
}

function withBytes<T>(module: VectorizerModule, bytes: Uint8Array, use: (buffer: number) => T): T {
  return withBuffer(module, Math.max(1, bytes.length), (buffer) => {
    module.HEAPU8.set(bytes, buffer);
    return use(buffer);
  });
}
