// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * expat 2.9.0 with the handlers of CPython's `_elementtree` (see `native/wasm/expat/binding.c`).
 * Use `lib/element_tree.ts` to parse XML.
 */

import { MemoryError } from "../engine/errors.ts";
import { type EmscriptenModule, loadWasm } from "./loader.ts";

export interface ExpatModule extends EmscriptenModule {
  HEAPU32: Uint32Array<ArrayBuffer>;
  lxFlush: (count: number, bytes: number, units: number) => number;
  lxFailure: (kind: number, data: number, size: number, line: number, column: number) => void;
  _lx_ops(): number;
  _lx_text(): number;
  _lx_allocated_bytes(): number;
  _lx_create(salt: number, reportNamespaces: number): number;
  _lx_free(parser: number): void;
  _lx_buffer(parser: number, size: number): number;
  _lx_parse(parser: number, size: number, isFinal: number): number;
  _lx_out_of_memory(): number;
  _lx_error_code(parser: number): number;
  _lx_error_string(code: number): number;
  _lx_error_line(parser: number): number;
  _lx_error_column(parser: number): number;
}

// The operations in binding.c.
const enum Op {
  Part,
  String,
  Start,
  End,
  Data,
  Flush,
  StartNs,
}

/** Python exceptions that the handlers can raise. The values are defined in binding.c. */
export const enum FailureKind {
  UndefinedEntity = 1,
  UnknownEncoding = -1,
  NotTextEncoding = -2,
  MultiByteEncoding = -3,
  Undefined = -4,
  Idna = -5,
  Punycode = -6,
}

export interface Failure {
  kind: FailureKind;
  /** The bytes passed to the default handler, or the name of the encoding. */
  data: Uint8Array;
  line: number;
  column: number;
}

export interface ExpatHandlers {
  /** Takes the tag followed by attribute names and values. The array is reused. */
  start(values: readonly string[]): void;
  end(): void;
  data(text: string): void;
  comment(): void;
  startNs(prefix: string, uri: string): void;
}

export type ParseResult =
  | { status: "ok" }
  /** A handler raised an exception, which hides errors from expat. */
  | { status: "failure"; failure: Failure }
  | { status: "error"; code: number; message: string; line: number; column: number };

let instance: ExpatModule | undefined;
let salt: Uint8Array = crypto.getRandomValues(new Uint8Array(16));

// What the module's callbacks use during a parse call.
let handlers: ExpatHandlers | null = null;
let prefix = "";
let values: string[] = [];
let valueCount = 0;
let failure: Failure | null = null;
let thrown: { error: unknown } | null = null;

// Text must keep U+FEFF, and expat only returns valid UTF-8.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** Loads the module. Later calls reuse it. */
export async function loadExpat(): Promise<ExpatModule> {
  if (!instance) {
    const module = await loadWasm<ExpatModule>("expat");
    module.lxFlush = (count, bytes, units) => {
      try {
        runOperations(module, count, bytes, units);
        return 1;
      } catch (error) {
        // An exception must not pass through C code. expat stops, and parse() throws the error.
        thrown = { error };
        return 0;
      }
    };
    module.lxFailure = (kind, data, size, line, column) => {
      try {
        failure = { kind, data: module.HEAPU8.slice(data >>> 0, (data >>> 0) + size), line, column };
      } catch (error) {
        thrown = { error };
      }
    };
    instance = module;
  }
  return instance;
}

/**
 * Python chooses a random salt for each process, so that documents cannot be made to collide in expat's
 * hash tables. It does not change results.
 */
export function setHashSalt(bytes: Uint8Array): void {
  salt = bytes.slice(0, 16);
}

function runOperations(m: ExpatModule, count: number, bytes: number, units: number): void {
  const target = handlers!;
  const textStart = m._lx_text() >>> 0;
  const text = utf8.decode(m.HEAPU8.subarray(textStart, textStart + bytes));
  if (text.length !== units) throw new Error("expat returned invalid UTF-8");
  const operations = m.HEAPU32;
  const first = (m._lx_ops() >>> 0) / 4;
  let position = 0;
  const take = (length: number): string => {
    const piece = text.slice(position, position + length);
    position += length;
    if (prefix === "") return piece;
    const whole = prefix + piece;
    prefix = "";
    return whole;
  };
  for (let index = first; index < first + count; index += 1) {
    const operation = operations[index]!;
    const value = operation >>> 3;
    switch (operation & 7) {
      case Op.Part:
        prefix = take(value);
        break;
      case Op.String:
        values[valueCount] = take(value);
        valueCount += 1;
        break;
      case Op.Start:
        values.length = value;
        target.start(values);
        valueCount = 0;
        break;
      case Op.End:
        target.end();
        break;
      case Op.Data:
        target.data(take(value));
        break;
      case Op.Flush:
        target.comment();
        break;
      case Op.StartNs:
        target.startNs(values[0]!, values[1]!);
        valueCount = 0;
        break;
    }
  }
}

/** Call `free()` when finished, also after errors. */
export class ExpatParser {
  readonly #module: ExpatModule;
  readonly #handlers: ExpatHandlers;
  #parser: number;

  constructor(target: ExpatHandlers, reportNamespaces: boolean) {
    const m = instance;
    if (!m) throw new Error("expat is not loaded: await initElementTree() first");
    this.#module = m;
    this.#handlers = target;
    const block = m._malloc(16) >>> 0;
    if (block === 0) throw new MemoryError();
    m.HEAPU8.set(salt, block);
    this.#parser = m._lx_create(block, reportNamespaces ? 1 : 0) >>> 0;
    m._free(block);
    if (this.#parser === 0) throw new MemoryError();
  }

  /** `XML_Parse`. The last call needs `isFinal`. */
  parse(data: Uint8Array, isFinal: boolean): ParseResult {
    const m = this.#module;
    const parser = this.#parser;
    const buffer = m._lx_buffer(parser, data.length) >>> 0;
    if (buffer === 0) return this.#error();
    m.HEAPU8.set(data, buffer);

    handlers = this.#handlers;
    prefix = "";
    valueCount = 0;
    failure = null;
    thrown = null;
    try {
      const ok = m._lx_parse(parser, data.length, isFinal ? 1 : 0) !== 0;
      if (thrown) throw (thrown as { error: unknown }).error;
      if (failure) return { status: "failure", failure };
      return ok ? { status: "ok" } : this.#error();
    } finally {
      handlers = null;
      prefix = "";
      values = [];
      failure = null;
      thrown = null;
    }
  }

  #error(): ParseResult {
    const m = this.#module;
    // expat also reports "out of memory" when it reaches its own limits. Python does the same.
    if (m._lx_out_of_memory()) throw new MemoryError();
    const code = m._lx_error_code(this.#parser);
    const start = m._lx_error_string(code) >>> 0;
    return {
      status: "error",
      code,
      message: utf8.decode(m.HEAPU8.subarray(start, m.HEAPU8.indexOf(0, start))),
      line: m._lx_error_line(this.#parser),
      column: m._lx_error_column(this.#parser),
    };
  }

  free(): void {
    if (this.#parser !== 0) this.#module._lx_free(this.#parser);
    this.#parser = 0;
  }
}
