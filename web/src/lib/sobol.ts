// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from SciPy 1.18.1, scipy/stats/_sobol.pyx and the Sobol class of scipy/stats/_qmc.py (BSD-3-Clause,
// https://github.com/scipy/scipy). The direction numbers are by S. Joe and F. Y. Kuo (BSD-3-Clause,
// https://web.maths.unsw.edu.au/~fkuo/sobol/). Licenses: THIRD_PARTY_NOTICES.md.

import { ValueError } from '../engine/errors.ts';
import { defaultRng } from './np_random.ts';

/** SciPy's default `bits`. Every integer below fits in 30 bits, so int32 arithmetic is exact. */
const BITS = 30;
const MAX_POINTS = 2 ** BITS;

/**
 * Polynomial and initial direction numbers of dimensions 2 to 30 (the most layers a recipe can have),
 * from scipy/stats/_sobol_direction_numbers.npz of the SciPy 1.18.1 source archive. The first dimension
 * needs none.
 */
export const DIRECTION_NUMBERS: readonly (readonly number[])[] = [
  [3, 1],
  [7, 1, 3],
  [11, 1, 3, 1],
  [13, 1, 1, 1],
  [19, 1, 1, 3, 3],
  [25, 1, 3, 5, 13],
  [37, 1, 1, 5, 5, 17],
  [41, 1, 1, 5, 5, 5],
  [47, 1, 1, 7, 11, 19],
  [55, 1, 1, 5, 1, 1],
  [59, 1, 1, 1, 3, 11],
  [61, 1, 3, 5, 5, 31],
  [67, 1, 3, 3, 9, 7, 49],
  [91, 1, 1, 1, 15, 21, 21],
  [97, 1, 3, 1, 13, 27, 49],
  [103, 1, 1, 1, 15, 7, 5],
  [109, 1, 3, 1, 15, 13, 25],
  [115, 1, 1, 5, 5, 19, 61],
  [131, 1, 3, 7, 11, 23, 15, 103],
  [137, 1, 3, 7, 13, 13, 15, 69],
  [143, 1, 1, 3, 13, 7, 35, 63],
  [145, 1, 3, 5, 9, 1, 25, 53],
  [157, 1, 3, 1, 13, 9, 35, 107],
  [167, 1, 3, 1, 5, 27, 61, 31],
  [171, 1, 1, 5, 11, 19, 41, 61],
  [185, 1, 3, 5, 3, 3, 13, 69],
  [191, 1, 1, 7, 13, 1, 19, 1],
  [193, 1, 3, 7, 5, 13, 19, 59],
  [203, 1, 1, 3, 9, 25, 29, 41],
];

/** _initialize_v: one row of BITS numbers per dimension. */
function directionMatrix(d: number): Int32Array {
  const v = new Int32Array(d * BITS).fill(1, 0, BITS);
  for (let dim = 1; dim < d; dim++) {
    const [poly, ...initial] = DIRECTION_NUMBERS[dim - 1];
    const degree = initial.length;
    const row = v.subarray(dim * BITS, (dim + 1) * BITS);
    row.set(initial);
    for (let j = degree; j < BITS; j++) {
      let value = row[j - degree];
      for (let k = 0; k < degree; k++) {
        if ((poly >> (degree - 1 - k)) & 1) value ^= row[j - k - 1] << (k + 1);
      }
      row[j] = value;
    }
  }
  for (let i = 0; i < v.length; i++) v[i] <<= BITS - 1 - (i % BITS);
  return v;
}

/** The position of the lowest 0 bit, from 0. */
const lowestZero = (x: number): number => 31 - Math.clz32(~x & (x + 1));

function parity(x: number): number {
  x ^= x >>> 16;
  x ^= x >>> 8;
  x ^= x >>> 4;
  return (0x6996 >>> (x & 15)) & 1;
}

/**
 * scipy.stats.qmc.Sobol(d, scramble=True, seed=seed). Points are row-major (n, d) float64 arrays and
 * do not depend on how they are divided into calls. The warning for a first random(n) where n is not a
 * power of two is not ported, because upstream never triggers it.
 */
export class Sobol {
  readonly d: number;
  /** SciPy's num_generated. */
  generated = 0;
  readonly #v: Int32Array;
  readonly #shift: Int32Array;
  /** The last point, or the first one before anything has been generated. */
  readonly #current: Int32Array;

  constructor(d: number, seed: number | bigint) {
    if (!Number.isInteger(d) || d < 1 || d > DIRECTION_NUMBERS.length + 1) {
      throw new Error('Sobol supports 1 to ' + (DIRECTION_NUMBERS.length + 1) + ' dimensions');
    }
    this.d = d;
    const rng = defaultRng(seed);
    const randomBits = (n: number) => rng.integers(new Uint8Array(n).fill(2));

    // Digital shift
    this.#shift = new Int32Array(d);
    const bits = randomBits(d * BITS);
    for (let i = 0; i < bits.length; i++) this.#shift[Math.floor(i / BITS)] |= bits[i] << (i % BITS);

    // Left linear matrix scramble with random lower triangular matrices whose diagonal is 1 (_cscramble).
    // The first column of a matrix is the highest bit. Entries above the diagonal are drawn but unused.
    this.#v = directionMatrix(d);
    const ltm = randomBits(d * BITS * BITS);
    for (let dim = 0; dim < d; dim++) {
      const rows = new Int32Array(BITS);
      for (let p = 0; p < BITS; p++) {
        rows[p] = 1 << (BITS - 1 - p);
        for (let k = 0; k < p; k++) rows[p] |= ltm[(dim * BITS + p) * BITS + k] << (BITS - 1 - k);
      }
      for (let j = dim * BITS; j < (dim + 1) * BITS; j++) {
        let scrambled = 0;
        for (let p = 0; p < BITS; p++) scrambled |= parity(rows[p] & this.#v[j]) << (BITS - 1 - p);
        this.#v[j] = scrambled;
      }
    }
    this.#current = this.#shift.slice();
  }

  /** random(n) */
  random(n: number): Float64Array {
    const total = this.generated + n;
    if (total > MAX_POINTS) {
      throw new ValueError(
        `At most 2**${BITS}=${MAX_POINTS} distinct points can be generated. ${this.generated} points have been ` +
          `previously generated, then: n=${this.generated}+${n}=${total}. Consider increasing \`bits\`.`,
      );
    }
    const { d } = this;
    const current = this.#current;
    const v = this.#v;
    const out = new Float64Array(n * d);
    let k = 0;
    for (let i = this.generated; i < total; i++) {
      const column = i > 0 ? lowestZero(i - 1) : -1;
      for (let dim = 0; dim < d; dim++) {
        if (column >= 0) current[dim] ^= v[dim * BITS + column];
        out[k++] = current[dim] / MAX_POINTS;
      }
    }
    this.generated = total;
    return out;
  }

  /** random_base2(m): 2**m points; the total must stay a power of two. */
  randomBase2(m: number): Float64Array {
    const n = 2 ** m;
    const total = this.generated + n;
    if (BigInt(total) & (BigInt(total) - 1n)) {
      throw new ValueError(
        `The balance properties of Sobol' points require n to be a power of 2. ${this.generated} points have been ` +
          `previously generated, then: n=${this.generated}+2**${m}=${total}. If you still want to do this, the ` +
          "function 'Sobol.random()' can be used.",
      );
    }
    return this.random(n);
  }

  /** fast_forward(n) for n > 0, without generating the points in between. Upstream does not use it. */
  fastForward(n: number): void {
    if (n <= 0) return;
    this.generated += n;
    const last = this.generated - 1;
    const gray = last ^ (last >>> 1);
    for (let dim = 0; dim < this.d; dim++) {
      let value = this.#shift[dim];
      for (let j = 0; j < BITS; j++) if ((gray >>> j) & 1) value ^= this.#v[dim * BITS + j];
      this.#current[dim] = value;
    }
  }
}
