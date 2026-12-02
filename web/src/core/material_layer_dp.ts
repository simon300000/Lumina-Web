// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_layer_dp.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Layer-by-layer dynamic-programming recipe generator for deep stacks.
 *
 * Every Beer-Lambert layer is an affine map on the colour below it, and the substrate is fixed, so the
 * colour after n layers decides what the remaining layers can reach. Stacks are built bottom-up, and after
 * every layer the partial stacks that fall into the same small Lab cell are merged. The state count is
 * bounded by the reachable Lab cells instead of M ** n. When several stacks share a cell, the one with the
 * fewest material changes is kept, then the earliest one. Returned colours are exact forward-model colours.
 */

import { ValueError } from "../engine/errors.ts";
import { COLOR_RGB2LAB, type OpenCV } from "../wasm/opencv.ts";
import { type MaterialParams, linearToSrgbFloat } from "./material_color_solver.ts";

/** Lab cell edge used to merge partial stacks. */
export const DEFAULT_STATE_CELL_LAB = 0.5;
/** Upper bound on surviving partial stacks per layer; the cell is coarsened when it is exceeded. */
export const DEFAULT_MAX_STATES = 4_000_000;

const CELL_GROWTH = 1.26; // ~2**(1/3): halves the state count per step in 3-D
const CANDIDATE_CHUNK = 2_000_000;
const KEY_SIZE = 2 ** 21; // 21 bits per axis
const DENSE_SELECTION_MIN_CANDIDATES = 65_536;
const DENSE_SELECTION_MAX_CELLS = 8_000_000;

export type RecipeDtype = "uint8" | "uint16" | "int32";
const DTYPES = {
  uint8: { type: Uint8Array, max: 255 },
  uint16: { type: Uint16Array, max: 65535 },
  int32: { type: Int32Array, max: 2 ** 31 - 1 },
} as const;
type RecipeArray = Uint8Array | Uint16Array | Int32Array;

export interface LayerDpResult {
  /** (K, N) bottom-to-top material indices, of `recipeDtype`. */
  recipes: RecipeArray;
  recipeDtype: RecipeDtype;
  /** (K, 3) exact forward-model linear RGB. */
  linearRgb: Float64Array;
  /** (K,) material changes per recipe (int16). */
  switchCounts: Int16Array;
  /** The Lab merge-cell edge that was used last. */
  stateCellLab: number;
  /** The surviving states after each layer. */
  statesPerLayer: readonly number[];
}

/** `LayerDpResult.metadata()`. */
export function layerDpMetadata(result: LayerDpResult): Record<string, unknown> {
  return {
    algorithm: "layer_dp",
    state_cell_lab: result.stateCellLab,
    state_count: result.switchCounts.length,
    states_per_layer: [...result.statesPerLayer],
  };
}

/** The state before the final clipping of the colours, which a deeper build can continue. */
interface LayerDpState {
  colors: Float64Array;
  recipes: RecipeArray;
  switches: Int16Array;
  cell: number;
  statesPerLayer: readonly number[];
  dtype: RecipeDtype;
}

function toResult(state: LayerDpState): LayerDpResult {
  return {
    recipes: state.recipes,
    recipeDtype: state.dtype,
    linearRgb: state.colors.map((value) => Math.min(1, Math.max(0, value))),
    switchCounts: state.switches,
    stateCellLab: state.cell,
    statesPerLayer: state.statesPerLayer,
  };
}

/** float32 Lab of linear colours: sRGB as float32, then OpenCV's conversion. */
function linearToLab(cv: OpenCV, linear: Float64Array): Float32Array {
  const srgb = Float32Array.from(linearToSrgbFloat(linear));
  return cv.cvtColor({ data: srgb, height: srgb.length / 3, width: 1, channels: 3 }, COLOR_RGB2LAB).data as Float32Array;
}

/**
 * The cell of each Lab colour, as two exact numbers: the L index, and the a and b indices. Together they
 * order like upstream's packed int64 key. NumPy computes in float32 here, with `1 / cell` as float32.
 */
function cellKeys(lab: Float32Array, cell: number): [Float64Array, Float64Array] {
  const f = Math.fround;
  const inv = f(1 / cell);
  const count = lab.length / 3;
  const high = new Float64Array(count);
  const low = new Float64Array(count);
  const clip = (value: number, low: number, top: number): number => (value < low ? low : value > top ? top : value);
  for (let i = 0; i < count; i++) {
    const l = Math.floor(f(clip(lab[i * 3], 0, 100) * inv)) % KEY_SIZE;
    const a = Math.floor(f(f(clip(lab[i * 3 + 1], -128, 128) + 128) * inv)) % KEY_SIZE;
    const b = Math.floor(f(f(clip(lab[i * 3 + 2], -128, 128) + 128) * inv)) % KEY_SIZE;
    high[i] = l;
    low[i] = a * KEY_SIZE + b;
  }
  return [high, low];
}

/** Per occupied cell, in key order: the candidate with the fewest switches, then the earliest. */
function cellWinners([high, low]: [Float64Array, Float64Array], switches: Int16Array): Int32Array {
  const n = high.length;
  if (n >= DENSE_SELECTION_MIN_CANDIDATES) {
    const axes = [high, low.map((value) => Math.floor(value / KEY_SIZE)), low.map((value) => value % KEY_SIZE)];
    const minima = axes.map((axis) => axis.reduce((a, b) => Math.min(a, b), Infinity));
    const widths = axes.map((axis, at) => axis.reduce((a, b) => Math.max(a, b), -Infinity) - minima[at] + 1);
    const cellCount = widths[0] * widths[1] * widths[2];
    if (cellCount <= Math.min(n, DENSE_SELECTION_MAX_CELLS)) {
      const best = new Float64Array(cellCount).fill(Infinity);
      for (let i = 0; i < n; i++) {
        const cellIndex = ((axes[0][i] - minima[0]) * widths[1] + axes[1][i] - minima[1]) * widths[2] + axes[2][i] - minima[2];
        const rank = switches[i] * n + i;
        if (rank < best[cellIndex]) best[cellIndex] = rank;
      }
      const winners: number[] = [];
      for (const rank of best) if (rank !== Infinity) winners.push(rank % n);
      return Int32Array.from(winners);
    }
  }
  const order = Array.from({ length: n }, (_, i) => i)
    .sort((a, b) => high[a] - high[b] || low[a] - low[b] || switches[a] - switches[b] || a - b);
  const winners: number[] = [];
  for (let at = 0; at < n; at++) {
    const i = order[at];
    if (at === 0 || high[i] !== high[order[at - 1]] || low[i] !== low[order[at - 1]]) winners.push(i);
  }
  return Int32Array.from(winners);
}

function substrateLinear(substrate: string): number {
  const normalized = substrate.toLowerCase();
  if (normalized === "white") return 1;
  if (normalized === "black") return 0;
  throw new ValueError("substrate must be 'white' or 'black'");
}

export interface LayerDpOptions {
  stateCellLab?: number;
  maxStates?: number;
  recipeDtype?: RecipeDtype;
  progressCallback?: ((fraction: number, info: { layer: number; states: number; cell: number }) => void) | null;
}

function generateState(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
  options: LayerDpOptions, prefix: LayerDpState | null = null,
): LayerDpState {
  const { stateCellLab = DEFAULT_STATE_CELL_LAB, maxStates = DEFAULT_MAX_STATES, recipeDtype = "uint8" } = options;
  if (materials.length === 0) throw new ValueError("materials must not be empty");
  if (layerCount <= 0) throw new ValueError("layer_count must be positive");
  if (stateCellLab <= 0) throw new ValueError("state_cell_lab must be positive");
  if (maxStates < materials.length) throw new ValueError("max_states must be at least the material count");
  const { type, max } = DTYPES[recipeDtype];
  if (materials.length - 1 > max) throw new ValueError("recipe_dtype cannot hold every material index");

  const m = materials.length;
  const a = new Float64Array(m * 3);
  const b = new Float64Array(m * 3);
  materials.forEach((material, index) => {
    for (let c = 0; c < 3; c++) {
      a[index * 3 + c] = Math.exp(-material.k[c] * layerHeightMm);
      b[index * 3 + c] = material.E[c] * (1.0 - a[index * 3 + c]);
    }
  });

  let colors: Float64Array;
  let recipes: RecipeArray;
  let switches: Int16Array;
  let cell: number;
  const statesPerLayer: number[] = [];
  if (prefix === null) {
    colors = new Float64Array(3).fill(substrateLinear(substrate));
    recipes = new type(0);
    switches = new Int16Array(1);
    cell = stateCellLab;
  } else {
    ({ colors, recipes, switches, cell } = prefix);
    statesPerLayer.push(...prefix.statesPerLayer);
  }

  for (let depth = statesPerLayer.length; depth < layerCount; depth++) {
    const states = colors.length / 3;
    const total = states * m;
    const candidateSwitches = new Int16Array(total);
    if (depth > 0) {
      for (let parent = 0; parent < states; parent++) {
        const last = recipes[parent * depth + depth - 1];
        for (let material = 0; material < m; material++) {
          candidateSwitches[parent * m + material] = switches[parent] + (last !== material ? 1 : 0);
        }
      }
    }
    const candidateLab = new Float32Array(total * 3);
    const parentsPerChunk = Math.max(1, Math.floor(CANDIDATE_CHUNK / m));
    for (let start = 0; start < states; start += parentsPerChunk) {
      const end = Math.min(start + parentsPerChunk, states);
      const next = new Float64Array((end - start) * m * 3);
      for (let parent = start; parent < end; parent++) {
        for (let material = 0; material < m; material++) {
          for (let c = 0; c < 3; c++) {
            next[((parent - start) * m + material) * 3 + c] = colors[parent * 3 + c] * a[material * 3 + c] + b[material * 3 + c];
          }
        }
      }
      candidateLab.set(linearToLab(cv, next), start * m * 3);
    }

    let winners: Int32Array;
    for (;;) {
      winners = cellWinners(cellKeys(candidateLab, cell), candidateSwitches);
      if (winners.length <= maxStates) break;
      cell *= CELL_GROWTH;
    }

    const nextColors = new Float64Array(winners.length * 3);
    const nextRecipes = new type(winners.length * (depth + 1));
    const nextSwitches = new Int16Array(winners.length);
    winners.forEach((winner, row) => {
      const parent = Math.floor(winner / m);
      const material = winner % m;
      for (let c = 0; c < 3; c++) {
        nextColors[row * 3 + c] = a[material * 3 + c] * colors[parent * 3 + c] + b[material * 3 + c];
      }
      if (depth > 0) nextRecipes.set(recipes.subarray(parent * depth, (parent + 1) * depth), row * (depth + 1));
      nextRecipes[row * (depth + 1) + depth] = material;
      nextSwitches[row] = candidateSwitches[winner];
    });
    colors = nextColors;
    recipes = nextRecipes;
    switches = nextSwitches;
    statesPerLayer.push(winners.length);
    options.progressCallback?.((depth + 1) / layerCount, { layer: depth + 1, states: winners.length, cell });
  }
  return { colors, recipes, switches, cell, statesPerLayer, dtype: recipeDtype };
}

/** Generate diverse recipes of exactly `layerCount` layers. Rows are sorted by their Lab cell. */
export function generateLayerDpRecipes(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  options: LayerDpOptions = {},
): LayerDpResult {
  return toResult(generateState(cv, materials, layerCount, layerHeightMm, substrate, options));
}

// ---------------------------------------------------------------- in-process memo

const MEMO_MAX_ENTRIES = 4;
const MEMO_MAX_PREFIX_BYTES = 64 * 1024 ** 2;
const memo = new Map<string, LayerDpResult>();
let memoPrefix: [key: string, state: LayerDpState] | null = null;

function memoKey(
  materials: readonly MaterialParams[], layerHeightMm: number, substrate: string, cell: number, maxStates: number,
  dtype: RecipeDtype,
): string {
  return JSON.stringify([materials.map((material) => [[...material.E], [...material.k]]), layerHeightMm, substrate, cell, maxStates, dtype]);
}

/** Memoize exact depths, and continue from a compatible shallower result. */
export function generateLayerDpRecipesCached(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  options: Omit<LayerDpOptions, "progressCallback"> = {},
): LayerDpResult {
  const { stateCellLab = DEFAULT_STATE_CELL_LAB, maxStates = DEFAULT_MAX_STATES, recipeDtype = "uint8" } = options;
  const key = memoKey(materials, layerHeightMm, substrate, stateCellLab, maxStates, recipeDtype);
  const resultKey = `${key}|${layerCount}`;
  const hit = memo.get(resultKey);
  if (hit !== undefined) {
    memo.delete(resultKey);
    memo.set(resultKey, hit);
    return hit;
  }
  const prefix = memoPrefix !== null && memoPrefix[0] === key && memoPrefix[1].statesPerLayer.length < layerCount
    ? memoPrefix[1] : null;
  const state = generateState(cv, materials, layerCount, layerHeightMm, substrate, options, prefix);
  const result = toResult(state);
  memo.set(resultKey, result);
  while (memo.size > MEMO_MAX_ENTRIES) memo.delete(memo.keys().next().value!);
  const prefixBytes = state.colors.byteLength + state.recipes.byteLength + state.switches.byteLength;
  if (prefixBytes <= MEMO_MAX_PREFIX_BYTES &&
    (memoPrefix === null || memoPrefix[0] !== key || memoPrefix[1].statesPerLayer.length < layerCount)) {
    // Keep the continuation independent of the returned arrays.
    memoPrefix = [key, { ...state, recipes: state.recipes.slice(), switches: state.switches.slice() }];
  }
  return result;
}

export function clearLayerDpMemo(): void {
  memo.clear();
  memoPrefix = null;
}
