// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (VectorAnalysis, _flat_recipe_depth,
// flat_print_layers, _physical_backing_geometry, _signed_dtype_for_int_range,
// _material_matrix_dtype_for_vector_analysis) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The result of VectorProcessor.analyzeSvg(), shared by the mesh (block B), the preview cache and the vector branch.
// Records keep Python's snake_case keys, like those of the native adapter and the legacy parser. Tell the mesh
// owner before changing a type here.

import type { Geometry, MaybeGeometry, Polygon } from "../../wasm/geos.ts";
import { SvgCoordinateDomain } from "../svg_coordinate_domain.ts";
import { safeUnionGeometries } from "../vector_structure.ts";

export type Rgb = [number, number, number];
/** `bbox`: (gx0, gy0, real_w, real_h) in SVG user units. */
export type VectorBox = readonly [x: number, y: number, width: number, height: number];

/**
 * A record of `shape_data`: `poly`, `color` and the fields of the parser that made it (the native adapter's
 * `NativeShapeRecord` or the legacy parser's `LegacyShape`).
 */
export interface ShapeRecord extends Record<string, unknown> {
  poly: Geometry;
  color: Rgb;
}

/** A record of `clipped_shapes`: a visible region after occlusion clipping, with its parser's fields. */
export interface ClippedRecord extends Record<string, unknown> {
  geometry: Geometry;
  color: Rgb;
  draw_order: number;
  /** Set by the small-shape overrides and the near-fill queries; the colour that is matched. */
  match_color?: Rgb;
}

/** A record of `matched_shapes` (`_match_colors`): the clipped record and its LUT match. */
export interface MatchedShape extends ClippedRecord {
  /** One channel per layer, top to bottom, `num_layers` long. */
  recipe: number[];
  match_color: Rgb;
  matched_rgb: Rgb;
  lut_idx: number;
  height_identity_rgb: Rgb;
  original_recipe: number[];
  /** Only for a material archive with dynamic layers. */
  material_dynamic_recipe?: Record<string, unknown>;
}

/** `preview_colors`: RGBA (0–255) by channel number or by name. */
export type PreviewColors = Map<number | string, number[]>;

/** `color_conf`: a ColorSystem entry, possibly with slots and preview colours from the LUT palette. */
export type ColorConf = Record<string, unknown> & { slots?: string[]; preview?: Record<number, number[]> };

/** The fields of VectorAnalysis, as Python's dataclass takes them. */
export interface VectorAnalysisFields {
  shape_data: ShapeRecord[];
  clipped_shapes: ClippedRecord[];
  matched_shapes: MatchedShape[];
  silhouette: MaybeGeometry;
  scale_factor: number;
  bbox: VectorBox;
  color_conf: ColorConf;
  slot_names: string[];
  num_channels: number;
  num_layers: number;
  /**
   * RGBA by channel number. A Map, because Python's dict mixes int and str keys here: build_mesh adds the coating
   * by name and looks colours up by material id, then by slot name.
   */
  preview_colors: PreviewColors;
  stage_timings?: Record<string, unknown>;
  image_vectorizer_bounds?: Polygon | null;
  /** `VectorStructurePlan` of core/vector_structure.py. Not ported yet; set by the vector branch with a loop. */
  structure_plan?: unknown;
  matched_rgb_override_metrics?: Record<string, unknown>;
  material_dynamic_layer_info?: Record<string, unknown> | null;
  material_solver_info?: Record<string, unknown> | null;
  /** `LayeredCoordinateDomain` of core/layered_coordinate_domain.py (geos). Set by build_mesh. */
  coordinate_domain?: unknown;
  svg_coordinate_domain?: SvgCoordinateDomain | null;
  /** Tiles: `flatPrintLayers` of the whole model, so that all tiles share one viewing plane. */
  flat_tile_layers?: number | null;
}

/** Intermediate result of SVG parsing, clipping and colour matching (`VectorAnalysis`). */
export class VectorAnalysis implements VectorAnalysisFields {
  shape_data: ShapeRecord[];
  clipped_shapes: ClippedRecord[];
  matched_shapes: MatchedShape[];
  silhouette: MaybeGeometry;
  scale_factor: number;
  bbox: VectorBox;
  color_conf: ColorConf;
  slot_names: string[];
  num_channels: number;
  num_layers: number;
  preview_colors: PreviewColors;
  stage_timings: Record<string, unknown>;
  image_vectorizer_bounds: Polygon | null;
  structure_plan: unknown;
  matched_rgb_override_metrics: Record<string, unknown>;
  material_dynamic_layer_info: Record<string, unknown> | null;
  material_solver_info: Record<string, unknown> | null;
  coordinate_domain: unknown;
  svg_coordinate_domain: SvgCoordinateDomain | null;
  flat_tile_layers: number | null;

  constructor(fields: VectorAnalysisFields) {
    this.shape_data = fields.shape_data;
    this.clipped_shapes = fields.clipped_shapes;
    this.matched_shapes = fields.matched_shapes;
    this.silhouette = fields.silhouette;
    this.scale_factor = fields.scale_factor;
    this.bbox = fields.bbox;
    this.color_conf = fields.color_conf;
    this.slot_names = fields.slot_names;
    this.num_channels = fields.num_channels;
    this.num_layers = fields.num_layers;
    this.preview_colors = fields.preview_colors;
    this.stage_timings = fields.stage_timings ?? {};
    this.image_vectorizer_bounds = fields.image_vectorizer_bounds ?? null;
    this.structure_plan = fields.structure_plan ?? null;
    this.matched_rgb_override_metrics = fields.matched_rgb_override_metrics ?? {};
    this.material_dynamic_layer_info = fields.material_dynamic_layer_info ?? null;
    this.material_solver_info = fields.material_solver_info ?? null;
    this.coordinate_domain = fields.coordinate_domain ?? null;
    this.svg_coordinate_domain = fields.svg_coordinate_domain ?? null;
    this.flat_tile_layers = fields.flat_tile_layers ?? null;
  }

  /** `__setstate__`: rebuild from fields after a cache or Worker round trip, and restore the explicit grid. */
  static restore(fields: VectorAnalysisFields): VectorAnalysis {
    const analysis = new VectorAnalysis(fields);
    const domain = analysis.svg_coordinate_domain;
    if (domain instanceof SvgCoordinateDomain) {
      analysis.shape_data = domain.restoreRecords(analysis.shape_data, "poly");
      analysis.clipped_shapes = domain.restoreRecords(analysis.clipped_shapes);
      analysis.matched_shapes = domain.restoreRecords(analysis.matched_shapes);
      analysis.silhouette = domain.restorePrecision(analysis.silhouette);
    }
    return analysis;
  }
}

/** `_flat_recipe_depth`: the last printable run sets the depth. Trailing air does not add a layer. */
export function flatRecipeDepth(item: MatchedShape, limit: number, channels: number): number {
  const geometry = ("print_geometry" in item ? item.print_geometry : item.geometry) as MaybeGeometry | undefined;
  if (geometry === null || geometry === undefined || geometry.isEmpty) return 0;
  for (let index = Math.min(limit, item.recipe.length) - 1; index >= 0; index -= 1) {
    const channel = Math.trunc(item.recipe[index]!);
    if (channel >= 0 && channel < channels) return index + 1;
  }
  return 0;
}

/** `flat_print_layers`: keep one viewing plane across all regions, including neighbouring tiles. */
export function flatPrintLayers(
  analysis: Pick<VectorAnalysis, "matched_shapes" | "num_layers" | "num_channels" | "slot_names">,
): number {
  const channels = Math.min(analysis.num_channels, analysis.slot_names.length);
  let depth = 0;
  for (const item of analysis.matched_shapes ?? []) {
    depth = Math.max(depth, flatRecipeDepth(item, analysis.num_layers, channels));
  }
  return depth || analysis.num_layers;
}

/** `_physical_backing_geometry`: the visible geometry, without coordinate-only canvas bounds. */
export function physicalBackingGeometry(analysis: Pick<VectorAnalysis, "silhouette" | "clipped_shapes">): MaybeGeometry {
  const { silhouette } = analysis;
  if (silhouette !== null && !silhouette.isEmpty) return silhouette;
  const geometries = (analysis.clipped_shapes ?? [])
    .map((item) => item.geometry)
    .filter((geometry) => geometry !== null && geometry !== undefined && !geometry.isEmpty);
  if (geometries.length === 0) return null;
  const merged = safeUnionGeometries(geometries, { context: "physical_backing", polygonalOnly: true });
  return merged.isEmpty ? null : merged;
}

export type SignedDtype = "int8" | "int16" | "int32" | "int64";

const SIGNED_RANGES: [SignedDtype, number][] = [["int8", 2 ** 7], ["int16", 2 ** 15], ["int32", 2 ** 31]];

/** `_signed_dtype_for_int_range`: the smallest signed dtype that holds the range. */
export function signedDtypeForIntRange(minValue: number, maxValue: number): SignedDtype {
  for (const [dtype, half] of SIGNED_RANGES) if (minValue >= -half && maxValue <= half - 1) return dtype;
  return "int64";
}

/** `_material_matrix_dtype_for_vector_analysis`: the compact material-matrix dtype an analysis needs. */
export function materialMatrixDtypeForVectorAnalysis(
  analysis: Pick<VectorAnalysis, "material_dynamic_layer_info" | "num_channels" | "num_layers" | "matched_shapes">,
): SignedDtype {
  const dynamic = analysis.material_dynamic_layer_info;
  // Dynamic material matrices keep their explicit int32 contract.
  if (dynamic !== null && typeof dynamic === "object" && Boolean(dynamic.enabled)) return "int32";
  let minValue = -1;
  let maxValue = Math.max(0, Math.trunc(analysis.num_channels || 0) - 1);
  const numLayers = Math.max(0, Math.trunc(analysis.num_layers || 0));
  for (const shape of analysis.matched_shapes ?? []) {
    for (const raw of (shape.recipe ?? []).slice(0, numLayers)) {
      const value = Math.trunc(raw);
      minValue = Math.min(minValue, value);
      maxValue = Math.max(maxValue, value);
    }
  }
  return signedDtypeForIntRange(minValue, maxValue);
}
