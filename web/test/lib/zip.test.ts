// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares `ZipReader` with `zipfile` from CPython 3.12.16 (`tools/oracle/gen_lib.py`).
 *
 * Rules, written before `zip.ts` was changed (level E, no tolerance):
 * - The same archives can be opened, with the same members, order and fields. When a name is used more than
 *   once, the same member is returned.
 * - Reading each member gives the same bytes. This includes results that are shorter than the declared size.
 * - Every error has the same Python class, base classes and text. JavaScript errors are never accepted.
 * - Reading never allocates much more memory than the declared size.
 * Python can also read bzip2 and LZMA members. No upstream format uses them, so they are not supported.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  BadZipFile, BuiltinError, EOFError, KeyError, LookupError, NotImplementedError, RuntimeError, UnicodeDecodeError, UnicodeError,
  ValueError, ZlibError, serializeError,
} from "../../src/engine/errors";
import { ZipReader, writeZip } from "../../src/lib/zip";

interface ErrorResult {
  error: string;
  message: string;
  bases: string[];
}

interface Entry {
  name: string;
  read: ErrorResult | { length: number; sha256: string };
  [field: string]: unknown;
}

interface Case extends Partial<ErrorResult> {
  name: string;
  data: string;
  entries?: Entry[];
  last?: Record<string, number>;
  missing?: ErrorResult;
}

const cases = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/lib/zip.json", import.meta.url), "utf8"),
) as Case[];

const BASES = {
  // `BuiltinError` takes the place of Python's `Exception`.
  Exception: BuiltinError,
  BadZipFile, EOFError, KeyError, LookupError, NotImplementedError, RuntimeError, UnicodeDecodeError, UnicodeError,
  ValueError, "zlib.error": ZlibError,
} as const;

function run<T>(fn: () => T): T | ErrorResult {
  try {
    return fn();
  } catch (error) {
    const registered = serializeError(error).registered;
    // A JavaScript error or an unregistered class is a bug.
    if (registered === null) throw error;
    const bases = Object.entries(BASES)
      .filter(([name, base]) => name !== registered && error instanceof base)
      .map(([name]) => name);
    return { error: registered, message: (error as Error).message, bases: bases.sort() };
  }
}

const sorted = (result: ErrorResult): ErrorResult => ({
  error: result.error, message: result.message, bases: [...result.bases].sort(),
});

it("has the expected reference cases", () => {
  expect(cases).toHaveLength(152);
  expect(cases.filter((item) => item.error !== undefined)).toHaveLength(32);
  const entries = cases.flatMap((item) => item.entries ?? []);
  expect(entries).toHaveLength(134);
  expect(entries.filter((entry) => "error" in entry.read)).toHaveLength(54);
});

describe("ZipReader", () => {
  it.each(cases.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    const data = new Uint8Array(inflateSync(Buffer.from(item.data, "base64")));
    const opened = run(() => new ZipReader(data));
    if (item.error !== undefined) {
      expect(opened).toEqual(sorted(item as ErrorResult));
      return;
    }
    const reader = opened as ZipReader;
    expect(reader).toBeInstanceOf(ZipReader);
    expect(reader.entries).toHaveLength(item.entries!.length);
    item.entries!.forEach(({ read, ...fields }, index) => {
      const entry = reader.entries[index];
      expect(entry).toMatchObject(fields);
      const result = run(() => {
        const content = reader.read(entry);
        return { length: content.length, sha256: createHash("sha256").update(content).digest("hex") };
      });
      expect(result).toEqual("error" in read ? sorted(read) : read);
    });
    for (const [name, index] of Object.entries(item.last!)) expect(reader.get(name)).toBe(reader.entries[index]);
    expect(run(() => reader.read("missing 'x'"))).toEqual(sorted(item.missing!));
  });

  it("does not allocate memory for data beyond the declared size", () => {
    const item = cases.find((candidate) => candidate.name === "declared smaller than the real size")!;
    const reader = new ZipReader(new Uint8Array(inflateSync(Buffer.from(item.data, "base64"))));
    const OriginalArray = globalThis.Uint8Array;
    let largest = 0;
    globalThis.Uint8Array = new Proxy(OriginalArray, {
      construct(target, args: unknown[], newTarget) {
        if (typeof args[0] === "number") largest = Math.max(largest, args[0]);
        return Reflect.construct(target, args, newTarget) as object;
      },
    });
    try {
      expect(() => reader.read(reader.entries[0])).toThrow(BadZipFile);
    } finally {
      globalThis.Uint8Array = OriginalArray;
    }
    // The real size is 3,000,000 bytes and the declared size is 100. A deflate window has 32,768 bytes.
    expect(largest).toBeLessThanOrEqual(131_072);
  });

  it("reads what writeZip wrote", () => {
    const random = Uint8Array.from({ length: 100_000 }, (_, index) => (index * 7919 + (index >> 3) * 31) % 251);
    const inputs = [
      { name: "a.txt", data: new TextEncoder().encode("text ".repeat(1000)) },
      { name: "目录/图.bin", data: random },
      { name: "stored", data: random.subarray(0, 1000), compression: "store" as const },
      { name: "empty", data: new Uint8Array() },
    ];
    const reader = new ZipReader(writeZip(inputs));
    expect(reader.names).toEqual(inputs.map((input) => input.name));
    for (const input of inputs) expect(Buffer.from(reader.read(input.name)).equals(input.data)).toBe(true);
  });
});
