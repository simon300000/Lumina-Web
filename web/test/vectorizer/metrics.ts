// SPDX-License-Identifier: AGPL-3.0-only
// Comparison of two vectorizer SVG files. Pixels come from one fixed renderer: resvg 2.6.2.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

export interface VectorizerOutput {
  svg: string;
  width: number;
  height: number;
  num_shapes: number;
  num_colors: number;
  palette: string[];
}

// Written before the first Web result existed. Do not relax these to make a test pass.
//
// E: width, height and the resolved color count are equal (or equal to a desktop variant).
// N/V: each difference between Web and desktop is at most the larger of the fixed limit below and
// the difference between the desktop result and its own variants (other k-means RNG states).
//
// Added later, after checker1-512 and holes-512 had failed, so this is not independent of those failures.
// It only makes the rules stricter; no limit above changed:
// * topology must be equal, or within the spread of the desktop variants.
// * The wheel's thread count adds no spread. The 88 cases in tests/fixtures/vectorizer-threads/summary.json gave
//   one output each with the default, 1, 2, 8 and 18 threads (4 runs each; only confirmed runs are
//   evidence for a thread count). That does not prove one output for other cases or all future runs.
// * The limits above are not enough to accept a case: for example, they allow 67 changed shapes in
//   checker1-512. vectorizer.test.ts and vectorizer_large.test.ts also require the wheel's exact SVG.
//   checker1-512 and holes-512 must reach that too.
// * Only if the wheel really gives different SVGs for one case, all of them are kept, and that case can get
//   V limits from these outputs (never from a difference of the Web version). Other cases stay exact.
// * Intermediate results have no tolerance. With several threads the wheel's cv::magnitude changes
//   single values by up to 1 ulp, but those runs did not prove their thread count. They explain the cause
//   and are no limit. The Web version uses one fixed way, the wheel's with one thread. Labels, paths, colors
//   and the SVG keep the rules above.
export const LIMITS: Record<keyof Difference, (expected: VectorizerOutput) => number> = {
  shapes: (e) => Math.max(3, 0.05 * e.num_shapes), // number of shapes
  paletteSize: (e) => Math.max(1, 0.02 * e.palette.length),
  paletteColor: () => 4, // farthest nearest color between the palettes, per 8-bit channel
  totalArea: () => 0.01, // filled path area, relative to the image area
  colorArea: () => 0.01, // the same, per color; half the sum of absolute differences
  meanPixel: () => 0.005, // mean absolute RGB difference on white, 0..1
  badPixels: () => 0.01, // pixels where a channel differs by more than 32 of 255
  outline: () => 0.002, // pixels where one side is opaque (alpha >= 128) and the other is not
  bounds: () => 1, // bounding box of all path points, in pixels
  topology: () => 0, // number of outer contours, of holes or of strokes, for any color
};

export interface Difference {
  shapes: number;
  paletteSize: number;
  paletteColor: number;
  totalArea: number;
  colorArea: number;
  meanPixel: number;
  badPixels: number;
  outline: number;
  bounds: number;
  topology: number;
}

let ready: Promise<void> | undefined;
export function initRenderer(): Promise<void> {
  const path = createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm");
  return (ready ??= initWasm(readFileSync(path)));
}

/** Premultiplied RGBA at the size of the SVG. */
function render(output: VectorizerOutput): Uint8Array {
  const resvg = new Resvg(output.svg, { font: { loadSystemFonts: false }, fitTo: { mode: "original" } });
  const image = resvg.render();
  if (image.width !== output.width || image.height !== output.height) throw new Error("unexpected render size");
  const pixels = image.pixels.slice();
  image.free();
  resvg.free();
  return pixels;
}

type Rgb = [number, number, number];
function parseHex(hex: string): Rgb {
  const value = parseInt(hex.slice(1), 16);
  return [value >> 16, (value >> 8) & 255, value & 255];
}

const channelDistance = (a: Rgb, b: Rgb) =>
  Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

function nearest(color: Rgb, palette: Rgb[]): [index: number, distance: number] {
  let best: [number, number] = [-1, Infinity];
  palette.forEach((other, i) => {
    const d = channelDistance(color, other);
    if (d < best[1]) best = [i, d];
  });
  return best;
}

interface PathStats {
  fills: { color: Rgb; area: number; outer: number; holes: number }[];
  strokes: Rgb[];
  box: [minX: number, minY: number, maxX: number, maxY: number] | null;
}

/** Filled area (holes have the opposite direction), contours, strokes and bounds of absolute M/C/Z paths. */
export function pathStats(svg: string): PathStats {
  const fills: PathStats["fills"] = [];
  const strokes: Rgb[] = [];
  let box: PathStats["box"] = null;
  for (const [, d, fill, stroke] of svg.matchAll(/<path d="([^"]*)" fill="([^"]*)"(?: stroke="([^"]*)")?/g)) {
    const areas: number[] = [];
    for (const contour of d.split("M").slice(1)) {
      let area = 0;
      const v = contour.match(/-?[\d.]+/g)!.map(Number);
      let [x0, y0] = v;
      const start = [x0, y0];
      for (let i = 0; i < v.length; i += 2) {
        const [x, y] = [v[i], v[i + 1]];
        box = box
          ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)]
          : [x, y, x, y];
      }
      for (let i = 2; i + 5 < v.length; i += 6) {
        const [x1, y1, x2, y2, x3, y3] = v.slice(i, i + 6);
        // Green's theorem for a cubic Bezier curve.
        area +=
          (6 * (x0 * y1 - x1 * y0) + 3 * (x0 * y2 - x2 * y0) + (x0 * y3 - x3 * y0) +
            3 * (x1 * y2 - x2 * y1) + 3 * (x1 * y3 - x3 * y1) + 6 * (x2 * y3 - x3 * y2)) / 20;
        [x0, y0] = [x3, y3];
      }
      areas.push(area + (x0 * start[1] - start[0] * y0) / 2);
    }
    if (fill === "none") {
      strokes.push(parseHex(stroke));
      continue;
    }
    const area = areas.reduce((sum, v) => sum + v, 0);
    const holes = areas.filter((v) => v * area < 0).length;
    fills.push({ color: parseHex(fill), area: Math.abs(area), outer: areas.length - holes, holes });
  }
  return { fills, strokes, box };
}

export function compare(expected: VectorizerOutput, actual: VectorizerOutput): Difference {
  const imageArea = expected.width * expected.height;
  const palettes = [expected.palette.map(parseHex), actual.palette.map(parseHex)] as const;
  const paletteColor = Math.max(
    0,
    ...palettes[0].map((c) => nearest(c, palettes[1])[1]),
    ...palettes[1].map((c) => nearest(c, palettes[0])[1]),
  );

  const stats = [pathStats(expected.svg), pathStats(actual.svg)] as const;
  const total = stats.map((s) => s.fills.reduce((sum, f) => sum + f.area, 0));
  const areas = stats.map((s) => {
    const perColor = new Float64Array(palettes[0].length + 1);
    for (const f of s.fills) perColor[nearest(f.color, palettes[0])[0] + 1] += f.area;
    return perColor;
  });
  const colorArea = areas[0].reduce((sum, a, i) => sum + Math.abs(a - areas[1][i]), 0) / 2 / imageArea;
  // Outer contours, holes and strokes of each color of the expected palette
  const counts = stats.map((s) => {
    const perColor = new Int32Array((palettes[0].length + 1) * 3);
    const add = (color: Rgb, kind: number, count: number) => (perColor[(nearest(color, palettes[0])[0] + 1) * 3 + kind] += count);
    for (const f of s.fills) {
      add(f.color, 0, f.outer);
      add(f.color, 1, f.holes);
    }
    for (const color of s.strokes) add(color, 2, 1);
    return perColor;
  });
  const topology = counts[0].reduce((max, count, i) => Math.max(max, Math.abs(count - counts[1][i])), 0);
  const boxes = stats.map((s) => s.box);
  const bounds =
    boxes[0] && boxes[1]
      ? Math.max(...boxes[0].map((v, i) => Math.abs(v - boxes[1]![i])))
      : boxes[0] === boxes[1] ? 0 : Infinity;

  const [a, b] = [render(expected), render(actual)];
  let sum = 0;
  let bad = 0;
  let outline = 0;
  for (let i = 0; i < a.length; i += 4) {
    // Over white: premultiplied color + (255 - alpha).
    let worst = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a[i + c] - a[i + 3] - (b[i + c] - b[i + 3]));
      sum += d;
      worst = Math.max(worst, d);
    }
    if (worst > 32) bad++;
    if (a[i + 3] >= 128 !== b[i + 3] >= 128) outline++;
  }
  return {
    shapes: Math.abs(expected.num_shapes - actual.num_shapes),
    paletteSize: Math.abs(expected.palette.length - actual.palette.length),
    paletteColor,
    totalArea: Math.abs(total[0] - total[1]) / imageArea,
    colorArea,
    meanPixel: sum / (imageArea * 3 * 255),
    badPixels: bad / imageArea,
    outline: outline / imageArea,
    bounds,
    topology,
  };
}
