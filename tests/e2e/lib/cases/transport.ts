// SPDX-License-Identifier: AGPL-3.0-only
// Checks of the test page and Worker themselves: globals, typed arrays, numbers and errors.
import { IndexError, PyTypeError, ValueError } from "../../../../web/src/engine/errors.ts";
import { attempt } from "../attempt.ts";

export const environment = () => ({
  buffer: typeof Buffer,
  process: typeof process,
  require: typeof require,
  worker: typeof WorkerGlobalScope,
  dedicated: typeof DedicatedWorkerGlobalScope !== "undefined" && self instanceof DedicatedWorkerGlobalScope,
  // Only exists in classic Workers; it throws in a module Worker.
  importScripts: attempt(() => (self as unknown as { importScripts: () => void }).importScripts()),
});

const hex = (a: ArrayBufferView) =>
  Array.from(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), (b) => b.toString(16).padStart(2, "0")).join("");

/** Type, length and bytes of arrays, as they arrived in the Worker. */
export const describe = (arrays: ArrayBufferView[]) =>
  arrays.map((a) => [a.constructor.name, (a as Uint8Array).length, hex(a)]);

/** What numbers and bigints are in the Worker. */
export const describeValues = (values: (number | bigint)[]) =>
  values.map((v) => (typeof v === "bigint" ? `${v}n` : Object.is(v, -0) ? "-0" : String(v)));

/** Returns its argument. */
export const echo = (value: unknown) => ({ value });

/** A view that does not start at the beginning of its buffer. */
export const view = () => ({ value: new Float64Array(Float64Array.of(9, -0, NaN, 2 ** -1074, 9).buffer, 8, 3) });

export const errors = () => [
  attempt(() => { throw new ValueError("a message"); }),
  attempt(() => { throw new IndexError("index"); }),
  attempt(() => { throw new PyTypeError("Python"); }),
  attempt(() => { throw new TypeError("JavaScript"); }),
  attempt(() => (undefined as unknown as { x: number }).x),
];
