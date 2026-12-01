// SPDX-License-Identifier: AGPL-3.0-only AND 0BSD
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
//
// The decoder is a TypeScript version of the one in liblzma from XZ Utils 5.8.4 (https://tukaani.org/xz/, files
// lzma_decoder.c, lzma_common.h, range_decoder.h and lz_decoder.c), by Igor Pavlov, Lasse Collin and Jia Tan.
// Its license is in web/licenses/xz-0BSD.txt. The header follows `zipfile.LZMADecompressor` in CPython 3.12.16.

/**
 * LZMA data of ZIP members. Only `maxLength` bytes are kept. The rest is still decoded and checked. This needs
 * the dictionary, which only grows when there is data for it. Python has no memory limit here either: it
 * accepts every dictionary size up to 4 GiB.
 */
import { LZMAError } from "../engine/errors.ts";

export interface LzmaResult {
  /** At most `maxLength` bytes. */
  data: Uint8Array;
  /** False if there is no end marker, or if the data ended before it. */
  finished: boolean;
}

/** zipfile asks for at most this many bytes at a time. */
const CALL_LIMIT = 2 ** 30;
const STATES = 12;
const POSITION_STATES = 16;
const LITERAL_STATES = 7;
const MIN_MATCH = 2;
const HALF = 1024;
const END_MARKER = 0xffffffff;

/** Thrown when Python would return: the input ended, or enough data was read. */
const STOP = Symbol("stop");

function fail(): never {
  throw new LZMAError("Corrupt input data");
}

const probabilities = (length: number) => new Uint16Array(length).fill(HALF);

class LengthModel {
  readonly choice = probabilities(2);
  /** 8 values for each position state. */
  readonly low = probabilities(POSITION_STATES * 8);
  readonly middle = probabilities(POSITION_STATES * 8);
  readonly high = probabilities(256);
}

class LzmaDecoder {
  private position = 0;
  private range = 0xffffffff;
  private code = 0;

  /**
   * The output, until it has `maxLength` bytes. After that, it is in `result`, and this is a ring buffer with
   * the last bytes. It grows up to the dictionary size.
   */
  private history: Uint8Array;
  private historyPosition = 0;
  private result: Uint8Array | null = null;
  private total = 0;
  /** `makeRoom()` must be called when `total` has this value. */
  private roomEnd = 0;
  private callEnd = CALL_LIMIT;

  private readonly isMatch = probabilities(STATES * POSITION_STATES);
  private readonly isRep = probabilities(STATES);
  private readonly isRep0 = probabilities(STATES);
  private readonly isRep1 = probabilities(STATES);
  private readonly isRep2 = probabilities(STATES);
  private readonly isRep0Long = probabilities(STATES * POSITION_STATES);
  private readonly distanceSlots = probabilities(4 * 64);
  private readonly distanceSpecial = probabilities(128);
  private readonly distanceAlign = probabilities(16);
  private readonly matchLength = new LengthModel();
  private readonly repLength = new LengthModel();
  private readonly literals: Uint16Array;

  constructor(
    private readonly input: Uint8Array,
    private readonly maxLength: number,
    private readonly lc: number,
    private readonly lp: number,
    private readonly pb: number,
    private readonly dictionarySize: number,
  ) {
    this.literals = probabilities(0x300 << (lc + lp));
    // Do not trust the declared size.
    this.history = new Uint8Array(Math.min(maxLength, Math.max(1024, input.length * 4)));
    this.roomEnd = Math.min(this.history.length, this.callEnd);
  }

  run(): LzmaResult {
    let finished = false;
    try {
      this.decode();
      finished = true;
    } catch (error) {
      if (error !== STOP) throw error;
    }
    return { data: this.result ?? this.history.subarray(0, this.total), finished };
  }

  // Range decoder

  private nextByte(): number {
    if (this.position >= this.input.length) throw STOP;
    return this.input[this.position++];
  }

  private normalize(): void {
    if (this.range < 0x1000000) {
      const byte = this.nextByte();
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | byte) >>> 0;
    }
  }

  private bit(model: Uint16Array, index: number): number {
    this.normalize();
    const probability = model[index];
    const bound = (this.range >>> 11) * probability;
    if (this.code < bound) {
      this.range = bound;
      model[index] = probability + ((2048 - probability) >> 5);
      return 0;
    }
    this.range -= bound;
    this.code -= bound;
    model[index] = probability - (probability >> 5);
    return 1;
  }

  private directBit(): number {
    this.normalize();
    this.range >>>= 1;
    // In damaged data, the code can be larger than the range. liblzma then also uses the highest bit.
    const rest = (this.code - this.range) | 0;
    if (rest < 0) return 0;
    this.code = rest;
    return 1;
  }

  private tree(model: Uint16Array, start: number, size: number): number {
    let symbol = 1;
    while (symbol < size) symbol = symbol * 2 + this.bit(model, start + symbol);
    return symbol - size;
  }

  private reverseTree(model: Uint16Array, start: number, bits: number): number {
    let symbol = 1;
    let value = 0;
    for (let shift = 0; shift < bits; shift++) {
      const bit = this.bit(model, start + symbol);
      symbol = symbol * 2 + bit;
      value |= bit << shift;
    }
    return value;
  }

  // History

  /** Distances start at 0. */
  private byteAt(distance: number): number {
    const index = this.historyPosition - distance - 1;
    return this.history[index < 0 ? index + this.history.length : index];
  }

  private checkDistance(distance: number): void {
    if (distance >= Math.min(this.total, this.dictionarySize)) fail();
  }

  private makeRoom(): void {
    if (this.total === this.callEnd) {
      // zipfile only calls again if it needs more data.
      if (this.total >= this.maxLength) throw STOP;
      this.callEnd += CALL_LIMIT;
    }
    const { history, total, dictionarySize } = this;
    if (this.historyPosition === history.length) {
      if (this.result !== null && history.length === dictionarySize) {
        this.historyPosition = 0;
      } else if (this.result !== null || total < this.maxLength) {
        const larger = new Uint8Array(Math.min(this.result === null ? this.maxLength : dictionarySize, history.length * 2));
        larger.set(history);
        this.history = larger;
      } else {
        this.result = history;
        const used = Math.min(total, dictionarySize);
        this.history = new Uint8Array(Math.min(dictionarySize, Math.max(4096, used * 2)));
        this.history.set(history.subarray(total - used));
        this.historyPosition = used % this.history.length;
      }
    }
    this.roomEnd = Math.min(total + this.history.length - this.historyPosition, this.callEnd);
  }

  private put(byte: number): void {
    if (this.total === this.roomEnd) this.makeRoom();
    this.history[this.historyPosition++] = byte;
    this.total += 1;
  }

  private copy(distance: number, length: number): void {
    for (let left = length; left > 0;) {
      if (this.total === this.roomEnd) this.makeRoom();
      const { history } = this;
      let to = this.historyPosition;
      let from = to - distance - 1;
      if (from < 0) from += history.length;
      const count = Math.min(left, this.roomEnd - this.total, history.length - from);
      for (let index = 0; index < count; index++) history[to++] = history[from++];
      this.historyPosition = to;
      this.total += count;
      left -= count;
    }
  }

  // Symbols

  private literal(state: number, distance: number): number {
    const previous = this.total === 0 ? 0 : this.byteAt(0);
    const context = ((this.total & ((1 << this.lp) - 1)) << this.lc) + (previous >> (8 - this.lc));
    const start = context * 0x300;
    const model = this.literals;
    let symbol = 1;
    if (state >= LITERAL_STATES) {
      let match = this.byteAt(distance);
      let offset = 0x100;
      while (symbol < 0x100) {
        match <<= 1;
        const matchBit = match & offset;
        if (this.bit(model, start + offset + matchBit + symbol) === 0) {
          symbol *= 2;
          offset &= ~matchBit;
        } else {
          symbol = symbol * 2 + 1;
          offset &= matchBit;
        }
      }
    }
    while (symbol < 0x100) symbol = symbol * 2 + this.bit(model, start + symbol);
    return symbol & 0xff;
  }

  private length(model: LengthModel, positionState: number): number {
    if (this.bit(model.choice, 0) === 0) return MIN_MATCH + this.tree(model.low, positionState * 8, 8);
    if (this.bit(model.choice, 1) === 0) return MIN_MATCH + 8 + this.tree(model.middle, positionState * 8, 8);
    return MIN_MATCH + 16 + this.tree(model.high, 0, 256);
  }

  private distance(length: number): number {
    const slot = this.tree(this.distanceSlots, Math.min(length - MIN_MATCH, 3) * 64, 64);
    if (slot < 4) return slot;
    const bits = (slot >> 1) - 1;
    let distance = 2 + (slot & 1);
    if (slot < 14) {
      distance <<= bits;
      return distance + this.reverseTree(this.distanceSpecial, distance - slot - 1, bits);
    }
    for (let count = bits - 4; count > 0; count--) distance = distance * 2 + this.directBit();
    return distance * 16 + this.reverseTree(this.distanceAlign, 0, 4);
  }

  /** Returns at the end marker. */
  private decode(): void {
    if (this.nextByte() !== 0) fail();
    for (let count = 4; count > 0; count--) this.code = ((this.code << 8) | this.nextByte()) >>> 0;

    let state = 0;
    let rep0 = 0;
    let rep1 = 0;
    let rep2 = 0;
    let rep3 = 0;
    for (;;) {
      const positionState = this.total & ((1 << this.pb) - 1);
      if (this.bit(this.isMatch, state * POSITION_STATES + positionState) === 0) {
        this.put(this.literal(state, rep0));
        state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        continue;
      }
      let length: number;
      if (this.bit(this.isRep, state) === 0) {
        rep3 = rep2;
        rep2 = rep1;
        rep1 = rep0;
        length = this.length(this.matchLength, positionState);
        rep0 = this.distance(length);
        if (rep0 === END_MARKER) {
          this.normalize();
          if (this.code !== 0) fail();
          return;
        }
        this.checkDistance(rep0);
        state = state < LITERAL_STATES ? 7 : 10;
      } else {
        this.checkDistance(0);
        if (this.bit(this.isRep0, state) === 0) {
          if (this.bit(this.isRep0Long, state * POSITION_STATES + positionState) === 0) {
            this.put(this.byteAt(rep0));
            state = state < LITERAL_STATES ? 9 : 11;
            continue;
          }
        } else {
          let distance = rep1;
          if (this.bit(this.isRep1, state) === 1) {
            if (this.bit(this.isRep2, state) === 0) {
              distance = rep2;
            } else {
              distance = rep3;
              rep3 = rep2;
            }
            rep2 = rep1;
          }
          rep1 = rep0;
          rep0 = distance;
        }
        length = this.length(this.repLength, positionState);
        state = state < LITERAL_STATES ? 8 : 11;
      }
      this.copy(rep0, length);
    }
  }
}

/**
 * The input has a version (2 bytes), the size of the properties (2 bytes), the properties, and raw LZMA data.
 * As in Python, nothing is checked if there is no raw data. Data after the end marker is ignored.
 */
export function decompressZipLzma(input: Uint8Array, maxLength: number): LzmaResult {
  const propertySize = input.length > 4 ? input[2] | (input[3] << 8) : 0;
  if (input.length <= 4 + propertySize) return { data: new Uint8Array(0), finished: false };
  if (propertySize !== 5 || input[4] >= 9 * 5 * 5) throw new LZMAError("Invalid or unsupported options");
  const lc = input[4] % 9;
  const lp = Math.floor(input[4] / 9) % 5;
  const pb = Math.floor(input[4] / 45);
  if (lc + lp > 4) throw new LZMAError("Invalid or unsupported options");
  const declared = new DataView(input.buffer, input.byteOffset + 5, 4).getUint32(0, true);
  // liblzma uses a multiple of 16, and at least 4096.
  const dictionarySize = Math.ceil(Math.max(declared, 4096) / 16) * 16;
  return new LzmaDecoder(input.subarray(9), maxLength, lc, lp, pb, dictionarySize).run();
}
