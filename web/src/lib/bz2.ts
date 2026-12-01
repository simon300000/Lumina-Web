// SPDX-License-Identifier: AGPL-3.0-only AND bzip2-1.0.6
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
//
// The decoder is an altered TypeScript version of the one in libbzip2 1.0.8 (https://sourceware.org/bzip2/),
// copyright (C) 1996-2019 Julian R Seward. Its license is in web/licenses/bzip2.txt. It is not the original
// software. The limits on the output follow `BZ2Decompressor` in CPython 3.12.16.

/**
 * `bz2.BZ2Decompressor` as zipfile uses it. Only `maxLength` bytes are kept, but the rest is still decoded and
 * checked. Other libraries accept streams that Python rejects, and return more data for incomplete streams.
 */
import { OSError } from "../engine/errors.ts";

export interface Bzip2Result {
  /** At most `maxLength` bytes. */
  data: Uint8Array;
  /** False if the stream is incomplete. */
  finished: boolean;
}

const GROUP_SIZE = 50;
const MAX_SELECTORS = 18_002;
const MAX_CODE_LENGTH = 20;
const RUN_A = 0;
const RUN_B = 1;

/** zipfile asks for at most this many bytes at a time. */
const CALL_LIMIT = 2 ** 30;
const MIB = 2 ** 20;
/** Sizes of the output buffers that Python adds one after the other. The last size is used again. */
const BUFFER_SIZES = [
  MIB / 32, MIB / 16, MIB / 4, MIB, 4 * MIB, 8 * MIB, 16 * MIB, 16 * MIB, 32 * MIB, 32 * MIB, 32 * MIB, 32 * MIB,
  64 * MIB, 64 * MIB, 128 * MIB, 128 * MIB, 256 * MIB,
];

/** Distances between the bytes that are changed in randomised blocks (`BZ2_rNums`). */
const RANDOM_LENGTHS = [
  619, 720, 127, 481, 931, 816, 813, 233, 566, 247, 985, 724, 205, 454, 863, 491, 741, 242, 949, 214,
  733, 859, 335, 708, 621, 574, 73, 654, 730, 472, 419, 436, 278, 496, 867, 210, 399, 680, 480, 51,
  878, 465, 811, 169, 869, 675, 611, 697, 867, 561, 862, 687, 507, 283, 482, 129, 807, 591, 733, 623,
  150, 238, 59, 379, 684, 877, 625, 169, 643, 105, 170, 607, 520, 932, 727, 476, 693, 425, 174, 647,
  73, 122, 335, 530, 442, 853, 695, 249, 445, 515, 909, 545, 703, 919, 874, 474, 882, 500, 594, 612,
  641, 801, 220, 162, 819, 984, 589, 513, 495, 799, 161, 604, 958, 533, 221, 400, 386, 867, 600, 782,
  382, 596, 414, 171, 516, 375, 682, 485, 911, 276, 98, 553, 163, 354, 666, 933, 424, 341, 533, 870,
  227, 730, 475, 186, 263, 647, 537, 686, 600, 224, 469, 68, 770, 919, 190, 373, 294, 822, 808, 206,
  184, 943, 795, 384, 383, 461, 404, 758, 839, 887, 715, 67, 618, 276, 204, 918, 873, 777, 604, 560,
  951, 160, 578, 722, 79, 804, 96, 409, 713, 940, 652, 934, 970, 447, 318, 353, 859, 672, 112, 785,
  645, 863, 803, 350, 139, 93, 354, 99, 820, 908, 609, 772, 154, 274, 580, 184, 79, 626, 630, 742,
  653, 282, 762, 623, 680, 81, 927, 626, 789, 125, 411, 521, 938, 300, 821, 78, 343, 175, 128, 250,
  170, 774, 972, 275, 999, 639, 495, 78, 352, 126, 857, 956, 358, 619, 580, 124, 737, 594, 701, 612,
  669, 112, 134, 694, 363, 992, 809, 743, 168, 974, 944, 375, 748, 52, 600, 747, 642, 182, 862, 81,
  344, 805, 988, 739, 511, 655, 814, 334, 249, 515, 897, 955, 664, 981, 649, 113, 974, 459, 893, 228,
  433, 837, 553, 268, 926, 240, 102, 654, 459, 51, 686, 754, 806, 760, 493, 403, 415, 394, 687, 700,
  946, 670, 656, 610, 738, 392, 760, 799, 887, 653, 978, 321, 576, 617, 626, 502, 894, 679, 243, 440,
  680, 879, 194, 572, 640, 724, 926, 56, 204, 700, 707, 151, 457, 449, 797, 195, 791, 558, 945, 679,
  297, 59, 87, 824, 713, 663, 412, 693, 342, 606, 134, 108, 571, 364, 631, 212, 174, 643, 304, 329,
  343, 97, 430, 751, 497, 314, 983, 374, 822, 928, 140, 206, 73, 263, 980, 736, 876, 478, 430, 305,
  170, 514, 364, 692, 829, 82, 855, 953, 676, 246, 369, 970, 294, 750, 807, 827, 150, 790, 288, 923,
  804, 378, 215, 828, 592, 281, 565, 555, 710, 82, 896, 831, 547, 261, 524, 462, 293, 465, 502, 56,
  661, 821, 976, 991, 658, 869, 905, 758, 745, 193, 768, 550, 608, 933, 378, 286, 215, 979, 792, 961,
  61, 688, 793, 644, 986, 403, 106, 366, 905, 644, 372, 567, 466, 434, 645, 210, 389, 550, 919, 135,
  780, 773, 635, 389, 707, 100, 626, 958, 165, 504, 920, 176, 193, 713, 857, 265, 203, 50, 668, 108,
  645, 990, 626, 197, 510, 357, 358, 850, 858, 364, 936, 638,
];

/** Thrown when Python would return: the input ended, or enough data was read. */
const STOP = Symbol("stop");

function fail(): never {
  throw new OSError("Invalid data stream");
}

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  crcTable ??= Uint32Array.from({ length: 256 }, (_, index) => {
    let crc = index << 24;
    for (let bit = 0; bit < 8; bit++) crc = crc < 0 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
    return crc;
  });
  return crcTable;
}

class HuffmanTable {
  readonly minLength: number;
  /** For each code length, the largest code, and what to subtract from a code to get its index in `symbols`. */
  readonly limits = new Int32Array(MAX_CODE_LENGTH + 2);
  readonly bases = new Int32Array(MAX_CODE_LENGTH + 2);
  readonly symbols: Uint16Array;

  /** As in libbzip2, the codes can be incomplete or too many. */
  constructor(lengths: Uint8Array) {
    const counts = new Int32Array(MAX_CODE_LENGTH + 2);
    let minLength = MAX_CODE_LENGTH;
    let maxLength = 0;
    for (const length of lengths) {
      counts[length] += 1;
      minLength = Math.min(minLength, length);
      maxLength = Math.max(maxLength, length);
    }
    this.minLength = minLength;
    this.symbols = new Uint16Array(lengths.length);
    let index = 0;
    let next = 0;
    for (let length = minLength; length <= maxLength; length++) {
      this.bases[length] = next - index;
      for (let symbol = 0; symbol < lengths.length; symbol++) {
        if (lengths[symbol] === length) this.symbols[index++] = symbol;
      }
      next += counts[length];
      this.limits[length] = next - 1;
      next *= 2;
    }
  }
}

class Bzip2Decoder {
  /** Bytes of the input that were used. This must be exact, so a byte is only read when it is needed. */
  private position = 0;
  private bitBuffer = 0;
  private bitCount = 0;

  private output: Uint8Array;
  private total = 0;
  /** Where the current call and the last of its buffers start and end in the output. */
  private callStart = 0;
  private bufferCount = 1;
  private bufferEnd = BUFFER_SIZES[0];

  /** The lowest 8 bits are a byte of the block, and the others are the index of the next entry. */
  private entries = new Uint32Array(0);
  private blockCrc = 0;
  private readonly crcTable = getCrcTable();

  constructor(private readonly input: Uint8Array, private readonly maxLength: number) {
    // Do not trust the declared size.
    this.output = new Uint8Array(Math.min(maxLength, Math.max(1024, input.length * 4)));
  }

  run(): Bzip2Result {
    let finished = false;
    try {
      this.readStream();
      finished = true;
    } catch (error) {
      if (error !== STOP) throw error;
    }
    return { data: this.output.subarray(0, Math.min(this.total, this.maxLength)), finished };
  }

  /** At most 24 bits. */
  private readBits(count: number): number {
    while (this.bitCount < count) {
      if (this.position >= this.input.length) throw STOP;
      this.bitBuffer = (this.bitBuffer << 8) | this.input[this.position++];
      this.bitCount += 8;
    }
    this.bitCount -= count;
    return (this.bitBuffer >>> this.bitCount) & ((1 << count) - 1);
  }

  private readCrc(): number {
    const high = this.readBits(16);
    return ((high << 16) | this.readBits(16)) >>> 0;
  }

  private expect(...bytes: number[]): void {
    for (const byte of bytes) if (this.readBits(8) !== byte) fail();
  }

  private readStream(): void {
    this.expect(0x42, 0x5a, 0x68);
    const level = this.readBits(8) - 0x30;
    if (level < 1 || level > 9) fail();
    this.entries = new Uint32Array(level * 100_000);
    let streamCrc = 0;
    for (;;) {
      const first = this.readBits(8);
      if (first === 0x17) break;
      if (first !== 0x31) fail();
      this.expect(0x41, 0x59, 0x26, 0x53, 0x59);
      const expected = this.readCrc();
      this.blockCrc = 0xffffffff;
      this.readBlock();
      const crc = ~this.blockCrc >>> 0;
      if (crc !== expected) fail();
      streamCrc = (((streamCrc << 1) | (streamCrc >>> 31)) ^ crc) >>> 0;
    }
    this.expect(0x72, 0x45, 0x38, 0x50, 0x90);
    if (this.readCrc() !== streamCrc) fail();
  }

  private readBlock(): void {
    const { entries } = this;
    const randomised = this.readBits(1) === 1;
    const origin = this.readBits(24);
    if (origin > 10 + entries.length) fail();

    const used = this.readUsedBytes();
    const symbolCount = used.length + 2;
    const tableCount = this.readBits(3);
    if (tableCount < 2 || tableCount > 6) fail();
    const selectors = this.readSelectors(tableCount);
    const tables = Array.from({ length: tableCount }, () => new HuffmanTable(this.readCodeLengths(symbolCount)));

    let group = 0;
    let groupLeft = 0;
    let table = tables[0];
    const readSymbol = (): number => {
      if (groupLeft === 0) {
        if (group >= selectors.length) fail();
        table = tables[selectors[group++]];
        groupLeft = GROUP_SIZE;
      }
      groupLeft -= 1;
      let length = table.minLength;
      let code = this.readBits(length);
      while (code > table.limits[length]) {
        length += 1;
        code = (code << 1) | this.readBits(1);
        if (length > MAX_CODE_LENGTH) fail();
      }
      return table.symbols[code - table.bases[length]];
    };

    const endOfBlock = symbolCount - 1;
    const counts = new Uint32Array(256);
    let size = 0;
    let symbol = readSymbol();
    while (symbol !== endOfBlock) {
      if (symbol === RUN_A || symbol === RUN_B) {
        let run = 0;
        let weight = 1;
        do {
          if (weight >= 2 * 1024 * 1024) fail();
          run += (symbol + 1) * weight;
          weight *= 2;
          symbol = readSymbol();
        } while (symbol === RUN_A || symbol === RUN_B);
        if (size + run > entries.length) fail();
        entries.fill(used[0], size, size + run);
        counts[used[0]] += run;
        size += run;
      } else {
        if (size >= entries.length) fail();
        const byte = used[symbol - 1];
        used.copyWithin(1, 0, symbol - 1);
        used[0] = byte;
        entries[size++] = byte;
        counts[byte] += 1;
        symbol = readSymbol();
      }
    }
    if (origin >= size) fail();

    const next = new Uint32Array(256);
    for (let byte = 1; byte < 256; byte++) next[byte] = next[byte - 1] + counts[byte - 1];
    for (let index = 0; index < size; index++) entries[next[entries[index] & 0xff]++] |= index << 8;
    this.writeBlock(entries[origin] >>> 8, size, randomised);
  }

  private readUsedBytes(): Uint8Array {
    const groups = this.readBits(16);
    const used: number[] = [];
    for (let high = 0; high < 16; high++) {
      if (((groups >> (15 - high)) & 1) === 0) continue;
      const bits = this.readBits(16);
      for (let low = 0; low < 16; low++) if ((bits >> (15 - low)) & 1) used.push(high * 16 + low);
    }
    if (used.length === 0) fail();
    return Uint8Array.from(used);
  }

  private readSelectors(tableCount: number): Uint8Array {
    const count = this.readBits(15);
    if (count < 1) fail();
    const order = Array.from({ length: tableCount }, (_, table) => table);
    const selectors = new Uint8Array(Math.min(count, MAX_SELECTORS));
    for (let index = 0; index < count; index++) {
      let position = 0;
      while (this.readBits(1) === 1) {
        position += 1;
        if (position >= tableCount) fail();
      }
      // The others can never be used, but are still checked.
      if (index >= MAX_SELECTORS) continue;
      order.unshift(...order.splice(position, 1));
      selectors[index] = order[0];
    }
    return selectors;
  }

  private readCodeLengths(symbolCount: number): Uint8Array {
    const lengths = new Uint8Array(symbolCount);
    let length = this.readBits(5);
    for (let symbol = 0; symbol < symbolCount; symbol++) {
      for (;;) {
        if (length < 1 || length > MAX_CODE_LENGTH) fail();
        if (this.readBits(1) === 0) break;
        length += this.readBits(1) === 0 ? 1 : -1;
      }
      lengths[symbol] = length;
    }
    return lengths;
  }

  /** Follow the entries of a block and undo the first run-length coding: a count follows 4 equal bytes. */
  private writeBlock(start: number, size: number, randomised: boolean): void {
    const { entries } = this;
    let position = start;
    let randomIndex = 0;
    let randomLeft = 0;
    const readByte = (): number => {
      const entry = entries[position];
      position = entry >>> 8;
      if (!randomised) return entry & 0xff;
      if (randomLeft === 0) {
        randomLeft = RANDOM_LENGTHS[randomIndex];
        randomIndex = (randomIndex + 1) % RANDOM_LENGTHS.length;
      }
      randomLeft -= 1;
      return (entry & 0xff) ^ (randomLeft === 1 ? 1 : 0);
    };

    let previous = -1;
    let run = 0;
    for (let index = 0; index < size; index++) {
      const byte = readByte();
      if (run === 4) {
        this.write(previous, byte);
        previous = -1;
        run = 0;
      } else {
        run = byte === previous ? run + 1 : 1;
        previous = byte;
        this.write(byte, 1);
      }
    }
    if (run === 4) {
      // The last count is missing. libbzip2 uses the next entry before it reports the error. Before that, it
      // returns to Python if a randomised block has filled the buffer.
      this.write(previous, readByte());
      if (randomised && this.total === this.bufferEnd) this.nextBuffer();
      fail();
    }
  }

  private write(byte: number, count: number): void {
    for (let index = 0; index < count; index++) {
      if (this.total === this.bufferEnd) this.nextBuffer();
      if (this.total < this.maxLength) {
        if (this.total >= this.output.length) this.grow();
        this.output[this.total] = byte;
      }
      this.total += 1;
      this.blockCrc = (this.blockCrc << 8) ^ this.crcTable[(this.blockCrc >>> 24) ^ byte];
    }
  }

  private grow(): void {
    const larger = new Uint8Array(Math.min(this.maxLength, this.output.length * 2));
    larger.set(this.output);
    this.output = larger;
  }

  /**
   * Python's output buffer is full. If all input was used, Python returns without the rest of the block, and
   * zipfile then treats this as the end of the data.
   */
  private nextBuffer(): void {
    if (this.position >= this.input.length) throw STOP;
    if (this.total === this.callStart + CALL_LIMIT) {
      // zipfile only calls again if it needs more data.
      if (this.total >= this.maxLength) throw STOP;
      this.callStart = this.total;
      this.bufferCount = 0;
    }
    const size = BUFFER_SIZES[Math.min(this.bufferCount, BUFFER_SIZES.length - 1)];
    this.bufferCount += 1;
    this.bufferEnd = Math.min(this.total + size, this.callStart + CALL_LIMIT);
  }
}

/** Data after the end of the stream is ignored. This includes other streams. */
export function decompressBzip2(input: Uint8Array, maxLength: number): Bzip2Result {
  return new Bzip2Decoder(input, maxLength).run();
}
