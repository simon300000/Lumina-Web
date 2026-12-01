// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares how `ZipReader` reads bzip2 (method 12) and LZMA (method 14) members with `zipfile` from CPython
 * 3.12.16, which uses libbzip2 1.0.8 and liblzma 5.8.4 (`tools/oracle/gen_lib.py`).
 *
 * Rules, written before the decoders (level E, no tolerance):
 * - Every case is read through a complete archive. The archive must be the same as in Python (checked with its
 *   CRC), and the result must have the same bytes. This includes results that are shorter than the declared size.
 * - Every error has the same Python class, base classes and text. JavaScript errors are never accepted.
 * - Unless the case says otherwise, the declared CRC is the CRC of the bytes that Python returns. A result with
 *   other bytes then cannot look correct because both sides report a wrong CRC.
 * - Declared sizes and LZMA dictionary sizes never decide how much memory is allocated. For one read, all typed
 *   arrays and buffers together have at most 1 MiB, plus 400,000 bytes for each bzip2 level, plus 4 times the
 *   smallest of the LZMA dictionary size and the real size, plus 4 times the size of the result.
 * - As in Python, data after the first GiB is not checked if the declared size was reached.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  BadZipFile, BuiltinError, EOFError, KeyError, LZMAError, LookupError, NotImplementedError, OSError, RuntimeError, ValueError,
  serializeError,
} from "../../src/engine/errors";
import { crc32 } from "../../src/lib/crc32";
import { ZipReader } from "../../src/lib/zip";

interface ErrorResult {
  error: string;
  message: string;
  bases: string[];
}

type Result = ErrorResult | { length: number; sha256: string };

interface Stream {
  name: string;
  method: number;
  data: string;
  /** Change, two numbers, declared size, declared CRC, CRC of the archive, and index of the result. */
  cases: string[];
}

interface Archive {
  name: string;
  data: string;
  entries: { name: string; read: Result; [field: string]: unknown }[];
  last: Record<string, number>;
  missing: ErrorResult;
}

const { streams, results, archives } = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/lib/zip_methods.json", import.meta.url), "utf8"),
) as { streams: Stream[]; results: Result[]; archives: Archive[] };

const BASES = {
  // `BuiltinError` takes the place of Python's `Exception`.
  Exception: BuiltinError,
  BadZipFile, EOFError, KeyError, LookupError, NotImplementedError, OSError, RuntimeError, ValueError,
  "_lzma.LZMAError": LZMAError,
} as const;

function read(fn: () => Uint8Array): Result {
  let content: Uint8Array;
  try {
    content = fn();
  } catch (error) {
    const registered = serializeError(error).registered;
    // A JavaScript error or an unregistered class is a bug.
    if (registered === null) throw error;
    const bases = Object.entries(BASES)
      .filter(([name, base]) => name !== registered && error instanceof base)
      .map(([name]) => name);
    return { error: registered, message: (error as Error).message, bases: bases.sort() };
  }
  return { length: content.length, sha256: createHash("sha256").update(content).digest("hex") };
}

const sorted = (result: Result): Result =>
  "error" in result ? { error: result.error, message: result.message, bases: [...result.bases].sort() } : result;

const unpack = (data: string) => new Uint8Array(inflateSync(Buffer.from(data, "base64")));

/** The same archive as `build([Member(b"a", …)])` in gen_lib.py. */
function buildArchive(method: number, raw: Uint8Array, size: number, crc: number): Uint8Array {
  const header = (local: boolean) => {
    const bytes = Buffer.alloc(local ? 31 : 47);
    let position = bytes.writeUInt32LE(local ? 0x04034b50 : 0x02014b50);
    if (!local) position = bytes.writeUInt16LE(0x0314, position);
    for (const value of [20, 0, method, 0, 0x21]) position = bytes.writeUInt16LE(value, position);
    for (const value of [crc, raw.length, size]) position = bytes.writeUInt32LE(value, position);
    bytes.writeUInt16LE(1, position);
    if (!local) bytes.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    bytes.write("a", bytes.length - 1);
    return bytes;
  };
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(47, 12);
  end.writeUInt32LE(31 + raw.length, 16);
  return new Uint8Array(Buffer.concat([header(true), raw, header(false), end]));
}

function change(data: Uint8Array, name: string, first: number, second: number): Uint8Array {
  switch (name) {
    case "keep": return data;
    case "cut": return data.subarray(0, first);
    case "add": return Buffer.concat([data, Buffer.alloc(first, 0x55)]);
    case "xor": {
      const changed = Buffer.from(data);
      changed[first] ^= second;
      return changed;
    }
    default: throw new Error(`unknown change: ${name}`);
  }
}

/** The archive and the expected result of a case. */
function openCase(stream: Stream, text: string): [ZipReader, Result] {
  const [name, ...numbers] = text.split(" ");
  const [first, second, size, crc, archiveCrc, result] = numbers.map(Number);
  const archive = buildArchive(stream.method, change(unpack(stream.data), name, first, second), size, crc);
  if (crc32(archive) !== archiveCrc) throw new Error(`different archive: ${stream.name}, ${text}`);
  return [new ZipReader(archive), sorted(results[result])];
}

it("has the expected reference cases", () => {
  expect(streams).toHaveLength(614);
  const cases = streams.flatMap((stream) => stream.cases);
  expect(cases).toHaveLength(4819);
  const counts: Record<string, number> = {};
  for (const text of cases) {
    const result = results[Number(text.split(" ").at(-1))];
    const key = "error" in result ? `${result.error}: ${result.message}` : "data";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  expect(counts).toEqual({
    "BadZipFile: Bad CRC-32 for file 'a'": 27,
    "OSError: Invalid data stream": 1191,
    "_lzma.LZMAError: Corrupt input data": 1213,
    "_lzma.LZMAError: Invalid or unsupported options": 57,
    data: 2331,
  });
  expect(archives).toHaveLength(44);
  const entries = archives.flatMap((archive) => archive.entries);
  expect(entries).toHaveLength(72);
  expect(entries.filter((entry) => "error" in entry.read)).toHaveLength(46);
});

describe("streams", () => {
  it.each(streams.map((stream) => [stream.name, stream] as const))("%s", (_name, stream) => {
    const actual: string[] = [];
    const expected: string[] = [];
    for (const text of stream.cases) {
      const [reader, result] = openCase(stream, text);
      actual.push(`${text}: ${JSON.stringify(read(() => reader.read("a")))}`);
      expected.push(`${text}: ${JSON.stringify(result)}`);
    }
    expect(actual).toEqual(expected);
  }, 180_000);
});

describe("archives", () => {
  it.each(archives.map((archive) => [archive.name, archive] as const))("%s", (_name, archive) => {
    const reader = new ZipReader(unpack(archive.data));
    expect(reader.entries).toHaveLength(archive.entries.length);
    archive.entries.forEach(({ read: expected, ...fields }, index) => {
      expect(reader.entries[index]).toMatchObject(fields);
      expect(read(() => reader.read(reader.entries[index]))).toEqual(sorted(expected));
    });
    for (const [name, index] of Object.entries(archive.last)) expect(reader.get(name)).toBe(reader.entries[index]);
    expect(read(() => reader.read("missing 'x'"))).toEqual(sorted(archive.missing));
  });
});

describe("memory", () => {
  const MIB = 1 << 20;
  const TYPES = ["ArrayBuffer", "Uint8Array", "Uint16Array", "Int16Array", "Uint32Array", "Int32Array"] as const;

  /** Bytes of all typed arrays and buffers that are created by `fn`. */
  function allocated(fn: () => void): number {
    const originals = TYPES.map((name) => globalThis[name]);
    let total = 0;
    TYPES.forEach((name, index) => {
      const original = originals[index];
      const bytes = "BYTES_PER_ELEMENT" in original ? original.BYTES_PER_ELEMENT : 1;
      (globalThis as Record<string, unknown>)[name] = new Proxy(original, {
        construct(target, args: unknown[], newTarget) {
          if (typeof args[0] === "number") total += args[0] * bytes;
          return Reflect.construct(target, args, newTarget) as object;
        },
      });
    });
    try {
      fn();
    } finally {
      TYPES.forEach((name, index) => {
        (globalThis as Record<string, unknown>)[name] = originals[index];
      });
    }
    return total;
  }

  // [stream, declared size, largest number of bytes]
  it.each([
    ["bzip2: highly compressed", 100, 9 * 400_000 + MIB],
    ["bzip2: declared sizes", 0xfffffffe, 9 * 400_000 + 4 * 3736 + MIB],
    ["LZMA: highly compressed", 100, 4 * 65_536 + MIB],
    ["LZMA: declared sizes", 0xfffffffe, 8 * 3736 + MIB],
    ["LZMA: small declared size and large dictionary", 100, 4 * 3_000_000 + MIB],
    ["LZMA: declared dictionary of 4294967295 bytes", 0xfffffffe, MIB],
  ])("%s, declared size %i", (name, size, limit) => {
    const stream = streams.find((item) => item.name === name)!;
    const text = stream.cases.find((item) => item.startsWith(`keep 0 0 ${size} `))!;
    const [reader, expected] = openCase(stream, text);
    let result: Uint8Array | undefined;
    expect(allocated(() => { result = reader.read("a"); })).toBeLessThanOrEqual(limit);
    expect(read(() => result!)).toEqual(expected);
  });
});
