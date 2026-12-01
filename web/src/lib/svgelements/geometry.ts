// SPDX-License-Identifier: AGPL-3.0-only
// Ported from svgelements 1.9.6 (MIT, see LICENSE.svgelements)
// https://github.com/meerk40t/svgelements

import { IndexError, PyTypeError, ValueError } from "../../engine/errors.ts";
import { pyFloatFromString, pyLower } from "../py_builtins.ts";
import { TAU, cos, hypot, sin, sqrt, tan } from "../py_math.ts";
import {
  ERROR, Length, type LengthOptions, type Num, PATTERN_FLOAT, abs, add, div, eq, gt, imul, le, max, min, mul, neg,
  sub, toReal,
} from "./length.ts";

/** Python's `\s` in a str pattern. It differs from JavaScript's. */
export const WS = "\\t-\\r\\x1c- \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

const REGEX_COORD_PAIR = new RegExp(
  `(${PATTERN_FLOAT})(?:[${WS}]*,[${WS}]*|[${WS}]+|(?=-))(${PATTERN_FLOAT})`,
  "g",
);
const REGEX_FLOAT = new RegExp(PATTERN_FLOAT, "g");

export const listIndexError = () => new IndexError("list index out of range");

/** `REGEX_COORD_PAIR.findall(text)`, with the numbers converted. */
export function coordinatePairs(text: string): [number, number][] {
  return Array.from(text.matchAll(REGEX_COORD_PAIR), (match) => [Number(match[1]), Number(match[2])]);
}

export type PointSource = Point | string | number | Length | readonly [Num, Num] | null;

export class Point {
  x: Num;
  y: Num;

  constructor(x: PointSource, y: Num = null) {
    if (x !== null && y === null) {
      if (typeof x === "string") {
        const pair = coordinatePairs(x)[0];
        if (pair === undefined) throw listIndexError();
        [this.x, this.y] = pair;
      } else if (x instanceof Point) {
        this.x = x.x;
        this.y = x.y;
      } else if (typeof x === "number") {
        // The real and imaginary parts of a number.
        this.x = x;
        this.y = 0;
      } else if (x instanceof Length) {
        throw new PyTypeError("");
      } else {
        [this.x, this.y] = x as readonly [Num, Num];
      }
      return;
    }
    this.x = x as Num;
    this.y = y;
  }

  /** `self *= matrix`. */
  imul(matrix: Matrix): this {
    const x = this.x;
    const y = this.y;
    const newX = add(add(mul(x, matrix.a), mul(y, matrix.c)), mul(1, matrix.e));
    const newY = add(add(mul(x, matrix.b), mul(y, matrix.d)), mul(1, matrix.f));
    this.x = newX;
    this.y = newY;
    return this;
  }

  /** `self + other`. */
  add(other: Point): Point {
    return new Point(add(this.x, other.x), add(this.y, other.y));
  }

  /** `self - other`. */
  sub(other: Point): Point {
    return new Point(sub(this.x, other.x), sub(this.y, other.y));
  }

  /** `abs(self)`. */
  abs(): number {
    return hypot(toReal(this.x), toReal(this.y));
  }

  distanceTo(other: Point): number {
    return this.sub(other).abs();
  }

  angleTo(other: Point): number {
    const p = other.sub(this);
    return Math.atan2(toReal(p.y), toReal(p.x));
  }

  static orientation(p: Point, q: Point, r: Point): 0 | 1 | 2 {
    const value = sub(
      mul(sub(q.y, p.y), sub(r.x, q.x)),
      mul(sub(q.x, p.x), sub(r.y, q.y)),
    );
    if (eq(value, 0)) return 0;
    return gt(value, 0) ? 1 : 2;
  }

  static distance(p1: Point, p2: Point): number {
    let dx = sub(p1.x, p2.x);
    let dy = sub(p1.y, p2.y);
    dx = imul(dx, dx);
    dy = imul(dy, dy);
    return sqrt(toReal(add(dx, dy)));
  }

  static polar(p1: Point, angle: number, r: Num): Point {
    const dx = mul(cos(angle), r);
    const dy = mul(sin(angle), r);
    return new Point(add(p1.x, dx), add(p1.y, dy));
  }

  static angle(p1: Point, p2: Point): number {
    const dy = toReal(sub(p2.y, p1.y));
    return Math.atan2(dy, toReal(sub(p2.x, p1.x)));
  }
}

/** `a == b` for points, which compares with a tolerance. */
export function pointsEqual(a: Point | null, b: Point | null): boolean {
  if (a === null || b === null) return a === b;
  // Like the original, this tests other.x twice and never other.y.
  if (a.x instanceof Length || a.y instanceof Length || b.x instanceof Length) {
    return eq(a.x, b.x) && eq(a.y, b.y);
  }
  return le(abs(sub(a.x, b.x)), ERROR) && le(abs(sub(a.y, b.y)), ERROR);
}

/** `Angle.parse(text)`, in radians. */
export function parseAngle(text: string): number {
  const angle = pyLower(text);
  if (angle.endsWith("deg")) return angleFromDegrees(pyFloatFromString(angle.slice(0, -3)));
  if (angle.endsWith("grad")) return TAU * pyFloatFromString(angle.slice(0, -4)) / 400;
  if (angle.endsWith("rad")) return pyFloatFromString(angle.slice(0, -3));
  if (angle.endsWith("turn")) return TAU * pyFloatFromString(angle.slice(0, -4));
  if (angle.endsWith("%")) return TAU * (pyFloatFromString(angle.slice(0, -1)) / 100);
  return angleFromDegrees(pyFloatFromString(angle));
}

/** `Angle.degrees(value)`, in radians. */
export function angleFromDegrees(value: number): number {
  return TAU * value / 360;
}

const TRANSFORMS = "matrix|translate|translatex|translatey|scale|scalex|scaley|rotate|skew|skewx|skewy";
const TRANSFORM_UNITS = "cm|mm|Q|in|pt|pc|px|em|cx|ch|rem|vw|vh|vmin|vmax|deg|grad|rad|turn|%";
const REGEX_TRANSFORM = new RegExp(`(${TRANSFORMS})[${WS}]*\\(([^)]+)\\)`, "g");
const REGEX_TRANSFORM_PARAMETER = new RegExp(`(${PATTERN_FLOAT})[${WS}]*(${TRANSFORM_UNITS})?`, "g");

/**
 * The matrix [a c e; b d f]. `e` and `f` can be lengths until render() resolves them.
 * Products keep the terms with the constant last row, because 0 * inf is NaN.
 */
export class Matrix {
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  e: Num = 0;
  f: Num = 0;

  constructor(source: string | Matrix = "") {
    if (source instanceof Matrix) this.assign(source.a, source.b, source.c, source.d, source.e, source.f);
    else if (source !== "") this.parse(source).render();
  }

  private assign(a: number, b: number, c: number, d: number, e: Num, f: Num): this {
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    this.e = e;
    this.f = f;
    return this;
  }

  static translate(x: Num, y: Num): Matrix {
    return new Matrix().assign(1, 0, 0, 1, x, y).render();
  }

  static scale(x: number, y: number): Matrix {
    return new Matrix().assign(x, 0, 0, y, 0, 0);
  }

  static rotate(angle: number): Matrix {
    const ct = cos(angle);
    const st = sin(angle);
    return new Matrix().assign(ct, st, -st, ct, 0, 0);
  }

  static skew(angleA: number, angleB: number): Matrix {
    const aa = tan(angleA);
    const bb = tan(angleB);
    return new Matrix().assign(1, bb, aa, 1, 0, 0);
  }

  /** `Matrix.matrix_multiply(m, s)`, stored in this matrix. */
  private setProduct(m: Matrix, s: Matrix): void {
    const zeroE = mul(s.e, 0);
    const a = add(s.a * m.a + s.c * m.b, zeroE);
    const c = add(s.a * m.c + s.c * m.d, zeroE);
    const e = add(add(mul(s.a, m.e), mul(s.c, m.f)), mul(s.e, 1));
    const zeroF = mul(s.f, 0);
    const b = add(s.b * m.a + s.d * m.b, zeroF);
    const d = add(s.b * m.c + s.d * m.d, zeroF);
    const f = add(add(mul(s.b, m.e), mul(s.d, m.f)), mul(s.f, 1));
    this.assign(toReal(a), toReal(b), toReal(c), toReal(d), e, f);
  }

  /** `self *= other`. */
  imul(other: Matrix): this {
    this.setProduct(this, other);
    return this;
  }

  private preCat(other: Matrix): void {
    this.setProduct(other, this);
  }

  private preTranslate(x: Num, y: Num): void {
    this.preCat(Matrix.translate(x, y));
  }

  /** Applies `matrix` around the point (x, y). */
  private preCatAt(matrix: () => Matrix, x: Num, y: Num): void {
    if (eq(x, 0) && eq(y, 0)) {
      this.preCat(matrix());
      return;
    }
    this.preTranslate(x, y);
    this.preCat(matrix());
    this.preTranslate(neg(x), neg(y));
  }

  /** `Matrix(); post_rotate(angle, x, y)`. */
  static rotationAt(angle: number, x: Num, y: Num): Matrix {
    const matrix = new Matrix();
    if (eq(x, 0) && eq(y, 0)) return matrix.imul(Matrix.rotate(angle));
    matrix.imul(Matrix.translate(neg(x), neg(y)));
    matrix.imul(Matrix.rotate(angle));
    matrix.imul(Matrix.translate(x, y));
    return new Matrix().imul(matrix);
  }

  parse(text: string): this {
    for (const [, name, content] of pyLower(text).matchAll(REGEX_TRANSFORM)) {
      const params = Array.from(content!.matchAll(REGEX_TRANSFORM_PARAMETER), (m) => m[1]! + (m[2] ?? ""));
      const param = (index: number): string => {
        const value = params[index];
        if (value === undefined) throw listIndexError();
        return value;
      };
      const length = (index: number): Num => new Length(param(index)).value();
      // A rotation or skew center that starts at the given parameter.
      const x = (index: number): Num => index < params.length ? length(index) : 0;
      const y = (index: number): Num => index + 1 < params.length ? length(index + 1) : 0;
      switch (name) {
        case "matrix": {
          const v = params.map(pyFloatFromString);
          if (v.length === 1) throw new PyTypeError("'float' object is not subscriptable");
          if (v.length > 0 && v.length < 6) throw new IndexError("tuple index out of range");
          this.preCat(v.length === 0 ? new Matrix() : new Matrix().assign(v[0]!, v[1]!, v[2]!, v[3]!, v[4]!, v[5]!));
          break;
        }
        case "translate":
          if (params.length > 0) {
            const tx = length(0);
            this.preTranslate(tx, params.length > 1 ? length(1) : 0);
          }
          break;
        case "translatex":
          this.preTranslate(length(0), 0);
          break;
        case "translatey":
          this.preTranslate(0, length(0));
          break;
        case "scale": {
          const v = params.map(pyFloatFromString);
          if (v.length > 4) {
            throw new PyTypeError(
              `Matrix.pre_scale() takes from 1 to 5 positional arguments but ${v.length + 1} were given`,
            );
          }
          const sx = v[0] ?? 1;
          this.preCatAt(() => Matrix.scale(sx, v[1] ?? sx), v[2] ?? 0, v[3] ?? 0);
          break;
        }
        case "scalex":
          this.preCat(Matrix.scale(pyFloatFromString(param(0)), 1));
          break;
        case "scaley":
          this.preCat(Matrix.scale(1, pyFloatFromString(param(0))));
          break;
        case "rotate": {
          const angle = parseAngle(param(0));
          this.preCatAt(() => Matrix.rotate(angle), x(1), y(1));
          break;
        }
        case "skew": {
          const angleA = parseAngle(param(0));
          if (params.length < 2) break;
          const angleB = parseAngle(param(1));
          this.preCatAt(() => Matrix.skew(angleA, angleB), x(2), y(2));
          break;
        }
        case "skewx": {
          const angle = parseAngle(param(0));
          this.preCatAt(() => Matrix.skew(angle, 0), x(1), y(1));
          break;
        }
        case "skewy": {
          const angle = parseAngle(param(0));
          this.preCatAt(() => Matrix.skew(0, angle), x(1), y(1));
          break;
        }
      }
    }
    return this;
  }

  /** Resolves `e` and `f` if they are lengths. */
  render(options: RenderOptions = {}): this {
    if (this.e instanceof Length) this.e = this.e.value({ ...options, relative_length: options.width });
    if (this.f instanceof Length) this.f = this.f.value({ ...options, relative_length: options.height });
    return this;
  }

  get determinant(): number {
    return this.a * this.d - this.c * this.b;
  }

  reset(): void {
    this.assign(1, 0, 0, 1, 0, 0);
  }

  isIdentity(): boolean {
    return this.a === 1 && this.b === 0 && this.c === 0 && this.d === 1 && eq(this.e, 0) && eq(this.f, 0);
  }
}

/** The arguments of `render()`. */
export interface RenderOptions {
  ppi?: number;
  width?: Num;
  height?: Num;
  viewbox?: LengthOptions["viewbox"];
}

export class Viewbox {
  x: number | null = null;
  y: number | null = null;
  width: number | null = null;
  height: number | null = null;

  constructor(viewbox: string, readonly preserve_aspect_ratio: string | null = null) {
    // A viewBox with fewer than four numbers sets only the first fields.
    const numbers = Array.from(viewbox.matchAll(REGEX_FLOAT), (match) => Number(match[0]));
    this.x = numbers[0] ?? null;
    this.y = numbers[1] ?? null;
    this.width = numbers[2] ?? null;
    this.height = numbers[3] ?? null;
  }

  /** The transform attribute that maps this viewBox to the position and size of an element. */
  transform(element: { x: Num; y: Num; width: Num; height: Num }): string {
    const { x: ex, y: ey, width: eWidth, height: eHeight } = element;
    const { x, y, width, height } = this;
    if (
      ex === null || ey === null || eWidth === null || eHeight === null ||
      x === null || y === null || width === null || height === null
    ) return "";
    let align = "xMidyMid";
    let meetOrSlice = "meet";
    if (this.preserve_aspect_ratio !== null) {
      const parts = this.preserve_aspect_ratio.split(" ");
      align = parts[0]!;
      meetOrSlice = parts[1] ?? "meet";
    }
    let scaleX = div(eWidth, width);
    let scaleY = div(eHeight, height);
    if (align !== "none" && meetOrSlice === "meet") scaleX = scaleY = min(scaleX, scaleY);
    else if (align !== "none" && meetOrSlice === "slice") scaleX = scaleY = max(scaleX, scaleY);
    let translateX = sub(ex, mul(x, scaleX));
    let translateY = sub(ey, mul(y, scaleY));
    align = pyLower(align);
    if (align.includes("xmid")) translateX = add(translateX, div(sub(eWidth, mul(width, scaleX)), 2));
    if (align.includes("xmax")) translateX = add(translateX, sub(eWidth, mul(width, scaleX)));
    if (align.includes("ymid")) translateY = add(translateY, div(sub(eHeight, mul(height, scaleY)), 2));
    if (align.includes("ymax")) translateY = add(translateY, sub(eHeight, mul(height, scaleY)));
    if (scaleX instanceof Length || scaleY instanceof Length) throw new ValueError("");
    const scaled = scaleX !== 1 || scaleY !== 1;
    const scale = scaled ? `scale(${Length.str(scaleX)}, ${Length.str(scaleY)})` : "";
    if (eq(translateX, 0) && eq(translateY, 0)) return scale;
    const translate = `translate(${Length.str(translateX)}, ${Length.str(translateY)})`;
    return scaled ? `${translate} ${scale}` : translate;
  }
}
