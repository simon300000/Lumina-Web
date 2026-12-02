// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares `lib/zlib.ts` with CPython 3.12.16 (`tools/oracle/gen_lib_zlib.py`).
 *
 * Rules, written before `lib/zlib.ts` existed (level E):
 * - `zlibDecompress(data, maxLength)` is `zlib.decompressobj().decompress(data, max_length)`: the same output,
 *   `eof` and `unused_data`, or a `ZlibError` with the same message. A `max_length` of 0 means no limit.
 * - `gzipRead(data, limit)` is `gzip.GzipFile(fileobj=BytesIO(data)).read(limit)`: the same size and SHA-256,
 *   or an error of the same Python class (`BadGzipFile`, `EOFError` or `zlib.error`) with the same message.
 * Not covered: distances that only fit a window smaller than 32 KiB when Python calls zlib in several parts,
 * and inputs that do not fit in memory.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { serializeError } from "../../src/engine/errors";
import { gzipRead, zlibDecompress } from "../../src/lib/zlib";

interface Failure {
  error?: string;
  message?: string;
}
interface ZlibCase extends Failure {
  name: string;
  input: string;
  max_length: number;
  output?: string;
  eof?: boolean;
  unused?: string;
}
interface GzipCase extends Failure {
  name: string;
  input: string;
  limit: number;
  size?: number;
  sha256?: string;
}

const fixture = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/lib/zlib.json", import.meta.url), "utf8"),
) as { zlib: ZlibCase[]; gzip: GzipCase[] };
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const hex = (data: Uint8Array) => Buffer.from(data).toString("hex");

function failure(call: () => unknown): Failure {
  try {
    call();
  } catch (error) {
    const serialized = serializeError(error);
    return { error: serialized.registered ?? `JS ${(error as Error).name}`, message: (error as Error).message };
  }
  return { error: "no error" };
}

describe("zlib", () => {
  it.each(fixture.zlib.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    if (item.error !== undefined) {
      expect(failure(() => zlibDecompress(bytes(item.input), item.max_length)))
        .toEqual({ error: item.error, message: item.message });
      return;
    }
    const { data, eof, unusedData } = zlibDecompress(bytes(item.input), item.max_length);
    expect({ output: hex(data), eof, unused: hex(unusedData) })
      .toEqual({ output: item.output, eof: item.eof, unused: item.unused });
  });
});

describe("gzip", () => {
  it.each(fixture.gzip.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    if (item.error !== undefined) {
      const registered = item.error === "BadGzipFile" ? "gzip.BadGzipFile" : item.error;
      expect(failure(() => gzipRead(bytes(item.input), item.limit))).toEqual({ error: registered, message: item.message });
      return;
    }
    const data = gzipRead(bytes(item.input), item.limit);
    expect({ size: data.length, sha256: createHash("sha256").update(data).digest("hex") })
      .toEqual({ size: item.size, sha256: item.sha256 });
  });
});
