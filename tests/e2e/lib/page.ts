// SPDX-License-Identifier: AGPL-3.0-only
// The design of this directory is from commit f3c7bfe7 (tests/lib-browser, for msgpack).
//
// Page of the library tests: owns the Worker and receives its errors like the real main thread does.
// `run` returns the value of a case. In an array result, an item `{ error, detail }` has crossed the
// Worker boundary as a SerializedError and is rebuilt with deserializeError; the page reports what it
// became (registered class, name, message, fields and `instanceof` against the classes below).
import {
  deserializeError, IndexError, LookupError, OverflowError, PyTypeError, serializeError, UnicodeDecodeError,
  UnicodeEncodeError, UnicodeError, ValueError, type SerializedError,
} from "../../../web/src/engine/errors.ts";
import {
  BufferFull, ExtraData, FormatError, OutOfData, StackError, UnpackException,
} from "../../../web/src/lib/msgpack.ts";

// To check more classes, import and add them here. Their module must be loaded in the page to register them.
const classes: Record<string, abstract new (...args: never[]) => Error> = {
  ValueError, UnicodeError, UnicodeDecodeError, UnicodeEncodeError, OverflowError, TypeError: PyTypeError,
  LookupError, IndexError,
  "msgpack.UnpackException": UnpackException, "msgpack.BufferFull": BufferFull, "msgpack.OutOfData": OutOfData,
  "msgpack.FormatError": FormatError, "msgpack.StackError": StackError, "msgpack.ExtraData": ExtraData,
};

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let broken: Error | undefined;
worker.onmessage = (event) => {
  const { id, value, failure } = event.data;
  const entry = pending.get(id)!;
  pending.delete(id);
  if (failure !== undefined) entry.reject(new Error(failure));
  else entry.resolve(value);
};
// For example, if a module cannot be loaded. Without this, every call would wait for the timeout.
worker.onerror = (event) => {
  broken = new Error("Worker error: " + event.message);
  for (const entry of pending.values()) entry.reject(broken);
};
worker.onmessageerror = () => {
  broken = new Error("a message from the Worker cannot be read");
  for (const entry of pending.values()) entry.reject(broken);
};

function plain(value: unknown): unknown {
  if (value instanceof Uint8Array) return Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("");
  if (typeof value === "bigint") return String(value);
  return value;
}

function describeError(data: SerializedError) {
  const error = deserializeError(structuredClone(data));
  const fields = Object.fromEntries(Object.entries(error).map(([key, value]) => [key, plain(value)]));
  return {
    registered: serializeError(error).registered,
    name: error.name,
    message: error.message,
    fields,
    instances: Object.entries(classes).filter(([, cls]) => error instanceof cls).map(([name]) => name).sort(),
  };
}

let nextId = 0;
async function run(module: string, name: string, ...args: unknown[]): Promise<unknown> {
  const id = nextId++;
  const value = await new Promise<unknown>((resolve, reject) => {
    if (broken) throw broken;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, module, name, args });
  });
  if (!Array.isArray(value)) return value;
  return value.map((item) => (item && typeof item === "object" && "error" in item ? { ...item, error: describeError(item.error) } : item));
}

declare global {
  interface Window {
    libTest: { run: typeof run; page: () => Record<string, string> };
  }
}
window.libTest = {
  run,
  page: () => ({ buffer: typeof Buffer, process: typeof process, require: typeof require }),
};
