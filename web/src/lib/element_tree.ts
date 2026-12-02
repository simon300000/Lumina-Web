// SPDX-License-Identifier: AGPL-3.0-only AND PSF-2.0
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The parts of Python's `xml.etree.ElementTree` that upstream uses, ported from CPython 3.12.16
 * (https://github.com/python/cpython): `Modules/_elementtree.c`, `Lib/xml/etree/ElementTree.py` and
 * `Lib/xml/etree/ElementPath.py`. The XML itself is parsed by the same version of expat (`wasm/expat.ts`).
 * Changes: rewritten in TypeScript for the functions below, without recursion. See
 * `native/wasm/expat/LICENSE.cpython`.
 *
 * _elementtree.c: Licensed to PSF under a Contributor Agreement.
 * Copyright (c) 1999-2009 by Secret Labs AB. All rights reserved.
 * Copyright (c) 1999-2009 by Fredrik Lundh.
 * ElementTree.py: Copyright (c) 1999-2008 by Fredrik Lundh. All rights reserved.
 * ElementPath.py: Copyright (c) 2003-2009 by Fredrik Lundh. All rights reserved.
 *
 * Recursion: Python raises RecursionError when more than 1000 Python functions are active.
 * - parse, fromstring, iterparse and Element.iter do not use the Python stack. They work at any depth.
 * - tostring, write and deepcopy depend on `callerDepth`: the number of active Python functions, including
 *   the module level, in the place where upstream makes the call. 1 is a call directly from a script.
 * - For `n` nested elements, the measured limits are: tostring `callerDepth + n <= 996` and
 *   `callerDepth <= 994`; write `callerDepth + n <= 999` and `callerDepth <= 996`, with one function more if
 *   the innermost elements have a tail, attributes or text.
 * - deepcopy copies children in C. Only elements that other variables also refer to use the Python stack.
 *   `isHeld` tells which ones. If all are held, the limit is `callerDepth + n <= 999`. Otherwise Python has
 *   no limit and crashes when its native stack is full, after about 87,000 levels in the main thread of
 *   macOS. This port copies such trees correctly.
 */

import {
  isMemoryError,
  LookupError,
  MemoryError,
  OverflowError,
  ParseError,
  PySyntaxError,
  RecursionError,
  UnicodeDecodeError,
  UnicodeError,
  ValueError,
} from "../engine/errors.ts";
import { type ExpatHandlers, ExpatParser, type Failure, FailureKind, loadExpat } from "../wasm/expat.ts";
import { pyRepr } from "./py_builtins.ts";

/** The fields of a `ParseError` from expat. `position` is (line from 1, column from 0). */
export interface ParseErrorDetails {
  code: number;
  position: readonly [line: number, column: number];
}

export class Element {
  tag: string;
  text: string | null = null;
  tail: string | null = null;
  attrib: Map<string, string>;
  readonly #children: Element[] = [];

  /** Copies `attrib`. */
  constructor(tag: string, attrib?: ReadonlyMap<string, string>) {
    this.tag = tag;
    this.attrib = new Map(attrib);
  }

  get length(): number {
    return this.#children.length;
  }

  /** As in Python, a loop uses the index of the next child, so it sees changes made during the loop. */
  [Symbol.iterator](): Iterator<Element> {
    return this.#children[Symbol.iterator]();
  }

  get(key: string): string | null;
  get(key: string, fallback: string): string;
  get(key: string, fallback: string | null = null): string | null {
    return this.attrib.get(key) ?? fallback;
  }

  set(key: string, value: string): void {
    this.attrib.set(key, value);
  }

  append(child: Element): void {
    this.#children.push(child);
  }

  /** Removes the first child that is this element. */
  remove(child: Element): void {
    const index = this.#children.indexOf(child);
    if (index < 0) throw new ValueError("list.remove(x): x not in list");
    this.#children.splice(index, 1);
  }

  /** This element and everything in it, in document order. `"*"` or no tag selects all elements. */
  *iter(tag?: string): Generator<Element, void, undefined> {
    const all = tag === undefined || tag === "*";
    if (all || this.tag === tag) yield this;
    const stack = [this.#children[Symbol.iterator]()];
    while (stack.length > 0) {
      const next = stack[stack.length - 1]!.next();
      if (next.done) {
        stack.pop();
        continue;
      }
      stack.push(next.value.#children[Symbol.iterator]());
      if (all || next.value.tag === tag) yield next.value;
    }
  }

  /** Only supports the path `prefix:name`, which selects direct children. */
  findall(path: string, namespaces: Readonly<Record<string, string>>): Element[] {
    const match = /^([^:{}/[\]()@!=*.'"\s]+):([^:{}/[\]()@!=*.'"\s]+)$/.exec(path);
    if (!match) throw new Error(`findall does not support ${path}`);
    const prefix = match[1]!;
    if (!Object.hasOwn(namespaces, prefix)) {
      throw new PySyntaxError(`prefix ${pyRepr(prefix)} not found in prefix map`);
    }
    const tag = `{${namespaces[prefix]!}}${match[2]!}`;
    return this.#children.filter((child) => child.tag === tag);
  }
}

/** Adds a new last child. Copies `attrib`. */
export function subElement(parent: Element, tag: string, attrib?: ReadonlyMap<string, string>): Element {
  const element = new Element(tag, attrib);
  parent.append(element);
  return element;
}

// ----------------------------------------------------------------------------------------
// Recursion

const RECURSION_LIMIT = 1000;

/** `frames` is the number of active Python functions. */
function checkRecursion(frames: number): void {
  if (frames > RECURSION_LIMIT) throw new RecursionError("maximum recursion depth exceeded");
}

export interface DeepcopyOptions {
  /** See the description of recursion at the start of this file. */
  callerDepth?: number;
  /** Whether something other than the parent refers to this element (in Python: the reference count > 1). */
  isHeld?: (element: Element) => boolean;
}

/** `copy.deepcopy`. An element that appears more than once is copied once. */
export function deepcopy(element: Element, options: DeepcopyOptions = {}): Element {
  const { callerDepth = 1, isHeld } = options;
  // copy.deepcopy calls _keep_alive after it has copied an element, so each call needs two frames.
  const start = (source: Element, frames: number) => {
    const copy = new Element(source.tag, source.attrib);
    copy.text = source.text;
    copy.tail = source.tail;
    return { source, copy, children: source[Symbol.iterator](), frames };
  };
  const memo = new Map<Element, Element>();
  const active = new Set<Element>([element]);
  checkRecursion(callerDepth + 2);
  const root = start(element, callerDepth + 1);
  const stack = [root];
  while (stack.length > 0) {
    const current = stack[stack.length - 1]!;
    const next = current.children.next();
    if (next.done) {
      memo.set(current.source, current.copy);
      active.delete(current.source);
      stack.pop();
      stack[stack.length - 1]?.copy.append(current.copy);
      continue;
    }
    const child = next.value;
    const known = memo.get(child);
    if (known) {
      checkRecursion(current.frames + 1);
      current.copy.append(known);
      continue;
    }
    // An element inside itself never ends in Python.
    if (active.has(child)) checkRecursion(Infinity);
    const frames = current.frames + (isHeld?.(child) ? 1 : 0);
    checkRecursion(frames + 1);
    active.add(child);
    stack.push(start(child, frames));
  }
  return root.copy;
}

// ----------------------------------------------------------------------------------------
// Parsing

type ElementEvent = readonly ["start" | "end", Element];
type NamespaceEvent = readonly ["start-ns", readonly [prefix: string, uri: string]];
export type IterparseEvent = ElementEvent | NamespaceEvent;

/** `TreeBuilder` with the default options. Events are only collected when `events` is given. */
class TreeBuilder implements ExpatHandlers {
  root: Element | null = null;
  readonly #events: IterparseEvent[] | null;
  /** The open elements. */
  readonly #stack: Element[] = [];
  /** The element that receives the collected character data, and whether as its tail. */
  #last: Element | null = null;
  #isTail = false;
  #data: string | null = null;
  /** The same tag or attribute name is one string, and does not keep expat's larger text in memory. */
  readonly #names = new Map<string, string>();

  constructor(events: IterparseEvent[] | null = null) {
    this.#events = events;
  }

  #name(name: string): string {
    const known = this.#names.get(name);
    if (known !== undefined) return known;
    this.#names.set(name, name);
    return name;
  }

  #flush(): void {
    const data = this.#data;
    if (data === null) return;
    const last = this.#last!;
    // iterparse users can change text and tail between two parts of the same text.
    if (this.#isTail) last.tail = last.tail === null ? data : last.tail + data;
    else last.text = last.text === null ? data : last.text + data;
    this.#data = null;
  }

  start(values: readonly string[]): void {
    this.#flush();
    const element = new Element(this.#name(values[0]!));
    for (let i = 1; i < values.length; i += 2) element.attrib.set(this.#name(values[i]!), values[i + 1]!);
    if (this.#stack.length > 0) this.#stack[this.#stack.length - 1]!.append(element);
    else this.root = element; // expat allows only one
    this.#stack.push(element);
    this.#last = element;
    this.#isTail = false;
    this.#events?.push(["start", element]);
  }

  end(): void {
    this.#flush();
    const element = this.#stack.pop()!;
    this.#last = element;
    this.#isTail = true;
    this.#events?.push(["end", element]);
  }

  data(text: string): void {
    // Text before the first element is ignored.
    if (this.#last !== null) this.#data = this.#data === null ? text : this.#data + text;
  }

  comment(): void {
    this.#flush();
  }

  startNs(prefix: string, uri: string): void {
    this.#events?.push(["start-ns", [prefix, uri]]);
  }
}

function parseError(text: string, code: number, line: number, column: number): ParseError {
  const details: ParseErrorDetails = { code, position: [line, column] };
  return Object.assign(new ParseError(`${text}: line ${line}, column ${column}`), details);
}

const XML_ERROR_UNDEFINED_ENTITY = 11;
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** The exception that the Python handler raises. */
function failureError({ kind, data, line, column }: Failure): Error {
  const name = utf8.decode(data);
  switch (kind) {
    case FailureKind.UndefinedEntity: {
      // Python first decodes the name without the first and last byte. expat can pass a piece of a longer
      // text here, and then the last byte can belong to a longer character.
      const key = data.slice(1, -1);
      if (data[data.length - 1]! >= 0x80) {
        let start = key.length - 1;
        while ((key[start]! & 0xc0) === 0x80) start -= 1;
        return new UnicodeDecodeError("utf-8", key, start, key.length, "unexpected end of data");
      }
      return parseError(`undefined entity ${utf8.decode(data.subarray(0, 100))}`, XML_ERROR_UNDEFINED_ENTITY, line, column);
    }
    case FailureKind.UnknownEncoding:
      return new LookupError(`unknown encoding: ${name}`);
    case FailureKind.NotTextEncoding:
      return new LookupError(
        `'${name.slice(0, 400)}' is not a text encoding; use codecs.decode() to handle arbitrary codecs`,
      );
    case FailureKind.MultiByteEncoding:
      return new ValueError("multi-byte encodings are not supported");
    case FailureKind.Undefined:
      return new UnicodeError("undefined encoding");
    case FailureKind.Idna:
      return new UnicodeError("Unsupported error handling replace");
    case FailureKind.Punycode: {
      // The codec decodes the part of the 256 bytes after the last "-".
      const extended = Uint8Array.from({ length: 256 - 0x2e }, (_, index) => index + 0x2e);
      return new UnicodeDecodeError("ascii", extended, 0x80 - 0x2e, 0x81 - 0x2e, "ordinal not in range(128)");
    }
  }
}

/** `expat_parse`. */
function feed(parser: ExpatParser, data: Uint8Array, isFinal = false): void {
  if (data.length > 0x7fffffff) throw new OverflowError("size does not fit in an int");
  let result;
  try {
    result = parser.parse(data, isFinal);
  } catch (error) {
    // Strings and arrays that are too large are RangeErrors.
    if (error instanceof RangeError || isMemoryError(error)) throw new MemoryError("", { cause: error });
    throw error;
  }
  if (result.status === "failure") throw failureError(result.failure);
  if (result.status === "error") throw parseError(result.message, result.code, result.line, result.column);
}

const NO_DATA = new Uint8Array(0);

function parseChunks(data: Uint8Array, size: number): Element {
  const builder = new TreeBuilder();
  const parser = new ExpatParser(builder, false);
  try {
    for (let start = 0; start < data.length; start += size) feed(parser, data.subarray(start, start + size));
    feed(parser, NO_DATA, true);
    return builder.root!;
  } finally {
    parser.free();
  }
}

/** Loads expat. Everything else in this file is synchronous. */
export async function initElementTree(): Promise<void> {
  await loadExpat();
}

/** `ET.parse(file).getroot()`, which reads 64 KiB at a time. */
export function parse(data: Uint8Array): Element {
  return parseChunks(data, 64 * 1024);
}

/** `ET.fromstring(bytes)`, which passes all the data at once. */
export function fromstring(data: Uint8Array): Element {
  return parseChunks(data, Math.max(1, data.length));
}

/**
 * `ET.iterparse(source, events=("start", "end", "start-ns"))`.
 *
 * As in Python, 16 KiB are parsed before their events are returned, so elements can already contain later
 * text and children. Finish the loop or leave it with `break` or an error. If you call `next()` yourself,
 * call `return()` when you stop early, because the parser uses native memory until then.
 */
export function* iterparse(data: Uint8Array): Generator<IterparseEvent, void, undefined> {
  const size = 16 * 1024;
  const events: IterparseEvent[] = [];
  const parser = new ExpatParser(new TreeBuilder(events), true);
  try {
    for (let start = 0; start < data.length; start += size) {
      let error: unknown = null;
      try {
        feed(parser, data.subarray(start, start + size));
      } catch (caught) {
        // XMLPullParser.feed only queues SyntaxError. Other errors discard the events of this chunk.
        if (!(caught instanceof PySyntaxError)) throw caught;
        error = caught;
      }
      for (const event of events) yield event;
      events.length = 0;
      if (error !== null) throw error;
    }
    feed(parser, NO_DATA, true); // an error here also discards the events before it
    for (const event of events) yield event;
  } finally {
    parser.free();
  }
}

// ----------------------------------------------------------------------------------------
// Output

/** URI → prefix. */
const namespaceMap = new Map([
  ["http://www.w3.org/XML/1998/namespace", "xml"],
  ["http://www.w3.org/1999/xhtml", "html"],
  ["http://www.w3.org/1999/02/22-rdf-syntax-ns#", "rdf"],
  ["http://schemas.xmlsoap.org/wsdl/", "wsdl"],
  ["http://www.w3.org/2001/XMLSchema", "xs"],
  ["http://www.w3.org/2001/XMLSchema-instance", "xsi"],
  ["http://purl.org/dc/elements/1.1/", "dc"],
]);

/** `ET.register_namespace`. As in Python, it changes all later output of this process (here: this Worker). */
export function registerNamespace(prefix: string, uri: string): void {
  if (/^ns\p{Nd}+\n?$/u.test(prefix)) throw new ValueError("Prefix format reserved for internal use");
  for (const [knownUri, knownPrefix] of [...namespaceMap]) {
    if (knownUri === uri || knownPrefix === prefix) namespaceMap.delete(knownUri);
  }
  namespaceMap.set(uri, prefix);
}

/** `_namespaces`: the output name for each tag and attribute name, and the prefixes to declare. */
function collectNames(root: Element): { names: Map<string, string>; namespaces: Map<string, string> } {
  const names = new Map<string, string>();
  const namespaces = new Map<string, string>();
  const add = (name: string): void => {
    if (names.has(name)) return;
    if (!name.startsWith("{")) {
      names.set(name, name);
      return;
    }
    const end = name.lastIndexOf("}");
    if (end < 0) throw new ValueError("not enough values to unpack (expected 2, got 1)");
    const uri = name.slice(1, end);
    const local = name.slice(end + 1);
    let prefix = namespaces.get(uri);
    if (prefix === undefined) {
      prefix = namespaceMap.get(uri) ?? `ns${namespaces.size}`;
      if (prefix !== "xml") namespaces.set(uri, prefix);
    }
    names.set(name, prefix ? `${prefix}:${local}` : local);
  };
  for (const element of root.iter()) {
    add(element.tag);
    for (const key of element.attrib.keys()) add(key);
  }
  return { names, namespaces };
}

const TEXT_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const ATTRIBUTE_ESCAPES: Record<string, string> = {
  ...TEXT_ESCAPES, '"': "&quot;", "\r": "&#13;", "\n": "&#10;", "\t": "&#09;",
};

const escapeText = (text: string): string =>
  /[&<>]/.test(text) ? text.replace(/[&<>]/g, (char) => TEXT_ESCAPES[char]!) : text;
const escapeAttribute = (text: string): string =>
  /[&<>"\r\n\t]/.test(text) ? text.replace(/[&<>"\r\n\t]/g, (char) => ATTRIBUTE_ESCAPES[char]!) : text;

/** UTF-8 with `errors="xmlcharrefreplace"`, encoded in pieces to avoid very long strings. */
class Output {
  readonly #encoder = new TextEncoder();
  readonly #parts: Uint8Array[] = [];
  #text = "";
  #size = 0;

  add(text: string): void {
    this.#text += text;
    if (this.#text.length >= 1 << 20) this.#encode();
  }

  #encode(): void {
    const text = this.#text.replace(/\p{Surrogate}/gu, (char) => `&#${char.charCodeAt(0)};`);
    const part = this.#encoder.encode(text);
    this.#parts.push(part);
    this.#size += part.length;
    this.#text = "";
  }

  bytes(): Uint8Array {
    this.#encode();
    if (this.#parts.length === 1) return this.#parts[0]!;
    const result = new Uint8Array(this.#size);
    let offset = 0;
    for (const part of this.#parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }
}

/**
 * `ElementTree.write`. `callerDepth` counts its caller. Each level of `_serialize_xml` is one function.
 * `writeFrames` is what the output's own `write` needs: for a BytesIO, every write also resets a decoder
 * written in Python. `setupFrames` is what opening the output needs.
 */
function serialize(
  root: Element, declaration: boolean, callerDepth: number, setupFrames: number, writeFrames: number,
): Uint8Array {
  checkRecursion(callerDepth + 1 + setupFrames);
  try {
    const output = new Output();
    if (declaration) output.add("<?xml version='1.0' encoding='utf-8'?>\n");
    const { names, namespaces } = collectNames(root);
    const stack: { element: Element; children: Iterator<Element> }[] = [];

    // Writes the start tag, and the rest when there are no children.
    const start = (element: Element): void => {
      const frames = callerDepth + 1 + stack.length + 1;
      checkRecursion(frames + writeFrames);
      const tag = names.get(element.tag)!;
      let text = `<${tag}`;
      if (stack.length === 0 && namespaces.size > 0) {
        checkRecursion(frames + 1); // sort key and _escape_attrib
        const sorted = [...namespaces].sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0));
        for (const [uri, prefix] of sorted) text += ` xmlns${prefix && `:${prefix}`}="${escapeAttribute(uri)}"`;
      }
      if (element.attrib.size > 0) checkRecursion(frames + 1); // _escape_attrib
      for (const [key, value] of element.attrib) text += ` ${names.get(key)!}="${escapeAttribute(value)}"`;
      if (element.text) {
        checkRecursion(frames + 1); // _escape_cdata
        text += `>${escapeText(element.text)}`;
        if (element.length === 0) text += `</${tag}>`;
      } else {
        text += element.length > 0 ? ">" : " />";
      }
      output.add(text);
      if (element.length > 0) stack.push({ element, children: element[Symbol.iterator]() });
      else tail(element);
    };
    const tail = (element: Element): void => {
      if (!element.tail) return;
      checkRecursion(callerDepth + 1 + stack.length + 2); // _escape_cdata
      output.add(escapeText(element.tail));
    };

    start(root);
    while (stack.length > 0) {
      const { element, children } = stack[stack.length - 1]!;
      const next = children.next();
      if (!next.done) {
        start(next.value);
        continue;
      }
      stack.pop();
      output.add(`</${names.get(element.tag)!}>`);
      tail(element);
    }
    return output.bytes();
  } catch (error) {
    if (error instanceof RangeError || isMemoryError(error)) throw new MemoryError("", { cause: error });
    throw error;
  }
}

/** `ET.tostring(root, encoding="utf-8")`, which has no XML declaration. */
export function tostring(root: Element, callerDepth = 1): Uint8Array {
  return serialize(root, false, callerDepth + 1, 4, 2);
}

/** The file written by `ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)`. */
export function write(root: Element, callerDepth = 1): Uint8Array {
  return serialize(root, true, callerDepth, 3, 0);
}
