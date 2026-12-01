// SPDX-License-Identifier: AGPL-3.0-only

/**
 * neroued_vectorizer 0.2.0 (V1) as WebAssembly: pixels in, SVG out.
 * Built by native/wasm/vectorizer/build.sh. Single-threaded; the result only depends on the input.
 */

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
  data: Uint8Array | Uint8ClampedArray | Uint16Array;
}

export interface VectorizerResult {
  svg_content: string;
  width: number;
  height: number;
  num_shapes: number;
  resolved_num_colors: number;
  palette: [r: number, g: number, b: number][];
}

/** The exception types of the desktop binding. */
export class VectorizerError extends Error {
  readonly type: "ValueError" | "OSError" | "RuntimeError";
  constructor(type: VectorizerError["type"], message: string) {
    super(message);
    this.name = "VectorizerError";
    this.type = type;
  }
}
const ERROR_TYPES = [undefined, "ValueError", "OSError", "RuntimeError"] as const;

interface VectorizerModule {
  HEAPU8: Uint8Array;
  HEAPF64: Float64Array;
  UTF8ToString(pointer: number): string;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _nv_error(): number;
  _nv_create(width: number, height: number, channels: number, depth: number): number;
  _nv_destroy(job: number): void;
  _nv_put_rows(job: number, data: number, firstRow: number, rows: number): number;
  _nv_run(job: number, params: number): number;
  _nv_svg(job: number): number;
  _nv_svg_size(job: number): number;
  _nv_num_shapes(job: number): number;
  _nv_num_colors(job: number): number;
  _nv_palette(job: number): number;
  _nv_palette_size(job: number): number;
  _nv_heap_size(): number;
}

export type VectorizerModuleFactory = (options?: object) => Promise<VectorizerModule>;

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

/** Rows are copied into WASM in blocks of about this size instead of as a second full image. */
const ROW_BLOCK_BYTES = 1 << 20;

/** Runs one image. The result does not depend on earlier runs of the same module. */
export function runVectorizer(
  module: VectorizerModule,
  image: VectorizerImage,
  config: VectorizerConfig,
): VectorizerResult {
  const { width, height, channels, data } = image;
  const fail = (status: number): never => {
    throw new VectorizerError(ERROR_TYPES[status] ?? "RuntimeError", module.UTF8ToString(module._nv_error()));
  };
  const check = (status: number) => {
    if (status !== 0) fail(status);
  };
  if (data.length !== width * height * channels) {
    throw new VectorizerError("ValueError", "Image data does not match its size");
  }

  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const rowBytes = width * channels * data.BYTES_PER_ELEMENT;
  const blockRows = Math.max(1, Math.min(height, Math.floor(ROW_BLOCK_BYTES / rowBytes)));
  let job = 0;
  let buffer = 0;
  const allocate = (size: number) => {
    buffer = module._malloc(size);
    if (buffer === 0) throw new VectorizerError("RuntimeError", `Failed to allocate ${size} bytes`);
  };
  try {
    job = module._nv_create(width, height, channels, data.BYTES_PER_ELEMENT * 8);
    if (job === 0) fail(3);
    allocate(blockRows * rowBytes);
    for (let row = 0; row < height; row += blockRows) {
      const rows = Math.min(blockRows, height - row);
      module.HEAPU8.set(bytes.subarray(row * rowBytes, (row + rows) * rowBytes), buffer >>> 0);
      check(module._nv_put_rows(job, buffer, row, rows));
    }
    module._free(buffer);
    buffer = 0;

    allocate(VECTORIZER_FIELDS.length * 8);
    module.HEAPF64.set(VECTORIZER_FIELDS.map((name) => Number(config[name])), buffer >>> 3);
    check(module._nv_run(job, buffer));

    const heap = module.HEAPU8;
    const svg = module._nv_svg(job) >>> 0;
    const palette = module._nv_palette(job) >>> 0;
    return {
      svg_content: new TextDecoder().decode(heap.subarray(svg, svg + (module._nv_svg_size(job) >>> 0))),
      width,
      height,
      num_shapes: module._nv_num_shapes(job),
      resolved_num_colors: module._nv_num_colors(job),
      palette: Array.from({ length: module._nv_palette_size(job) }, (_, i) => {
        const p = palette + 3 * i;
        return [heap[p], heap[p + 1], heap[p + 2]];
      }),
    };
  } finally {
    if (buffer !== 0) module._free(buffer);
    if (job !== 0) module._nv_destroy(job);
  }
}
