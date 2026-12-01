// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compares web/src/lib/svgelements and web/src/core/svg_arc_geometry.ts with svgelements 1.9.6 and upstream
 * core/svg_arc_geometry.py, using the reference data in tests/fixtures/svgelements (tools/oracle/gen_svgelements.py).
 *
 * Acceptance rules. They were written and committed before the reference data existed and before any TypeScript
 * result was seen. They must not be loosened, and reference data must not be changed to make a test pass.
 *
 * E (identical): element and segment types, order, counts, strings (including generated transform strings),
 *   integers, colors, Length units, `None`, which elements are the same object, values/attributes with their key
 *   order, and the type and text of every error.
 *
 * N, 0 error (NaN in the same places, -0 equals 0): every float that only comes from decimal parsing and
 *   + - * / sqrt or math.hypot. That is every float not listed below.
 *
 * N, absolute or relative error <= 1e-12 (tests/fixtures/tolerances.json, float64_math_functions): floats that
 *   depend on sin, cos, tan, atan, atan2, asin, acos, log, pow, ellipeinc or quad:
 *   - `center`, `prx`, `pry`, `sweep` and the start t of an Arc, and points on an Arc other than its ends;
 *   - points of a circle or an ellipse, except its center and radii;
 *   - results of length(), and point() on a whole shape, which depends on the segment lengths;
 *   - the cubic curves that replace an arc, except the first start and the last end;
 *   - everything in a case whose input contains rotate or skew, because the matrix then comes from sin/cos/tan.
 *   The relative error of a coordinate is measured against that coordinate.
 *   This tolerance must not change a decision: the number and type of segments, which arcs are replaced,
 *   and errors are always E.
 *
 * A damaged input may only raise one of the Python errors in web/src/engine/errors.ts. Any other error, such as
 * a JavaScript TypeError or RangeError, fails the test, even when the original raises an error too.
 *
 * Added after the first run, which showed differences in rotated arcs with enlarged radii and in huge arcs:
 * there, sqrt(1 - x) turns the last bit of sin or cos into an error of about 1e-8. JavaScript and the C library of
 * the reference round 4-40% of these function results differently, so a tolerance cannot separate this from a bug.
 * The rules above and the reference data did not change. Instead, the generator finds these cases without looking
 * at any TypeScript result: their reference changes by more than 1e-12 when the function results change by one unit
 * in the last place. Such a case must follow all the rules above with the function results recorded from the
 * reference, and it must ask for exactly the recorded arguments. (Only the arguments of NumPy's sin and cos can
 * differ: they depend on segment lengths from SciPy, whose own function calls cannot be recorded.) With JavaScript's own functions, its types, counts,
 * strings and errors are still E. All other cases use JavaScript's own functions.
 */

export const MATH_TOLERANCE = 1e-12;
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { parseSvgDocument, parseSvgEvents, parseSvgPath } from "../../src/core/svg_arc_geometry.ts";
import { BuiltinError, ParseError } from "../../src/engine/errors.ts";
import { type Element, initElementTree } from "../../src/lib/element_tree.ts";
import { hypot, sqrt } from "../../src/lib/py_math.ts";
import {
  Arc, ClipPath, Close, Color, CubicBezier, Group, Length, Line, Matrix, Move, type Num, Path,
  type PathSegment, Pattern, Point, QuadraticBezier, Rect, SVG, type SVGElement, Shape, Use, Viewbox,
  type XmlEvent, abs, add, div, eq, gt, le, lt, max, min, mul, neg,
  parseEvents, pyFloat, pyTypeName, sub, toReal,
} from "../../src/lib/svgelements/index.ts";
import * as svgelements from "../../src/lib/svgelements/index.ts";
import { ellipeinc } from "../../src/lib/svgelements/scipy.ts";

/** Replaces the functions of py_math.ts whose last bit depends on the library. Null keeps JavaScript's own ones. */
const library = vi.hoisted(() => ({
  recorded: null as Map<string, number> | null,
  missing: [] as string[],
}));
vi.mock("../../src/lib/py_math.ts", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const replaced = Object.entries(original).map(([name, value]) => {
    if (!/^(a?sin|a?cos|a?tan|atan2|log|numpySin|numpyCos)$/.test(name)) return [name, value];
    const own = value as (...args: number[]) => number;
    return [name, (...args: number[]) => {
      if (library.recorded === null) return own(...args);
      const key = `${name} ${args.join(" ")}`;
      const result = library.recorded.get(key);
      if (result !== undefined) return result;
      const ownResult = own(...args);
      if (!Number.isNaN(ownResult) && !name.startsWith("numpy")) library.missing.push(key);
      return ownResult;
    }];
  });
  return Object.fromEntries(replaced) as object;
});

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Row = { [key: string]: any };

const load = (name: string): any =>
  JSON.parse(
    gunzipSync(readFileSync(new URL(`../../../tests/fixtures/svgelements/${name}.json.gz`, import.meta.url)))
      .toString("utf8"),
  );

// --- The same encoding as in gen_svgelements.py ---

function num(value: Num): Json {
  if (value instanceof Length) return { amount: num(value.amount), units: value.units };
  if (value === null || Number.isFinite(value)) return value;
  return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
}

const operand = (value: Num | string): Num => {
  if (value === "nan") return NaN;
  if (value === "inf" || value === "-inf") return value === "inf" ? Infinity : -Infinity;
  return typeof value === "string" ? new Length(value) : value;
};

function attempt(action: () => Json): Json {
  try {
    return action();
  } catch (error) {
    if (!(error instanceof BuiltinError)) throw error;
    return { error: [error.name, error.message] };
  }
}

const point = (value: Point | null): Json => value === null ? null : [num(value.x), num(value.y)];
const matrix = (m: Matrix): Json => [m.a, m.b, m.c, m.d, m.e, m.f].map(num);
const viewbox = (v: Viewbox | null): Json =>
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

const segments = (items: Iterable<PathSegment>): Json[] => Array.from(items, segment);

const linspace = (count: number) => Array.from({ length: count }, (_, i) => i === count - 1 ? 1 : i * (1 / (count - 1)));

const measures = (shape: Shape, count = 5) => ({
  length: attempt(() => num(shape.length())),
  points: attempt(() => linspace(count).map((t) => point(shape.point(t)))),
});

function describePath(path: Path): Row {
  const all = [...path];
  return {
    segments: segments(path),
    segment_points: all.map((s) => attempt(() => [0, 0.3, 1].map((t) => point(s.point(t))))),
    segment_lengths: all.map((s) => attempt(() => num(s.length()))),
    subpaths: Array.from(path.asSubpaths(), (subpath) => {
      const single = new Path(subpath);
      expect([...single].every((s, i) => s === [...subpath][i])).toBe(true);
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
const FIELDS: Record<string, string[]> = {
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

const fields = (element: SVGElement): Row =>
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

// --- Comparison ---

const MATH_KEYS = new Set(["length", "points", "segment_lengths"]);

const isNumber = (value: unknown): value is number | "nan" | "inf" | "-inf" =>
  typeof value === "number" || value === "nan" || value === "inf" || value === "-inf";

interface Library {
  cases: Record<string, number[]>;
  functions: Record<string, (number | string)[][]>;
}

function recordedResults({ functions }: Library): Map<string, number> {
  const float = (value: number | string) => operand(value) as number;
  return new Map(Object.entries(functions).flatMap(([name, rows]) =>
    rows.map((row) => [`${name} ${row.slice(0, -1).map(float).join(" ")}`, float(row.at(-1)!)] as const)
  ));
}

/** Collects the differences between a result and its reference. `math` selects the tolerance. */
class Comparison {
  readonly differences: string[] = [];
  private ignoreNumbers = false;

  /** Runs each case of a section, with the recorded function results where the rules at the top require them. */
  cases<T>(section: string, cases: readonly T[], run: (item: T) => void, data: Library = load("libm")): void {
    const recorded = recordedResults(data);
    const unstable = new Set(data.cases[section]);
    cases.forEach((item, index) => {
      if (unstable.has(index)) {
        this.ignoreNumbers = true;
        run(item);
        this.ignoreNumbers = false;
        library.recorded = recorded;
      }
      try {
        run(item);
      } finally {
        library.recorded = null;
      }
    });
    expect(library.missing.splice(0)).toEqual([]);
  }

  compare(actual: any, expected: any, where: string, math: boolean): void {
    if (this.differences.length > 200) return;
    if (isNumber(actual) && isNumber(expected)) {
      if (actual === expected || this.ignoreNumbers) return;
      if (math && typeof actual === "number" && typeof expected === "number") {
        const difference = Math.abs(actual - expected);
        if (difference <= MATH_TOLERANCE || difference <= MATH_TOLERANCE * Math.abs(expected)) return;
      }
      this.differences.push(`${where}: ${actual} instead of ${expected}${math ? " (math)" : ""}`);
    } else if (Array.isArray(actual) && Array.isArray(expected)) {
      if (actual.length !== expected.length) {
        this.differences.push(`${where}: ${actual.length} items instead of ${expected.length}`);
      } else if (/^[MLZQCAc][<>]*$/.test(String(expected[0])) && typeof expected[1] === "boolean") {
        this.segment(actual, expected, where, math);
      } else {
        expected.forEach((item, index) => this.compare(actual[index], item, `${where}[${index}]`, math));
      }
    } else if (actual !== null && expected !== null && typeof actual === "object" && typeof expected === "object") {
      if (Object.keys(actual).sort().join() !== Object.keys(expected).sort().join()) {
        this.differences.push(`${where}: ${JSON.stringify(actual)} instead of ${JSON.stringify(expected)}`.slice(0, 400));
        return;
      }
      const round = ["Circle", "Ellipse"].includes(expected.type) || expected.cx !== undefined;
      for (const key of Object.keys(expected)) {
        if (key === "segment_points") {
          expected.segment_points.forEach((item: any, index: number) => {
            const isArc = expected.segments[index][0] === "A";
            this.compare(actual[key]?.[index], item, `${where}.${key}[${index}]`, math || isArc);
          });
          continue;
        }
        const useMath = math || MATH_KEYS.has(key) || round && (key === "segments" || key === "transformed");
        this.compare(actual[key], expected[key], `${where}.${key}`, useMath);
      }
    } else if (!Object.is(actual, expected)) {
      this.differences.push(
        `${where}: ${JSON.stringify(actual)} instead of ${JSON.stringify(expected)}`.slice(0, 400),
      );
    }
  }

  private segment(actual: any[], expected: any[], where: string, math: boolean): void {
    const type = expected[0] as string;
    const isReplacement = type.startsWith("c");
    this.compare(actual[0], type[0]!.toUpperCase(), `${where}.type`, false);
    const fieldsWithMath = expected.map((_, index) => {
      if (type === "A") return index >= 5;
      if (!isReplacement) return false;
      return index >= 5 || index === 3 && !type.includes("<") || index === 4 && !type.includes(">");
    });
    for (let index = 1; index < expected.length; index += 1) {
      this.compare(actual[index], expected[index], `${where}<${type}>[${index}]`, math || fieldsWithMath[index]!);
    }
  }

  check(): void {
    expect(this.differences).toEqual([]);
  }
}

const usesRotation = (value: unknown): boolean => /rotate|skew/i.test(JSON.stringify(value));

const renderArguments = (options: Row): Row =>
  Object.fromEntries(Object.entries(options).map(([key, value]) => [key, operand(value)]));

/** Replays the XML events recorded in Python. */
function* replay(events: any): Generator<XmlEvent> {
  const open: Pick<Element, "tag" | "attrib" | "text">[] = [];
  if ("error" in events) throw new ParseError(events.error[1]);
  for (const [type, first, second] of events) {
    if (type === "start") {
      const element = { tag: first, attrib: new Map(Object.entries<string>(second)), text: null };
      open.push(element);
      yield ["start", element as Element];
    } else if (type === "end") {
      const element = open.pop()!;
      element.text = first;
      yield ["end", element as Element];
    } else {
      yield ["start-ns", [first, second]];
    }
  }
}

beforeAll(initElementTree);

describe("svgelements 1.9.6", () => {
  it("parses path data, and replaces ill-conditioned arcs", () => {
    const comparison = new Comparison();
    comparison.cases("paths", load("paths"), ({ d, result, conditioned }: Row) => {
      const name = JSON.stringify(d).slice(0, 60);
      comparison.compare(
        attempt(() => {
          const path = new Path(d);
          return "points" in result ? describePath(path) : { segments: segments(path) };
        }),
        result,
        name,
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
        comparison.compare(actual, expected, `${name} conditioned ${tolerance}`, false);
      }
    });
    comparison.check();
  });

  it("parses and resolves lengths", () => {
    const { options, cases } = load("lengths");
    const comparison = new Comparison();
    const argumentsOf = options.map((item: Row) => ({
      ...item,
      ...("relative_length" in item ? { relative_length: operand(item.relative_length) } : {}),
      ...("viewbox" in item ? { viewbox: new Viewbox(item.viewbox) } : {}),
    }));
    for (const expected of cases) {
      const length = new Length(expected.text);
      const actual = {
        text: expected.text,
        length: num(length),
        values: argumentsOf.map((item: Row) => attempt(() => num(new Length(expected.text).value(item)))),
        str: String(length),
        format: Length.str(length),
        again: num(new Length(length)),
        float: num(pyFloat(length)),
      };
      comparison.compare(actual, expected, JSON.stringify(expected.text), false);
    }
    comparison.check();
  });

  it("calculates with floats, lengths and None", () => {
    const operations: Record<string, (a: Num, b: Num) => Num | boolean> = {
      add, sub, mul, div, lt, gt, le, eq, min, max, neg, abs, float: pyFloat,
      sqrt: (a) => sqrt(toReal(a)),
    };
    const restore = (value: any): Num => {
      if (value !== null && typeof value === "object") return new Length(value.amount, value.units);
      return operand(value);
    };
    const comparison = new Comparison();
    for (const [a, b, expected] of load("operations")) {
      const actual = Object.fromEntries(Object.keys(expected).map((name) => [
        name,
        attempt(() => {
          const result = operations[name]!(restore(a), restore(b));
          return typeof result === "boolean" ? result : num(result);
        }),
      ]));
      comparison.compare(actual, expected, JSON.stringify([a, b]), false);
    }
    comparison.check();
  });

  it("parses colors", () => {
    const comparison = new Comparison();
    for (const { text, result } of load("colors")) {
      const actual = attempt(() => {
        const color = new Color(text);
        expect(new Color(color).value).toBe(color.value);
        return {
          value: color.value === null ? null : String(color.value),
          rgba: [color.red, color.green, color.blue, color.alpha],
          opacity: result.opacity?.map(([opacity]: [number | string]) => [
            opacity,
            attempt(() => {
              const changed = new Color(text);
              changed.opacity = operand(opacity) as number;
              return String(changed.value);
            }),
          ]),
        };
      });
      comparison.compare(actual, result, JSON.stringify(text).slice(0, 60), false);
    }
    comparison.check();
  });

  it("parses, renders and multiplies matrices", () => {
    const { options, cases } = load("transforms");
    const comparison = new Comparison();
    comparison.cases("transforms", cases, ({ text, result }: Row) => {
      const actual = attempt(() => {
        const parsed = new Matrix(text);
        return {
          matrix: matrix(parsed),
          copy: matrix(new Matrix(parsed)),
          identity: parsed.isIdentity(),
          determinant: num(parsed.determinant),
          rendered: options.map((item: Row) => attempt(() => matrix(new Matrix(text).render(renderArguments(item))))),
          product: attempt(() => matrix(new Matrix(text).imul(new Matrix("matrix(1.5 0.25 -0.75 2 3 4)")))),
          point: attempt(() => point(new Point(3.25, -1.5).imul(parsed))),
        };
      });
      comparison.compare(actual, result, JSON.stringify(text), usesRotation(text));
    });
    comparison.check();
  });

  it("parses viewBoxes and creates their transforms", () => {
    const comparison = new Comparison();
    for (const [box, ratio, frame, expectedBox, expected] of load("viewboxes")) {
      const value = new Viewbox(box, ratio);
      const [x, y, width, height] = frame.map(operand);
      const actual = [viewbox(value), attempt(() => value.transform({ x, y, width, height }))];
      comparison.compare(actual, [expectedBox, expected], JSON.stringify([box, ratio, frame]), false);
    }
    comparison.check();
  });

  it("matches math.hypot exactly, and scipy.special.ellipeinc", () => {
    const data = load("numbers");
    const comparison = new Comparison();
    for (const [x, y, expected] of data.hypot) {
      comparison.compare(num(hypot(operand(x) as number, operand(y) as number)), expected, `hypot(${x}, ${y})`, false);
    }
    for (const [phi, m, expected] of data.ellipeinc) {
      const actual = num(ellipeinc(operand(phi) as number, operand(m) as number));
      comparison.compare(actual, expected, `ellipeinc(${phi}, ${m})`, true);
    }
    comparison.check();
  });

  it("creates, renders, converts and reifies shapes", () => {
    const { options, cases } = load("shapes");
    const comparison = new Comparison();
    comparison.cases("shapes", cases, ({ type, attributes, options: option, result }: Row) => {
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
      const name = `${type} ${JSON.stringify(attributes)}`;
      const rotated = usesRotation(attributes);
      if (type !== "Circle" && type !== "Ellipse") {
        comparison.compare(actual, result, name, rotated);
        return;
      }
      comparison.compare(actual, result, name, true);
      for (const stage of ["created", "rendered", "converted", "reified"] as const) {
        if (!("cx" in result[stage])) continue;
        const own = (row: Row) => Object.fromEntries(FIELDS[type]!.map((key) => [key, row[key]]));
        comparison.compare(own(actual[stage] as Row), own(result[stage]), `${name} ${stage}`, rotated);
      }
    });
    comparison.check();
  });

  it("creates paths from every kind of argument", () => {
    const line = (a: number, b: number, c: number, d: number) => new Line([a, b], [c, d]);
    const loose = () => [
      new Move(null, [1, 1]), line(2, 2, 3, 3), new Close(null, null), new Line(null, [5, 5]), new Close([9, 9], [8, 8]),
    ];
    const map = (values: Record<string, string>) => new Map(Object.entries(values));
    const cases: Record<string, () => Path> = {
      empty: () => new Path(),
      none: () => new Path(null),
      string: () => new Path("M0 0L1 1"),
      segment: () => new Path(line(1, 2, 3, 4)),
      segments: () => new Path(line(0, 0, 1, 1), line(5, 5, 6, 6)),
      list: () => new Path([line(0, 0, 1, 1), line(5, 5, 6, 6)]),
      "loose list": () => new Path(loose()),
      "loose segments": () => new Path(...loose()),
      "not segments": () => new Path(line(0, 0, 1, 1), "M0 0"),
      "two strings": () => new Path("M0 0", "L1 1"),
      "shape and segment": () => new Path(new Rect(map({ width: "5" })), line(0, 0, 1, 1)),
      path: () => new Path(new Path("M0 0L1 1z")),
      subpath: () => {
        const path = new Path(map({ d: "M0 0L1 1zM5 5L6 6z", transform: "scale(2)", fill: "red" }));
        return new Path([...path.asSubpaths()][1]);
      },
      rect: () => new Path(new Rect(map({ width: "5", stroke: "red", id: "r", transform: "scale(2)" }))),
      slice: () => {
        const path = new Path("M0 0L1 1L2 2z");
        path.setSlice(1, 2, [
          new CubicBezier([0, 0], [1, 2], [3, 4], [5, 5]), new CubicBezier([5, 5], [1, 2], [3, 4], [7, 7]),
        ]);
        return path;
      },
      "full slice": () => {
        const path = new Path("M0 0L1 1L2 2z");
        path.setSlice(0, path.size, loose());
        return path;
      },
    };
    const comparison = new Comparison();
    const reference = load("constructors");
    expect(reference.map(([name]: [string]) => name)).toEqual(Object.keys(cases));
    for (const [name, expected] of reference) {
      const create = cases[name]!;
      const actual = attempt(() => ({ ...describePath(create()), ...fields(create()), id: create().id }));
      comparison.compare(actual, expected, name, false);
    }
    comparison.check();
  });

  // The references with circular use elements take several seconds (and much longer in Python).
  it("parses documents", { timeout: 120_000 }, () => {
    const comparison = new Comparison();
    comparison.cases("documents", load("documents"), (expected: Row) => {
      const events = () => replay(expected.events);
      const math = usesRotation(expected.events);
      const compare = (key: string, parse: () => SVGElement | null): void => {
        if (key in expected) {
          comparison.compare(attempt(() => dumpDocument(parse())), expected[key], `${expected.name} ${key}`, math);
        }
      };
      compare("plain", () => parseEvents(events(), { reify: false }));
      compare("reified", () => parseEvents(events(), { reify: true }));
      compare("document", () => parseSvgEvents(events(), 0.002));
    });
    comparison.check();
  });

  it("parses documents from their bytes", { timeout: 120_000 }, () => {
    const comparison = new Comparison();
    comparison.cases("documents", load("documents"), (expected: Row) => {
      const data = expected.bytes ? Uint8Array.from(expected.bytes) : new TextEncoder().encode(expected.source);
      const math = usesRotation(expected.events);
      const plain = attempt(() => dumpDocument(SVG.parse(data, { reify: false })));
      comparison.compare(plain, expected.plain, `${expected.name} plain`, math);
      const document = attempt(() => dumpDocument(parseSvgDocument(data, 0.002)));
      comparison.compare(document, expected.document, `${expected.name} document`, math);
    });
    comparison.check();
  });

  it("stops at Python's recursion limit", () => {
    const start = (tag: string, attributes: Row = {}): Json => ["start", tag, attributes];
    const nested = (count: number, kind: string): Json[] => {
      const svg = "{http://www.w3.org/2000/svg}";
      const content: Json[] = [];
      if (kind === "use") {
        content.push(start(`${svg}defs`));
        for (let i = 0; i < count; i += 1) {
          content.push(start(`${svg}use`, { id: `n${i}`, href: `#n${i + 1}` }), ["end", null]);
        }
        content.push(start(`${svg}g`, { id: `n${count}` }), ["end", null], ["end", null]);
      } else {
        const tags = kind === "mixed" ? ["g", "foo"] : [kind];
        for (let i = 0; i < count; i += 1) content.push(...tags.map((tag) => start(svg + tag)));
        for (let i = 0; i < count * tags.length; i += 1) content.push(["end", null]);
      }
      return [start(`${svg}svg`), ...content, ["end", null]];
    };
    for (const { kind, document, caller_depth: callerDepth, works, message } of load("recursion")) {
      const parse = (count: number) =>
        attempt(() => {
          const events = replay(nested(count, kind));
          if (document) parseSvgEvents(events, 0.01, { callerDepth });
          else parseEvents(events, { reify: false, callerDepth });
          return null;
        });
      expect([kind, callerDepth, parse(works)]).toEqual([kind, callerDepth, null]);
      expect(parse(works + 1)).toEqual({ error: ["RecursionError", message] });
    }
    // The stack of this port must not depend on the nesting.
    expect(attempt(() => parseEvents(replay(nested(50_000, "g")), { reify: false }) && null))
      .toEqual({ error: ["RecursionError", "maximum recursion depth exceeded"] });
  });

  it("has only the attributes and iterators of the Python classes", () => {
    const names = [
      "opacity", "display", "visibility", "style", "stroke_linecap", "stroke_linejoin", "fill_rule", "get", "iter",
      "clip_path", "clip_rule",
    ];
    const classes = svgelements as unknown as Record<string, new () => object>;
    for (const name of Object.keys(FIELDS)) {
      const element = new classes[name]!();
      expect(names.filter((attribute) => (element as Row)[attribute] !== undefined)).toEqual([]);
      const iterable = ["Path", "Group", "SVG", "Use", "ClipPath", "Pattern"].includes(name);
      expect([name, Symbol.iterator in element]).toEqual([name, iterable]);
      expect(pyTypeName(element)).toBe(name);
    }
  });
});
