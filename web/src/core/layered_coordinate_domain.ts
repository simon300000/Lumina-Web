// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/layered_coordinate_domain.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Canonical coordinates shared by layered mesh producers and writers.
 *
 * Metadata keeps the Python key names. Its numbers must be JavaScript numbers, which cannot
 * tell 1 from 1.0. Numeric strings and booleans, which Python's `float()` accepts, are rejected.
 */

import { KeyError, OverflowError, PyTypeError, ValueError } from "../engine/errors.ts";
import { fsum } from "../lib/py_fsum.ts";
import type { Bounds } from "../lib/trimesh.ts";

export const LAYERED_COORDINATE_DOMAIN_KEY = "layered_coordinate_domain";
export const LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY = "layered_coordinate_domain_certified";
export const LAYERED_COORDINATE_DOMAIN_VERSION = 1;

type Mapping = Record<string, unknown>;

const isMapping = (value: unknown): value is Mapping =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function finitePositive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new ValueError(`${name} must be a finite positive number`);
  return value;
}

const writerLowerBound = (value: number): number => Math.min(value, Math.fround(value));
const writerUpperBound = (value: number): number => Math.max(value, Math.fround(value));

function halfUpUnits(valueMm: number, gridMm: number): number {
  const units = Math.floor(valueMm / gridMm + 0.5);
  if (units === Infinity) throw new OverflowError("cannot convert float infinity to integer");
  if (units <= 0) throw new ValueError("Canvas dimension is smaller than the coordinate grid");
  return units;
}

/** Each boundary is the exact sum of the heights below it, rounded once. */
const layerBoundaries = (heights: readonly number[]): number[] =>
  [0, ...heights.map((_, index) => fsum(heights.slice(0, index + 1)))];

function metadataSequence(value: unknown, name: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new ValueError(`${name} must be a sequence`);
  return value;
}

function metadataIntPair(value: unknown, name: string): readonly [number, number] {
  const sequence = metadataSequence(value, name);
  if (sequence.length !== 2 || !sequence.every(Number.isInteger)) {
    throw new ValueError(`${name} must contain two integers`);
  }
  return [...sequence] as [number, number];
}

function metadataFloats(value: unknown, name: string, length?: number): readonly number[] {
  const sequence = metadataSequence(value, name);
  if (length !== undefined && sequence.length !== length) throw new ValueError(`${name} has an invalid length`);
  if (!sequence.every((item) => typeof item === "number")) throw new ValueError(`${name} must contain numbers`);
  if (!sequence.every(Number.isFinite)) throw new ValueError(`${name} must contain finite numbers`);
  return [...sequence] as number[];
}

const isEqual = (first: readonly number[], second: readonly number[]): boolean =>
  first.length === second.length && first.every((value, index) => value === second[index]);

export interface LayeredCoordinateDomainFields {
  version: number;
  xyGridMm: number;
  canvasMinUnits: readonly [number, number];
  canvasMaxUnits: readonly [number, number];
  layerHeightsMm: readonly number[];
  layerBoundariesMm: readonly number[];
  /** Min x, min y, max x, max y. */
  writerCanvasBoundsMm: readonly number[];
  /** Min z, max z. */
  writerZBoundsMm: readonly number[];
}

/**
 * The integer XY canvas, the layer boundaries and the float32 writer envelope.
 *
 * The writer envelope must follow from the integer and layer coordinates, so metadata
 * cannot claim a wider envelope than the geometry contract owns.
 */
export class LayeredCoordinateDomain implements LayeredCoordinateDomainFields {
  readonly version: number;
  readonly xyGridMm: number;
  readonly canvasMinUnits: readonly [number, number];
  readonly canvasMaxUnits: readonly [number, number];
  readonly layerHeightsMm: readonly number[];
  readonly layerBoundariesMm: readonly number[];
  readonly writerCanvasBoundsMm: readonly number[];
  readonly writerZBoundsMm: readonly number[];

  constructor(fields: LayeredCoordinateDomainFields) {
    if (fields.version !== LAYERED_COORDINATE_DOMAIN_VERSION) {
      throw new ValueError("Unsupported layered coordinate-domain version");
    }
    const grid = finitePositive(fields.xyGridMm, "xy_grid_mm");
    const min = metadataIntPair(fields.canvasMinUnits, "canvas_min_units");
    const max = metadataIntPair(fields.canvasMaxUnits, "canvas_max_units");
    if (min[0] >= max[0] || min[1] >= max[1]) throw new ValueError("Canvas unit bounds must have positive area");

    const heights = metadataFloats(fields.layerHeightsMm, "layer_heights_mm");
    if (heights.length === 0 || heights.some((value) => value <= 0)) {
      throw new ValueError("Layer heights must be finite and positive");
    }
    const boundaries = metadataFloats(fields.layerBoundariesMm, "layer_boundaries_mm");
    if (boundaries.length < 2 || boundaries[0] !== 0) throw new ValueError("Layer boundaries must start at zero");
    if (boundaries.some((value, index) => index > 0 && value <= boundaries[index - 1]!)) {
      throw new ValueError("Layer boundaries must be strictly increasing");
    }
    if (!isEqual(boundaries, layerBoundaries(heights))) {
      throw new ValueError("Layer boundaries do not match layer heights");
    }

    const writerCanvas = metadataFloats(fields.writerCanvasBoundsMm, "writer_canvas_bounds_mm", 4);
    if (!isEqual(writerCanvas, [
      writerLowerBound(min[0] * grid), writerLowerBound(min[1] * grid),
      writerUpperBound(max[0] * grid), writerUpperBound(max[1] * grid),
    ])) {
      throw new ValueError("Writer XY envelope does not match canvas units");
    }
    const writerZ = metadataFloats(fields.writerZBoundsMm, "writer_z_bounds_mm", 2);
    if (!isEqual(writerZ, [writerLowerBound(boundaries[0]!), writerUpperBound(boundaries.at(-1)!)])) {
      throw new ValueError("Writer Z envelope does not match layer boundaries");
    }

    this.version = fields.version;
    this.xyGridMm = grid;
    this.canvasMinUnits = min;
    this.canvasMaxUnits = max;
    this.layerHeightsMm = heights;
    this.layerBoundariesMm = boundaries;
    this.writerCanvasBoundsMm = writerCanvas;
    this.writerZBoundsMm = writerZ;
  }

  /** Build one canonical domain from the physical canvas and the ordered layer heights. */
  static fromCanvasAndLayers(options: {
    widthMm: number; heightMm: number; xyGridMm: number; layerHeightsMm: readonly number[];
  }): LayeredCoordinateDomain {
    const width = finitePositive(options.widthMm, "width_mm");
    const height = finitePositive(options.heightMm, "height_mm");
    const grid = finitePositive(options.xyGridMm, "xy_grid_mm");
    const heights = options.layerHeightsMm.map((value) => finitePositive(value, "layer_heights_mm"));
    if (heights.length === 0) throw new ValueError("layer_heights_mm must not be empty");

    const max = [halfUpUnits(width, grid), halfUpUnits(height, grid)] as const;
    const boundaries = layerBoundaries(heights);
    return new LayeredCoordinateDomain({
      version: LAYERED_COORDINATE_DOMAIN_VERSION,
      xyGridMm: grid,
      canvasMinUnits: [0, 0],
      canvasMaxUnits: max,
      layerHeightsMm: heights,
      layerBoundariesMm: boundaries,
      writerCanvasBoundsMm: [0, 0, writerUpperBound(max[0] * grid), writerUpperBound(max[1] * grid)],
      writerZBoundsMm: [0, writerUpperBound(boundaries.at(-1)!)],
    });
  }

  /** Serialize the domain into JSON-safe scene metadata. */
  toMetadata(): Mapping {
    return {
      version: this.version,
      xy_grid_mm: this.xyGridMm,
      canvas_min_units: [...this.canvasMinUnits],
      canvas_max_units: [...this.canvasMaxUnits],
      layer_heights_mm: [...this.layerHeightsMm],
      layer_boundaries_mm: [...this.layerBoundariesMm],
      writer_canvas_bounds_mm: [...this.writerCanvasBoundsMm],
      writer_z_bounds_mm: [...this.writerZBoundsMm],
    };
  }

  /** Parse and validate the result of `toMetadata()`. */
  static fromMetadata(value: unknown): LayeredCoordinateDomain {
    if (!isMapping(value)) throw new ValueError("Layered coordinate-domain metadata must be a mapping");
    const get = (key: string): unknown => {
      if (!Object.hasOwn(value, key)) throw new KeyError(key);
      return value[key];
    };
    let fields: LayeredCoordinateDomainFields;
    try {
      const version = get("version") as number; // checked by the constructor
      const xyGridMm = get("xy_grid_mm");
      if (typeof xyGridMm !== "number") throw new PyTypeError("xy_grid_mm must be a number");
      fields = {
        version,
        xyGridMm,
        canvasMinUnits: metadataIntPair(get("canvas_min_units"), "canvas_min_units"),
        canvasMaxUnits: metadataIntPair(get("canvas_max_units"), "canvas_max_units"),
        layerHeightsMm: metadataFloats(get("layer_heights_mm"), "layer_heights_mm"),
        layerBoundariesMm: metadataFloats(get("layer_boundaries_mm"), "layer_boundaries_mm"),
        writerCanvasBoundsMm: metadataFloats(get("writer_canvas_bounds_mm"), "writer_canvas_bounds_mm", 4),
        writerZBoundsMm: metadataFloats(get("writer_z_bounds_mm"), "writer_z_bounds_mm", 2),
      };
    } catch (error) {
      if (error instanceof KeyError) {
        throw new ValueError("Layered coordinate-domain metadata is incomplete", { cause: error });
      }
      if (error instanceof PyTypeError || error instanceof ValueError) {
        throw new ValueError("Layered coordinate-domain metadata is malformed", { cause: error });
      }
      throw error;
    }
    return new LayeredCoordinateDomain(fields);
  }
}

/** Attach a domain description that is not certified to a scene. */
export function attachLayeredCoordinateDomain(scene: { metadata: unknown }, domain: LayeredCoordinateDomain): void {
  const { metadata } = scene;
  if (!isMapping(metadata)) throw new ValueError("Layered coordinate domain requires scene metadata");
  metadata[LAYERED_COORDINATE_DOMAIN_KEY] = domain.toMetadata();
  delete metadata[LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY];
}

/** Read a validated domain from scene metadata, or null when there is no applicable one. */
export function readLayeredCoordinateDomain(
  scene: { metadata: unknown }, options: { requireCertified?: boolean } = {},
): LayeredCoordinateDomain | null {
  const { metadata } = scene;
  if (!isMapping(metadata)) return null;
  const hasMarker = Object.hasOwn(metadata, LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY);
  if (hasMarker && metadata[LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY] !== true) {
    throw new ValueError("Layered coordinate-domain certification is malformed");
  }
  if (!Object.hasOwn(metadata, LAYERED_COORDINATE_DOMAIN_KEY)) {
    if (hasMarker) throw new ValueError("Certified layered coordinate domain is missing");
    return null;
  }
  const domain = LayeredCoordinateDomain.fromMetadata(metadata[LAYERED_COORDINATE_DOMAIN_KEY]);
  return options.requireCertified && !hasMarker ? null : domain;
}

/** Certify the final pattern bounds, as the writer stores them in float32. */
export function certifyLayeredPatternScene(
  scene: { bounds: Bounds | null; metadata: unknown }, domain: LayeredCoordinateDomain,
): void {
  const { bounds } = scene;
  if (bounds === null || !bounds.every(Number.isFinite)) {
    throw new ValueError("Layered pattern scene has invalid bounds");
  }
  const [minX, minY, minZ, maxX, maxY, maxZ] = bounds.map(Math.fround) as unknown as Bounds;
  const [canvasMinX, canvasMinY, canvasMaxX, canvasMaxY] = domain.writerCanvasBoundsMm;
  if (minX < canvasMinX! || minY < canvasMinY! || maxX > canvasMaxX! || maxY > canvasMaxY!) {
    throw new ValueError("Layered pattern geometry exceeds its XY domain");
  }
  const [domainMinZ, domainMaxZ] = domain.writerZBoundsMm;
  if (minZ < domainMinZ! || maxZ > domainMaxZ!) {
    throw new ValueError("Layered pattern geometry exceeds its Z domain");
  }
  attachLayeredCoordinateDomain(scene, domain);
  (scene.metadata as Mapping)[LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY] = true;
}
