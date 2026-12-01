// SPDX-License-Identifier: AGPL-3.0-only
// The page, the module Worker and the way data is sent, on which all other library tests depend.
//
// Pass criteria, fixed before this test was run for the first time (class E, no tolerance):
//  - The code runs in a dedicated module Worker. Neither the Worker nor the page has Buffer, process or
//    require, and no polyfill is added for them.
//    (Changed after the first run, approved by the coordinator. The first check called importScripts()
//    without arguments and expected a TypeError. Firefox 159 returned instead, although the Worker was a
//    module. The criterion is the same, but its check is now stricter in all browsers: import.meta exists,
//    and importScripts() of a data: URL throws the browser's own TypeError, which is not our PyTypeError, and
//    does not run the script. To show that these checks can fail, they also run in a classic Worker.)
//  - Every type of array keeps its type, length and bytes from Node to the Worker and back, including
//    -0, NaN with other bits, int64 and uint64 limits, empty arrays, odd lengths and views into a buffer.
//    Numbers keep -0, NaN and infinities, and bigints keep their value.
//  - Errors rebuilt in the page have their registered class. A JavaScript TypeError never becomes one
//    of our error classes, also if it has the name of one.
import { expect } from "@playwright/test";
import { test, type Outcome } from "./library.ts";

test("the code runs in a module Worker without Node globals", async ({ page, run }) => {
  expect(await run("transport", "environment")).toEqual({
    buffer: "undefined", process: "undefined", require: "undefined", worker: "function", dedicated: true,
    importMeta: "string",
  });
  const [{ error }, { value }]: Outcome[] = await run("transport", "importScriptsHere");
  expect([error?.registered, error?.name, error?.instances]).toEqual([null, "TypeError", []]);
  expect(value).toEqual({ native: true, loaded: false, python: false });
  expect(await run("transport", "inOtherWorkers")).toEqual({
    // The same checks tell a classic Worker from a module Worker.
    classic: { importScripts: { threw: false, native: false, loaded: true }, importMeta: "script error" },
    module: { importScripts: { threw: true, native: true, loaded: false }, importMeta: "string" },
  });
  expect(await page.evaluate(() => window.libTest.page())).toEqual({
    buffer: "undefined", process: "undefined", require: "undefined",
  });
});

const floatBits = new BigUint64Array([
  0x8000000000000000n, 0x7ff8000000000000n, 0xfff8000000000001n, 0x7ff0000000000000n, 0xfff0000000000000n, 1n,
]);
const arrays = [
  new Float64Array(floatBits.buffer),
  new Float32Array(new Uint32Array([0x80000000, 0x7fc00001, 0x7f800000, 0xff800000, 1]).buffer),
  BigInt64Array.of(-(2n ** 63n), 2n ** 63n - 1n, 2n ** 53n + 1n, -1n),
  BigUint64Array.of(2n ** 64n - 1n, 2n ** 53n + 1n, 0n),
  Int8Array.of(-128, 127), Uint8Array.of(0, 255, 7), Int16Array.of(-32768, 32767, 5), Uint16Array.of(65535),
  Int32Array.of(-(2 ** 31), 2 ** 31 - 1, 9), Uint32Array.of(2 ** 32 - 1),
  new Float64Array(0), new Int32Array(0), new BigInt64Array(0), new Uint8Array(0),
  new Float64Array(Float64Array.of(9, -0, NaN, 9).buffer, 8, 2),
];
const bytes = (a: ArrayBufferView) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString("hex");

test("arrays and numbers are not changed on the way", async ({ run }) => {
  const wanted = arrays.map((a) => [a.constructor.name, a.length, bytes(a)]);
  expect(await run("transport", "describe", arrays)).toEqual(wanted);
  const { value } = await run("transport", "echo", arrays);
  expect(value.map((a: Uint8Array) => [a.constructor.name, a.length, bytes(a)])).toEqual(wanted);

  const view = (await run("transport", "view")).value;
  expect([view.constructor.name, bytes(view)]).toEqual(["Float64Array", bytes(Float64Array.of(-0, NaN, 2 ** -1074))]);

  const values = [-0, 0, NaN, Infinity, -Infinity, 5e-324, 2 ** 53, 2n ** 200n + 1n, -5n];
  const texts = ["-0", "0", "NaN", "Infinity", "-Infinity", "5e-324", "9007199254740992", `${2n ** 200n + 1n}n`, "-5n"];
  expect(await run("transport", "describeValues", values)).toEqual(texts);
  const back = (await run("transport", "echo", values)).value;
  expect(back.length).toBe(values.length);
  for (const [i, value] of values.entries()) expect(Object.is(back[i], value), texts[i]).toBe(true);
});

test("errors keep their class on the way to the page", async ({ run }) => {
  const outcomes: Outcome[] = await run("transport", "errors");
  expect(outcomes.map(({ error }) => [error!.registered, error!.name, error!.instances])).toEqual([
    ["ValueError", "ValueError", ["ValueError"]],
    ["IndexError", "IndexError", ["IndexError", "LookupError"]],
    ["TypeError", "TypeError", ["TypeError"]],
    [null, "TypeError", []],
    [null, "TypeError", []],
  ]);
  expect(outcomes.slice(0, 4).map(({ error }) => error!.message)).toEqual(["a message", "index", "Python", "JavaScript"]);
});
