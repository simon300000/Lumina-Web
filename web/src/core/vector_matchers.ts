// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_matchers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// MaterialVectorMatcher: the material-archive colour matcher of the vector pipeline (VectorProcessor reads it like
// a LUT-backed LuminaImageProcessor). The members that VectorProcessor reads keep Python's names (lut_path,
// color_mode, lut_rgb, ref_stacks, kdtree, _rgb_to_lab, color_conf, slot_names, preview_colors, layer_count,
// dynamic_layer_info, material_solver_info, exact_lut_index_for_rgb, dynamic_metadata_for_fill, solve_for_fills,
// solve_for_clipped_shapes); see VectorColorMatcher in vector_engine/processor.ts.
//
// Table layout (VectorProcessor and the mesh read these):
// - lut_rgb: { dtype: "uint8", shape: [n, 3], data: Uint8Array }, the solver-matched sRGB of each pre-solved fill;
// - ref_stacks: { dtype: "int32", shape: [n, layer_count], data: Int32Array }, Top2Bottom recipes (column 0 is the
//   visible face, the last column touches the substrate), material indices in the order of `materials`;
// - kdtree: a KDTree over OpenCV's 8-bit Lab of the source fills (row i = source fill i), null while empty.
// Rows are the source fills sorted by (r, g, b); a later solve that adds fills can renumber every row.
//
// The dynamic layer count (_solve_dynamic_for_coverage) uses pipeline/material_dynamic_layers'
// solveDynamicMaterialTargets; a TaskContext given to fromMaterials lets its search use helper Workers.
// Differences: solve_for_fills and solve_for_clipped_shapes are async (the solver lookups are). The parallelism plan
// (resolve_task_parallelism_plan) is not ported: lookups get parallelism 1, which only changes the speed (the
// refinement gives the same result), and effective_parallelism_workers stays 1 (diagnostics). The per-colour DEBUG
// records of solve_for_fills are not written.

import { getLogger } from "../api/structured_logging.ts";
import {
  AttributeError, IndexError, KeyError, PyTypeError, RuntimeError, ValueError,
} from "../engine/errors.ts";
import type { TaskContext } from "../engine/tasks.ts";
import { KDTree } from "../lib/kdtree.ts";
import type { NpyArray } from "../lib/npy.ts";
import { pyFloatValue, pyInt, pyRoundInt } from "../lib/py_builtins.ts";
import type { OpenCV } from "../wasm/opencv.ts";
import { DEFAULT_GRID_RESOLUTION, type ShapedArray } from "./material_cache.ts";
import { type MaterialParams, ensureNotWorseThanSmallerN, type NotWorseStats } from "./material_color_solver.ts";
import { shouldRunCrossNFallback } from "./material_layer_fallback_policy.ts";
import { loadSolverRuntime } from "./material_lut_provider.ts";
import { rgbToLab } from "./pipeline/processing_ops/lut_color_matcher.ts";
import { solveDynamicMaterialTargets } from "./pipeline/material_dynamic_layers.ts";

const log = getLogger("core.vector_matchers");

export const MATERIAL_ARCHIVE_LUT_SENTINEL = "__material_archive__";

export type RgbKey = [number, number, number];
type Uint8Table = Extract<NpyArray, { dtype: "uint8" }>;
type Int32Table = Extract<NpyArray, { dtype: "int32" }>;

/** The part of MaterialSolverCache / MaterialCandidateRuntime that the matcher uses. */
interface SolverRuntime {
  readonly mode: string;
  readonly validCellCount: number;
  lookup(
    cv: OpenCV, targetSrgb: ShapedArray, userMaterials: readonly MaterialParams[],
    options: { hueWeight?: number; neighborCoherence?: number; parallelism?: number },
  ): Promise<[Uint8Array, Int32Array, Float64Array]>;
}

/** `_rgb_to_lab_static`: OpenCV's 8-bit Lab of row-major uint8 RGB ((N, 3) or (H, W, 3)), as float64. */
export function rgbToLabStatic(cv: OpenCV, rgb: Uint8Array): Float64Array {
  return rgbToLab(cv, rgb);
}

const keyText = (key: RgbKey): string => `${key[0]},${key[1]},${key[2]}`;
const compareKeys = (a: RgbKey, b: RgbKey): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const parseKey = (text: string): RgbKey => text.split(",").map(Number) as RgbKey;
/** Python's max(a, b): b only when it is greater. */
const pyMax = (a: number, b: number): number => (b > a ? b : a);
const isDict = (item: unknown): item is Record<string, unknown> =>
  typeof item === "object" && item !== null && !Array.isArray(item) && !ArrayBuffer.isView(item) && !(item instanceof Map);
/** `dict.get(key)`: undefined and null are both None. */
const get = (item: Record<string, unknown>, key: string): unknown => item[key] ?? null;

/** `rgb[i]` of a sequence (list, tuple, array or str). */
function pyIndex(rgb: unknown, index: number): unknown {
  if (typeof rgb === "string") {
    const chars = Array.from(rgb);
    if (index >= chars.length) throw new IndexError("string index out of range");
    return chars[index];
  }
  if (Array.isArray(rgb) || ArrayBuffer.isView(rgb)) {
    const values = rgb as unknown as ArrayLike<unknown>;
    if (index >= values.length) throw new IndexError("list index out of range");
    return values[index];
  }
  if (rgb instanceof Map) {
    if (!rgb.has(index)) throw new KeyError(index);
    return rgb.get(index);
  }
  // A dict (plain object): its keys are strings, so rgb[0] is a KeyError, which upstream does not catch.
  if (isDict(rgb)) throw new KeyError(index);
  throw new PyTypeError("object is not subscriptable");
}

export interface MaterialVectorMatcherOptions {
  materials: readonly MaterialParams[];
  layerCount: number;
  layerHeightMm: number;
  substrate: string;
  slotNames: readonly string[];
  previewColors: Record<number, number[]>;
  colorConf: Record<string, unknown>;
  hueWeight?: number;
  neighborCoherence?: number;
  dynamicLayerCountEnabled?: boolean;
  dynamicMinLayerCount?: number;
  dynamicMaxLayerCount?: number | null;
  dynamicDeltaE00Tolerance?: number;
  backingMaterialIndex?: number;
}

/** Material-archive backed matcher for the vector pipeline. Construct it with `fromMaterials`. */
export class MaterialVectorMatcher {
  readonly cv: OpenCV;
  readonly materials: readonly MaterialParams[];
  layer_count: number;
  readonly layer_height_mm: number;
  readonly substrate: string;
  readonly actual_grid_resolution: number;
  readonly hue_weight: number;
  readonly neighbor_coherence: number;
  readonly dynamic_layer_count_enabled: boolean;
  readonly dynamic_min_layer_count: number;
  readonly dynamic_max_layer_count: number;
  readonly dynamic_delta_e00_tolerance: number;
  readonly backing_material_index: number;
  readonly lut_path = MATERIAL_ARCHIVE_LUT_SENTINEL;
  readonly color_mode = "Material Archive";
  effective_parallelism_workers = 1;
  /** Upstream's AdaptiveParallelismPlan; not ported (see the header). */
  effective_parallelism_plan: null = null;
  /** `_coverage_by_fill`, keyed by "r,g,b". */
  _coverage_by_fill = new Map<string, number>();

  readonly #slotNames: string[];
  readonly #previewColors: Record<number, number[]>;
  readonly #colorConf: Record<string, unknown>;
  /** `_solver_cache`: the MaterialSolverCache or MaterialCandidateRuntime; null with the dynamic layer count. */
  readonly _solver_cache: SolverRuntime | null;
  #cached = new Map<string, { key: RgbKey; matched: Uint8Array; recipe: Int32Array }>();
  #fillLab = new Float64Array(0);
  #matchedRgbs: Uint8Table;
  #recipes: Int32Table;
  #kdtree: KDTree | null = null;
  #exactFillIndices = new Map<string, number>();
  #dynamicLayerInfo: Record<string, unknown> | null = null;
  #materialSolverInfo: Record<string, unknown> | null = null;
  #dynamicMetadataByFill = new Map<string, Record<string, unknown>>();
  /** Helper Workers for the dynamic search (Web only; upstream plans its own threads). */
  #context: TaskContext | undefined;

  /** Use `fromMaterials` for normal construction. */
  constructor(
    cv: OpenCV,
    options: MaterialVectorMatcherOptions & { solverCache?: SolverRuntime | null; actualGridResolution?: number },
  ) {
    const {
      materials, layerCount, layerHeightMm, substrate, slotNames, previewColors, colorConf, solverCache = null,
      actualGridResolution = 0, hueWeight = 0.0, neighborCoherence = 0.5, dynamicLayerCountEnabled = false,
      dynamicMinLayerCount = 5, dynamicMaxLayerCount = null, dynamicDeltaE00Tolerance = 0.5, backingMaterialIndex = 0,
    } = options;
    this.cv = cv;
    this.materials = [...materials];
    this.layer_count = Number(pyInt(layerCount));
    this.layer_height_mm = pyFloatValue(layerHeightMm);
    this.substrate = String(substrate);
    this.#slotNames = [...slotNames];
    this.#previewColors = { ...previewColors };
    this.#colorConf = { ...colorConf };
    this._solver_cache = solverCache;
    this.actual_grid_resolution = Number(pyInt(actualGridResolution));
    this.hue_weight = pyFloatValue(hueWeight);
    this.neighbor_coherence = pyFloatValue(neighborCoherence);
    this.dynamic_layer_count_enabled = Boolean(dynamicLayerCountEnabled);
    this.dynamic_min_layer_count = Number(pyInt(dynamicMinLayerCount));
    this.dynamic_max_layer_count = Number(pyInt(dynamicMaxLayerCount ?? layerCount));
    this.dynamic_delta_e00_tolerance = pyFloatValue(dynamicDeltaE00Tolerance);
    this.backing_material_index = Number(pyInt(backingMaterialIndex));
    // The vector extrusion depth of dynamic recipes is the common physical maximum.
    if (this.dynamic_layer_count_enabled) this.layer_count = this.dynamic_max_layer_count;
    this.#matchedRgbs = { dtype: "uint8", shape: [0, 3], data: new Uint8Array(0) };
    this.#recipes = { dtype: "int32", shape: [0, this.layer_count], data: new Int32Array(0) };
  }

  /**
   * `from_materials()`: resolve the solver runtime (load_solver_runtime: a persisted cache, else a persisted or
   * freshly built candidate runtime), then return the matcher. The dynamic layer count loads nothing. `context`
   * lets a candidate build use helper Workers.
   */
  static async fromMaterials(
    cv: OpenCV, options: MaterialVectorMatcherOptions & { gridResolution: number; context?: TaskContext },
  ): Promise<MaterialVectorMatcher> {
    let cache: SolverRuntime | null = null;
    let actualGrid: number | null = 0;
    if (!options.dynamicLayerCountEnabled) {
      [cache, actualGrid] = await loadSolverRuntime(
        cv, options.materials, Number(pyInt(options.layerCount)), pyFloatValue(options.layerHeightMm),
        String(options.substrate), {
          gridResolution: Number(pyInt(options.gridResolution || DEFAULT_GRID_RESOLUTION)), context: options.context,
        },
      );
      if (cache === null) throw new RuntimeError("No material solver runtime could be built");
    }
    const matcher = new MaterialVectorMatcher(cv, { ...options, solverCache: cache, actualGridResolution: actualGrid ?? 0 });
    matcher.#context = options.context;
    return matcher;
  }

  /** `_rgb_to_lab` (static upstream). */
  _rgb_to_lab(rgb: Uint8Array): Float64Array {
    return rgbToLabStatic(this.cv, rgb);
  }

  /** A shallow copy of the color_conf dict (slots/preview/name/map). */
  get color_conf(): Record<string, unknown> {
    return { ...this.#colorConf };
  }

  get slot_names(): string[] {
    return [...this.#slotNames];
  }

  get preview_colors(): Record<number, number[]> {
    return { ...this.#previewColors };
  }

  /** Solver-matched RGB table, (n, 3) uint8 (see the header). */
  get lut_rgb(): Uint8Table {
    return this.#matchedRgbs;
  }

  /** Top2Bottom recipes, (n, layer_count) int32 (see the header). */
  get ref_stacks(): Int32Table {
    return this.#recipes;
  }

  /** KDTree over the Lab of the pre-solved fills; null until solve_for_fills has added a colour. */
  get kdtree(): KDTree | null {
    return this.#kdtree;
  }

  get dynamic_layer_info(): Record<string, unknown> | null {
    return structuredClone(this.#dynamicLayerInfo);
  }

  get material_solver_info(): Record<string, unknown> | null {
    return structuredClone(this.#materialSolverInfo);
  }

  /** `dynamic_metadata_for_fill()`: exact recipe metadata of one SVG fill, when available. */
  dynamic_metadata_for_fill(rgb: unknown): Record<string, unknown> | null {
    const key = MaterialVectorMatcher.normalizeRgbKey(rgb);
    if (key === null) return null;
    const metadata = this.#dynamicMetadataByFill.get(keyText(key));
    return metadata !== undefined ? structuredClone(metadata) : null;
  }

  /** `exact_lut_index_for_rgb()`: the table row of an exact source fill, or null when it was not pre-solved. */
  exact_lut_index_for_rgb(rgb: unknown): number | null {
    const key = MaterialVectorMatcher.normalizeRgbKey(rgb);
    if (key === null) return null;
    return this.#exactFillIndices.get(keyText(key)) ?? null;
  }

  /**
   * `solve_for_fills()`: pre-solve the new colours among `rgbs` (RGB triples, clipped to 0..255; invalid entries
   * are skipped) with one lookup, then rebuild the tables over every solved fill.
   */
  async solve_for_fills(rgbs: Iterable<unknown>): Promise<void> {
    const newKeys: RgbKey[] = [];
    for (const rgb of rgbs) {
      const key = MaterialVectorMatcher.normalizeRgbKey(rgb);
      if (key === null || this.#cached.has(keyText(key))) continue;
      newKeys.push(key);
    }

    if (this.dynamic_layer_count_enabled) {
      for (const key of newKeys) if (!this._coverage_by_fill.has(keyText(key))) this._coverage_by_fill.set(keyText(key), 1);
      if (this._coverage_by_fill.size) await this.solveDynamicForCoverage();
      return;
    }

    if (newKeys.length) {
      const unique = [...new Map(newKeys.map((key) => [keyText(key), key])).values()].sort(compareKeys);
      const count = unique.length;
      const newArr = Uint8Array.from(unique.flat());
      const runtime = this._solver_cache;
      if (runtime === null) throw new AttributeError("'NoneType' object has no attribute 'lookup'");
      const lookupOptions = { hueWeight: this.hue_weight, neighborCoherence: this.neighbor_coherence, parallelism: 1 };
      let [matched, recipesB2t, deltaE] = await runtime.lookup(
        this.cv, { data: newArr, shape: [count, 3] }, this.materials, lookupOptions);
      let fallbackStats: NotWorseStats | null = null;
      try {
        if (shouldRunCrossNFallback({
          solverPath: "cache", runtime, uniqueColorCount: count, materialCount: this.materials.length,
          layerCount: this.layer_count,
        })) {
          [matched, recipesB2t, deltaE, fallbackStats] = ensureNotWorseThanSmallerN(
            this.cv, newArr, this.materials, matched, recipesB2t, deltaE, {
              targetLayerCount: this.layer_count, layerHeightMm: this.layer_height_mm, substrate: this.substrate,
            });
        }
      } catch (error) {
        if (!(error instanceof ValueError || error instanceof PyTypeError || error instanceof RuntimeError)) throw error;
        log.warning(
          `Not-worse fallback failed for vector material solve (${error.message}); keeping baseline recipes`, {
            event: "material_vector_not_worse_fallback_failed", error_type: error.name, error_message: error.message,
            color_count: count, layer_count: this.layer_count,
          });
      }
      const recipesT2b = this._normalise_recipes(recipesB2t, count);
      const width = count ? recipesT2b.length / count : 0;
      unique.forEach((key, i) => {
        this.#cached.set(keyText(key), {
          key, matched: matched.slice(i * 3, i * 3 + 3), recipe: recipesT2b.slice(i * width, (i + 1) * width),
        });
      });
      log.info(`material vector solve summary: ${count} colors`, {
        event: "material_vector_solve_summary", color_count: count, layer_count: this.layer_count,
        substrate: this.substrate, grid_resolution: this.actual_grid_resolution,
        not_worse_fallback_checked: fallbackStats !== null,
        not_worse_fallback_applied: Boolean(fallbackStats?.applied),
        not_worse_fallback_improved_pixels: fallbackStats ? Math.trunc(fallbackStats.improved_pixels) : 0,
      });
    }
    this.rebuildTables();
  }

  /**
   * `solve_for_clipped_shapes()`: with a fixed layer count, solve_for_fills of each record's match_color (else its
   * color). With the dynamic layer count, the coverage of each fill (geometry area × scale², in mm² × 10⁶) goes to
   * the dynamic solver.
   */
  async solve_for_clipped_shapes(clippedShapes: Iterable<unknown> | null | undefined, { scaleFactor }: { scaleFactor: unknown }): Promise<void> {
    const items = [...(clippedShapes ?? [])];
    const queryOf = (item: Record<string, unknown>) =>
      (get(item, "match_color") !== null ? get(item, "match_color") : get(item, "color"));
    if (!this.dynamic_layer_count_enabled) {
      await this.solve_for_fills(items.filter(isDict).map(queryOf));
      return;
    }

    let scaleSquared: number;
    try {
      scaleSquared = pyMax(0.0, pyFloatValue(scaleFactor) ** 2);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      scaleSquared = 1.0;
    }
    const coverage = new Map<string, number>();
    for (const item of items) {
      if (!isDict(item)) continue;
      const key = MaterialVectorMatcher.normalizeRgbKey(queryOf(item));
      if (key === null) continue;
      const geometry = get(item, "geometry");
      let areaMm2: number;
      try {
        if (geometry === null || typeof geometry !== "object" || !("area" in geometry)) {
          throw new AttributeError("object has no attribute 'area'");
        }
        areaMm2 = pyMax(0.0, pyFloatValue((geometry as { area: unknown }).area) * scaleSquared);
      } catch (error) {
        if (!(error instanceof AttributeError || error instanceof PyTypeError || error instanceof ValueError)) throw error;
        areaMm2 = 0.0;
      }
      if (areaMm2 <= 0.0) continue;
      coverage.set(keyText(key), (coverage.get(keyText(key)) ?? 0.0) + areaMm2);
    }
    // Relative ownership counts for the exact solver's benefit curve, at a stable high-resolution integer scale.
    const coverageScale = 1_000_000;
    this._coverage_by_fill = new Map([...coverage].map(([text, area]) => [parseKey(text), area] as const)
      .sort(([a], [b]) => compareKeys(a, b))
      .map(([key, area]) => [keyText(key), Math.max(1, Number(pyInt(pyRoundInt(area * coverageScale))))]));
    if (!this._coverage_by_fill.size) {
      // Degenerate records (for example zero-area parser artefacts) keep the matcher usable.
      for (const item of items) {
        if (!isDict(item)) continue;
        const key = MaterialVectorMatcher.normalizeRgbKey(queryOf(item));
        if (key !== null && !this._coverage_by_fill.has(keyText(key))) this._coverage_by_fill.set(keyText(key), 1);
      }
    }
    if (this._coverage_by_fill.size) await this.solveDynamicForCoverage();
  }

  /** `_normalize_rgb_key()`: (r, g, b) clipped to 0..255 from int(rgb[i]); null for malformed values. */
  static normalizeRgbKey(rgb: unknown): RgbKey | null {
    const values: number[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        const value = pyInt(pyIndex(rgb, i));
        values.push(Number(value < 0n ? 0n : value > 255n ? 255n : value));
      }
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof IndexError || error instanceof ValueError) return null;
      throw error;
    }
    return values as RgbKey;
  }

  /** `_solve_dynamic_for_coverage()`: refresh the exact dynamic rows from the current coverage map. */
  private async solveDynamicForCoverage(): Promise<void> {
    const orderedKeys = [...this._coverage_by_fill.keys()].map(parseKey).sort(compareKeys);
    const count = orderedKeys.length;
    const uniqueColors = { data: Uint8Array.from(orderedKeys.flat()), shape: [count, 3] };
    const pixelCounts = Float64Array.from(orderedKeys, (key) => this._coverage_by_fill.get(keyText(key))!);
    const [matched, recipes, deltaE, dynamicInfoRaw, solverMeta] = await solveDynamicMaterialTargets(this.cv, {
      uniqueColors, pixelCounts, materials: this.materials, backingMaterialIndex: this.backing_material_index,
      layerHeightMm: this.layer_height_mm, substrate: this.substrate, minLayerCount: this.dynamic_min_layer_count,
      maxLayerCount: this.dynamic_max_layer_count, deltaE00Tolerance: this.dynamic_delta_e00_tolerance,
    }, this.#context);
    const width = recipes.shape[1]!;
    this.#cached = new Map(orderedKeys.map((key, index) => [keyText(key), {
      key, matched: matched.data.slice(index * 3, index * 3 + 3), recipe: recipes.data.slice(index * width, (index + 1) * width),
    }]));
    const dynamicInfo = structuredClone(dynamicInfoRaw);
    dynamicInfo.coverage_source = "native_svg_geometry";
    dynamicInfo.coverage_unit = "square_millimeter_x_1000000";
    dynamicInfo.benefit_curve_scope = "visible_svg_geometry";
    this.#dynamicLayerInfo = dynamicInfo;
    // np.mean / np.max of the selected ΔE00 (0.0 when there is none).
    let sum = 0.0;
    let max = -Infinity;
    for (const value of deltaE.data) {
      sum += value;
      if (value > max || Number.isNaN(value)) max = value;
    }
    this.#materialSolverInfo = {
      path: "dynamic_exact_vector_geometry",
      layer_count: Math.trunc(this.layer_count),
      layer_height_mm: this.layer_height_mm,
      substrate: String(this.substrate),
      unique_color_count: count,
      mean_delta_e: deltaE.data.length ? sum / deltaE.data.length : 0.0,
      max_delta_e: deltaE.data.length ? max : 0.0,
      ...structuredClone(solverMeta),
    };
    this.#dynamicMetadataByFill = new Map();
    const colors = (dynamicInfo as { colors?: unknown }).colors;
    for (const entry of Array.isArray(colors) ? colors : []) {
      if (!isDict(entry)) continue;
      const target = entry.target_srgb;
      if (!Array.isArray(target) || target.length !== 3) continue;
      this.#dynamicMetadataByFill.set(keyText(target.map((value) => Math.trunc(Number(value))) as RgbKey), structuredClone(entry));
    }
    this.rebuildTables();
  }

  /**
   * `_normalise_recipes()`: (rows, n) Bottom2Top recipes to Top2Bottom, padded with the substrate-adjacent material
   * or truncated to layer_count. Returns (rows, layer_count) int32, or an empty array for empty input.
   */
  _normalise_recipes(recipesB2t: ArrayLike<number>, rows: number): Int32Array {
    const L = this.layer_count;
    if (recipesB2t.length === 0) return new Int32Array(0);
    const columns = recipesB2t.length / rows;
    const out = new Int32Array(rows * L);
    for (let r = 0; r < rows; r++) {
      const row = Array.from({ length: columns }, (_v, j) =>
        recipesB2t[r * columns + (columns > 1 ? columns - 1 - j : j)]! | 0);
      for (let j = 0; j < L; j++) out[r * L + j] = j < columns ? row[j]! : row[columns - 1]!;
    }
    return out;
  }

  /** `_rebuild_tables()`: refresh the public arrays and the KDTree from the solved fills. */
  private rebuildTables(): void {
    if (!this.#cached.size) {
      this.#fillLab = new Float64Array(0);
      this.#matchedRgbs = { dtype: "uint8", shape: [0, 3], data: new Uint8Array(0) };
      this.#recipes = { dtype: "int32", shape: [0, this.layer_count], data: new Int32Array(0) };
      this.#kdtree = null;
      this.#exactFillIndices = new Map();
      return;
    }
    const entries = [...this.#cached.values()].sort((a, b) => compareKeys(a.key, b.key));
    const count = entries.length;
    this.#exactFillIndices = new Map(entries.map((entry, index) => [keyText(entry.key), index]));
    const fillRgbs = Uint8Array.from(entries.flatMap((entry) => entry.key));
    // KDTree queries of _match_colors use the Lab of the SVG fill colour.
    this.#fillLab = rgbToLabStatic(this.cv, fillRgbs);
    const matched = new Uint8Array(count * 3);
    entries.forEach((entry, i) => matched.set(entry.matched, i * 3));
    const width = entries[0]!.recipe.length;
    const recipes = new Int32Array(count * width);
    entries.forEach((entry, i) => {
      if (entry.recipe.length !== width) throw new ValueError("all input arrays must have the same shape");
      recipes.set(entry.recipe, i * width);
    });
    this.#matchedRgbs = { dtype: "uint8", shape: [count, 3], data: matched };
    this.#recipes = { dtype: "int32", shape: [count, width], data: recipes };
    this.#kdtree = new KDTree(this.#fillLab);
  }
}
