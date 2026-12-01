// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from SciPy 1.18.1 (BSD-3-Clause, https://github.com/scipy/scipy): scipy/ndimage/src/_ni_label.pyx,
// ni_measure.c (find_objects) and ni_morphology.c (Euclidean feature transform). Only what upstream uses.
// OpenCV's connectedComponents numbers components differently; use web/src/wasm/opencv.ts for that.

import { MemoryError, registerError } from '../engine/errors.ts';
import { NARROW_MAX, NarrowArray, WideArray } from './label_limits.ts';
import { ReservedArrays, type ReserveMemory } from './reserve.ts';

export type Shape3 = readonly [number, number, number];

/** Float64Array only if the values might not fit in int32. This says nothing about SciPy's type. */
export type IntegerArray = Int32Array | Float64Array;

/**
 * numpy._core._exceptions._ArrayMemoryError. NumPy gives the class the name of its base class, so in
 * Python its name is "MemoryError" too.
 */
export class ArrayMemoryError extends MemoryError {
  constructor(shape: readonly number[], dtype: 'int32' | 'int64') {
    const bytes = shape.reduce((a, b) => a * BigInt(b), dtype === 'int32' ? 4n : 8n);
    super(`Unable to allocate ${sizeToString(bytes)} for an array with shape (${shape.join(', ')}) and data type ${dtype}`);
  }
}
registerError('numpy._core._exceptions.MemoryError', ArrayMemoryError);

/** _ArrayMemoryError._size_to_string: three digits, rounded half to even. */
function sizeToString(bytes: bigint): string {
  const round = (a: bigint, b: bigint): bigint => {
    const q = a / b;
    const twice = 2n * (a - q * b);
    return twice > b || (twice === b && q % 2n === 1n) ? q + 1n : q;
  };
  let unit = Math.floor(Math.max(bytes.toString(2).length - 1, 1) / 10);
  // Python divides as float64
  const value = BigInt(Number(bytes));
  if (unit > 0 && round(value, 1n << BigInt(10 * unit)) === 1024n) unit++;
  if (unit === 0) return bytes + ' bytes';
  const divisor = 1n << BigInt(10 * unit);
  let decimals = 2;
  while (decimals > 0 && round(value * 10n ** BigInt(decimals), divisor) >= 1000n) decimals--;
  const digits = String(round(value * 10n ** BigInt(decimals), divisor));
  const point = digits.length - decimals;
  return `${digits.slice(0, point)}.${digits.slice(point)} ${['bytes', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'][unit]}`;
}

type IntegerArrayType = { new (length: number): IntegerArray; readonly BYTES_PER_ELEMENT: number };

/** The type that ndimage.label() chooses for its result. */
export function labelDtype(size: number): 'int32' | 'int64' {
  return size >= 2 ** 31 - 2 ? 'int64' : 'int32';
}

function integerType(max: number): IntegerArrayType {
  return max <= NARROW_MAX ? NarrowArray : WideArray;
}

function checkSize(length: number, shape: readonly number[]): void {
  if (length !== shape.reduce((a, b) => a * b, 1)) throw new Error('data does not match shape ' + shape.join('x'));
}

/**
 * ndimage.label() of a 3-D mask with 6-connectivity (generate_binary_structure(3, 1)). Components are
 * numbered from 1 in the C order of their first elements. `dtype` is the type of SciPy's result, whatever
 * the type of `labels` is.
 */
export function label(
  mask: ArrayLike<number>,
  shape: Shape3,
  reserve?: ReserveMemory,
): { labels: IntegerArray; count: number; dtype: 'int32' | 'int64' } {
  checkSize(mask.length, shape);
  const dtype = labelDtype(mask.length);
  // A new working label is given to elements without a selected neighbor before them. Two of those are
  // never neighbors, so at most every second element gets one. Final labels are never larger.
  const maxLabel = Math.ceil(mask.length / 2);
  const type = integerType(maxLabel);
  const arrays = new ReservedArrays(reserve);
  let labels: IntegerArray | undefined;
  try {
    labels = arrays.create(type, mask.length, () => new ArrayMemoryError(shape, dtype));
    const count = assignLabels(mask, shape, labels, type, maxLabel, arrays);
    arrays.release(1); // merge, which nothing refers to any more
    return { labels, count, dtype };
  } catch (e) {
    labels = undefined;
    arrays.releaseAll();
    throw e;
  }
}

/** Fills labels, which is the first of the reserved arrays, and leaves merge as the second one. */
function assignLabels(
  mask: ArrayLike<number>,
  [depth, height, width]: Shape3,
  labels: IntegerArray,
  type: IntegerArrayType,
  maxLabel: number,
  arrays: ReservedArrays,
): number {
  const plane = height * width;
  // Working labels; merge[i] <= i, and equal labels have the same root.
  let merge = arrays.create(type, Math.min(1024, maxLabel + 1), () => new MemoryError());
  let next = 1;

  const union = (a: number, b: number): number => {
    let rootA = a;
    let rootB = b;
    while (merge[rootA] !== rootA) rootA = merge[rootA];
    while (merge[rootB] !== rootB) rootB = merge[rootB];
    const root = Math.min(rootA, rootB);
    merge[rootA] = root;
    merge[rootB] = root;
    for (const start of [a, b]) {
      for (let l = start; l !== root; ) {
        const up = merge[l];
        merge[l] = root;
        l = up;
      }
    }
    return root;
  };

  let i = 0;
  for (let z = 0; z < depth; z++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        if (!mask[i]) continue;
        let current = z > 0 ? labels[i - plane] : 0;
        const north = y > 0 ? labels[i - width] : 0;
        if (north) current = current && current !== north ? union(current, north) : north;
        const west = x > 0 ? labels[i - 1] : 0;
        if (west) current = current && current !== west ? union(current, west) : west;
        if (!current) {
          if (next === merge.length) {
            merge = enlarge(merge, type, Math.min(merge.length * 2, maxLabel + 1), arrays);
            arrays.release(1); // the old merge
          }
          current = next++;
          merge[current] = current;
        }
        labels[i] = current;
      }
    }
  }

  let count = 0;
  for (let l = 1; l < next; l++) merge[l] = merge[l] === l ? ++count : merge[merge[l]];
  for (let k = 0; k < labels.length; k++) labels[k] = merge[labels[k]];
  return count;
}

function enlarge(merge: IntegerArray, type: IntegerArrayType, length: number, arrays: ReservedArrays): IntegerArray {
  // SciPy does not check whether this allocation failed.
  const larger = arrays.create(type, length, () => new MemoryError());
  larger.set(merge);
  return larger;
}

/**
 * ndimage.find_objects() of 3-D labels: six values per label from 1 to the largest label, the start
 * (z, y, x) and the stop (z, y, x). They are all -1 where SciPy returns None.
 */
export function findObjects(labels: IntegerArray, shape: Shape3, reserve?: ReserveMemory): IntegerArray {
  checkSize(labels.length, shape);
  const [depth, height, width] = shape;
  let count = 0;
  for (let k = 0; k < labels.length; k++) if (labels[k] > count) count = labels[k];
  const arrays = new ReservedArrays(reserve);
  try {
    const bounds = arrays.create(integerType(Math.max(...shape)), count * 6, () => new MemoryError());
    return fillBounds(bounds.fill(-1), labels, depth, height, width);
  } catch (e) {
    arrays.releaseAll();
    throw e;
  }
}

function fillBounds(bounds: IntegerArray, labels: IntegerArray, depth: number, height: number, width: number): IntegerArray {
  let i = 0;
  for (let z = 0; z < depth; z++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        if (labels[i] < 1) continue;
        const b = (labels[i] - 1) * 6;
        if (bounds[b] < 0) {
          bounds[b] = z;
          bounds[b + 1] = y;
          bounds[b + 2] = x;
          bounds[b + 3] = z + 1;
          bounds[b + 4] = y + 1;
          bounds[b + 5] = x + 1;
        } else {
          // z never decreases
          if (y < bounds[b + 1]) bounds[b + 1] = y;
          if (x < bounds[b + 2]) bounds[b + 2] = x;
          bounds[b + 3] = z + 1;
          if (y >= bounds[b + 4]) bounds[b + 4] = y + 1;
          if (x >= bounds[b + 5]) bounds[b + 5] = x + 1;
        }
      }
    }
  }
  return bounds;
}

/**
 * ndimage.distance_transform_edt(input, return_distances=False, return_indices=True) of a 2-D array:
 * for every pixel the nearest zero of the input, as (2, height, width) rows and then columns.
 * All arithmetic is exact, so the choice between equally near zeros does not depend on rounding.
 */
export function distanceTransformIndices(input: ArrayLike<number>, height: number, width: number): Int32Array {
  checkSize(input.length, [height, width]);
  const size = input.length;
  const out = new Int32Array(size * 2);
  const longest = Math.max(height, width);
  // Position of each element's zero along the line and across it, and the stack of chosen elements
  const along = new Int32Array(longest);
  const across = new Int32Array(longest);
  const stack = new Int32Array(longest);

  /** _VoronoiFT for one line. `alongAt` and `acrossAt` are where its two outputs start. */
  const voronoi = (length: number, step: number, rowsAt: number, alongAt: number, acrossAt: number, line: number) => {
    let last = -1;
    for (let i = 0; i < length; i++) {
      along[i] = out[alongAt + i * step];
      across[i] = out[acrossAt + i * step];
    }
    for (let i = 0; i < length; i++) {
      if (out[rowsAt + i * step] < 0) continue;
      const w = (across[i] - line) ** 2;
      while (last >= 1) {
        const p = stack[last];
        const q = stack[last - 1];
        const a = along[p] - along[q];
        const b = along[i] - along[p];
        const c = a + b;
        const u = (across[q] - line) ** 2;
        const v = (across[p] - line) ** 2;
        if (c * v - b * u - a * w - a * b * c <= 0) break;
        last--;
      }
      stack[++last] = i;
    }
    if (last < 0) return;
    let l = 0;
    for (let i = 0; i < length; i++) {
      let best = (along[stack[l]] - i) ** 2 + (across[stack[l]] - line) ** 2;
      while (l < last) {
        const following = (along[stack[l + 1]] - i) ** 2 + (across[stack[l + 1]] - line) ** 2;
        if (best <= following) break;
        best = following;
        l++;
      }
      out[alongAt + i * step] = along[stack[l]];
      out[acrossAt + i * step] = across[stack[l]];
    }
  };

  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      const i = y * width + x;
      if (input[i]) out[i] = -1;
      else {
        out[i] = y;
        out[size + i] = x;
      }
    }
    voronoi(height, width, x, x, size + x, x);
  }
  for (let y = 0; y < height; y++) voronoi(width, 1, y * width, size + y * width, y * width, y);
  return out;
}
