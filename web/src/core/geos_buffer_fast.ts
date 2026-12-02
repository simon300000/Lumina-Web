// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/geos_buffer_fast.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Buffers for dense geometry. Only `try_dense_positive_buffer` uses the optional GEOS library upstream, and
 * only when an environment variable names one. A standard installation has no such library, so loading it is
 * not ported. `try_disconnected_inward_buffer` needs no library and is always used.
 */

import { getLogger } from "../api/structured_logging.ts";
import { BuiltinError, RuntimeError, registerError } from "../engine/errors.ts";
import {
  type Geometry, MultiPolygon, Polygon, ShapelyError, buffer, getParts, multipolygons,
} from "../wasm/geos.ts";

const log = getLogger("core.geos_buffer_fast");

export const MIN_DENSE_COMPONENTS = 2_048;

/** Report an isolated GEOS runtime failure. */
export class ProofLibraryError extends RuntimeError {}
registerError("ProofLibraryError", ProofLibraryError);

/** Describe contour buffer parameters. `join_style` 2 is mitre. */
export interface BufferSettings {
  readonly distance: number;
  readonly quadrant_segments: number;
  readonly join_style: number;
  readonly mitre_limit: number;
}

export function bufferSettings(values: Partial<BufferSettings> = {}): BufferSettings {
  return { distance: 0.03, quadrant_segments: 1, join_style: 2, mitre_limit: 2, ...values };
}

function sameSettings(a: BufferSettings, b: BufferSettings): boolean {
  return a.distance === b.distance && a.quadrant_segments === b.quadrant_segments &&
    a.join_style === b.join_style && a.mitre_limit === b.mitre_limit;
}

/** Try the verified dense positive buffer. There is no backend in a standard installation. */
export function tryDensePositiveBuffer(_geometry: Geometry, _settings: BufferSettings | null = null): Geometry | null {
  return null;
}

/** Shrink disjoint polygons independently. */
export function tryDisconnectedInwardBuffer(
  geometry: Geometry,
  settings: BufferSettings | null = null,
  inputAlreadyValidated = false,
): Geometry | null {
  const expectedSettings = bufferSettings({ distance: -0.03 });
  const resolvedSettings = settings ?? expectedSettings;
  if (!sameSettings(resolvedSettings, expectedSettings)) return null;
  if (!(geometry instanceof Polygon || geometry instanceof MultiPolygon)) return null;
  if (geometry.isEmpty || (!inputAlreadyValidated && !geometry.isValid)) return null;

  const sourceParts = getParts(geometry);
  let candidate: Geometry;
  let resultParts: Geometry[];
  try {
    const bufferedParts = buffer(sourceParts, resolvedSettings.distance, {
      quadSegs: resolvedSettings.quadrant_segments,
      joinStyle: resolvedSettings.join_style,
      mitreLimit: resolvedSettings.mitre_limit,
    });
    if (!bufferedParts.every((part) => part instanceof Polygon || part instanceof MultiPolygon)) {
      throw new ProofLibraryError("inward buffer returned non-polygon output");
    }
    resultParts = getParts(bufferedParts.filter((part) => !part!.isEmpty));
    if (resultParts.length === 0) candidate = new Polygon();
    else if (resultParts.length === 1) candidate = resultParts[0]!;
    else candidate = multipolygons(resultParts);
    if (!candidate.isValid) throw new ProofLibraryError("inward buffer returned invalid output");
  } catch (error) {
    // `except Exception`
    if (!(error instanceof BuiltinError || error instanceof ShapelyError)) throw error;
    log.warning("Disconnected inward buffer failed; using the stock buffer path", {
      event: "dense_geos_inward_buffer_failed",
      error_type: error.name,
      error_message: error.message,
      component_count: sourceParts.length,
    });
    return null;
  }

  log.debug("Disconnected inward buffer completed", {
    event: "dense_geos_inward_buffer_done",
    component_count: sourceParts.length,
    output_component_count: resultParts.length,
  });
  return candidate;
}
