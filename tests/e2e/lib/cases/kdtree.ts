// SPDX-License-Identifier: AGPL-3.0-only
import { CKDTree, KDTree } from "../../../../web/src/lib/kdtree.ts";
import { attempt } from "../attempt.ts";

type Values = Float64Array | Float32Array | Uint8Array;
const make = (kind: string, points: ArrayLike<number>) => (kind === "KDTree" ? new KDTree(points) : new CKDTree(points));

/** The tree, every query() and the first 20 query_ball_point() calls for each radius. */
export const tree = (kind: string, points: Values, queries: Values, ks: number[], radii: number[]) => [
  attempt(() => {
    const t = make(kind, points);
    const { n, indices, splitDim, split, start, end } = t;
    return {
      n, indices, splitDim, split, start, end,
      queries: ks.map((k) => t.query(queries, k)),
      balls: radii.map((r) => {
        const rows = Array.from({ length: Math.min(20, queries.length / 3) }, (_, i) =>
          t.queryBallPoint([queries[3 * i], queries[3 * i + 1], queries[3 * i + 2]], r));
        return { counts: Int32Array.from(rows, (row) => row.length), indices: Int32Array.from(rows.flat()) };
      }),
    };
  }),
];

/** Each item is [points, operation, argument, number]; returns the result of one operation of a new KDTree. */
export const single = (items: [points: Values | number[], operation: "build" | "query" | "ball", x: Values | number[], value: number][]) =>
  items.map(([points, operation, x, value]) =>
    attempt(() => {
      const t = new KDTree(points);
      if (operation === "query") return t.query(x, value);
      return operation === "ball" ? t.queryBallPoint(x, value) : t.n;
    }));
