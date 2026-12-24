// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Gradients of the legacy SVG parser: they become shapes with one color each. */

import { MemoryError, PyTypeError, ValueError } from "../../engine/errors.ts";
import type { Element } from "../../lib/element_tree.ts";
import { pyFloatFromString, pyInt, pyLower, pyStrip } from "../../lib/py_builtins.ts";
import { Color, max } from "../../lib/svgelements/index.ts";
import { type Geometry, Polygon } from "../../wasm/geos.ts";
import { CHAIN_APPROX_SIMPLE, type OpenCV, RETR_EXTERNAL } from "../../wasm/opencv.ts";
import { safeUnionGeometries } from "../vector_structure.ts";
import { type Matrix3, identity, parseSvgTransform, transformPoint } from "./legacy_matrix.ts";
import { type Rgb, colorRgb } from "./legacy_style.ts";
import { WS, checkStack, isException, linspace01, truncate } from "./legacy_support.ts";

export type GradientStop = readonly [offset: number, color: Rgb];

interface GradientBase {
  stops: readonly GradientStop[];
  units: "userSpaceOnUse" | "objectBoundingBox";
  transform: Matrix3;
}
export interface LinearGradient extends GradientBase {
  type: "linear";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}
export interface RadialGradient extends GradientBase {
  type: "radial";
  cx: number;
  cy: number;
  r: number;
}
export type Gradient = LinearGradient | RadialGradient;

/** The OpenCV functions that gradients need. */
export type GradientCv = Pick<OpenCV, "findContours" | "contourArea" | "approxPolyDP">;

/**
 * A gradient needs OpenCV, but it was not given. This is not a Python error, so no `except` of the port
 * handles it. The caller loads OpenCV and starts again.
 */
export class OpenCvRequired extends Error {}

/** `_sample_gradient_stops`. */
export function sampleStops(stops: readonly GradientStop[], t: number): Rgb {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (first === undefined || last === undefined) return [128, 128, 128];
  if (t <= first[0]) return first[1];
  if (t >= last[0]) return last[1];
  for (let i = 0; i < stops.length - 1; i += 1) {
    const [t0, c0] = stops[i]!;
    const [t1, c1] = stops[i + 1]!;
    if (t0 <= t && t <= t1) {
      if (t1 - t0 < 1e-9) return c0;
      const f = (t - t0) / (t1 - t0);
      const mix = (k: 0 | 1 | 2): number => truncate(c0[k] + (c1[k] - c0[k]) * f);
      return [mix(0), mix(1), mix(2)];
    }
  }
  return last[1];
}

/** `_parse_gradient_length`. */
export function parseGradientLength(raw: string, fallback: number): number {
  const text = pyStrip(raw);
  if (text === "") return fallback;
  try {
    return text.endsWith("%") ? pyFloatFromString(text.slice(0, -1)) / 100 : pyFloatFromString(text);
  } catch (error) {
    if (error instanceof ValueError) return fallback;
    throw error;
  }
}

const SVG = "http://www.w3.org/2000/svg";
const XLINK_HREF = "{http://www.w3.org/1999/xlink}href";
const STOP_COLOR = new RegExp(`stop-color[${WS}]*:[${WS}]*([^;]+)`);

/** How many Python functions `Color(text)` needs. */
function colorFrames(text: string): number {
  if (text === "none") return 2;
  if (/^#?(?:[0-9A-Fa-f]{3,4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})\n?$/.test(text)) return 3;
  return pyLower(text).startsWith("hsl") ? 6 : 5;
}

function parseStops(parent: Element, frames: number): GradientStop[] {
  checkStack(frames + 3); // findall, iterfind and the generator of ElementPath
  return parent.findall("svg:stop", { svg: SVG }).map((stop) => {
    const rawOffset = stop.get("offset", "0");
    const offset = pyFloatFromString(rawOffset.replace(/%+$/, "")) / (rawOffset.includes("%") ? 100 : 1);
    let raw = stop.get("stop-color");
    if (!raw) {
      const match = STOP_COLOR.exec(stop.get("style", ""));
      if (match) raw = pyStrip(match[1]!);
    }
    let rgb: Rgb;
    try {
      checkStack(frames + colorFrames(raw || "black"));
      const color = new Color(raw || "black");
      if (color.value === null) {
        throw new PyTypeError("int() argument must be a string, a bytes-like object or a real number, not 'NoneType'");
      }
      rgb = colorRgb(color);
    } catch (error) {
      if (!isException(error)) throw error;
      rgb = [0, 0, 0];
    }
    return [offset, rgb];
  });
}

/**
 * `_parse_gradient_defs`, in the order in which upstream stores them. `callerDepth` is the number of active
 * Python functions where upstream calls it. Upstream reads the file again when the root is None, but then its
 * caller does not use the result.
 */
export function parseGradientDefs(root: Element, callerDepth = 2): Map<string, Gradient> {
  const gradients = new Map<string, Gradient>();
  const elements = new Map<string, Element>();
  for (const tag of ["linearGradient", "radialGradient"]) {
    for (const element of root.iter(`{${SVG}}${tag}`)) {
      const id = element.get("id");
      if (id) elements.set(id, element);
    }
  }

  const resolve = (id: string, visited: Set<string>, frames: number): Gradient | null => {
    checkStack(frames);
    const known = gradients.get(id);
    if (known !== undefined) return known;
    const element = elements.get(id);
    if (element === undefined || visited.has(id)) return null;
    visited.add(id);

    const href = element.get(XLINK_HREF) || element.get("href");
    const hrefId = href ? href.replace(/^#+/, "") : "";
    const parent = hrefId ? resolve(hrefId, visited, frames + 1) : null;

    let stops = parseStops(element, frames + 1);
    if (stops.length === 0 && parent !== null) stops = [...parent.stops];
    const rawUnits = element.get("gradientUnits") ?? parent?.units;
    const units = rawUnits === "userSpaceOnUse" ? rawUnits : "objectBoundingBox";
    const rawTransform = element.get("gradientTransform");
    const transform = rawTransform === null ? parent?.transform ?? identity() : parseSvgTransform(rawTransform);
    const coordinate = (name: string, fallback: number): number => {
      const value = element.get(name);
      if (value !== null) return parseGradientLength(value, fallback);
      return (parent as Partial<Record<string, number>> | null)?.[name] ?? fallback;
    };

    const gradient: Gradient = element.tag.endsWith("linearGradient")
      ? {
        type: "linear",
        x1: coordinate("x1", 0),
        y1: coordinate("y1", 0),
        x2: coordinate("x2", 1),
        y2: coordinate("y2", 0),
        stops,
        units,
        transform,
      }
      : {
        type: "radial",
        cx: coordinate("cx", 0.5),
        cy: coordinate("cy", 0.5),
        r: coordinate("r", 0.5),
        stops,
        units,
        transform,
      };
    gradients.set(id, gradient);
    return gradient;
  };
  for (const id of elements.keys()) resolve(id, new Set(), callerDepth + 2);
  return gradients;
}

/** The size and place of the image of a gradient. */
export interface GradientArea {
  x: number;
  y: number;
  width: number;
  height: number;
  columns: number;
  rows: number;
  pixelsPerUnit: number;
}

/** The position of each pixel in the gradient, from 0 to 1. The steps use float64, and the result is float32. */
export function gradientPositions(gradient: Gradient, area: GradientArea): Float32Array {
  const { x: left, y: top, width, height, columns, rows, pixelsPerUnit } = area;
  const { transform } = gradient;
  const box = gradient.units === "objectBoundingBox";
  const mapPoint = (x: number, y: number): [number, number] =>
    box ? transformPoint(transform, left + x * width, top + y * height) : transformPoint(transform, x, y);
  const out = new Float32Array(columns * rows);
  const fill = (byColumn: (x: number) => number, byRow: (y: number) => number, finish: (value: number) => number) => {
    const across = Float64Array.from({ length: columns }, (_, i) => byColumn(left + (i + 0.5) / pixelsPerUnit));
    let index = 0;
    for (let row = 0; row < rows; row += 1) {
      const down = byRow(top + (row + 0.5) / pixelsPerUnit);
      for (let column = 0; column < columns; column += 1) {
        const value = finish(across[column]! + down);
        // np.clip keeps NaN and -0.
        out[index] = value < 0 ? 0 : value > 1 ? 1 : value;
        index += 1;
      }
    }
  };

  if (gradient.type === "linear") {
    const [x1, y1] = mapPoint(gradient.x1, gradient.y1);
    const [x2, y2] = mapPoint(gradient.x2, gradient.y2);
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lengthSquare = dx * dx + dy * dy;
    if (!(lengthSquare < 1e-12)) fill((x) => (x - x1) * dx, (y) => (y - y1) * dy, (value) => value / lengthSquare);
    return out;
  }
  const [cx, cy] = mapPoint(gradient.cx, gradient.cy);
  const scaleX = Math.sqrt(transform[0]! * transform[0]! + transform[3]! * transform[3]!);
  const scaleY = Math.sqrt(transform[1]! * transform[1]! + transform[4]! * transform[4]!);
  const r = box ? gradient.r * (width + height) * 0.5 : gradient.r;
  let radius = r * (scaleX + scaleY) * 0.5;
  if (radius < 1e-12) radius = max(width, height) / 2;
  fill((x) => (x - cx) * (x - cx), (y) => (y - cy) * (y - cy), (value) => Math.sqrt(value) / radius);
  return out;
}

/** The RGB pixels. The calculation uses float32, and the conversion to uint8 drops the fraction. */
export function gradientPixels(stops: readonly GradientStop[], positions: Float32Array): Uint8Array {
  const { fround } = Math;
  const canvas = new Uint8Array(positions.length * 3);
  for (let i = 0; i < stops.length - 1; i += 1) {
    const [t0, c0] = stops[i]!;
    const [t1, c1] = stops[i + 1]!;
    // NumPy converts Python floats to the type of the array.
    const start = fround(t0);
    const end = fround(t1);
    const length = fround(t1 - t0);
    const flat = t1 - t0 < 1e-9;
    for (let k = 0; k < positions.length; k += 1) {
      const t = positions[k]!;
      if (!(t >= start && t <= end)) continue;
      const f = flat ? 0 : fround(fround(t - start) / length);
      for (let channel = 0; channel < 3; channel += 1) {
        // Only NaN is outside 0 to 255 here, and it becomes 0.
        canvas[3 * k + channel] = fround(c0[channel]! + fround((c1[channel]! - c0[channel]!) * f));
      }
    }
  }
  const [firstOffset, firstColor] = stops[0]!;
  const [lastOffset, lastColor] = stops[stops.length - 1]!;
  const below = fround(firstOffset);
  const above = fround(lastOffset);
  for (let k = 0; k < positions.length; k += 1) {
    const t = positions[k]!;
    if (t < below) canvas.set(firstColor, 3 * k);
    if (t > above) canvas.set(lastColor, 3 * k);
  }
  return canvas;
}

/** The colors that a gradient is reduced to. `colorBands` is `gradient_color_bands`. */
export function gradientColors(stops: readonly GradientStop[], colorBands: unknown): Rgb[] {
  let count = 0;
  try {
    count = colorBands ? Number(pyInt(colorBands)) : 0;
  } catch (error) {
    if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
  }
  if (count <= stops.length) return stops.map(([, color]) => color);
  const positions = [
    ...linspace01(Math.max(2, count)),
    ...stops.map(([offset]) => offset < 0 ? 0 : offset > 1 ? 1 : offset),
  ];
  // np.unique puts NaN last. A NaN gives the color of the last stop.
  const unique = [...new Set(positions.map((t) => t + 0))].sort((a, b) =>
    Number.isNaN(a) ? 1 : Number.isNaN(b) ? -1 : a - b);
  const colors = new Map(unique.map((t) => sampleStops(stops, t)).map((color) => [color.join(), color]));
  return [...colors.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
}

/** The index of the nearest color of each pixel. The first one wins a tie. */
export function nearestColors(canvas: Uint8Array, colors: readonly Rgb[]): Int32Array {
  const out = new Int32Array(canvas.length / 3);
  const known = new Map<number, number>();
  for (let k = 0; k < out.length; k += 1) {
    const [r, g, b] = [canvas[3 * k]!, canvas[3 * k + 1]!, canvas[3 * k + 2]!];
    const key = r * 65536 + g * 256 + b;
    let best = known.get(key);
    if (best === undefined) {
      best = 0;
      let distance = Infinity;
      for (const [index, color] of colors.entries()) {
        const [dr, dg, db] = [r - color[0], g - color[1], b - color[2]];
        const value = dr * dr + dg * dg + db * db;
        if (value < distance) {
          distance = value;
          best = index;
        }
      }
      known.set(key, best);
    }
    out[k] = best;
  }
  return out;
}

/** Where the image of a gradient is, or null when the shape has no area. */
export function gradientArea(shape: Geometry): GradientArea | null {
  const [x, y, maxX, maxY] = shape.bounds;
  const width = maxX - x;
  const height = maxY - y;
  if (width <= 0 || height <= 0) return null;
  const perUnit = 2048 / max(width, height);
  const pixelsPerUnit = perUnit < 10 ? perUnit : 10;
  return {
    x, y, width, height, pixelsPerUnit,
    columns: Math.max(4, truncate(width * pixelsPerUnit)),
    rows: Math.max(4, truncate(height * pixelsPerUnit)),
  };
}

/** `_flatten_gradient_shape`. */
export function flattenGradient(
  gradient: Gradient, polygons: readonly Geometry[], colorBands: unknown, cv: GradientCv | null,
): { poly: Geometry; color: Rgb }[] {
  const { stops } = gradient;
  if (stops.length === 0 || polygons.length === 0) return [];
  const shape = safeUnionGeometries(polygons, { context: "gradient_subpaths", polygonalOnly: true });
  if (shape.isEmpty) return [];
  const area = gradientArea(shape);
  if (area === null) return [];
  if (cv === null) throw new OpenCvRequired("A gradient needs OpenCV");

  const { x, y, columns, rows, pixelsPerUnit } = area;
  const canvas = gradientPixels(stops, gradientPositions(gradient, area));
  const colors = gradientColors(stops, colorBands);
  const indexes = nearestColors(canvas, colors);
  const result: { poly: Geometry; color: Rgb }[] = [];
  const mask = new Uint8Array(indexes.length);
  for (const [index, color] of colors.entries()) {
    for (let k = 0; k < mask.length; k += 1) mask[k] = indexes[k] === index ? 255 : 0;
    const image = { data: mask, width: columns, height: rows, channels: 1 };
    const [contours] = cv.findContours(image, RETR_EXTERNAL, CHAIN_APPROX_SIMPLE);
    for (const contour of contours) {
      if (cv.contourArea(contour) < 4) continue;
      const approx = cv.approxPolyDP(contour, 1, true);
      if (approx.length < 6) continue;
      const poly = new Polygon(Float64Array.from(approx, (value, k) => (k % 2 === 0 ? x : y) + value / pixelsPerUnit));
      if (!poly.isValid || poly.isEmpty || !(poly.area > 0)) continue;
      let clipped: Geometry;
      try {
        clipped = poly.intersection(shape);
      } catch (error) {
        // `except Exception`: here also MemoryError
        if (!isException(error) && !(error instanceof MemoryError)) throw error;
        clipped = poly;
      }
      if (!clipped.isEmpty) result.push({ poly: clipped, color });
    }
  }
  return result.length > 0 ? result : [{ poly: shape, color: sampleStops(stops, 0.5) }];
}
