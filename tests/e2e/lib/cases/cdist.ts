// SPDX-License-Identifier: AGPL-3.0-only
import { cdist } from "../../../../web/src/lib/cdist.ts";
import { argpartitionRows } from "../../../../web/src/lib/np_sort.ts";
import { attempt, caller } from "../attempt.ts";

export const calls = caller({ cdist });

/** _top_k_candidate_block() of material_cache.py, as in web/test/lib/cdist.test.ts. */
export const topk = (items: [targets: Float64Array, candidates: Float64Array, rows: number, columns: number, k: number][]) =>
  items.map(([targets, candidates, rows, columns, k]) =>
    attempt(() => {
      const distances = cdist(targets, candidates);
      const size = Math.min(k, columns);
      const indices =
        k >= columns
          ? Int32Array.from({ length: rows * columns }, (_, i) => i % columns)
          : argpartitionRows(distances, rows, columns, k);
      const selected = Float64Array.from(indices, (column, i) => distances[Math.floor(i / size) * columns + column]);
      return { indices, selected };
    }));
