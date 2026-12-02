// SPDX-License-Identifier: AGPL-3.0-only
// Ported from svgelements 1.9.6 (MIT, see LICENSE.svgelements)
// https://github.com/meerk40t/svgelements

import { PyTypeError, ValueError } from "../../engine/errors.ts";
import { pyBool, pyFloatFromString, pyRoundInt, pyTypeName as builtinTypeName } from "../py_builtins.ts";
import { TAU, requireFinite, sqrt } from "../py_math.ts";
import { Color } from "./color.ts";
import { Matrix, Point, type RenderOptions, coordinatePairs, pointsEqual } from "./geometry.ts";
import { Length, type Num, add, div, eq, gt, iadd, imul, lt, min, mul, neg, sub, toReal } from "./length.ts";
import {
  Arc, Close, CubicBezier, Line, Move, PathSegment, QuadraticBezier, type SegmentLength, ellipsePoint, required,
} from "./segments.ts";
import { type Coordinate, type PathCommands, parsePathData } from "./path_data.ts";

/**
 * The attributes of an element. Values are strings, except `attributes` (a Map of strings), `pathd_loaded`
 * (true), and the text of a Text, Desc or Title, which can be null.
 */
export type Values = Map<string, unknown>;

/** `Length(values.get(key, fallback)).value()`. */
export function lengthValue(values: Values, key: string, fallback: string | Num = null): Num {
  return new Length(values.has(key) ? values.get(key) as string | null : fallback).value();
}

/**
 * Any element. Fields are assigned by initialize(), which the base constructor calls, so subclasses must declare
 * their fields without initializers. Attributes that the Python class does not have are undefined.
 */
export class SVGElement {
  declare id: string | null;
  declare values: Values;
  /** Assigned by SVG.parse(). */
  declare clip_path?: SVGElement | null;
  /** Assigned by SVG.parse(). */
  declare clip_rule?: string;

  constructor(source?: unknown) {
    this.initialize(source);
  }

  protected initialize(source: unknown): void {
    this.values = new Map(source instanceof Map ? source as Values : []);
    this.readValues(this.values);
  }

  /** `property_by_values`. */
  protected readValues(values: Values): void {
    this.id = (values.get("id") ?? null) as string | null;
  }
}

/** `Transformable`: an element with a transform. */
export interface Transformable {
  transform: Matrix;
  apply: boolean;
}

export function readTransform(element: Transformable, values: Values): void {
  element.transform = new Matrix((values.get("transform") ?? "") as string);
  element.apply = values.has("apply") ? pyBool(values.get("apply")) : true;
}

/** `Transformable.rotation`. */
function rotationOf({ transform, apply }: Transformable): number {
  if (!apply) return 0;
  const prx = new Point(1, 0).imul(transform);
  return new Point(0, 0).imul(transform).angleTo(prx);
}

/** `GraphicObject`: an element that is drawn. */
export interface GraphicObject extends Transformable {
  values: Values;
  stroke: Color | null;
  fill: Color | null;
  stroke_width: Num;
}

function readPaint(values: Values, name: string): Color | null {
  if (!values.has(name)) return null;
  const color = new Color(values.get(name) as string);
  const opacity = values.get(`${name}-opacity`) ?? values.get(`${name}_opacity`);
  if (opacity !== undefined && color.value !== null) {
    try {
      color.opacity = pyFloatFromString(opacity as string);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
    }
  }
  return color;
}

export function readGraphic(element: GraphicObject, values: Values): void {
  element.stroke = readPaint(values, "stroke");
  element.fill = readPaint(values, "fill");
  element.stroke_width = lengthValue(values, "stroke-width", lengthValue(values, "stroke_width", 1));
}

/** `GraphicObject.render`. A percentage is relative to the diagonal of the viewport. */
export function renderGraphic(element: GraphicObject, options: RenderOptions): void {
  if (!(element.stroke_width instanceof Length)) return;
  const { width = null, height = null } = options;
  const diagonal = sqrt(toReal(add(mul(width, width), mul(height, height))));
  element.stroke_width = element.stroke_width.value({ ...options, relative_length: diagonal });
}

/** `GraphicObject.reify`. */
export function reifyGraphic(element: GraphicObject): void {
  if (!element.apply || element.stroke_width === null) return;
  let { transform } = element;
  const vectorEffect = element.values.get("vector-effect") as string | undefined;
  if (vectorEffect?.includes("non-scaling-stroke")) {
    transform = new Matrix((element.values.get("viewport_transform") ?? "") as string);
  }
  element.stroke_width = mul(element.stroke_width, sqrt(Math.abs(transform.determinant)));
}

/** Replaces a length by its value in pixels, when it can be resolved. */
export function renderLength(value: Num, relative: Num | undefined, options: RenderOptions): Num {
  return value instanceof Length ? value.value({ ...options, relative_length: relative }) : value;
}

/** Python 3.12 `sum()`. It compensates rounding errors until a NumPy float is reached. */
function sumLengths(lengths: readonly SegmentLength[]): number {
  let index = 0;
  while (index < lengths.length && lengths[index]!.type === "int") index += 1;
  if (index === lengths.length) return 0;
  // The first other value is added to the integer 0.
  let total = lengths[index]!.value;
  let compensated = lengths[index]!.type === "float";
  let compensation = 0;
  for (index += 1; index < lengths.length; index += 1) {
    const { value, type } = lengths[index]!;
    if (compensated && type === "float") {
      const next = total + value;
      compensation += Math.abs(total) >= Math.abs(value) ? total - next + value : value - next + total;
      total = next;
      continue;
    }
    if (compensated && type === "numpy") {
      if (Number.isFinite(compensation)) total += compensation;
      compensated = false;
    }
    total += value;
  }
  return compensated && Number.isFinite(compensation) ? total + compensation : total;
}

export abstract class Shape extends SVGElement implements GraphicObject {
  declare transform: Matrix;
  declare apply: boolean;
  declare stroke: Color | null;
  declare fill: Color | null;
  declare stroke_width: Num;
  private declare totalLength: number | null;
  private declare lengthRatios: number[];

  protected override initialize(source: unknown): void {
    this.forgetLength();
    super.initialize(source);
  }

  protected override readValues(values: Values): void {
    super.readValues(values);
    readTransform(this, values);
    readGraphic(this, values);
  }

  render(options: RenderOptions): void {
    this.transform.render(options);
    renderGraphic(this, options);
  }

  /** Applies the transform to the attributes, as far as the shape can represent it. */
  abstract reify(): void;

  /** The segments of the shape. */
  abstract segments(transformed?: boolean): PathSegment[];

  isDegenerate(): boolean {
    return false;
  }

  protected forgetLength(): void {
    this.totalLength = null;
    this.lengthRatios = [];
  }

  protected reifyCommon(): void {
    reifyGraphic(this);
    this.forgetLength();
  }

  private measure(segments: readonly PathSegment[]): number {
    if (this.totalLength === null) {
      const lengths = segments.map((segment) => segment.segmentLength());
      const total = sumLengths(lengths);
      this.totalLength = total;
      this.lengthRatios = lengths.map(({ value }) => total === 0 ? value : value / total);
    }
    return this.totalLength;
  }

  length(): number {
    return this.measure(this.segments(false));
  }

  /**
   * The point at a position from 0 to 1. The original application always passes NumPy floats, with which a
   * division by zero does not raise.
   */
  point(position: number): Point | null {
    const segments = this.segments(false);
    const first = segments[0];
    const last = segments[segments.length - 1];
    if (first === undefined || last === undefined) return null;
    try {
      if (position <= 0) return first.point(position);
      if (position >= 1) return last.point(position);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      return this.pointFromList(segments, position);
    }
    if (this.measure(segments) === 0) {
      return segments[pyRoundInt(requireFinite(position * (segments.length - 1)))]!.point(0);
    }
    let segmentStart = 0;
    let segmentPosition = 0;
    let segment = first;
    for (const [index, candidate] of segments.entries()) {
      segment = candidate;
      const segmentEnd = segmentStart + this.lengthRatios[index]!;
      if (segmentEnd >= position) {
        segmentPosition = (position - segmentStart) / (segmentEnd - segmentStart);
        break;
      }
      segmentStart = segmentEnd;
    }
    return segment.point(segmentPosition);
  }

  /** `npoint([position])[0]`. With a list instead of an array, it only works for shapes without any length. */
  private pointFromList(segments: readonly PathSegment[], position: number): Point {
    if (this.measure(segments) !== 0) {
      throw new PyTypeError("'<=' not supported between instances of 'int' and 'list'");
    }
    const points = segments.map((segment) => segment.point(0));
    if (segments.length !== 2) {
      throw new ValueError(
        `could not broadcast input array from shape (${segments.length - 1},2) into shape (1,2)`,
      );
    }
    return points[pyRoundInt(requireFinite(position))]!;
  }
}

/** Python class names. Minification renames the JavaScript classes. */
const classNames = new Map<unknown, string>();

export function registerClassNames(classes: Record<string, unknown>): void {
  for (const [name, type] of Object.entries(classes)) classNames.set(type, name);
}

/** `type(value).__name__`. */
export function pyTypeName(value: unknown): string {
  return classNames.get((value as object | null | undefined)?.constructor) ?? builtinTypeName(value);
}

const isClose = (value: Coordinate): value is "z" | "Z" => value === "z" || value === "Z";

export class Path extends Shape implements PathCommands {
  // The base constructor creates this list before it parses path data.
  protected declare list: PathSegment[];

  /** Path data, a shape, a subpath, attributes, an array of segments, or any number of segments. */
  constructor(...args: readonly unknown[]) {
    super(args);
  }

  protected override initialize(source: unknown): void {
    const args = source as readonly unknown[];
    const first = args[0];
    this.list = [];
    if (args.length >= 1 && first instanceof Shape) this.copyShape(first);
    else super.initialize(args.length >= 1 ? first : undefined);

    if (args.length !== 1) {
      for (const segment of args) {
        if (!(segment instanceof PathSegment)) {
          throw new ValueError(
            `Object not PathSegment when instantiating a Path: ${pyTypeName(segment)}`,
          );
        }
      }
      this.list.push(...args as readonly PathSegment[]);
    } else if (first instanceof Subpath) {
      this.list = first.segments(false);
      this.copyShape(first.path);
    } else if (first instanceof Shape) {
      this.list = [...first.segments(false)];
    } else if (typeof first === "string") {
      this.parse(first);
    } else if (Array.isArray(first)) {
      this.list = [...first as PathSegment[]];
      this.validateConnections();
    } else if (first instanceof PathSegment) {
      this.list.push(first);
    }

    // A shape that becomes a Path can have inherited the `d` attribute.
    if (this.values.has("d") && !pyBool(this.values.get("pathd_loaded") ?? false)) {
      this.parse(this.values.get("d") as string | null);
      this.values.set("pathd_loaded", true);
    }
  }

  /** `Shape.property_by_object`. */
  private copyShape(shape: Shape): void {
    this.forgetLength();
    this.id = shape.id;
    this.values = new Map(shape.values);
    this.transform = new Matrix(shape.transform);
    this.apply = shape.apply;
    this.fill = shape.fill && new Color(shape.fill);
    this.stroke = shape.stroke && new Color(shape.stroke);
    this.stroke_width = shape.stroke_width === null ? null : new Length(shape.stroke_width).value();
  }

  /** The number of segments. */
  get size(): number {
    return this.list.length;
  }

  /** `path[index]` for 0 <= index < size. */
  at(index: number): PathSegment {
    return this.list[index]!;
  }

  [Symbol.iterator](): Iterator<PathSegment> {
    return this.list[Symbol.iterator]();
  }

  /** `path[start:stop] = segments`. */
  setSlice(start: number, stop: number, segments: readonly PathSegment[]): void {
    this.list = [...this.list.slice(0, start), ...segments, ...this.list.slice(stop)];
    this.forgetLength();
    this.validateConnections();
  }

  append(segment: PathSegment): void {
    this.forgetLength();
    const previous = this.list[this.list.length - 1];
    this.list.push(segment);
    if (previous !== undefined) {
      if (previous.end !== null && segment.start === null) segment.start = new Point(previous.end);
      else if (previous.end === null && segment.start !== null) previous.end = new Point(segment.start);
      else if (!pointsEqual(previous.end, segment.start)) segment.start = new Point(previous.end);
    }
    if (segment instanceof Close) this.validateLastClose(segment);
  }

  /** Makes a new close segment end at the last move. */
  private validateLastClose(close: Close): void {
    for (let index = this.list.length - 1; index >= 0; index -= 1) {
      const segment = this.list[index]!;
      if (segment instanceof Move) {
        close.end = new Point(segment.end);
        return;
      }
    }
    const { end } = this.list[0]!;
    close.end = end === null ? null : new Point(end);
  }

  /** Connects all adjacent segments, and all close segments to the last move. */
  private validateConnections(): void {
    let closePoint: Point | null = null;
    let last: PathSegment | null = null;
    for (const segment of this.list) {
      if (closePoint === null || segment instanceof Move) closePoint = segment.end;
      if (last !== null) {
        if (segment.start === null && last.end !== null) segment.start = new Point(last.end);
        else if (last.end === null && segment.start !== null) last.end = new Point(segment.start);
        else if (!pointsEqual(last.end, segment.start)) segment.start = new Point(last.end);
      }
      if (segment instanceof Close && closePoint !== null && !pointsEqual(segment.end, closePoint)) {
        segment.end = new Point(closePoint);
      }
      last = segment;
    }
  }

  parse(pathData: string | null): void {
    if (pathData === null) throw new PyTypeError("object of type 'NoneType' has no len()");
    parsePathData(this, pathData);
  }

  get currentPoint(): Point | null {
    const end = this.list[this.list.length - 1]?.end ?? null;
    return end === null ? null : new Point(end);
  }

  /** The destination of a close command. */
  private get closePoint(): Point | null {
    for (let index = this.list.length - 1; index >= 0; index -= 1) {
      const segment = this.list[index]!;
      if (segment instanceof Move) {
        if (segment.end !== null) return segment.end;
        break;
      }
    }
    return this.list[0]?.end ?? null;
  }

  private resolve(coordinate: Coordinate): Point | readonly [Num, Num] | null {
    return isClose(coordinate) ? this.closePoint : coordinate;
  }

  /** The control point that a smooth command starts with. */
  private get smoothPoint(): Point | null {
    const start = this.currentPoint;
    const last = this.list[this.list.length - 1];
    let control: Point | null;
    if (last instanceof QuadraticBezier) control = last.control;
    else if (last instanceof CubicBezier) control = last.control2;
    else return start;
    const reflected = required(control, "reflected_across");
    if (start === null) {
      throw new PyTypeError("unsupported operand type(s) for -: 'NoneType' and 'Point'");
    }
    return start.add(start.sub(reflected));
  }

  move(end: Coordinate, relative: boolean): void {
    this.append(new Move(this.currentPoint, this.resolve(end), { relative }));
  }

  line(end: Coordinate, relative: boolean): void {
    this.append(new Line(this.currentPoint, this.resolve(end), { relative }));
  }

  vertical(y: number | null, relative: boolean): void {
    const start = this.currentPoint;
    const { x, y: startY } = required(start, "x");
    this.append(new Line(start, new Point(x, relative ? add(startY, y) : y), { relative }));
  }

  horizontal(x: number | null, relative: boolean): void {
    const start = this.currentPoint;
    if (relative) {
      const { x: startX, y } = required(start, "x");
      this.append(new Line(start, new Point(add(startX, x), y), { relative }));
    } else {
      this.append(new Line(start, new Point(x, required(start, "y").y), { relative }));
    }
  }

  smoothQuad(end: Coordinate, relative: boolean): void {
    const start = this.currentPoint;
    const control = this.smoothPoint;
    this.append(new QuadraticBezier(start, control, this.resolve(end), { relative, smooth: true }));
  }

  quad(control: Coordinate, end: Coordinate, relative: boolean): void {
    const start = this.currentPoint;
    const resolved = this.resolve(control);
    this.append(
      new QuadraticBezier(start, resolved, isClose(control) ? resolved : this.resolve(end), {
        relative,
        smooth: false,
      }),
    );
  }

  smoothCubic(control2: Coordinate, end: Coordinate, relative: boolean): void {
    const start = this.currentPoint;
    const control1 = this.smoothPoint;
    const resolved = this.resolve(control2);
    this.append(
      new CubicBezier(start, control1, resolved, isClose(control2) ? resolved : this.resolve(end), {
        relative,
        smooth: true,
      }),
    );
  }

  cubic(control1: Coordinate, control2: Coordinate, end: Coordinate, relative: boolean): void {
    const start = this.currentPoint;
    const first = this.resolve(control1);
    const second = isClose(control1) ? first : this.resolve(control2);
    const closed = isClose(control1) || isClose(control2);
    this.append(
      new CubicBezier(start, first, second, closed ? second : this.resolve(end), { relative, smooth: closed }),
    );
  }

  arc(
    rx: number | null,
    ry: number | null,
    rotation: number | null,
    largeArc: boolean | null,
    sweep: boolean | null,
    end: Coordinate,
    relative: boolean,
  ): void {
    const start = this.currentPoint;
    if (rx === null || ry === null) {
      throw new PyTypeError("'<' not supported between instances of 'NoneType' and 'int'");
    }
    this.append(
      Arc.fromSvg(
        start,
        Math.abs(rx),
        Math.abs(ry),
        rotation,
        largeArc ?? false,
        sweep ?? false,
        this.resolve(end),
        { relative },
      ),
    );
  }

  closed(relative: boolean): void {
    this.append(new Close(this.currentPoint, this.closePoint, { relative }));
  }

  *asSubpaths(): Generator<Subpath> {
    let start = 0;
    let current = 0;
    for (const segment of this) {
      if (segment instanceof Move && current !== start) {
        yield new Subpath(this, start, current - 1);
        start = current;
      }
      if (segment instanceof Close) {
        yield new Subpath(this, start, current);
        start = current + 1;
      }
      current += 1;
    }
    if (start !== this.size) yield new Subpath(this, start, this.size - 1);
  }

  reify(): void {
    this.reifyCommon();
    for (const segment of this.list) segment.imul(this.transform);
    this.transform.reset();
  }

  /** The list itself (not a copy) unless a transform is applied. */
  segments(transformed = true): PathSegment[] {
    return transformed && !this.transform.isIdentity()
      ? this.list.map((segment) => segment.mul(this.transform))
      : this.list;
  }
}

/** A window on a part of a Path. */
export class Subpath {
  constructor(readonly path: Path, private readonly start: number, private readonly end: number) {}

  get size(): number {
    return this.end - this.start + 1;
  }

  *[Symbol.iterator](): Generator<PathSegment> {
    for (let index = this.start; index <= this.end && index < this.path.size; index += 1) yield this.path.at(index);
  }

  segments(transformed = true): PathSegment[] {
    const segments = this.path.segments(false).slice(this.start, this.end + 1);
    return transformed ? segments.map((segment) => segment.mul(this.path.transform)) : segments;
  }
}

/** Whether the shape can take over a matrix with this linear part. */
function canScale({ a, b, c, d }: Matrix): boolean {
  return b === 0 && c === 0 && a !== 0 && d !== 0;
}

export class Rect extends Shape {
  declare x: Num;
  declare y: Num;
  declare width: Num;
  declare height: Num;
  declare rx: Num;
  declare ry: Num;

  protected override initialize(source: unknown): void {
    super.initialize(source);
    this.validateRadii();
  }

  protected override readValues(values: Values): void {
    super.readValues(values);
    this.x = lengthValue(values, "x", 0);
    this.y = lengthValue(values, "y", 0);
    this.width = lengthValue(values, "width", 1);
    this.height = lengthValue(values, "height", 1);
    this.rx = lengthValue(values, "rx");
    this.ry = lengthValue(values, "ry");
  }

  private validateRadii(): void {
    let { rx, ry } = this;
    if (rx === null && ry === null) {
      rx = ry = 0;
    }
    if (rx !== null && ry === null) {
      rx = ry = new Length(rx).value({ relative_length: this.width });
    } else if (ry !== null && rx === null) {
      rx = ry = new Length(ry).value({ relative_length: this.height });
    } else {
      rx = new Length(rx).value({ relative_length: this.width });
      ry = new Length(ry).value({ relative_length: this.height });
    }
    if (eq(rx, 0) || eq(ry, 0)) {
      rx = ry = 0;
    } else {
      try {
        rx = min(rx, div(this.width, 2));
        ry = min(ry, div(this.height, 2));
      } catch (error) {
        // The units cannot be compared without the resolution.
        if (!(error instanceof ValueError)) throw error;
      }
    }
    this.rx = rx;
    this.ry = ry;
  }

  segments(transformed = true): PathSegment[] {
    if (this.isDegenerate()) return [];
    const { x, y, width, height } = this;
    let { rx, ry } = this;
    if (lt(rx, 0) && gt(width, 0) || lt(ry, 0) && gt(height, 0)) {
      rx = 0;
      ry = 0;
    }
    const right = () => add(x, width);
    const bottom = () => add(y, height);
    const segments: PathSegment[] = eq(rx, ry) && eq(ry, 0)
      ? [
        new Move(null, [x, y]),
        new Line([x, y], [right(), y]),
        new Line([right(), y], [right(), bottom()]),
        new Line([right(), bottom()], [x, bottom()]),
        new Close([x, bottom()], [x, y]),
      ]
      : [
        new Move(null, [add(x, rx), y]),
        new Line([add(x, rx), y], [sub(right(), rx), y]),
        Arc.corner([sub(right(), rx), y], [right(), add(y, ry)], rx, ry),
        new Line([right(), add(y, ry)], [right(), sub(bottom(), ry)]),
        Arc.corner([right(), sub(bottom(), ry)], [sub(right(), rx), bottom()], rx, ry),
        new Line([sub(right(), rx), bottom()], [add(x, rx), bottom()]),
        Arc.corner([add(x, rx), bottom()], [x, sub(bottom(), ry)], rx, ry),
        new Line([x, sub(bottom(), ry)], [x, add(y, ry)]),
        Arc.corner([x, add(y, ry)], [add(x, rx), y], rx, ry),
        new Close([add(x, rx), y], [add(x, rx), y]),
      ];
    return !transformed || this.transform.isIdentity()
      ? segments
      : segments.map((segment) => segment.mul(this.transform));
  }

  /** Does nothing for rotated, skewed and flipped rectangles. */
  reify(): void {
    const { a: scaleX, d: scaleY, e, f } = this.transform;
    if (scaleX * scaleY < 0 || !canScale(this.transform)) return;
    this.reifyCommon();
    this.x = imul(this.x, scaleX);
    this.y = imul(this.y, scaleY);
    this.x = iadd(this.x, e);
    this.y = iadd(this.y, f);
    this.transform.imul(Matrix.translate(neg(e), neg(f)));
    this.rx = mul(scaleX, this.rx);
    this.ry = mul(scaleY, this.ry);
    this.width = mul(scaleX, this.width);
    this.height = mul(scaleY, this.height);
    this.transform.imul(Matrix.scale(1 / scaleX, 1 / scaleY));
  }

  override render(options: RenderOptions): void {
    super.render(options);
    this.x = renderLength(this.x, options.width, options);
    this.y = renderLength(this.y, options.height, options);
    this.width = renderLength(this.width, options.width, options);
    this.height = renderLength(this.height, options.height, options);
    this.rx = renderLength(this.rx, options.width, options);
    this.ry = renderLength(this.ry, options.height, options);
  }

  override isDegenerate(): boolean {
    return eq(this.width, 0) || eq(this.height, 0) || this.width === null || this.height === null;
  }
}

abstract class RoundShape extends Shape {
  declare cx: Num;
  declare cy: Num;
  declare rx: Num;
  declare ry: Num;

  protected override readValues(values: Values): void {
    super.readValues(values);
    const cx = lengthValue(values, "cx");
    const cy = lengthValue(values, "cy");
    const rx = lengthValue(values, "rx");
    const ry = lengthValue(values, "ry");
    const r = lengthValue(values, "r");
    this.rx = r ?? rx ?? 1;
    this.ry = r === null ? ry ?? 1 : r;
    this.cx = cx ?? 0;
    this.cy = cy ?? 0;
    if (values.has("center")) {
      const center = new Point(values.get("center") as string);
      this.cx = center.x;
      this.cy = center.y;
    }
  }

  private implicitRadius(x: Num, y: Num): number {
    const point = new Point(x, y).imul(this.transform);
    return new Point(0, 0).imul(this.transform).distanceTo(point);
  }

  private get implicitRx(): Num {
    return this.apply ? this.implicitRadius(this.rx, 0) : this.rx;
  }

  private get implicitRy(): Num {
    return this.apply ? this.implicitRadius(0, this.ry) : this.ry;
  }

  private get implicitCenter(): Point {
    const center = new Point(this.cx, this.cy);
    return this.apply ? center.imul(this.transform) : center;
  }

  private pointAtT(t: number): Point {
    return ellipsePoint(this.implicitCenter, this.implicitRx, this.implicitRy, rotationOf(this), t);
  }

  segments(transformed = true): PathSegment[] {
    const original = this.apply;
    this.apply = transformed;
    const { a, d } = this.transform;
    const step = transformed && a * d < 0 ? -TAU / 4 : TAU / 4;
    const rx = this.implicitRx;
    const ry = this.implicitRy;
    // Like the original, this leaves `apply` changed.
    if (this.isDegenerate()) return [];
    const center = this.implicitCenter;
    const path = new Path();
    const first = this.pointAtT(0);
    path.move([first.x, first.y], false);
    let start = 0;
    let end = step;
    for (let index = 0; index < 4; index += 1) {
      path.append(
        Arc.ofEllipse(this.pointAtT(start), this.pointAtT(end), center, rx, ry, rotationOf(this), step),
      );
      start = end;
      end += step;
    }
    path.closed(false);
    this.apply = original;
    return path.segments(transformed);
  }

  /** Does nothing for rotated, skewed and flipped shapes. */
  reify(): void {
    const { a: scaleX, d: scaleY, e, f } = this.transform;
    if (scaleY * scaleX < 0 || !canScale(this.transform)) return;
    this.reifyCommon();
    this.cx = imul(this.cx, scaleX);
    this.cy = imul(this.cy, scaleY);
    this.cx = iadd(this.cx, e);
    this.cy = iadd(this.cy, f);
    this.transform.imul(Matrix.translate(neg(e), neg(f)));
    this.rx = mul(scaleX, this.rx);
    this.ry = mul(scaleY, this.ry);
    this.transform.imul(Matrix.scale(1 / scaleX, 1 / scaleY));
  }

  override render(options: RenderOptions): void {
    super.render(options);
    this.cx = renderLength(this.cx, options.width, options);
    this.cy = renderLength(this.cy, options.height, options);
    this.rx = renderLength(this.rx, options.width, options);
    this.ry = renderLength(this.ry, options.height, options);
  }

  override isDegenerate(): boolean {
    const rx = this.implicitRx;
    const ry = this.implicitRy;
    return eq(rx, 0) || eq(ry, 0);
  }

  override point(position: number): Point {
    return this.pointAtT(TAU * position);
  }
}

export class Ellipse extends RoundShape {}

export class Circle extends RoundShape {}

export class SimpleLine extends Shape {
  declare x1: Num;
  declare y1: Num;
  declare x2: Num;
  declare y2: Num;

  protected override readValues(values: Values): void {
    super.readValues(values);
    this.x1 = lengthValue(values, "x1", 0);
    this.y1 = lengthValue(values, "y1", 0);
    this.x2 = lengthValue(values, "x2", 0);
    this.y2 = lengthValue(values, "y2", 0);
  }

  segments(transformed = true): PathSegment[] {
    const start = new Point(this.x1, this.y1);
    const end = new Point(this.x2, this.y2);
    if (transformed) {
      start.imul(this.transform);
      end.imul(this.transform);
    }
    return [new Move(null, start), new Line(start, end)];
  }

  reify(): void {
    this.reifyCommon();
    const start = new Point(this.x1, this.y1).imul(this.transform);
    this.x1 = start.x;
    this.y1 = start.y;
    const end = new Point(this.x2, this.y2).imul(this.transform);
    this.x2 = end.x;
    this.y2 = end.y;
    this.transform.reset();
  }

  override render(options: RenderOptions): void {
    super.render(options);
    this.x1 = renderLength(this.x1, options.width, options);
    this.y1 = renderLength(this.y1, options.height, options);
    this.x2 = renderLength(this.x2, options.width, options);
    this.y2 = renderLength(this.y2, options.height, options);
  }
}

abstract class Polyshape extends Shape {
  declare points: Point[];

  protected override readValues(values: Values): void {
    super.readValues(values);
    this.points = values.has("points")
      ? coordinatePairs(values.get("points") as string).map(([x, y]) => new Point(x, y))
      : [];
  }

  segments(transformed = true): PathSegment[] {
    const points = this.transform.isIdentity() || !transformed
      ? this.points
      : this.points.map((point) => new Point(point).imul(this.transform));
    const first = points[0];
    if (first === undefined) return [];
    const segments: PathSegment[] = [new Move(null, first)];
    let last = first;
    for (const point of points.slice(1)) {
      segments.push(new Line(last, point));
      last = point;
    }
    if (this instanceof Polygon) segments.push(new Close(last, first));
    return segments;
  }

  reify(): void {
    this.reifyCommon();
    for (const point of this.points) point.imul(this.transform);
    this.transform.reset();
  }

  override isDegenerate(): boolean {
    return this.points.length === 0;
  }
}

export class Polyline extends Polyshape {}

export class Polygon extends Polyshape {}

registerClassNames({
  SVGElement, Path, Rect, Ellipse, Circle, SimpleLine, Polyline, Polygon, Subpath,
  Move, Line, Close, QuadraticBezier, CubicBezier, Arc, Point, Matrix, Color, Length,
});
