// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

/** `bytes.decode("utf-8")` of CPython 3.12.16, with Python's error for the first invalid sequence. */
import { UnicodeDecodeError } from "../engine/errors.ts";

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The first error of `bytes` as CPython's UTF-8 decoder reports it: [start, end, reason]. */
function utf8Error(bytes: Uint8Array): [number, number, string] {
  const n = bytes.length;
  const cont = (b: number) => (b & 0xc0) === 0x80;
  for (let i = 0; i < n; ) {
    const b = bytes[i];
    if (b < 0x80) {
      i++;
    } else if (b >= 0xc2 && b <= 0xdf) {
      if (i + 1 >= n) return [i, n, "unexpected end of data"];
      if (!cont(bytes[i + 1])) return [i, i + 1, "invalid continuation byte"];
      i += 2;
    } else if (b >= 0xe0 && b <= 0xef) {
      const bad2 = (s: number) => !cont(s) || (b === 0xe0 && s < 0xa0) || (b === 0xed && s >= 0xa0);
      if (i + 1 >= n) return [i, n, "unexpected end of data"];
      if (bad2(bytes[i + 1])) return [i, i + 1, "invalid continuation byte"];
      if (i + 2 >= n) return [i, n, "unexpected end of data"];
      if (!cont(bytes[i + 2])) return [i, i + 2, "invalid continuation byte"];
      i += 3;
    } else if (b >= 0xf0 && b <= 0xf4) {
      const bad2 = (s: number) => !cont(s) || (b === 0xf0 && s < 0x90) || (b === 0xf4 && s >= 0x90);
      if (i + 1 >= n) return [i, n, "unexpected end of data"];
      if (bad2(bytes[i + 1])) return [i, i + 1, "invalid continuation byte"];
      if (i + 2 >= n) return [i, n, "unexpected end of data"];
      if (!cont(bytes[i + 2])) return [i, i + 2, "invalid continuation byte"];
      if (i + 3 >= n) return [i, n, "unexpected end of data"];
      if (!cont(bytes[i + 3])) return [i, i + 3, "invalid continuation byte"];
      i += 4;
    } else {
      return [i, i + 1, "invalid start byte"];
    }
  }
  throw new Error("utf8Error called with valid UTF-8");
}

/** A byte order mark is kept, as in Python. The error keeps a copy of the input. */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    const [start, end, reason] = utf8Error(bytes);
    throw new UnicodeDecodeError("utf-8", bytes.slice(), start, end, reason);
  }
}
