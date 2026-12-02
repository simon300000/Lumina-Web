// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Raw deflate data with the checks and error texts of zlib's `inflate()`. Other libraries report different
 * errors, and may accept streams that Python rejects. Only `maxLength` bytes are kept; the rest is still
 * checked with a 32 KiB window, so a small file cannot use much memory.
 */
import { ZlibError } from "../engine/errors.ts";

export interface InflateResult {
  /** At most `maxLength` bytes. */
  data: Uint8Array;
  /** False if the input ended before the last block did. */
  finished: boolean;
}

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
];
const DISTANCE_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAX_BITS = 15;
const WINDOW_SIZE = 32_768;

function fail(message: string): never {
  throw new ZlibError(`Error -3 while decompressing data: ${message}`);
}

interface Table {
  /** Indexed by the next `bits` bits: symbol * 16 + code length. 0 means that no code matches. */
  entries: Uint16Array;
  bits: number;
}

/** Returns null for invalid code lengths. Like zlib, only a single code of 1 bit may be incomplete. */
function buildTable(lengths: ArrayLike<number>, isCodeLengths = false): Table | null {
  const counts = new Uint16Array(MAX_BITS + 1);
  for (let symbol = 0; symbol < lengths.length; symbol++) counts[lengths[symbol]] += 1;
  let bits = MAX_BITS;
  while (bits > 0 && counts[bits] === 0) bits -= 1;
  // zlib accepts a table without codes. Using it is the error.
  if (bits === 0) return { entries: new Uint16Array(2), bits: 1 };
  let left = 1;
  for (let length = 1; length <= MAX_BITS; length++) {
    left = left * 2 - counts[length];
    if (left < 0) return null;
  }
  if (left > 0 && (isCodeLengths || bits !== 1)) return null;

  const next = new Uint16Array(MAX_BITS + 1);
  for (let length = 1, code = 0; length <= MAX_BITS; length++) {
    next[length] = code;
    code = (code + counts[length]) << 1;
  }
  const entries = new Uint16Array(1 << bits);
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol];
    if (length === 0) continue;
    let reversed = 0;
    for (let bit = 0, code = next[length]++; bit < length; bit++, code >>= 1) reversed = (reversed << 1) | (code & 1);
    for (let index = reversed; index < entries.length; index += 1 << length) entries[index] = symbol * 16 + length;
  }
  return { entries, bits };
}

let fixedTables: [Table, Table] | null = null;

function getFixedTables(): [Table, Table] {
  fixedTables ??= [
    buildTable(Uint8Array.from({ length: 288 }, (_, symbol) =>
      symbol < 144 ? 8 : symbol < 256 ? 9 : symbol < 280 ? 7 : 8))!,
    buildTable(new Uint8Array(32).fill(5))!,
  ];
  return fixedTables;
}

/** The input ended. This is not an error in zlib. */
const END = -1;
const INVALID = -2;
/** Thrown inside the decoder when it would write a byte after `maxLength` and must stop. */
const STOP = Symbol("stop");

export interface LimitedInflateResult extends InflateResult {
  /** True if the decoder stopped because it would write more than `maxLength` bytes. */
  stopped: boolean;
  /** The number of input bytes that belong to the finished stream. Only valid if `finished`. */
  consumed: number;
}

class Inflater {
  private position = 0;
  private bitBuffer = 0;
  private bitCount = 0;
  private output: Uint8Array;
  private total = 0;
  /** Used after `maxLength` bytes, when the output no longer contains the previous 32 KiB. */
  private window: Uint8Array | null = null;

  /**
   * With `stop`, the decoder ends where zlib's `inflate()` ends when its output is full: before the next byte
   * that it would write. Errors after that point are not found.
   */
  constructor(
    private readonly input: Uint8Array,
    private readonly maxLength: number,
    private readonly stop = false,
  ) {
    // Do not trust the declared size: deflate data grows at most about 1032 times.
    this.output = new Uint8Array(Math.min(maxLength, Math.max(1024, input.length * 4)));
  }

  run(): LimitedInflateResult {
    let finished = false;
    let stopped = false;
    try {
      while (!finished) {
        const header = this.readBits(3);
        if (header === END) break;
        const type = header >> 1;
        const complete = type === 0 ? this.stored()
          : type === 1 ? this.codes(...getFixedTables())
            : type === 2 ? this.dynamic()
              : fail("invalid block type");
        if (!complete) break;
        finished = (header & 1) === 1;
      }
    } catch (error) {
      if (error !== STOP) throw error;
      stopped = true;
    }
    return {
      data: this.output.subarray(0, Math.min(this.total, this.maxLength)),
      finished,
      stopped,
      // Unused bits of the last byte are dropped, as zlib does at the end of a stream.
      consumed: this.position - (this.bitCount >> 3),
    };
  }

  /** Add input until `count` bits are available. Returns false if the input ended. */
  private need(count: number): boolean {
    while (this.bitCount < count) {
      if (this.position >= this.input.length) return false;
      this.bitBuffer |= this.input[this.position++] << this.bitCount;
      this.bitCount += 8;
    }
    return true;
  }

  private drop(count: number): void {
    this.bitBuffer >>>= count;
    this.bitCount -= count;
  }

  private readBits(count: number): number {
    if (!this.need(count)) return END;
    const value = this.bitBuffer & ((1 << count) - 1);
    this.drop(count);
    return value;
  }

  private decode({ entries, bits }: Table): number {
    this.need(bits);
    const entry = entries[this.bitBuffer & (entries.length - 1)];
    const length = entry & 15;
    if (length === 0) return this.bitCount >= 1 ? INVALID : END;
    if (length > this.bitCount) return END;
    this.drop(length);
    return entry >> 4;
  }

  private put(byte: number): void {
    if (this.stop && this.total >= this.maxLength) throw STOP;
    const index = this.total++;
    if (index < this.maxLength) {
      if (index >= this.output.length) this.grow();
      this.output[index] = byte;
      return;
    }
    if (this.window === null) {
      this.window = new Uint8Array(WINDOW_SIZE);
      for (let old = Math.max(0, index - WINDOW_SIZE); old < index; old++) {
        this.window[old % WINDOW_SIZE] = this.output[old];
      }
    }
    this.window[index % WINDOW_SIZE] = byte;
  }

  private byteAt(index: number): number {
    return this.window === null ? this.output[index] : this.window[index % WINDOW_SIZE];
  }

  private grow(): void {
    const larger = new Uint8Array(Math.min(this.maxLength, this.output.length * 2));
    larger.set(this.output);
    this.output = larger;
  }

  private stored(): boolean {
    this.drop(this.bitCount & 7);
    // Two steps, because 32 bits may not fit with the bits that are already read.
    const length = this.readBits(16);
    const check = length === END ? END : this.readBits(16);
    if (check === END) return false;
    if (length !== (check ^ 0xffff)) fail("invalid stored block lengths");
    for (let index = 0; index < length; index++) {
      const byte = this.readBits(8);
      if (byte === END) return false;
      this.put(byte);
    }
    return true;
  }

  private dynamic(): boolean {
    const header = this.readBits(14);
    if (header === END) return false;
    const literals = (header & 31) + 257;
    const distances = ((header >> 5) & 31) + 1;
    const codes = (header >> 10) + 4;
    if (literals > 286 || distances > 30) fail("too many length or distance symbols");
    const codeLengths = new Uint8Array(19);
    for (let index = 0; index < codes; index++) {
      const length = this.readBits(3);
      if (length === END) return false;
      codeLengths[CODE_LENGTH_ORDER[index]] = length;
    }
    const table = buildTable(codeLengths, true) ?? fail("invalid code lengths set");

    const lengths = new Uint8Array(literals + distances);
    for (let index = 0; index < lengths.length;) {
      const symbol = this.decode(table);
      if (symbol === END) return false;
      // zlib fills unused entries of this table with the length 0. They take one bit.
      if (symbol === INVALID) {
        this.drop(1);
        index += 1;
        continue;
      }
      if (symbol < 16) {
        lengths[index++] = symbol;
        continue;
      }
      if (symbol === 16 && index === 0) {
        if (!this.need(2)) return false;
        fail("invalid bit length repeat");
      }
      const extra = this.readBits(symbol === 16 ? 2 : symbol === 17 ? 3 : 7);
      if (extra === END) return false;
      const repeat = extra + (symbol === 18 ? 11 : 3);
      if (index + repeat > lengths.length) fail("invalid bit length repeat");
      lengths.fill(symbol === 16 ? lengths[index - 1] : 0, index, index + repeat);
      index += repeat;
    }
    if (lengths[256] === 0) fail("invalid code -- missing end-of-block");
    const literalTable = buildTable(lengths.subarray(0, literals)) ?? fail("invalid literal/lengths set");
    const distanceTable = buildTable(lengths.subarray(literals)) ?? fail("invalid distances set");
    return this.codes(literalTable, distanceTable);
  }

  private codes(literalTable: Table, distanceTable: Table): boolean {
    for (;;) {
      const symbol = this.decode(literalTable);
      if (symbol === END) return false;
      if (symbol === INVALID || symbol > 285) fail("invalid literal/length code");
      if (symbol < 256) {
        this.put(symbol);
        continue;
      }
      if (symbol === 256) return true;
      const extra = this.readBits(LENGTH_EXTRA[symbol - 257]);
      if (extra === END) return false;
      const distanceSymbol = this.decode(distanceTable);
      if (distanceSymbol === END) return false;
      if (distanceSymbol === INVALID || distanceSymbol > 29) fail("invalid distance code");
      const distanceExtra = this.readBits(DISTANCE_EXTRA[distanceSymbol]);
      if (distanceExtra === END) return false;
      const distance = DISTANCE_BASE[distanceSymbol] + distanceExtra;
      // zlib stops before it checks the distance if its output is full.
      if (this.stop && this.total >= this.maxLength) throw STOP;
      if (distance > this.total) fail("invalid distance too far back");
      for (let count = LENGTH_BASE[symbol - 257] + extra; count > 0; count--) {
        this.put(this.byteAt(this.total - distance));
      }
    }
  }
}

/** Data after the last block is ignored, like `zlib.decompressobj(-15)`. */
export function inflateRaw(input: Uint8Array, maxLength: number): InflateResult {
  const { data, finished } = new Inflater(input, maxLength).run();
  return { data, finished };
}

/** Like `zlib.decompressobj(-15).decompress(input, maxLength)`: it stops when the output is full. */
export function inflateRawLimited(input: Uint8Array, maxLength: number): LimitedInflateResult {
  return new Inflater(input, maxLength, true).run();
}
