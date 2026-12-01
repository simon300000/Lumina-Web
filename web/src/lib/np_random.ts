// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause AND MIT
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// The parts of numpy.random that Lumina uses. Results match NumPy 2.5.5 bit for bit.
//
// Ported from NumPy 2.5.5 (https://github.com/numpy/numpy), numpy/random/: bit_generator.pyx
// (SeedSequence), src/pcg64, src/mt19937, src/distributions/distributions.c, mtrand.pyx and
// _common.pyx. Licenses and copyright notices: THIRD_PARTY_NOTICES.md, "NumPy licenses".
//
// A None seed is not supported: the original never uses one here.

import { ValueError } from "../engine/errors.ts";
import { searchsorted } from "./np_sort.ts";

/** The high 32 bits of the product of two unsigned 32-bit integers. */
function mulHigh(a: number, b: number): number {
  const low = a * (b & 0xffff);
  const high = a * (b >>> 16);
  return Math.floor((high + Math.floor(low / 65536)) / 65536);
}

/** A non-negative integer as 32-bit words, lowest first; 0 has one word. */
export function toUint32Words(n: bigint): Uint32Array {
  const hex = n.toString(16);
  const words = new Uint32Array(Math.ceil(hex.length / 8));
  for (let i = 0; i < words.length; i++) {
    const end = hex.length - 8 * i;
    words[i] = parseInt(hex.slice(Math.max(0, end - 8), end), 16);
  }
  return words;
}

// ------------------------------------------------------------------ PCG64

/** SeedSequence(seed).generate_state(8, uint32). */
function seedSequenceState(seed: bigint): Uint32Array {
  if (seed < 0n) throw new ValueError("expected non-negative integer");
  const entropy = toUint32Words(seed);
  let hash = 0x43b0d7e5;
  const hashmix = (value: number) => {
    value ^= hash;
    hash = Math.imul(hash, 0x931e8875);
    value = Math.imul(value, hash);
    return value ^ (value >>> 16);
  };
  const mix = (x: number, y: number) => {
    const result = Math.imul(0xca01f9dd, x) - Math.imul(0x4973f715, y);
    return result ^ (result >>> 16);
  };
  const pool = new Uint32Array(4);
  for (let i = 0; i < 4; i++) pool[i] = hashmix(i < entropy.length ? entropy[i] : 0);
  for (let src = 0; src < 4; src++) {
    for (let dst = 0; dst < 4; dst++) if (src !== dst) pool[dst] = mix(pool[dst], hashmix(pool[src]));
  }
  for (let src = 4; src < entropy.length; src++) {
    for (let dst = 0; dst < 4; dst++) pool[dst] = mix(pool[dst], hashmix(entropy[src]));
  }
  hash = 0x8b51f9dd;
  const state = new Uint32Array(8);
  for (let i = 0; i < 8; i++) {
    let value = pool[i % 4] ^ hash;
    hash = Math.imul(hash, 0x58f38ded);
    value = Math.imul(value, hash);
    state[i] = value ^ (value >>> 16);
  }
  return state;
}

/** 0x2360ed051fc65da44385df649fccf645 as 16-bit limbs, lowest first. */
const PCG_MULTIPLIER = Float64Array.of(0xf645, 0x9fcc, 0xdf64, 0x4385, 0x5da4, 0x1fc6, 0xed05, 0x2360);

/** numpy.random.Generator(PCG64(seed)), as made by default_rng(). */
export class Generator {
  // 128-bit numbers as eight 16-bit limbs, lowest first.
  readonly #state = new Float64Array(8);
  readonly #increment = new Float64Array(8);
  readonly #next = new Float64Array(8);
  // The last 64-bit output.
  #high = 0;
  #low = 0;
  // The unused half of a 64-bit output. Only 32-bit draws use it.
  #buffered: number | undefined;

  constructor(seed: number | bigint) {
    const words = seedSequenceState(BigInt(seed));
    // Four little-endian uint64: state high, state low, increment high, increment low.
    const big = (i: number) => (BigInt(words[2 * i + 1]) << 32n) | BigInt(words[2 * i]);
    const mask = (1n << 128n) - 1n;
    const setLimbs = (out: Float64Array, value: bigint) => {
      for (let i = 0; i < 8; i++) out[i] = Number((value >> BigInt(16 * i)) & 0xffffn);
    };
    const start = (big(0) << 64n) | big(1);
    const increment = ((((big(2) << 64n) | big(3)) << 1n) | 1n) & mask;
    setLimbs(this.#increment, increment);
    // The first step from state 0 gives the increment.
    setLimbs(this.#state, (increment + start) & mask);
    this.#step();
  }

  /** state = state * multiplier + increment */
  #step(): void {
    const state = this.#state;
    const next = this.#next;
    let carry = 0;
    for (let k = 0; k < 8; k++) {
      carry += this.#increment[k];
      for (let i = 0; i <= k; i++) carry += state[i] * PCG_MULTIPLIER[k - i];
      const rest = Math.floor(carry / 65536);
      next[k] = carry - rest * 65536;
      carry = rest;
    }
    state.set(next);
  }

  #next64(): void {
    this.#step();
    const s = this.#state;
    let high = ((s[7] * 65536 + s[6]) ^ (s[3] * 65536 + s[2])) >>> 0;
    let low = ((s[5] * 65536 + s[4]) ^ (s[1] * 65536 + s[0])) >>> 0;
    const rotate = s[7] >>> 10;
    if (rotate & 32) [high, low] = [low, high];
    const r = rotate & 31;
    this.#high = r ? ((high >>> r) | (low << (32 - r))) >>> 0 : high;
    this.#low = r ? ((low >>> r) | (high << (32 - r))) >>> 0 : low;
  }

  #next32(): number {
    if (this.#buffered !== undefined) {
      const value = this.#buffered;
      this.#buffered = undefined;
      return value;
    }
    this.#next64();
    this.#buffered = this.#high;
    return this.#low;
  }

  /** random(n, dtype=float64). For a (rows, cols) result, use rows * cols; the order is the same. */
  random(n: number): Float64Array {
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.#next64();
      out[i] = (this.#high * 0x200000 + (this.#low >>> 11)) / 9007199254740992;
    }
    return out;
  }

  /** integers(0, widths, dtype=int64) for safe integers: one value below each width. */
  integers(widths: ArrayLike<number>): Float64Array {
    const n = widths.length;
    for (let i = 0; i < n; i++) if (widths[i] <= 0) throw new ValueError("high <= 0");
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const width = widths[i];
      if (width === 1) continue; // uses no random numbers
      out[i] = width < 0x100000000 ? this.#below32(width)
        : width === 0x100000000 ? this.#next32() : this.#below64(BigInt(width));
    }
    return out;
  }

  /** buffered_bounded_lemire_uint32 */
  #below32(width: number): number {
    let x = this.#next32();
    let leftover = Math.imul(x, width) >>> 0;
    if (leftover < width) {
      const threshold = (0x100000000 - width) % width;
      while (leftover < threshold) {
        x = this.#next32();
        leftover = Math.imul(x, width) >>> 0;
      }
    }
    return mulHigh(x, width);
  }

  /** bounded_lemire_uint64 */
  #below64(width: bigint): number {
    const draw = () => {
      this.#next64();
      return ((BigInt(this.#high) << 32n) | BigInt(this.#low)) * width;
    };
    let product = draw();
    if (BigInt.asUintN(64, product) < width) {
      const threshold = ((1n << 64n) - width) % width;
      while (BigInt.asUintN(64, product) < threshold) product = draw();
    }
    return Number(product >> 64n);
  }
}

/** numpy.random.default_rng(seed). */
export function defaultRng(seed: number | bigint): Generator {
  return new Generator(seed);
}

// ------------------------------------------------------------------ MT19937

/** The Mersenne Twister, used by RandomState and by Python's random module. */
export class MT19937 {
  readonly #key = new Uint32Array(624);
  #position = 624;

  /** mt19937_seed, NumPy's legacy seeding. */
  seed(seed: number): void {
    const key = this.#key;
    key[0] = seed;
    for (let i = 1; i < 624; i++) key[i] = Math.imul(1812433253, key[i - 1] ^ (key[i - 1] >>> 30)) + i;
    this.#position = 624;
  }

  /** mt19937_init_by_array */
  seedByArray(words: Uint32Array): void {
    const key = this.#key;
    this.seed(19650218);
    let i = 1;
    let j = 0;
    for (let k = Math.max(624, words.length); k > 0; k--) {
      key[i] = (key[i] ^ Math.imul(key[i - 1] ^ (key[i - 1] >>> 30), 1664525)) + words[j] + j;
      if (++i >= 624) {
        key[0] = key[623];
        i = 1;
      }
      if (++j >= words.length) j = 0;
    }
    for (let k = 623; k > 0; k--) {
      key[i] = (key[i] ^ Math.imul(key[i - 1] ^ (key[i - 1] >>> 30), 1566083941)) - i;
      if (++i >= 624) {
        key[0] = key[623];
        i = 1;
      }
    }
    key[0] = 0x80000000;
  }

  #generate(): void {
    const key = this.#key;
    for (let i = 0; i < 624; i++) {
      const y = (key[i] & 0x80000000) | (key[(i + 1) % 624] & 0x7fffffff);
      key[i] = key[(i + 397) % 624] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
    }
    this.#position = 0;
  }

  next32(): number {
    if (this.#position === 624) this.#generate();
    let y = this.#key[this.#position++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    return (y ^ (y >>> 18)) >>> 0;
  }

  nextDouble(): number {
    const a = this.next32() >>> 5;
    const b = this.next32() >>> 6;
    return (a * 67108864 + b) / 9007199254740992;
  }
}

/** numpy.random.RandomState(seed) for an integer seed. */
export class RandomState {
  readonly #mt = new MT19937();

  constructor(seed: number) {
    if (seed < 0 || seed > 0xffffffff) throw new ValueError("Seed must be between 0 and 2**32 - 1");
    this.#mt.seed(seed);
  }

  /** choice(n) or choice(n, p=p): one value. `p` is float64. */
  choice(n: number, p?: Float64Array): number {
    if (n <= 0) throw new ValueError("a must be greater than 0 unless no samples are taken");
    return p === undefined ? this.#below(n) : this.#weighted(n, p);
  }

  /** randint(0, n) for a safe integer n: masked rejection. */
  #below(n: number): number {
    const max = n - 1;
    if (max === 0) return 0; // uses no random numbers
    // Draws are whole 32-bit words: the high word first if max needs more than 32 bits.
    const maxHigh = Math.floor(max / 0x100000000);
    const mask = (x: number) => (x === 0 ? 0 : 0xffffffff >>> Math.clz32(x));
    if (maxHigh === 0) {
      const lowMask = mask(max);
      for (;;) {
        const value = (this.#mt.next32() & lowMask) >>> 0;
        if (value <= max) return value;
      }
    }
    const highMask = mask(maxHigh);
    for (;;) {
      const high = (this.#mt.next32() & highMask) >>> 0;
      const value = high * 0x100000000 + this.#mt.next32();
      if (value <= max) return value;
    }
  }

  #weighted(n: number, p: Float64Array): number {
    if (p.length !== n) throw new ValueError("'a' and 'p' must have same size");
    // kahan_sum
    let sum = p[0];
    let c = 0;
    for (let i = 1; i < n; i++) {
      const y = p[i] - c;
      const t = sum + y;
      c = t - sum - y;
      sum = t;
    }
    if (Number.isNaN(sum)) throw new ValueError("probabilities contain NaN");
    if (p.some((x) => x < 0)) throw new ValueError("probabilities are not non-negative");
    if (Math.abs(sum - 1) > 2 ** -26) throw new ValueError("probabilities do not sum to 1");
    const cdf = new Float64Array(n);
    let total = 0;
    for (let i = 0; i < n; i++) cdf[i] = total += p[i];
    for (let i = 0; i < n; i++) cdf[i] /= total;
    return searchsorted(cdf, Float64Array.of(this.#mt.nextDouble()), "right")[0];
  }
}
