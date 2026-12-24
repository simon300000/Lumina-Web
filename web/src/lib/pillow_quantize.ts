// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/libImaging/{Quant,QuantHash,QuantHeap,Palette,Convert}.c
// (MIT-CMU, https://github.com/python-pillow/Pillow). Upstream only quantizes RGB images with the median cut and
// without k-means, and maps images to a palette without dithering.

import { ValueError } from '../engine/errors.ts';
import type { ImageArray } from './types.ts';

const MAX_HASH_ENTRIES = 65536;
const MIN_LENGTH = 11;
const RESIZE_FACTOR = 3;

/** `PIXEL_HASH`. Different colours never have the same hash. */
const pixelHash = (r: number, g: number, b: number): number =>
  (Math.imul(r, 463) ^ Math.imul(g << 8, 10069) ^ Math.imul(b << 16, 64997)) >>> 0;

/** `_findPrime`: its divisor test never rejects a number, so only the last four bits matter. */
function findPrime(start: number, direction: 1 | -1): number {
  while (start > 1 && ![1, 3, 7, 9, 11, 13].includes(start & 15)) start += direction;
  return start;
}

/** `_hashtable_resize` */
function resizedLength(length: number, count: number): number {
  let next = length;
  if (count * RESIZE_FACTOR < length) next = findPrime(Math.floor(length / 2) - 1, -1);
  else if (length * RESIZE_FACTOR < count) next = findPrime(length * 2 + 1, 1);
  return next < MIN_LENGTH ? length : next;
}

/** The distinct colours, with as few low bits removed as needed for at most 65536 of them. */
interface Histogram {
  scale: number;
  /** One byte per channel, without the removed bits, in the order of the hash table. */
  channels: [Uint8Array, Uint8Array, Uint8Array];
  counts: Float64Array;
  /** Position in `channels`, by `r << 16 | g << 8 | b` without the removed bits. */
  index: ColorTable;
}

/** Numbers of at most `MAX_HASH_ENTRIES` + 1 colours. */
class ColorTable {
  static readonly #BITS = 18;
  readonly #keys = new Int32Array(1 << ColorTable.#BITS).fill(-1);
  readonly #values = new Int32Array(1 << ColorTable.#BITS);

  #slot(color: number): number {
    let slot = Math.imul(color, 0x9e3779b1) >>> (32 - ColorTable.#BITS);
    while (this.#keys[slot] !== color && this.#keys[slot] !== -1) slot = (slot + 1) & (this.#keys.length - 1);
    return slot;
  }

  /** -1 if it is not there. */
  get(color: number): number {
    const slot = this.#slot(color);
    return this.#keys[slot] === color ? this.#values[slot]! : -1;
  }

  set(color: number, value: number): void {
    const slot = this.#slot(color);
    this.#keys[slot] = color;
    this.#values[slot] = value;
  }

  clear(): void {
    this.#keys.fill(-1);
  }
}

const shifted = (color: number, scale: number): number =>
  (((color >> 16) >> scale) << 16) | ((((color >> 8) & 255) >> scale) << 8) | ((color & 255) >> scale);

function buildHistogram(data: Uint8Array): Histogram {
  const index = new ColorTable();
  let colors: number[] = [];
  let counts: number[] = [];
  let scale = 0;
  let length = MIN_LENGTH;
  for (let at = 0; at < data.length; at += 3) {
    const key = shifted((data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!, scale);
    const found = index.get(key);
    if (found >= 0) {
      counts[found]! += 1;
      continue;
    }
    index.set(key, colors.length);
    colors.push(key);
    counts.push(1);
    length = resizedLength(length, colors.length);
    while (colors.length > MAX_HASH_ENTRIES) {
      scale += 1;
      index.clear();
      const [oldColors, oldCounts] = [colors, counts];
      colors = [];
      counts = [];
      oldColors.forEach((old, entry) => {
        const color = shifted(old, 1);
        const merged = index.get(color);
        if (merged >= 0) counts[merged]! += oldCounts[entry]!;
        else {
          index.set(color, colors.length);
          colors.push(color);
          counts.push(oldCounts[entry]!);
        }
      });
    }
  }
  // Buckets are visited in turn, and each one is sorted by hash.
  const hashes = colors.map((color) => pixelHash(color >> 16, (color >> 8) & 255, color & 255));
  const order = colors.map((_, entry) => entry)
    .sort((a, b) => (hashes[a]! % length) - (hashes[b]! % length) || hashes[a]! - hashes[b]!);
  order.forEach((entry, position) => { index.set(colors[entry]!, position); });
  return {
    scale,
    channels: [16, 8, 0].map((shift) => Uint8Array.from(order, (entry) => (colors[entry]! >> shift) & 255)) as
      Histogram['channels'],
    counts: Float64Array.from(order, (entry) => counts[entry]!),
    index,
  };
}

/** `mergesort_pixels`: descending. Equal values are taken from the second half first. */
function sortDescending(entries: Int32Array, values: Uint8Array): Int32Array {
  if (entries.length < 2) return entries;
  const middle = Math.ceil(entries.length / 2);
  const a = sortDescending(entries.subarray(0, middle), values);
  const b = sortDescending(entries.subarray(middle), values);
  const result = new Int32Array(entries.length);
  let i = 0;
  let j = 0;
  for (let at = 0; at < result.length; at++) {
    const takeA = j === b.length || (i < a.length && values[a[i]!]! > values[b[j]!]!);
    result[at] = takeA ? a[i++]! : b[j++]!;
  }
  return result;
}

/** A box of the median cut: its colours, sorted by each channel. */
interface BoxNode {
  lists: Int32Array[];
  count: number;
  children: [BoxNode, BoxNode] | null;
}

const LUMA = [77, 150, 29];

/** `split` */
function splitBox(node: BoxNode, { channels, counts }: Histogram): [BoxNode, BoxNode] {
  let axis = 0;
  let best = -1;
  node.lists.forEach((list, i) => {
    const range = (channels[i]![list[0]!]! - channels[i]![list[list.length - 1]!]!) * LUMA[i]!;
    if (range > best) [best, axis] = [range, i];
  });
  const list = node.lists[axis]!;
  const values = channels[axis]!;
  let cut = 0;
  let left = 0;
  while (cut < list.length) {
    left += counts[list[cut++]!]!;
    if (left * 2 > node.count) break;
  }
  // Equal values stay together, on the left unless nothing would remain on the right.
  while (cut < list.length && values[list[cut]!] === values[list[cut - 1]!]) left += counts[list[cut++]!]!;
  if (cut === list.length) {
    const last = values[list[cut - 1]!];
    while (cut > 0 && values[list[cut - 1]!] === last) left -= counts[list[--cut]!]!;
  }
  const isRight = new Set(list.subarray(cut));
  const part = (right: boolean, count: number): BoxNode => (
    { lists: node.lists.map((entries) => entries.filter((entry) => isRight.has(entry) === right)), count, children: null }
  );
  return (node.children = [part(false, left), part(true, node.count - left)]);
}

/** The heap of QuantHeap.c, which decides between boxes with the same count. */
class BoxHeap {
  private readonly items: BoxNode[] = [];

  add(node: BoxNode): void {
    let k = this.items.length + 1;
    while (k !== 1 && node.count > this.items[(k >> 1) - 1]!.count) {
      this.items[k - 1] = this.items[(k >> 1) - 1]!;
      k >>= 1;
    }
    this.items[k - 1] = node;
  }

  remove(): BoxNode | undefined {
    const { items } = this;
    if (items.length === 0) return undefined;
    const top = items[0]!;
    const last = items.pop()!;
    const size = items.length;
    if (size === 0) return top;
    let k = 1;
    while (k * 2 <= size) {
      let child = k * 2;
      if (child < size && items[child - 1]!.count < items[child]!.count) child += 1;
      if (last.count > items[child - 1]!.count) break;
      items[k - 1] = items[child - 1]!;
      k = child;
    }
    items[k - 1] = last;
    return top;
  }
}

function medianCut(histogram: Histogram, pixels: number, colors: number): BoxNode {
  const { channels, counts } = histogram;
  // The lists are built by putting each entry in front of the last one.
  const entries = Int32Array.from(counts, (_, position) => counts.length - 1 - position);
  const root: BoxNode = { lists: channels.map((values) => sortDescending(entries, values)), count: pixels, children: null };
  const heap = new BoxHeap();
  heap.add(root);
  for (let remaining = colors - 1; remaining > 0; remaining--) {
    let node: BoxNode | undefined;
    do {
      node = heap.remove();
      if (node === undefined) return root;
    } while (node.lists[0]!.length === 1);
    for (const child of splitBox(node, histogram)) heap.add(child);
  }
  return root;
}

export interface QuantizedImage {
  /** The palette index of each pixel. */
  codes: Uint8Array;
  /** `getpalette()`: three bytes per colour, at most `colors` of them. */
  palette: Uint8Array;
}

/** `Image.fromarray(rgb).quantize(colors)` */
export function quantize({ data, channels: bands }: ImageArray, colors: number): QuantizedImage {
  if (bands !== 3) throw new ValueError('image has wrong mode');
  if (colors < 1 || colors > 256) throw new ValueError('bad number of colors');
  const pixels = data.length / 3;
  if (pixels === 0) throw new ValueError('quantization error');
  const histogram = buildHistogram(data);
  const { index, scale } = histogram;
  const boxOf = new Uint8Array(histogram.counts.length);
  let size = 0;
  const annotate = (node: BoxNode): void => {
    if (node.children) node.children.forEach(annotate);
    else {
      for (const entry of node.lists[0]!) boxOf[entry] = size;
      size += 1;
    }
  };
  annotate(medianCut(histogram, pixels, colors));

  const codes = new Uint8Array(pixels);
  const sums = new Float64Array(size * 3);
  const counts = new Float64Array(size);
  for (let pixel = 0, at = 0; pixel < pixels; pixel++, at += 3) {
    const color = (data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!;
    const box = boxOf[index.get(shifted(color, scale))]!;
    codes[pixel] = box;
    counts[box]! += 1;
    for (let c = 0; c < 3; c++) sums[box * 3 + c]! += data[at + c]!;
  }
  const palette = Uint8Array.from(sums, (sum, i) => Math.floor(0.5 + sum / counts[Math.floor(i / 3)]!));

  // Each colour goes to the nearest entry. Entries are tried by their distance to the entry of its box.
  const distances = new Float64Array(size * size);
  for (let i = 0; i < size; i++) {
    for (let j = 0; j < size; j++) {
      for (let c = 0; c < 3; c++) distances[i * size + j]! += (palette[i * 3 + c]! - palette[j * 3 + c]!) ** 2;
    }
  }
  const nearest = Array.from({ length: size }, (_, i) => Uint8Array.from({ length: size }, (_unused, j) => j)
    .sort((a, b) => distances[i * size + a]! - distances[i * size + b]! || a - b));
  // The last colour with each of these hashes, and its entry.
  const seen = new Int32Array(1 << 16).fill(-1);
  const answers = new Uint8Array(seen.length);
  for (let pixel = 0, at = 0; pixel < pixels; pixel++, at += 3) {
    const [r, g, b] = [data[at]!, data[at + 1]!, data[at + 2]!];
    const color = (r << 16) | (g << 8) | b;
    const slot = Math.imul(color, 0x9e3779b1) >>> 16;
    if (seen[slot] !== color) {
      const distance = (entry: number): number =>
        (palette[entry * 3]! - r) ** 2 + (palette[entry * 3 + 1]! - g) ** 2 + (palette[entry * 3 + 2]! - b) ** 2;
      const box = codes[pixel]!;
      let best = box;
      let bestDistance = distance(box);
      const limit = bestDistance * 4;
      for (const entry of nearest[box]!) {
        if (distances[box * size + entry]! > limit) break;
        const value = distance(entry);
        if (value < bestDistance) [best, bestDistance] = [entry, value];
      }
      seen[slot] = color;
      answers[slot] = best;
    }
    codes[pixel] = answers[slot]!;
  }
  return { codes, palette };
}

/** `ImagingPaletteCacheUpdate`: the entry for each of the 8 x 8 x 8 cells (4 values wide) around a colour. */
function updateCache(cache: Int16Array, palette: Uint8Array, r: number, g: number, b: number): void {
  const low = [r & 0xe0, g & 0xe0, b & 0xe0];
  const size = palette.length / 3;
  const nearest = new Int32Array(size);
  let limit = Infinity;
  for (let entry = 0; entry < size; entry++) {
    let tmin = 0;
    let tmax = 0;
    for (let c = 0; c < 3; c++) {
      const value = palette[entry * 3 + c]!;
      const start = low[c]!;
      const end = start + 0x1f;
      const center = (start + end) >> 1;
      tmin += value < start ? (value - start) ** 2 : value > end ? (value - end) ** 2 : 0;
      tmax += value <= center ? (value - end) ** 2 : (value - start) ** 2;
    }
    nearest[entry] = tmin;
    limit = Math.min(limit, tmax);
  }
  const best = new Float64Array(512).fill(Infinity);
  const found = new Uint8Array(512);
  for (let entry = 0; entry < size; entry++) {
    if (nearest[entry]! > limit) continue;
    for (let i = 0, cell = 0; i < 8; i++) {
      const dr = (low[0]! + i * 4 - palette[entry * 3]!) ** 2;
      for (let j = 0; j < 8; j++) {
        const dg = dr + (low[1]! + j * 4 - palette[entry * 3 + 1]!) ** 2;
        for (let k = 0; k < 8; k++, cell++) {
          const distance = dg + (low[2]! + k * 4 - palette[entry * 3 + 2]!) ** 2;
          if (distance < best[cell]!) {
            best[cell] = distance;
            found[cell] = entry;
          }
        }
      }
    }
  }
  for (let i = 0, cell = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) {
      for (let k = 0; k < 8; k++, cell++) {
        cache[((low[0]! >> 2) + i) + ((low[1]! >> 2) + j) * 64 + ((low[2]! >> 2) + k) * 4096] = found[cell]!;
      }
    }
  }
}

/** `Image.fromarray(rgb).quantize(palette=…, dither=Dither.NONE)`: the index of a near entry for each pixel. */
export function quantizeToPalette({ data, channels: bands }: ImageArray, palette: Uint8Array): Uint8Array {
  if (bands !== 3) throw new ValueError('only RGB or L mode images can be quantized to a palette');
  if (palette.length === 0) throw new ValueError('empty palette');
  const cache = new Int16Array(64 * 64 * 64).fill(-1);
  const codes = new Uint8Array(data.length / 3);
  for (let pixel = 0, at = 0; pixel < codes.length; pixel++, at += 3) {
    const [r, g, b] = [data[at]!, data[at + 1]!, data[at + 2]!];
    const slot = (r >> 2) + (g >> 2) * 64 + (b >> 2) * 4096;
    if (cache[slot]! < 0) updateCache(cache, palette, r, g, b);
    codes[pixel] = cache[slot]!;
  }
  return codes;
}
