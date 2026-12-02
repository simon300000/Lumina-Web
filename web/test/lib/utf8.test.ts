// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares `decodeUtf8` with `bytes.decode("utf-8")` of CPython 3.12.16 (`tools/oracle/gen_lib_utf8.py`).
 *
 * Rules, written before `lib/utf8.ts` existed (level E): the same code points, or a `UnicodeDecodeError` with the
 * same start, end, reason and message. A byte order mark is kept. The error keeps a copy of the input.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { UnicodeDecodeError } from "../../src/engine/errors";
import { decodeUtf8 } from "../../src/lib/utf8";

interface Case {
  bytes: string;
  code_points?: number[];
  start?: number;
  end?: number;
  reason?: string;
  message?: string;
}

const cases = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/lib/utf8.json", import.meta.url), "utf8"),
) as Case[];

it.each(cases.map((item) => [item.bytes, item] as const))("%s", (_hex, item) => {
  const bytes = new Uint8Array(Buffer.from(item.bytes, "hex"));
  if (item.code_points) {
    expect([...decodeUtf8(bytes)].map((char) => char.codePointAt(0))).toEqual(item.code_points);
    return;
  }
  let error: unknown;
  try {
    decodeUtf8(bytes);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(UnicodeDecodeError);
  const { start, end, reason, message, object } = error as UnicodeDecodeError;
  expect({ start, end, reason, message }).toEqual({
    start: item.start, end: item.end, reason: item.reason, message: item.message,
  });
  expect(object).toEqual(bytes);
  expect(object).not.toBe(bytes);
});
