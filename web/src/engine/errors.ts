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
 */
type ErrorClass = abstract new (...args: never[]) => Error;

const registry = new Map<string, ErrorClass>();
/** Error prototype → prototype of its second Python base class. */
const secondBases = new Map<object, object>();

export function registerError(name: string, errorClass: ErrorClass, secondBase?: typeof BuiltinError): void {
  errorClass.prototype.name = name;
  registry.set(name, errorClass);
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

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
  fields: Record<string, unknown>;
  cause?: SerializedError;
}

export function serializeError(error: unknown): SerializedError {
  if (!(error instanceof Error)) return { name: "Error", message: String(error), fields: {} };
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(error)) {
    if (key !== "cause" && typeof value !== "function") fields[key] = value;
  }
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    fields,
    cause: error.cause === undefined ? undefined : serializeError(error.cause),
  };
}

export function deserializeError(data: SerializedError): Error {
  const prototype = registry.get(data.name)?.prototype as object | undefined;
  const error = new Error(data.message);
  if (prototype) Object.setPrototypeOf(error, prototype);
  else if (data.name !== "Error") Object.defineProperty(error, "name", { value: data.name, configurable: true });
  Object.assign(error, data.fields);
  if (data.stack) Object.defineProperty(error, "stack", { value: data.stack, configurable: true, writable: true });
  if (data.cause) {
    Object.defineProperty(error, "cause", { value: deserializeError(data.cause), configurable: true, writable: true });
  }
  return error;
}

/** Python `ValueError`. Raised inside a schema validator, it becomes a 422 `value_error`. */
export class ValueError extends BuiltinError {}
registerError("ValueError", ValueError);

/** Python `RuntimeError`. */
export class RuntimeError extends BuiltinError {}
registerError("RuntimeError", RuntimeError);

/** Python `OSError`, including failed or incomplete storage writes. */
export class OSError extends BuiltinError {}
registerError("OSError", OSError);

/** Python `MemoryError`. */
export class MemoryError extends BuiltinError {}
registerError("MemoryError", MemoryError);

/** Recognise browser errors for failed ArrayBuffer and WebAssembly memory allocation. */
export function isMemoryError(error: unknown): boolean {
  if (error instanceof MemoryError) return true;
  if (!(error instanceof Error)) return false;
  return /out of memory|\bOOM\b/i.test(error.message) ||
    (error.name === "RangeError" && /memory|alloc|buffer/i.test(error.message));
}
