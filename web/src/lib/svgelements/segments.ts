// SPDX-License-Identifier: AGPL-3.0-only
// Ported from svgelements 1.9.6 (MIT, see LICENSE.svgelements)
// https://github.com/meerk40t/svgelements

import { BuiltinError, PyTypeError, ValueError, ZeroDivisionError } from "../../engine/errors.ts";
import { fma } from "../fma.ts";
import {
  TAU, acos, atan2, complexAbs, cos, degrees, floatDiv, floatMod, log, numpyCos, numpySin, radians, sin, sqrt,
  tan,
} from "../py_math.ts";
import { Matrix, Point, type PointSource, angleFromDegrees, pointsEqual } from "./geometry.ts";
import { ERROR, Length, type Num, add, mul, noAttribute, pyStr, sub, toReal, unsupported } from "./length.ts";
import { ellipeinc, quad } from "./scipy.ts";

const MIN_DEPTH = 5;

/** Which Python type a length has. `sum()` adds float, int and NumPy values differently. */
export interface SegmentLength {
  value: number;
  type: "int" | "float" | "numpy";
}

export interface SegmentOptions {
  relative?: boolean;
  smooth?: boolean;
}

const pointOrNone = (source: PointSource): Point | null => source === null ? null : new Point(source);

/** Unpacks a point into two variables, as in `x0, y0 = self.start`. */
function unpack(point: Point | null): Point {
  if (point === null) throw new PyTypeError("cannot unpack non-iterable NoneType object");
  return point;
}

/** The point that a method of the original expects; None fails when it reads the first attribute. */
export function required(point: Point | null, attribute: string): Point {
  if (point === null) throw noAttribute(attribute);
  return point;
}

export abstract class PathSegment {
  readonly relative: boolean;
  readonly smooth: boolean;
  start: Point | null;
  end: Point | null;

  constructor(start: PointSource, end: PointSource, options: SegmentOptions = {}) {
    this.relative = options.relative ?? false;
    this.smooth = options.smooth ?? true;
    this.start = pointOrNone(start);
    this.end = pointOrNone(end);
  }

  abstract copy(): PathSegment;

  /** The points that a matrix changes. */
  protected abstract points(): (Point | null)[];

  /** `self *= matrix`. Changes the points in place. */
  imul(matrix: Matrix): this {
    for (const point of this.points()) point?.imul(matrix);
    return this;
  }

  /** `self * matrix`. */
  mul(matrix: Matrix): PathSegment {
    return this.copy().imul(matrix);
  }

  point(position: number): Point {
    return new Point(this.npoint([position])[0]!);
  }

  abstract npoint(positions: readonly number[]): (Point | null | readonly [number, number])[];

  abstract segmentLength(): SegmentLength;

  length(): number {
    return this.segmentLength().value;
  }

  /** Approximates the length with straight lines. */
  protected lineLength(): number {
    return segmentLength(this, 0, 1, null, null, 0);
  }
}

function segmentLength(
  curve: PathSegment,
  start: number,
  end: number,
  startPoint: Point | null,
  endPoint: Point | null,
  depth: number,
): number {
  const first = startPoint ?? curve.point(start);
  const last = endPoint ?? curve.point(end);
  const middle = (start + end) / 2;
  const middlePoint = curve.point(middle);
  const direct = last.sub(first).abs();
  const total = middlePoint.sub(first).abs() + last.sub(middlePoint).abs();
  if (total - direct > ERROR || depth < MIN_DEPTH) {
    return segmentLength(curve, start, middle, first, middlePoint, depth + 1) +
      segmentLength(curve, middle, end, middlePoint, last, depth + 1);
  }
  return total;
}

export class Move extends PathSegment {
  copy(): Move {
    return new Move(this.start, this.end, { relative: this.relative });
  }

  protected points(): (Point | null)[] {
    return [this.start, this.end];
  }

  override point(_position: number): Point {
    return new Point(this.end);
  }

  npoint(positions: readonly number[]): (Point | null)[] {
    return positions.map(() => this.end);
  }

  segmentLength(): SegmentLength {
    return { value: 0, type: "int" };
  }
}

/** `slope * x + offset` with one rounding, if the values are not near the limits of fma(). */
function fused(slope: number, x: number, offset: number): number {
  const value = fma(slope, x, offset);
  return Number.isFinite(value) ? value : slope * x + offset;
}

/** `np.interp([position], [0, 1], [first, second])`. The reference NumPy build uses fused multiply-add. */
function interpolate(position: number, first: Num, second: Num): number {
  if (typeof first !== "number" || typeof second !== "number") {
    throw new PyTypeError("Cannot cast array data from dtype('O') to dtype('float64') according to the rule 'safe'");
  }
  if (Number.isNaN(position)) return position;
  if (position <= 0) return first;
  if (position >= 1) return second;
  const slope = second - first;
  let value = fused(slope, position, first);
  if (Number.isNaN(value)) {
    value = fused(slope, position - 1, second);
    if (Number.isNaN(value) && first === second) value = first;
  }
  return value;
}

abstract class Linear extends PathSegment {
  protected points(): (Point | null)[] {
    return [this.start, this.end];
  }

  npoint(positions: readonly number[]): (readonly [number, number])[] {
    const start = required(this.start, "x");
    const end = required(this.end, "x");
    return positions.map((position) => [
      interpolate(position, start.x, end.x),
      interpolate(position, start.y, end.y),
    ]);
  }

  segmentLength(): SegmentLength {
    if (this.start === null || this.end === null) return { value: 0, type: "int" };
    return { value: Point.distance(this.end, this.start), type: "float" };
  }
}

export class Close extends Linear {
  copy(): Close {
    return new Close(this.start, this.end, { relative: this.relative });
  }
}

export class Line extends Linear {
  copy(): Line {
    return new Line(this.start, this.end, { relative: this.relative });
  }
}

/** `complex(point)`, as [real, imaginary]. */
function toComplex(point: Point): [number, number] {
  const { x, y } = point;
  // y * 1j
  if (y === null) throw new PyTypeError("unsupported operand type(s) for *: 'NoneType' and 'complex'");
  if (y instanceof Length) {
    if (y.amount !== 0) throw new ValueError("");
    if (x === null) throw unsupported("+", x, 0);
    throw new PyTypeError(
      x instanceof Length
        ? "__complex__ returned non-complex (type Length)"
        : "__complex__ returned non-complex (type float)",
    );
  }
  const real = y * 0 - 0;
  const imaginary = y + 0;
  // x + y * 1j
  if (x === null) throw new PyTypeError("unsupported operand type(s) for +: 'NoneType' and 'complex'");
  if (x instanceof Length) {
    x.add(complexRepr(real, imaginary));
    throw new PyTypeError("__complex__ returned non-complex (type Length)");
  }
  return [x + real, 0 + imaginary];
}

/** `str(complex(real, imaginary))`. */
function complexRepr(real: number, imaginary: number): string {
  const part = (value: number) => pyStr(value).replace(/\.0$/, "");
  if (Object.is(real, 0)) return `${part(imaginary)}j`;
  const sign = imaginary < 0 || Object.is(imaginary, -0) ? "" : "+";
  return `(${part(real)}${sign}${part(imaginary)}j)`;
}

/** `2 * point`, which the original calculates with complex numbers. */
function twice(point: Point | null): Point {
  if (point === null) throw new PyTypeError("unsupported operand type(s) for *: 'int' and 'NoneType'");
  const [x, y] = toComplex(point);
  return new Point(x * 2 - y * 0, x * 0 + y * 2);
}

const noPointArithmetic = (operator: string, left: string, right: string) =>
  new PyTypeError(`unsupported operand type(s) for ${operator}: '${left}' and '${right}'`);

export class QuadraticBezier extends PathSegment {
  control: Point | null;

  constructor(start: PointSource, control: PointSource, end: PointSource, options?: SegmentOptions) {
    super(start, end, options);
    this.control = pointOrNone(control);
  }

  copy(): QuadraticBezier {
    return new QuadraticBezier(this.start, this.control, this.end, this);
  }

  protected points(): (Point | null)[] {
    return [this.start, this.control, this.end];
  }

  npoint(positions: readonly number[]): (readonly [number, number])[] {
    const p0 = unpack(this.start);
    const p1 = unpack(this.control);
    const p2 = unpack(this.end);
    return positions.map((position) => {
      const rest = 1 - position;
      const square = position * position;
      const restSquare = rest * rest;
      const product = rest * position;
      const at = (v0: Num, v1: Num, v2: Num): Num =>
        add(add(mul(restSquare, v0), mul(2 * product, v1)), mul(square, v2));
      const x = at(p0.x, p1.x, p2.x);
      const y = at(p0.y, p1.y, p2.y);
      return [toReal(x), toReal(y)];
    });
  }

  segmentLength(): SegmentLength {
    return { value: this.exactLength(), type: "float" };
  }

  private exactLength(): number {
    const { start, control, end } = this;
    const doubled = twice(control);
    if (start === null) throw noPointArithmetic("-", "NoneType", "Point");
    const difference = start.sub(doubled);
    if (end === null) throw noPointArithmetic("+", "Point", "NoneType");
    const a = difference.add(end);
    const b = twice(control!.sub(start));
    try {
      const A = mul(4, add(mul(a.x, a.x), mul(a.y, a.y)));
      const B = mul(4, add(mul(a.x, b.x), mul(a.y, b.y)));
      const C = add(mul(b.x, b.x), mul(b.y, b.y));
      return quadraticLength(toReal(A), toReal(B), toReal(C));
    } catch (error) {
      if (!(error instanceof ZeroDivisionError || error instanceof ValueError)) throw error;
      if (a.abs() < 1e-10) return b.abs();
      const k = floatDiv(b.abs(), a.abs());
      return k >= 2 ? b.abs() - a.abs() : a.abs() * (k * k / 2 - k + 1);
    }
  }
}

/** http://www.malczak.info/blog/quadratic-bezier-curve-length/ */
function quadraticLength(A: number, B: number, C: number): number {
  const Sabc = 2 * sqrt(A + B + C);
  const A2 = sqrt(A);
  const A32 = 2 * A * A2;
  const C2 = 2 * sqrt(C);
  const BA = floatDiv(B, A2);
  return floatDiv(
    A32 * Sabc + A2 * B * (Sabc - C2) + (4 * C * A - B * B) * log(floatDiv(2 * A2 + BA + Sabc, BA + C2)),
    4 * A32,
  );
}

export class CubicBezier extends PathSegment {
  control1: Point | null;
  control2: Point | null;

  constructor(
    start: PointSource,
    control1: PointSource,
    control2: PointSource,
    end: PointSource,
    options?: SegmentOptions,
  ) {
    super(start, end, options);
    this.control1 = pointOrNone(control1);
    this.control2 = control1 === null ? null : new Point(control2);
  }

  copy(): CubicBezier {
    return new CubicBezier(this.start, this.control1, this.control2, this.end, this);
  }

  protected points(): (Point | null)[] {
    return [this.start, this.control1, this.control2, this.end];
  }

  npoint(positions: readonly number[]): (readonly [number, number])[] {
    const p0 = unpack(this.start);
    const p1 = unpack(this.control1);
    const p2 = unpack(this.control2);
    const p3 = unpack(this.end);
    return positions.map((position) => {
      const cube = position * position * position;
      const rest = 1 - position;
      const restCube = rest * rest * rest;
      const squareRest = position * position * rest;
      const restSquare = rest * rest * position;
      const at = (v0: Num, v1: Num, v2: Num, v3: Num): Num =>
        add(
          add(mul(restCube, v0), mul(3, add(mul(restSquare, v1), mul(squareRest, v2)))),
          mul(cube, v3),
        );
      const x = at(p0.x, p1.x, p2.x, p3.x);
      const y = at(p0.y, p1.y, p2.y, p3.y);
      return [toReal(x), toReal(y)];
    });
  }

  segmentLength(): SegmentLength {
    let value: number;
    try {
      value = this.integratedLength();
    } catch (error) {
      // The original catches every exception here.
      if (!(error instanceof BuiltinError)) throw error;
      value = this.lineLength();
    }
    return { value, type: "float" };
  }

  private integratedLength(): number {
    const values = [this.start, this.control1, this.control2, this.end].map((source) => {
      if (source === null) throw new PyTypeError("argument after * must be an iterable, not NoneType");
      return [toReal(source.x), toReal(source.y)] as const;
    });
    const [p0, p1, p2, p3] = values as [
      readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number],
    ];
    // Python multiplies a complex number by (factor + 0j), so an infinite part makes the other part NaN.
    const scaled = (re: number, im: number, factor: number) => [re * factor - im * 0, im * factor + re * 0] as const;
    const a = scaled(p1[0] - p0[0], p1[1] - p0[1], 3);
    const b = scaled(p2[0] - p1[0], p2[1] - p1[1], 6);
    const c = scaled(p3[0] - p2[0], p3[1] - p2[1], 3);
    const speed = (t: number): number => {
      const rest = 1 - t;
      const first = scaled(a[0], a[1], rest * rest);
      const half = scaled(b[0], b[1], rest);
      const second = scaled(half[0], half[1], t);
      const third = scaled(c[0], c[1], t * t);
      return complexAbs(first[0] + second[0] + third[0], first[1] + second[1] + third[1]);
    };
    return quad(speed, 0, 1, ERROR, 1000);
  }
}

const QUARTER_TURN = TAU / 4;
const THREE_QUARTERS = 3 * QUARTER_TURN;

/** The t of the point of an ellipse with radii `a` and `b` that is at `angle` from its center. */
export function ellipseT(angle: number, a: number, b: number): number {
  const t = atan2(a * tan(angle), b);
  const turned = floatMod(Math.abs(angle), TAU);
  return THREE_QUARTERS >= turned && turned > QUARTER_TURN ? t + TAU / 2 : t;
}

/** The point of an ellipse at t. */
export function ellipsePoint(center: Point, a: Num, b: Num, rotation: number, t: number): Point {
  const cosRotation = cos(rotation);
  const sinRotation = sin(rotation);
  const cosT = cos(t);
  const sinT = sin(t);
  return new Point(
    sub(add(center.x, mul(mul(a, cosT), cosRotation)), mul(mul(b, sinT), sinRotation)),
    add(add(center.y, mul(mul(a, cosT), sinRotation)), mul(mul(b, sinT), cosRotation)),
  );
}

export class Arc extends PathSegment {
  // The constructors always set these; they start as None only in the original.
  center!: Point;
  prx!: Point;
  pry!: Point;
  sweep!: number;

  private constructor(start: PointSource, end: PointSource, options?: SegmentOptions) {
    super(start, end, options);
  }

  /** `Arc(start, rx, ry, rotation, large_arc, sweep, end)`: the arguments of the A command. */
  static fromSvg(
    start: Point | null,
    rx: number,
    ry: number,
    rotation: number | null,
    largeArc: boolean,
    sweep: boolean,
    end: PointSource,
    options?: SegmentOptions,
  ): Arc {
    const arc = new Arc(null, null, options);
    arc.parameterize(new Point(start), rx, ry, rotation, largeArc, sweep, new Point(end));
    return arc;
  }

  /** `Arc(start, end, rx=rx, ry=ry)`: a clockwise quarter of an ellipse, used for the corners of a Rect. */
  static corner(start: PointSource, end: PointSource, rx: Num, ry: Num): Arc {
    const arc = new Arc(start, end);
    const first = arc.start!;
    const last = arc.end!;
    arc.sweep = QUARTER_TURN;
    arc.center = new Point(first.x, last.y);
    if (Point.orientation(first, arc.center, last) !== 1) arc.center = new Point(last.x, first.y);
    arc.prx = new Point(add(arc.center.x, rx), arc.center.y);
    arc.pry = new Point(arc.center.x, add(arc.center.y, ry));
    return arc;
  }

  /** `Arc(start, end, center, rx=rx, ry=ry, rotation=rotation, sweep=sweep)`. */
  static ofEllipse(
    start: Point,
    end: Point,
    center: Point,
    rx: Num,
    ry: Num,
    rotation: number,
    sweep: number,
  ): Arc {
    const arc = new Arc(start, end);
    arc.center = new Point(center);
    arc.sweep = sweep;
    arc.prx = Point.polar(arc.center, rotation, rx);
    arc.pry = Point.polar(arc.center, rotation + QUARTER_TURN, ry);
    return arc;
  }

  copy(): Arc {
    const arc = new Arc(this.start, this.end, { relative: this.relative });
    arc.center = new Point(this.center);
    arc.prx = new Point(this.prx);
    arc.pry = new Point(this.pry);
    arc.sweep = this.sweep;
    return arc;
  }

  protected points(): (Point | null)[] {
    return [this.start, this.center, this.end, this.prx, this.pry];
  }

  override imul(matrix: Matrix): this {
    super.imul(matrix);
    if (matrix.determinant < 0) this.sweep = -this.sweep;
    return this;
  }

  /** http://www.w3.org/TR/SVG/implnote.html#ArcImplementationNotes */
  private parameterize(
    start: Point,
    rxIn: number,
    ryIn: number,
    rotation: number | null,
    largeArc: boolean,
    sweepFlag: boolean,
    end: Point,
  ): void {
    let rx = rxIn;
    let ry = ryIn;
    this.start = start;
    this.end = end;
    if (pointsEqual(start, end) || rx === 0 || ry === 0) {
      this.sweep = 0;
      this.prx = new Point(start);
      this.pry = new Point(start);
      this.center = new Point(start);
      return;
    }
    const angle = toReal(rotation);
    const cosr = cos(radians(angle));
    const sinr = sin(radians(angle));
    // pointsEqual() has subtracted these values, so they are not None.
    const startX = start.x as number;
    const startY = start.y as number;
    const endX = end.x as number;
    const endY = end.y as number;
    const dx = (startX - endX) / 2;
    const dy = (startY - endY) / 2;
    const x1 = cosr * dx + sinr * dy;
    const x1Square = x1 * x1;
    const y1 = -sinr * dx + cosr * dy;
    const y1Square = y1 * y1;
    let rxSquare = rx * rx;
    let rySquare = ry * ry;

    // Enlarge radii that are too small.
    const radiusCheck = floatDiv(x1Square, rxSquare) + floatDiv(y1Square, rySquare);
    if (radiusCheck > 1) {
      rx *= sqrt(radiusCheck);
      ry *= sqrt(radiusCheck);
      rxSquare = rx * rx;
      rySquare = ry * ry;
    }

    const t1 = rxSquare * y1Square;
    const t2 = rySquare * x1Square;
    let c = sqrt(Math.abs(floatDiv(rxSquare * rySquare - t1 - t2, t1 + t2)));
    if (largeArc === sweepFlag) c = -c;
    const cx1 = floatDiv(c * rx * y1, ry);
    const cy1 = floatDiv(-c * ry * x1, rx);
    const centerX = cosr * cx1 - sinr * cy1 + (startX + endX) / 2;
    const centerY = sinr * cx1 + cosr * cy1 + (startY + endY) / 2;

    const ux = floatDiv(x1 - cx1, rx);
    const uy = floatDiv(y1 - cy1, ry);
    const vx = floatDiv(-x1 - cx1, rx);
    const vy = floatDiv(-y1 - cy1, ry);
    const n = sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy));
    let d = floatDiv(ux * vx + uy * vy, n);
    if (d > 1) d = 1;
    else if (d < -1) d = -1;
    let delta = degrees(acos(d));
    if (ux * vy - uy * vx < 0) delta = -delta;
    delta = floatMod(delta, 360);
    if (!sweepFlag) delta -= 360;

    const rotate = Matrix.rotationAt(angleFromDegrees(angle), centerX, centerY);
    this.center = new Point(centerX, centerY);
    this.prx = new Point(centerX + rx, centerY).imul(rotate);
    this.pry = new Point(centerX, centerY + ry).imul(rotate);
    this.sweep = angleFromDegrees(delta);
  }

  get rx(): number {
    return Point.distance(this.center, this.prx);
  }

  get ry(): number {
    return Point.distance(this.center, this.pry);
  }

  getRotation(): number {
    return Point.angle(this.center, this.prx);
  }

  /** The t of the start point. */
  getStartT(): number {
    const angle = this.center.angleTo(required(this.start, "x"));
    return this.tAtPoint(this.pointAtAngle(angle));
  }

  private pointAtAngle(angle: number): Point {
    const relative = angle - this.getRotation();
    const a = this.rx;
    const b = this.ry;
    return this.pointAtT(a === b ? relative : ellipseT(relative, a, b));
  }

  private tAtPoint(point: Point): number {
    const angle = this.center.angleTo(point);
    return ellipseT(angle - this.getRotation(), this.rx, this.ry);
  }

  private pointAtT(t: number): Point {
    return ellipsePoint(this.center, this.rx, this.ry, this.getRotation(), t);
  }

  npoint(positions: readonly number[]): (readonly [number, number])[] {
    const start = this.start!;
    const end = this.end!;
    if (pointsEqual(start, end) && this.sweep === 0) {
      const point = [toReal(start.x), toReal(start.y)] as const;
      return positions.map(() => point);
    }
    const startT = this.getStartT();
    const rotation = this.getRotation();
    const a = this.rx;
    const b = this.ry;
    const { x: cx, y: cy } = this.center;
    const cosRotation = cos(rotation);
    const sinRotation = sin(rotation);
    return positions.map((position) => {
      const t = startT + this.sweep * position;
      const cosT = numpyCos(t);
      const sinT = numpySin(t);
      const x = sub(add(cx, a * cosT * cosRotation), b * sinT * sinRotation);
      const y = add(add(cy, a * cosT * sinRotation), b * sinT * cosRotation);
      const point = [toReal(x), toReal(y)] as const;
      if (position === 0) return [toReal(start.x), toReal(start.y)];
      if (position === 1) return [toReal(end.x), toReal(end.y)];
      return point;
    });
  }

  segmentLength(): SegmentLength {
    if (this.sweep === 0) return { value: 0, type: "int" };
    const a = this.rx;
    const b = this.ry;
    if (Math.abs(a - b) < ERROR) return { value: Math.abs(a * this.sweep), type: "float" };
    try {
      return { value: this.exactLength(), type: "numpy" };
    } catch (error) {
      // The original catches every exception here.
      if (!(error instanceof BuiltinError)) throw error;
      return { value: this.lineLength(), type: "float" };
    }
  }

  private exactLength(): number {
    const b = this.ry;
    const ratio = floatDiv(this.rx, b);
    const m = 1 - ratio * ratio;
    const phi = this.getStartT();
    return b * Math.abs(ellipeinc(phi + this.sweep, m) - ellipeinc(phi, m));
  }
}

