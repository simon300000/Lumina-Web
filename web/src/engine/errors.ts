// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Named error classes that keep their type and fields when they cross a Worker boundary.
 *
 * Every custom error class must be registered with its Python name. The name must be explicit because
 * minification renames classes. Fields keep their Python names, except that JavaScript's `message` is
 * always Python's `str(error)`.
 *
 *   export class FooError extends CoreError {}
 *   registerError("FooError", FooError);
 *
 * JavaScript has no multiple inheritance. For `class FooError(CoreError, RuntimeError)`, extend the first
 * class and pass the other one, so that `error instanceof RuntimeError` works like `except RuntimeError`:
 *
 *   registerError("FooError", FooError, RuntimeError);
 *
 * Classes with the same Python name, such as `zlib.error` and `cv2.error`, need their module name when they
 * are registered. `error.name` is still Python's `__name__`, which is the part after the last dot.
 *
 * Python errors that share a name with a JavaScript error have the prefix `Py`. JavaScript errors are never
 * instances of these classes, so bugs in our code are not handled as expected errors. Where upstream expects
 * an error that a JavaScript or WASM function reports differently, convert it right there.
 */
type ErrorClass = abstract new (...args: never[]) => Error;

const registry = new Map<string, ErrorClass>();
/** Error prototype → registered name, including a module name. */
const registeredNames = new Map<object, string>();
/** Error prototype → prototype of its second Python base class. */
const secondBases = new Map<object, object>();

export function registerError(name: string, errorClass: ErrorClass, secondBase?: typeof BuiltinError): void {
  const current = registry.get(name);
  if (current && current !== errorClass) throw new Error(`Two error classes are registered as ${name}`);
  errorClass.prototype.name = name.split(".").at(-1)!;
  registry.set(name, errorClass);
  registeredNames.set(errorClass.prototype as object, name);
  if (secondBase) secondBases.set(errorClass.prototype as object, secondBase.prototype);
}

/** Base of the Python built-in errors. It lets `instanceof` include second base classes. */
export abstract class BuiltinError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    const inherits = (item: unknown) => Object.prototype.isPrototypeOf.call(this.prototype, item as object);
    if (inherits(value)) return true;
    if (!(value instanceof Error)) return false;
    for (let item: unknown = Object.getPrototypeOf(value); item; item = Object.getPrototypeOf(item)) {
      const second = secondBases.get(item);
      if (second && (second === this.prototype || inherits(second))) return true;
    }
    return false;
  }
}

/**
 * The closest registered class of an error. The `name` property cannot be used for this: a JavaScript
 * `TypeError` (usually a bug in our code) has the same name as Python's `TypeError`.
 */
function registeredClassName(error: Error): string | null {
  for (let item: unknown = Object.getPrototypeOf(error); item; item = Object.getPrototypeOf(item)) {
    const name = registeredNames.get(item);
    if (name !== undefined) return name;
  }
  return null;
}

export interface SerializedError {
  /** Registered class, or null for other errors, which become a plain `Error` with the same `name`. */
  registered: string | null;
  name: string;
  message: string;
  stack?: string;
  fields: Record<string, unknown>;
  cause?: SerializedError;
}

export function serializeError(error: unknown): SerializedError {
  if (!(error instanceof Error)) return { registered: null, name: "Error", message: String(error), fields: {} };
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(error)) {
    if (key !== "cause" && typeof value !== "function") fields[key] = value;
  }
  return {
    registered: registeredClassName(error),
    name: error.name,
    message: error.message,
    stack: error.stack,
    fields,
    cause: error.cause === undefined ? undefined : serializeError(error.cause),
  };
}

export function deserializeError(data: SerializedError): Error {
  const error = new Error(data.message);
  const errorClass = data.registered === null ? undefined : registry.get(data.registered);
  if (errorClass) Object.setPrototypeOf(error, errorClass.prototype as object);
  if (error.name !== data.name) {
    Object.defineProperty(error, "name", { value: data.name, configurable: true, writable: true });
  }
  Object.assign(error, data.fields);
  if (data.stack) Object.defineProperty(error, "stack", { value: data.stack, configurable: true, writable: true });
  if (data.cause) {
    Object.defineProperty(error, "cause", { value: deserializeError(data.cause), configurable: true, writable: true });
  }
  return error;
}

function reprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let text = "";
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === quote || char === "\\") text += `\\${char}`;
    else if (char === "\n") text += "\\n";
    else if (char === "\r") text += "\\r";
    else if (char === "\t") text += "\\t";
    else if (char !== " " && /[\p{C}\p{Z}]/u.test(char)) text += escapeCharacter(code);
    else text += char;
  }
  return quote + text + quote;
}

function escapeCharacter(code: number): string {
  if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
  if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, "0")}`;
  return `\\U${code.toString(16).padStart(8, "0")}`;
}

/** `repr()` for dictionary keys: strings, integers and other simple numbers, and tuples (as arrays). */
function reprKey(value: unknown): string {
  if (typeof value === "string") return reprString(value);
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (Array.isArray(value)) return `(${value.map(reprKey).join(", ")}${value.length === 1 ? "," : ""})`;
  return String(value);
}

/** Inside a schema validator, it becomes a 422 `value_error`. */
export class ValueError extends BuiltinError {}
registerError("ValueError", ValueError);

/** Python `TypeError`. */
export class PyTypeError extends BuiltinError {}
registerError("TypeError", PyTypeError);

/** Python `SyntaxError`. Pillow also uses it for damaged images. */
export class PySyntaxError extends BuiltinError {}
registerError("SyntaxError", PySyntaxError);

export class AttributeError extends BuiltinError {}
registerError("AttributeError", AttributeError);

export class LookupError extends BuiltinError {}
registerError("LookupError", LookupError);

/** `new KeyError(key)`. As in Python, the message is `repr(key)` and the key itself is `args[0]`. */
export class KeyError extends LookupError {
  readonly args: readonly unknown[];

  constructor(...args: unknown[]) {
    super(args.length === 0 ? "" : reprKey(args.length === 1 ? args[0] : args));
    this.args = args;
  }
}
registerError("KeyError", KeyError);

export class IndexError extends LookupError {}
registerError("IndexError", IndexError);

export class ArithmeticError extends BuiltinError {}
registerError("ArithmeticError", ArithmeticError);

export class ZeroDivisionError extends ArithmeticError {}
registerError("ZeroDivisionError", ZeroDivisionError);

export class OverflowError extends ArithmeticError {}
registerError("OverflowError", OverflowError);

/** `decimal.InvalidOperation`. */
export class InvalidOperation extends ArithmeticError {}
registerError("InvalidOperation", InvalidOperation);

export class RuntimeError extends BuiltinError {}
registerError("RuntimeError", RuntimeError);

export class SystemError extends BuiltinError {}
registerError("SystemError", SystemError);

/** Python's UserWarning, for filters that turn warnings into errors. */
export class UserWarning extends BuiltinError {}
registerError("UserWarning", UserWarning);

export class NotImplementedError extends RuntimeError {}
registerError("NotImplementedError", NotImplementedError);

export class RecursionError extends RuntimeError {}
registerError("RecursionError", RecursionError);

export class MemoryError extends BuiltinError {}
registerError("MemoryError", MemoryError);

/**
 * A WASM module could not reserve its memory when it started. Not an error of Python; it stays a `MemoryError`
 * for upstream code. WebKit 27.2 keeps about 14 WASM memories with a 4 GiB maximum alive in one page, in all of
 * its Workers together, and a shared memory cannot use another kind. Memories of idle Workers count as well, so
 * the pool frees them and runs the task again (`worker_pool.ts`).
 */
export class WasmMemoryReservationError extends MemoryError {}
registerError("WasmMemoryReservationError", WasmMemoryReservationError);

export class EOFError extends BuiltinError {}
registerError("EOFError", EOFError);

export class ImportError extends BuiltinError {}
registerError("ImportError", ImportError);

export class ModuleNotFoundError extends ImportError {}
registerError("ModuleNotFoundError", ModuleNotFoundError);

/**
 * `new OSError("message")` or `new OSError(errno, strerror, filename)`. Python selects a subclass such as
 * `FileNotFoundError` from `errno`; here, create that subclass directly.
 */
export class OSError extends BuiltinError {
  readonly errno: number | null = null;
  readonly strerror: string | null = null;
  readonly filename: string | null = null;

  constructor(message?: string, options?: ErrorOptions);
  constructor(errno: number, strerror: string, filename?: string | null, options?: ErrorOptions);
  constructor(
    first: string | number = "",
    second?: string | ErrorOptions,
    filename: string | null = null,
    options?: ErrorOptions,
  ) {
    if (typeof first === "string") {
      super(first, second as ErrorOptions | undefined);
      return;
    }
    const strerror = second as string;
    super(`[Errno ${first}] ${strerror}${filename === null ? "" : `: ${reprString(filename)}`}`, options);
    this.errno = first;
    this.strerror = strerror;
    this.filename = filename;
  }
}
registerError("OSError", OSError);

export class FileNotFoundError extends OSError {}
registerError("FileNotFoundError", FileNotFoundError);

export class FileExistsError extends OSError {}
registerError("FileExistsError", FileExistsError);

export class NotADirectoryError extends OSError {}
registerError("NotADirectoryError", NotADirectoryError);

export class IsADirectoryError extends OSError {}
registerError("IsADirectoryError", IsADirectoryError);

export class PermissionError extends OSError {}
registerError("PermissionError", PermissionError);

export class TimeoutError extends OSError {}
registerError("TimeoutError", TimeoutError);

export class UnicodeError extends ValueError {}
registerError("UnicodeError", UnicodeError);

export class UnicodeDecodeError extends UnicodeError {
  constructor(
    readonly encoding: string,
    readonly object: Uint8Array,
    readonly start: number,
    readonly end: number,
    readonly reason: string,
  ) {
    super(end - start === 1
      ? `'${encoding}' codec can't decode byte 0x${object[start].toString(16).padStart(2, "0")} ` +
        `in position ${start}: ${reason}`
      : `'${encoding}' codec can't decode bytes in position ${start}-${end - 1}: ${reason}`);
  }
}
registerError("UnicodeDecodeError", UnicodeDecodeError);

/** As in Python, the positions count Unicode characters, not UTF-16 units. */
export class UnicodeEncodeError extends UnicodeError {
  constructor(
    readonly encoding: string,
    readonly object: string,
    readonly start: number,
    readonly end: number,
    readonly reason: string,
  ) {
    super(end - start === 1
      ? `'${encoding}' codec can't encode character ` +
        `'${escapeCharacter([...object][start].codePointAt(0)!)}' in position ${start}: ${reason}`
      : `'${encoding}' codec can't encode characters in position ${start}-${end - 1}: ${reason}`);
  }
}
registerError("UnicodeEncodeError", UnicodeEncodeError);

/** `json.JSONDecodeError`. As in Python, `pos` counts Unicode characters, not UTF-16 units. */
export class JSONDecodeError extends ValueError {
  readonly lineno: number;
  readonly colno: number;

  constructor(readonly msg: string, readonly doc: string, readonly pos: number) {
    const before = [...doc].slice(0, pos);
    const lineno = before.filter((char) => char === "\n").length + 1;
    const colno = pos - before.lastIndexOf("\n");
    super(`${msg}: line ${lineno} column ${colno} (char ${pos})`);
    this.lineno = lineno;
    this.colno = colno;
  }
}
registerError("JSONDecodeError", JSONDecodeError);

export class NameError extends BuiltinError {}
registerError("NameError", NameError);

export class UnboundLocalError extends NameError {}
registerError("UnboundLocalError", UnboundLocalError);

/** `struct.error`. */
export class StructError extends BuiltinError {}
registerError("struct.error", StructError);

/** `binascii.Error`, such as invalid base64. */
export class BinasciiError extends ValueError {}
registerError("binascii.Error", BinasciiError);

/** `numpy.linalg.LinAlgError`. */
export class LinAlgError extends ValueError {}
registerError("LinAlgError", LinAlgError);

/** `xml.etree.ElementTree.ParseError`. */
export class ParseError extends PySyntaxError {}
registerError("ParseError", ParseError);

/** `zipfile.BadZipFile`. */
export class BadZipFile extends BuiltinError {}
registerError("BadZipFile", BadZipFile);

/** `zipfile.LargeZipFile`. */
export class LargeZipFile extends BuiltinError {}
registerError("LargeZipFile", LargeZipFile);

/** `zlib.error`. */
export class ZlibError extends BuiltinError {}
registerError("zlib.error", ZlibError);

export class BadGzipFile extends OSError {}
registerError("gzip.BadGzipFile", BadGzipFile);

/** `lzma.LZMAError`. */
export class LZMAError extends BuiltinError {}
registerError("_lzma.LZMAError", LZMAError);

/** `PIL.UnidentifiedImageError`. */
export class UnidentifiedImageError extends OSError {}
registerError("UnidentifiedImageError", UnidentifiedImageError);

/** `PIL.Image.DecompressionBombError`. */
export class DecompressionBombError extends BuiltinError {}
registerError("DecompressionBombError", DecompressionBombError);

/** `PIL.Image.DecompressionBombWarning`, which upstream turns into an error. */
export class DecompressionBombWarning extends BuiltinError {}
registerError("DecompressionBombWarning", DecompressionBombWarning);

/** Recognise browser errors for failed ArrayBuffer and WebAssembly memory allocation. */
export function isMemoryError(error: unknown): boolean {
  if (error instanceof MemoryError) return true;
  if (!(error instanceof Error)) return false;
  return /out of memory|\bOOM\b/i.test(error.message) ||
    (error.name === "RangeError" && /memory|alloc|buffer/i.test(error.message));
}
