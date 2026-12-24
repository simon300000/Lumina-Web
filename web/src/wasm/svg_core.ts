// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The parts of lumina-svg-core 0.3.6 that upstream uses, with the same results and errors as the
 * Python package. Paths are replaced by file contents.
 *
 * The module uses std::thread, so the page must be cross-origin isolated. Call
 * `await initSvgCore({ threads: context.threads })` in every compute task; all other functions are
 * synchronous and block that Worker while they compute, so never call them on the page's main thread. They cannot be
 * cancelled: terminate the Worker instead (this also ends its pthreads and frees its memory).
 *
 * Results are copied out of WebAssembly memory and hold no native objects.
 */

import { MemoryError, RuntimeError, ValueError, isMemoryError } from "../engine/errors";
import { ResourceLoadError } from "../engine/site_files";
import { type EmscriptenModule, loadWasm, unloadWasm } from "./loader";

export const SVG_CORE_VERSION = "0.3.6";
export const RESULT_SCHEMA_VERSION = 4;

/** Upper limit in lumina-svg-core (`MAX_REPLAY_WORKERS`). */
export const MAX_SVG_CORE_THREADS = 16;

type Fn = (...args: number[]) => number;

interface SvgCoreModule extends EmscriptenModule {
  wasmMemory: WebAssembly.Memory;
  buildIdentity: string;
  stringToNewUTF8(text: string): number;
  PThread: { terminateAllThreads(): void };
  _setenv: Fn;
  _unsetenv: Fn;
  [name: `_lsc_${string}`]: Fn;
}

export interface SvgCoreOptions {
  /**
   * Threads svg-core may use at the same time, including the calling one (`context.threads` of the
   * task, limited to 16 here as in svg-core). `threads - 1` Workers start here and stay idle between
   * calls. svg-core decides whether an input is large enough to use them. Results do not depend on
   * this number.
   */
  threads: number;
}

/** Corresponds to `lumina_svg_core.GeometryCollection`. */
export interface NativeGeometryCollection {
  /** Interleaved x, y work-grid integers. */
  coordinates: BigInt64Array;
  ringOffsets: BigUint64Array;
  polygonOffsets: BigUint64Array;
  geometryOffsets: BigUint64Array;
  holeParent: BigInt64Array;
  /** Four values per geometry. */
  rgba: Uint8Array;
  rgbaF64: Float64Array;
  drawIndices: Int32Array;
  sourceIndices: Int32Array;
  sourceKinds: Int32Array;
  contributorOffsets: BigUint64Array;
  contributorDrawIndices: Int32Array;
  contributorSourceIndices: Int32Array;
  contributorSourceKinds: Int32Array;
  contributorWeights: Float64Array;
  geometryCount: number;
  componentCount: number;
  holeCount: number;
}

/** Corresponds to `lumina_svg_core.UnprintableFragmentCollection`. */
export interface NativeUnprintableFragments {
  count: number;
  reasonCodes: string[];
  reasonIds: Int32Array;
  rgba: Uint8Array;
  rgbaF64: Float64Array;
  drawIndices: Int32Array;
  sourceIndices: Int32Array;
  sourceKinds: Int32Array;
  subpathIndices: Int32Array;
}

/** Corresponds to `lumina_svg_core.NativeResult`. */
export interface NativeResult {
  status: string;
  reasonCode: string;
  schemaVersion: number;
  bbox: number[];
  viewportBounds: number[];
  imageVectorizerOrigin: boolean;
  scaleFactor: number;
  gridToSourceUnit: number;
  maxFlatteningErrorMm: number;
  maxQuantizationErrorMm: number;
  recorderSeconds: number;
  kernelSeconds: number;
  boundsSeconds: number;
  replaySeconds: number;
  topologySeconds: number;
  normalizationRawSeconds: number;
  compositeSeconds: number;
  normalizationVisibleSeconds: number;
  exportSeconds: number;
  replayWorkerCount: number;
  /** Time spent copying the result out of WebAssembly memory. */
  resultConversionSeconds: number;
  inputPaintCount: number;
  raw: NativeGeometryCollection;
  visible: NativeGeometryCollection;
  silhouette: NativeGeometryCollection;
  unprintableFragments: NativeUnprintableFragments;
}

/** Corresponds to `lumina_svg_core.PaintStrokeStyle`. */
export interface PaintStrokeStyle {
  width: number;
  miterLimit: number;
  dashOffset: number;
  lineCap: "butt" | "round" | "square";
  lineJoin: "miter" | "round" | "bevel";
  dashArray: Float64Array;
}

/**
 * Corresponds to `lumina_svg_core.PaintCommand`. Paths are in the element's own coordinates; `matrix`
 * is the complete transform (a, b, c, d, e, f).
 */
export interface PaintCommand {
  kind: "fill" | "stroke" | "clip_begin" | "clip_end" | "group_begin" | "group_end";
  /** move_to and line_to use one point, cubic_to three, close none. */
  pathVerbs: ("move_to" | "line_to" | "cubic_to" | "close")[];
  /** Interleaved x, y. */
  pathPoints: Float64Array;
  matrix: [a: number, b: number, c: number, d: number, e: number, f: number];
  rgba: [r: number, g: number, b: number, a: number];
  fillRule: "nonzero" | "evenodd";
  stroke: PaintStrokeStyle;
  hasPartialAlpha: boolean;
  paintOpacity: number;
  nonScalingStroke: boolean;
  groupOpacity: number;
  sourceIndex: number;
  relativePathOperationCount: number;
  transformOperationCount: number;
  pathInputPrecisionError: number;
  pathInputPrecisionErrorX: number;
  pathInputPrecisionErrorY: number;
  pathLoweringPrecisionError: number;
  pathCoordinatesExact: boolean;
  transformCoordinatesExact: boolean;
  sourceFillAreaUpperBound: number;
  sourceHasLoweredCurve: boolean;
  strokeDirectionInputAmbiguous: boolean;
  isolatedStrokeDirectionInputAmbiguous: boolean;
  transformLinearPrecisionError: number;
  transformTranslationPrecisionError: number;
  sourceSubpathAreaPotential: Uint8Array;
  sourceKind: string;
}

/** Corresponds to `lumina_svg_core.RecorderResult`. `commands` is empty unless `status` is "supported". */
export interface RecorderResult {
  status: string;
  reasonCode: string;
  schemaVersion: number;
  /** x, y, width, height */
  bounds: [x: number, y: number, width: number, height: number];
  viewport: [x: number, y: number, width: number, height: number];
  imageVectorizerOrigin: boolean;
  hasNonScalingStroke: boolean;
  /** `native_draw_order` of `analyzeSvg` results is an index into this list. */
  commands: PaintCommand[];
}

/** Interleaved x, y coordinates, i.e. a float64 array of shape (N, 2). */
export type NativeRing = Float64Array;
export type NativePolygon = [shell: NativeRing, holes: NativeRing[]];

// `UnprintableReason` in result.h.
const REASON_NAMES = [
  "empty_path", "point_only", "line_only", "area_collapse",
  "fill_rule_cancelled", "clipped_out", "stroke_collapse",
] as const;

let instance: SvgCoreModule | undefined;
let instanceThreads = 0;
let failure: unknown;
let pending: Promise<unknown> = Promise.resolve();

/**
 * Loads the module. A different thread limit replaces the instance and its Workers.
 *
 * Never throws `ImportError`, so no failure here selects the legacy parser. The site always contains
 * svg-core, unlike a Python extension that may not be installed. A file that cannot be loaded is the
 * engine's `ResourceLoadError` (503, the user can try again); other failures are internal errors
 * (`RuntimeError`). If a thread fails, the engine ends this whole Worker, and the task gets
 * `BrokenProcessPool`.
 */
export function initSvgCore(options: SvgCoreOptions): Promise<void> {
  const load = async () => {
    if (!Number.isInteger(options.threads) || options.threads < 1) {
      throw new RangeError("threads must be a positive integer");
    }
    if (globalThis.crossOriginIsolated === false) {
      throw new Error("svg-core needs a cross-origin isolated page");
    }
    const threads = Math.min(options.threads, MAX_SVG_CORE_THREADS);
    if (instance && instanceThreads === threads && failure === undefined) return;
    disposeSvgCore();
    try {
      instance = await loadWasm<SvgCoreModule>("svg-core", { fresh: true, threads });
    } catch (error) {
      if (error instanceof ResourceLoadError) throw error;
      if (isMemoryError(error)) throw new MemoryError(String(error), { cause: error });
      throw new RuntimeError(`svg-core could not be loaded: ${String(error)}`, { cause: error });
    }
    instanceThreads = threads;
  };
  // One at a time, so that two callers cannot leave an unused instance behind.
  const result = pending.then(load);
  pending = result.catch(() => undefined);
  return result;
}

/** SHA-256 of the loaded `svg-core.wasm`, like `native_build_identity()` for the Python extension. */
export function svgCoreBuildIdentity(): string {
  return svgCore().buildIdentity;
}

/** Bytes currently reserved by the module. WebAssembly memory never shrinks. */
export function svgCoreMemoryBytes(): number {
  return instance?.wasmMemory.buffer.byteLength ?? 0;
}

/** Stops the pthreads and drops the instance. Not needed when the Worker itself is terminated. */
export function disposeSvgCore(): void {
  if (instance) {
    instance.PThread.terminateAllThreads();
    unloadWasm(instance);
  }
  instance = undefined;
  failure = undefined;
}

/** Sets or clears a process variable such as `LUMINA_SVG_REPLAY_THREADS`. For tests. */
export function setSvgCoreEnv(name: string, value: string | null): void {
  const m = svgCore();
  const key = m.stringToNewUTF8(name);
  if (value === null) {
    m._unsetenv(key);
  } else {
    const text = m.stringToNewUTF8(value);
    m._setenv(key, text, 1);
    m._free(text);
  }
  m._free(key);
}

/** Facts about the compiled module. For tests. */
export function svgCoreBuildInfo() {
  const info = withScratch(5 * 4, (m, pointer) => {
    call(() => m._lsc_build_info!(pointer));
    return copyArray(m, Uint32Array, pointer, 5);
  });
  return {
    resultSchema: info[0]!, recorderSchema: info[1]!,
    longDoubleBytes: info[2]!, longDoubleMantissaBits: info[3]!, sizeTBytes: info[4]!,
  };
}

// --------------------------------------------------------------------- memory

function svgCore(): SvgCoreModule {
  if (!instance) throw new Error("svg-core is not loaded: await initSvgCore() first");
  if (failure !== undefined) {
    throw new Error("svg-core stopped after an internal failure; call initSvgCore() again", { cause: failure });
  }
  return instance;
}

/** Runs native code. A trap leaves the instance unusable, so later calls are refused. */
function call(run: () => number): number {
  try {
    return run();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // A pthread may have grown the memory. loader.ts reads its size from this view.
    if (instance && instance.HEAPU8.byteLength !== instance.wasmMemory.buffer.byteLength) {
      instance.HEAPU8 = new Uint8Array(instance.wasmMemory.buffer) as Uint8Array<ArrayBuffer>;
    }
  }
}

type ArrayType<T> = {
  readonly BYTES_PER_ELEMENT: number;
  new (buffer: ArrayBufferLike, offset: number, length: number): T;
};

/** Copies data to a normal ArrayBuffer. Any thread can grow the memory, so always use a new view. */
function copyArray<T extends { slice(): unknown }>(
  m: SvgCoreModule, type: ArrayType<T>, pointer: number, length: number,
): T {
  // An empty std::vector has a null pointer.
  return new type(m.wasmMemory.buffer, length === 0 ? 0 : pointer >>> 0, length).slice() as T;
}

function malloc(m: SvgCoreModule, bytes: number): number {
  // Also rejects sizes that would wrap around in the 32-bit ABI.
  const pointer = bytes < 2 ** 32 ? call(() => m._malloc(Math.max(bytes, 1))) >>> 0 : 0;
  if (pointer === 0) throw new MemoryError("std::bad_alloc");
  return pointer;
}

function withScratch<T>(bytes: number, use: (m: SvgCoreModule, pointer: number) => T): T {
  const m = svgCore();
  const pointer = malloc(m, bytes);
  try {
    return use(m, pointer);
  } finally {
    if (failure === undefined) m._free(pointer);
  }
}

function readString(m: SvgCoreModule, pointer: number): string {
  const bytes = new Uint8Array(m.wasmMemory.buffer);
  const start = pointer >>> 0;
  return new TextDecoder().decode(bytes.slice(start, bytes.indexOf(0, start)));
}

const ERROR_TYPES = [RuntimeError, ValueError, RuntimeError, MemoryError];

function checkedHandle(m: SvgCoreModule, run: () => number): number {
  const handle = call(run) >>> 0;
  if (handle === 0) {
    const ErrorType = ERROR_TYPES[m._lsc_error_kind!()] ?? RuntimeError;
    throw new ErrorType(readString(m, m._lsc_error_message!()));
  }
  return handle;
}

// ------------------------------------------------------------------- analysis

/** `lumina_svg_core.analyze_svg_svg`, and `analyze_svg` for the contents of a file. */
export function analyzeSvg(
  svg: Uint8Array,
  targetWidthMm: number,
  toleranceMm: number,
  allowStrokes = true,
): NativeResult {
  return withScratch(svg.length, (m, input) => {
    new Uint8Array(m.wasmMemory.buffer, input, svg.length).set(svg);
    const handle = checkedHandle(m, () =>
      m._lsc_analyze!(input, svg.length, targetWidthMm, toleranceMm, allowStrokes ? 1 : 0),
    );
    try {
      const started = performance.now();
      const result = readResult(m, handle);
      result.resultConversionSeconds = (performance.now() - started) / 1000;
      return result;
    } finally {
      call(() => m._lsc_result_free!(handle));
    }
  });
}

function readResult(m: SvgCoreModule, handle: number): NativeResult {
  return withScratch(40 * 8, (_, out) => {
    m._lsc_result_scalars!(handle, out);
    const v = copyArray(m, Float64Array, out, 35);
    const collection = (which: number): NativeGeometryCollection => {
      m._lsc_collection_arrays!(handle, which, out);
      const a = copyArray(m, Uint32Array, out, 30);
      const read = <T extends { slice(): unknown }>(type: ArrayType<T>, field: number): T =>
        copyArray(m, type, a[2 * field]!, a[2 * field + 1]!);
      return {
        coordinates: read(BigInt64Array, 0),
        ringOffsets: read(BigUint64Array, 1),
        polygonOffsets: read(BigUint64Array, 2),
        geometryOffsets: read(BigUint64Array, 3),
        holeParent: read(BigInt64Array, 4),
        rgba: read(Uint8Array, 5),
        rgbaF64: read(Float64Array, 6),
        drawIndices: read(Int32Array, 7),
        sourceIndices: read(Int32Array, 8),
        sourceKinds: read(Int32Array, 9),
        contributorOffsets: read(BigUint64Array, 10),
        contributorDrawIndices: read(Int32Array, 11),
        contributorSourceIndices: read(Int32Array, 12),
        contributorSourceKinds: read(Int32Array, 13),
        contributorWeights: read(Float64Array, 14),
        geometryCount: v[25 + 3 * which]!,
        componentCount: v[26 + 3 * which]!,
        holeCount: v[27 + 3 * which]!,
      };
    };
    const fragments = (): NativeUnprintableFragments => {
      m._lsc_unprintable_arrays!(handle, out);
      const a = copyArray(m, Uint32Array, out, 14);
      const read = <T extends { slice(): unknown }>(type: ArrayType<T>, field: number): T =>
        copyArray(m, type, a[2 * field]!, a[2 * field + 1]!);
      const reasonIds = read(Int32Array, 0);
      return {
        count: v[34]!,
        reasonCodes: Array.from(reasonIds, (id) => REASON_NAMES[id] ?? "unknown"),
        reasonIds,
        rgba: read(Uint8Array, 1),
        rgbaF64: read(Float64Array, 2),
        drawIndices: read(Int32Array, 3),
        sourceIndices: read(Int32Array, 4),
        sourceKinds: read(Int32Array, 5),
        subpathIndices: read(Int32Array, 6),
      };
    };
    return {
      status: readString(m, m._lsc_result_status!(handle)),
      reasonCode: readString(m, m._lsc_result_reason!(handle)),
      bbox: Array.from(v.subarray(0, 4)),
      viewportBounds: Array.from(v.subarray(4, 8)),
      schemaVersion: v[8]!,
      imageVectorizerOrigin: v[9] !== 0,
      scaleFactor: v[10]!,
      gridToSourceUnit: v[11]!,
      maxFlatteningErrorMm: v[12]!,
      maxQuantizationErrorMm: v[13]!,
      recorderSeconds: v[14]!,
      kernelSeconds: v[15]!,
      boundsSeconds: v[16]!,
      replaySeconds: v[17]!,
      topologySeconds: v[18]!,
      normalizationRawSeconds: v[19]!,
      compositeSeconds: v[20]!,
      normalizationVisibleSeconds: v[21]!,
      exportSeconds: v[22]!,
      replayWorkerCount: v[23]!,
      inputPaintCount: v[24]!,
      resultConversionSeconds: 0,
      raw: collection(0),
      visible: collection(1),
      silhouette: collection(2),
      unprintableFragments: fragments(),
    };
  });
}

// ------------------------------------------------------------------ recording

/** `lumina_svg_core.record_paint_commands`, with the contents of the file instead of its path. */
export function recordPaintCommands(svg: Uint8Array): RecorderResult {
  return withScratch(svg.length, (m, input) => {
    new Uint8Array(m.wasmMemory.buffer, input, svg.length).set(svg);
    const handle = checkedHandle(m, () => m._lsc_record!(input, svg.length));
    try {
      return readRecording(m, handle);
    } finally {
      if (failure === undefined) call(() => m._lsc_recording_free!(handle));
    }
  });
}

/** `lumina_svg_core.record_paint_commands_svg`: the same for text. */
export function recordPaintCommandsSvg(svg: string): RecorderResult {
  return recordPaintCommands(new TextEncoder().encode(svg));
}

// Enum values of lunasvg.h.
const COMMAND_KINDS = ["fill", "stroke", "clip_begin", "clip_end", "group_begin", "group_end"] as const;
const PATH_VERBS = ["move_to", "line_to", "cubic_to", "close"] as const;
const LINE_CAPS = ["butt", "round", "square"] as const;
const LINE_JOINS = ["miter", "round", "bevel"] as const;
/** Numbers per command, in the order of `Recording` in binding.cpp. */
const COMMAND_SCALARS = 36;

function readRecording(m: SvgCoreModule, handle: number): RecorderResult {
  return withScratch(24 * 4, (_, out) => {
    m._lsc_recording_scalars!(handle, out);
    const r = copyArray(m, Float64Array, out, 11);
    m._lsc_recording_arrays!(handle, out);
    const a = copyArray(m, Uint32Array, out, 22);
    const read = <T extends { slice(): unknown }>(type: ArrayType<T>, field: number): T =>
      copyArray(m, type, a[2 * field]!, a[2 * field + 1]!);
    const scalars = read(Float64Array, 0);
    const [verbOffsets, verbs] = [read(Uint32Array, 1), read(Uint8Array, 2)];
    const [pointOffsets, points] = [read(Uint32Array, 3), read(Float64Array, 4)];
    const [dashOffsets, dashes] = [read(Uint32Array, 5), read(Float64Array, 6)];
    const [potentialOffsets, potentials] = [read(Uint32Array, 7), read(Uint8Array, 8)];
    const [kindOffsets, sourceKinds] = [read(Uint32Array, 9), read(Uint8Array, 10)];
    const decoder = new TextDecoder();
    const commands = Array.from({ length: scalars.length / COMMAND_SCALARS }, (__, i): PaintCommand => {
      const v = scalars.subarray(i * COMMAND_SCALARS, (i + 1) * COMMAND_SCALARS);
      return {
        kind: COMMAND_KINDS[v[0]!]!,
        matrix: [v[1]!, v[2]!, v[3]!, v[4]!, v[5]!, v[6]!],
        rgba: [v[7]!, v[8]!, v[9]!, v[10]!],
        fillRule: v[11] === 1 ? "evenodd" : "nonzero",
        stroke: {
          width: v[12]!, miterLimit: v[13]!, dashOffset: v[14]!, lineCap: LINE_CAPS[v[15]!]!, lineJoin: LINE_JOINS[v[16]!]!,
          dashArray: dashes.slice(dashOffsets[i], dashOffsets[i + 1]),
        },
        hasPartialAlpha: v[17] !== 0,
        paintOpacity: v[18]!,
        nonScalingStroke: v[19] !== 0,
        groupOpacity: v[20]!,
        sourceIndex: v[21]!,
        relativePathOperationCount: v[22]!,
        transformOperationCount: v[23]!,
        pathInputPrecisionError: v[24]!,
        pathInputPrecisionErrorX: v[25]!,
        pathInputPrecisionErrorY: v[26]!,
        pathLoweringPrecisionError: v[27]!,
        pathCoordinatesExact: v[28] !== 0,
        transformCoordinatesExact: v[29] !== 0,
        sourceFillAreaUpperBound: v[30]!,
        sourceHasLoweredCurve: v[31] !== 0,
        strokeDirectionInputAmbiguous: v[32] !== 0,
        isolatedStrokeDirectionInputAmbiguous: v[33] !== 0,
        transformLinearPrecisionError: v[34]!,
        transformTranslationPrecisionError: v[35]!,
        pathVerbs: Array.from(verbs.subarray(verbOffsets[i], verbOffsets[i + 1]), (verb) => PATH_VERBS[verb]!),
        pathPoints: points.slice(2 * pointOffsets[i]!, 2 * pointOffsets[i + 1]!),
        sourceSubpathAreaPotential: potentials.slice(potentialOffsets[i], potentialOffsets[i + 1]),
        sourceKind: decoder.decode(sourceKinds.subarray(kindOffsets[i], kindOffsets[i + 1])),
      };
    });
    return {
      status: readString(m, m._lsc_recording_status!(handle)),
      reasonCode: readString(m, m._lsc_recording_reason!(handle)),
      schemaVersion: r[0]!,
      bounds: [r[1]!, r[2]!, r[3]!, r[4]!],
      viewport: [r[5]!, r[6]!, r[7]!, r[8]!],
      imageVectorizerOrigin: r[9] !== 0,
      hasNonScalingStroke: r[10] !== 0,
      commands,
    };
  });
}

// ---------------------------------------------------------- rings and regions

function checkRings(rings: readonly NativeRing[], message: string): number {
  let points = 0;
  for (const ring of rings) {
    if (ring.length % 2 !== 0) throw new ValueError(message);
    points += ring.length / 2;
  }
  return points;
}

/** Writes ring offsets (u32) and coordinates (f64, 8-byte aligned) and returns their addresses. */
function writeRings(m: SvgCoreModule, base: number, rings: readonly NativeRing[], points: number) {
  const coordinates = base;
  const offsets = base + points * 16;
  const xy = new Float64Array(m.wasmMemory.buffer, coordinates, points * 2);
  const index = new Uint32Array(m.wasmMemory.buffer, offsets, rings.length + 1);
  let position = 0;
  rings.forEach((ring, i) => {
    index[i] = position / 2;
    xy.set(ring, position);
    position += ring.length;
  });
  index[rings.length] = position / 2;
  return { coordinates, offsets, end: offsets + (rings.length + 1) * 4 };
}

/** Reads and frees a polygon table: one list of polygons per region. */
function takeTable(m: SvgCoreModule, handle: number): NativePolygon[][] {
  try {
    return withScratch(8 * 4, (_, out) => {
      m._lsc_table_arrays!(handle, out);
      const a = copyArray(m, Uint32Array, out, 8);
      const regions = copyArray(m, Uint32Array, a[0]!, a[1]!);
      const polygons = copyArray(m, Uint32Array, a[2]!, a[3]!);
      const rings = copyArray(m, Uint32Array, a[4]!, a[5]!);
      const ring = (i: number): NativeRing =>
        copyArray(m, Float64Array, a[6]! + rings[i]! * 16, (rings[i + 1]! - rings[i]!) * 2);
      const result: NativePolygon[][] = [];
      for (let region = 0; region + 1 < regions.length; region += 1) {
        const parts: NativePolygon[] = [];
        for (let polygon = regions[region]!; polygon < regions[region + 1]!; polygon += 1) {
          const holes: NativeRing[] = [];
          for (let i = polygons[polygon]! + 1; i < polygons[polygon + 1]!; i += 1) holes.push(ring(i));
          parts.push([ring(polygons[polygon]!), holes]);
        }
        result.push(parts);
      }
      return result;
    });
  } finally {
    if (failure === undefined) call(() => m._lsc_table_free!(handle));
  }
}

function regionCall(
  regions: readonly (readonly NativeRing[])[],
  run: (m: SvgCoreModule, regionOffsets: number, ringOffsets: number, coordinates: number) => number,
): NativePolygon[][] {
  const rings = regions.flat();
  const points = checkRings(rings, "Projection rings must have shape (N, 2)");
  const bytes = points * 16 + (rings.length + 1 + regions.length + 1) * 4;
  return withScratch(bytes, (m, base) => {
    const input = writeRings(m, base, rings, points);
    const offsets = new Uint32Array(m.wasmMemory.buffer, input.end, regions.length + 1);
    offsets[0] = 0;
    regions.forEach((region, i) => {
      offsets[i + 1] = offsets[i]! + region.length;
    });
    return takeTable(m, checkedHandle(m, () => run(m, input.end, input.offsets, input.coordinates)));
  });
}

/**
 * `lumina_svg_core.project_regions_to_grid`. Rings of the result are closed and hold integers.
 * They are returned as float64 because their only use is as polygon coordinates (at most 2^52).
 */
export function projectRegionsToGrid(
  regions: readonly (readonly NativeRing[])[],
  unitsPerCoordinate: number,
): NativePolygon[][] {
  return regionCall(regions, (m, regionOffsets, ringOffsets, coordinates) =>
    m._lsc_project_regions!(regionOffsets, regions.length, ringOffsets, coordinates, unitsPerCoordinate),
  );
}

/** `lumina_svg_core.canonicalize_grid_regions`, with the same result format as projection. */
export function canonicalizeGridRegions(regions: readonly (readonly NativeRing[])[]): NativePolygon[][] {
  return regionCall(regions, (m, regionOffsets, ringOffsets, coordinates) =>
    m._lsc_canonicalize_regions!(regionOffsets, regions.length, ringOffsets, coordinates),
  );
}

/** `_lumina_svg_compensation.find_holes_mm`. Rings of the result are not closed. */
export function findHolesMm(
  rings: readonly NativeRing[],
  maxHoleAreaMm2: number,
  maxHoleWidthMm: number,
): [holes: NativePolygon[], filledCoverage: NativePolygon[]] {
  const points = checkRings(rings, "SVG compensation rings require float64 Nx2 coordinates");
  return withScratch(points * 16 + (rings.length + 1) * 4, (m, base) => {
    const input = writeRings(m, base, rings, points);
    const table = checkedHandle(m, () =>
      m._lsc_find_holes_mm!(input.offsets, rings.length, input.coordinates, maxHoleAreaMm2, maxHoleWidthMm),
    );
    const [holes, coverage] = takeTable(m, table);
    return [holes!, coverage!];
  });
}
