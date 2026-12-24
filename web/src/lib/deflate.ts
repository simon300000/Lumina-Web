// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

import { Deflate } from "fflate";

/** The size of fflate's buffer. */
const BUFFER_BYTES = 98304;

/**
 * A streaming `Deflate` of fflate 0.8.2 with correct output.
 *
 * fflate puts 32 KiB of zeros before the data and can refer to them as if they were part of it. Then other programs
 * cannot read the result ("invalid distance too far back"). This happens to data with zeros at its start, such as
 * masks. Here the data starts at the beginning of the buffer, as in `deflateSync`. The first call must then fill the
 * whole buffer or be the last one, because later calls rely on at least 32 KiB of earlier data in it.
 * The fields are private, so `test/deflate.test.ts` checks the result with zlib. Look at this again when fflate
 * changes.
 */
export function createDeflate(
  level: 1 | 6, ondata: (chunk: Uint8Array, final: boolean) => void,
): { push(chunk: Uint8Array, final?: boolean): void } {
  const deflate = new Deflate({ level }, ondata);
  let start: Uint8Array | null = new Uint8Array(0);
  return {
    push(chunk, final = false) {
      if (start === null) {
        deflate.push(chunk, final);
        return;
      }
      const joined = new Uint8Array(start.length + chunk.length);
      joined.set(start);
      joined.set(chunk, start.length);
      start = joined;
      if (!final && start.length <= BUFFER_BYTES) return;
      // Without any data the zeros must stay, because a size of 0 means the whole buffer there.
      if (start.length > 0) {
        const { s: state } = deflate as unknown as { s: { i: number; w: number; z: number } };
        state.i = state.w = state.z = 0;
      }
      deflate.push(start, final);
      start = null;
    },
  };
}
