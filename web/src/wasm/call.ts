// SPDX-License-Identifier: AGPL-3.0-only

import { UnicodeDecodeError } from "../engine/errors.ts";
import type { EmscriptenModule } from "./loader";

/** Writes arguments for `native/wasm/common/args.h`. */
export class CallArgs {
  private bytes = new Uint8Array(1024);
  private view = new DataView(this.bytes.buffer);
  private length = 0;

  /** Can replace `bytes` and `view`, so read them only after this call. */
  private reserve(size: number): number {
    const start = this.length;
    this.length += size;
    if (this.length > this.bytes.length) {
      const next = new Uint8Array(Math.max(this.length, this.bytes.length * 2));
      next.set(this.bytes.subarray(0, start));
      this.bytes = next;
      this.view = new DataView(next.buffer);
    }
    return start;
  }

  u32(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new RangeError(`${value} is not a 32-bit unsigned integer`);
    }
    const start = this.reserve(4);
    this.view.setUint32(start, value, true);
    return this;
  }

  f32(value: number): this {
    const start = this.reserve(4);
    this.view.setFloat32(start, value, true);
    return this;
  }

  f64(value: number): this {
    const start = this.reserve(8);
    this.view.setFloat64(start, value, true);
    return this;
  }

  flag(value: boolean): this {
    return this.u32(value ? 1 : 0);
  }

  data(value: Uint8Array): this {
    this.u32(value.length);
    const start = this.reserve(value.length);
    this.bytes.set(value, start);
    return this;
  }

  str(value: string): this {
    return this.data(new TextEncoder().encode(value));
  }

  optional(value: string | null | undefined): this {
    if (value === null || value === undefined) return this.flag(false);
    return this.flag(true).str(value);
  }

  finish(): Uint8Array {
    return this.bytes.subarray(0, this.length);
  }
}

/** Copy `data` into the module. Returns 0 when the memory cannot be allocated. */
export function allocate(module: EmscriptenModule, data: Uint8Array): number {
  const pointer = module._malloc(Math.max(1, data.length)) >>> 0;
  if (pointer !== 0) module.HEAPU8.set(data, pointer);
  return pointer;
}

export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw utf8Error(bytes);
  }
}

/** The error of Python's `bytes.decode("utf-8")` for invalid data. */
function utf8Error(bytes: Uint8Array): UnicodeDecodeError {
  for (let start = 0; ;) {
    const lead = bytes[start]!;
    const length = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    if ((lead >= 0x80 && lead < 0xc2) || lead > 0xf4) {
      return new UnicodeDecodeError("utf-8", bytes, start, start + 1, "invalid start byte");
    }
    for (let end = start + 1; end < start + length; end += 1) {
      if (end >= bytes.length) return new UnicodeDecodeError("utf-8", bytes, start, end, "unexpected end of data");
      const first = end === start + 1;
      const low = first && lead === 0xe0 ? 0xa0 : first && lead === 0xf0 ? 0x90 : 0x80;
      const high = first && lead === 0xed ? 0x9f : first && lead === 0xf4 ? 0x8f : 0xbf;
      if (bytes[end]! < low || bytes[end]! > high) {
        return new UnicodeDecodeError("utf-8", bytes, start, end, "invalid continuation byte");
      }
    }
    start += length;
  }
}
