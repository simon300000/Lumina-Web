// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_cache_visualization.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// LUT-details-shaped chart payloads (Lab a*/b*, RGB projection, Lab 3-D points and the a*/b* hull) for a solver
// cache, a candidate runtime or any colour set. Payloads are plain objects with upstream's field names; tuples are
// arrays. Colours are flat (N, 3) rows.
//
// Difference: report_worker_stage (worker diagnostics) is not ported.
import { roundDecimals } from "../lib/np_round";
import { uniqueRows } from "../lib/np_sort";
import { pyIntNumber, pyRound } from "../lib/py_builtins";
import { type JsonValue, PyFloat } from "../lib/python_json";
import { type AxisRange, LutDetailService, type LutCoverageStats, type LutPlotPoint, type LutPlotPoint3D } from "./lut_details/service";
import type { MaterialCandidateRuntime } from "./material_candidate_cache";

/** Aggregated visualization payload for one solver cache (the chart fields of LutDetails). */
export interface MaterialSolverCacheDetails {
  palette_hash: string;
  layer_count: number;
  layer_height_mm: number;
  substrate: string;
  grid_resolution: number;
  valid_cell_count: number;
  total_cell_count: number;
  coverage_stats: LutCoverageStats;
  lab_points: LutPlotPoint[];
  lab_points_3d: LutPlotPoint3D[];
  lab_hull: [number, number][];
  rgb_points: LutPlotPoint[];
}

/** Aggregated visualization payload for one hybrid candidate runtime. */
export interface MaterialSolverRuntimeDetails extends MaterialSolverCacheDetails {
  candidate_budget: number;
  candidate_count: number;
}

/** What build_material_cache_details reads: a MaterialSolverCache, a candidate runtime or a plain view. */
export interface MaterialDetailsArrayView {
  /** (N, 3) colours (read as float32 like upstream; values are 0–255 integers). */
  readonly achievedSrgb: ArrayLike<number>;
  /** (N, 3) Lab (read as float32). */
  readonly achievedLab: ArrayLike<number>;
  readonly metadata: unknown;
}

const round6 = (value: number) => pyRound(value, 6);

/** isinstance(value, (int, float)) (bool is an int) as a number, else null. */
function pyRealValue(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof PyFloat) return value.value;
  return null;
}

/** `_axis_range()` of column `column` of (N, 3) float32 rows; NaN like np.min. */
function axisRange(values: Float32Array, column: number): AxisRange {
  if (values.length === 0) return { min: 0.0, max: 0.0 };
  let min = Infinity;
  let max = -Infinity;
  for (let index = column; index < values.length; index += 3) {
    const value = values[index]!;
    if (Number.isNaN(value)) return { min: NaN, max: NaN };
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { min: round6(min), max: round6(max) };
}

type Point = [number, number];

/** `_monotone_hull()` of lexicographically sorted points. */
function monotoneHull(sorted: readonly Point[]): Point[] {
  if (sorted.length <= 2) return sorted.map(([x, y]) => [x, y]);
  const cross = (o: Point, a: Point, b: Point) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const scan = (rows: readonly Point[]): Point[] => {
    const boundary: Point[] = [];
    for (const point of rows) {
      while (boundary.length >= 2 && cross(boundary.at(-2)!, boundary.at(-1)!, point) <= 0) boundary.pop();
      boundary.push(point);
    }
    return boundary;
  };
  return [...scan(sorted).slice(0, -1), ...scan([...sorted].reverse()).slice(0, -1)];
}

/** np.unique(points, axis=0) of float64 (x, y) rows, as points. */
function uniquePoints(values: Float64Array): Point[] {
  const unique = uniqueRows(values, 2).values;
  const points: Point[] = [];
  for (let i = 0; i < unique.length; i += 2) points.push([unique[i]!, unique[i + 1]!]);
  return points;
}

/**
 * `_compute_lab_hull()`: the (a*, b*) hull of float32 Lab rows (N, 3), reduced block by block (`blockRows` rows of
 * rounded unique points at a time). Empty when there are fewer than three distinct points.
 */
export function computeLabHull(lab: Float32Array, { blockRows = 65_536 }: { blockRows?: number } = {}): [number, number][] {
  const rows = lab.length / 3;
  let hull: Point[] = [];
  const distinct = new Set<string>();
  for (let start = 0; start < rows; start += blockRows) {
    const end = Math.min(rows, start + blockRows);
    const block = new Float64Array((end - start) * 2);
    for (let row = start; row < end; row++) {
      block[(row - start) * 2] = lab[row * 3 + 1]!;
      block[(row - start) * 2 + 1] = lab[row * 3 + 2]!;
    }
    // NumPy returns unique rows in the same lexicographic order as the chain.
    const points = uniquePoints(roundDecimals(block, 6));
    if (distinct.size < 3) for (const [x, y] of points.slice(0, 3)) distinct.add(`${x + 0},${y + 0}`);
    const local = monotoneHull(points);
    if (hull.length) {
      const combined = new Float64Array((hull.length + local.length) * 2);
      [...hull, ...local].forEach(([x, y], i) => {
        combined[i * 2] = x;
        combined[i * 2 + 1] = y;
      });
      hull = monotoneHull(uniquePoints(combined));
    } else {
      hull = local;
    }
  }
  if (distinct.size < 3) return [];
  return hull.map(([x, y]) => [round6(x), round6(y)]);
}

const hex2 = (value: number) => Math.trunc(value).toString(16).toUpperCase().padStart(2, "0");

/** `_coerce_total_cells()`: metadata total_cell_count when positive, else grid ** 3, else 0. */
function coerceTotalCells(metadata: Record<string, unknown>, gridResolution: number): number {
  const raw = pyRealValue(metadata.total_cell_count);
  if (raw !== null && raw > 0) return Math.trunc(raw);
  if (gridResolution > 0) return Math.trunc(gridResolution) ** 3;
  return 0;
}

/** `_downsample_points()`: the row indices kept by a uniform stride when there are more than `maxPoints`. */
function downsampleIndices(count: number, maxPoints: number): number[] {
  if (maxPoints <= 0 || count <= maxPoints) return Array.from({ length: count }, (_v, i) => i);
  const stride = Math.max(1, Math.floor(count / maxPoints));
  const indices: number[] = [];
  for (let i = 0; i < count && indices.length < maxPoints; i += stride) indices.push(i);
  return indices;
}

const isDict = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !ArrayBuffer.isView(value)
  && !(value instanceof PyFloat);

/** `build_material_cache_details()`: the chart payload of a solver cache (or any MaterialDetailsArrayView). */
export function buildMaterialCacheDetails(
  cache: MaterialDetailsArrayView,
  { paletteHash, gridResolution, maxPoints = 8000 }: { paletteHash: string; gridResolution: number; maxPoints?: number },
): MaterialSolverCacheDetails {
  let rgbFull = Float32Array.from(cache.achievedSrgb);
  let labFull = Float32Array.from(cache.achievedLab);
  if (rgbFull.length === 0 || labFull.length === 0) {
    // Empty cache: still a well-formed payload so the frontend shows its empty state.
    rgbFull = new Float32Array(0);
    labFull = new Float32Array(0);
  }
  const rgbRows = rgbFull.length / 3;
  const indices = downsampleIndices(rgbRows, maxPoints);

  const coverageStats: LutCoverageStats = {
    entry_count: rgbRows,
    plotted_point_count: indices.length,
    l_range: axisRange(labFull, 0),
    a_range: axisRange(labFull, 1),
    b_range: axisRange(labFull, 2),
    r_range: axisRange(rgbFull, 0),
    g_range: axisRange(rgbFull, 1),
    b_rgb_range: axisRange(rgbFull, 2),
  };

  // zip(lab, rgb, strict=False): the Lab and colour rows that both exist.
  const pairs = indices.filter((row) => row < labFull.length / 3).length;
  const color = (row: number): [number, number, number] =>
    [Math.trunc(rgbFull[row * 3]!), Math.trunc(rgbFull[row * 3 + 1]!), Math.trunc(rgbFull[row * 3 + 2]!)];
  const hexColor = (row: number) => `#${color(row).map(hex2).join("")}`;
  const labPoints: LutPlotPoint[] = [];
  const labPoints3d: LutPlotPoint3D[] = [];
  for (let index = 0; index < pairs; index++) {
    const row = indices[index]!;
    labPoints.push({
      x: round6(labFull[row * 3 + 1]!), y: round6(labFull[row * 3 + 2]!), hex_color: hexColor(row), rgb: color(row),
      label: `${index + 1}`,
    });
  }
  for (let index = 0; index < pairs; index++) {
    const row = indices[index]!;
    labPoints3d.push({
      l: round6(labFull[row * 3]!), a: round6(labFull[row * 3 + 1]!), b: round6(labFull[row * 3 + 2]!),
      hex_color: hexColor(row), rgb: color(row), label: `${index + 1}`,
    });
  }
  const sampled = new Uint8Array(indices.length * 3);
  indices.forEach((row, i) => sampled.set(color(row), i * 3));
  const projected = LutDetailService.projectRgbPoints(sampled);
  const rgbPoints: LutPlotPoint[] = indices.map((row, index) => ({
    x: round6(projected[index * 2]!), y: round6(projected[index * 2 + 1]!), hex_color: hexColor(row), rgb: color(row),
    label: `${index + 1}`,
  }));

  const metadata = isDict(cache.metadata) ? cache.metadata : {};
  const layerCountRaw = pyRealValue(metadata.layer_count);
  const layerHeightRaw = pyRealValue(metadata.layer_height_mm);
  const substrateRaw = metadata.substrate;
  return {
    palette_hash: paletteHash,
    layer_count: layerCountRaw === null ? 0 : Math.trunc(layerCountRaw),
    layer_height_mm: layerHeightRaw === null ? 0.0 : layerHeightRaw,
    substrate: typeof substrateRaw === "string" ? substrateRaw : "white",
    grid_resolution: Math.trunc(gridResolution),
    valid_cell_count: rgbRows,
    total_cell_count: coerceTotalCells(metadata, gridResolution),
    coverage_stats: coverageStats,
    lab_points: labPoints,
    lab_points_3d: labPoints3d,
    lab_hull: computeLabHull(labFull),
    rgb_points: rgbPoints,
  };
}

/** `build_color_set_chart_details()`: the chart payload of any colour set with its Lab values. */
export function buildColorSetChartDetails(
  srgb: ArrayLike<number>, lab: ArrayLike<number>,
  { metadata, maxPoints = 8000, gridResolution = 64 }: {
    metadata: Record<string, unknown>; maxPoints?: number; gridResolution?: number;
  },
): MaterialSolverCacheDetails {
  return buildMaterialCacheDetails(
    { achievedSrgb: srgb, achievedLab: lab, metadata: { ...metadata } },
    { paletteHash: "", gridResolution: Math.trunc(gridResolution), maxPoints: Math.trunc(maxPoints) },
  );
}

/** `build_material_runtime_details()`: the chart payload of a candidate runtime, with its budget and count. */
export function buildMaterialRuntimeDetails(
  runtime: MaterialCandidateRuntime, { maxPoints = 8000 }: { maxPoints?: number } = {},
): MaterialSolverRuntimeDetails {
  const metadata: Record<string, JsonValue> = { ...(isDict(runtime.metadata) ? runtime.metadata : {}) };
  const get = (key: string, fallback: JsonValue): JsonValue => (Object.hasOwn(metadata, key) ? metadata[key]! : fallback);
  const candidateBudget = pyIntNumber(get("candidate_budget", runtime.validCellCount));
  const candidateCount = pyIntNumber(get("candidate_count", runtime.validCellCount));
  metadata.total_cell_count = candidateBudget;
  const gridResolution = pyIntNumber(get("lab_grid_resolution", get("grid_resolution", 64)));
  const details = buildMaterialCacheDetails(
    { achievedSrgb: runtime.achievedSrgb, achievedLab: runtime.achievedLab, metadata },
    { paletteHash: runtime.paletteHash, gridResolution, maxPoints },
  );
  return {
    palette_hash: details.palette_hash,
    layer_count: details.layer_count,
    layer_height_mm: details.layer_height_mm,
    substrate: details.substrate,
    grid_resolution: details.grid_resolution,
    valid_cell_count: details.valid_cell_count,
    total_cell_count: details.total_cell_count,
    candidate_budget: candidateBudget,
    candidate_count: candidateCount,
    coverage_stats: details.coverage_stats,
    lab_points: details.lab_points,
    lab_points_3d: details.lab_points_3d,
    lab_hull: details.lab_hull,
    rgb_points: details.rgb_points,
  };
}
