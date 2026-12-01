// SPDX-License-Identifier: AGPL-3.0-only
// Ported from svgelements 1.9.6 (MIT, see LICENSE.svgelements)
// https://github.com/meerk40t/svgelements

import {
  AttributeError, BinasciiError, RecursionError, ValueError, ZeroDivisionError,
} from "../../engine/errors.ts";
import { type Element, iterparse } from "../element_tree.ts";
import { pyLower, pyStrip } from "../py_builtins.ts";
import { intFromString } from "./color.ts";
import type { Color } from "./color.ts";
import { Matrix, type RenderOptions, Viewbox, WS } from "./geometry.ts";
import { Length, type Num, PATTERN_FLOAT, eq, pyStr } from "./length.ts";
import {
  Circle, Ellipse, type GraphicObject, Path, Polygon, Polyline, Rect, SVGElement, SimpleLine, type Transformable,
  type Values, lengthValue, pyTypeName, readGraphic, readTransform, registerClassNames, reifyGraphic, renderGraphic,
  renderLength,
} from "./shapes.ts";

const XLINK_HREF = "{http://www.w3.org/1999/xlink}href";

const REGEX_IRI = /url\(#?([^\n]*)\)/g;
const REGEX_DATA_URL = /^data:([^,]*),/;

/** An optional text value. */
const text = (values: Values, key: string): string | null => (values.get(key) ?? null) as string | null;

/** `values.get(second, values.get(first, fallback))`. */
function either(values: Values, first: string, second: string, fallback: string): string {
  return (values.get(second) ?? values.get(first) ?? fallback) as string;
}

/** The `x`, `y`, `width` and `height` of an element. */
interface Box {
  x: Num;
  y: Num;
  width: Num;
  height: Num;
}

function readBox(element: Box, values: Values, size: string | number): void {
  element.x = lengthValue(values, "x", 0);
  element.y = lengthValue(values, "y", 0);
  element.width = lengthValue(values, "width", size);
  element.height = lengthValue(values, "height", size);
}

function renderBox(element: Box, options: RenderOptions): void {
  element.x = renderLength(element.x, options.width, options);
  element.y = renderLength(element.y, options.height, options);
  element.width = renderLength(element.width, options.width, options);
  element.height = renderLength(element.height, options.height, options);
}

/** An element that is a list of elements. */
abstract class Container extends SVGElement {
  protected declare children: SVGElement[];

  protected override initialize(source: unknown): void {
    this.children = [];
    super.initialize(source);
  }

  [Symbol.iterator](): Iterator<SVGElement> {
    return this.children[Symbol.iterator]();
  }

  append(element: SVGElement): void {
    this.children.push(element);
  }

  /** All elements below this one, in document order. Only groups and uses are entered. */
  *select(): Generator<SVGElement> {
    const stack = [this[Symbol.iterator]()];
    while (stack.length > 0) {
      const { done, value } = stack[stack.length - 1]!.next();
      if (done) {
        stack.pop();
        continue;
      }
      yield value;
      if (value instanceof Group || value instanceof Use) stack.push(value[Symbol.iterator]());
    }
  }
}

export class Group extends Container implements Transformable {
  declare transform: Matrix;
  declare apply: boolean;

  protected override readValues(values: Values): void {
    readTransform(this, values);
    super.readValues(values);
  }

  render(options: RenderOptions): void {
    this.transform.render(options);
  }
}

export class Use extends Container implements Transformable, Box {
  declare x: Num;
  declare y: Num;
  declare width: Num;
  declare height: Num;
  declare transform: Matrix;
  declare apply: boolean;

  protected override readValues(values: Values): void {
    readBox(this, values, 1);
    if (!eq(this.x, 0) || !eq(this.y, 0)) {
      const translate = `translate(${pyStr(this.x)}, ${pyStr(this.y)})`;
      values.set("transform", values.has("transform") ? `${values.get("transform") as string} ${translate}` : translate);
    }
    super.readValues(values);
    readTransform(this, values);
  }
}

export class ClipPath extends Container {
  declare unit_type: string;

  protected override readValues(values: Values): void {
    super.readValues(values);
    this.unit_type = text(values, "clipPathUnits") ?? "userSpaceOnUse";
  }
}

export class Pattern extends Container implements Box {
  declare viewbox: Viewbox | null;
  declare preserve_aspect_ratio: string | null;
  declare x: Num;
  declare y: Num;
  declare width: Num;
  declare height: Num;
  declare href: string | null;
  declare pattern_content_units: string | null;
  declare pattern_transform: Matrix | null;
  declare pattern_units: string | null;

  protected override readValues(values: Values): void {
    super.readValues(values);
    this.href = text(values, XLINK_HREF) ?? text(values, "href");
    const viewbox = text(values, "viewBox");
    this.viewbox = viewbox === null ? null : new Viewbox(viewbox);
    this.preserve_aspect_ratio = text(values, "preserveAspectRatio");
    readBox(this, values, "100%");
    this.pattern_content_units = text(values, "patternContentUnits");
    const transform = text(values, "patternTransform");
    this.pattern_transform = transform === null ? null : new Matrix(transform);
    this.pattern_units = text(values, "patternUnits");
  }

  render(options: RenderOptions): void {
    this.pattern_transform?.render(options);
    renderBox(this, options);
  }
}

const FONT_SIZE =
  "((?:x-|xx-)?small|medium|(?:x-|xx-)?large|larger|smaller|" + PATTERN_FLOAT + "(?:em|pt|pc|px|%)?)";
// Python keeps the last match of a group in a repetition, but JavaScript clears it. So the four repetitions are
// nested optional groups, and the last one that matched counts.
const FONT_STYLES = [
  "(normal|italic|oblique)",
  "(normal|small-caps)",
  "(normal|bold|bolder|lighter|[0-9]{3})",
  "(normal|(?:ultra-|extra-|semi-)?condensed|(?:semi-|extra-)?expanded)",
].map((style) => `(?:${style}[${WS}])?`).join("");
const REGEX_FONT = new RegExp(
  `^${`(?:${FONT_STYLES}`.repeat(4)}${")?".repeat(4)}` +
    `(?:${FONT_SIZE}(?:/${FONT_SIZE})?[${WS}])?([^;]*);?(?=\\n?$)`,
);

export class Text extends SVGElement implements GraphicObject {
  declare transform: Matrix;
  declare apply: boolean;
  declare stroke: Color | null;
  declare fill: Color | null;
  declare stroke_width: Num;
  declare text: string | null;
  declare width: number;
  declare height: number;
  declare x: Num;
  declare y: Num;
  declare dx: Num;
  declare dy: Num;
  declare anchor: string;
  declare font_style: string;
  declare font_variant: string;
  declare font_weight: string | number | bigint;
  declare font_stretch: string;
  declare font_size: string | Num;
  declare line_height: string | Num;
  declare font_family: string;
  declare path: null;

  protected override readValues(values: Values): void {
    this.width = 0;
    this.height = 0;
    this.line_height = 16;
    this.path = null;
    readTransform(this, values);
    readGraphic(this, values);
    super.readValues(values);

    this.font_family = either(values, "font_family", "font-family", "sans-serif");
    // Like the original, this falls back to the font family.
    this.font_style = text(values, "font-style") ?? this.font_family;
    this.font_variant = either(values, "font_variant", "font-variant", "normal");
    const weight = either(values, "font_weight", "font-weight", "400");
    try {
      this.font_weight = intFromString(weight);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      this.font_weight = weight;
    }
    this.font_stretch = either(values, "font_stretch", "font-stretch", "normal");
    this.font_size = lengthValue(values, "font-size", lengthValue(values, "font_size", 16));
    this.anchor = either(values, "text_anchor", "text-anchor", "start");
    const font = text(values, "font");
    if (font !== null) this.parseFont(font);

    this.text = text(values, "text");
    this.x = lengthValue(values, "x", 0);
    this.y = lengthValue(values, "y", 0);
    this.dx = lengthValue(values, "dx", 0);
    this.dy = lengthValue(values, "dy", 0);
  }

  private parseFont(font: string): void {
    const match = REGEX_FONT.exec(font);
    if (match === null) return;
    const style = (index: number): string => {
      for (let repetition = 3; repetition >= 0; repetition -= 1) {
        const value = match[repetition * 4 + index];
        if (value !== undefined) return value;
      }
      return "normal";
    };
    const size = (value: string): string | Num => {
      const length = new Length(new Length(value)).value();
      return eq(length, 0) ? value : length;
    };
    this.font_style = style(1);
    this.font_variant = style(2);
    this.font_weight = style(3);
    this.font_stretch = style(4);
    this.font_size = size(match[17] ?? "12pt");
    this.line_height = size(match[18] ?? "12pt");
    this.font_family = match[19]!;
  }

  reify(): void {
    reifyGraphic(this);
  }

  render(options: RenderOptions): void {
    renderGraphic(this, options);
    this.transform.render(options);
    this.x = renderLength(this.x, options.width, options);
    this.y = renderLength(this.y, options.height, options);
    this.dx = renderLength(this.dx, options.width, options);
    this.dy = renderLength(this.dy, options.height, options);
  }
}

/** `base64.b64decode(text)`, which skips characters outside the alphabet. */
function b64decode(source: string): Uint8Array {
  if (/[^\0-\x7f]/.test(source)) throw new ValueError("string argument should contain only ASCII characters");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes: number[] = [];
  let position = 0;
  let pads = 0;
  let left = 0;
  for (const char of source) {
    if (char === "=") {
      if (position >= 2) {
        pads += 1;
        if (position + pads >= 4) return Uint8Array.from(bytes);
      }
      continue;
    }
    const value = alphabet.indexOf(char);
    if (value < 0) continue;
    pads = 0;
    if (position > 0) bytes.push((left << 6 | value) >> (6 - 2 * position) & 0xff);
    left = value;
    position = (position + 1) % 4;
  }
  if (position === 1) {
    throw new BinasciiError(
      `Invalid base64-encoded string: number of data characters (${bytes.length / 3 * 4 + 1}) ` +
        "cannot be 1 more than a multiple of 4",
    );
  }
  if (position !== 0) throw new BinasciiError("Incorrect padding");
  return Uint8Array.from(bytes);
}

/** `urllib.parse.unquote_to_bytes(text)`. */
function unquoteToBytes(source: string): Uint8Array {
  const bytes = new TextEncoder().encode(source);
  const result: number[] = [];
  for (let index = 0; index < bytes.length; index += 1) {
    const hex = bytes[index] === 0x25 ? String.fromCharCode(...bytes.subarray(index + 1, index + 3)) : "";
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      result.push(parseInt(hex, 16));
      index += 2;
    } else {
      result.push(bytes[index]!);
    }
  }
  return Uint8Array.from(result);
}

export class Image extends SVGElement implements GraphicObject, Box {
  declare transform: Matrix;
  declare apply: boolean;
  declare stroke: Color | null;
  declare fill: Color | null;
  declare stroke_width: Num;
  declare url: string | null;
  declare data: Uint8Array | null;
  declare media_type: string[] | null;
  declare viewbox: Viewbox | null;
  declare preserve_aspect_ratio: string | null;
  declare x: Num;
  declare y: Num;
  declare width: Num;
  declare height: Num;
  declare image: null;
  declare image_width: null;
  declare image_height: null;

  protected override initialize(source: unknown): void {
    this.data = null;
    this.media_type = null;
    this.image = null;
    this.image_width = null;
    this.image_height = null;
    super.initialize(source);
    const match = this.url === null ? null : REGEX_DATA_URL.exec(this.url);
    if (match) {
      this.media_type = match[1]!.split(";");
      const data = this.url!.slice(match[0].length);
      this.data = this.media_type.includes("base64") ? b64decode(data) : unquoteToBytes(data);
    }
  }

  protected override readValues(values: Values): void {
    super.readValues(values);
    readTransform(this, values);
    readGraphic(this, values);
    this.url = text(values, XLINK_HREF) ?? text(values, "href");
    const viewbox = text(values, "viewBox");
    this.viewbox = viewbox === null ? null : new Viewbox(viewbox);
    this.preserve_aspect_ratio = text(values, "preserveAspectRatio");
    readBox(this, values, "100%");
    // The original expects a Pillow image here, but this is an attribute of the document.
    if (values.has("image")) throw new AttributeError("'str' object has no attribute 'size'");
  }

  reify(): void {
    reifyGraphic(this);
  }

  render(options: RenderOptions): void {
    renderGraphic(this, options);
    this.transform.render(options);
    renderBox(this, options);
  }

  isDegenerate(): boolean {
    return false;
  }
}

export class Desc extends SVGElement {
  declare desc: string | null;

  protected override readValues(values: Values): void {
    super.readValues(values);
    this.desc = text(values, "desc");
  }
}

export class Title extends SVGElement {
  declare title: string | null;

  protected override readValues(values: Values): void {
    super.readValues(values);
    this.title = text(values, "title");
  }
}

export interface ParseOptions {
  reify: boolean;
  /**
   * The number of Python frames on the stack where the original calls `SVG.parse`, including the caller. It
   * decides how deep elements can be nested. The default is for a script that calls
   * `VectorProcessor._parse_svg`, which calls `parse_svg_document`, which calls `SVG.parse`.
   */
  callerDepth?: number;
}

export class SVG extends Group implements Box {
  declare objects: Map<string, SVGElement | null>;
  declare x: Num;
  declare y: Num;
  declare width: Num;
  declare height: Num;
  declare viewbox: Viewbox | null;

  protected override initialize(source: unknown): void {
    this.objects = new Map();
    super.initialize(source);
  }

  protected override readValues(values: Values): void {
    super.readValues(values);
    readBox(this, values, "100%");
    const viewbox = text(values, "viewBox");
    this.viewbox = viewbox === null ? null : new Viewbox(viewbox, text(values, "preserveAspectRatio"));
  }

  elementByUrl(url: string): SVGElement | null {
    for (const [, id] of url.matchAll(REGEX_IRI)) return this.objects.get(id!) ?? null;
    return null;
  }

  override render(options: RenderOptions): void {
    super.render(options);
    const resolve = (value: Num, relative: Num | undefined) => renderLength(new Length(value), relative, options);
    this.width = resolve(this.width, options.width);
    this.height = resolve(this.height, options.height);
    this.x = resolve(this.x, options.width);
    this.y = resolve(this.y, options.height);
  }

  /** This element and everything that select() finds. */
  *elements(): Generator<SVGElement> {
    yield this;
    yield* this.select();
  }

  /** Returns the root element, which need not be an SVG, or null when there is nothing to draw. */
  static parse(source: Uint8Array, options: ParseOptions): SVGElement | null {
    return parseEvents(iterparse(source) as Iterable<XmlEvent>, options);
  }
}

type StartNamespace = readonly [prefix: string, uri: string];
export type XmlEvent =
  | readonly ["start", Element]
  | readonly ["end", Element]
  | readonly ["start-ns", StartNamespace];
type StructureEvent = ["start", string, Element] | ["end", string, Element] | ["start-ns", StartNamespace];

/** An element with its children, or a namespace declaration before the next element. */
interface StructureNode {
  element: Element;
  children: StructureItem[];
}
type StructureItem = StructureNode | StartNamespace;

const isNamespace = (item: StructureItem): item is StartNamespace => Array.isArray(item);

const DEFAULT_CALLER_DEPTH = 3;
/** `sys.getrecursionlimit()`. */
const RECURSION_LIMIT = 1000;
const SVG_NAMESPACE = "{http://www.w3.org/2000/svg";

function localTag(tag: string): string {
  if (!tag.startsWith(SVG_NAMESPACE)) return tag;
  // Skips one more character, which is normally "}".
  const character = tag.codePointAt(SVG_NAMESPACE.length);
  return tag.slice(SVG_NAMESPACE.length + (character !== undefined && character > 0xffff ? 2 : 1));
}

/** The node that a use element refers to. */
function referenced(element: Element, definitions: Map<string, StructureNode>): StructureNode | undefined {
  const url = element.attrib.get("href") ?? element.attrib.get(XLINK_HREF);
  // Skips the first character, which is normally "#".
  return url === undefined ? undefined : definitions.get(Array.from(url).slice(1).join(""));
}

/**
 * `SVG._use_structure_parse`: all events, with the referenced element inside each use element.
 *
 * The original is a recursive generator. Each list of nodes that it enters is one more Python frame, also when the
 * list is empty, and Python stops at the recursion limit. Here the frames are on an explicit stack.
 */
function* structureEvents(source: Iterable<XmlEvent>, callerDepth: number): Generator<StructureEvent> {
  const definitions = new Map<string, StructureNode>();
  const parents: StructureItem[][] = [];
  let children: StructureItem[] = [];
  for (const event of source) {
    if (event[0] === "start") {
      const element = event[1];
      const node: StructureNode = { element, children: [] };
      children.push(node);
      parents.push(children);
      children = node.children;
      const id = element.attrib.get("id");
      if (id !== undefined) definitions.set(id, node);
    } else if (event[0] === "end") {
      children = parents.pop()!;
    } else {
      children.push(event[1]);
    }
  }

  interface Frame {
    items: readonly StructureItem[];
    index: number;
    /** The node that was entered last, until its "end" event. */
    current: { tag: string; element: Element; entered: boolean } | null;
  }
  const frames: Frame[] = [];
  const enter = (items: readonly StructureItem[]): void => {
    // parse() and _use_structure_parse() are two more frames.
    if (callerDepth + 2 + frames.length >= RECURSION_LIMIT) {
      throw new RecursionError("maximum recursion depth exceeded");
    }
    frames.push({ items, index: 0, current: null });
  };
  enter(children);
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    const current = frame.current;
    if (current !== null) {
      if (current.tag === "use" && !current.entered) {
        current.entered = true;
        const target = referenced(current.element, definitions);
        if (target !== undefined) {
          enter([target]);
          continue;
        }
      }
      frame.current = null;
      yield ["end", current.tag, current.element];
      continue;
    }
    const item = frame.items[frame.index];
    if (item === undefined) {
      frames.pop();
      continue;
    }
    frame.index += 1;
    if (isNamespace(item)) {
      yield ["start-ns", item];
      continue;
    }
    const tag = localTag(item.element.tag);
    yield ["start", tag, item.element];
    frame.current = { tag, element: item.element, entered: false };
    enter(item.children);
  }
}

const REGEX_CSS_COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const REGEX_CSS_STYLE = new RegExp(`([^{]+)[${WS}]*\\{[${WS}]*([^}]+)[${WS}]*\\}`, "g");

/** Adds the rules of a style element to `styles`, which maps selectors to declarations. */
function readStyles(css: string, styles: Map<string, string>): void {
  for (const [, selectors, declarations] of pyStrip(css.replace(REGEX_CSS_COMMENT, "")).matchAll(REGEX_CSS_STYLE)) {
    const value = pyStrip(declarations!);
    for (const item of pyStrip(selectors!).split(",")) {
      const selector = pyStrip(item);
      const current = styles.get(selector);
      styles.set(selector, current === undefined ? value : `${current}${current.endsWith(";") ? "" : ";"}${value}`);
    }
  }
}

/** The attributes of an element after its CSS rules and its style attribute. */
function readAttributes(
  element: Element,
  tag: string,
  values: Values,
  styles: Map<string, string>,
): Map<string, string> {
  const attributes = new Map(element.attrib);
  attributes.set("tag", tag);

  let style = (styles.get("*") ?? "") + (styles.get(tag) ?? "");
  const addStyle = (declarations: string | undefined): void => {
    if (declarations !== undefined) style += (style === "" ? "" : ";") + declarations;
  };
  const id = attributes.get("id");
  if (id !== undefined) addStyle(styles.get(`#${id}`));
  for (const name of attributes.get("class")?.split(" ") ?? []) {
    addStyle(styles.get(`.${name}`));
    addStyle(styles.get(`${tag}.${name}`));
  }
  addStyle(attributes.get("style"));
  for (const declaration of style.split(";")) {
    const parts = declaration.split(":");
    if (parts.length === 2) attributes.set(pyStrip(parts[0]!), pyStrip(parts[1]!));
  }

  for (const name of ["fill", "stroke"]) {
    if (attributes.get(name) === "currentColor") {
      attributes.set(name, attributes.get("color") ?? values.get("color") as string);
    }
  }
  const transform = attributes.get("transform");
  const inherited = text(values, "transform");
  if (transform !== undefined && inherited !== null) attributes.set("transform", `${inherited} ${transform}`);
  return attributes;
}

const isHidden = (values: Values): boolean => {
  const display = text(values, "display");
  return display !== null && pyLower(display) === "none";
};

/** The objects of a root that the original expects to be an SVG. */
function objectsOf(root: SVGElement): Map<string, SVGElement | null> {
  if (root instanceof SVG) return root.objects;
  throw new AttributeError(`'${pyTypeName(root)}' object has no attribute 'objects'`);
}

type Drawn = Path | Circle | Ellipse | SimpleLine | Polyline | Polygon | Rect | Image;

const DRAWN = new Map<string, new (values: Values) => Drawn>([
  ["path", Path], ["circle", Circle], ["ellipse", Ellipse], ["line", SimpleLine], ["polyline", Polyline],
  ["polygon", Polygon], ["rect", Rect], ["image", Image],
]);

/** Creates an element. After invalid path data, it has the valid part. Returns null for other invalid values. */
function createDrawn(tag: string, values: Values): { element: Drawn; damaged: boolean } | null {
  const type = DRAWN.get(tag)!;
  let element: Drawn | null = null;
  try {
    if (type === Path) {
      const path = new Path(new Map(values).set("pathd_loaded", true));
      element = path;
      path.parse(text(values, "d"));
    } else {
      element = new type(values);
    }
    return { element, damaged: false };
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    return element && { element, damaged: true };
  }
}

type Context = Group | Use | ClipPath | Pattern | null;

/** `SVG.parse`, for XML events that have already been read. */
export function parseEvents(source: Iterable<XmlEvent>, options: ParseOptions): SVGElement | null {
  const { reify, callerDepth = DEFAULT_CALLER_DEPTH } = options;
  const ppi = 96;
  let width: Num = null;
  let height: Num = null;
  let useCount = 0;
  let clipCount = 0;
  let root: SVGElement | null = null;
  let context: Context = null;
  const styles = new Map<string, string>();
  const stack: [Context, Values][] = [];
  let values: Values = new Map<string, unknown>([["color", "black"], ["fill", "black"], ["stroke", "none"]]);

  /** Assigns the optional linked properties. */
  const link = (element: SVGElement): void => {
    if (!(root instanceof SVG)) return;
    const url = text(element.values, "clip-path");
    if (url !== null) element.clip_path = root.elementByUrl(url);
  };
  const assignClipRule = (element: SVGElement): void => {
    if (clipCount !== 0) element.clip_rule = text(element.values, "clip-rule") ?? "nonzero";
  };

  for (const event of structureEvents(source, callerDepth)) {
    if (event[0] === "start-ns") {
      const [prefix, uri] = event[1];
      if (prefix !== "d") values.set(prefix, uri);
      continue;
    }
    const [type, tag, xml] = event;
    if (type === "start") {
      stack.push([context, values]);
      if (isHidden(values)) continue;
      const inherited: Values = values;
      values = new Map(inherited);
      for (const name of ["preserveAspectRatio", "viewBox", "id", "class", "clip-path"]) values.delete(name);
      const attributes = readAttributes(xml, tag, values, styles);
      for (const [name, value] of attributes) values.set(name, value);
      values.set("attributes", attributes);
      if (isHidden(values)) continue;

      let element: SVGElement;
      switch (tag) {
        case "svg": {
          const svg = new SVG(values);
          width ??= svg.viewbox === null ? 1000 : svg.viewbox.width;
          height ??= svg.viewbox === null ? 1000 : svg.viewbox.height;
          svg.render({ ppi, width, height, viewbox: svg.viewbox });
          // The original swaps them. This matters for a svg element without a viewBox.
          width = svg.height;
          height = svg.width;
          if (svg.viewbox !== null) {
            let transform: string;
            try {
              if (eq(svg.height, 0) || eq(svg.width, 0)) return svg;
              transform = svg.viewbox.transform(svg);
            } catch (error) {
              if (!(error instanceof ZeroDivisionError)) throw error;
              return svg;
            }
            const own = text(values, "transform");
            if (own !== null) transform = `${own} ${transform}`;
            values.set("transform", transform);
            values.set("viewport_transform", transform);
            ({ width, height } = svg.viewbox);
          }
          if (context === null) stack[stack.length - 1] = [null, values];
          context?.append(svg);
          context = svg;
          element = svg;
          break;
        }
        case "g": {
          const group = new Group(values);
          context?.append(group);
          context = group;
          group.render({ ppi, width, height });
          element = group;
          break;
        }
        case "defs": {
          const group = new Group(values);
          context = group;
          group.render({ ppi, width, height });
          element = group;
          break;
        }
        case "clipPath":
          context = new ClipPath(values);
          element = context;
          clipCount += 1;
          break;
        case "use": {
          const use = new Use(values);
          // It includes the x and y attributes.
          if (use.values.has("transform")) values.set("transform", use.values.get("transform"));
          for (const name of ["x", "y", "width", "height"]) values.delete(name);
          context?.append(use);
          context = use;
          element = use;
          useCount += 1;
          const id = attributes.get("id");
          if (id !== undefined && root !== null && useCount === 1) objectsOf(root).set(id, use);
          break;
        }
        case "pattern": {
          const pattern = new Pattern(values);
          context = pattern;
          pattern.render({ ppi, width, height });
          element = pattern;
          break;
        }
        case "style":
        case "text":
        case "desc":
        case "title":
        case "tspan":
          continue;
        default: {
          if (!DRAWN.has(tag)) {
            element = new SVGElement(values);
            context?.append(element);
            break;
          }
          const created = createDrawn(tag, values);
          if (created === null) continue;
          const drawn = created.element;
          drawn.render({ ppi, width, height });
          if (reify) drawn.reify();
          if (drawn.isDegenerate()) continue;
          context?.append(drawn);
          if (created.damaged) continue;
          element = drawn;
        }
      }
      root ??= element;
      link(element);
      if (root instanceof SVG) {
        assignClipRule(element);
        const id = attributes.get("id");
        if (id !== undefined && useCount === 0) root.objects.set(id, element);
      }
      continue;
    }

    if (!isHidden(values)) {
      let element: SVGElement | null = null;
      switch (tag) {
        case "text":
        case "tspan":
        case "desc":
        case "title":
        case "style": {
          const id = xml.attrib.get("id");
          if (id !== undefined && root !== null && useCount === 0) objectsOf(root).set(id, null);
          break;
        }
      }
      switch (tag) {
        case "text":
        case "tspan": {
          const textElement: Text = new Text(new Map(values).set("text", xml.text));
          textElement.render({ ppi, width, height });
          if (reify) textElement.reify();
          element = textElement;
          break;
        }
        case "desc":
          element = new Desc(new Map(values).set("desc", xml.text));
          break;
        case "title":
          element = new Title(new Map(values).set("title", xml.text));
          break;
        case "style":
          readStyles(xml.text ?? "", styles);
          break;
        case "clipPath":
          clipCount -= 1;
          break;
        case "use":
          useCount -= 1;
          break;
      }
      if (element !== null) {
        context?.append(element);
        root ??= element;
        link(element);
        assignClipRule(element);
      }
    }
    [context, values] = stack.pop()!;
  }
  return root;
}

registerClassNames({ Group, Use, ClipPath, Pattern, Text, Image, Desc, Title, SVG, Viewbox });
