// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/recipe_order.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { ValueError } from "../engine/errors";
import type { NpyArray } from "../lib/npy";
import { formatFixed, pyFloatValue, pyIntNumber, pyRoundInt } from "../lib/py_builtins";

/** A (height, width, layers) array of material numbers. */
export type MaterialMatrix = Extract<
  NpyArray,
  { dtype: "int8" | "uint8" | "int16" | "uint16" | "int32" | "uint32" | "int64" | "uint64" }
>;
/** A (height, width) array; nonzero is solid. */
export type SolidMask = Extract<NpyArray, { dtype: "bool" | "uint8" }>;

const toList = (recipe: ArrayLike<number>): number[] => Array.from(recipe, pyIntNumber);

/** int(round(value)), which fails for NaN and infinity. */
const roundToInt = (value: number): number => (Number.isFinite(value) ? pyRoundInt(value) : pyIntNumber(value));

export function normalizeLayerOrder(value: string | null, fallback = "Top2Bottom"): string {
  return value === "Top2Bottom" || value === "Bottom2Top" ? value : fallback;
}

/** Converts a recipe between layer orders. Unknown orders count as Top2Bottom. */
export function convertRecipeBetweenOrders(
  recipe: ArrayLike<number>,
  sourceOrder: string | null,
  targetOrder: string | null,
): number[] {
  const list = toList(recipe);
  return normalizeLayerOrder(sourceOrder) === normalizeLayerOrder(targetOrder) ? list : list.reverse();
}

export function normalizeRecipeToInternalOrder(
  recipe: ArrayLike<number>,
  layerOrder: string | null,
  internalOrder = "Bottom2Top",
): number[] {
  return convertRecipeBetweenOrders(recipe, layerOrder, internalOrder);
}

/** Repeats or merges layers to match another layer height. */
export function expandRecipeByLayerHeight(
  recipe: ArrayLike<number>,
  sourceLayerHeightMm: number,
  targetLayerHeightMm: number,
  sourceOrder: string | null = "Top2Bottom",
  targetOrder: string | null = null,
  eps = 1e-3,
): number[] {
  const ordered = targetOrder ? convertRecipeBetweenOrders(recipe, sourceOrder, targetOrder) : toList(recipe);
  if (Math.abs(sourceLayerHeightMm - targetLayerHeightMm) <= eps) return ordered;
  if (sourceLayerHeightMm <= 0 || targetLayerHeightMm <= 0) throw new ValueError("layer height must be positive");

  if (sourceLayerHeightMm > targetLayerHeightMm) {
    const exact = sourceLayerHeightMm / targetLayerHeightMm;
    const ratio = roundToInt(exact);
    if (ratio <= 0 || Math.abs(exact - ratio) > eps) {
      throw new ValueError("source/target layer height ratio is not integral");
    }
    return ordered.flatMap((value) => new Array<number>(ratio).fill(value));
  }

  const exact = targetLayerHeightMm / sourceLayerHeightMm;
  const ratio = roundToInt(exact);
  if (ratio <= 0 || Math.abs(exact - ratio) > eps) {
    throw new ValueError("target/source layer height ratio is not integral");
  }
  if (ordered.length % ratio !== 0) throw new ValueError("recipe length is not divisible by collapse ratio");
  const collapsed: number[] = [];
  for (let begin = 0; begin < ordered.length; begin += ratio) {
    for (let i = begin + 1; i < begin + ratio; i++) {
      if (ordered[i] !== ordered[begin]) {
        throw new ValueError("cannot collapse recipe with mixed channels in one target layer");
      }
    }
    collapsed.push(ordered[begin]);
  }
  return collapsed;
}

/** The key of a predictive mode, such as `0.08x5`. */
export function buildModeKey(layerHeightMm: number | string, colorLayers: number | string): string {
  return `${formatFixed(pyFloatValue(layerHeightMm), 2)}x${pyIntNumber(colorLayers)}`;
}

/** Truncates a recipe, or fills its backing side with the base channel. */
export function padRecipeToLayerCount(
  recipe: ArrayLike<number>,
  targetLayers: number,
  baseChannelIdx: number,
  layerOrder: string | null = "Top2Bottom",
): number[] {
  const list = toList(recipe);
  // Like Python, slice() counts negative numbers from the end
  if (list.length >= targetLayers) return list.slice(0, targetLayers);
  const filler = new Array<number>(targetLayers - list.length).fill(pyIntNumber(baseChannelIdx));
  return normalizeLayerOrder(layerOrder) === "Top2Bottom" ? [...list, ...filler] : [...filler, ...list];
}

/**
 * Adds backing layers: the base channel inside `maskSolid` and air (-1) outside. Unsigned matrices become
 * int32. A matrix that already has enough layers is returned itself. `layerOrder` is not normalized.
 */
export function padMaterialMatrixLayers(
  materialMatrix: MaterialMatrix,
  targetLayers: number,
  baseChannelIdx: number,
  layerOrder: string,
  maskSolid: SolidMask | null = null,
): MaterialMatrix {
  const [height, width, layers] = materialMatrix.shape;
  if (layers >= targetLayers) return materialMatrix;
  if (maskSolid && (maskSolid.shape.length !== 2 || maskSolid.shape[0] !== height || maskSolid.shape[1] !== width)) {
    throw new ValueError("mask_solid shape does not match material_matrix spatial shape");
  }
  const base = pyIntNumber(baseChannelIdx);
  const shape = [height, width, targetLayers];
  const size = height * width * targetLayers;
  const padding = targetLayers - layers;
  const padFirst = layerOrder === "Bottom2Top";

  const fill = <T extends number | bigint>(
    source: ArrayLike<T>,
    out: { [index: number]: T; fill(value: T, start: number, end: number): unknown },
    convert: (value: number) => T,
  ): void => {
    const air = convert(-1);
    const solid = convert(base);
    for (let pixel = 0, from = 0, to = 0; pixel < height * width; pixel++, to += targetLayers) {
      const start = padFirst ? to : to + layers;
      out.fill(maskSolid && !maskSolid.data[pixel] ? air : solid, start, start + padding);
      for (let layer = 0, at = padFirst ? to + padding : to; layer < layers; layer++) out[at + layer] = source[from++];
    }
  };

  switch (materialMatrix.dtype) {
    case "int64": {
      const data = new BigInt64Array(size);
      fill(materialMatrix.data, data, BigInt);
      return { dtype: "int64", shape, data };
    }
    case "uint64": {
      // Keeps the lowest 32 bits, like astype(np.int32)
      const data = new Int32Array(size);
      fill(Int32Array.from(materialMatrix.data, (value) => Number(BigInt.asIntN(32, value))), data, Number);
      return { dtype: "int32", shape, data };
    }
    case "int8": {
      const data = new Int8Array(size);
      fill(materialMatrix.data, data, Number);
      return { dtype: "int8", shape, data };
    }
    case "int16": {
      const data = new Int16Array(size);
      fill(materialMatrix.data, data, Number);
      return { dtype: "int16", shape, data };
    }
    default: {
      // int32, or a smaller or equal unsigned type; uint32 wraps like astype(np.int32)
      const data = new Int32Array(size);
      fill<number>(materialMatrix.data, data, Number);
      return { dtype: "int32", shape, data };
    }
  }
}
