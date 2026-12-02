// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Python behaviour used by the public LUT registry. Together with `core/single_stage/python_support.ts`,
 * this is the only file that connects it to `web/src/lib/`.
 */
import { OverflowError, UnicodeDecodeError } from "../../engine/errors";
import { pyFloatFromString, pyFloatValue } from "../../lib/py_builtins";

export { pyRepr } from "../../lib/py_builtins";
export { type NpyArray, NpzFile, loadNpy, npLoad } from "../../lib/npy";
export { type ZipEntry, ZipReader } from "../../lib/zip";

/** `float(value)`, also for `bytes`. */
export function toFloat(value: unknown): number {
  if (value instanceof Uint8Array) return pyFloatFromString(String.fromCharCode(...value));
  const result = pyFloatValue(value);
  if (typeof value === "bigint" && !Number.isFinite(result)) {
    throw new OverflowError("int too large to convert to float");
  }
  return result;
}

/** `bytes.decode("utf-8")`, with the same error as CPython. */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    // Find the bad bytes below.
  }
  for (let start = 0; start < bytes.length; ) {
    const lead = bytes[start];
    if (lead < 0x80) {
      start += 1;
      continue;
    }
    const size = lead < 0xc2 ? 0 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf5 ? 4 : 0;
    if (size === 0) throw new UnicodeDecodeError("utf-8", bytes, start, start + 1, "invalid start byte");
    for (let offset = 1; offset < size; offset++) {
      const position = start + offset;
      if (position >= bytes.length) {
        throw new UnicodeDecodeError("utf-8", bytes, start, bytes.length, "unexpected end of data");
      }
      // The second byte also rules out overlong forms, surrogates and values above U+10FFFF.
      const low = offset > 1 ? 0x80 : lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
      const high = offset > 1 ? 0xbf : lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
      if (bytes[position] < low || bytes[position] > high) {
        throw new UnicodeDecodeError("utf-8", bytes, start, position, "invalid continuation byte");
      }
    }
    start += size;
  }
  throw new Error("TextDecoder rejected valid UTF-8");
}
