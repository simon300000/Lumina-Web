// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/cloisonne_structure.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Extract physical wire centerlines independently of the optical recipe grid. Results are in mm with Y up.
 * Call `await initGeos()` first.
 */

import { ValueError } from "../engine/errors.ts";
import { readFileBytes } from "../engine/storage.ts";
import { distanceTransformIndices } from "../lib/label.ts";
import { fma } from "../lib/fma.ts";
import { linspace } from "../lib/np_math.ts";
import { sum } from "../lib/np_reduce.ts";
import { pyRoundInt } from "../lib/py_builtins.ts";
import type { ImageArray } from "../lib/types.ts";
import {
  type Geometry, LineString, MultiLineString, affineTransform, boundary, getCoordinates, getNumCoordinates, getParts,
  lineInterpolatePoint, lineMerge, scale, unionAll,
} from "../wasm/geos.ts";
import {
  CC_STAT_AREA, COLOR_RGB2GRAY, COLOR_RGB2LAB, INTER_AREA, INTER_NEAREST, MORPH_CLOSE, MORPH_ELLIPSE, type OpenCV,
  THRESH_BINARY, THRESH_OTSU,
} from "../wasm/opencv.ts";
import { type PaintCommand, recordPaintCommands, recordPaintCommandsSvg } from "../wasm/svg_core.ts";
import { edgeRuns, smoothChain } from "./cloisonne_geometry.ts";
import { MAX_SEGMENTS, checkRecordedCurves, checkSvgSource, cubicCurvature } from "./cloisonne_svg_budget.ts";
import { CloisonneBudgetError } from "./errors.ts";
import {
  NativeSvgFallback, analyzeNativeSvg, loadNativeModule, stripNonRenderingAuthoringElements,
} from "./native_svg_adapter.ts";
import type { RasterMask } from "./outline_geometry.ts";
import { checkTaskCancelled } from "./task_cancellation.ts";

/**
 * `scipy.ndimage.gaussian_filter1d(points, sigma, axis=0)` of interleaved x, y. A ring continues at its start
 * (`mode="wrap"`), and a line repeats its ends (`mode="nearest"`).
 */
function smoothPoints(points: Float64Array, sigma: number, isRing: boolean): Float64Array {
  const radius = Math.trunc(4 * sigma + 0.5);
  const weights = Float64Array.from({ length: 2 * radius + 1 }, (_, i) => Math.exp((-0.5 / (sigma * sigma)) * (i - radius) ** 2));
  const total = sum(weights);
  for (let i = 0; i < weights.length; i++) weights[i]! /= total;
  const count = points.length / 2;
  const at = (index: number): number =>
    isRing ? ((index % count) + count) % count : Math.min(count - 1, Math.max(0, index));
  const out = new Float64Array(points.length);
  // The order of the additions, and that they are fused, is that of SciPy. A design can depend on the last bit.
  for (let i = 0; i < count; i++) {
    let x = points[i * 2]! * weights[radius]!;
    let y = points[i * 2 + 1]! * weights[radius]!;
    for (let offset = radius; offset > 0; offset--) {
      const weight = weights[radius - offset]!;
      const [before, after] = [at(i - offset) * 2, at(i + offset) * 2];
      x = fma(points[before]! + points[after]!, weight, x);
      y = fma(points[before + 1]! + points[after + 1]!, weight, y);
    }
    out[i * 2] = x;
    out[i * 2 + 1] = y;
  }
  return out;
}

/** `_macro_curve`: smooth a physical contour along its arc length, with both junctions pinned. */
function macroCurve(line: LineString, step: number, width: number): Geometry {
  const { length, isRing } = line;
  if (length < 2 * width) return line;
  const count = Math.max(4, Math.ceil(length / (0.45 * step)));
  const points = getCoordinates(lineInterpolatePoint(line, linspace(0, length, count, !isRing)));
  const inner = smoothPoints(points, (0.48 * width * count) / length, isRing);
  const smooth = new Float64Array(points.length + (isRing ? 2 : 0));
  smooth.set(inner);
  const ends = isRing ? inner : points;
  smooth.set(ends.subarray(0, 2));
  smooth.set(isRing ? ends.subarray(0, 2) : ends.subarray(-2), smooth.length - 2);
  const curve = new LineString(smooth).simplify(0.06 * width);
  return curve.isSimple ? curve : smoothChain(line, step, width);
}

/** `structural_lines`: grow low-gradient basins across texture, and keep sustained chromatic edges. */
export function structuralLines(
  rgb: ImageArray, solid: RasterMask, pitch: number, width: number, cv: OpenCV,
): Geometry {
  const { height, width: cols } = solid;
  const step = Math.max(pitch, width / 3.2);
  const size: [number, number] = [
    Math.max(1, pyRoundInt((cols * pitch) / step)), Math.max(1, pyRoundInt((height * pitch) / step)),
  ];
  let source = rgb;
  if (solid.data.includes(0)) {
    const near = distanceTransformIndices(solid.data.map((value) => (value ? 0 : 1)), height, cols);
    const data = new Uint8Array(rgb.data.length);
    for (let i = 0; i < solid.data.length; i++) {
      const from = (near[i]! * cols + near[solid.data.length + i]!) * 3;
      for (let c = 0; c < 3; c++) data[i * 3 + c] = rgb.data[from + c]!;
    }
    source = { ...rgb, data };
  }
  const image = cv.resize(source, size, INTER_AREA);
  const { data: inside } = cv.resize(
    { data: solid.data.map((value) => (value ? 1 : 0)), height, width: cols, channels: 1 }, size, INTER_NEAREST);

  const blurred = cv.GaussianBlur(
    cv.bilateralFilter(cv.cvtColor(image, COLOR_RGB2LAB), 11, 20, 4), [0, 0], 1.05);
  const lightness = Math.fround(0.48);
  const lab = { ...blurred, data: Float32Array.from(blurred.data, (v, i) => (i % 3 === 0 ? v * lightness : v)) };
  const [{ data: dx }, { data: dy }] = [cv.Sobel(lab, -1, 1, 0), cv.Sobel(lab, -1, 0, 1)];
  const { fround } = Math;
  const ridges = new Uint8Array(inside.length);
  for (let i = 0; i < ridges.length; i++) {
    let gradient = 0;
    for (let c = i * 3; c < i * 3 + 3; c++) {
      const [gx, gy] = [dx[c]! / 8, dy[c]! / 8];
      gradient = fround(gradient + fround(fround(gx * gx) + fround(gy * gy)));
    }
    ridges[i] = gradient > 4.5 ** 2 ? 1 : 0;
  }
  const plane = (data: Uint8Array): ImageArray => ({ data, height: size[1], width: size[0], channels: 1 });
  const { data: barrier } = cv.morphologyEx(
    plane(ridges), MORPH_CLOSE, cv.getStructuringElement(MORPH_ELLIPSE, [5, 5]));
  const [basins, labels, { data: stats, width: columns }] = cv.connectedComponentsWithStats(
    plane(barrier.map((value, i) => (value === 0 && inside[i] ? 1 : 0))), 4);
  // Work in both bead diameters and composition area. Small isolated basins cannot support a macro contour,
  // irrespective of their palette distance.
  const smallest = Math.max(10, inside.reduce((sum, value) => sum + value, 0) * 0.0025);
  const keep = Uint8Array.from({ length: basins }, (_, label) =>
    label > 0 && stats[label * columns + CC_STAT_AREA]! >= smallest ? 1 : 0);
  if (keep.reduce((sum, value) => sum + value, 0) < 2) return new LineString();
  for (let i = 0; i < labels.data.length; i++) if (!keep[labels.data[i]!]) labels.data[i] = 0;
  checkTaskCancelled();
  // Flood along the source gradient. A geometric Voronoi bisector alone can shortcut a bent fringe or pull the outline
  // across the eyelid.
  const { data: flooded } = cv.watershed(image, labels);
  const nearest = distanceTransformIndices(flooded.map((label) => (label <= 0 ? 1 : 0)), size[1], size[0]);
  const regions = new Int32Array(flooded.length);
  for (let i = 0; i < regions.length; i++) {
    if (inside[i]) regions[i] = flooded[nearest[i]! * size[0] + nearest[regions.length + i]!]!;
  }
  const lines = lineMerge(edgeRuns({ data: regions, height: size[1], width: size[0] }, 1, false));
  const [sx, sy] = [(cols * pitch) / size[0], (height * pitch) / size[1]];
  return unionAll((getParts(lines) as LineString[]).filter((line) => line.length > 0).map((line) => {
    checkTaskCancelled();
    return macroCurve(scale(line, sx, sy, [0, 0]), step, width);
  }));
}

/** For each neighbourhood, whether the first and the second pass of `thin()` remove the pixel. Bit 0 is up, then clockwise. */
const THIN_MASKS = [[2, 4, 0, 6], [0, 6, 2, 4]].map(([a, b, c, d]) =>
  Uint8Array.from({ length: 256 }, (_, code) => {
    const bit = (index: number): number => (code >> (index & 7)) & 1;
    let transitions = 0;
    let count = 0;
    for (let i = 0; i < 8; i++) {
      count += bit(i);
      if (!bit(i) && bit(i + 1)) transitions++;
    }
    const isBlocked = bit(a!) && bit(b!) && (bit(c!) || bit(d!));
    return transitions === 1 && count >= 2 && count <= 6 && !isBlocked ? 1 : 0;
  }));

/**
 * `_thin`: Zhang–Suen thinning, which preserves endpoints and eight-connected junctions. The result has a border of one
 * empty pixel. Upstream looks at every pixel in every pass. Here a pass only looks at pixels with a change around them
 * since the same pass looked at them last, which gives the same result.
 */
function thin({ data, height, width }: ImageArray): ImageArray {
  const stride = width + 2;
  const image = new Uint8Array(stride * (height + 2));
  for (let y = 0; y < height; y++) image.set(data.subarray(y * width, (y + 1) * width), (y + 1) * stride + 1);
  const around = [-stride, 1 - stride, 1, 1 + stride, stride, stride - 1, -1, -1 - stride];
  // Bit `pass` is set for the pixels in `pending[pass]`.
  const isPending = new Uint8Array(image.length);
  const pending: number[][] = [[], []];
  const look = (at: number): void => {
    for (let pass = 0; pass < 2; pass++) {
      if (isPending[at]! & (1 << pass)) continue;
      isPending[at]! |= 1 << pass;
      pending[pass]!.push(at);
    }
  };
  for (let at = 0; at < image.length; at++) {
    if (image[at] && !around.every((offset) => image[at + offset])) look(at);
  }
  while (pending[0]!.length > 0 || pending[1]!.length > 0) {
    checkTaskCancelled();
    for (let pass = 0; pass < 2; pass++) {
      const removed = pending[pass]!.filter((at) => {
        isPending[at]! &= ~(1 << pass);
        let code = 0;
        for (let i = 0; i < 8; i++) code |= image[at + around[i]!]! << i;
        return image[at] && THIN_MASKS[pass]![code];
      });
      pending[pass] = [];
      for (const at of removed) image[at] = 0;
      for (const at of removed) for (const offset of around) if (image[at + offset]) look(at + offset);
    }
  }
  return { data: image, height: height + 2, width: stride, channels: 1 };
}

/** `lineart_lines`: trace dark ink once, even where an artist used a broad brush. */
export function lineartLines(
  rgb: ImageArray, solid: RasterMask, pitch: number, width: number, cv: OpenCV,
): Geometry {
  const { height: h, width: w } = solid;
  const { data: luma } = cv.cvtColor(rgb, COLOR_RGB2GRAY);
  const { data: background } = cv.GaussianBlur(
    { data: luma, height: h, width: w, channels: 1 }, [0, 0], Math.max(2, (3 * width) / pitch));
  const visible = luma.filter((_, i) => solid.data[i]);
  const [cutoff] = cv.threshold(
    { data: visible, height: visible.length, width: 1, channels: 1 }, 0, 255, THRESH_BINARY + THRESH_OTSU);
  const darkest = Math.min(105, Math.max(22, cutoff));
  const ink = new Uint8Array(h * w);
  for (let i = 0; i < ink.length; i++) {
    if (!solid.data[i]) continue;
    const brightest = Math.max(rgb.data[i * 3]!, rgb.data[i * 3 + 1]!, rgb.data[i * 3 + 2]!);
    if (brightest <= darkest || (luma[i]! < 115 && luma[i]! < 0.6 * background[i]!)) ink[i] = 1;
  }
  const radius = Math.max(1, pyRoundInt((0.24 * width) / pitch));
  const kernel = cv.getStructuringElement(MORPH_ELLIPSE, [2 * radius + 1, 2 * radius + 1]);
  const { data: bits, width: stride } = thin(
    cv.morphologyEx({ data: ink, height: h, width: w, channels: 1 }, MORPH_CLOSE, kernel));
  const segments: LineString[] = [];
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [-1, 1]] as const) {
    for (let y = 0; y < h; y++) {
      for (let x = 0, at = (y + 1) * stride + 1; x < w; x++, at++) {
        if (!bits[at] || !bits[at + dy * stride + dx]) continue;
        // Avoid a triangular spur where two cardinal links already meet.
        if (dx !== 0 && dy !== 0 && (bits[at + dx] || bits[at + dy * stride])) continue;
        const [left, top] = [x + 0.5, h - y - 0.5];
        segments.push(new LineString(
          Float64Array.of(left * pitch, top * pitch, (left + dx) * pitch, (top - dy) * pitch)));
      }
    }
  }
  if (segments.length === 0) return new LineString();
  checkTaskCancelled();
  return unionAll((getParts(lineMerge(new MultiLineString(segments))) as LineString[])
    .filter((line) => line.length >= 0.55 * width)
    .map((line) => {
      checkTaskCancelled();
      return smoothChain(line, pitch, width);
    }));
}

/**
 * `_stroke_path`: flatten recorded, transformed cubic segments within the physical tolerance. Also gives the number of
 * segments, which must not exceed `remaining`.
 */
export function strokePath(
  command: Pick<PaintCommand, "pathVerbs" | "pathPoints" | "matrix">, factor: number, tolerance: number, remaining: number,
): [path: Geometry, used: number] {
  const { pathVerbs, pathPoints, matrix: [a, b, c, d, tx, ty] } = command;
  if (pathVerbs.length > remaining) {
    throw new CloisonneBudgetError("Simplify the SVG paths before generating metal wire.");
  }
  let used = pathVerbs.length;
  const points = new Float64Array(pathPoints.length);
  for (let i = 0; i < points.length; i += 2) {
    points[i] = (pathPoints[i]! * a + pathPoints[i + 1]! * c + tx) / factor;
    points[i + 1] = (pathPoints[i]! * b + pathPoints[i + 1]! * d + ty) / factor;
  }
  const chains: LineString[] = [];
  let path: number[] = [];
  const finish = (): void => {
    if (path.length > 2) chains.push(new LineString(Float64Array.from(path)));
  };
  // `current` is the offset in `points` of the current point. After a close command that is the start of the subpath.
  let [start, current, next] = [0, 0, 0];
  for (const verb of pathVerbs) {
    if (verb === "move_to") {
      finish();
      path = [points[next]!, points[next + 1]!];
      start = current = next;
      next += 2;
    } else if (verb === "line_to") {
      path.push(points[next]!, points[next + 1]!);
      current = next;
      next += 2;
    } else if (verb === "close") {
      path.push(points[start]!, points[start + 1]!);
      current = start;
    } else {
      const segments = Math.sqrt((0.75 * cubicCurvature(points, current, next)) / tolerance);
      if (!Number.isFinite(segments) || used + Math.ceil(segments) - 1 > remaining) {
        throw new CloisonneBudgetError("The flattened SVG exceeds the curve-segment budget. Simplify the paths.");
      }
      const count = Math.max(1, Math.ceil(segments));
      used += count - 1;
      for (let i = 1; i <= count; i++) {
        const t = i / count;
        const s = 1 - t;
        for (let axis = 0; axis < 2; axis++) {
          path.push(
            s ** 3 * points[current + axis]! + 3 * (s * s) * t * points[next + axis]! +
            3 * s * t * t * points[next + 2 + axis]! + t ** 3 * points[next + 4 + axis]!);
        }
      }
      current = next + 4;
      next += 6;
    }
  }
  finish();
  return [unionAll(chains), used];
}

/**
 * `native_lines`: the centerlines of strokes and the boundaries of fills, where they are visible, and the silhouette.
 * Both are scaled to the given size. `threads` must be the number that the task gives other users of svg-core: another
 * one loads the module again. The result does not depend on it.
 */
export async function nativeLines(
  path: string, sizeMm: number, heightMm: number, width: number,
  { threads = 1, limit = MAX_SEGMENTS }: { threads?: number; limit?: number } = {},
): Promise<{ lines: Geometry; body: Geometry }> {
  const tolerance = Math.min(0.025, width / 24);
  const svg = await readFileBytes(path);
  const module = await loadNativeModule(threads);
  checkSvgSource(svg, { limit });
  // Two corrections: upstream ends in a KeyError for a stroke in the files that they are about, or uses another stroke.
  // First, analyzeNativeSvg() accepts files with the metadata of SVG editors, but the recorder does not.
  let recording = recordPaintCommands(svg);
  if (recording.status === "unsupported" && recording.reasonCode === "unsupported_namespace") {
    const sanitized = stripNonRenderingAuthoringElements(svg);
    if (sanitized !== null) recording = recordPaintCommandsSvg(sanitized);
  }
  checkRecordedCurves(recording, sizeMm, tolerance, { limit });
  const native = analyzeNativeSvg(
    svg, sizeMm, tolerance, { native: module, expandStrokeToFill: true, maxCoordinates: limit });
  if (native instanceof NativeSvgFallback) {
    throw new ValueError(`Native SVG wire geometry unavailable: ${native.reasonCode}`);
  }

  const [x0, y0, x1, y1] = native.silhouette.bounds;
  const [sx, sy] = [sizeMm / (x1 - x0), heightMm / (y1 - y0)];
  const transform = [sx, 0, 0, -sy, -x0 * sx, y1 * sy] as const;
  const visible = new Map<number, Geometry[]>();
  for (const record of native.clippedShapes) {
    for (const { native_draw_order: order } of record.native_paint_contributors) {
      const shapes = visible.get(order);
      if (shapes === undefined) visible.set(order, [record.geometry]);
      else shapes.push(record.geometry);
    }
  }
  // Second, `native_draw_order` does not count the commands for clips and groups.
  const paints = recording.commands.filter(({ kind }) => kind === "fill" || kind === "stroke");
  const paths: Geometry[] = [];
  let remaining = limit;
  for (const record of native.shapeData) {
    checkTaskCancelled();
    const shapes = visible.get(record.native_draw_order);
    if (shapes === undefined) continue;
    let center: Geometry;
    if (record.source_kind === "stroke_only") {
      const command = paints[record.native_draw_order]!;
      const [line, used] = strokePath(
        command, native.svgCoordinateDomain!.sourceUnitsPerUnit, tolerance / Math.max(sx, sy), remaining);
      remaining -= used;
      center = line;
    } else {
      remaining -= getNumCoordinates(record.poly);
      if (remaining < 0) {
        throw new CloisonneBudgetError("Simplify the SVG boundaries before generating metal wire.");
      }
      center = boundary(record.poly)!;
    }
    paths.push(center.intersection(unionAll(shapes)));
  }
  return {
    lines: affineTransform(unionAll(paths), transform), body: affineTransform(native.silhouette, transform),
  };
}
