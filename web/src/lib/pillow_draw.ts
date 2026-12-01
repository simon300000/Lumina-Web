// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/libImaging/Draw.c, the L case of fill_mask_L() in Paste.c, and
// src/PIL/ImageDraw.py, limited to the shapes upstream draws
// (MIT-CMU, https://github.com/python-pillow/Pillow).

import { renderText, textSize } from '../wasm/imagecodec.ts';
import { PyError } from './types.ts';
import { type Raster, bandNames, decompressionBombCheck, pyRound } from './pillow_core.ts';
import { blend } from './pillow_compose.ts';
import { type Color, type Image, getInk } from './pillow_image.ts';

export type Point = readonly [number, number];
export type Box = readonly [number, number, number, number];

// ROUND_UP and ROUND_DOWN round halves away from and towards zero. Positive floats are offset in
// single precision there, which the `float` versions repeat.
const roundUp = (v: number): number => (v >= 0 ? Math.floor(v + 0.5) : -Math.floor(-v + 0.5));
const roundDown = (v: number): number => (v >= 0 ? Math.ceil(v - 0.5) : -Math.ceil(-v - 0.5));
const roundUpFloat = (v: number): number => (v >= 0 ? Math.floor(Math.fround(v + 0.5)) : roundUp(v));
const roundDownFloat = (v: number): number => (v >= 0 ? Math.ceil(Math.fround(v - 0.5)) : roundDown(v));
/** C's round(): halves away from zero. */
const roundHalfAway = (v: number): number => {
  const r = Math.trunc(v);
  return Math.abs(v - r) >= 0.5 ? r + Math.sign(v) : r;
};

interface Edge {
  x0: number;
  y0: number;
  xmin: number;
  xmax: number;
  ymin: number;
  ymax: number;
  dx: number;
}

const edge = (x0: number, y0: number, x1: number, y1: number): Edge => ({
  x0,
  y0,
  xmin: Math.min(x0, x1),
  xmax: Math.max(x0, x1),
  ymin: Math.min(y0, y1),
  ymax: Math.max(y0, y1),
  dx: y0 === y1 ? 0 : Math.fround((x1 - x0) / (y1 - y0)),
});

/** The edge's x at a row; arm64 computes it with one fused, single-precision operation. */
const xAt = (e: Edge, y: number): number => Math.fround((y - e.y0) * e.dx + e.x0);

/** Draws on one image with one color, like the functions in Draw.c. */
class Pen {
  private readonly bands: number;

  constructor(
    private readonly im: Raster,
    private readonly ink: readonly number[],
  ) {
    this.bands = bandNames(im.mode).length;
  }

  point(x: number, y: number): void {
    this.hline(x, y, x);
  }

  hline(x0: number, y: number, x1: number): void {
    const { width, height, data } = this.im;
    if (y < 0 || y >= height) return;
    const { bands, ink } = this;
    const end = (y * width + Math.min(x1, width - 1) + 1) * bands;
    for (let o = (y * width + Math.max(x0, 0)) * bands; o < end; o += bands) {
      for (let c = 0; c < bands; c++) data[o + c] = ink[c];
    }
  }

  /** line(): leaves out the last point. */
  line(x0: number, y0: number, x1: number, y1: number): void {
    if (y0 === y1) {
      if (x1 > x0) this.hline(x0, y0, x1 - 1);
      else if (x0 > x1) this.hline(x1 + 1, y0, x0);
      return;
    }
    const dx = Math.abs(x1 - x0);
    const dy = Math.abs(y1 - y0);
    const xs = x1 < x0 ? -1 : 1;
    const ys = y1 < y0 ? -1 : 1;
    const steep = dx <= dy;
    const n = Math.max(dx, dy);
    const minor = Math.min(dx, dy);
    let e = 2 * minor - n;
    for (let i = 0; i < n; i++) {
      this.point(x0, y0);
      if (dx === 0) {
        y0 += ys;
        continue;
      }
      if (e >= 0) {
        if (steep) x0 += xs;
        else y0 += ys;
        e -= 2 * n;
      }
      e += 2 * minor;
      if (steep) y0 += ys;
      else x0 += xs;
    }
  }

  wideLine(x0: number, y0: number, x1: number, y1: number, width: number): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    if (dx === 0 && dy === 0) {
      this.point(x0, y0);
      return;
    }
    const length = Math.hypot(dx, dy);
    const half = (width - 1) / 2;
    const max = roundUp(half) / length;
    const min = roundDown(half) / length;
    const dxMin = roundDown(min * dy);
    const dxMax = roundDown(max * dy);
    const dyMin = roundDown(min * dx);
    const dyMax = roundDown(max * dx);
    const v = [
      [x0 - dxMin, y0 + dyMax], [x1 - dxMin, y1 + dyMax], [x1 + dxMax, y1 - dyMin], [x0 + dxMax, y0 - dyMin],
    ];
    this.fillEdges(v.map(([x, y], i) => edge(x, y, v[(i + 1) % 4][0], v[(i + 1) % 4][1])));
  }

  /** ImagingDrawRectangle() with fill */
  fillRectangle(x0: number, y0: number, x1: number, y1: number): void {
    const bottom = Math.min(Math.max(y0, y1), this.im.height - 1);
    for (let y = Math.max(0, Math.min(y0, y1)); y <= bottom; y++) this.hline(x0, y, x1);
  }

  /** ImagingDrawPolygon() with fill */
  fillPolygon(xy: readonly Point[]): void {
    const edges: Edge[] = [];
    for (let i = 0; i + 1 < xy.length; i++) {
      const [x0, y0] = xy[i];
      const [x1, y1] = xy[i + 1];
      if (y0 === y1 && i !== 0 && y0 === xy[i - 1][1]) {
        // A horizontal edge that continues the one before it in the same direction
        const previous = xy[i - 1][0];
        const last = edges[edges.length - 1];
        if (x1 > x0 && x0 > previous) {
          last.xmax = x1;
          continue;
        } else if (x1 < x0 && x0 < previous) {
          last.xmin = x1;
          continue;
        }
      }
      edges.push(edge(x0, y0, x1, y1));
    }
    const first = xy[0];
    const end = xy[xy.length - 1];
    if (end[0] !== first[0] || end[1] !== first[1]) edges.push(edge(end[0], end[1], first[0], first[1]));
    this.fillEdges(edges);
  }

  /** polygon_generic() without blending */
  private fillEdges(edges: Edge[]): void {
    let top = this.im.height - 1;
    let bottom = 0;
    const table: Edge[] = [];
    for (const e of edges) {
      top = Math.min(top, e.ymin);
      bottom = Math.max(bottom, e.ymax);
      if (e.ymin === e.ymax) this.hline(e.xmin, e.ymin, e.xmax);
      else table.push(e);
    }
    bottom = Math.min(bottom, this.im.height);
    for (let y = Math.max(top, 0); y <= bottom; y++) {
      const xx: number[] = [];
      for (let i = 0; i < table.length; i++) {
        const e = table[i];
        if (y < e.ymin || y > e.ymax) continue;
        const x = xAt(e, y);
        xx.push(x);
        if (y === e.ymax && y < bottom) xx.push(x);
        else if ((y === e.ymin || y === e.ymax) && e.dx !== 0) {
          xx[xx.length - 1] = this.joinCorner(table, i, y, x);
        }
      }
      xx.sort((a, b) => a - b);
      for (let i = 1; i < xx.length; i += 2) this.hline(roundUpFloat(xx[i - 1]), y, roundDownFloat(xx[i]));
    }
  }

  /** Connects the corner of two edges to their pixels on the next (or, at the end, the previous) row. */
  private joinCorner(table: Edge[], index: number, y: number, x: number): number {
    const e = table[index];
    for (let k = 0; k < index; k++) {
      const other = table[k];
      if ((y !== other.ymin && y !== other.ymax) || other.dx === 0) continue;
      if (roundHalfAway(x) !== roundHalfAway(xAt(other, y))) continue;
      const next = y + (y === e.ymax ? -1 : 1);
      if (next < other.ymin || next > other.ymax) continue;
      const a = xAt(e, next);
      const b = xAt(other, next);
      if (x > Math.fround(a + 1) && x > Math.fround(b + 1)) return roundHalfAway(Math.max(a, b)) + 1;
      if (x < Math.fround(a - 1) && x < Math.fround(b - 1)) return roundHalfAway(Math.min(a, b)) - 1;
      return x;
    }
    return x;
  }

  /** ellipseNew() and clipEllipseNew(); `clip` limits the rows to a part of the ellipse. */
  ellipse(x0: number, y0: number, x1: number, y1: number, width: number, clip?: ClipNode): void {
    const a = x1 - x0;
    const b = y1 - y0;
    if (a < 0 || b < 0) return;
    const half = (v: number) => Math.trunc(v / 2);
    ellipseRows(a, b, width, (left, y, right) => {
      const segments = clip ? clipSegment(clip, left, y, right) : [{ x: left }, { x: right }];
      for (let i = 0; i < segments.length; i += 2) {
        this.hline(x0 + half(segments[i].x + a), y0 + half(y + b), x0 + half(segments[i + 1].x + a));
      }
    });
  }
}

// ---------------------------------------------------------------- ellipses
// Coordinates are doubled and relative to the center, as in Draw.c.

/** quarter_*: the points of the top right quarter of an ellipse outline. */
class Quarter {
  x = 0;
  y = 0;
  private nextX: number;
  private nextY: number;
  private finished: boolean;

  constructor(
    private readonly a: number,
    private readonly b: number,
  ) {
    this.finished = a < 0 || b < 0;
    this.nextX = a;
    this.nextY = b % 2;
  }

  /** The distance from the curve; 64-bit integers in C, and exact here for images up to about 8,000 pixels. */
  private delta(x: number, y: number): number {
    const a2 = this.a * this.a;
    const b2 = this.b * this.b;
    if (a2 * b2 * 4 < Number.MAX_SAFE_INTEGER) return Math.abs(a2 * y * y + b2 * x * x - a2 * b2);
    const [A, B, X, Y] = [a2, b2, x * x, y * y].map(BigInt);
    const d = A * Y + B * X - A * B;
    return Number(d < 0n ? -d : d);
  }

  next(): boolean {
    if (this.finished) return false;
    this.x = this.nextX;
    this.y = this.nextY;
    if (this.x === this.a % 2 && this.y === this.b) {
      this.finished = true;
      return true;
    }
    this.nextY = this.y + 2;
    if (this.x > 1) {
      let best = this.delta(this.x, this.y + 2);
      const diagonal = this.delta(this.x - 2, this.y + 2);
      if (best > diagonal) {
        this.nextX = this.x - 2;
        best = diagonal;
      }
      if (best > this.delta(this.x - 2, this.y)) {
        this.nextX = this.x - 2;
        this.nextY = this.y;
      }
    }
    return true;
  }
}

/** ellipse_*: the horizontal segments of an ellipse outline of the given width. */
function ellipseRows(a: number, b: number, width: number, draw: (x0: number, y: number, x1: number) => void): void {
  const outer = new Quarter(a, b);
  if (width < 1 || !outer.next()) return;
  const inner = new Quarter(a - 2 * (width - 1), b - 2 * (width - 1));
  const leftmost = a % 2;
  let { x: nextRight, y: nextY } = outer;
  let nextLeft = leftmost;
  for (let finished = false; !finished; ) {
    const y = nextY;
    const right = nextRight;
    let left = nextLeft;
    let more = outer.next();
    while (more && outer.y <= y) more = outer.next();
    if (more) {
      nextRight = outer.x;
      nextY = outer.y;
    } else {
      finished = true;
    }
    more = inner.next();
    while (more && inner.y <= y) {
      left = inner.x;
      more = inner.next();
    }
    nextLeft = more ? inner.x : leftmost;

    const hasRight = left > 0 || left < right;
    const rightStart = left === 0 ? 2 : left;
    draw(-right, -y, -left);
    if (hasRight) draw(rightStart, -y, right);
    if (y > 0) {
      draw(-right, y, -left);
      if (hasRight) draw(rightStart, y, right);
    }
  }
}

type ClipNode =
  | { type: 'clip'; a: number; b: number; c: number }
  | { type: 'and' | 'or'; left: ClipNode; right: ClipNode };

interface ClipEvent {
  x: number;
  /** 1 starts a segment and -1 ends it. */
  type: number;
}

/** clip_tree_do_clip(): the ends of the parts of a row that pass the tree. */
function clipSegment(node: ClipNode, x0: number, y: number, x1: number): ClipEvent[] {
  if (node.type === 'clip') {
    const eps = 1e-9;
    const { a, b, c } = node;
    if (Math.abs(a) < eps) {
      if (b * y + c < -eps) return [];
    } else {
      const crossing = -(b * y + c) / a;
      const start = x0;
      if (a * start + b * y + c < eps) x0 = roundHalfAway(Math.max(start, crossing));
      if (a * x1 + b * y + c < eps) x1 = roundHalfAway(Math.min(x1, crossing));
    }
    return x0 <= x1 ? [{ x: x0, type: 1 }, { x: x1, type: -1 }] : [];
  }
  const l1 = clipSegment(node.left, x0, y, x1);
  const l2 = clipSegment(node.right, x0, y, x1);
  const out: ClipEvent[] = [];
  let open1 = 0;
  let open2 = 0;
  for (let i = 0, j = 0; i < l1.length || j < l2.length; ) {
    const p = l1[i];
    const q = l2[j];
    let event: ClipEvent;
    if (!q || (p && (p.x < q.x || (p.x === q.x && p.type > q.type)))) {
      event = p;
      open1 += p.type;
      i++;
    } else {
      event = q;
      open2 += q.type;
      j++;
    }
    const last = out[out.length - 1]?.type;
    const starts = event.type === 1 && last !== 1;
    const keep =
      node.type === 'or'
        ? starts || (event.type === -1 && open1 === 0 && open2 === 0)
        : (starts && open1 > 0 && open2 > 0) || (event.type === -1 && last === 1 && (open1 === 0 || open2 === 0));
    if (keep) out.push(event);
  }
  return out;
}

const sin = (degrees: number) => Math.sin((degrees * Math.PI) / 180);
const cos = (degrees: number) => Math.cos((degrees * Math.PI) / 180);

/** pie_init(), for start < end and parts of at least 90 degrees */
function pieClip(a: number, b: number, start: number, end: number): ClipNode {
  return {
    type: end - start < 180 ? 'and' : 'or',
    left: { type: 'clip', a: -b * sin(start), b: a * cos(start), c: 0 },
    right: { type: 'clip', a: b * sin(end), b: -a * cos(end), c: 0 },
  };
}

/** arc_init(), for start < end at multiples of 90 degrees */
function arcClip(a: number, b: number, start: number, end: number): ClipNode {
  if (a < b) {
    const transpose = (node: ClipNode): ClipNode =>
      node.type === 'clip'
        ? { ...node, a: node.b, b: node.a }
        : { ...node, left: transpose(node.left), right: transpose(node.right) };
    const first = (((90 - end) % 360) + 360) % 360;
    return transpose(arcClip(b, a, first, first + (end - start)));
  }
  const left: ClipNode = {
    type: 'clip',
    a: -a * sin(start),
    b: b * cos(start),
    c: ((a * a - b * b) * Math.sin((start * Math.PI) / 90)) / 2,
  };
  const right: ClipNode = {
    type: 'clip',
    a: a * sin(end),
    b: -b * cos(end),
    c: ((b * b - a * a) * Math.sin((end * Math.PI) / 90)) / 2,
  };
  const type = end - start < 180 ? 'and' : 'or';
  if (start % 180 === 0 || end % 180 === 0) return { type, left, right };
  const half = (positive: boolean): ClipNode => ({ type: 'clip', a: 0, b: positive ? 1 : -1, c: 0 });
  const startHalf = Math.trunc(start / 180);
  const endHalf = Math.trunc(end / 180);
  if ((startHalf + endHalf) % 2 === 1) {
    return {
      type: 'or',
      left: { type: 'and', left: half(startHalf % 2 === 0), right: left },
      right: { type: 'and', left: half(endHalf % 2 === 0), right },
    };
  }
  return { type, left: { type, left, right }, right: half(end < 180 || end > 540) };
}

// --------------------------------------------------------------- ImageDraw

export interface ShapeOptions {
  fill?: Color;
  outline?: Color;
  width?: number;
}

const toInts = (points: readonly Point[]): Point[] => points.map(([x, y]) => [Math.trunc(x), Math.trunc(y)]);

/**
 * PIL.ImageDraw.Draw(image) for modes L, RGB and RGBA. Shapes replace pixels, including alpha, without
 * blending. Text uses ImageFont.load_default() and needs `await initImageCodec()`.
 */
export class ImageDraw {
  private readonly raster: Raster;

  constructor(image: Image) {
    if (!['L', 'RGB', 'RGBA'].includes(image.mode)) throw new PyError('ValueError', 'mode mismatch');
    this.raster = image.load();
  }

  private pen(color: Color): Pen {
    return new Pen(this.raster, getInk(this.raster.mode, color));
  }

  /** draw.line(points, fill, width), without joints */
  line(points: readonly Point[], fill: Color, width = 1): void {
    if (width === 0) return;
    const pen = this.pen(fill);
    const xy = toInts(points);
    for (let i = 0; i + 1 < xy.length; i++) {
      const [[x0, y0], [x1, y1]] = [xy[i], xy[i + 1]];
      if (width === 1) pen.line(x0, y0, x1, y1);
      else pen.wideLine(x0, y0, x1, y1, width);
    }
    if (width === 1 && xy.length > 1) pen.point(...xy[xy.length - 1]);
  }

  /** draw.polygon(points, fill) */
  polygon(points: readonly Point[], fill: Color): void {
    if (points.length < 2) {
      throw new PyError('TypeError', 'coordinate list must contain at least 2 coordinates');
    }
    this.pen(fill).fillPolygon(toInts(points));
  }

  private static checkBox([x0, y0, x1, y1]: Box): void {
    if (x1 < x0) throw new PyError('ValueError', 'x1 must be greater than or equal to x0');
    if (y1 < y0) throw new PyError('ValueError', 'y1 must be greater than or equal to y0');
  }

  private fillBox(box: Box, fill: Color): void {
    ImageDraw.checkBox(box);
    const [x0, y0, x1, y1] = box.map(Math.trunc);
    this.pen(fill).fillRectangle(x0, y0, x1, y1);
  }

  /** Pillow skips an outline that has the fill color. */
  private hasOutline({ fill, outline, width = 1 }: ShapeOptions): boolean {
    if (outline === undefined || width === 0) return false;
    if (fill === undefined) return true;
    const { mode } = this.raster;
    return String(getInk(mode, fill)) !== String(getInk(mode, outline));
  }

  /** draw.rectangle(box, fill, outline, width) */
  rectangle(box: Box, options: ShapeOptions): void {
    if (options.fill !== undefined) this.fillBox(box, options.fill);
    if (!this.hasOutline(options)) return;
    ImageDraw.checkBox(box);
    const [x0, y0, x1, y1] = box.map(Math.trunc);
    const pen = this.pen(options.outline!);
    const width = options.width ?? 1;
    for (let i = 0; i < width; i++) {
      pen.hline(x0, y0 + i, x1);
      pen.hline(x0, y1 - i, x1);
      pen.line(x1 - i, y0 + width, x1 - i, y1 - width + 1);
      pen.line(x0 + i, y0 + width, x0 + i, y1 - width + 1);
    }
  }

  /** draw.ellipse(box, fill, outline, width) */
  ellipse(box: Box, options: ShapeOptions): void {
    if (options.fill === undefined && options.outline === undefined) return;
    ImageDraw.checkBox(box);
    const [x0, y0, x1, y1] = box.map(Math.trunc);
    if (options.fill !== undefined) this.pen(options.fill).ellipse(x0, y0, x1, y1, x1 - x0 + y1 - y0);
    if (this.hasOutline(options)) this.pen(options.outline!).ellipse(x0, y0, x1, y1, options.width ?? 1);
  }

  /** draw.rounded_rectangle(box, radius, fill, outline, width) with four rounded corners */
  roundedRectangle(box: Box, radius: number, options: ShapeOptions): void {
    ImageDraw.checkBox(box);
    let d = Math.min(box[2] - box[0], box[3] - box[1], radius * 2);
    const [x0, y0, x1, y1] = box.map(pyRound);
    const fullX = d >= x1 - x0 - 1;
    if (fullX) d = x1 - x0;
    const fullY = d >= y1 - y0 - 1;
    if (fullY) d = y1 - y0;
    if (fullX && fullY) {
      this.ellipse(box, options);
      return;
    }
    if (d === 0) {
      this.rectangle(box, options);
      return;
    }
    const r = Math.floor(d / 2);
    const { fill, outline, width = 1 } = options;

    const corners: [Box, number, number][] = fullX
      ? [[[x0, y0, x0 + d, y0 + d], 180, 360], [[x0, y1 - d, x0 + d, y1], 0, 180]]
      : fullY
        ? [[[x0, y0, x0 + d, y0 + d], 90, 270], [[x1 - d, y0, x1, y0 + d], 270, 450]]
        : [
            [[x0, y0, x0 + d, y0 + d], 180, 270], [[x1 - d, y0, x1, y0 + d], 270, 360],
            [[x1 - d, y1 - d, x1, y1], 0, 90], [[x0, y1 - d, x0 + d, y1], 90, 180],
          ];
    const drawCorners = (pen: Pen, pie: boolean) => {
      for (const [corner, start, end] of corners) {
        const [cx0, cy0, cx1, cy1] = corner.map(Math.trunc);
        const a = cx1 - cx0;
        const b = cy1 - cy0;
        pen.ellipse(cx0, cy0, cx1, cy1, pie ? a + b : width, (pie ? pieClip : arcClip)(a, b, start, end));
      }
    };
    if (fill !== undefined) {
      drawCorners(this.pen(fill), true);
      if (fullX) this.fillBox([x0, y0 + r + 1, x1, y1 - r - 1], fill);
      else if (x1 - r - 1 >= x0 + r + 1) this.fillBox([x0 + r + 1, y0, x1 - r - 1, y1], fill);
      if (!fullX && !fullY) {
        this.fillBox([x0, y0 + r + 1, x0 + r, y1 - r - 1], fill);
        this.fillBox([x1 - r, y0 + r + 1, x1, y1 - r - 1], fill);
      }
    }
    if (outline !== undefined && this.hasOutline(options)) {
      drawCorners(this.pen(outline), false);
      if (!fullX) {
        this.fillBox([x0 + r + 1, y0, x1 - r - 1, y0 + width - 1], outline);
        this.fillBox([x0 + r + 1, y1 - width + 1, x1 - r - 1, y1], outline);
      }
      if (!fullY) {
        this.fillBox([x0, y0 + r + 1, x0 + width - 1, y1 - r - 1], outline);
        this.fillBox([x1 - width + 1, y0 + r + 1, x1, y1 - r - 1], outline);
      }
    }
  }

  /** draw.text((x, y), text, fill) with the default font. Coordinates must be integers. */
  text(x: number, y: number, text: string, fill: Color): void {
    const ink = getInk(this.raster.mode, fill);
    for (const line of splitLines(y, text)) {
      const { width, height, left, top } = textSize(line.text);
      decompressionBombCheck(width, height);
      if (width > 0 && height > 0) {
        this.drawMask(x + left, line.y + top, width, height, renderText(line.text, width, height), ink);
      }
    }
  }

  /** draw.textbbox((x, y), text) with the default font */
  textbbox(x: number, y: number, text: string): [number, number, number, number] {
    const boxes = splitLines(y, text).map((line): Box => {
      const { width, height, left, top } = textSize(line.text);
      return [x + left, line.y + top, x + left + width, line.y + top + height];
    });
    return [
      Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])),
      Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3])),
    ];
  }

  /** fill_mask_L() */
  private drawMask(
    x0: number, y0: number, width: number, height: number, mask: Uint8Array, ink: readonly number[],
  ): void {
    const { data, width: w, height: h, mode } = this.raster;
    const bands = bandNames(mode).length;
    for (let y = Math.max(0, -y0); y < height && y + y0 < h; y++) {
      for (let x = Math.max(0, -x0); x < width && x + x0 < w; x++) {
        const alpha = mask[y * width + x];
        const o = ((y + y0) * w + x + x0) * bands;
        for (let c = 0; c < bands; c++) {
          // Fully transparent pixels take the color without blending.
          const full = mode === 'RGBA' && c !== 3 && alpha !== 0 && data[o + 3] === 0;
          data[o + c] = blend(full ? 255 : alpha, data[o + c], ink[c]);
        }
      }
    }
  }
}

/** ImageText._split() for left-aligned text */
function splitLines(y: number, text: string): { y: number; text: string }[] {
  const lines = text.split('\n');
  if (lines.length === 1) return [{ y, text }];
  const { height, top } = textSize('A');
  const spacing = top + height + 4;
  return lines.map((line, i) => ({ y: y + i * spacing, text: line }));
}
