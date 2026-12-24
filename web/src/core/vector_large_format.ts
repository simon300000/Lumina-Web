// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_large_format.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Large-format tiling: the SVG support inspection that /preview uses (inspect_svg_large_format_support), the tile
// grid (resolve_large_format_grid_shape, VectorTileLayoutPlanner) and the slicing of one global VectorAnalysis into
// tile-local analyses (TileGeometrySlicer, VectorAnalysisTiler). Upstream's inspector reads a path; here the caller
// passes the bytes of the file (call initElementTree() first). The slicer needs initGeos() and, for analyses with an
// SVG coordinate domain, the svg-core module (loadNativeModule).

import { ParseError, ValueError } from "../engine/errors.ts";
import { parse } from "../lib/element_tree.ts";
import { pyStrip } from "../lib/py_builtins.ts";
import {
  type Geometry, type MaybeGeometry, type Polygon, GeometryCollection, box, getPrecision, intersection, makeValid,
  setPrecision, translate,
} from "../wasm/geos.ts";
import * as svgCore from "../wasm/svg_core.ts";
import { sanitize, stripTempPrefix } from "./naming.ts";
import { PRINT_GRID_KEY, SvgCoordinateDomain, projectPrintRegions } from "./svg_coordinate_domain.ts";
import { VectorAnalysis } from "./vector_engine/analysis.ts";
import { extractPolygonal } from "./vector_engine/legacy_geometry.ts";
import { isException } from "./vector_engine/legacy_support.ts";
import { resolveVectorWriterGridMm } from "./vector_layer_geometry.ts";
import { VectorStructurePlan } from "./vector_structure.ts";

export const SVG_LARGE_FORMAT_PREVIEW_FALLBACK_WARNING =
  "Native vector large-format is unavailable for this SVG; large-format generation will fall back to raster tiling.";
export const SVG_LARGE_FORMAT_GENERATE_FALLBACK_WARNING = "Raster fallback was used for this large-format SVG request.";
export const SVG_LARGE_FORMAT_NATIVE_FAILURE_FALLBACK_WARNING =
  "Native vector generation failed; raster fallback was used for this large-format SVG request.";
export const SVG_LARGE_FORMAT_FALLBACK_UNSUPPORTED_FEATURE = "unsupported_svg_feature";
export const SVG_LARGE_FORMAT_FALLBACK_NATIVE_FAILURE = "native_vector_failure";

const UNSUPPORTED_LARGE_FORMAT_TAGS = new Set([
  "text", "textPath", "tspan", "image", "foreignObject", "pattern", "clipPath", "mask", "filter",
]);
const UNSUPPORTED_LARGE_FORMAT_ATTRS = new Set(["clip-path", "mask", "filter"]);

export interface SvgLargeFormatSupport {
  native_tiling_supported: boolean;
  warnings: string[];
  unsupported_features: string[];
}

const localName = (name: string): string => (name.includes("}") ? name.slice(name.indexOf("}") + 1) : name);

/** `inspect_svg_large_format_support`: whether native large-format vector tiling is safe for this SVG. */
export function inspectSvgLargeFormatSupport(svg: Uint8Array): SvgLargeFormatSupport {
  let root;
  try {
    root = parse(svg);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    return {
      native_tiling_supported: false,
      warnings: [SVG_LARGE_FORMAT_PREVIEW_FALLBACK_WARNING],
      unsupported_features: ["parse-error"],
    };
  }
  const unsupported: string[] = [];
  for (const element of root.iter()) {
    const tagName = localName(element.tag);
    if (UNSUPPORTED_LARGE_FORMAT_TAGS.has(tagName) && !unsupported.includes(tagName)) unsupported.push(tagName);
    for (const [attrName, attrValue] of element.attrib) {
      const localAttr = localName(attrName);
      if (UNSUPPORTED_LARGE_FORMAT_ATTRS.has(localAttr) && attrValue && !unsupported.includes(localAttr)) {
        unsupported.push(localAttr);
      }
    }
  }
  const supported = unsupported.length === 0;
  return {
    native_tiling_supported: supported,
    warnings: supported ? [] : [`${SVG_LARGE_FORMAT_PREVIEW_FALLBACK_WARNING} Unsupported features: ${unsupported.join(", ")}.`],
    unsupported_features: unsupported,
  };
}

// ---------------------------------------------------------------- tile grid

/** `resolve_large_format_axis_count`: positive-width tiles without a floating-point phantom remainder. */
export function resolveLargeFormatAxisCount(totalMm: number, tileMm: number): number {
  if (!Number.isFinite(totalMm) || totalMm <= 0) throw new ValueError("total_mm must be finite and positive");
  if (!Number.isFinite(tileMm) || tileMm <= 0) throw new ValueError("tile_mm must be finite and positive");
  let count = Math.max(1, Math.ceil(totalMm / tileMm));
  // Division can round above an integer even when multiplication reaches the exact endpoint. Keep genuinely
  // positive remainders, however small.
  if (count > 1 && (count - 1) * tileMm >= totalMm) count -= 1;
  return count;
}

export interface LargeFormatDimensions {
  totalWidthMm: number;
  totalHeightMm: number;
  tileWidthMm: number;
  tileHeightMm: number;
}

/** `resolve_large_format_grid_shape`: validate physical dimensions and return [columns, rows]. */
export function resolveLargeFormatGridShape(
  { totalWidthMm, totalHeightMm, tileWidthMm, tileHeightMm }: LargeFormatDimensions,
): [number, number] {
  const dimensions: [string, number][] = [
    ["total_width_mm", totalWidthMm], ["total_height_mm", totalHeightMm],
    ["tile_width_mm", tileWidthMm], ["tile_height_mm", tileHeightMm],
  ];
  for (const [name, value] of dimensions) {
    if (!Number.isFinite(value) || value <= 0) throw new ValueError(`${name} must be finite and positive`);
  }
  return [resolveLargeFormatAxisCount(totalWidthMm, tileWidthMm), resolveLargeFormatAxisCount(totalHeightMm, tileHeightMm)];
}

/** `VectorTileSpec`: tile bounds in mm (row and col start at 1). */
export interface VectorTileSpec {
  readonly row: number;
  readonly col: number;
  readonly label: string;
  readonly x0Mm: number;
  readonly y0Mm: number;
  readonly x1Mm: number;
  readonly y1Mm: number;
  readonly widthMm: number;
  readonly heightMm: number;
}

/** `SlicedVectorTile`: one non-empty tile carrying a tile-local VectorAnalysis. */
export interface SlicedVectorTile {
  readonly spec: VectorTileSpec;
  readonly analysis: VectorAnalysis;
  readonly label: string;
}

/** `VectorTileLayoutPlanner`: the large-format tile grid, independent of vector content. */
export class VectorTileLayoutPlanner {
  constructor(readonly dimensions: LargeFormatDimensions) {}

  /** Yield tile bounds without materializing the complete grid. */
  *iterTileSpecs(): Generator<VectorTileSpec, void, undefined> {
    const { totalWidthMm, totalHeightMm, tileWidthMm, tileHeightMm } = this.dimensions;
    const [cols, rows] = resolveLargeFormatGridShape(this.dimensions);
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const x0Mm = col * tileWidthMm;
        const y0Mm = row * tileHeightMm;
        const x1Mm = Math.min(x0Mm + tileWidthMm, totalWidthMm);
        const y1Mm = Math.min(y0Mm + tileHeightMm, totalHeightMm);
        yield {
          row: row + 1, col: col + 1, label: `R${row + 1}C${col + 1}`,
          x0Mm, y0Mm, x1Mm, y1Mm, widthMm: x1Mm - x0Mm, heightMm: y1Mm - y0Mm,
        };
      }
    }
  }

  buildTileSpecs(): VectorTileSpec[] {
    return [...this.iterTileSpecs()];
  }
}

// ---------------------------------------------------------------- slicing

/** `TileGeometrySlicer`: clip geometries to one tile and translate them to tile-local space. */
export class TileGeometrySlicer {
  constructor(readonly tileBox: Polygon, readonly xoff: number, readonly yoff: number) {}

  /** Clip one geometry to the tile bounds and translate it to tile-local space. */
  sliceGeometry(geometry: MaybeGeometry | undefined): Geometry | null {
    if (geometry === null || geometry === undefined || geometry.isEmpty) return null;

    const grid = getPrecision(geometry);
    if (grid > 0) {
      const sliced = extractPolygonal(intersection(geometry, this.tileBox, grid));
      if (sliced === null || sliced.isEmpty) return null;
      const translated = translate(
        sliced,
        Math.floor(this.xoff / grid + 0.5) * grid,
        Math.floor(this.yoff / grid + 0.5) * grid,
      );
      return setPrecision(translated, grid, "pointwise");
    }

    let sliced: Geometry;
    try {
      sliced = geometry.intersection(this.tileBox);
    } catch (error) {
      if (!isException(error)) throw error;
      try {
        sliced = makeValid(geometry).intersection(this.tileBox);
      } catch (inner) {
        if (!isException(inner)) throw inner;
        return null;
      }
    }
    if (sliced.isEmpty) return null;
    if (!sliced.isValid) sliced = makeValid(sliced);
    const polygonal = extractPolygonal(sliced);
    if (polygonal === null || polygonal.isEmpty) return null;
    const translated = translate(polygonal, this.xoff, this.yoff);
    return translated.isEmpty ? null : translated;
  }

  /** Clip record geometry and preserve every non-geometry field. */
  sliceRecords<T extends Record<string, unknown>>(records: readonly T[], geometryKey: string): T[] {
    const out: T[] = [];
    for (const record of records) {
      const geometry = this.sliceGeometry(record[geometryKey] as MaybeGeometry | undefined);
      if (geometry === null || geometry.isEmpty) continue;
      out.push({ ...record, [geometryKey]: geometry });
    }
    return out;
  }
}

const roundToGrid = (value: number, grid: number): number => Math.floor(value / grid + 0.5);

/** `VectorAnalysisTiler`: partition a global vector analysis into tile-local analyses. */
export class VectorAnalysisTiler {
  readonly #printGridMm: number | null = null;
  #printRegions: Geometry[] | null = null;

  constructor(readonly analysis: VectorAnalysis, readonly dimensions: LargeFormatDimensions) {
    if (!(analysis.scale_factor > 0)) throw new ValueError("analysis.scale_factor must be positive");
    resolveLargeFormatGridShape(dimensions);
    const domain = analysis.svg_coordinate_domain;
    if (domain instanceof SvgCoordinateDomain) {
      const plan = analysis.structure_plan;
      let margin = plan instanceof VectorStructurePlan ? plan.outlineWidthMm : 0.0;
      margin += 0.15 * domain.sourceMmPerUnit;
      this.#printGridMm = resolveVectorWriterGridMm(Math.max(dimensions.tileWidthMm, dimensions.tileHeightMm) + margin);
    }
  }

  #preparedPrintRegions(): Geometry[] {
    if (this.#printRegions === null) {
      if (this.#printGridMm === null) return [];
      this.#printRegions = projectPrintRegions(this.analysis.matched_shapes.map((item) => item.geometry), {
        kernel: svgCore, mmPerUnit: this.analysis.scale_factor, gridMm: this.#printGridMm,
      });
    }
    return this.#printRegions;
  }

  buildTileSpecs(): VectorTileSpec[] {
    return new VectorTileLayoutPlanner(this.dimensions).buildTileSpecs();
  }

  iterTileSpecs(): Generator<VectorTileSpec, void, undefined> {
    return new VectorTileLayoutPlanner(this.dimensions).iterTileSpecs();
  }

  #tileSvgBounds(spec: VectorTileSpec): [number, number, number, number] {
    const scale = this.analysis.scale_factor;
    const values = [spec.x0Mm, spec.y0Mm, spec.x1Mm, spec.y1Mm];
    if (this.#printGridMm !== null) {
      const grid = this.#printGridMm;
      return values.map((value) => roundToGrid(value, grid) * grid / scale) as [number, number, number, number];
    }
    return values.map((value) => value / scale) as [number, number, number, number];
  }

  #buildTileAnalysis(spec: VectorTileSpec): SlicedVectorTile | null {
    const { analysis } = this;
    const svgDomain = analysis.svg_coordinate_domain;
    const [tileX0, tileY0, tileX1, tileY1] = this.#tileSvgBounds(spec);
    const slicer = new TileGeometrySlicer(box(tileX0, tileY0, tileX1, tileY1), -tileX0, -tileY0);

    let matchedShapes: VectorAnalysis["matched_shapes"];
    if (this.#printGridMm === null) {
      matchedShapes = slicer.sliceRecords(analysis.matched_shapes, "geometry");
    } else {
      const grid = this.#printGridMm;
      const units = [spec.x0Mm, spec.y0Mm, spec.x1Mm, spec.y1Mm].map((value) => roundToGrid(value, grid));
      const printSlicer = new TileGeometrySlicer(box(units[0]!, units[1]!, units[2]!, units[3]!), -units[0]!, -units[1]!);
      const prepared = this.#preparedPrintRegions();
      if (prepared.length !== analysis.matched_shapes.length) {
        throw new ValueError("zip() argument 2 is shorter than argument 1");
      }
      matchedShapes = [];
      analysis.matched_shapes.forEach((record, index) => {
        const geometry = slicer.sliceGeometry(record.geometry);
        if (geometry !== null) {
          matchedShapes.push({
            ...record, geometry,
            print_geometry: printSlicer.sliceGeometry(prepared[index]) ?? new GeometryCollection(),
            [PRINT_GRID_KEY]: grid,
          });
        }
      });
    }
    const clippedShapes = slicer.sliceRecords(analysis.clipped_shapes, "geometry");
    const shapeData = slicer.sliceRecords(analysis.shape_data, "poly");
    const silhouette = slicer.sliceGeometry(analysis.silhouette);
    let structurePlan: VectorStructurePlan | null = null;
    const globalPlan = analysis.structure_plan;
    if (globalPlan instanceof VectorStructurePlan && !globalPlan.envelope.isEmpty) {
      const planScale = globalPlan.mmPerUnit;
      const frame = [tileX0, tileY0, tileX1, tileY1].map((value) => value * analysis.scale_factor);
      const [x0, y0, x1, y1] = globalPlan.envelope.bounds;
      const { totalWidthMm, totalHeightMm } = this.dimensions;
      const structuralSlicer = new TileGeometrySlicer(
        box(
          spec.x0Mm === 0 ? Math.min(x0, 0.0) : frame[0]! / planScale,
          spec.y0Mm === 0 ? Math.min(y0, 0.0) : frame[1]! / planScale,
          spec.x1Mm === totalWidthMm ? Math.max(x1, frame[2]! / planScale) : frame[2]! / planScale,
          spec.y1Mm === totalHeightMm ? Math.max(y1, frame[3]! / planScale) : frame[3]! / planScale,
        ),
        -frame[0]! / planScale, -frame[1]! / planScale,
      );
      const [body, envelope, outline] = [globalPlan.body, globalPlan.envelope, globalPlan.outline]
        .map((geometry) => structuralSlicer.sliceGeometry(geometry) ?? new GeometryCollection());
      structurePlan = new VectorStructurePlan(
        body!, envelope!, outline!, globalPlan.outlineWidthMm, planScale, globalPlan.precisionGrid,
        globalPlan.innerOutlineWidthMm,
      );
    }

    if (
      !matchedShapes.length && !clippedShapes.length && !shapeData.length
      && (silhouette === null || silhouette.isEmpty)
      && (structurePlan === null || structurePlan.envelope.isEmpty)
    ) {
      return null;
    }

    const copyDict = (value: Record<string, unknown> | null): Record<string, unknown> | null =>
      value !== null && typeof value === "object" && !Array.isArray(value) ? { ...value } : null;
    const tileAnalysis = new VectorAnalysis({
      shape_data: shapeData,
      clipped_shapes: clippedShapes,
      matched_shapes: matchedShapes,
      silhouette,
      scale_factor: analysis.scale_factor,
      bbox: [0.0, 0.0, tileX1 - tileX0, tileY1 - tileY0],
      color_conf: analysis.color_conf,
      slot_names: [...analysis.slot_names],
      num_channels: analysis.num_channels,
      num_layers: analysis.num_layers,
      preview_colors: new Map(analysis.preview_colors),
      stage_timings: {},
      image_vectorizer_bounds: analysis.image_vectorizer_bounds,
      material_dynamic_layer_info: copyDict(analysis.material_dynamic_layer_info),
      material_solver_info: copyDict(analysis.material_solver_info),
      structure_plan: structurePlan,
      svg_coordinate_domain: svgDomain instanceof SvgCoordinateDomain
        ? new SvgCoordinateDomain({
          sourceGridSize: svgDomain.sourceGridSize,
          sourceMmPerUnit: svgDomain.sourceMmPerUnit,
          sourceBbox: svgDomain.sourceBbox,
          version: svgDomain.version,
          sourceViewportBounds: svgDomain.sourceViewportBounds,
          frameOriginMm: [tileX0 * analysis.scale_factor, tileY0 * analysis.scale_factor],
          frameExtentMm: [(tileX1 - tileX0) * analysis.scale_factor, (tileY1 - tileY0) * analysis.scale_factor],
        })
        : null,
    });
    return { spec, analysis: tileAnalysis, label: spec.label };
  }

  /** Yield non-empty tile analyses without retaining previous tiles. */
  *iterTiles(): Generator<SlicedVectorTile, void, undefined> {
    for (const spec of this.iterTileSpecs()) {
      const tile = this.#buildTileAnalysis(spec);
      if (tile !== null) yield tile;
    }
  }

  /** Every non-empty tile-local vector analysis. */
  slice(): SlicedVectorTile[] {
    return [...this.iterTiles()];
  }
}

/** `normalize_large_format_source_basename`: a source basename that is safe in tile file names. */
export function normalizeLargeFormatSourceBasename(sourceBasename: string | null | undefined): string {
  const base = pyStrip(String(sourceBasename || ""));
  if (!base) return "";
  return pyStrip(stripTempPrefix(sanitize(base)), " ._");
}

/** `format_large_format_tile_label`: a stable, user-facing tile label from source name and tile id. */
export function formatLargeFormatTileLabel(
  { sourceBasename, tileLabel }: { sourceBasename: string | null | undefined; tileLabel: string },
): string {
  const base = normalizeLargeFormatSourceBasename(sourceBasename);
  return base ? `${base}_${tileLabel}` : tileLabel;
}

/** `build_tile_specs`: a row/column grid of tile specs from total output dimensions. */
export function buildTileSpecs(dimensions: LargeFormatDimensions): VectorTileSpec[] {
  return new VectorTileLayoutPlanner(dimensions).buildTileSpecs();
}

/** `slice_vector_analysis_into_tiles`: partition a global analysis into non-empty tile-local analyses. */
export function sliceVectorAnalysisIntoTiles(
  analysis: VectorAnalysis, dimensions: LargeFormatDimensions, materialize: false,
): Generator<SlicedVectorTile, void, undefined>;
export function sliceVectorAnalysisIntoTiles(
  analysis: VectorAnalysis, dimensions: LargeFormatDimensions, materialize?: true,
): SlicedVectorTile[];
export function sliceVectorAnalysisIntoTiles(
  analysis: VectorAnalysis, dimensions: LargeFormatDimensions, materialize = true,
): SlicedVectorTile[] | Generator<SlicedVectorTile, void, undefined> {
  const tiler = new VectorAnalysisTiler(analysis, dimensions);
  return materialize ? tiler.slice() : tiler.iterTiles();
}
