// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import {
  ArithmeticError, AttributeError, ImportError, IndexError, KeyError, OSError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors.ts";
import { type Geometry, type MaybeGeometry, ShapelyError, buffer } from "../../wasm/geos.ts";
import * as geosBufferFast from "../geos_buffer_fast.ts";
import { finishNormalizedContour, isDenseNormalizationGeometry, normalizeContours } from "../vector_structure.ts";

/** `except VECTOR_HANDLED_ERRORS`. Errors of JavaScript itself and MemoryError are not included. */
export function isVectorHandledError(error: unknown): error is Error {
  return [
    ValueError, PyTypeError, KeyError, IndexError, AttributeError, OSError, RuntimeError, ImportError,
    ArithmeticError, ShapelyError,
  ].some((type) => error instanceof type);
}

/** Run the existing Shapely vector-buffer operation for one subset. */
function stockBufferMany(geometries: readonly Geometry[], distance: number): MaybeGeometry[] {
  if (geometries.length === 0) return [];
  return buffer(geometries, distance, { quadSegs: 1, joinStyle: "mitre", mitreLimit: 2 });
}

/** Normalize a batch of contours with scalar-compatible semantics. */
export function normalizeContoursMany(geometries: Iterable<MaybeGeometry>, closeDeltaMm = 0.03): MaybeGeometry[] {
  const items = [...geometries];
  if (items.length === 0) return [];

  const results: MaybeGeometry[] = new Array<MaybeGeometry>(items.length).fill(null);
  const activeIndices: number[] = [];
  const activeGeoms: Geometry[] = [];
  items.forEach((geom, index) => {
    if (geom === null || geom.isEmpty) {
      results[index] = geom;
      return;
    }
    activeIndices.push(index);
    activeGeoms.push(geom);
  });
  if (activeGeoms.length === 0) return results;

  const positiveSettings = geosBufferFast.bufferSettings({ distance: closeDeltaMm });
  const negativeSettings = geosBufferFast.bufferSettings({ distance: -closeDeltaMm });
  const inflated: MaybeGeometry[] = new Array<MaybeGeometry>(activeGeoms.length).fill(null);
  const deflated: MaybeGeometry[] = new Array<MaybeGeometry>(activeGeoms.length).fill(null);
  try {
    const alreadyValidated = new Array<boolean>(activeGeoms.length).fill(false);
    const positive: number[] = [];
    activeGeoms.forEach((geom, index) => {
      const candidate = isDenseNormalizationGeometry(geom, closeDeltaMm)
        ? geosBufferFast.tryDensePositiveBuffer(geom, positiveSettings)
        : null;
      if (candidate === null) {
        positive.push(index);
      } else {
        inflated[index] = candidate;
        alreadyValidated[index] = true;
      }
    });
    const stockInflated = stockBufferMany(positive.map((index) => activeGeoms[index]!), closeDeltaMm);
    if (stockInflated.length !== positive.length) {
      throw new ValueError("stock positive buffer returned an unexpected result count");
    }
    positive.forEach((index, i) => { inflated[index] = stockInflated[i]!; });

    const negative: number[] = [];
    inflated.forEach((candidate, index) => {
      const inward = isDenseNormalizationGeometry(candidate, closeDeltaMm)
        ? geosBufferFast.tryDisconnectedInwardBuffer(candidate, negativeSettings, alreadyValidated[index])
        : null;
      if (inward === null) negative.push(index);
      else deflated[index] = inward;
    });
    const stockDeflated = stockBufferMany(negative.map((index) => inflated[index]!), -closeDeltaMm);
    if (stockDeflated.length !== negative.length) {
      throw new ValueError("stock negative buffer returned an unexpected result count");
    }
    negative.forEach((index, i) => { deflated[index] = stockDeflated[i]!; });
  } catch (error) {
    if (!isVectorHandledError(error)) throw error;
    // Upstream also caches by object identity here; the result of each geometry is the same.
    const cache = new Map<Geometry, MaybeGeometry>();
    return items.map((geom) => {
      if (geom === null) return null;
      if (!cache.has(geom)) cache.set(geom, normalizeContours(geom, closeDeltaMm));
      return cache.get(geom)!;
    });
  }

  activeIndices.forEach((index, i) => {
    const geom = activeGeoms[i]!;
    try {
      results[index] = finishNormalizedContour(geom, inflated[i]!, deflated[i]!);
    } catch (error) {
      if (!isVectorHandledError(error)) throw error;
      results[index] = normalizeContours(geom, closeDeltaMm);
    }
  });
  return results;
}
