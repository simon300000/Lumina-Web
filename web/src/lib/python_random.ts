// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// The part of Python's random.Random that Lumina uses. Results match CPython 3.12 bit for bit.

import { MT19937, toUint32Words } from "./np_random.ts";

/** random.Random(seed) for an integer seed. A None seed is not supported: the original never uses one here. */
export class Random {
  readonly #mt = new MT19937();

  constructor(seed: number | bigint) {
    const value = BigInt(seed);
    // Python ignores the sign.
    this.#mt.seedByArray(toUint32Words(value < 0n ? -value : value));
  }

  uniform(a: number, b: number): number {
    return a + (b - a) * this.#mt.nextDouble();
  }
}
