// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/** `mapbox_earcut.triangulate_float64` (mapbox-earcut 2.1.0, earcut.hpp 3.2.3). */

import createEarcut from "../../../build/wasm/earcut/earcut.mjs";
import { PyError } from "../lib/types.ts";

interface EarcutModule {
  HEAPU32: Uint32Array;
  HEAPF64: Float64Array;
  _malloc(bytes: number): number;
  _free(pointer: number): void;
  _le_triangulate_float64(vertices: number, ringEnds: number, ringCount: number, count: number): number;
}

let instance: EarcutModule | undefined;
let loading: Promise<void> | undefined;

/** Loads the module. Later calls return the same promise. */
export function initEarcut(
  options: { locateFile?: (path: string, prefix: string) => string; wasmBinary?: ArrayBuffer | Uint8Array } = {},
): Promise<void> {
  loading ??= (createEarcut(options) as Promise<EarcutModule>).then(
    (module) => {
      instance = module;
    },
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  );
  return loading;
}

/** `vertices` is interleaved x, y. `ringEnds` holds the end vertex of each ring. */
export function triangulateFloat64(vertices: Float64Array, ringEnds: ArrayLike<number>): Uint32Array {
  const m = instance;
  if (!m) throw new Error("earcut is not loaded: await initEarcut() first");
  const vertexCount = vertices.length / 2;
  const ringCount = ringEnds.length;
  if (ringCount > 0) {
    if (ringEnds[ringCount - 1] !== vertexCount) {
      throw new PyError("ValueError", "The last value of ring_end_indices must be equal to the number of vertices!");
    }
  } else if (vertexCount > 0) {
    throw new PyError(
      "ValueError",
      "ring_end_indices is empty, but vertices is not! This seems like it might not be intentional.",
    );
  }
  for (let ring = 0; ring < ringCount; ring += 1) {
    if (ringEnds[ring]! <= (ring === 0 ? 0 : ringEnds[ring - 1]!)) {
      throw new PyError("ValueError", "ring_end_indices must be in strictly increasing order!");
    }
    if (ringEnds[ring]! > vertexCount) {
      throw new PyError("ValueError", "ring_end_indices cannot contain values larger than the number of vertices!");
    }
  }

  const block = m._malloc(vertices.length * 8 + ringCount * 4 + 4) >>> 0;
  if (block === 0) throw new PyError("MemoryError", "Could not allocate memory");
  try {
    const ends = block + vertices.length * 8;
    const count = ends + ringCount * 4;
    m.HEAPF64.set(vertices, block / 8);
    m.HEAPU32.set(ringEnds, ends / 4);
    const result = m._le_triangulate_float64(block, ends, ringCount, count) >>> 0;
    if (result === 0) throw new PyError("MemoryError", "Could not allocate memory");
    try {
      return m.HEAPU32.slice(result / 4, result / 4 + m.HEAPU32[count / 4]!);
    } finally {
      m._free(result);
    }
  } finally {
    m._free(block);
  }
}
