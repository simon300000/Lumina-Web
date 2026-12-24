// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause AND (Apache-2.0 WITH LLVM-exception)
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from SciPy 1.18.1, scipy/spatial/ckdtree/src/{build,query,query_ball_point,query_pairs}.cxx, distance.h and
// rectangle.h (BSD-3-Clause, https://github.com/scipy/scipy), and from nth_element, sort3, selection sort
// and partition of LLVM libc++ (Apache-2.0 WITH LLVM-exception, https://github.com/llvm/llvm-project),
// which decide the order of the points in a tree and therefore which of several equally near points is
// returned. The reference wheel (macOS arm64) was built with libc++ 17.0.6.
//
// Only what upstream uses: three dimensions, p=2, eps=0, no distance_upper_bound, no boxsize,
// balanced and compact trees. Results do not depend on how queries are divided into calls.

import { ValueError } from '../engine/errors.ts';
import { fma } from './fma.ts';

const DIMS = 3;
/** Plain and fused squared distances differ by less than this factor (at most 6 rounding errors). */
const REJECT = 1 + 2 ** -49;

/** The wheel's squared length: d*d is fused with the addition. */
const fusedSquare = (x: number, y: number, z: number): number => fma(z, z, fma(y, y, x * x));

/** Checks for finite values; returns whether all squared distances between such values are exact. */
function checkFinite(values: ArrayLike<number>, message: string): boolean {
  let exact = true;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v - v !== 0) throw new ValueError(message);
    if (exact && (v !== Math.trunc(v) || v > 0x1000000 || v < -0x1000000)) exact = false;
  }
  return exact;
}

export interface KDTreeResult {
  /** Row-major (points, k); Infinity where there are fewer than k points. */
  distances: Float64Array;
  /** Row-major (points, k); n where there are fewer than k points. */
  indices: Int32Array;
}

/** scipy.spatial.KDTree (leafsize 10) of row-major (n, 3) points. */
export class KDTree {
  readonly n: number;
  /** tree.indices: the points in leaf order. */
  readonly indices: Int32Array;
  /** One entry per node. The first child of node i is i + 1, the second is greater[i]; leaves have splitDim -1. */
  readonly splitDim: Int32Array;
  readonly split: Float64Array;
  readonly start: Int32Array;
  readonly end: Int32Array;
  readonly greater: Int32Array;
  readonly #mins = new Float64Array(DIMS);
  readonly #maxes = new Float64Array(DIMS);
  /** The points in leaf order. */
  readonly #points: Float64Array;
  /** All coordinates are small integers. */
  readonly #exact: boolean;

  constructor(data: ArrayLike<number>, leafsize = 10) {
    if (data.length % DIMS) throw new Error('KDTree data must have three values per point');
    this.#exact = checkFinite(data, 'data must be finite, check for nan or inf values');
    const n = (this.n = data.length / DIMS);
    const indices = (this.indices = new Int32Array(n));
    for (let i = 0; i < n; i++) indices[i] = i;
    for (let d = 0; n > 0 && d < DIMS; d++) {
      let min = data[d];
      let max = min;
      for (let i = d + DIMS; i < data.length; i += DIMS) {
        if (data[i] < min) min = data[i];
        if (data[i] > max) max = data[i];
      }
      this.#mins[d] = min;
      this.#maxes[d] = max;
    }
    const nodes = buildNodes(data, indices, leafsize);
    this.splitDim = Int32Array.from(nodes.splitDim);
    this.split = Float64Array.from(nodes.split);
    this.start = Int32Array.from(nodes.start);
    this.end = Int32Array.from(nodes.end);
    this.greater = Int32Array.from(nodes.greater);
    const points = (this.#points = new Float64Array(n * DIMS));
    for (let i = 0, p = 0; i < n; i++) {
      const q = indices[i] * DIMS;
      points[p++] = data[q];
      points[p++] = data[q + 1];
      points[p++] = data[q + 2];
    }
  }

  /**
   * query(x, k) for row-major (points, 3) queries. SciPy drops the last axis of the results when k is 1;
   * the flat arrays returned here are the same either way.
   */
  query(x: ArrayLike<number>, k = 1): KDTreeResult {
    if (x.length % DIMS) throw new Error('KDTree queries must have three values per point');
    const exact = checkFinite(x, "'x' must be finite, check for nan or inf values") && this.#exact;
    if (k < 1) throw new ValueError('zero-size array to reduction operation maximum which has no identity');
    const count = x.length / DIMS;
    const distances = new Float64Array(count * k);
    const result = new Int32Array(count * k);
    const { n, indices, splitDim, split, start, end, greater } = this;
    const points = this.#points;
    const [min0, min1, min2] = this.#mins;
    const [max0, max1, max2] = this.#maxes;

    // nodeinfo: node, min_distance and side_distances. Each inner node visited adds one.
    const size = splitDim.length + 1;
    const infoNode = new Int32Array(size);
    const infoMin = new Float64Array(size);
    const infoSide = new Float64Array(size * DIMS);
    // Queue of nodes, nearest first
    const queuePriority = new Float64Array(size);
    const queueInfo = new Int32Array(size);
    // Neighbors found so far, farthest first (priorities are negative squared distances)
    const bestPriority = new Float64Array(k);
    const bestIndex = new Int32Array(k);

    for (let row = 0; row < count; row++) {
      const x0 = x[row * DIMS];
      const x1 = x[row * DIMS + 1];
      const x2 = x[row * DIMS + 2];
      let queued = 0;
      let found = 0;
      let used = 1;
      let info = 0;
      let bound = Infinity;
      let rejectBound = Infinity;

      infoNode[0] = 0;
      const s0 = sideDistance(x0, min0, max0);
      const s1 = sideDistance(x1, min1, max1);
      const s2 = sideDistance(x2, min2, max2);
      infoSide[0] = s0 * s0;
      infoSide[1] = s1 * s1;
      infoSide[2] = s2 * s2;
      infoMin[0] = infoSide[0] + infoSide[1] + infoSide[2];

      for (;;) {
        const node = infoNode[info];
        const dim = splitDim[node];
        if (dim === -1) {
          const stop = end[node];
          for (let i = start[node]; i < stop; i++) {
            const d0 = points[i * DIMS] - x0;
            const d1 = points[i * DIMS + 1] - x1;
            const d2 = points[i * DIMS + 2] - x2;
            let d = d0 * d0 + d1 * d1 + d2 * d2;
            if (d > rejectBound) continue;
            if (!exact) d = fusedSquare(d0, d1, d2);
            if (d < bound) {
              if (k === 1) {
                bestPriority[0] = -d;
                bestIndex[0] = indices[i];
                found = 1;
                bound = d;
              } else {
                if (found === k) found = heapRemove(bestPriority, bestIndex, found);
                found = heapPush(bestPriority, bestIndex, found, -d, indices[i]);
                if (found === k) bound = -bestPriority[0];
              }
              rejectBound = bound * REJECT;
            }
          }
          if (queued === 0) break;
          info = queueInfo[0];
          queued = heapRemove(queuePriority, queueInfo, queued);
        } else {
          const min = infoMin[info];
          if (min > bound) break;
          const far = used++;
          const from = info * DIMS;
          const to = far * DIMS;
          infoSide[to] = infoSide[from];
          infoSide[to + 1] = infoSide[from + 1];
          infoSide[to + 2] = infoSide[from + 2];
          const value = dim === 0 ? x0 : dim === 1 ? x1 : x2;
          let side: number;
          if (value < split[node]) {
            infoNode[info] = node + 1;
            infoNode[far] = greater[node];
            side = split[node] - value;
          } else {
            infoNode[info] = greater[node];
            infoNode[far] = node + 1;
            side = value - split[node];
          }
          side *= side;
          infoMin[far] = min + (side - infoSide[to + dim]);
          infoSide[to + dim] = side;
          // Continue with the nearer one and queue the other
          let other = far;
          if (min > infoMin[far]) {
            other = info;
            info = far;
          }
          if (infoMin[other] <= bound) queued = heapPush(queuePriority, queueInfo, queued, infoMin[other], other);
        }
      }

      const out = row * k;
      for (let i = found; i < k; i++) {
        result[out + i] = n;
        distances[out + i] = Infinity;
      }
      while (found > 0) {
        result[out + found - 1] = bestIndex[0];
        distances[out + found - 1] = Math.sqrt(-bestPriority[0]);
        found = heapRemove(bestPriority, bestIndex, found);
      }
    }
    return { distances, indices: result };
  }

  /** query_ball_point(x, r) for one point. As in SciPy, the result is in tree order, not sorted. */
  queryBallPoint(x: ArrayLike<number>, r: number): number[] {
    if (x.length !== DIMS) throw new Error('queryBallPoint needs one point');
    checkFinite(x, "'x' must be finite, check for nan or inf values");
    const { indices, splitDim, split, start, end, greater } = this;
    const points = this.#points;
    const mins = this.#mins.slice();
    const maxes = this.#maxes.slice();
    const bound = r * r;
    const result: number[] = [];

    const square = (v: number) => v * v;
    const minAlong = (d: number) => square(Math.max(0, x[d] - maxes[d], mins[d] - x[d]));
    const maxAlong = (d: number) => square(Math.max(x[d] - mins[d], maxes[d] - x[d]));
    const minTotal = () => minAlong(0) + minAlong(1) + minAlong(2);
    const maxTotal = () => maxAlong(0) + maxAlong(1) + maxAlong(2);
    // SciPy recomputes the totals when a value falls below this limit, and adjusts them otherwise.
    const limit = maxTotal();

    const visit = (node: number, min: number, max: number): void => {
      if (min > bound) return;
      const dim = splitDim[node];
      if (max < bound) {
        // Every point below this node; its leaves are adjacent
        for (let i = start[node]; i < end[node]; i++) result.push(indices[i]);
      } else if (dim === -1) {
        for (let i = start[node]; i < end[node]; i++) {
          const p = i * DIMS;
          if (fusedSquare(points[p] - x[0], points[p + 1] - x[1], points[p + 2] - x[2]) <= bound) result.push(indices[i]);
        }
      } else {
        for (const [bounds, child] of [[maxes, node + 1], [mins, greater[node]]] as const) {
          const saved = bounds[dim];
          const min1 = minAlong(dim);
          const max1 = maxAlong(dim);
          bounds[dim] = split[node];
          const min2 = minAlong(dim);
          const max2 = maxAlong(dim);
          const recompute =
            min < limit || max < limit || (min1 !== 0 && min1 < limit) || max1 < limit ||
            (min2 !== 0 && min2 < limit) || max2 < limit;
          if (recompute) visit(child, minTotal(), maxTotal());
          else visit(child, min + (min2 - min1), max + (max2 - max1));
          bounds[dim] = saved;
        }
      }
    };
    visit(0, minTotal(), limit);
    return result;
  }

  /**
   * query_pairs(r, output_type="ndarray") as flat rows (low, high), in SciPy's order, or null if there are
   * more than `limit` pairs.
   */
  queryPairs(r: number, limit = Infinity): Int32Array | null {
    const { n, indices, splitDim, split, start, end, greater } = this;
    if (n === 0) return new Int32Array(0);
    const points = this.#points;
    const bound = r * r;
    const pairs: number[] = [];
    // The bounds of the two nodes: node 1 in 0..2, node 2 in 3..5
    const mins = Float64Array.of(...this.#mins, ...this.#mins);
    const maxes = Float64Array.of(...this.#maxes, ...this.#maxes);

    const nearest = (): number => {
      let total = 0;
      for (let d = 0; d < DIMS; d++) {
        const gap = Math.max(0, mins[d] - maxes[d + DIMS], mins[d + DIMS] - maxes[d]);
        total += gap * gap;
      }
      return total;
    };
    const farthest = (): number => {
      let total = 0;
      for (let d = 0; d < DIMS; d++) {
        const gap = Math.max(maxes[d + DIMS] - mins[d], maxes[d] - mins[d + DIMS]);
        total += gap * gap;
      }
      return total;
    };
    const add = (i: number, j: number): void => {
      const a = indices[i];
      const b = indices[j];
      if (a < b) pairs.push(a, b);
      else pairs.push(b, a);
    };
    const visitLeaves = (node1: number, node2: number, check: boolean): void => {
      for (let i = start[node1]; i < end[node1]; i++) {
        const p = i * DIMS;
        for (let j = node1 === node2 ? i + 1 : start[node2]; j < end[node2]; j++) {
          const q = j * DIMS;
          if (!check || fusedSquare(points[p] - points[q], points[p + 1] - points[q + 1], points[p + 2] - points[q + 2]) <= bound) {
            add(i, j);
          }
        }
        if (pairs.length > 2 * limit) return;
      }
    };
    const visitAll = (node1: number, node2: number): void => {
      if (pairs.length > 2 * limit) return;
      if (splitDim[node1] === -1) {
        if (splitDim[node2] === -1) {
          visitLeaves(node1, node2, false);
        } else {
          visitAll(node1, node2 + 1);
          visitAll(node1, greater[node2]);
        }
      } else if (node1 === node2) {
        visitAll(node1 + 1, node1 + 1);
        visitAll(node1 + 1, greater[node1]);
        visitAll(greater[node1], greater[node1]);
      } else {
        visitAll(node1 + 1, node2);
        visitAll(greater[node1], node2);
      }
    };
    /** Runs `next` with node `which` (1 or 2) replaced by its first (less) or second (greater) child. */
    const descend = (which: 1 | 2, node: number, second: boolean, next: (child: number) => void): void => {
      const dim = splitDim[node] + (which - 1) * DIMS;
      const bounds = second ? mins : maxes;
      const saved = bounds[dim];
      bounds[dim] = split[node];
      next(second ? greater[node] : node + 1);
      bounds[dim] = saved;
    };
    const visit = (node1: number, node2: number): void => {
      if (pairs.length > 2 * limit || nearest() > bound) return;
      if (farthest() < bound) {
        visitAll(node1, node2);
        return;
      }
      const isLeaf2 = splitDim[node2] === -1;
      if (splitDim[node1] === -1) {
        if (isLeaf2) {
          visitLeaves(node1, node2, true);
        } else {
          descend(2, node2, false, (child) => visit(node1, child));
          descend(2, node2, true, (child) => visit(node1, child));
        }
        return;
      }
      for (const second1 of [false, true]) {
        descend(1, node1, second1, (child1) => {
          if (isLeaf2) {
            visit(child1, node2);
            return;
          }
          // (greater, less) of the same node is (less, greater) again
          if (!(second1 && node1 === node2)) descend(2, node2, false, (child2) => visit(child1, child2));
          descend(2, node2, true, (child2) => visit(child1, child2));
        });
      }
    };
    visit(0, 0);
    return pairs.length > 2 * limit ? null : Int32Array.from(pairs);
  }
}

/** scipy.spatial.cKDTree, whose default leafsize is 16. */
export class CKDTree extends KDTree {
  constructor(data: ArrayLike<number>, leafsize = 16) {
    super(data, leafsize);
  }
}

function sideDistance(x: number, min: number, max: number): number {
  if (x - max > 0) return x - max;
  return min - x > 0 ? min - x : 0;
}

/** SciPy's heap (smallest priority first); both functions return the new length. */
function heapPush(priority: Float64Array, content: Int32Array, n: number, p: number, c: number): number {
  let i = n;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!(p < priority[parent])) break;
    priority[i] = priority[parent];
    content[i] = content[parent];
    i = parent;
  }
  priority[i] = p;
  content[i] = c;
  return n + 1;
}

function heapRemove(priority: Float64Array, content: Int32Array, length: number): number {
  const n = length - 1;
  const p = priority[n];
  const c = content[n];
  let i = 0;
  for (;;) {
    const j = 2 * i + 1;
    const k = j + 1;
    if (!((j < n && p > priority[j]) || (k < n && p > priority[k]))) break;
    const l = k < n && priority[j] > priority[k] ? k : j;
    priority[i] = priority[l];
    content[i] = content[l];
    i = l;
  }
  priority[i] = p;
  content[i] = c;
  return n;
}

function buildNodes(data: ArrayLike<number>, indices: Int32Array, leafsize: number) {
  const splitDim: number[] = [];
  const split: number[] = [];
  const start: number[] = [];
  const end: number[] = [];
  const greater: number[] = [];

  const build = (from: number, to: number): void => {
    const node = splitDim.length;
    splitDim.push(-1);
    split.push(0);
    start.push(from);
    end.push(to);
    greater.push(-1);
    if (to - from <= leafsize) return;

    // Split the dimension with the largest spread
    let dim = 0;
    let spread = 0;
    for (let d = 0; d < DIMS; d++) {
      let min = data[indices[from] * DIMS + d];
      let max = min;
      for (let i = from + 1; i < to; i++) {
        const v = data[indices[i] * DIMS + d];
        if (v > max) max = v;
        if (v < min) min = v;
      }
      if (max - min > spread) {
        dim = d;
        spread = max - min;
      }
    }
    if (spread === 0) return;

    const value = (i: number) => data[indices[i] * DIMS + dim];
    const mid = from + ((to - from) >> 1);
    nthElement(indices, value, from, mid, to);
    let at = value(mid);
    let p = partition(indices, value, from, mid, at);
    if (p === from) {
      // No points less than split
      let min = at;
      for (let i = from; i < to; i++) min = Math.min(min, value(i));
      at = nextUp(min);
      p = partition(indices, value, from, to, at);
    }
    splitDim[node] = dim;
    split[node] = at;
    build(from, p);
    greater[node] = splitDim.length;
    build(p, to);
  };
  build(0, indices.length);
  return { splitDim, split, start, end, greater };
}

/** std::nextafter(x, HUGE_VAL) */
function nextUp(x: number): number {
  const f = new Float64Array([x === 0 ? 0 : x]);
  const bits = new BigInt64Array(f.buffer);
  bits[0] += f[0] >= 0 ? 1n : -1n;
  return f[0];
}

function swap(a: Int32Array, i: number, j: number): void {
  const t = a[i];
  a[i] = a[j];
  a[j] = t;
}

/** std::partition with the predicate value < pivot; returns the start of the second part. */
function partition(a: Int32Array, value: (i: number) => number, first: number, last: number, pivot: number): number {
  for (;;) {
    for (;;) {
      if (first === last) return first;
      if (value(first) >= pivot) break;
      first++;
    }
    do {
      if (first === --last) return first;
    } while (value(last) >= pivot);
    swap(a, first, last);
    first++;
  }
}

/** Returns whether anything was swapped; nth_element only tests for zero swaps. */
function sort3(a: Int32Array, value: (i: number) => number, x: number, y: number, z: number): boolean {
  if (!(value(y) < value(x))) {
    if (!(value(z) < value(y))) return false;
    swap(a, y, z);
    if (value(y) < value(x)) swap(a, x, y);
    return true;
  }
  if (value(z) < value(y)) {
    swap(a, x, z);
    return true;
  }
  swap(a, x, y);
  if (value(z) < value(y)) swap(a, y, z);
  return true;
}

/** std::nth_element of libc++ 17, where value(i) is the key of a[i]. */
function nthElement(a: Int32Array, value: (i: number) => number, first: number, nth: number, last: number): void {
  const less = (i: number, j: number) => value(i) < value(j);
  for (;;) {
    if (nth === last) return;
    const length = last - first;
    if (length < 2) return;
    if (length === 2) {
      if (less(last - 1, first)) swap(a, first, last - 1);
      return;
    }
    if (length === 3) {
      sort3(a, value, first, first + 1, last - 1);
      return;
    }
    if (length <= 7) {
      for (; first < last - 1; first++) {
        let min = first;
        for (let i = first + 1; i < last; i++) if (less(i, min)) min = i;
        if (min !== first) swap(a, first, min);
      }
      return;
    }
    let m = first + (length >> 1);
    let j = last - 1;
    let swapped = sort3(a, value, first, m, j);
    let i = first;
    if (!less(i, m)) {
      // *first == *m: look for a smaller element from the end
      let guard = false;
      while (i !== --j) {
        if (less(j, m)) {
          guard = true;
          break;
        }
      }
      if (guard) {
        swap(a, i, j);
        swapped = true;
      } else {
        // *first is the smallest: partition into elements equal to it and larger ones
        i++;
        j = last - 1;
        if (!less(first, j)) {
          for (;;) {
            if (i === j) return;
            if (less(first, i)) {
              swap(a, i, j);
              i++;
              break;
            }
            i++;
          }
        }
        if (i === j) return;
        for (;;) {
          while (!less(first, i)) i++;
          do j--;
          while (less(first, j));
          if (i >= j) break;
          swap(a, i, j);
          i++;
        }
        if (nth < i) return;
        first = i;
        continue;
      }
    }
    i++;
    if (i < j) {
      for (;;) {
        while (less(i, m)) i++;
        do j--;
        while (!less(j, m));
        if (i >= j) break;
        swap(a, i, j);
        swapped = true;
        if (m === i) m = j;
        i++;
      }
    }
    if (i !== m && less(m, i)) {
      swap(a, i, m);
      swapped = true;
    }
    if (nth === i) return;
    if (!swapped) {
      // Possibly sorted already
      const stop = nth < i ? i : last;
      j = nth < i ? first : i;
      do j++;
      while (j !== stop && !less(j, j - 1));
      if (j === stop) return;
    }
    if (nth < i) last = i;
    else first = i + 1;
  }
}
