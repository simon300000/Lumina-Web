// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { TypedArray } from "../../src/lib/types";

export const FIXTURES = new URL("../../../tests/fixtures/heicraw/", import.meta.url);
export const LOCAL = new URL("../../../tests/local-data/", import.meta.url);

export const readJson = (name: string) => JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8"));
export const readBytes = (url: URL): Uint8Array<ArrayBuffer> => new Uint8Array(readFileSync(url));
export const exists = (url: URL) => existsSync(url);

const DTYPES = new Map<unknown, [string, string]>([
  [Uint8Array, ["uint8", "|u1"]], [Uint16Array, ["uint16", "<u2"]], [Float32Array, ["float32", "<f4"]],
]);

/** The same description as describe() in the generators; see oracle_common.array_digest. */
export function describeArray(data: TypedArray, shape: number[]) {
  const [dtype, code] = DTYPES.get(data.constructor)!;
  const sha256 = createHash("sha256")
    .update(`${code}|${shape.join(",")}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    .digest("hex");
  return { shape, dtype, sha256 };
}

/** The result, or the error in the form that the generators save. */
export function attempt<T>(body: () => T): T | { error: string; message: string } {
  try {
    return body();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { error: error.name, message: error.message };
  }
}
