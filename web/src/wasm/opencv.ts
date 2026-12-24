// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The OpenCV 5.1.0 functions used by Lumina-Layers, as WebAssembly.
 *
 * `native/wasm/opencv/build.sh` writes the module to build/wasm/opencv/, which is not in Git: run it
 * once per worktree. Names, argument order and defaults follow cv2, and a cv2.error becomes a
 * `Cv2Error` with the same message. Results are new arrays. The drawing
 * functions and floodFill change their image in place, like cv2; pass a `Mat` instead of an
 * `ImageArray` to keep the pixels in WebAssembly across many calls on the same image.
 */

import { BuiltinError, registerError } from '../engine/errors.ts';
import type { ImageArray, NumberArray } from '../lib/types.ts';

/** `cv2.error`. */
export class Cv2Error extends BuiltinError {}
registerError('cv2.error', Cv2Error);

// ---- cv2 constants (OpenCV 5 values) ----

export const INTER_NEAREST = 0;
export const INTER_LINEAR = 1;
export const INTER_AREA = 3;
export const BORDER_CONSTANT = 0;
export const BORDER_REPLICATE = 1;
export const BORDER_REFLECT_101 = 4;
export const BORDER_DEFAULT = 4;
export const COLOR_BGRA2BGR = 1;
export const COLOR_RGBA2RGB = 1;
export const COLOR_RGBA2BGR = 3;
export const COLOR_BGR2RGB = 4;
export const COLOR_RGB2BGR = 4;
export const COLOR_BGR2GRAY = 6;
export const COLOR_RGB2GRAY = 7;
export const COLOR_BGR2HSV = 40;
export const COLOR_RGB2HSV = 41;
export const COLOR_BGR2Lab = 44;
export const COLOR_BGR2LAB = 44;
export const COLOR_RGB2Lab = 45;
export const COLOR_RGB2LAB = 45;
export const COLOR_Lab2BGR = 56;
export const COLOR_LAB2RGB = 57;
export const TERM_CRITERIA_MAX_ITER = 1;
export const TERM_CRITERIA_EPS = 2;
export const KMEANS_PP_CENTERS = 2;
export const CC_STAT_LEFT = 0;
export const CC_STAT_TOP = 1;
export const CC_STAT_WIDTH = 2;
export const CC_STAT_HEIGHT = 3;
export const CC_STAT_AREA = 4;
export const MORPH_RECT = 0;
export const MORPH_ELLIPSE = 2;
export const MORPH_CLOSE = 3;
export const THRESH_BINARY = 0;
export const THRESH_OTSU = 8;
export const RETR_EXTERNAL = 0;
export const RETR_LIST = 1;
export const RETR_TREE = 3;
export const CHAIN_APPROX_SIMPLE = 2;
export const ROTATE_90_CLOCKWISE = 0;
export const ROTATE_90_COUNTERCLOCKWISE = 2;
export const DIST_L2 = 2;
export const DIST_MASK_PRECISE = 0;
export const LINE_8 = 8;
export const LINE_AA = 16;
export const MARKER_CROSS = 0;
export const FONT_HERSHEY_SIMPLEX = 0;
export const IMREAD_UNCHANGED = -1;
export const IMREAD_COLOR = 1;
export const IMWRITE_JPEG_QUALITY = 1;

// ---- types ----

/** A number (cv2 treats it as [value, 0, 0, 0]) or one value per channel. */
export type Scalar = number | readonly number[];
export type Point = readonly [x: number, y: number];
export type Size = readonly [width: number, height: number];
/** Interleaved x, y values: an (N, 1, 2) or (N, 2) array in cv2. */
export type PointArray = Int32Array | Float32Array;
/** The same nesting as cv2's RotatedRect tuple. All values are float32. */
export type RotatedRect = [center: [x: number, y: number], size: [width: number, height: number], angle: number];
export type Image = ImageArray<NumberArray> | Mat;

interface Module {
  HEAPU8: Uint8Array;
  UTF8ToString(pointer: number): string;
  stringToUTF8(text: string, pointer: number, maxBytes: number): void;
  lengthBytesUTF8(text: string): number;
  _malloc(size: number): number;
  _free(pointer: number): void;
  [name: `_lcv_${string}`]: (...args: number[]) => number;
}
export type OpenCVModuleFactory = (options?: object) => Promise<unknown>;

/** [cv depth, array constructor], indexed by OpenCV 5 depth codes. */
const DEPTHS: [number, new (buffer: ArrayBuffer) => NumberArray][] = [
  [0, Uint8Array],
  [1, Int8Array],
  [2, Uint16Array],
  [3, Int16Array],
  [4, Int32Array],
  [5, Float32Array],
  [6, Float64Array],
  [12, Uint32Array],
];

function depthOf(data: NumberArray): number {
  for (const [depth, type] of DEPTHS) if (data instanceof type) return depth;
  throw new TypeError('Unsupported array type');
}

const color = (value: Scalar): [number, number, number, number] =>
  typeof value === 'number' ? [value, 0, 0, 0] : [value[0] ?? 0, value[1] ?? 0, value[2] ?? 0, value[3] ?? 0];

/** An image kept in WebAssembly memory. Call `free` when it is no longer needed. */
export class Mat {
  private readonly module: Module;
  /** @internal */ pointer: number;

  /** @internal Use `OpenCV.mat`. */
  constructor(module: unknown, pointer: number) {
    this.module = module as Module;
    this.pointer = pointer;
  }

  /** Copies the pixels out of WebAssembly memory. */
  toImage<T extends NumberArray = Uint8Array>(): ImageArray<T> {
    const { data, ...shape } = this.read();
    const type = DEPTHS.find(([depth]) => depth === shape.depth)?.[1];
    if (!type) throw new TypeError(`Unsupported OpenCV depth ${shape.depth}`);
    return {
      data: new type(data.slice().buffer) as T,
      height: shape.height,
      width: shape.width,
      channels: shape.channels,
    };
  }

  /** @internal The data view is only valid until the next call into the module. */
  read() {
    const { module } = this;
    const info = module._malloc(16);
    if (!info) throw new Cv2Error('std::bad_alloc');
    const data = module._lcv_mat_data!(this.pointer, info) >>> 0;
    const error = module._lcv_error!();
    const [height, width, depth, channels] = new Int32Array(module.HEAPU8.buffer, info, 4) as unknown as number[];
    module._free(info);
    if (error) throw new Cv2Error(module.UTF8ToString(error));
    const bytes = height! * width! * channels! * (DEPTHS.find((d) => d[0] === depth)?.[1].prototype.BYTES_PER_ELEMENT ?? 0);
    return {
      height: height!,
      width: width!,
      depth: depth!,
      channels: channels!,
      data: module.HEAPU8.subarray(data, data + bytes),
    };
  }

  free(): void {
    if (this.pointer) this.module._lcv_mat_free!(this.pointer);
    this.pointer = 0;
  }
}

/** Temporary objects of one call. */
class Scope {
  private readonly mats: Mat[] = [];
  private readonly buffers: number[] = [];

  constructor(private readonly module: Module) {}

  check(): void {
    const error = this.module._lcv_error!();
    if (error) throw new Cv2Error(this.module.UTF8ToString(error));
  }

  /** Uses a Mat as it is, or copies an array into a temporary one. */
  input(image: Image): number {
    if (image instanceof Mat) {
      if (!image.pointer) throw new Error('This Mat was freed');
      return image.pointer;
    }
    return this.copy(image);
  }

  private copy(image: ImageArray<NumberArray>): number {
    const mat = createMat(this.module, image);
    this.mats.push(mat);
    return mat.pointer;
  }

  /** A contour or point list as an N x 1 two-channel matrix. */
  points(points: PointArray): number {
    return this.copy({ data: points, height: points.length / 2, width: 1, channels: 2 });
  }

  /** Several contours as one N x 2 matrix and a list of lengths. */
  contours(contours: readonly Int32Array[]): [number, number] {
    const lengths = Int32Array.from(contours, (c) => c.length / 2);
    const points = new Int32Array(contours.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const c of contours) {
      points.set(c, offset);
      offset += c.length;
    }
    return [
      this.copy({ data: points, height: points.length / 2, width: 2, channels: 1 }),
      this.copy({ data: lengths, height: lengths.length, width: 1, channels: 1 }),
    ];
  }

  output(): Mat {
    const mat = new Mat(this.module, this.module._lcv_mat_empty!() >>> 0);
    this.mats.push(mat);
    return mat;
  }

  buffer(bytes: number): number {
    const pointer = this.module._malloc(Math.max(1, bytes)) >>> 0;
    if (!pointer) throw new Cv2Error('std::bad_alloc');
    this.buffers.push(pointer);
    return pointer;
  }

  text(value: string): number {
    const size = this.module.lengthBytesUTF8(value) + 1;
    const pointer = this.buffer(size);
    this.module.stringToUTF8(value, pointer, size);
    return pointer;
  }

  close(): void {
    for (const mat of this.mats) mat.free();
    for (const pointer of this.buffers) this.module._free(pointer);
  }
}

function createMat(module: Module, image: ImageArray<NumberArray>): Mat {
  const { data, height, width, channels } = image;
  if (data.length !== height * width * channels) {
    throw new RangeError(`Expected ${height * width * channels} values, got ${data.length}`);
  }
  const pointer = module._lcv_mat!(height, width, depthOf(data), channels) >>> 0;
  const error = module._lcv_error!();
  if (error) throw new Cv2Error(module.UTF8ToString(error));
  const mat = new Mat(module, pointer);
  mat.read().data.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return mat;
}

export class OpenCV {
  private readonly module: Module;

  /** @internal Use `loadOpenCV`. */
  constructor(module: unknown) {
    this.module = module as Module;
  }

  /** Current size of the WebAssembly memory in bytes. It never shrinks. */
  get memoryBytes(): number {
    return this.module.HEAPU8.byteLength;
  }

  /** Copies an image into WebAssembly memory. The caller must free it. */
  mat(image: ImageArray<NumberArray>): Mat {
    return createMat(this.module, image);
  }

  private run<R>(body: (scope: Scope, module: Module) => R): R {
    const scope = new Scope(this.module);
    try {
      return body(scope, this.module);
    } finally {
      scope.close();
    }
  }

  /** Runs a function that writes one new image. */
  private transform<T extends NumberArray>(call: (scope: Scope, module: Module, dst: number) => void): ImageArray<T> {
    return this.run((scope, module) => {
      const dst = scope.output();
      call(scope, module, dst.pointer);
      scope.check();
      return dst.toImage<T>();
    });
  }

  /** Runs a function that changes `image`, and copies the pixels back when it is an array. */
  private modify<R>(image: Image, call: (scope: Scope, module: Module, image: number) => R): R {
    return this.run((scope, module) => {
      if (image instanceof Mat) {
        const result = call(scope, module, scope.input(image));
        scope.check();
        return result;
      }
      const mat = createMat(module, image);
      try {
        const result = call(scope, module, mat.pointer);
        scope.check();
        new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength).set(mat.read().data);
        return result;
      } finally {
        mat.free();
      }
    });
  }

  // ---- core ----

  setRNGSeed(seed: number): void {
    this.run((scope, module) => {
      module._lcv_setRNGSeed!(seed);
      scope.check();
    });
  }

  /** `data` has one sample per row: height = N, width = dimensions. `bestLabels` is always None upstream. */
  kmeans(
    data: ImageArray<Float32Array> | Mat,
    K: number,
    bestLabels: null,
    criteria: readonly [type: number, maxCount: number, epsilon: number],
    attempts: number,
    flags: number,
  ): { compactness: number; labels: Int32Array; centers: ImageArray<Float32Array> } {
    void bestLabels;
    return this.run((scope, module) => {
      const labels = scope.output();
      const centers = scope.output();
      const compactness = module._lcv_kmeans!(
        scope.input(data), K, ...criteria, attempts, flags, labels.pointer, centers.pointer,
      );
      scope.check();
      return {
        compactness,
        labels: labels.toImage<Int32Array>().data,
        centers: centers.toImage<Float32Array>(),
      };
    });
  }

  copyMakeBorder<T extends NumberArray>(
    src: ImageArray<T> | Mat,
    top: number,
    bottom: number,
    left: number,
    right: number,
    borderType: number,
    value: Scalar = 0,
  ): ImageArray<T> {
    return this.transform((s, m, dst) =>
      m._lcv_copyMakeBorder!(s.input(src), dst, top, bottom, left, right, borderType, ...color(value)));
  }

  rotate<T extends NumberArray>(src: ImageArray<T> | Mat, rotateCode: number): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_rotate!(s.input(src), dst, rotateCode));
  }

  split<T extends NumberArray>(src: ImageArray<T>): ImageArray<T>[] {
    return Array.from({ length: src.channels }, (_, channel) =>
      this.transform<T>((s, m, dst) => m._lcv_extractChannel!(s.input(src), dst, channel)));
  }

  merge<T extends NumberArray>(planes: readonly ImageArray<T>[]): ImageArray<T> {
    return this.transform((s, m, dst) => {
      const list = s.buffer(planes.length * 4);
      const pointers = planes.map((plane) => s.input(plane));
      new Uint32Array(m.HEAPU8.buffer, list, planes.length).set(pointers);
      m._lcv_merge!(list, planes.length, dst);
    });
  }

  addWeighted<T extends NumberArray>(
    src1: ImageArray<T> | Mat, alpha: number, src2: ImageArray<T> | Mat, beta: number, gamma: number,
  ): ImageArray<T> {
    return this.transform((s, m, dst) =>
      m._lcv_addWeighted!(s.input(src1), alpha, s.input(src2), beta, gamma, dst));
  }

  bitwise_or<T extends NumberArray>(src1: ImageArray<T> | Mat, src2: ImageArray<T> | Mat): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_bitwise_or!(s.input(src1), s.input(src2), dst));
  }

  // ---- imgproc ----

  cvtColor<T extends NumberArray>(src: ImageArray<T> | Mat, code: number): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_cvtColor!(s.input(src), dst, code));
  }

  resize<T extends NumberArray>(
    src: ImageArray<T> | Mat, dsize: Size, interpolation: number = INTER_LINEAR,
  ): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_resize!(s.input(src), dst, ...dsize, interpolation));
  }

  bilateralFilter<T extends NumberArray>(
    src: ImageArray<T> | Mat, d: number, sigmaColor: number, sigmaSpace: number,
  ): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_bilateralFilter!(s.input(src), dst, d, sigmaColor, sigmaSpace));
  }

  medianBlur<T extends NumberArray>(src: ImageArray<T> | Mat, ksize: number): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_medianBlur!(s.input(src), dst, ksize));
  }

  GaussianBlur<T extends NumberArray>(
    src: ImageArray<T> | Mat, ksize: Size, sigmaX: number, sigmaY = 0, borderType: number = BORDER_DEFAULT,
  ): ImageArray<T> {
    return this.transform((s, m, dst) =>
      m._lcv_GaussianBlur!(s.input(src), dst, ...ksize, sigmaX, sigmaY, borderType));
  }

  dilate<T extends NumberArray>(src: ImageArray<T> | Mat, kernel: Image, iterations = 1): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_dilate!(s.input(src), dst, s.input(kernel), iterations));
  }

  erode<T extends NumberArray>(src: ImageArray<T> | Mat, kernel: Image, iterations = 1): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_erode!(s.input(src), dst, s.input(kernel), iterations));
  }

  /** `ddepth` -1 keeps the depth of `src`. */
  Sobel<T extends NumberArray>(
    src: ImageArray<T> | Mat, ddepth: number, dx: number, dy: number, ksize = 3,
  ): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_Sobel!(s.input(src), dst, ddepth, dx, dy, ksize));
  }

  distanceTransform(src: ImageArray | Mat, distanceType: number, maskSize: number): ImageArray<Float32Array> {
    return this.transform((s, m, dst) => m._lcv_distanceTransform!(s.input(src), dst, distanceType, maskSize));
  }

  /** Changes and returns `markers`, like cv2. `image` has 3 channels of uint8. */
  watershed(image: ImageArray | Mat, markers: ImageArray<Int32Array>): ImageArray<Int32Array> {
    this.modify(markers, (s, m, pointer) => m._lcv_watershed!(s.input(image), pointer));
    return markers;
  }

  morphologyEx<T extends NumberArray>(
    src: ImageArray<T> | Mat, op: number, kernel: Image, iterations = 1,
  ): ImageArray<T> {
    return this.transform((s, m, dst) => m._lcv_morphologyEx!(s.input(src), dst, op, s.input(kernel), iterations));
  }

  getStructuringElement(shape: number, ksize: Size): ImageArray {
    return this.transform((_, m, dst) => m._lcv_getStructuringElement!(dst, shape, ...ksize));
  }

  threshold<T extends NumberArray>(
    src: ImageArray<T> | Mat, thresh: number, maxval: number, type: number,
  ): [retval: number, dst: ImageArray<T>] {
    return this.run((scope, module) => {
      const dst = scope.output();
      const retval = module._lcv_threshold!(scope.input(src), dst.pointer, thresh, maxval, type);
      scope.check();
      return [retval, dst.toImage<T>()];
    });
  }

  Canny(image: ImageArray | Mat, threshold1: number, threshold2: number): ImageArray {
    return this.transform((s, m, dst) => m._lcv_Canny!(s.input(image), dst, threshold1, threshold2));
  }

  connectedComponents(image: ImageArray | Mat, connectivity = 8): [retval: number, labels: ImageArray<Int32Array>] {
    return this.run((scope, module) => {
      const labels = scope.output();
      const retval = module._lcv_connectedComponents!(scope.input(image), labels.pointer, connectivity);
      scope.check();
      return [retval, labels.toImage<Int32Array>()];
    });
  }

  /** `stats` is (N, 5), indexed by the CC_STAT_* constants; `centroids` is (N, 2). */
  connectedComponentsWithStats(image: ImageArray | Mat, connectivity = 8): [
    retval: number,
    labels: ImageArray<Int32Array>,
    stats: ImageArray<Int32Array>,
    centroids: ImageArray<Float64Array>,
  ] {
    return this.run((scope, module) => {
      const [labels, stats, centroids] = [scope.output(), scope.output(), scope.output()];
      const retval = module._lcv_connectedComponentsWithStats!(
        scope.input(image), labels.pointer, stats.pointer, centroids.pointer, connectivity,
      );
      scope.check();
      return [
        retval,
        labels.toImage<Int32Array>(),
        stats.toImage<Int32Array>(),
        centroids.toImage<Float64Array>(),
      ];
    });
  }

  /** Changes `image`. `mask` is always None upstream; loDiff and upDiff are 0. */
  floodFill(
    image: Image, mask: null, seedPoint: Point, newVal: Scalar, flags = 4,
  ): [retval: number, rect: [x: number, y: number, width: number, height: number]] {
    void mask;
    return this.modify(image, (s, m, pointer) => {
      const rect = s.buffer(16);
      const retval = m._lcv_floodFill!(pointer, ...seedPoint, ...color(newVal), flags, rect);
      s.check();
      return [retval, [...new Int32Array(m.HEAPU8.buffer, rect, 4)] as [number, number, number, number]];
    });
  }

  /** `hierarchy` has [next, previous, first child, parent] per contour; null when there are none. */
  findContours(
    image: ImageArray | Mat, mode: number, method: number,
  ): [contours: Int32Array[], hierarchy: Int32Array | null] {
    return this.run((scope, module) => {
      const [points, lengths, hierarchy] = [scope.output(), scope.output(), scope.output()];
      module._lcv_findContours!(
        scope.input(image), points.pointer, lengths.pointer, hierarchy.pointer, mode, method,
      );
      scope.check();
      const all = points.toImage<Int32Array>().data;
      let offset = 0;
      const contours = Array.from(lengths.toImage<Int32Array>().data, (n) =>
        all.slice(offset, (offset += n * 2)));
      return [contours, contours.length ? hierarchy.toImage<Int32Array>().data : null];
    });
  }

  /** `shift` is the number of fractional bits of `pts` and `offset`. */
  fillPoly(img: Image, pts: readonly Int32Array[], value: Scalar, shift = 0, offset: Point = [0, 0]): void {
    this.modify(img, (s, m, pointer) =>
      m._lcv_fillPoly!(pointer, ...s.contours(pts), ...color(value), shift, ...offset));
  }

  drawContours(
    image: Image, contours: readonly Int32Array[], contourIdx: number, value: Scalar, thickness = 1,
  ): void {
    this.modify(image, (s, m, pointer) =>
      m._lcv_drawContours!(pointer, ...s.contours(contours), contourIdx, ...color(value), thickness));
  }

  circle(
    img: Image, center: Point, radius: number, value: Scalar, thickness = 1, lineType: number = LINE_8,
  ): void {
    this.modify(img, (_, m, pointer) =>
      m._lcv_circle!(pointer, ...center, radius, ...color(value), thickness, lineType));
  }

  line(img: Image, pt1: Point, pt2: Point, value: Scalar, thickness = 1, lineType: number = LINE_8): void {
    this.modify(img, (_, m, pointer) =>
      m._lcv_line!(pointer, ...pt1, ...pt2, ...color(value), thickness, lineType));
  }

  rectangle(img: Image, pt1: Point, pt2: Point, value: Scalar, thickness = 1, lineType: number = LINE_8): void {
    this.modify(img, (_, m, pointer) =>
      m._lcv_rectangle!(pointer, ...pt1, ...pt2, ...color(value), thickness, lineType));
  }

  drawMarker(
    img: Image, position: Point, value: Scalar,
    markerType: number = MARKER_CROSS, markerSize = 20, thickness = 1, lineType: number = LINE_8,
  ): void {
    this.modify(img, (_, m, pointer) =>
      m._lcv_drawMarker!(pointer, ...position, ...color(value), markerType, markerSize, thickness, lineType));
  }

  putText(
    img: Image, text: string, org: Point, fontFace: number, fontScale: number, value: Scalar,
    thickness = 1, lineType: number = LINE_8,
  ): void {
    this.modify(img, (s, m, pointer) =>
      m._lcv_putText!(pointer, s.text(text), ...org, fontFace, fontScale, ...color(value), thickness, lineType));
  }

  /** `M` is the 3x3 matrix in row-major order. */
  warpPerspective<T extends NumberArray>(
    src: ImageArray<T> | Mat, M: Float64Array, dsize: Size,
    flags: number = INTER_LINEAR, borderMode: number = BORDER_CONSTANT, borderValue: Scalar = 0,
  ): ImageArray<T> {
    return this.transform((s, m, dst) => {
      const matrix = s.input({ data: M, height: 3, width: 3, channels: 1 });
      m._lcv_warpPerspective!(s.input(src), dst, matrix, ...dsize, flags, borderMode, ...color(borderValue));
    });
  }

  // ---- geometry ----

  /** Returns the 3x3 matrix in row-major order. */
  getPerspectiveTransform(src: Float32Array, dst: Float32Array): Float64Array {
    return this.transform<Float64Array>((s, m, out) =>
      m._lcv_getPerspectiveTransform!(s.points(src), s.points(dst), out)).data;
  }

  contourArea(contour: PointArray): number {
    return this.run((scope, module) => {
      const area = module._lcv_contourArea!(scope.points(contour));
      scope.check();
      return area;
    });
  }

  arcLength(curve: PointArray, closed: boolean): number {
    return this.run((scope, module) => {
      const length = module._lcv_arcLength!(scope.points(curve), Number(closed));
      scope.check();
      return length;
    });
  }

  approxPolyDP<P extends PointArray>(curve: P, epsilon: number, closed: boolean): P {
    return this.transform<P>((s, m, dst) =>
      m._lcv_approxPolyDP!(s.points(curve), dst, epsilon, Number(closed))).data;
  }

  minAreaRect(points: PointArray): RotatedRect {
    return this.run((scope, module) => {
      const rect = scope.buffer(20);
      module._lcv_minAreaRect!(scope.points(points), rect);
      scope.check();
      const [x, y, width, height, angle] = [...new Float32Array(module.HEAPU8.buffer, rect, 5)];
      return [[x!, y!], [width!, height!], angle!];
    });
  }

  /** Returns four interleaved float32 points. */
  boxPoints(box: RotatedRect): Float32Array {
    return this.transform<Float32Array>((s, m, dst) => {
      const rect = s.buffer(20);
      new Float32Array(m.HEAPU8.buffer, rect, 5).set([...box[0], ...box[1], box[2]]);
      m._lcv_boxPoints!(rect, dst);
    }).data;
  }

  // ---- imgcodecs ----

  /**
   * Returns null where cv2 returns None. For cv2.imread, pass the bytes of the file; but a truncated JPEG
   * differs: imread reads files through libjpeg's stdio source, which adds an EOI marker at the end and returns
   * the part that was read, while imdecode returns null. To get imread's result, decode again with FF D9
   * appended (see core/colorchecker/image_io.ts).
   */
  imdecode(buf: Uint8Array, flags: number): ImageArray<NumberArray> | null {
    const image = this.transform<NumberArray>((s, m, dst) =>
      m._lcv_imdecode!(s.input({ data: buf, height: buf.length, width: 1, channels: 1 }), dst, flags));
    return image.data.length ? image : null;
  }

  imencode(ext: string, img: Image, params: readonly number[] = []): [retval: boolean, buf: Uint8Array] {
    return this.run((scope, module) => {
      const dst = scope.output();
      const list = scope.buffer(params.length * 4);
      new Int32Array(module.HEAPU8.buffer, list, params.length).set(params);
      const ok = module._lcv_imencode!(scope.text(ext), scope.input(img), dst.pointer, list, params.length);
      scope.check();
      return [ok !== 0, dst.toImage().data];
    });
  }
}

/**
 * Loads a new, independent module instance (its own memory and random state). Give each Worker its own
 * instance, and end the Worker to release the memory. `factory` replaces the default build, for example
 * to pass another URL for opencv.wasm.
 */
export async function loadOpenCV(factory?: OpenCVModuleFactory): Promise<OpenCV> {
  if (!factory) {
    // @ts-ignore -- build output, absent until native/wasm/opencv/build.sh runs
    factory = (await import('../../../build/wasm/opencv/opencv.mjs')).default as OpenCVModuleFactory;
  }
  return new OpenCV(await factory());
}
