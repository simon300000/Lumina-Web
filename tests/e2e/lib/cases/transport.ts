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
  // Only a module can contain import.meta.
  importMeta: typeof import.meta.url,
});

/**
 * Calls importScripts() with a script that would set a variable. Only a classic Worker runs that script.
 * This function uses nothing from outside, because inOtherWorkers() also runs its source text. It does not
 * call importScripts() without arguments: in a module Worker, Firefox then returns instead of throwing.
 */
function tryImportScripts() {
  const scope = self as unknown as { importScripts: (url: string) => void; loadedByImportScripts?: number };
  let error: unknown = null;
  try {
    scope.importScripts("data:text/javascript,self.loadedByImportScripts=1");
  } catch (e) {
    error = e;
  }
  return { error, native: error instanceof TypeError, loaded: scope.loadedByImportScripts !== undefined };
}

/** tryImportScripts() in this Worker. The first item is its error, as the real Workers send errors. */
export const importScriptsHere = () => {
  const { error, native, loaded } = tryImportScripts();
  const outcome = attempt(() => { if (error !== null) throw error; });
  return [outcome, { value: { native, loaded, python: error instanceof PyTypeError } }];
};

/** The same checks in a new classic and a new module Worker. A script error is reported as "script error". */
export const inOtherWorkers = async () => {
  const sources = {
    importScripts: `const { error, native, loaded } = (${tryImportScripts})();
      self.postMessage({ threw: error !== null, native, loaded });`,
    importMeta: "self.postMessage(typeof import.meta.url);",
  };
  const start = (source: string, type: WorkerType) =>
    new Promise<unknown>((resolve) => {
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      const worker = new Worker(url, { type });
      const finish = (result: unknown) => {
        worker.terminate();
        URL.revokeObjectURL(url);
        resolve(result);
      };
      worker.onmessage = (event) => finish(event.data);
      worker.onerror = (event) => {
        event.preventDefault();
        finish("script error");
      };
    });
  const both = async (type: WorkerType) => ({
    importScripts: await start(sources.importScripts, type),
    importMeta: await start(sources.importMeta, type),
  });
  return { classic: await both("classic"), module: await both("module") };
};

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
