// SPDX-License-Identifier: AGPL-3.0-only
import { inflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import { createDeflate } from "../src/lib/deflate";

/** The same numbers in each run. */
function randomNumbers(seed: number): () => number {
  let state = seed;
  return () => (state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff;
}

it.each([1, 6] as const)("level %i: zlib reads the result", (level) => {
  const random = randomNumbers(level);
  for (const size of [0, 1, 2, 3, 24, 48, 300, 3000, 8192, 33_000, 65_536, 98_304, 98_305, 140_000, 400_000, 2_500_000]) {
    for (const share of [0, 0.02, 0.1, 0.5, 1]) {
      for (let run = 0; run < (size > 1_000_000 ? 1 : size > 10_000 ? 4 : 100); run++) {
        // Mostly zeros, or numbers that cannot be compressed.
        const values = share === 1 ? 256 : 3;
        const data = Uint8Array.from({ length: size }, () => (random() < share ? 1 + Math.floor(random() * values) : 0));
        const chunks: Uint8Array[] = [];
        const deflate = createDeflate(level, (chunk) => chunks.push(chunk));
        // Parts of all sizes, as from a decompressor.
        for (let start = 0; start < size;) {
          const end = start + 1 + Math.floor(random() ** 3 * size);
          deflate.push(data.subarray(start, end));
          start = end;
        }
        deflate.push(new Uint8Array(0), true);
        expect(inflateRawSync(Buffer.concat(chunks)).equals(data)).toBe(true);
      }
    }
  }
}, 60_000);
