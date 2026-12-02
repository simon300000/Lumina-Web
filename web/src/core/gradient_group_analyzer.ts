// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/gradient_group_analyzer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Gradient-group analysis for material-archive preview banding.
 *
 * When the material-archive pipeline maps each source colour to one material, smooth gradients can be cut
 * into several material colours (banding). This finds those regions:
 *
 * 1. Boundary scan: for every 4-neighbour pair where the matched colour changes, the source Lab ΔE. Pairs
 *    whose median ΔE is low were a smooth gradient.
 * 2. Colour clustering: union the two colours of each such boundary, unless the cluster would contain two
 *    colours further apart than `max_matched_de`.
 * 3. Spatial regions: the connected components of each cluster, optionally merging small ones into the
 *    nearest large one.
 *
 * Field names of the results are those of upstream's JSON.
 */

import { ValueError } from "../engine/errors.ts";
import { norm, mean, rowDots } from "../lib/np_reduce.ts";
import { argsort } from "../lib/np_sort.ts";
import { median } from "../lib/np_stats.ts";
import { pyRoundInt } from "../lib/py_builtins.ts";
import type { ImageArray } from "../lib/types.ts";
import { COLOR_RGB2LAB, type OpenCV, loadOpenCV } from "../wasm/opencv.ts";

/**
 * Packs (group_index, region_index) into one uint32 value of the region id map:
 * `group_index * 10000 + region_index`.
 */
export const REGION_ID_ENCODING_MULTIPLIER = 10000;

export interface GradientGroupAnalysisValues {
  boundary_delta_e: number;
  min_boundary_pixels: number;
  min_material_pixels: number;
  max_matched_de: number;
  min_region_pixels: number;
  region_connectivity: number;
  merge_small_regions: boolean;
  small_region_threshold: number;
}

/** Tunable thresholds of the analysis, with upstream's defaults and checks. */
export class GradientGroupAnalysisParams implements GradientGroupAnalysisValues {
  readonly boundary_delta_e: number = 8.0;
  readonly min_boundary_pixels: number = 15;
  readonly min_material_pixels: number = 30;
  readonly max_matched_de: number = 30.0;
  readonly min_region_pixels: number = 500;
  readonly region_connectivity: number = 4;
  readonly merge_small_regions: boolean = false;
  readonly small_region_threshold: number = 2000;

  constructor(values: Partial<GradientGroupAnalysisValues> = {}) {
    Object.assign(this, values);
    if (this.boundary_delta_e < 0) throw new ValueError("boundary_delta_e must be non-negative");
    if (this.min_boundary_pixels < 1) throw new ValueError("min_boundary_pixels must be >= 1");
    if (this.min_material_pixels < 1) throw new ValueError("min_material_pixels must be >= 1");
    if (this.max_matched_de < 0) throw new ValueError("max_matched_de must be non-negative");
    if (this.min_region_pixels < 1) throw new ValueError("min_region_pixels must be >= 1");
    if (this.region_connectivity !== 4 && this.region_connectivity !== 8) {
      throw new ValueError("region_connectivity must be 4 or 8");
    }
    if (this.small_region_threshold < 1) throw new ValueError("small_region_threshold must be >= 1");
  }
}

export interface MaterialColour {
  hex: string;
  rgb: [number, number, number];
  pixel_count: number;
}

export interface GradientGroupRegion {
  /** 1-based, in the order of the list. */
  region_index: number;
  pixel_count: number;
  /** x0, y0, x1, y1, the end exclusive. */
  bbox: [number, number, number, number];
  centroid: [number, number];
  material_breakdown: MaterialColour[];
}

export interface GradientGroup {
  /** 1-based, by descending total_pixel_count. */
  group_index: number;
  total_pixel_count: number;
  material_colour_count: number;
  material_colours: MaterialColour[];
  representative_hex: string;
  representative_rgb: [number, number, number];
  boundary_pair_count: number;
  regions: GradientGroupRegion[];
}

export interface GradientGroupsAnalysis {
  groups: GradientGroup[];
  /** H x W. 0 outside every region, otherwise group_index * 10000 + region_index. */
  regionIdMap: Uint32Array;
}

export interface GradientGroupInput {
  /** RGB of the matched material colours (the preview). */
  matchedRgb: ImageArray;
  /** RGB of the quantised source colours, before material matching. */
  quantizedRgb: ImageArray;
  /** 1 for printable pixels. */
  maskSolid: { data: Uint8Array; height: number; width: number };
  params?: GradientGroupAnalysisParams | null;
  /** An OpenCV instance to use. A new one is loaded otherwise. */
  cv?: OpenCV;
}

// ---------------------------------------------------------------- helpers

const hex = ([r, g, b]: readonly number[]): string =>
  `#${[r, g, b].map((value) => value.toString(16).toUpperCase().padStart(2, "0")).join("")}`;

const decodeCode = (code: number): [number, number, number] => [(code >> 16) & 0xff, (code >> 8) & 0xff, code & 0xff];

/** `material_color_solver.rgb_to_lab`: OpenCV's float32 Lab of N RGB colours, as float64. */
function rgbToLab(cv: OpenCV, rgb: Uint8Array): Float64Array {
  const count = rgb.length / 3;
  const scaled = Float32Array.from(rgb, (value) => value / 255);
  const lab = cv.cvtColor({ data: scaled, height: count, width: 1, channels: 3 }, COLOR_RGB2LAB);
  return Float64Array.from(lab.data);
}

/** `numpy.argsort(-counts)` of int64 counts. */
function orderByDescendingCount(counts: readonly number[]): Int32Array {
  return argsort(BigInt64Array.from(counts, (count) => BigInt(-count)));
}

/** The colours of some pixels, by descending count (`np.unique` and `np.argsort(-counts)`). */
function materialBreakdown(codes: readonly number[]): MaterialColour[] {
  const counts = new Map<number, number>();
  for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
  const unique = [...counts.keys()].sort((a, b) => a - b);
  const order = orderByDescendingCount(unique.map((code) => counts.get(code)!));
  return Array.from(order, (index) => {
    const rgb = decodeCode(unique[index]);
    return { hex: hex(rgb), rgb, pixel_count: counts.get(unique[index])! };
  });
}

/**
 * Reorder regions so that spatially adjacent ones are near each other: the largest first, then always
 * the unvisited region whose centroid is nearest to the last one. Ties keep the larger, then earlier, one.
 */
export function orderRegionsBySpatialAdjacency(raw: readonly GradientGroupRegion[]): GradientGroupRegion[] {
  if (raw.length <= 1) return [...raw];
  const sorted = [...raw].sort((a, b) => b.pixel_count - a.pixel_count);
  const count = sorted.length;
  const centroids = Float64Array.from(sorted.flatMap((region) => region.centroid));
  const visited = new Uint8Array(count);
  const ordered = [0];
  visited[0] = 1;
  let current = 0;
  for (let step = 1; step < count; step++) {
    const diff = centroids.map((value, index) => value - centroids[current * 2 + (index % 2)]);
    const distances = rowDots(diff, diff, 2);
    let next = -1;
    for (let index = 0; index < count; index++) {
      const distance = visited[index] ? Infinity : distances[index];
      if (next < 0 || distance < (visited[next] ? Infinity : distances[next])) next = index;
    }
    visited[next] = 1;
    ordered.push(next);
    current = next;
  }
  return ordered.map((index) => sorted[index]);
}

/** Path-compressing union-find over integer keys, in insertion order. */
class UnionFind {
  readonly parent = new Map<number, number>();

  constructor(items: readonly number[]) {
    for (const item of items) this.parent.set(item, item);
  }

  find(x: number): number {
    while (this.parent.get(x) !== x) {
      this.parent.set(x, this.parent.get(this.parent.get(x)!)!);
      x = this.parent.get(x)!;
    }
    return x;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }

  groups(): number[][] {
    const buckets = new Map<number, number[]>();
    for (const item of this.parent.keys()) {
      const root = this.find(item);
      const bucket = buckets.get(root);
      if (bucket === undefined) buckets.set(root, [item]);
      else bucket.push(item);
    }
    return [...buckets.values()];
  }
}

interface PairStats {
  codeA: number;
  codeB: number;
  count: number;
  medianDe: number;
}

/** Lab ΔE across 4-neighbour boundaries between different colours, per pair of colours (A <= B). */
function adjacentPairStats(
  codes: Int32Array, lab: Float64Array, solid: Uint8Array, height: number, width: number,
): PairStats[] {
  const pairs = new Map<number, number[]>();
  const collect = (a: number, b: number): void => {
    if (codes[a] === codes[b] || solid[a] === 0 || solid[b] === 0) return;
    const difference = Float64Array.of(lab[a * 3] - lab[b * 3], lab[a * 3 + 1] - lab[b * 3 + 1], lab[a * 3 + 2] - lab[b * 3 + 2]);
    const de = norm({ data: difference, shape: [1, 3] }, 1)[0];
    const [low, high] = codes[a] <= codes[b] ? [codes[a], codes[b]] : [codes[b], codes[a]];
    const key = low * 2 ** 24 + high; // codes are below 2**24, so the key is exact
    const values = pairs.get(key);
    if (values === undefined) pairs.set(key, [de]);
    else values.push(de);
  };
  // Horizontal pairs first, then vertical ones, each in row-major order, like the concatenation upstream.
  for (let y = 0; y < height; y++) for (let x = 0; x + 1 < width; x++) collect(y * width + x, y * width + x + 1);
  for (let y = 0; y + 1 < height; y++) for (let x = 0; x < width; x++) collect(y * width + x, (y + 1) * width + x);
  return [...pairs.keys()].sort((a, b) => a - b).map((key) => {
    const values = pairs.get(key)!;
    return {
      codeA: Math.floor(key / 2 ** 24), codeB: key % 2 ** 24, count: values.length,
      medianDe: median(Float64Array.from(values)),
    };
  });
}

/** `round()` of a centroid, clamped to the image. */
const roundIndex = (value: number, size: number): number => Math.max(0, Math.min(size - 1, pyRoundInt(value)));

/** The first label of the region's bbox in row-major order, after its centroid. 0 if there is none. */
function regionLabel(labels: Int32Array, height: number, width: number, region: GradientGroupRegion, clip: boolean): number {
  const at = labels[roundIndex(region.centroid[1], height) * width + roundIndex(region.centroid[0], width)];
  if (at !== 0) return at;
  let [x0, y0, x1, y1] = region.bbox;
  if (clip) {
    [x0, x1] = [Math.max(0, Math.min(width, x0)), Math.max(0, Math.min(width, x1))];
    [y0, y1] = [Math.max(0, Math.min(height, y0)), Math.max(0, Math.min(height, y1))];
  }
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) if (labels[y * width + x] > 0) return labels[y * width + x];
  }
  return 0;
}

/** The connected regions of a mask, with the labels of OpenCV. */
function splitGroupIntoRegions(
  cv: OpenCV, mask: Uint8Array, codes: Int32Array, height: number, width: number, params: GradientGroupAnalysisParams,
): { labels: Int32Array; regions: GradientGroupRegion[] } {
  const [count, labelImage, stats, centroids] = cv.connectedComponentsWithStats(
    { data: mask, height, width, channels: 1 }, params.region_connectivity,
  );
  const labels = labelImage.data;
  const members = Array.from({ length: count }, () => [] as number[]);
  for (let index = 0; index < labels.length; index++) if (labels[index] > 0) members[labels[index]].push(codes[index]);
  const raw: GradientGroupRegion[] = [];
  for (let label = 1; label < count; label++) {
    const [x, y, w, h, area] = stats.data.subarray(label * 5, label * 5 + 5);
    if (area < params.min_region_pixels) continue;
    raw.push({
      region_index: label, pixel_count: area, bbox: [x, y, x + w, y + h],
      centroid: [centroids.data[label * 2], centroids.data[label * 2 + 1]], material_breakdown: materialBreakdown(members[label]),
    });
  }
  const regions = orderRegionsBySpatialAdjacency(raw).map((region, index) => ({ ...region, region_index: index + 1 }));
  return { labels, regions };
}

/** Merge regions below the threshold into the large region with the nearest centroid. */
function mergeSmallRegionsIntoNearest(
  labels: Int32Array, regions: GradientGroupRegion[], codes: Int32Array, height: number, width: number,
  threshold: number,
): { labels: Int32Array; regions: GradientGroupRegion[] } {
  if (threshold <= 0 || regions.length === 0) return { labels, regions };
  const big = regions.filter((region) => region.pixel_count >= threshold);
  const small = regions.filter((region) => region.pixel_count < threshold);
  if (big.length === 0 || small.length === 0) return { labels, regions };
  const labelOf = new Map(regions.map((region) => [region, regionLabel(labels, height, width, region, false)]));
  const bigCentroids = Float64Array.from(big.flatMap((region) => region.centroid));
  const merged = labels.slice();
  for (const region of small) {
    const label = labelOf.get(region)!;
    if (label === 0) continue;
    const diff = bigCentroids.map((value, index) => value - region.centroid[index % 2]);
    const distances = norm({ data: diff, shape: [big.length, 2] }, 1);
    let nearest = 0;
    for (let index = 1; index < distances.length; index++) if (distances[index] < distances[nearest]) nearest = index;
    const target = labelOf.get(big[nearest])!;
    for (let index = 0; index < labels.length; index++) if (labels[index] === label) merged[index] = target;
  }
  const rebuilt: GradientGroupRegion[] = [];
  for (const region of big) {
    const label = labelOf.get(region)!;
    const xs: number[] = [];
    const ys: number[] = [];
    const regionCodes: number[] = [];
    for (let index = 0; index < merged.length; index++) {
      if (merged[index] !== label) continue;
      xs.push(index % width);
      ys.push(Math.floor(index / width));
      regionCodes.push(codes[index]);
    }
    if (xs.length === 0) continue;
    rebuilt.push({
      region_index: 0,
      pixel_count: xs.length,
      bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs) + 1, Math.max(...ys) + 1],
      centroid: [mean(Float64Array.from(xs)), mean(Float64Array.from(ys))],
      material_breakdown: materialBreakdown(regionCodes),
    });
  }
  rebuilt.sort((a, b) => b.pixel_count - a.pixel_count);
  const ordered = orderRegionsBySpatialAdjacency(rebuilt).map((region, index) => ({ ...region, region_index: index + 1 }));
  return { labels: merged, regions: ordered };
}

// ---------------------------------------------------------------- analysis

/** Find the gradient groups and the region id map. */
export async function analyzeGradientGroupsWithRegionIdMap(input: GradientGroupInput): Promise<GradientGroupsAnalysis> {
  const params = input.params ?? new GradientGroupAnalysisParams();
  const { matchedRgb, quantizedRgb, maskSolid } = input;
  if (matchedRgb.channels !== 3) throw new ValueError("matched_rgb must have shape (H, W, 3)");
  if (quantizedRgb.height !== matchedRgb.height || quantizedRgb.width !== matchedRgb.width ||
    quantizedRgb.channels !== 3) {
    throw new ValueError("quantized_rgb shape must match matched_rgb shape");
  }
  if (maskSolid.height !== matchedRgb.height || maskSolid.width !== matchedRgb.width) {
    throw new ValueError("mask_solid shape must match matched_rgb (H, W)");
  }
  const cv = input.cv ?? await loadOpenCV();
  const { height, width } = matchedRgb;
  const pixels = height * width;
  const solid = Uint8Array.from(maskSolid.data, (value) => (value !== 0 ? 1 : 0));
  const regionIdMap = new Uint32Array(pixels);

  // 1) Source Lab and matched colour codes.
  const sourceLab = pixels > 0 ? rgbToLab(cv, quantizedRgb.data) : new Float64Array(0);
  const codes = new Int32Array(pixels);
  for (let index = 0; index < pixels; index++) {
    codes[index] = matchedRgb.data[index * 3] * 65536 + matchedRgb.data[index * 3 + 1] * 256 + matchedRgb.data[index * 3 + 2];
  }

  // 2) Boundary scan.
  const bandingPairs = adjacentPairStats(codes, sourceLab, solid, height, width)
    .filter((pair) => pair.medianDe <= params.boundary_delta_e && pair.count >= params.min_boundary_pixels);

  // 3) Constrained union-find on the banding pairs.
  const codeCounts = new Map<number, number>();
  for (let index = 0; index < pixels; index++) {
    if (solid[index]) codeCounts.set(codes[index], (codeCounts.get(codes[index]) ?? 0) + 1);
  }
  const uniqueCodes = [...codeCounts.keys()].sort((a, b) => a - b);
  if (uniqueCodes.length === 0) return { groups: [], regionIdMap };
  const codeLab = new Map(uniqueCodes.map((code) => [code, rgbToLab(cv, Uint8Array.from(decodeCode(code)))]));
  const unionFind = new UnionFind(uniqueCodes);
  const clusterMembers = new Map(uniqueCodes.map((code) => [code, [code]]));
  const ordered = [...bandingPairs].sort((a, b) => a.medianDe - b.medianDe || b.count - a.count);
  for (const { codeA: a, codeB: b } of ordered) {
    const ra = unionFind.find(a);
    const rb = unionFind.find(b);
    if (ra === rb) continue;
    const combined = [...clusterMembers.get(ra)!, ...clusterMembers.get(rb)!];
    if (combined.length >= 2) {
      let maximum = -Infinity;
      for (const first of combined) {
        for (const second of combined) {
          const p = codeLab.get(first)!;
          const q = codeLab.get(second)!;
          const [d0, d1, d2] = [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
          maximum = Math.max(maximum, Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2));
        }
      }
      if (maximum > params.max_matched_de) continue;
    }
    unionFind.union(a, b);
    const root = unionFind.find(a);
    clusterMembers.set(root, combined);
    clusterMembers.delete(root === ra ? rb : ra);
  }

  // 4) Groups of at least two material colours.
  const pairKeys = bandingPairs.map((pair) => [pair.codeA, pair.codeB] as const);
  const proto: { group: GradientGroup; labels: Int32Array }[] = [];
  for (const members of unionFind.groups()) {
    if (members.length < 2) continue;
    const ranked = members.map((code) => {
      const rgb = decodeCode(code);
      return { code, hex: hex(rgb), rgb, pixel_count: codeCounts.get(code) ?? 0 };
    }).sort((a, b) => b.pixel_count - a.pixel_count);
    const kept = ranked.filter((colour) => colour.pixel_count >= params.min_material_pixels);
    if (kept.length < 2) continue;
    const keptCodes = new Set(kept.map((colour) => colour.code));
    const groupMask = new Uint8Array(pixels);
    for (let index = 0; index < pixels; index++) groupMask[index] = solid[index] && keptCodes.has(codes[index]) ? 1 : 0;
    let { labels, regions } = splitGroupIntoRegions(cv, groupMask, codes, height, width, params);
    if (params.merge_small_regions && regions.length > 0) {
      ({ labels, regions } = mergeSmallRegionsIntoNearest(labels, regions, codes, height, width, params.small_region_threshold));
    }
    proto.push({
      group: {
        group_index: 0,
        total_pixel_count: kept.reduce((total, colour) => total + colour.pixel_count, 0),
        material_colour_count: kept.length,
        material_colours: kept.map(({ hex: colourHex, rgb, pixel_count }) => ({ hex: colourHex, rgb: [...rgb], pixel_count })),
        representative_hex: kept[0].hex,
        representative_rgb: [...kept[0].rgb],
        boundary_pair_count: pairKeys.filter(([a, b]) => keptCodes.has(a) && keptCodes.has(b)).length,
        regions,
      },
      labels,
    });
  }

  proto.sort((a, b) => b.group.total_pixel_count - a.group.total_pixel_count);
  const groups = proto.map(({ group, labels }, index) => {
    const groupIndex = index + 1;
    for (const region of group.regions) {
      const label = regionLabel(labels, height, width, region, true);
      if (label <= 0) continue;
      const encoded = groupIndex * REGION_ID_ENCODING_MULTIPLIER + region.region_index;
      for (let at = 0; at < pixels; at++) if (labels[at] === label) regionIdMap[at] = encoded;
    }
    return { ...group, group_index: groupIndex };
  });
  return { groups, regionIdMap };
}

/** The gradient groups, by descending pixel count. */
export async function analyzeGradientGroups(input: GradientGroupInput): Promise<GradientGroup[]> {
  return (await analyzeGradientGroupsWithRegionIdMap(input)).groups;
}

/** Plain JSON objects of the groups, with upstream's keys and order. */
export function gradientGroupsToJson(groups: readonly GradientGroup[]): Record<string, unknown>[] {
  return groups.map((group) => ({
    group_index: group.group_index,
    total_pixel_count: group.total_pixel_count,
    material_colour_count: group.material_colour_count,
    material_colours: [...group.material_colours],
    representative_hex: group.representative_hex,
    representative_rgb: [...group.representative_rgb],
    boundary_pair_count: group.boundary_pair_count,
    regions: group.regions.map((region) => ({
      region_index: region.region_index,
      pixel_count: region.pixel_count,
      bbox: [...region.bbox],
      centroid: [...region.centroid],
      material_breakdown: [...region.material_breakdown],
    })),
  }));
}

/**
 * Lowercase hex without "#" of each non-representative colour, mapped to its group's representative. A
 * Map keeps upstream's order, which an object would not for keys made of digits.
 */
export function buildBandingRemapPlan(groups: readonly GradientGroup[]): Map<string, string> {
  const plan = new Map<string, string>();
  for (const group of groups) {
    const target = group.representative_hex.replace(/^#+/, "").toLowerCase();
    for (const colour of group.material_colours) {
      const source = String(colour.hex ?? "").replace(/^#+/, "").toLowerCase();
      if (!source || source === target) continue;
      plan.set(source, target);
    }
  }
  return plan;
}
