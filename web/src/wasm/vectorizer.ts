// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * neroued_vectorizer 0.3.0 (`import neroued_vectorizer as nv`) as WebAssembly. Built by
 * native/wasm/vectorizer/build.sh.
 *
 * The module uses std::thread, so the page must be cross-origin isolated. The result does not depend on the
 * number of threads. `vectorizeFile` is `nv.vectorize(file, config)`; everything else is a detail of it.
 */

import { MemoryError, OSError, RuntimeError, ValueError, isMemoryError } from "../engine/errors";
import { type EmscriptenModule, loadWasm, unloadWasm } from "./loader";
import { Cv2Error, IMREAD_UNCHANGED, loadOpenCV } from "./opencv";

const TRACE_MODES = [
  "auto", "flat_graphic", "illustration", "photo", "grayscale", "black_and_white", "line_art",
] as const;
const TRACE_METHODS = ["auto", "abutting", "overlapping"] as const;
const SEAM_STRATEGIES = ["none", "clipped_seam_strokes", "micro_overlap"] as const;
const PALETTE_MODES = ["auto", "limited", "full_tone"] as const;

export type TraceMode = (typeof TRACE_MODES)[number];
export type TraceMethod = (typeof TRACE_METHODS)[number];

/** `nv.VectorizerConfig`, with the names and values that the Python class accepts. */
export interface VectorizerConfig {
  mode: TraceMode;
  method: TraceMethod;
  seam_strategy: (typeof SEAM_STRATEGIES)[number];
  palette: (typeof PALETTE_MODES)[number];
  max_colors: number;
  color_detail: number;
  threshold: number;
  path_fidelity: number;
  corners: number;
  noise_min_area: number;
  detect_gradients: boolean;
  detect_shapes: boolean;
  snap_curves_to_lines: boolean;
  create_fills: boolean;
  create_strokes: boolean;
  max_stroke_width: number;
  preserve_alpha: boolean;
  ignore_background: boolean;
  auto_grouping: boolean;
  analytic_polish: boolean;
  refine_face_colors: boolean;
  max_working_dim: number;
  max_threads: number;
  /** Not available in this build: `true` is a ValueError. Lumina's interface never sets it. */
  compute_quality: boolean;
  max_anchors: number;
}

/** `nv.VectorizerConfig()`. The order is also that of `ReadConfig` in binding.cpp. */
export const DEFAULT_VECTORIZER_CONFIG: Readonly<VectorizerConfig> = Object.freeze({
  mode: "auto",
  method: "auto",
  seam_strategy: "clipped_seam_strokes",
  palette: "auto",
  max_colors: 16,
  color_detail: 85,
  threshold: 128,
  path_fidelity: 60,
  corners: 65,
  noise_min_area: 8,
  detect_gradients: true,
  detect_shapes: false,
  snap_curves_to_lines: false,
  create_fills: true,
  create_strokes: false,
  max_stroke_width: 10,
  preserve_alpha: true,
  ignore_background: false,
  auto_grouping: true,
  analytic_polish: true,
  refine_face_colors: true,
  max_working_dim: 0,
  max_threads: 0,
  compute_quality: false,
  max_anchors: 2000000,
});

const ENUMS: Partial<Record<keyof VectorizerConfig, readonly string[]>> = {
  mode: TRACE_MODES, method: TRACE_METHODS, seam_strategy: SEAM_STRATEGIES, palette: PALETTE_MODES,
};

/** `nv.VectorizerResult`. `quality` is always None in this build, so it is left out. */
export interface VectorizerResult {
  svg: string;
  width: number;
  height: number;
  resolved_mode: TraceMode;
  resolved_method: TraceMethod;
  num_shapes: number;
  num_strokes: number;
  num_anchors: number;
  num_regions: number;
  num_gradients: number;
  num_primitives: number;
  resolved_num_colors: number;
  /** `palette_hex` */
  palette_hex: string[];
  uses_alpha_mask: boolean;
  elapsed_ms: number;
}

/** Pixels as `cv2.imread(path, cv2.IMREAD_UNCHANGED)` returns them: gray, BGR or BGRA (not premultiplied). */
export interface VectorizerImage {
  width: number;
  height: number;
  channels: 1 | 3 | 4;
  data: Uint8Array | Int8Array | Uint16Array | Int16Array | Int32Array | Float32Array | Float64Array;
}

/** The index is the OpenCV depth (CV_8U, CV_8S, ...). */
const DEPTHS = [Uint8Array, Int8Array, Uint16Array, Int16Array, Int32Array, Float32Array, Float64Array];

/** Status codes of the C ABI and the Python exceptions they stand for. */
const ERRORS = [RuntimeError, ValueError, OSError, RuntimeError, MemoryError] as const;

interface VectorizerModule extends EmscriptenModule {
  wasmMemory: WebAssembly.Memory;
  PThread: { terminateAllThreads(): void };
  _nv_error(): number;
  _nv_create(width: number, height: number, channels: number, depth: number, job: number): number;
  _nv_destroy(job: number): void;
  _nv_put_rows(job: number, data: number, firstRow: number, rows: number): number;
  _nv_load(job: number, data: number, size: number): number;
  _nv_run(job: number, params: number): number;
  _nv_result(job: number, out: number): void;
  _nv_svg(job: number): number;
  _nv_svg_size(job: number): number;
  _nv_palette(job: number): number;
  _nv_palette_size(job: number): number;
}

/** Rows are copied into WASM in blocks of about this size instead of as a second full image. */
const ROW_BLOCK_BYTES = 2 ** 20;

/** Threads change the memory without changing `HEAPU8`, so always make a new view. */
const heap = (m: VectorizerModule) => new Uint8Array(m.wasmMemory.buffer);
const decode = (m: VectorizerModule, start: number, end: number) =>
  // TextDecoder does not accept shared memory.
  new TextDecoder().decode(heap(m).slice(start, end));

/** `nv.vectorize(pixels)` */
export async function vectorizePixels(
  image: VectorizerImage, config: VectorizerConfig, threads: number,
): Promise<VectorizerResult> {
  return withModule(threads, (m) => withJob(m, image, (job) => run(m, job, config)));
}

/**
 * `nv.vectorize(path, config)` and `nv.vectorize(bytes, config)`, with the contents of the file. `threads` is
 * `context.threads` of the compute task. Throws ValueError if the file cannot be decoded.
 *
 * The web image library decodes the file; the module then applies the color profile (JPEG, PNG) and the EXIF
 * orientation as the desktop library does. GIF files are decoded by the module.
 */
export async function vectorizeFile(
  file: Uint8Array, config: VectorizerConfig, threads: number,
): Promise<VectorizerResult> {
  const signature = String.fromCharCode(...file.subarray(0, 6));
  let image: VectorizerImage | null = null;
  if (file.length > 0 && signature !== "GIF87a" && signature !== "GIF89a") {
    try {
      // A separate instance, so its copy of the image can be freed before the vectorizer starts.
      image = (await loadOpenCV()).imdecode(file, IMREAD_UNCHANGED) as VectorizerImage | null;
    } catch (error) {
      if (error instanceof Cv2Error) throw new RuntimeError(error.message);
      throw error;
    }
  }
  return withModule(threads, (m) => withJob(m, image, (job) => {
    withBuffer(m, Math.max(1, file.length), (data) => {
      heap(m).set(file, data);
      check(m, m._nv_load(job, data, file.length));
    });
    return run(m, job, config);
  }));
}

/** Each image gets its own instance, so its memory can be freed afterwards. */
async function withModule<T>(threads: number, use: (m: VectorizerModule) => T): Promise<T> {
  if (globalThis.crossOriginIsolated === false) throw new Error("the vectorizer needs a cross-origin isolated page");
  if (!Number.isInteger(threads) || threads < 1) throw new RangeError("threads must be a positive integer");
  const m = await loadWasm<VectorizerModule>("vectorizer", { fresh: true, threads });
  try {
    return use(m);
  } catch (error) {
    // Failed allocations outside C++ and crashed modules are reported like OpenCV errors.
    if (error instanceof MemoryError) throw error;
    if (isMemoryError(error) || error instanceof WebAssembly.RuntimeError) {
      throw new RuntimeError((error as Error).message, { cause: error });
    }
    throw error;
  } finally {
    m.PThread.terminateAllThreads();
    unloadWasm(m);
  }
}

/** Without an image, the job has no pixels. */
function withJob<T>(m: VectorizerModule, image: VectorizerImage | null, use: (job: number) => T): T {
  const { width, height, channels, data } = image ?? { width: 0, height: 0, channels: 1, data: new Uint8Array(0) };
  if (data.length !== width * height * channels) throw new ValueError("Image data does not match its size");
  const depth = DEPTHS.findIndex((type) => data instanceof type);
  const job = withBuffer(m, 4, (out) => {
    check(m, m._nv_create(width, height, channels, depth, out));
    return new DataView(m.wasmMemory.buffer).getUint32(out, true);
  });
  try {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const rowBytes = width * channels * data.BYTES_PER_ELEMENT;
    const blockRows = Math.max(1, Math.min(height, Math.floor(ROW_BLOCK_BYTES / Math.max(1, rowBytes))));
    if (bytes.length > 0) {
      withBuffer(m, blockRows * rowBytes, (buffer) => {
        for (let row = 0; row < height; row += blockRows) {
          const rows = Math.min(blockRows, height - row);
          heap(m).set(bytes.subarray(row * rowBytes, (row + rows) * rowBytes), buffer);
          check(m, m._nv_put_rows(job, buffer, row, rows));
        }
      });
    }
    return use(job);
  } finally {
    m._nv_destroy(job);
  }
}

function run(m: VectorizerModule, job: number, config: VectorizerConfig): VectorizerResult {
  const names = Object.keys(DEFAULT_VECTORIZER_CONFIG) as (keyof VectorizerConfig)[];
  const params = names.map((name) => {
    const value = config[name];
    const choices = ENUMS[name];
    if (!choices) return Number(value);
    const index = choices.indexOf(value as string);
    if (index < 0) throw new ValueError(`Unknown ${name}: '${String(value)}'`);
    return index;
  });
  return withBuffer(m, params.length * 8, (buffer) => {
    new Float64Array(m.wasmMemory.buffer, buffer, params.length).set(params);
    check(m, m._nv_run(job, buffer));
    m._nv_result(job, buffer);
    const r = new Float64Array(m.wasmMemory.buffer, buffer, 13).slice();
    const svg = m._nv_svg(job) >>> 0;
    const palette = m._nv_palette(job) >>> 0;
    const colors = heap(m).slice(palette, palette + 3 * m._nv_palette_size(job));
    return {
      svg: decode(m, svg, svg + (m._nv_svg_size(job) >>> 0)),
      width: r[0]!, height: r[1]!, resolved_mode: TRACE_MODES[r[2]!]!, resolved_method: TRACE_METHODS[r[3]!]!,
      num_shapes: r[4]!, num_strokes: r[5]!, num_anchors: r[6]!, num_regions: r[7]!, num_gradients: r[8]!,
      num_primitives: r[9]!, resolved_num_colors: r[10]!, uses_alpha_mask: r[11] !== 0, elapsed_ms: r[12]!,
      palette_hex: Array.from({ length: colors.length / 3 }, (_, i) =>
        "#" + [...colors.subarray(3 * i, 3 * i + 3)].map((v) => v.toString(16).padStart(2, "0")).join("")),
    };
  });
}

function check(m: VectorizerModule, status: number): void {
  if (status === 0) return;
  const start = m._nv_error() >>> 0;
  throw new (ERRORS[status] ?? RuntimeError)(decode(m, start, heap(m).indexOf(0, start)));
}

function withBuffer<T>(m: VectorizerModule, size: number, use: (buffer: number) => T): T {
  const buffer = m._malloc(size) >>> 0;
  if (buffer === 0) throw new RuntimeError(`Insufficient memory: Failed to allocate ${size} bytes`);
  try {
    return use(buffer);
  } finally {
    m._free(buffer);
  }
}
