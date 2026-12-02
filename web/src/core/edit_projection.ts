// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/edit_projection.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// The preview grid is an editing coordinate system, not generated geometry. This module maps its pixel centres
// onto a fresh analysis grid, so that only the user's own changes are replayed after the size changed.
import { ValueError } from "../engine/errors";
import { type NdArray, copyArray } from "./ndarray";
import { type MaterialMatrix, padMaterialMatrixLayers } from "./recipe_order";

export const MAX_EDIT_PROJECTION_PIXELS = 64_000_000;

type GridShape = readonly [height: number, width: number];
type Writable = { [index: number]: number | bigint };
type Mask = NdArray<"bool">;
/** A mask. As with `np.asarray(x, dtype=bool)`, every value except 0 is true. */
type MaskLike = NdArray;

function validateGridShape(shape: readonly number[], label: string): [number, number] {
  if (shape.length !== 2) throw new ValueError(`${label} grid must contain exactly two dimensions`);
  const [height, width] = shape.map(Math.trunc);
  if (height <= 0 || width <= 0) throw new ValueError(`${label} grid dimensions must be positive`);
  return [height, width];
}

const size = (shape: readonly number[]): number => shape.reduce((a, b) => a * b, 1);
const sameShape = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);
const isTrue = (value: number | bigint): boolean => value !== 0 && value !== 0n;
// The numbers and bigints of two integer arrays are compared by value, as NumPy does.
const differs = (a: number | bigint, b: number | bigint): boolean =>
  typeof a === typeof b ? a !== b : BigInt(a) !== BigInt(b);

/** An empty array with the dtype of `array`. */
function emptyLike<T extends NdArray>(array: T, shape: number[]): T {
  const type = array.data.constructor as new (length: number) => T["data"];
  return { dtype: array.dtype, shape, data: new type(size(shape)) } as T;
}

const emptyMask = ([height, width]: GridShape): Mask => ({
  dtype: "bool", shape: [height, width], data: new Uint8Array(height * width),
});

/** Maps the edited pixels of a preview to a new grid, using the nearest pixel centre. */
export class EditProjectionGrid {
  readonly sourceShape: [number, number];
  readonly targetShape: [number, number];
  readonly maxTargetPixels: number;

  constructor(sourceShape: GridShape, targetShape: GridShape, maxTargetPixels = MAX_EDIT_PROJECTION_PIXELS) {
    this.sourceShape = validateGridShape(sourceShape, "source");
    this.targetShape = validateGridShape(targetShape, "target");
    this.maxTargetPixels = Math.trunc(maxTargetPixels);
    if (this.maxTargetPixels <= 0) throw new ValueError("maximum projected pixel count must be positive");
    if (this.targetShape[0] * this.targetShape[1] > this.maxTargetPixels) {
      throw new ValueError("target edit projection grid exceeds the safety limit");
    }
  }

  static axisIndices(sourceSize: number, targetSize: number): Float64Array {
    const indices = new Float64Array(targetSize);
    for (let i = 0; i < targetSize; i++) {
      indices[i] = Math.min(Math.trunc(((i + 0.5) * sourceSize) / targetSize), sourceSize - 1);
    }
    return indices;
  }

  private checkSource(values: NdArray): void {
    if (values.shape.length < 2 || !sameShape(values.shape.slice(0, 2), this.sourceShape)) {
      throw new ValueError("projection input does not match the declared source grid");
    }
  }

  private checkTargetSolid(solid: MaskLike): void {
    if (!sameShape(solid.shape, this.targetShape)) {
      throw new ValueError("target solid mask does not match the target grid");
    }
  }

  /** Call `visit` with each target pixel and its source pixel, row by row. */
  private forEachPixel(visit: (target: number, source: number) => void): void {
    const rows = EditProjectionGrid.axisIndices(this.sourceShape[0], this.targetShape[0]);
    const columns = EditProjectionGrid.axisIndices(this.sourceShape[1], this.targetShape[1]);
    let target = 0;
    for (const row of rows) {
      const start = row * this.sourceShape[1];
      for (const column of columns) visit(target++, start + column);
    }
  }

  /** Project the first two axes and keep the others. If both grids are equal, this returns `values` itself. */
  project<T extends NdArray>(values: T): T {
    this.checkSource(values);
    if (sameShape(this.sourceShape, this.targetShape)) return values;
    const tail = values.shape.slice(2);
    const result = emptyLike(values, [...this.targetShape, ...tail]);
    const depth = size(tail);
    const [from, to] = [values.data as ArrayLike<number | bigint>, result.data as Writable];
    this.forEachPixel((target, source) => {
      for (let k = 0; k < depth; k++) to[target * depth + k] = from[source * depth + k];
    });
    return result;
  }

  /** Project a mask. With `targetSolid`, keep only solid pixels. The result is always a new array. */
  projectMask(sourceMask: MaskLike, targetSolid: MaskLike | null = null): Mask {
    this.checkSource(sourceMask);
    const depth = size(sourceMask.shape.slice(2));
    const projected = emptyMask(this.targetShape);
    if (depth !== 1 || sourceMask.shape.length !== 2) throw new Error("projectMask needs a two-dimensional mask");
    if (targetSolid) this.checkTargetSolid(targetSolid);
    this.forEachPixel((target, source) => {
      if (isTrue(sourceMask.data[source]) && (!targetSolid || isTrue(targetSolid.data[target]))) {
        projected.data[target] = 1;
      }
    });
    return projected;
  }

  /** The projected values of the selected target pixels only: (count, …other axes). */
  sampleTargetMask<T extends NdArray>(values: T, targetMask: MaskLike): T {
    this.checkSource(values);
    if (!sameShape(targetMask.shape, this.targetShape)) {
      throw new ValueError("target mask does not match the target grid");
    }
    let count = 0;
    for (const value of targetMask.data) if (isTrue(value)) count += 1;
    const tail = values.shape.slice(2);
    const result = emptyLike(values, [count, ...tail]);
    const depth = size(tail);
    const [from, to] = [values.data as ArrayLike<number | bigint>, result.data as Writable];
    let next = 0;
    this.forEachPixel((target, source) => {
      if (!isTrue(targetMask.data[target])) return;
      for (let k = 0; k < depth; k++) to[next++] = from[source * depth + k];
    });
    return result;
  }

  /** The source pixels whose values differ from the original analysis. */
  sourceChangeMask(edited: NdArray, pristine: NdArray, sourceSolid: MaskLike | null = null): Mask {
    if (!sameShape(edited.shape, pristine.shape)) {
      throw new ValueError("edited and pristine artifacts must use one shape");
    }
    if (edited.shape.length < 2 || !sameShape(edited.shape.slice(0, 2), this.sourceShape)) {
      throw new ValueError("edit artifacts do not match the source grid");
    }
    if (sourceSolid && !sameShape(sourceSolid.shape, this.sourceShape)) {
      throw new ValueError("source solid mask does not match the source grid");
    }
    const changed = emptyMask(this.sourceShape);
    const depth = size(edited.shape.slice(2));
    for (let pixel = 0; pixel < changed.data.length; pixel++) {
      if (sourceSolid && !isTrue(sourceSolid.data[pixel])) continue;
      for (let k = pixel * depth; k < (pixel + 1) * depth; k++) {
        if (differs(edited.data[k], pristine.data[k])) {
          changed.data[pixel] = 1;
          break;
        }
      }
    }
    return changed;
  }

  /** The solid target pixels of the user's changes. */
  projectChangeMask(
    edited: NdArray,
    pristine: NdArray,
    { sourceSolid = null, targetSolid = null }: { sourceSolid?: MaskLike | null; targetSolid?: MaskLike | null } = {},
  ): Mask {
    return this.projectMask(this.sourceChangeMask(edited, pristine, sourceSolid), targetSolid);
  }

  /**
   * Copy only the user's changes. All other pixels keep the values of the fresh analysis. Returns the result
   * and the mask of changed pixels. With `reuseFresh`, the result is written into `fresh`.
   */
  replay<T extends NdArray>(
    edited: NdArray,
    pristine: NdArray,
    fresh: T,
    solids: { sourceSolid: MaskLike; targetSolid: MaskLike },
    reuseFresh = false,
  ): [result: T, changed: Mask] {
    if (
      !sameShape(fresh.shape.slice(0, 2), this.targetShape) || !sameShape(fresh.shape.slice(2), edited.shape.slice(2))
    ) {
      throw new ValueError("fresh analysis does not match the projected edit values");
    }
    const changed = this.projectChangeMask(edited, pristine, solids);
    const result = reuseFresh ? fresh : copyArray(fresh);
    const depth = size(edited.shape.slice(2));
    const write = (convert: (value: number | bigint) => number | bigint): void => {
      const to = result.data as Writable;
      this.forEachPixel((target, source) => {
        if (!changed.data[target]) return;
        for (let k = 0; k < depth; k++) to[target * depth + k] = convert(edited.data[source * depth + k]);
      });
    };
    // Like NumPy's assignment, integers that do not fit keep their lowest bits. Typed arrays do the same.
    if (result.data instanceof BigInt64Array || result.data instanceof BigUint64Array) write(BigInt);
    else write((value) => (typeof value === "bigint" ? Number(BigInt.asIntN(32, value)) : value));
    return [result, changed];
  }

  /**
   * Add backing layers to all matrices before comparing them, then keep the layers of the output. Restoring a
   * project keeps all saved layers. Generation asks for its own depth, which never changes the saved state.
   */
  replayMaterials(
    edited: MaterialMatrix,
    pristine: MaterialMatrix,
    fresh: MaterialMatrix,
    options: {
      sourceSolid: Mask;
      targetSolid: Mask;
      baseChannelIdx: number;
      layerOrder: string;
      targetLayers: number;
    },
  ): [result: MaterialMatrix, changed: Mask] {
    const { sourceSolid, targetSolid, baseChannelIdx, layerOrder, targetLayers } = options;
    const layers = Math.max(edited.shape[2], pristine.shape[2], fresh.shape[2], targetLayers);
    const align = (matrix: MaterialMatrix, solid: Mask): MaterialMatrix =>
      padMaterialMatrixLayers(matrix, layers, baseChannelIdx, layerOrder, solid);
    const alignedEdited = align(edited, sourceSolid);
    const alignedPristine = align(pristine, sourceSolid);
    const alignedFresh = align(fresh, targetSolid);
    // A padded matrix is already a copy, so it does not need to be copied again.
    const [result, changed] = this.replay(
      alignedEdited, alignedPristine, alignedFresh, { sourceSolid, targetSolid }, alignedFresh !== fresh,
    );
    return [sliceLayers(result, layerOrder === "Bottom2Top" ? [-targetLayers] : [0, targetLayers]), changed];
  }
}

/** `matrix[..., start:end]` as a new array, or the matrix itself if it keeps all layers. */
function sliceLayers(matrix: MaterialMatrix, range: [start: number, end?: number]): MaterialMatrix {
  const [height, width, layers] = matrix.shape;
  // slice() treats negative numbers and -0 like Python does.
  const kept = Array.from({ length: layers }, (_, layer) => layer).slice(...range);
  if (kept.length === layers) return matrix;
  const result = emptyLike(matrix, [height, width, kept.length]);
  const [from, to] = [matrix.data as ArrayLike<number | bigint>, result.data as Writable];
  let next = 0;
  for (let start = 0; start < from.length; start += layers) for (const layer of kept) to[next++] = from[start + layer];
  return result;
}
