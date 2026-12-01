// SPDX-License-Identifier: AGPL-3.0-only

/** Reads tests/fixtures/svg_core/adapter.json.gz (tools/oracle/gen_svg_adapter.py). */

import { createHash } from "node:crypto";
import * as g from "../../src/wasm/geos";
import type { NativePolygon, NativeResult } from "../../src/wasm/svg_core";
import type { ReferenceAnalysis, ReferenceCollection } from "../wasm/svg_core_compare";
import { SMALL, load, number } from "../wasm/svg_core_cases";

export interface ReferenceOutcome {
  digest?: Record<string, string>;
  timing_keys?: string[];
  shapes?: number;
  visible?: number;
  fallback?: string;
  native_version?: string;
  error?: string;
  message?: string;
  reason_code?: string | null;
}

export type Change = [target: string, field: string, operation: string, ...args: unknown[]];

export interface GeometryJson {
  type: string;
  rings?: number[][];
  parts?: GeometryJson[];
  xy?: number[];
}

type PolygonJson = [number[], number[][]];

export type NativeCall =
  | { call: "find"; rings: number[][]; area: number; width: number; result?: PolygonJson[][]; error?: string }
  | { call: "project"; regions: number[][][]; units: number; result: PolygonJson[][]; error?: undefined };

export interface CompensationCase {
  name: string;
  regions: ({ geometry: GeometryJson } & Record<string, unknown>)[];
  scale: number | string;
  area: number | string;
  width: number | string;
  grid: number | null;
  calls: NativeCall[];
  outcome: {
    regions: string; silhouette: string; patches: string; filled_holes: number; added_area_mm2: string;
    fragments: string; owners: number[]; same_silhouette: boolean; same_regions: boolean;
  } | { error: string; message: string };
}

export interface AdapterFixture {
  adapter: {
    cases: Record<string, ReferenceOutcome>;
    mutation_base: ReferenceAnalysis;
    mutations: { change: Change; outcome: ReferenceOutcome }[];
    unavailable: ReferenceOutcome;
    unavailable_identity: [[string, string, number], string];
  };
  compensation: {
    cases: CompensationCase[];
    scope: [enabled: boolean, path: string, mode: string, error: string | null][];
  };
}

export const loadAdapterFixture = (): AdapterFixture => load<AdapterFixture>(SMALL, "adapter.json.gz");

function hexBytes(xy: Float64Array): string {
  return Buffer.from(xy.buffer, xy.byteOffset, xy.byteLength).toString("hex");
}

/** Same encoding as `encode()` in gen_svg_adapter.py: numbers keep all bits. */
export function encode(value: unknown): unknown {
  if (value instanceof g.BaseGeometry) {
    let parts: unknown[];
    if (value instanceof g.Polygon) parts = value.rings.map(hexBytes);
    else if (value instanceof g.BaseMultipartGeometry) parts = value.geoms.map(encode);
    else parts = value.isEmpty ? [] : [hexBytes((value as g.Point).xy)];
    return ["geometry", value.geomType, encode(g.getPrecision(value as g.Geometry)), parts];
  }
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return `#${bytes.toString("hex")}`;
  }
  if (Array.isArray(value)) return value.map(encode);
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, encode(item)]));
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(encode(value))).digest("hex");
}

/** Rebuilds a native result from a stored reference. */
export function toNativeResult(r: ReferenceAnalysis): NativeResult {
  const collection = (c: ReferenceCollection): NativeResult["raw"] => ({
    coordinates: BigInt64Array.from(c.coordinates, BigInt),
    ringOffsets: BigUint64Array.from(c.ring_offsets, BigInt),
    polygonOffsets: BigUint64Array.from(c.polygon_offsets, BigInt),
    geometryOffsets: BigUint64Array.from(c.geometry_offsets, BigInt),
    holeParent: BigInt64Array.from(c.hole_parent, BigInt),
    rgba: Uint8Array.from(c.rgba),
    rgbaF64: Float64Array.from(c.rgba_f64),
    drawIndices: Int32Array.from(c.draw_indices),
    sourceIndices: Int32Array.from(c.source_indices),
    sourceKinds: Int32Array.from(c.source_kinds),
    contributorOffsets: BigUint64Array.from(c.contributor_offsets, BigInt),
    contributorDrawIndices: Int32Array.from(c.contributor_draw_indices),
    contributorSourceIndices: Int32Array.from(c.contributor_source_indices),
    contributorSourceKinds: Int32Array.from(c.contributor_source_kinds),
    contributorWeights: Float64Array.from(c.contributor_weights),
    geometryCount: c.counts[0]!,
    componentCount: c.counts[1]!,
    holeCount: c.counts[2]!,
  });
  const f = r.fragments;
  return {
    status: r.status,
    reasonCode: r.reason_code,
    schemaVersion: r.schema_version,
    bbox: r.bbox.map(number),
    viewportBounds: r.viewport_bounds.map(number),
    imageVectorizerOrigin: r.image_vectorizer_origin,
    scaleFactor: number(r.scale_factor),
    gridToSourceUnit: number(r.grid_to_source_unit),
    maxFlatteningErrorMm: number(r.max_flattening_error_mm),
    maxQuantizationErrorMm: number(r.max_quantization_error_mm),
    recorderSeconds: 0, kernelSeconds: 0, boundsSeconds: 0, replaySeconds: 0, topologySeconds: 0,
    normalizationRawSeconds: 0, compositeSeconds: 0, normalizationVisibleSeconds: 0, exportSeconds: 0,
    replayWorkerCount: 1, resultConversionSeconds: 0,
    inputPaintCount: r.input_paint_count,
    raw: collection(r.raw),
    visible: collection(r.visible),
    silhouette: collection(r.silhouette),
    unprintableFragments: {
      count: f.count,
      reasonCodes: [...f.reason_codes],
      reasonIds: Int32Array.from(f.reason_ids),
      rgba: Uint8Array.from(f.rgba),
      rgbaF64: Float64Array.from(f.rgba_f64),
      drawIndices: Int32Array.from(f.draw_indices),
      sourceIndices: Int32Array.from(f.source_indices),
      sourceKinds: Int32Array.from(f.source_kinds),
      subpathIndices: Int32Array.from(f.subpath_indices),
    },
  };
}

const camel = (name: string): string => name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const toNumber = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(toNumber) : value === "nan" || value === "inf" ? number(value) : value;

/** Applies the same change as `mutate()` in gen_svg_adapter.py. */
export function mutate(result: NativeResult, [target, field, operation, ...args]: Change): void {
  const owners: Record<string, object> = {
    result, fragments: result.unprintableFragments,
    raw: result.raw, visible: result.visible, silhouette: result.silhouette,
  };
  const owner = owners[target] as Record<string, unknown>;
  const key = camel(field);
  if (!(key in owner)) throw new Error(`unknown field ${key}`);
  if (operation === "value") {
    owner[key] = toNumber(args[0]);
  } else if (operation === "reason") {
    [result.status, result.reasonCode] = args as [string, string];
  } else if (operation === "viewport") {
    result.imageVectorizerOrigin = true;
    result.viewportBounds = toNumber(args[0]) as number[];
  } else {
    const array = owner[key] as Float64Array | BigInt64Array;
    const columns = field === "coordinates" ? 2 : field.startsWith("rgba") ? 4 : 1;
    if (operation === "resize") owner[key] = array.slice(0, array.length + columns * (args[0] as number));
    else if (operation === "empty") owner[key] = array.slice(0, 0);
    else if (operation === "dtype") owner[key] = new Float32Array(array.length);
    else {
      const index = args[0] as number;
      const at = index < 0 ? array.length + index : index;
      if (array instanceof BigInt64Array || array instanceof BigUint64Array) {
        // Coordinates are text because JSON numbers cannot hold 2**53 + 1.
        array[at] = BigInt(args[1] as number | string);
      } else {
        const value = toNumber(args[1]) as number;
        array[at] = operation === "add" ? array[at]! + value : value;
      }
    }
  }
}

export function buildGeometry(json: GeometryJson): g.Geometry {
  if (json.type === "Polygon") {
    const [shell, ...holes] = json.rings!.map((ring) => Float64Array.from(ring));
    return new g.Polygon(shell, holes);
  }
  if (json.parts) {
    const parts = json.parts.map(buildGeometry);
    return json.type === "MultiPolygon" ? new g.MultiPolygon(parts) : new g.GeometryCollection(parts);
  }
  if (json.type === "Point") return new g.Point(json.xy![0]!, json.xy![1]!);
  return new g.LineString(Float64Array.from(json.xy!));
}

export function nativePolygons(parts: PolygonJson[]): NativePolygon[] {
  return parts.map(([shell, holes]) => [Float64Array.from(shell), holes.map((hole) => Float64Array.from(hole))]);
}
