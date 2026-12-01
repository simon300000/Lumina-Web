// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Named error classes that keep their type and fields when they cross a Worker boundary.
 *
 * Every custom error class must be registered with its Python name. The name must be explicit because
 * minification renames classes:
 *
 *   export class FooError extends CoreError {}
 *   registerError("FooError", FooError);
 */
type ErrorClass = abstract new (...args: never[]) => Error;

const registry = new Map<string, ErrorClass>();

export function registerError(name: string, errorClass: ErrorClass): void {
  errorClass.prototype.name = name;
  registry.set(name, errorClass);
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
export class ValueError extends Error {}
registerError("ValueError", ValueError);

/** Python `RuntimeError`. */
export class RuntimeError extends Error {}
registerError("RuntimeError", RuntimeError);

/** Python `OSError`, including failed or incomplete storage writes. */
export class OSError extends Error {}
registerError("OSError", OSError);

/** Python `MemoryError`. */
export class MemoryError extends Error {}
registerError("MemoryError", MemoryError);

/** Recognise browser errors for failed ArrayBuffer and WebAssembly memory allocation. */
export function isMemoryError(error: unknown): boolean {
  if (error instanceof MemoryError) return true;
  if (!(error instanceof Error)) return false;
  return /out of memory|\bOOM\b/i.test(error.message) ||
    (error.name === "RangeError" && /memory|alloc|buffer/i.test(error.message));
}
