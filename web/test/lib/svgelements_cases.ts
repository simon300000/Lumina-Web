// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Runs the reference cases of svgelements and svg_arc_geometry and compares the results with the acceptance rules at
 * the top of svgelements.test.ts. Used by that test and, for the core samples, in browser Workers. The encoding is
 * the same as in tools/oracle/gen_svgelements.py.
 */
import { parseSvgDocument, parseSvgPath } from "../../src/core/svg_arc_geometry";
import { BuiltinError } from "../../src/engine/errors";
import {
  Arc, ClipPath, Close, Color, CubicBezier, Group, Length, Line, Matrix, Move, type Num, Path, type PathSegment,
  Pattern, Point, QuadraticBezier, SVG, type SVGElement, Shape, Use, Viewbox, pyTypeName,
} from "../../src/lib/svgelements/index";
import * as svgelements from "../../src/lib/svgelements/index";

export const MATH_TOLERANCE = 1e-12;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Row = { [key: string]: any };

export function num(value: Num): Json {
  if (value instanceof Length) return { amount: num(value.amount), units: value.units };
  if (value === null || Number.isFinite(value)) return value;
  return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
}

export const operand = (value: Num | string): Num => {
  if (value === "nan") return NaN;
  if (value === "inf" || value === "-inf") return value === "inf" ? Infinity : -Infinity;
  return typeof value === "string" ? new Length(value) : value;
};

export function attempt(action: () => Json): Json {
  try {
    return action();
  } catch (error) {
    if (!(error instanceof BuiltinError)) throw error;
    return { error: [error.name, error.message] };
  }
}

export const point = (value: Point | null): Json => value === null ? null : [num(value.x), num(value.y)];
export const matrix = (m: Matrix): Json => [m.a, m.b, m.c, m.d, m.e, m.f].map(num);
export const viewbox = (v: Viewbox | null): Json =>
  v === null ? null : [num(v.x), num(v.y), num(v.width), num(v.height), v.preserve_aspect_ratio];

function segment(s: PathSegment): Json[] {
  const row = [s.relative, s.smooth, point(s.start), point(s.end)];
  if (s instanceof Move) return ["M", ...row];
  if (s instanceof Line) return ["L", ...row];
  if (s instanceof Close) return ["Z", ...row];
  if (s instanceof QuadraticBezier) return ["Q", ...row, point(s.control)];
  if (s instanceof CubicBezier) return ["C", ...row, point(s.control1), point(s.control2)];
  if (!(s instanceof Arc)) throw new Error("unknown segment");
  return ["A", ...row, point(s.center), point(s.prx), point(s.pry), num(s.sweep), attempt(() => num(s.getStartT()))];
}

export const segments = (items: Iterable<PathSegment>): Json[] => Array.from(items, segment);

const linspace = (count: number) => Array.from({ length: count }, (_, i) => i === count - 1 ? 1 : i * (1 / (count - 1)));

const measures = (shape: Shape, count = 5) => ({
  length: attempt(() => num(shape.length())),
  points: attempt(() => linspace(count).map((t) => point(shape.point(t)))),
});

export function describePath(path: Path): Row {
  const all = [...path];
  return {
    segments: segments(path),
    segment_points: all.map((s) => attempt(() => [0, 0.3, 1].map((t) => point(s.point(t))))),
    segment_lengths: all.map((s) => attempt(() => num(s.length()))),
    subpaths: Array.from(path.asSubpaths(), (subpath) => {
      const single = new Path(subpath);
      const parts = [...subpath];
      if ([...single].some((s, i) => s !== parts[i])) throw new Error("the subpath has other segments");
      return { segments: subpath.segments(false).map((s) => all.indexOf(s)), ...measures(single) };
    }),
    ...measures(path),
  };
}

function field(value: any): Json {
  if (value instanceof Matrix) return matrix(value);
  if (value instanceof Viewbox) return viewbox(value);
  if (value instanceof Color) return value.value === null ? "none" : String(value.value);
  if (value instanceof Uint8Array) return [...value];
  if (Array.isArray(value)) return value.map((item) => item instanceof Point ? point(item) : item);
  if (typeof value === "bigint") return String(value);
  if (typeof value === "string" || typeof value === "boolean" || value === undefined) return value as Json;
  return num(value);
}

const COMMON = ["transform", "apply", "stroke", "fill", "stroke_width"];
const BOX = ["x", "y", "width", "height"];
export const FIELDS: Record<string, string[]> = {
  Path: COMMON,
  Rect: [...COMMON, ...BOX, "rx", "ry"],
  Circle: [...COMMON, "cx", "cy", "rx", "ry"],
  Ellipse: [...COMMON, "cx", "cy", "rx", "ry"],
  SimpleLine: [...COMMON, "x1", "y1", "x2", "y2"],
  Polyline: [...COMMON, "points"],
  Polygon: [...COMMON, "points"],
  Group: ["transform", "apply"],
  SVG: ["transform", "apply", ...BOX, "viewbox"],
  Use: ["transform", "apply", ...BOX],
  ClipPath: ["unit_type"],
  Pattern: [
    ...BOX, "viewbox", "preserve_aspect_ratio", "href", "pattern_content_units", "pattern_transform", "pattern_units",
  ],
  Text: [
    ...COMMON, "text", ...BOX, "dx", "dy", "anchor", "font_style", "font_variant", "font_weight", "font_stretch",
    "font_size", "line_height", "font_family", "path",
  ],
  Image: [
    ...COMMON, ...BOX, "url", "data", "media_type", "viewbox", "preserve_aspect_ratio", "image", "image_width",
    "image_height",
  ],
  Desc: ["desc"],
  Title: ["title"],
  SVGElement: [],
};

export const fields = (element: SVGElement): Row =>
  Object.fromEntries(FIELDS[pyTypeName(element)]!.map((name) => [name, field((element as any)[name])]));

function dumpDocument(root: SVGElement | null): Json {
  if (root === null) return null;
  const pending: SVGElement[] = [root];
  const numbers = new Map<SVGElement, number>([[root, 0]]);
  const attributes: unknown[] = [];
  const reference = (element: SVGElement | null): Json => {
    if (element === null) return null;
    if (!numbers.has(element)) {
      numbers.set(element, pending.length);
      pending.push(element);
    }
    return numbers.get(element)!;
  };
  const value = (item: unknown): Json => {
    if (!(item instanceof Map)) return item as Json;
    if (!attributes.includes(item)) attributes.push(item);
    return attributes.indexOf(item);
  };
  const rows: Row[] = [];
  for (let index = 0; index < pending.length; index += 1) {
    const element = pending[index]!;
    const row: Row = {
      type: pyTypeName(element),
      id: element.id,
      values: Array.from(element.values, ([key, item]) => [key, value(item)]),
      ...fields(element),
    };
    if (
      element instanceof Group || element instanceof Use || element instanceof ClipPath || element instanceof Pattern
    ) row.children = Array.from(element, reference);
    if (element instanceof SVG) {
      row.objects = Array.from(element.objects, ([key, target]) => [key, reference(target)]);
      row.elements = Array.from(element.elements(), reference);
    }
    if (element instanceof Shape) row.segments = attempt(() => segments(element.segments(false)));
    if (element.clip_path !== undefined) row.clip_path = reference(element.clip_path);
    if (element.clip_rule !== undefined) row.clip_rule = element.clip_rule;
    rows.push(row);
  }
  return { elements: rows, attributes: (attributes as Map<string, string>[]).map((item) => [...item]) };
}


const MATH_KEYS = new Set(["length", "points", "segment_lengths"]);

const isNumber = (value: unknown): value is number | "nan" | "inf" | "-inf" =>
  typeof value === "number" || value === "nan" || value === "inf" || value === "-inf";

const shorten = (value: unknown) => JSON.stringify(value)?.slice(0, 300) ?? "undefined";

/** A value that breaks the rules. `structure` means that it is not just another number. */
export interface Difference {
  where: string;
  actual: string;
  expected: string;
  structure: boolean;
  /** The limit for this value: 0 or `MATH_TOLERANCE`. */
  limit: number;
  absolute: number | null;
  relative: number | null;
}

export class Comparison {
  readonly differences: Difference[] = [];
  /** Everything that was compared. */
  readonly results: unknown[] = [];

  /** Compares a complete result. */
  check(actual: unknown, expected: unknown, where: string, math: boolean): void {
    this.results.push(actual);
    this.compare(actual, expected, where, math);
  }

  private add(where: string, actual: unknown, expected: unknown, math: boolean, structure: boolean): void {
    const numbers = typeof actual === "number" && typeof expected === "number";
    const absolute = numbers ? Math.abs(actual - expected) : null;
    this.differences.push({
      where,
      actual: shorten(actual),
      expected: shorten(expected),
      structure,
      limit: math ? MATH_TOLERANCE : 0,
      absolute,
      relative: absolute !== null && expected !== 0 ? absolute / Math.abs(expected as number) : null,
    });
  }

  compare(actual: any, expected: any, where: string, math: boolean): void {
    if (isNumber(actual) && isNumber(expected)) {
      if (actual === expected) return;
      if (math && typeof actual === "number" && typeof expected === "number") {
        const difference = Math.abs(actual - expected);
        if (difference <= MATH_TOLERANCE || difference <= MATH_TOLERANCE * Math.abs(expected)) return;
      }
      this.add(where, actual, expected, math, typeof actual !== typeof expected);
    } else if (Array.isArray(actual) && Array.isArray(expected)) {
      if (actual.length !== expected.length) {
        this.add(where, `${actual.length} items`, `${expected.length} items`, math, true);
      } else if (/^[MLZQCAc][<>]*$/.test(String(expected[0])) && typeof expected[1] === "boolean") {
        this.segment(actual, expected, where, math);
      } else {
        expected.forEach((item, index) => this.compare(actual[index], item, `${where}[${index}]`, math));
      }
    } else if (actual !== null && expected !== null && typeof actual === "object" && typeof expected === "object") {
      if (Object.keys(actual).sort().join() !== Object.keys(expected).sort().join()) {
        this.add(where, actual, expected, math, true);
        return;
      }
      const round = ["Circle", "Ellipse"].includes(expected.type) || expected.cx !== undefined;
      for (const key of Object.keys(expected)) {
        if (key === "segment_points") {
          this.segmentPoints(actual, expected, where, math);
        } else {
          const useMath = math || MATH_KEYS.has(key) || round && (key === "segments" || key === "transformed");
          this.compare(actual[key], expected[key], `${where}.${key}`, useMath);
        }
      }
    } else if (!Object.is(actual, expected)) {
      this.add(where, actual, expected, math, true);
    }
  }

  /** The points of each segment at 0, 0.3 and 1. Only the middle point of an Arc uses sin and cos. */
  private segmentPoints(actual: Row, expected: Row, where: string, math: boolean): void {
    if (actual.segment_points.length !== expected.segment_points.length) {
      this.add(`${where}.segment_points`, actual.segment_points, expected.segment_points, math, true);
      return;
    }
    expected.segment_points.forEach((item: any, index: number) => {
      const name = `${where}.segment_points[${index}]`;
      const own = actual.segment_points[index];
      if (expected.segments[index][0] !== "A" || !Array.isArray(item) || !Array.isArray(own)) {
        this.compare(own, item, name, math);
      } else {
        item.forEach((value, at) => this.compare(own[at], value, `${name}[${at}]`, math || at === 1));
      }
    });
  }

  private segment(actual: any[], expected: any[], where: string, math: boolean): void {
    const type = expected[0] as string;
    const isReplacement = type.startsWith("c");
    this.compare(actual[0], type[0]!.toUpperCase(), `${where}.type`, false);
    for (let index = 1; index < expected.length; index += 1) {
      const usesMath = type === "A"
        ? index >= 5
        : isReplacement && (index >= 5 || index === 3 && !type.includes("<") || index === 4 && !type.includes(">"));
      this.compare(actual[index], expected[index], `${where}<${type}>[${index}]`, math || usesMath);
    }
  }
}

const usesRotation = (value: unknown): boolean => /rotate|skew/i.test(JSON.stringify(value));

const renderArguments = (options: Row): Row =>
  Object.fromEntries(Object.entries(options).map(([key, value]) => [key, operand(value)]));

/** Runs one case of a section. Documents need `initElementTree()` first. */
export function runCase(section: string, item: Row, options: Row[] = []): Comparison {
  const comparison = new Comparison();
  if (section === "paths") runPath(comparison, item);
  else if (section === "transforms") runTransform(comparison, item, options);
  else if (section === "shapes") runShape(comparison, item, options);
  else if (section === "documents") runDocument(comparison, item);
  else throw new Error(`unknown section ${section}`);
  return comparison;
}

function runPath(comparison: Comparison, { d, result, conditioned }: Row): void {
  comparison.check(
    attempt(() => {
      const path = new Path(d);
      return "points" in result ? describePath(path) : { segments: segments(path) };
    }),
    result,
    "path",
    false,
  );
  for (const [tolerance, expected] of conditioned) {
    const actual = attempt(() => {
      const path = parseSvgPath(d, tolerance);
      if (pyTypeName(path) === "Path") return null;
      const rows = segments(path);
      const indices: number[] = expected?.segments?.map(([index]: [number]) => index) ?? [];
      return {
        types: rows.map((row) => (row as string[])[0]).join(""),
        segments: indices.map((index) => [index, rows[index] ?? null]),
      };
    });
    comparison.check(actual, expected, `conditioned(${tolerance})`, false);
  }
}

function runTransform(comparison: Comparison, { text, result }: Row, options: Row[]): void {
  const actual = attempt(() => {
    const parsed = new Matrix(text);
    return {
      matrix: matrix(parsed),
      copy: matrix(new Matrix(parsed)),
      identity: parsed.isIdentity(),
      determinant: num(parsed.determinant),
      rendered: options.map((item) => attempt(() => matrix(new Matrix(text).render(renderArguments(item))))),
      product: attempt(() => matrix(new Matrix(text).imul(new Matrix("matrix(1.5 0.25 -0.75 2 3 4)")))),
      point: attempt(() => point(new Point(3.25, -1.5).imul(parsed))),
    };
  });
  comparison.check(actual, result, "transform", usesRotation(text));
}

function runShape(
  comparison: Comparison,
  { type, attributes, options: option, result }: Row,
  options: Row[],
): void {
  const create = (): Shape => {
    const values = new Map(Object.entries(attributes));
    return new (svgelements as any)[type](values) as Shape;
  };
  const rendered = (): Shape => {
    const shape = create();
    shape.render(renderArguments(options[option]));
    return shape;
  };
  const inspected = (shape: Shape): Row => ({
    ...fields(shape),
    degenerate: attempt(() => shape.isDegenerate()),
    segments: attempt(() => segments(shape.segments(false))),
    transformed: attempt(() => segments(shape.segments())),
  });
  const actual = {
    created: attempt(() => inspected(create())),
    rendered: attempt(() => inspected(rendered())),
    converted: attempt(() => {
      const path = new Path(rendered());
      return { ...describePath(path), ...fields(path), transformed: attempt(() => segments(path.segments())) };
    }),
    reified: attempt(() => {
      const shape = rendered();
      shape.reify();
      const path = new Path(shape);
      return {
        ...fields(shape),
        segments: segments(shape.segments(false)),
        transformed: segments(shape.segments()),
        path: segments(path),
        ...measures(shape, 3),
      };
    }),
  };

  const rotated = usesRotation(attributes);
  if (type !== "Circle" && type !== "Ellipse") {
    comparison.check(actual, result, "shape", rotated);
    return;
  }
  comparison.check(actual, result, "shape", true);
  for (const stage of ["created", "rendered", "converted", "reified"] as const) {
    if (!("transform" in result[stage])) continue;
    const names = FIELDS[stage === "converted" ? "Path" : type]!;
    const own = (row: Row) => Object.fromEntries(names.map((key) => [key, row[key]]));
    comparison.compare(own(actual[stage] as Row), own(result[stage]), `shape.${stage}`, rotated);
  }
}

function runDocument(comparison: Comparison, item: Row): void {
  const data = item.bytes ? Uint8Array.from(item.bytes) : new TextEncoder().encode(item.source);
  const math = usesRotation(item.events);
  const parsers: Record<string, () => SVGElement | null> = {
    plain: () => SVG.parse(data, { reify: false }),
    reified: () => SVG.parse(data, { reify: true }),
    document: () => parseSvgDocument(data, 0.002),
  };
  for (const [name, parse] of Object.entries(parsers)) {
    if (name in item) comparison.check(attempt(() => dumpDocument(parse())), item[name], name, math);
  }
}
