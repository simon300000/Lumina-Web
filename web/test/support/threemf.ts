// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { pyJsonDumps, pyJsonLoads } from "../../src/lib/python_json.ts";

const root = new URL("../../../tests/fixtures/", import.meta.url);

export const fixtureText = (path: string): string => readFileSync(new URL(path, root), "utf8");
/** Fixture values keep the int/float distinction of the Python reference (PyFloat). */
export const fixtureLoads = (path: string): any => pyJsonLoads(fixtureText(path));
export const fixtureBytes = (path: string): Uint8Array => new Uint8Array(readFileSync(new URL(path, root)));

export interface Outcome {
  output?: unknown;
  error?: { type: string; message: string };
}

export function errorTypeOf(error: any): string {
  return error?.pyType ?? error?.name ?? "Error";
}

/** Run `fn` and compare against a reference `{output}` or `{error: {type, message}}`. */
export function expectOutcome(fn: () => unknown, expected: Outcome, label: string): void {
  let result: unknown;
  try {
    result = fn();
  } catch (error: any) {
    if (!expected.error) throw new Error(`${label}: unexpected ${errorTypeOf(error)}: ${error?.message}`);
    expect({ label, type: errorTypeOf(error), message: String(error?.message) }).toEqual({
      label,
      type: expected.error.type,
      message: expected.error.message,
    });
    return;
  }
  if (expected.error) throw new Error(`${label}: expected ${expected.error.type}: ${expected.error.message}`);
  // Compare through the Python JSON text so 1 and 1.0 are distinct.
  expect({ label, value: pyJsonDumps(result) }).toEqual({ label, value: pyJsonDumps(expected.output) });
}
