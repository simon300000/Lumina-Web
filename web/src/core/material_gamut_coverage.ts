// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_gamut_coverage.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// sRGB gamut coverage of a material combination: the share of the Lab cells (cubes `cell_size` ΔE76 wide) that hold
// an sRGB colour and are reached by at least one printable stack, plus the per-colour-group match accuracy (nearest
// printable CIEDE2000 of evenly spaced sRGB targets, from eight Lab neighbours). Colours are flat (N, 3) rows.
// Results are plain objects with upstream's field names; upstream's properties and methods are
// srgbCoveragePercent() and matchAccuracyMeanFor(). Functions that convert colours take OpenCV first.
//
// Upstream's lru_cache of the reference cells (four cell sizes) and of the accuracy targets are module caches here,
// with the same results. The returned reference keys are shared: do not change them (upstream makes them read-only).
// Keys are int64 upstream; here they are exact integers in a Float64Array.
//
// Difference: report_worker_stage (worker diagnostics) is not ported.
import { KeyError, ValueError } from "../engine/errors";
import type { TaskContext } from "../engine/tasks";
import { atan2 } from "../lib/atan2";
import { CKDTree } from "../lib/kdtree";
import { mean } from "../lib/np_reduce";
import { argsortStable, unique, uniqueRows } from "../lib/np_sort";
import { pyRound } from "../lib/py_builtins";
import { degrees, floatMod, hypot } from "../lib/py_math";
import type { OpenCV } from "../wasm/opencv";
import { deltaE2000Pair } from "./colorchecker/color_metrics";
import { describeDynamicLayerCaches, dynamicOverviewIsReady, prepareMissingLayerRuntimes } from "./material_cache_overview";
import { type MaterialSolverCacheDetails, buildColorSetChartDetails } from "./material_cache_visualization";
import {
  MaterialCandidateCacheConfig, type MaterialCandidateRuntime, PREVIEW_SAFE_CANDIDATE_BUDGET,
  buildMaterialCandidateRuntime, loadMaterialCandidateRuntime,
} from "./material_candidate_cache";
import { type MaterialParams, rgbToLab } from "./material_color_solver";
import { DynamicMaterialSolveConfig, loadOrBuildPersistentDynamicCatalog } from "./material_dynamic_solver";
import { PERSISTED_RUNTIME_PROBE_BUDGETS, loadSolverCache } from "./material_lut_provider";

/** Edge length (ΔE76) of one Lab coverage cell. */
export const SRGB_COVERAGE_CELL_SIZE = 5.0;
/** Smallest cell edge whose indices still fit the packed key. */
export const MIN_COVERAGE_CELL_SIZE = 0.5;

// Lab spans L 0..100 and a/b about -128..128, so at MIN_COVERAGE_CELL_SIZE every axis index stays inside
// [-CELL_INDEX_OFFSET, CELL_INDEX_OFFSET) and packed keys never collide.
const CELL_INDEX_OFFSET = 1 << 9;
const CELL_AXIS_SPAN = 1 << 10;

/** sRGB channel step of the accuracy targets (33³ colours). */
export const ACCURACY_TARGET_STEP = 8;

/** Stable labels for the colour groups accuracy is reported for. */
export const ColorGroup = {
  ALL: "all",
  NEUTRAL: "neutral",
  DARK: "dark",
  SKIN: "skin",
  VIVID: "vivid",
} as const;

/** Report order of the colour groups. */
export const COLOR_GROUPS: readonly string[] = [
  ColorGroup.ALL, ColorGroup.NEUTRAL, ColorGroup.DARK, ColorGroup.SKIN, ColorGroup.VIVID,
];

const LOSS_GROUPS = COLOR_GROUPS.filter((group) => group !== ColorGroup.ALL);
const ACCURACY_NEIGHBOR_COUNT = 8;

/** Stable labels for where the evaluated colours came from. */
export const ColorSourceKind = {
  EXHAUSTIVE_CACHE: "exhaustive_cache",
  SAVED_SMART_CACHE: "saved_smart_cache",
  QUICK_SAMPLE: "quick_sample",
  DYNAMIC_CATALOG: "dynamic_catalog",
} as const;

/** Reached and total sRGB reference cells. */
export interface SrgbCoverage {
  reached_cell_count: number;
  reference_cell_count: number;
}

/** `SrgbCoverage.percent`: coverage in percent, rounded to 0.01. */
export function srgbCoveragePercent(coverage: SrgbCoverage): number {
  if (coverage.reference_cell_count <= 0) return 0.0;
  return pyRound((100.0 * coverage.reached_cell_count) / coverage.reference_cell_count, 2);
}

/** Average error of the closest printable colour for one colour group (null when nothing can be printed). */
export interface ColorGroupAccuracy {
  group: string;
  target_count: number;
  mean_delta_e: number | null;
}

/** How closely a colour set can reproduce sRGB, per colour group, and the printable L* range. */
export interface MatchAccuracy {
  /** One entry per COLOR_GROUPS item, in that order. */
  groups: ColorGroupAccuracy[];
  darkest_lightness: number | null;
  lightest_lightness: number | null;
}

/** `MatchAccuracy.mean_for()`: the mean error of `group` (KeyError when there is no such group). */
export function matchAccuracyMeanFor(accuracy: MatchAccuracy, group: string): number | null {
  for (const entry of accuracy.groups) if (entry.group === group) return entry.mean_delta_e;
  throw new KeyError(group);
}

/** The candidate colours behind a coverage figure. */
export interface GamutColorSource {
  /** One of ColorSourceKind. */
  kind: string;
  /** Candidate cap per layer count, null when the source is not budget-bound. */
  candidate_budget: number | null;
  /** Every possible layer stack was evaluated (an exact figure, not a sampled lower bound). */
  is_complete: boolean;
  /** Loaded from storage instead of computed for this request. */
  was_cached: boolean;
}

/** Coverage when recipes may use at most `layer_count` colour layers. */
export interface LayerCapCoverage {
  layer_count: number;
  coverage: SrgbCoverage;
}

/** Coverage, provenance and chart data for one combination. */
export interface GamutCoverageResult {
  coverage: SrgbCoverage;
  accuracy: MatchAccuracy;
  color_count: number;
  source: GamutColorSource;
  /** Dynamic mode only: coverage per maximum layer cap. */
  layer_cap_coverage: LayerCapCoverage[];
  chart_details: MaterialSolverCacheDetails;
}

/** What is lost when one material is removed. */
export interface MaterialContribution {
  material_index: number;
  coverage_without: SrgbCoverage;
  /** Baseline percent minus `coverage_without` percent. */
  drop_percent: number;
  accuracy_without: MatchAccuracy;
  /** Colour group whose mean error rises most (null when nothing can be printed without the material). */
  largest_loss_group: string | null;
  largest_loss_delta_e: number | null;
}

/** Per-material contributions measured with one consistent method. */
export interface GamutContributionResult {
  layer_count: number;
  baseline: SrgbCoverage;
  baseline_accuracy: MatchAccuracy;
  is_complete: boolean;
  contributions: MaterialContribution[];
}

/** `_cell_keys()`: packed cell keys of Lab rows (N, 3). */
function cellKeys(lab: ArrayLike<number>, cellSize: number, start = 0, end = lab.length / 3): Float64Array {
  const keys = new Float64Array(end - start);
  for (let row = start; row < end; row++) {
    const l = Math.floor(lab[row * 3]! / cellSize) + CELL_INDEX_OFFSET;
    const a = Math.floor(lab[row * 3 + 1]! / cellSize) + CELL_INDEX_OFFSET;
    const b = Math.floor(lab[row * 3 + 2]! / cellSize) + CELL_INDEX_OFFSET;
    keys[row - start] = (l * CELL_AXIS_SPAN + a) * CELL_AXIS_SPAN + b;
  }
  return keys;
}

const referenceCache = new Map<number, Float64Array>();
const REFERENCE_CACHE_SIZE = 4;

/**
 * `srgb_reference_cell_keys()`: sorted keys of every Lab cell that holds an sRGB colour. All 256³ colours are
 * converted in 256 slices. Cached for the last four cell sizes; the array is shared and must not be changed.
 */
export function srgbReferenceCellKeys(cv: OpenCV, cellSize: number = SRGB_COVERAGE_CELL_SIZE): Float64Array {
  const cached = referenceCache.get(cellSize);
  if (cached !== undefined) {
    referenceCache.delete(cellSize);
    referenceCache.set(cellSize, cached);
    return cached;
  }
  if (!Number.isFinite(cellSize) || cellSize < MIN_COVERAGE_CELL_SIZE) {
    throw new ValueError(`cell_size must be finite and at least ${MIN_COVERAGE_CELL_SIZE}`);
  }
  const slices: Float64Array[] = [];
  let total = 0;
  const rgb = new Uint8Array(65_536 * 3);
  for (let green = 0; green < 256; green++) {
    for (let blue = 0; blue < 256; blue++) {
      rgb[(green * 256 + blue) * 3 + 1] = green;
      rgb[(green * 256 + blue) * 3 + 2] = blue;
    }
  }
  for (let red = 0; red < 256; red++) {
    for (let row = 0; row < 65_536; row++) rgb[row * 3] = red;
    const keys = unique(cellKeys(rgbToLab(cv, rgb), cellSize)).values;
    slices.push(keys);
    total += keys.length;
  }
  const all = new Float64Array(total);
  let offset = 0;
  for (const keys of slices) {
    all.set(keys, offset);
    offset += keys.length;
  }
  const reference = unique(all).values;
  referenceCache.set(cellSize, reference);
  if (referenceCache.size > REFERENCE_CACHE_SIZE) referenceCache.delete(referenceCache.keys().next().value!);
  return reference;
}

/** Index of `key` in sorted `keys`, or -1. */
function findSorted(keys: Float64Array, key: number): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid]! < key) lo = mid + 1;
    else hi = mid;
  }
  return lo < keys.length && keys[lo] === key ? lo : -1;
}

/** `measure_srgb_coverage()`: how many sRGB reference cells the (N, 3) uint8 colours reach. */
export function measureSrgbCoverage(
  cv: OpenCV, srgb: ArrayLike<number>, { cellSize = SRGB_COVERAGE_CELL_SIZE }: { cellSize?: number } = {},
): SrgbCoverage {
  const reference = srgbReferenceCellKeys(cv, cellSize);
  const colors = srgb instanceof Uint8Array ? srgb : Uint8Array.from(srgb);
  if (colors.length === 0) return { reached_cell_count: 0, reference_cell_count: reference.length };
  const keys = unique(cellKeys(rgbToLab(cv, colors), cellSize)).values;
  let reached = 0;
  for (const key of keys) if (findSorted(reference, key) >= 0) reached++;
  return { reached_cell_count: reached, reference_cell_count: reference.length };
}

/** `_measure_layer_cap_coverage()`: coverage for every layer cap from the shortest layer count of each colour. */
function measureLayerCapCoverage(
  cv: OpenCV, lab: Float64Array, minimumCounts: ArrayLike<number>, minLayer: number, maxLayer: number,
): LayerCapCoverage[] {
  const reference = srgbReferenceCellKeys(cv);
  const firstLayer = new Int16Array(reference.length).fill(maxLayer + 1);
  const keys = cellKeys(lab, SRGB_COVERAGE_CELL_SIZE);
  for (let row = 0; row < keys.length; row++) {
    const position = findSorted(reference, keys[row]!);
    if (position >= 0 && minimumCounts[row]! < firstLayer[position]!) firstLayer[position] = minimumCounts[row]!;
  }
  const caps: LayerCapCoverage[] = [];
  for (let cap = minLayer; cap <= maxLayer; cap++) {
    let reached = 0;
    for (const layer of firstLayer) if (layer <= cap) reached++;
    caps.push({ layer_count: cap, coverage: { reached_cell_count: reached, reference_cell_count: reference.length } });
  }
  return caps;
}

/**
 * `color_group_masks()`: Lab rows (N, 3) in each colour group, as 0/1 (groups may overlap). neutral: C* < 8;
 * dark: L* < 30; skin: L* 35–85, hue 25°–65°, C* 10–40; vivid: C* > 60.
 */
export function colorGroupMasks(lab: ArrayLike<number>): Record<string, Uint8Array> {
  const rows = lab.length / 3;
  const masks: Record<string, Uint8Array> = {};
  for (const group of COLOR_GROUPS) masks[group] = new Uint8Array(rows);
  for (let row = 0; row < rows; row++) {
    const lightness = lab[row * 3]!;
    const a = lab[row * 3 + 1]!;
    const b = lab[row * 3 + 2]!;
    const chroma = hypot(a, b);
    const hue = floatMod(degrees(atan2(b, a)), 360.0);
    masks[ColorGroup.ALL]![row] = 1;
    masks[ColorGroup.NEUTRAL]![row] = Number(chroma < 8.0);
    masks[ColorGroup.DARK]![row] = Number(lightness < 30.0);
    masks[ColorGroup.SKIN]![row] = Number(
      lightness > 35.0 && lightness < 85.0 && hue > 25.0 && hue < 65.0 && chroma > 10.0 && chroma < 40.0);
    masks[ColorGroup.VIVID]![row] = Number(chroma > 60.0);
  }
  return masks;
}

let accuracyTargets: { lab: Float64Array; masks: Record<string, Uint8Array> } | null = null;

/** `_accuracy_targets()`: Lab of the 33³ sRGB targets and their group masks (cached). */
function getAccuracyTargets(cv: OpenCV): { lab: Float64Array; masks: Record<string, Uint8Array> } {
  if (accuracyTargets !== null) return accuracyTargets;
  const steps: number[] = [];
  for (let value = 0; value < 256; value += ACCURACY_TARGET_STEP) steps.push(value);
  if (steps.at(-1) !== 255) steps.push(255);
  const grid = new Uint8Array(steps.length ** 3 * 3);
  let index = 0;
  for (const r of steps) for (const g of steps) for (const b of steps) grid.set([r, g, b], 3 * index++);
  const lab = rgbToLab(cv, grid);
  accuracyTargets = { lab, masks: colorGroupMasks(lab) };
  return accuracyTargets;
}

/** `_unique_colors()`: np.unique of (N, 3) uint8 rows (lexicographic order). */
function uniqueColors(srgb: ArrayLike<number>): Uint8Array {
  const colors = srgb instanceof Uint8Array ? srgb : Uint8Array.from(srgb);
  return colors.length ? uniqueRows(colors, 3).values : colors;
}

const countOnes = (mask: Uint8Array) => mask.reduce((total, value) => total + value, 0);

/** `_measure_match_accuracy_lab()`: accuracy of the colours with Lab rows `colorLab`, in their given order. */
function measureMatchAccuracyLab(cv: OpenCV, colorLab: Float64Array): MatchAccuracy {
  const { lab: targetLab, masks } = getAccuracyTargets(cv);
  const colorRows = colorLab.length / 3;
  if (colorRows === 0) {
    return {
      groups: COLOR_GROUPS.map((group) => ({ group, target_count: countOnes(masks[group]!), mean_delta_e: null })),
      darkest_lightness: null,
      lightest_lightness: null,
    };
  }
  const targetRows = targetLab.length / 3;
  const neighborCount = Math.min(ACCURACY_NEIGHBOR_COUNT, colorRows);
  const nearest = new CKDTree(colorLab).query(targetLab, neighborCount).indices;
  const deltaE = new Float64Array(targetRows);
  for (let t = 0; t < targetRows; t++) {
    let best = Infinity;
    for (let j = 0; j < neighborCount; j++) {
      const c = nearest[t * neighborCount + j]! * 3;
      const value = deltaE2000Pair(
        targetLab[t * 3]!, targetLab[t * 3 + 1]!, targetLab[t * 3 + 2]!, colorLab[c]!, colorLab[c + 1]!, colorLab[c + 2]!);
      if (Number.isNaN(value)) {
        best = NaN;
        break;
      }
      if (value < best) best = value;
    }
    deltaE[t] = best;
  }
  const groups = COLOR_GROUPS.map((group): ColorGroupAccuracy => {
    const mask = masks[group]!;
    const count = countOnes(mask);
    if (count === 0) return { group, target_count: count, mean_delta_e: null };
    const selected = new Float64Array(count);
    let n = 0;
    for (let t = 0; t < targetRows; t++) if (mask[t]) selected[n++] = deltaE[t]!;
    return { group, target_count: count, mean_delta_e: pyRound(mean(selected), 2) };
  });
  let darkest = Infinity;
  let lightest = -Infinity;
  for (let row = 0; row < colorRows; row++) {
    const lightness = colorLab[row * 3]!;
    if (lightness < darkest) darkest = lightness;
    if (lightness > lightest) lightest = lightness;
  }
  return { groups, darkest_lightness: pyRound(darkest, 1), lightest_lightness: pyRound(lightest, 1) };
}

/**
 * `measure_match_accuracy()`: each evenly spaced sRGB target scored with the smallest CIEDE2000 of its nearest
 * printable colours in Lab; the mean per colour group, with the darkest and lightest printable L*.
 */
export function measureMatchAccuracy(cv: OpenCV, srgb: ArrayLike<number>): MatchAccuracy {
  const colors = uniqueColors(srgb);
  return measureMatchAccuracyLab(cv, colors.length ? rgbToLab(cv, colors) : new Float64Array(0));
}

/** `_largest_loss()`: the group whose mean error rises most (first of equal rises) and that rise. */
function largestLoss(baseline: MatchAccuracy, without: MatchAccuracy): [string | null, number | null] {
  let best: [string, number] | null = null;
  for (const group of LOSS_GROUPS) {
    const before = matchAccuracyMeanFor(baseline, group);
    if (before === null) continue;
    const after = matchAccuracyMeanFor(without, group);
    if (after === null) continue;
    const loss = pyRound(after - before, 2);
    if (best === null || loss > best[1]) best = [group, loss];
  }
  return best === null ? [null, null] : best;
}

const stackSpaceSize = (materialCount: number, layerCount: number) =>
  BigInt(Math.trunc(materialCount)) ** BigInt(Math.trunc(layerCount));

/** `_runtime_is_complete()`: the runtime holds every stack of its layer count. */
function runtimeIsComplete(runtime: MaterialCandidateRuntime, materialCount: number): boolean {
  const rows = runtime.validCellCount;
  const layerCount = rows > 0 ? runtime.candidateRecipes.length / rows : runtime.layerCount;
  return BigInt(rows) >= stackSpaceSize(materialCount, layerCount);
}

function quickSampleRuntime(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
  context?: TaskContext,
): Promise<MaterialCandidateRuntime> {
  return buildMaterialCandidateRuntime(cv, {
    materials, layerCount: Math.trunc(layerCount), layerHeightMm, substrate: String(substrate),
    config: MaterialCandidateCacheConfig.previewSafe(),
  }, context);
}

/** `_load_fixed_layer_colors()`: colours in the order fixed-layer conversion resolves them. */
async function loadFixedLayerColors(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
  cacheRoot: string | null, context?: TaskContext,
): Promise<[Uint8Array, GamutColorSource]> {
  const [solverCache] = await loadSolverCache(materials, layerCount, layerHeightMm, substrate, { cacheRoot });
  if (solverCache !== null) {
    const uniform = solverCache.uniformAchievedSrgb.data;
    const colors = new Uint8Array(solverCache.achievedSrgb.length + uniform.length);
    colors.set(solverCache.achievedSrgb);
    for (let i = 0; i < uniform.length; i++) colors[solverCache.achievedSrgb.length + i] = uniform[i]!;
    return [colors, {
      kind: ColorSourceKind.EXHAUSTIVE_CACHE, candidate_budget: null, is_complete: solverCache.isExact, was_cached: true,
    }];
  }
  for (const budget of PERSISTED_RUNTIME_PROBE_BUDGETS) {
    const runtime = await loadMaterialCandidateRuntime(materials, layerCount, layerHeightMm, substrate, {
      candidateBudget: Math.trunc(budget), cacheRoot,
    });
    if (runtime !== null) {
      return [runtime.achievedSrgb, {
        kind: ColorSourceKind.SAVED_SMART_CACHE, candidate_budget: Math.trunc(budget),
        is_complete: runtimeIsComplete(runtime, materials.length), was_cached: true,
      }];
    }
  }
  const runtime = await quickSampleRuntime(cv, materials, layerCount, layerHeightMm, substrate, context);
  return [runtime.achievedSrgb, {
    kind: ColorSourceKind.QUICK_SAMPLE, candidate_budget: PREVIEW_SAFE_CANDIDATE_BUDGET,
    is_complete: runtimeIsComplete(runtime, materials.length), was_cached: false,
  }];
}

function chartDetails(
  cv: OpenCV, srgb: Uint8Array,
  { layerCount, layerHeightMm, substrate, maxPoints, lab }: {
    layerCount: number; layerHeightMm: number; substrate: string; maxPoints: number; lab?: ArrayLike<number>;
  },
): MaterialSolverCacheDetails {
  const labValues = lab ?? (srgb.length ? rgbToLab(cv, srgb) : new Float32Array(0));
  return buildColorSetChartDetails(srgb, labValues, {
    metadata: { layer_count: Math.trunc(layerCount), layer_height_mm: layerHeightMm, substrate: String(substrate) },
    maxPoints,
  });
}

export interface GamutOptions {
  /** Chart point cap. */
  maxPoints?: number;
  /** Upstream's `cache_root` (see defaultCacheDirectory in core/material_cache.ts). */
  cacheRoot?: string | null;
  /** Lets candidate runtime builds use helper Workers. */
  context?: TaskContext;
}

/**
 * `compute_fixed_layer_gamut()`: coverage of a fixed-layer combination from the colours fixed-layer conversion uses
 * (exhaustive cache, then the largest saved smart cache, then a quick 1M-candidate sample that is not saved).
 */
export async function computeFixedLayerGamut(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { maxPoints = 8000, cacheRoot = null, context }: GamutOptions = {},
): Promise<GamutCoverageResult> {
  const [srgb, source] = await loadFixedLayerColors(
    cv, materials, layerCount, layerHeightMm, substrate, cacheRoot, context);
  const colors = uniqueColors(srgb);
  return {
    coverage: measureSrgbCoverage(cv, colors),
    accuracy: measureMatchAccuracy(cv, colors),
    color_count: colors.length / 3,
    source,
    layer_cap_coverage: [],
    chart_details: chartDetails(cv, colors, { layerCount, layerHeightMm, substrate, maxPoints }),
  };
}

/**
 * `compute_dynamic_layer_gamut()`: coverage of a dynamic layer range from the padded catalog dynamic conversion
 * uses (building and saving it when missing), with the coverage of every layer cap.
 */
export async function computeDynamicLayerGamut(
  cv: OpenCV, materials: readonly MaterialParams[], backingIndex: number, layerHeightMm: number, substrate: string,
  minLayerCount: number, maxLayerCount: number, { maxPoints = 8000, cacheRoot = null, context }: GamutOptions = {},
): Promise<GamutCoverageResult> {
  const config = new DynamicMaterialSolveConfig(Math.trunc(minLayerCount), Math.trunc(maxLayerCount), 0.0);
  const overview = await describeDynamicLayerCaches(
    materials, backingIndex, layerHeightMm, substrate, config.min_layer_count, config.max_layer_count, { cacheRoot });
  if (!dynamicOverviewIsReady(overview)) {
    await prepareMissingLayerRuntimes(cv, materials, layerHeightMm, substrate, overview, { cacheRoot, context });
  }
  const loaded = await loadOrBuildPersistentDynamicCatalog(
    cv, materials, Math.trunc(backingIndex), layerHeightMm, String(substrate), config,
    { cacheRoot, colorsOnly: true, context },
  );
  const catalog = loaded.catalog;
  const colors = catalog.score_srgb;
  const rows = colors.length / 3;
  const layerCaps = measureLayerCapCoverage(
    cv, catalog.score_lab, catalog.minimum_actual_layer_counts, config.min_layer_count, config.max_layer_count);
  let fullSpace = 0n;
  for (let layers = config.min_layer_count; layers <= config.max_layer_count; layers++) {
    fullSpace += stackSpaceSize(materials.length, layers);
  }
  const source: GamutColorSource = {
    kind: ColorSourceKind.DYNAMIC_CATALOG,
    candidate_budget: overview.candidate_budget,
    is_complete: BigInt(loaded.candidate_count_before_dedup) >= fullSpace,
    was_cached: dynamicOverviewIsReady(overview) && loaded.cache_hit,
  };
  // Match the existing lexicographic RGB order for KD-tree distance ties.
  const packed = new Float64Array(rows);
  for (let row = 0; row < rows; row++) packed[row] = colors[row * 3]! * 65_536 + colors[row * 3 + 1]! * 256 + colors[row * 3 + 2]!;
  const order = argsortStable(packed);
  const orderedLab = new Float64Array(rows * 3);
  order.forEach((row, i) => orderedLab.set(catalog.score_lab.subarray(row * 3, row * 3 + 3), i * 3));
  const accuracy = measureMatchAccuracyLab(cv, orderedLab);
  return {
    coverage: layerCaps.at(-1)!.coverage,
    accuracy,
    color_count: rows,
    source,
    layer_cap_coverage: layerCaps,
    chart_details: chartDetails(cv, colors, {
      layerCount: config.max_layer_count, layerHeightMm, substrate, maxPoints, lab: catalog.score_lab,
    }),
  };
}

/**
 * `compute_material_contributions()`: what each material adds, by removing it in turn. Every comparison, the
 * baseline included, uses the same quick 1M sample, so the results are comparable.
 */
export async function computeMaterialContributions(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { context }: { context?: TaskContext } = {},
): Promise<GamutContributionResult> {
  const baselineRuntime = await quickSampleRuntime(cv, materials, layerCount, layerHeightMm, substrate, context);
  const baseline = measureSrgbCoverage(cv, baselineRuntime.achievedSrgb);
  const baselineAccuracy = measureMatchAccuracy(cv, baselineRuntime.achievedSrgb);
  let isComplete = runtimeIsComplete(baselineRuntime, materials.length);

  const contributions: MaterialContribution[] = [];
  for (let index = 0; index < materials.length; index++) {
    const remaining = materials.filter((_material, position) => position !== index);
    let colorsWithout: Uint8Array;
    if (remaining.length) {
      const runtime = await quickSampleRuntime(cv, remaining, layerCount, layerHeightMm, substrate, context);
      colorsWithout = runtime.achievedSrgb;
      isComplete = isComplete && runtimeIsComplete(runtime, remaining.length);
    } else {
      colorsWithout = new Uint8Array(0);
    }
    const without = measureSrgbCoverage(cv, colorsWithout);
    const accuracyWithout = measureMatchAccuracy(cv, colorsWithout);
    const [lossGroup, lossDeltaE] = largestLoss(baselineAccuracy, accuracyWithout);
    contributions.push({
      material_index: index,
      coverage_without: without,
      drop_percent: pyRound(srgbCoveragePercent(baseline) - srgbCoveragePercent(without), 2),
      accuracy_without: accuracyWithout,
      largest_loss_group: lossGroup,
      largest_loss_delta_e: lossDeltaE,
    });
  }
  return {
    layer_count: Math.trunc(layerCount),
    baseline,
    baseline_accuracy: baselineAccuracy,
    is_complete: isComplete,
    contributions,
  };
}
