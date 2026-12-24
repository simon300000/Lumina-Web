// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/puzzle.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Puzzle layout generation for converter puzzle mode: the layout, the preview overlay, the assembly
 * overview, piece masks and piece boundaries, shared by the preview overlay and the piece export.
 *
 * Call `await initGeos()` before the synchronous functions. `buildPuzzleLayout` and the renderers are
 * asynchronous (SHA-256 of the edge keys, OpenCV, the default font): they load what they need.
 */
import { PrinterConfig } from "../config/printer_config.ts";
import { ValueError } from "../engine/errors.ts";
import { FLOAT64, decode, roundTo } from "../lib/atan2.ts";
import { distanceTransformIndices } from "../lib/label.ts";
import { ImageDraw } from "../lib/pillow_draw.ts";
import { Image, alphaComposite } from "../lib/pillow_image.ts";
import { formatFixed, pyFloatValue, pyIntNumber, pyRound, pyRoundInt } from "../lib/py_builtins.ts";
import { hypot } from "../lib/py_math.ts";
import { Random } from "../lib/python_random.ts";
import type { ImageArray, NumberArray } from "../lib/types.ts";
import {
  type Geometry,
  GeometryCollection,
  MultiPolygon,
  Polygon,
  affineTransform,
  box,
  containsXY,
  initGeos,
  unionAll,
} from "../wasm/geos.ts";
import { PrinterConfig } from "../config/printer_config.ts";
import { initImageCodec } from "../wasm/imagecodec.ts";
import { type OpenCV, loadOpenCV } from "../wasm/opencv.ts";
import { expandOutline } from "./outline_geometry.ts";

export type PuzzleStyle = "regular" | "irregular";
export type PuzzleSizingMode = "piece_size" | "grid" | "piece_count";
export type PuzzleConnectorStyle = "classic" | "easy_cut";

type Point = readonly [number, number];
type BBox = readonly [number, number, number, number];
/** A (height, width) array; any non-zero value is true. */
export type PuzzleMask = ImageArray<NumberArray>;

/** Fixed cubic-Bezier connector preset for a shared puzzle edge. */
interface BezierConnectorPreset {
  tabSizeRatio: number;
  jitterRatio: number;
  headMultiplier: number;
  samplesPerSegment: number;
  minNeckMultiplier: number;
  minHeadMultiplier: number;
}

// Adapted from the CC0 geometry template in Draradech/jigsaw:jigsaw.html.
const BEZIER_CONNECTOR_PRESETS: Record<PuzzleConnectorStyle, BezierConnectorPreset> = {
  classic: {
    tabSizeRatio: 0.18,
    jitterRatio: 0.04,
    headMultiplier: 3.0,
    samplesPerSegment: 12,
    minNeckMultiplier: 1.5,
    minHeadMultiplier: 2.6,
  },
  easy_cut: {
    tabSizeRatio: 0.12,
    jitterRatio: 0.02,
    headMultiplier: 2.2,
    samplesPerSegment: 12,
    minNeckMultiplier: 1.35,
    minHeadMultiplier: 2.1,
  },
};

/** Intermediate mutable piece geometry. */
interface PieceGeometryRecord {
  geometry: Polygon;
  centroidPx: Point;
}

/** Configuration for building a puzzle layout (`PuzzleLayoutConfig`). */
export interface PuzzleLayoutConfig {
  /** Full layout size in preview pixel space. */
  readonly widthPx: number;
  readonly heightPx: number;
  /** Physical output size in millimeters. */
  readonly totalWidthMm: number;
  readonly totalHeightMm: number;
  readonly style: PuzzleStyle;
  readonly sizingMode: PuzzleSizingMode;
  readonly pieceWidthMm: number;
  readonly pieceHeightMm: number;
  readonly rows: number;
  readonly cols: number;
  readonly targetPieceCount: number;
  readonly seed: number | bigint;
  readonly connectorStyle: PuzzleConnectorStyle;
  readonly irregularityStrength: number;
  readonly minNeckWidthMm: number;
  readonly solidMask: PuzzleMask | null;
  readonly maskGeometry: Geometry | null;
}

export type PuzzleLayoutConfigInit =
  & Pick<PuzzleLayoutConfig, "widthPx" | "heightPx" | "totalWidthMm" | "totalHeightMm">
  & Partial<PuzzleLayoutConfig>;

/** `PuzzleLayoutConfig(...)` with the dataclass defaults. */
export function puzzleLayoutConfig(init: PuzzleLayoutConfigInit): PuzzleLayoutConfig {
  return Object.freeze({
    style: "regular",
    sizingMode: "piece_size",
    pieceWidthMm: 20.0,
    pieceHeightMm: 20.0,
    rows: 0,
    cols: 0,
    targetPieceCount: 0,
    seed: 0,
    connectorStyle: "classic",
    irregularityStrength: 0.35,
    minNeckWidthMm: 1.2,
    solidMask: null,
    maskGeometry: null,
    ...init,
  });
}

/** Single puzzle piece metadata. */
export interface PuzzlePiece {
  /** One-based row and column. */
  readonly row: number;
  readonly col: number;
  /** Stable label such as `A1`. */
  readonly label: string;
  /** Piece polygon in preview pixel space. */
  readonly polygonPx: readonly Point[];
  /** Inclusive-exclusive bounding box in preview pixels. */
  readonly bboxPx: BBox;
  /** Bounding box and centroid in millimeters, top-left origin. */
  readonly bboxMm: BBox;
  readonly centroidMm: Point;
  readonly holesPx: readonly (readonly Point[])[];
  /** Only edges between two pieces receive cutter clearance. */
  readonly cutEdgesPx: Geometry | null;
}

/** Resolved puzzle layout result. */
export interface PuzzleLayout {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly totalWidthMm: number;
  readonly totalHeightMm: number;
  readonly rows: number;
  readonly cols: number;
  readonly derivedPieceWidthMm: number;
  readonly derivedPieceHeightMm: number;
  readonly actualPieceCount: number;
  readonly layoutMode: string;
  readonly warnings: readonly string[];
  /** All puzzle pieces in row-major order. */
  readonly pieces: readonly PuzzlePiece[];
  /** The uncut artwork in preview pixels. Absent or null: the full rectangle. */
  readonly outlineFootprintPx?: Geometry | null;
}

/** The JSON payload of a piece boundary (`export_piece_boundary_geometry`). */
export interface BoundaryPayload {
  bbox_px: number[];
  polygon_px: number[][];
  holes_px: number[][][];
}

// Python's max(a, b) and min(a, b): the first argument wins ties.
const pyMax = (a: number, b: number): number => (b > a ? b : a);
const pyMin = (a: number, b: number): number => (b < a ? b : a);

/** Builds a deterministic puzzle layout from configuration. ValueError for invalid dimensions. */
export async function buildPuzzleLayout(config: PuzzleLayoutConfig): Promise<PuzzleLayout> {
  if (config.widthPx <= 0 || config.heightPx <= 0) {
    throw new ValueError("Puzzle layout requires positive preview dimensions.");
  }
  if (config.totalWidthMm <= 0 || config.totalHeightMm <= 0) {
    throw new ValueError("Puzzle layout requires positive physical dimensions.");
  }
  await initGeos();

  const [rows, cols] = resolveGrid(config);
  const rng = new Random(config.seed);
  const warnings: string[] = [];
  const minNeckPx = minNeckPixels(config);

  const vertices = buildVertices(config, rows, cols, rng);
  const horizontalEdges: EdgeMap = new Map();
  const verticalEdges: EdgeMap = new Map();

  // hashlib.sha256 of every edge key, computed up front because Web Crypto is asynchronous.
  const keys: string[] = [];
  for (let row = 1; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      keys.push(buildEdgeKey("horizontal", row, col, rows, cols, config.connectorStyle));
    }
  }
  for (let row = 0; row < rows; row += 1) {
    for (let col = 1; col < cols; col += 1) {
      keys.push(buildEdgeKey("vertical", row, col, rows, cols, config.connectorStyle));
    }
  }
  const digests = await sha256All(keys);

  let straightenedEdges = 0;
  for (let row = 1; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const start = vertices[row]![col]!;
      const end = vertices[row]![col + 1]!;
      const [edgePoints, usedConnector] = buildConnectorPoints(
        start, end, 1, config.connectorStyle, minNeckPx, digests,
        buildEdgeKey("horizontal", row, col, rows, cols, config.connectorStyle),
      );
      if (!usedConnector) straightenedEdges += 1;
      horizontalEdges.set(edgeId(row, col), edgePoints);
    }
  }

  for (let row = 0; row < rows; row += 1) {
    for (let col = 1; col < cols; col += 1) {
      const start = vertices[row]![col]!;
      const end = vertices[row + 1]![col]!;
      const [edgePoints, usedConnector] = buildConnectorPoints(
        start, end, 1, config.connectorStyle, minNeckPx, digests,
        buildEdgeKey("vertical", row, col, rows, cols, config.connectorStyle),
      );
      if (!usedConnector) straightenedEdges += 1;
      verticalEdges.set(edgeId(row, col), edgePoints);
    }
  }

  straightenedEdges += stabilizeSharedEdges(rows, cols, vertices, horizontalEdges, verticalEdges);

  if (straightenedEdges > 0) {
    warnings.push(
      `${straightenedEdges} internal edges were left straight because they were too small for interlocking tabs.`,
    );
  }

  const mmPerPxX = config.totalWidthMm / config.widthPx;
  const mmPerPxY = config.totalHeightMm / config.heightPx;

  const basePiecePolygons: [number, number, Point[]][] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      basePiecePolygons.push([
        row, col, buildPiecePolygon(row, col, rows, cols, vertices, horizontalEdges, verticalEdges),
      ]);
    }
  }

  const maskGeometry = buildMaskGeometry(config);
  const layoutMode = maskGeometry !== null ? "mask_aware" : "rectangular";
  let pieces: PuzzlePiece[];
  if (maskGeometry === null) {
    pieces = basePiecePolygons.map(([row, col, polygon]) =>
      pieceFromPolygonPoints(polygon, row + 1, col + 1, config.widthPx, config.heightPx, mmPerPxX, mmPerPxY));
  } else {
    const targetPieceAreaPx = pyMax(1.0, maskGeometry.area / Math.max(rows * cols, 1));
    const pieceRecords = buildMaskAwarePieceRecords(basePiecePolygons, maskGeometry, targetPieceAreaPx, minNeckPx);
    pieces = buildMaskAwarePieces(
      pieceRecords, config.widthPx, config.heightPx, mmPerPxX, mmPerPxY, config.heightPx / Math.max(rows, 1),
    );
    const expectedPieceCount = rows * cols;
    if (pieces.length !== expectedPieceCount) {
      warnings.push("Actual piece count differs from the requested grid after transparent-boundary cleanup.");
    }
  }

  const footprint = maskGeometry ?? box(0, 0, config.widthPx, config.heightPx);
  const sourceEdges = footprint.boundary!;
  pieces = pieces.map((piece) => ({
    ...piece,
    cutEdgesPx: new Polygon(piece.polygonPx, piece.holesPx).boundary!.difference(sourceEdges),
  }));
  return {
    widthPx: config.widthPx,
    heightPx: config.heightPx,
    totalWidthMm: config.totalWidthMm,
    totalHeightMm: config.totalHeightMm,
    rows,
    cols,
    derivedPieceWidthMm: pyRound(config.totalWidthMm / cols, 4),
    derivedPieceHeightMm: pyRound(config.totalHeightMm / rows, 4),
    actualPieceCount: pieces.length,
    layoutMode,
    warnings,
    pieces,
    outlineFootprintPx: footprint,
  };
}

/** Polygonal mask geometry for puzzle layout reuse, or null for full-rect masks. Call initGeos() first. */
export function resolvePuzzleMaskGeometry(config: PuzzleLayoutConfig): Geometry | null {
  return buildMaskGeometry(config);
}

async function sha256All(keys: readonly string[]): Promise<Map<string, Uint8Array>> {
  const encoder = new TextEncoder();
  const digests = await Promise.all(
    keys.map(async (key) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key)))),
  );
  return new Map(keys.map((key, i) => [key, digests[i]!]));
}

function pieceFromPolygonPoints(
  polygon: Point[], row: number, col: number, widthPx: number, heightPx: number, mmPerPxX: number, mmPerPxY: number,
): PuzzlePiece {
  const bboxPx = polygonBbox(polygon, widthPx, heightPx);
  const centroidPx = polygonCentroid(polygon);
  return {
    row,
    col,
    label: formatPieceLabel(row - 1, col - 1),
    polygonPx: polygon,
    bboxPx,
    bboxMm: [
      pyRound(bboxPx[0] * mmPerPxX, 4),
      pyRound(bboxPx[1] * mmPerPxY, 4),
      pyRound(bboxPx[2] * mmPerPxX, 4),
      pyRound(bboxPx[3] * mmPerPxY, 4),
    ],
    centroidMm: [pyRound(centroidPx[0] * mmPerPxX, 4), pyRound(centroidPx[1] * mmPerPxY, 4)],
    holesPx: [],
    cutEdgesPx: null,
  };
}

/** Cached or mask-derived geometry for transparent-aware layouts. */
function buildMaskGeometry(config: PuzzleLayoutConfig): Geometry | null {
  if (config.maskGeometry !== null) return normalizePolygonalGeometry(config.maskGeometry);
  if (config.solidMask === null) return null;

  const mask = config.solidMask;
  if (mask.channels !== 1 || mask.height !== config.heightPx || mask.width !== config.widthPx) {
    throw new ValueError("Puzzle solid mask shape does not match preview dimensions.");
  }
  const { data, width, height } = mask;
  let any = false;
  let all = true;
  for (let i = 0; i < data.length; i += 1) {
    if (data[i] !== 0) any = true;
    else all = false;
  }
  if (!any || all) return null;

  // Preserve the whole area of each occupied pixel. Tracing pixel centres
  // instead shrinks the body and widens every genuine hole by one pixel.
  const boxes: Polygon[] = [];
  for (let y = 0; y < height; y += 1) {
    let start = -1;
    for (let x = 0; x <= width; x += 1) {
      const solid = x < width && data[y * width + x] !== 0;
      if (solid && start < 0) start = x;
      else if (!solid && start >= 0) {
        boxes.push(box(start, y, x, y + 1));
        start = -1;
      }
    }
  }
  return unionAll(boxes).simplify(0);
}

/** Normalizes polygonal geometry and drops non-polygon parts. */
function normalizePolygonalGeometry(geometry: Geometry | null): Geometry | null {
  if (geometry === null || geometry.isEmpty) return null;

  const candidate = !geometry.isValid ? geometry.buffer(0) : geometry;
  if (candidate.isEmpty) return null;
  if (candidate instanceof Polygon) return candidate;
  if (candidate instanceof MultiPolygon) return candidate;
  if (candidate instanceof GeometryCollection) {
    const polygons = candidate.geoms.filter(
      (part) => (part instanceof Polygon || part instanceof MultiPolygon) && !part.isEmpty,
    );
    if (polygons.length === 0) return null;
    return normalizePolygonalGeometry(unionAll(polygons));
  }
  return null;
}

/** Clips base puzzle cells to the solid mask and merges tiny fragments. */
function buildMaskAwarePieceRecords(
  basePiecePolygons: readonly [number, number, Point[]][],
  maskGeometry: Geometry,
  targetPieceAreaPx: number,
  minNeckPx: number,
): PieceGeometryRecord[] {
  let records: PieceGeometryRecord[] = [];
  for (const [, , polygonPoints] of basePiecePolygons) {
    const basePolygon = normalizePolygonalGeometry(new Polygon(polygonPoints));
    if (basePolygon === null) continue;
    const clipped = normalizePolygonalGeometry(basePolygon.intersection(maskGeometry));
    for (const polygonPart of iterPolygonParts(clipped)) {
      if (polygonPart.area < 1.0) continue;
      const centroid = polygonPart.centroid;
      records.push({ geometry: polygonPart, centroidPx: [centroid.x, centroid.y] });
    }
  }

  if (records.length === 0) {
    records = iterPolygonParts(maskGeometry).map((polygonPart) => {
      const centroid = polygonPart.centroid;
      return { geometry: polygonPart, centroidPx: [centroid.x, centroid.y] };
    });
  }

  return mergeSmallPieceRecords(records, maskGeometry, targetPieceAreaPx, minNeckPx);
}

/** Flattens polygonal geometry into individual polygon parts. */
function iterPolygonParts(geometry: Geometry | null): Polygon[] {
  const normalized = normalizePolygonalGeometry(geometry);
  if (normalized === null) return [];
  if (normalized instanceof Polygon) return [normalized];
  if (normalized instanceof MultiPolygon) return normalized.geoms.filter((polygon) => !polygon.isEmpty);
  return [];
}

/** Merges tiny boundary fragments into adjacent printable pieces. */
function mergeSmallPieceRecords(
  records: readonly PieceGeometryRecord[], maskGeometry: Geometry, targetPieceAreaPx: number, minNeckPx: number,
): PieceGeometryRecord[] {
  const mutableRecords = [...records];
  while (mutableRecords.length > 1) {
    const mergeIndex = findRecordToMerge(mutableRecords, maskGeometry, targetPieceAreaPx, minNeckPx);
    if (mergeIndex === null) break;

    const targetIndex = chooseMergeNeighbor(mergeIndex, mutableRecords, maskGeometry, targetPieceAreaPx);
    if (targetIndex === null) break;

    const sourceRecord = mutableRecords[mergeIndex]!;
    const targetRecord = mutableRecords[targetIndex]!;
    const mergedGeometry = normalizePolygonalGeometry(sourceRecord.geometry.union(targetRecord.geometry));
    if (!(mergedGeometry instanceof Polygon)) break;
    const centroid = mergedGeometry.centroid;
    mutableRecords[targetIndex] = { geometry: mergedGeometry, centroidPx: [centroid.x, centroid.y] };
    mutableRecords.splice(mergeIndex, 1);
  }
  return mutableRecords;
}

/** `min(candidates, key=area)`: the first record with the smallest area. */
function smallestArea(candidates: readonly number[], records: readonly PieceGeometryRecord[]): number {
  let best = candidates[0]!;
  let bestArea = records[best]!.geometry.area;
  for (const index of candidates.slice(1)) {
    const area = records[index]!.geometry.area;
    if (area < bestArea) {
      best = index;
      bestArea = area;
    }
  }
  return best;
}

/** Picks the next fragile record that should be merged away. */
function findRecordToMerge(
  records: readonly PieceGeometryRecord[], maskGeometry: Geometry, targetPieceAreaPx: number, minNeckPx: number,
): number | null {
  const boundaryCandidates: number[] = [];
  const interiorCandidates: number[] = [];
  records.forEach((record, index) => {
    const touchesBoundary = touchesMaskBoundary(record.geometry, maskGeometry);
    const minSpan = geometryMinSpan(record.geometry);
    const areaLimit = targetPieceAreaPx * (touchesBoundary ? 0.45 : 0.18);
    const spanLimit = pyMax(minNeckPx * (touchesBoundary ? 0.95 : 0.7), 4.0);
    if (record.geometry.area < areaLimit || minSpan < spanLimit) {
      if (touchesBoundary) boundaryCandidates.push(index);
      else interiorCandidates.push(index);
    }
  });

  if (boundaryCandidates.length > 0) return smallestArea(boundaryCandidates, records);
  if (interiorCandidates.length > 0) return smallestArea(interiorCandidates, records);
  return null;
}

type Score = readonly number[];

/** Python tuple comparison for tuples of numbers of the same length. */
function compareScores(a: Score, b: Score): number {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
}

/** Chooses the best adjacent record to absorb a fragile piece. */
function chooseMergeNeighbor(
  sourceIndex: number, records: readonly PieceGeometryRecord[], maskGeometry: Geometry, targetPieceAreaPx: number,
): number | null {
  const sourceRecord = records[sourceIndex]!;
  const sourceIsBoundary = touchesMaskBoundary(sourceRecord.geometry, maskGeometry);
  let bestIndex: number | null = null;
  let bestScore: Score | null = null;

  records.forEach((candidate, index) => {
    if (index === sourceIndex) return;
    const sharedBoundary = sourceRecord.geometry.boundary!.intersection(candidate.geometry.boundary!).length;
    if (sharedBoundary <= 0.5) return;
    const candidateIsBoundary = touchesMaskBoundary(candidate.geometry, maskGeometry);
    const mergedArea = sourceRecord.geometry.area + candidate.geometry.area;
    const areaPenalty = Math.abs(mergedArea - targetPieceAreaPx);
    const score = [sourceIsBoundary && candidateIsBoundary ? 1 : 0, sharedBoundary, -areaPenalty];
    if (bestScore === null || compareScores(score, bestScore) > 0) {
      bestScore = score;
      bestIndex = index;
    }
  });

  return bestIndex;
}

/** Whether geometry touches the outer boundary of the solid mask. */
function touchesMaskBoundary(geometry: Geometry, maskGeometry: Geometry): boolean {
  return geometry.boundary!.intersection(maskGeometry.boundary!).length > 0.5;
}

/** The smaller span of a geometry bounding box. */
function geometryMinSpan(geometry: Geometry): number {
  const [minX, minY, maxX, maxY] = geometry.bounds;
  return pyMin(maxX - minX, maxY - minY);
}

/** Converts merged mask-aware records into stable puzzle pieces. */
function buildMaskAwarePieces(
  pieceRecords: readonly PieceGeometryRecord[],
  widthPx: number,
  heightPx: number,
  mmPerPxX: number,
  mmPerPxY: number,
  derivedPieceHeightPx: number,
): PuzzlePiece[] {
  if (pieceRecords.length === 0) return [];

  const groupedRows = groupRecordsByRow(pieceRecords, pyMax(derivedPieceHeightPx * 0.5, 8.0));
  const pieces: PuzzlePiece[] = [];
  groupedRows.forEach((rowGroup, rowIndex) => {
    const sortedGroup = [...rowGroup].sort((a, b) => a.centroidPx[0] - b.centroidPx[0]);
    sortedGroup.forEach((record, colIndex) => {
      pieces.push(
        pieceFromGeometry(record.geometry, rowIndex + 1, colIndex + 1, widthPx, heightPx, mmPerPxX, mmPerPxY),
      );
    });
  });
  return pieces;
}

/** Python 3.12's `sum()` of floats: Neumaier's compensated sum, starting from the int 0. */
function pySum(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let result = 0 + values[0]!;
  let compensation = 0;
  for (const x of values.slice(1)) {
    const t = result + x;
    if (Math.abs(result) >= Math.abs(x)) compensation += result - t + x;
    else compensation += x - t + result;
    result = t;
  }
  if (compensation !== 0 && Number.isFinite(compensation)) result += compensation;
  return result;
}

/** Groups piece records into stable visual rows using centroid Y. */
function groupRecordsByRow(
  pieceRecords: readonly PieceGeometryRecord[], rowTolerancePx: number,
): PieceGeometryRecord[][] {
  const groups: PieceGeometryRecord[][] = [];
  const ordered = [...pieceRecords].sort((a, b) =>
    compareScores([a.centroidPx[1], a.centroidPx[0]], [b.centroidPx[1], b.centroidPx[0]]));
  for (const record of ordered) {
    let placed = false;
    for (const group of groups) {
      const averageY = pySum(group.map((item) => item.centroidPx[1])) / group.length;
      if (Math.abs(record.centroidPx[1] - averageY) <= rowTolerancePx) {
        group.push(record);
        placed = true;
        break;
      }
    }
    if (!placed) groups.push([record]);
  }
  return groups;
}

function ringPoints(xy: Float64Array): Point[] {
  const out: Point[] = [];
  for (let i = 0; i + 2 < xy.length; i += 2) out.push([xy[i]!, xy[i + 1]!]);
  return out;
}

/** Converts polygon geometry into the final puzzle piece representation. */
function pieceFromGeometry(
  geometry: Polygon, row: number, col: number, widthPx: number, heightPx: number, mmPerPxX: number, mmPerPxY: number,
): PuzzlePiece {
  const exterior = ringPoints(geometry.exterior.xy);
  const bboxPx = geometryBbox(geometry, widthPx, heightPx);
  const centroid = geometry.centroid;
  return {
    row,
    col,
    label: formatPieceLabel(row - 1, col - 1),
    polygonPx: exterior,
    bboxPx,
    bboxMm: [
      pyRound(bboxPx[0] * mmPerPxX, 4),
      pyRound(bboxPx[1] * mmPerPxY, 4),
      pyRound(bboxPx[2] * mmPerPxX, 4),
      pyRound(bboxPx[3] * mmPerPxY, 4),
    ],
    centroidMm: [pyRound(centroid.x * mmPerPxX, 4), pyRound(centroid.y * mmPerPxY, 4)],
    holesPx: geometry.interiors
      .filter((interior) => interior.xy.length >= 8)
      .map((interior) => ringPoints(interior.xy)),
    cutEdgesPx: null,
  };
}

/** Clamps polygon bounds into an inclusive-exclusive preview bbox. */
function geometryBbox(geometry: Polygon, widthPx: number, heightPx: number): BBox {
  const [minX, minY, maxX, maxY] = geometry.bounds;
  return clampBbox(minX, minY, maxX, maxY, widthPx, heightPx);
}

function clampBbox(minX: number, minY: number, maxX: number, maxY: number, widthPx: number, heightPx: number): BBox {
  const x0 = Math.max(0, Math.floor(minX) - 1);
  const y0 = Math.max(0, Math.floor(minY) - 1);
  const x1 = Math.min(widthPx, Math.ceil(maxX) + 2);
  const y1 = Math.min(heightPx, Math.ceil(maxY) + 2);
  return [x0, y0, Math.max(x0 + 1, x1), Math.max(y0 + 1, y1)];
}

function checkMaskShape(mask: PuzzleMask, layout: PuzzleLayout, message: string): void {
  if (mask.channels !== 1 || mask.height !== layout.heightPx || mask.width !== layout.widthPx) {
    throw new ValueError(message);
  }
}

/**
 * Renders a transparent RGBA overlay aligned to preview pixel space. Pass `cv` to reuse a loaded
 * OpenCV; it is only needed for mask-aware layouts with a visibility mask.
 */
export async function renderPuzzleOverlay(
  layout: PuzzleLayout, labelsEnabled = false, visibilityMask: PuzzleMask | null = null, cv?: OpenCV,
): Promise<Image> {
  let overlay = Image.new("RGBA", layout.widthPx, layout.heightPx, [0, 0, 0, 0]);
  const draw = new ImageDraw(overlay);
  if (labelsEnabled) await initImageCodec();
  const lineWidth = Math.max(1, Math.floor(layout.widthPx / 320));
  const lineColor = [20, 184, 166, 255];

  for (const piece of layout.pieces) {
    const points = clampOverlayPoints(piece.polygonPx, layout.widthPx, layout.heightPx);
    if (points.length < 2) continue;
    draw.line([...points, points[0]!], lineColor, lineWidth);
    for (const hole of piece.holesPx) {
      const holePoints = clampOverlayPoints(hole, layout.widthPx, layout.heightPx);
      if (holePoints.length >= 2) draw.line([...holePoints, holePoints[0]!], lineColor, lineWidth);
    }
    if (labelsEnabled) {
      const cx = (piece.centroidMm[0] * layout.widthPx) / pyMax(layout.totalWidthMm, 1e-6);
      const cy = (piece.centroidMm[1] * layout.heightPx) / pyMax(layout.totalHeightMm, 1e-6);
      const text = piece.label;
      const textBbox = draw.textbbox(0, 0, text);
      const textW = textBbox[2] - textBbox[0];
      const textH = textBbox[3] - textBbox[1];
      const pad = 2;
      const rect = [
        pyRoundInt(cx - textW / 2 - pad),
        pyRoundInt(cy - textH / 2 - pad),
        pyRoundInt(cx + textW / 2 + pad),
        pyRoundInt(cy + textH / 2 + pad),
      ] as const;
      draw.roundedRectangle(rect, 4, { fill: [15, 23, 42, 176] });
      draw.text(pyRoundInt(cx - textW / 2), pyRoundInt(cy - textH / 2), text, [255, 255, 255, 255]);
    }
  }

  if (visibilityMask !== null) {
    checkMaskShape(visibilityMask, layout, "Puzzle overlay visibility mask shape does not match layout dimensions.");
    const overlayArray = Uint8Array.from(overlay.data as Uint8Array);
    const size = layout.widthPx * layout.heightPx;
    let visible = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) visible[i] = visibilityMask.data[i] !== 0 ? 1 : 0;
    if (layout.layoutMode === "mask_aware") {
      const radiusPx = Math.max(1, Math.ceil(lineWidth / 2));
      const maskU8 = visible.map((value) => (value ? 255 : 0));
      cv ??= await loadOpenCV();
      const dilated = cv.dilate(
        { data: maskU8, height: layout.heightPx, width: layout.widthPx, channels: 1 },
        { data: new Uint8Array(9).fill(1), height: 3, width: 3, channels: 1 },
        radiusPx,
      );
      visible = dilated.data.map((value) => (value !== 0 ? 1 : 0));
    }
    for (let i = 0; i < size; i += 1) {
      const solidAlpha = visible[i] ? 255 : 0;
      overlayArray[i * 4 + 3] = Math.min(overlayArray[i * 4 + 3]!, solidAlpha);
    }
    overlay = Image.fromArray({ data: overlayArray, height: layout.heightPx, width: layout.widthPx, channels: 4 });
  }

  return overlay;
}

/** Clamps preview overlay coordinates into the drawable pixel canvas. */
function clampOverlayPoints(points: readonly Point[], widthPx: number, heightPx: number): Point[] {
  const maxX = pyMax(0.0, widthPx - 1);
  const maxY = pyMax(0.0, heightPx - 1);
  return points.map(([x, y]) => [pyMin(pyMax(x, 0.0), maxX), pyMin(pyMax(y, 0.0), maxY)]);
}

/** A stable spreadsheet-style piece label such as `A1` or `AA12`, from zero-based indices. */
function formatPieceLabel(rowIndex: number, colIndex: number): string {
  let rowValue = rowIndex + 1;
  const letters: string[] = [];
  while (rowValue > 0) {
    const remainder = (rowValue - 1) % 26;
    rowValue = Math.floor((rowValue - 1) / 26);
    letters.push(String.fromCharCode(65 + remainder));
  }
  return `${letters.reverse().join("")}${colIndex + 1}`;
}

/**
 * Renders an assembly overview from the full source RGBA image (H, W, 4) and the layout. Without a
 * visibility mask, pixels with alpha > 0 are visible.
 */
export async function renderAssemblyOverview(
  sourceRgba: ImageArray<NumberArray>,
  layout: PuzzleLayout,
  labelsEnabled = false,
  options: { visibilityMask?: PuzzleMask | null; cv?: OpenCV } = {},
): Promise<Image> {
  const { data, height, width, channels } = sourceRgba;
  const base = Image.fromArray({ data: Uint8Array.from(data), height, width, channels });
  let visibilityMask = options.visibilityMask ?? null;
  if (visibilityMask === null) {
    const alpha = new Uint8Array(height * width);
    for (let i = 0; i < alpha.length; i += 1) alpha[i] = data[i * 4 + 3]! > 0 ? 1 : 0;
    visibilityMask = { data: alpha, height, width, channels: 1 };
  }
  const overlay = await renderPuzzleOverlay(layout, labelsEnabled, visibilityMask, options.cv);
  return alphaComposite(base, overlay);
}

/** Exports the piece on the crop-local worker grid, with clearance only at cuts. */
export function exportPieceBoundaryGeometry(
  piece: PuzzlePiece, options: { rasterSize?: readonly [number, number] | null; insetPx?: number } = {},
): BoundaryPayload {
  const { rasterSize = null, insetPx = 0.0 } = options;
  const [x0, y0, x1, y1] = piece.bboxPx;
  const [sx, sy] = rasterSize === null ? [1.0, 1.0] : [rasterSize[0] / (x1 - x0), rasterSize[1] / (y1 - y0)];
  if (insetPx <= 0) {
    const local = (ring: readonly Point[]): number[][] => ring.map(([x, y]) => [(x - x0) * sx, (y - y0) * sy]);
    return { bbox_px: [...piece.bboxPx], polygon_px: local(piece.polygonPx), holes_px: piece.holesPx.map(local) };
  }
  const transform = [sx, 0.0, 0.0, sy, -x0 * sx, -y0 * sy] as const;
  let polygon: Geometry = affineTransform(new Polygon(piece.polygonPx, piece.holesPx), transform);
  let cuts = piece.cutEdgesPx;
  let printable: Geometry;
  if (cuts === null) {
    // A standalone piece has no layout to distinguish shared and outer edges.
    printable = polygon.buffer(-insetPx, { joinStyle: "mitre" });
  } else {
    cuts = affineTransform(cuts, transform);
    printable = polygon.difference(cuts.buffer(insetPx, { capStyle: "flat", joinStyle: "mitre" }));
  }
  if (printable instanceof Polygon && !printable.isEmpty) polygon = printable;
  const result = polygon as Polygon;
  return {
    bbox_px: [...piece.bboxPx],
    polygon_px: geometryRingToJson(result.exterior.xy),
    holes_px: result.interiors.map((ring) => geometryRingToJson(ring.xy)),
  };
}

/**
 * Insets a crop-local puzzle boundary payload by a cutter clearance. If the inset would destroy a
 * fragile polygon, the original payload is returned unchanged. Call initGeos() first.
 */
export function insetBoundaryGeometryPayload(
  payload: BoundaryPayload | Readonly<Record<string, unknown>>, insetPx: number,
): BoundaryPayload {
  const clonedPayload = cloneBoundaryPayload(payload as Readonly<Record<string, unknown>>);
  if (insetPx <= 0.0) return clonedPayload;

  const polygonPoints = clonedPayload.polygon_px;
  if (polygonPoints.length < 3) return clonedPayload;

  const polygon = new Polygon(
    polygonPoints as unknown as Point[],
    clonedPayload.holes_px as unknown as Point[][],
  );
  const normalizedPolygon = normalizePolygonalGeometry(polygon);
  if (!(normalizedPolygon instanceof Polygon)) return clonedPayload;

  const insetGeometry = normalizePolygonalGeometry(normalizedPolygon.buffer(-pyFloatValue(insetPx), { joinStyle: 2 }));
  if (!(insetGeometry instanceof Polygon)) return clonedPayload;

  return {
    bbox_px: clonedPayload.bbox_px,
    polygon_px: geometryRingToJson(insetGeometry.exterior.xy),
    holes_px: insetGeometry.interiors
      .filter((interior) => interior.xy.length >= 8)
      .map((interior) => geometryRingToJson(interior.xy)),
  };
}

/** Python truthiness of `payload.get(key) or []` for JSON-like values. */
function orEmpty(value: unknown): unknown {
  if (value === undefined || value === null || value === false || value === 0 || value === "") return [];
  if (Array.isArray(value) && value.length === 0) return [];
  return value;
}

/** A normalized JSON-compatible boundary payload copy. */
function cloneBoundaryPayload(payload: Readonly<Record<string, unknown>>): BoundaryPayload {
  const items = (value: unknown): unknown[] => (Array.isArray(value) ? value : Array.from(value as Iterable<unknown>));
  return {
    bbox_px: items(orEmpty(payload.bbox_px)).map((value) => pyIntNumber(value)),
    polygon_px: coercePayloadRing(orEmpty(payload.polygon_px)),
    holes_px: items(orEmpty(payload.holes_px)).map((hole) => coercePayloadRing(hole)),
  };
}

/** Coerces an arbitrary payload point ring to `[[x, y], ...]` floats. */
function coercePayloadRing(points: unknown): number[][] {
  const ring: number[][] = [];
  if (!Array.isArray(points)) return ring;
  for (const point of points) {
    if (!Array.isArray(point) || point.length < 2) continue;
    ring.push([pyFloatValue(point[0]), pyFloatValue(point[1])]);
  }
  return ring;
}

/** A closed coordinate sequence as a JSON point ring without the closing point. */
function geometryRingToJson(xy: Float64Array): number[][] {
  const out: number[][] = [];
  for (let i = 0; i + 2 < xy.length; i += 2) out.push([xy[i]!, xy[i + 1]!]);
  return out;
}

/**
 * Rasterizes a piece polygon into a local alpha mask: the bounding box and a uint8 (H, W) mask of 0 and
 * 255 within it, testing pixel centres. Call initGeos() first.
 */
export function rasterizePieceMask(piece: PuzzlePiece): [BBox, ImageArray] {
  const [x0, y0, x1, y1] = piece.bboxPx;
  const width = x1 - x0;
  const height = y1 - y0;
  const xs = new Float64Array(width * height);
  const ys = new Float64Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      xs[y * width + x] = x0 + x + 0.5;
      ys[y * width + x] = y0 + y + 0.5;
    }
  }
  const inside = containsXY(new Polygon(piece.polygonPx, piece.holesPx), xs, ys);
  return [piece.bboxPx, { data: inside.map((value) => value * 255), height, width, channels: 1 }];
}

const HIGH_FIDELITY_PIXELS_PER_MM = 10.0;

/** The physical mm/px spacing used when meshing a puzzle piece. */
export function puzzlePiecePixelScale(modelingMode = "high-fidelity", materialSource: string | null = null): number {
  return modelingMode === "pixel" && materialSource !== "material_archive"
    ? PrinterConfig.NOZZLE_WIDTH : 1.0 / HIGH_FIDELITY_PIXELS_PER_MM;
}

/** The shared worker grid of one piece. */
export function resolvePuzzlePieceRasterGrid(
  piece: PuzzlePiece, modelingMode = "high-fidelity", materialSource: string | null = null,
): [widthPx: number, heightPx: number, pixelScaleMm: number] {
  const pixelScale = puzzlePiecePixelScale(modelingMode, materialSource);
  const [x0, y0, x1, y1] = piece.bboxMm;
  const cells = (sizeMm: number): number => Math.max(1, pyRoundInt(pyMax(0.0, sizeMm) / pixelScale));
  return [cells(x1 - x0), cells(y1 - y0), pixelScale];
}

/** The outline regions outside and inside the uncut artwork, in preview pixels. Call initGeos() first. */
export function puzzleSourceOutline(layout: PuzzleLayout, outerMm: number, innerMm: number): Geometry {
  const footprint = layout.outlineFootprintPx ?? box(0, 0, layout.widthPx, layout.heightPx);
  const pixelsPerMm = layout.widthPx / layout.totalWidthMm;
  return expandOutline(footprint, outerMm * pixelsPerMm, innerMm * pixelsPerMm).difference(footprint);
}

/**
 * Sample the uncut band and continue the cut clearance through it. The mask has `size` cells for the
 * piece's bounding box plus a border of `radius + 1` cells, with values 0 and 1. Call initGeos() first.
 */
export function puzzleFrameMask(
  layout: PuzzleLayout, piece: PuzzlePiece, size: readonly [width: number, height: number], radius: number,
  sourceOutline: Geometry | null = null,
): { data: Uint8Array; width: number; height: number } {
  const [width, height] = size;
  const [x0, y0, x1, y1] = piece.bboxPx;
  const sx = width / (x1 - x0);
  const sy = height / (y1 - y0);
  const pad = radius + 1;
  // Include neighbouring polygons even when only their expanded bands reach this crop.
  const halo = 2 * pad;
  const local = [sx, 0.0, 0.0, sy, halo - x0 * sx, halo - y0 * sy] as const;
  const window = box(x0 - halo / sx, y0 - halo / sy, x1 + halo / sx, y1 + halo / sy);
  const localPolygon = (part: PuzzlePiece): Geometry =>
    affineTransform(new Polygon(part.polygonPx, part.holesPx), local);
  const own = localPolygon(piece);
  const others = unionAll(layout.pieces
    .filter((other) => other.label !== piece.label && window.intersects(box(...other.bboxPx))).map(localPolygon));
  let ring: Geometry;
  if (sourceOutline === null) {
    const body = own.union(others);
    ring = body.buffer(radius).difference(body);
  } else ring = affineTransform(sourceOutline.intersection(window), local);

  const [columns, rows] = [width + 2 * halo, height + 2 * halo];
  const xs = Float64Array.from({ length: columns * rows }, (_, cell) => cell % columns + 0.5);
  const ys = Float64Array.from({ length: columns * rows }, (_, cell) => Math.floor(cell / columns) + 0.5);
  const result = containsXY(ring, xs, ys);
  if (!others.isEmpty && result.includes(1)) {
    /** Squared distances to the nearest cell of the geometry (`distance_transform_edt`). */
    const squaredDistances = (geometry: Geometry): Float64Array => {
      const outside = containsXY(geometry, xs, ys).map((value) => 1 - value);
      const nearest = distanceTransformIndices(outside, rows, columns);
      return Float64Array.from(outside, (_, cell) => {
        const dy = nearest[cell]! - Math.floor(cell / columns);
        const dx = nearest[columns * rows + cell]! - cell % columns;
        return dy * dy + dx * dx;
      });
    };
    const here = squaredDistances(own);
    const there = squaredDistances(others);
    // One worker cell per side at an exterior cut endpoint. Never grow into a tab.
    // This is `cv2.erode()` with a 3x3 kernel: cells beyond the border do not count.
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < columns; x += 1) {
        for (let ny = Math.max(0, y - 1); ny <= Math.min(rows - 1, y + 1); ny += 1) {
          for (let nx = Math.max(0, x - 1); nx <= Math.min(columns - 1, x + 1); nx += 1) {
            if (here[ny * columns + nx]! >= there[ny * columns + nx]!) result[y * columns + x] = 0;
          }
        }
      }
    }
  }
  const mask = { data: new Uint8Array((columns - 2 * pad) * (rows - 2 * pad)), width: columns - 2 * pad, height: rows - 2 * pad };
  for (let y = 0; y < mask.height; y += 1) {
    const start = (y + pad) * columns + pad;
    mask.data.set(result.subarray(start, start + mask.width), y * mask.width);
  }
  return mask;
}

function resolveGrid(config: PuzzleLayoutConfig): [number, number] {
  if (config.sizingMode === "grid") {
    return [Math.max(1, Math.trunc(config.rows || 1)), Math.max(1, Math.trunc(config.cols || 1))];
  }

  if (config.sizingMode === "piece_count") {
    const target = Math.max(1, Math.trunc(config.targetPieceCount || 1));
    const aspect = config.totalWidthMm / pyMax(config.totalHeightMm, 1e-6);
    let bestRows = 1;
    let bestCols = target;
    let bestScore = Infinity;
    const searchLimit = Math.max(1, Math.ceil(Math.sqrt(target) * 3));
    for (let rows = 1; rows <= Math.max(target, searchLimit); rows += 1) {
      const cols = Math.max(1, pyRoundInt(target / rows));
      const pieceCount = rows * cols;
      const gridAspect = cols / rows;
      const score = Math.abs(pieceCount - target) * 1000 + Math.abs(gridAspect - aspect) * 100;
      if (score < bestScore) {
        bestRows = rows;
        bestCols = cols;
        bestScore = score;
      }
    }
    return [bestRows, bestCols];
  }

  const pieceWidth = pyMax(config.pieceWidthMm, 1e-6);
  const pieceHeight = pyMax(config.pieceHeightMm, 1e-6);
  const cols = Math.max(1, pyRoundInt(config.totalWidthMm / pieceWidth));
  const rows = Math.max(1, pyRoundInt(config.totalHeightMm / pieceHeight));
  return [rows, cols];
}

function buildVertices(config: PuzzleLayoutConfig, rows: number, cols: number, rng: Random): Point[][] {
  const xCoords = Array.from({ length: cols + 1 }, (_, col) => (config.widthPx * col) / cols);
  const yCoords = Array.from({ length: rows + 1 }, (_, row) => (config.heightPx * row) / rows);
  const vertices: Point[][] = yCoords.map((y) => xCoords.map((x): Point => [x, y]));

  if (config.style !== "irregular") return vertices;

  const cellW = config.widthPx / cols;
  const cellH = config.heightPx / rows;
  const minNeckPx = minNeckPixels(config);
  const maxShiftX = pyMax(
    0.0, pyMin(cellW * 0.32 * config.irregularityStrength, pyMax((cellW - minNeckPx) * 0.25, 0.0)),
  );
  const maxShiftY = pyMax(
    0.0, pyMin(cellH * 0.32 * config.irregularityStrength, pyMax((cellH - minNeckPx) * 0.25, 0.0)),
  );

  for (let row = 1; row < rows; row += 1) {
    for (let col = 1; col < cols; col += 1) {
      const baseX = xCoords[col]!;
      const baseY = yCoords[row]!;
      const leftBound = xCoords[col - 1]! + minNeckPx * 0.5;
      const rightBound = xCoords[col + 1]! - minNeckPx * 0.5;
      const topBound = yCoords[row - 1]! + minNeckPx * 0.5;
      const bottomBound = yCoords[row + 1]! - minNeckPx * 0.5;

      const shiftedX = baseX + rng.uniform(-maxShiftX, maxShiftX);
      const shiftedY = baseY + rng.uniform(-maxShiftY, maxShiftY);
      const clampedX = pyMin(pyMax(shiftedX, leftBound), rightBound);
      const clampedY = pyMin(pyMax(shiftedY, topBound), bottomBound);
      vertices[row]![col] = [clampedX, clampedY];
    }
  }

  return vertices;
}

function buildConnectorPoints(
  start: Point,
  end: Point,
  sign: number,
  connectorStyle: PuzzleConnectorStyle,
  minNeckPx: number,
  digests: ReadonlyMap<string, Uint8Array>,
  edgeKey: string | null = null,
): [readonly Point[], boolean] {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const length = hypot(dx, dy);
  if (length <= 1e-6) return [[start, end], false];

  const preset = BEZIER_CONNECTOR_PRESETS[connectorStyle];
  const neckSpanPx = 2.0 * preset.tabSizeRatio * length;
  const headSpanPx = 4.0 * preset.tabSizeRatio * length;
  const requiredNeckSpanPx = pyMax(minNeckPx * preset.minNeckMultiplier, 8.0);
  const requiredHeadSpanPx = pyMax(minNeckPx * preset.minHeadMultiplier, 12.0);
  if (neckSpanPx < requiredNeckSpanPx || headSpanPx < requiredHeadSpanPx) return [[start, end], false];

  const tangent: Point = [dx / length, dy / length];
  const normal: Point = [-tangent[1], tangent[0]];
  const key = edgeKey ||
    `${connectorStyle}:${formatFixed(start[0], 4)}:${formatFixed(start[1], 4)}:` +
      `${formatFixed(end[0], 4)}:${formatFixed(end[1], 4)}:${sign}`;
  const digest = digests.get(key);
  if (digest === undefined) throw new Error(`no SHA-256 digest for the edge key ${key}`);
  const params = resolveConnectorParams(digest, preset);
  const normalSign = params.flip * (sign >= 0 ? 1 : -1);
  const controlPoints = buildConnectorControlPoints(params);
  const cubicPoints: Point[] = [];
  const segments = [
    [0, 1, 2, 3, false],
    [3, 4, 5, 6, false],
    [6, 7, 8, 9, true],
  ] as const;
  for (const [i0, i1, i2, i3, includeEndpoint] of segments) {
    cubicPoints.push(
      ...sampleCubicConnectorSegment(
        start, tangent, normal, length, normalSign,
        controlPoints[i0]!, controlPoints[i1]!, controlPoints[i2]!, controlPoints[i3]!,
        preset.samplesPerSegment, includeEndpoint,
      ),
    );
  }

  return [cubicPoints, true];
}

/** Deterministic normalized control-point parameters for one shared edge. */
interface ConnectorParams {
  flip: number;
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  tabSizeRatio: number;
  headMultiplier: number;
}

/** A stable edge identity for deterministic connector geometry. */
function buildEdgeKey(
  orientation: string, row: number, col: number, rows: number, cols: number, connectorStyle: PuzzleConnectorStyle,
): string {
  return `${orientation}:${row}:${col}:${rows}:${cols}:${connectorStyle}`;
}

/** Deterministic tab parameters from the SHA-256 digest of a stable edge key. */
function resolveConnectorParams(digest: Uint8Array, preset: BezierConnectorPreset): ConnectorParams {
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const values = Array.from({ length: 6 }, (_, index) => view.getUint32(index * 4, false) / 0xffffffff);
  const jitter = preset.jitterRatio;
  return {
    flip: values[0]! < 0.5 ? -1 : 1,
    a: (values[1]! * 2.0 - 1.0) * jitter,
    b: (values[2]! * 2.0 - 1.0) * jitter,
    c: (values[3]! * 2.0 - 1.0) * jitter,
    d: (values[4]! * 2.0 - 1.0) * jitter,
    e: (values[5]! * 2.0 - 1.0) * jitter,
    tabSizeRatio: preset.tabSizeRatio,
    headMultiplier: preset.headMultiplier,
  };
}

/** Normalized Draradech-style control points for one connector edge. */
function buildConnectorControlPoints(params: ConnectorParams): Point[] {
  const t = params.tabSizeRatio;
  const headHeight = params.headMultiplier * t;
  return [
    [0.0, 0.0],
    [0.2, params.a],
    [0.5 + params.b + params.d, -t + params.c],
    [0.5 - t + params.b, t + params.c],
    [0.5 - 2.0 * t + params.b - params.d, headHeight + params.c],
    [0.5 + 2.0 * t + params.b - params.d, headHeight + params.c],
    [0.5 + t + params.b, t + params.c],
    [0.5 + params.b + params.d, -t + params.c],
    [0.8, params.e],
    [1.0, 0.0],
  ];
}

/** Samples one cubic Bezier segment into projected edge-space points. */
function sampleCubicConnectorSegment(
  start: Point,
  tangent: Point,
  normal: Point,
  length: number,
  normalSign: number,
  p0: Point,
  p1: Point,
  p2: Point,
  p3: Point,
  samples: number,
  includeEndpoint: boolean,
): Point[] {
  const tValues = includeEndpoint
    ? Array.from({ length: samples }, (_, index) => index / Math.max(samples - 1, 1))
    : Array.from({ length: samples }, (_, index) => index / Math.max(samples, 1));
  return tValues.map((tValue) =>
    projectConnectorPoint(start, tangent, normal, length, normalSign, sampleCubicBezier(p0, p1, p2, p3, tValue)));
}

const cubes = new Map<number, number>();

/**
 * Python's `x ** 3` for a float: C pow(), which is correctly rounded for every value used here on the
 * reference platform (checked by gen_puzzle.py). Math.pow may differ in the last bit between engines.
 */
function cube(x: number): number {
  let result = cubes.get(x);
  if (result === undefined) {
    if (x === 0 || !Number.isFinite(x)) result = x * x * x;
    else {
      const [mantissa, exponent] = decode(Math.abs(x));
      result = Math.sign(x) * roundTo(mantissa ** 3n, -3 * exponent, FLOAT64);
    }
    cubes.set(x, result);
  }
  return result;
}

/** Samples a cubic Bezier in normalized edge space. */
function sampleCubicBezier(p0: Point, p1: Point, p2: Point, p3: Point, tValue: number): Point {
  const invT = 1.0 - tValue;
  const xValue =
    cube(invT) * p0[0] + 3.0 * invT * invT * tValue * p1[0] + 3.0 * invT * tValue * tValue * p2[0] +
    cube(tValue) * p3[0];
  const yValue =
    cube(invT) * p0[1] + 3.0 * invT * invT * tValue * p1[1] + 3.0 * invT * tValue * tValue * p2[1] +
    cube(tValue) * p3[1];
  return [xValue, yValue];
}

/** Projects a normalized connector point onto an actual edge segment. */
function projectConnectorPoint(
  start: Point, tangent: Point, normal: Point, length: number, normalSign: number, localPoint: Point,
): Point {
  const along = localPoint[0] * length;
  const off = localPoint[1] * length * normalSign;
  return [start[0] + tangent[0] * along + normal[0] * off, start[1] + tangent[1] * along + normal[1] * off];
}

type EdgeMap = Map<string, readonly Point[]>;
const edgeId = (row: number, col: number): string => `${row},${col}`;

interface EdgeCandidate {
  kind: "horizontal" | "vertical";
  key: string;
  start: Point;
  end: Point;
  affected: readonly (readonly [number, number])[];
}

/** Straightens only the shared edges required to keep pieces valid. */
function stabilizeSharedEdges(
  rows: number, cols: number, vertices: Point[][], horizontalEdges: EdgeMap, verticalEdges: EdgeMap,
): number {
  let straightened = 0;
  for (;;) {
    let progress = false;
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        if (isPieceGeometryValid(row, col, rows, cols, vertices, horizontalEdges, verticalEdges)) continue;

        const candidates = candidateSharedEdgesForPiece(row, col, rows, cols, vertices);
        if (candidates.length === 0) continue;

        const bestCombo = chooseStraighteningCombo(
          row, col, rows, cols, vertices, horizontalEdges, verticalEdges, candidates,
        );
        if (bestCombo === null) continue;

        for (const candidate of bestCombo) {
          const edgeMap = candidate.kind === "horizontal" ? horizontalEdges : verticalEdges;
          edgeMap.set(candidate.key, [candidate.start, candidate.end]);
        }
        straightened += bestCombo.length;
        progress = true;
      }
    }
    if (!progress) break;
  }
  return straightened;
}

/** Whether a piece polygon is valid and free of self-overlap. */
function isPieceGeometryValid(
  row: number, col: number, rows: number, cols: number, vertices: Point[][],
  horizontalEdges: EdgeMap, verticalEdges: EdgeMap,
): boolean {
  const polygonPoints = buildPiecePolygon(row, col, rows, cols, vertices, horizontalEdges, verticalEdges);
  const polygon = new Polygon(polygonPoints);
  if (polygon.isEmpty || !polygon.isValid || polygon.area <= 1.0) return false;
  const normalized = normalizePolygonalGeometry(polygon);
  return normalized instanceof Polygon;
}

/** Collects internal shared edges incident to one piece. */
function candidateSharedEdgesForPiece(
  row: number, col: number, rows: number, cols: number, vertices: Point[][],
): EdgeCandidate[] {
  const candidates: EdgeCandidate[] = [];
  if (row > 0) {
    candidates.push({
      kind: "horizontal",
      key: edgeId(row, col),
      start: vertices[row]![col]!,
      end: vertices[row]![col + 1]!,
      affected: [[row - 1, col], [row, col]],
    });
  }
  if (col < cols - 1) {
    candidates.push({
      kind: "vertical",
      key: edgeId(row, col + 1),
      start: vertices[row]![col + 1]!,
      end: vertices[row + 1]![col + 1]!,
      affected: [[row, col], [row, col + 1]],
    });
  }
  if (row < rows - 1) {
    candidates.push({
      kind: "horizontal",
      key: edgeId(row + 1, col),
      start: vertices[row + 1]![col]!,
      end: vertices[row + 1]![col + 1]!,
      affected: [[row, col], [row + 1, col]],
    });
  }
  if (col > 0) {
    candidates.push({
      kind: "vertical",
      key: edgeId(row, col),
      start: vertices[row]![col]!,
      end: vertices[row + 1]![col]!,
      affected: [[row, col - 1], [row, col]],
    });
  }
  return candidates;
}

/** Chooses the smallest edge set that resolves a piece self-overlap. */
function chooseStraighteningCombo(
  row: number, col: number, rows: number, cols: number, vertices: Point[][],
  horizontalEdges: EdgeMap, verticalEdges: EdgeMap, candidates: readonly EdgeCandidate[],
): readonly EdgeCandidate[] | null {
  const baselineCoords = new Map<string, readonly [number, number]>();
  for (const candidate of candidates) {
    for (const coord of candidate.affected) baselineCoords.set(edgeId(...coord), coord);
  }
  const baselineScore = pieceInvalidScore(
    baselineCoords, rows, cols, vertices, horizontalEdges, verticalEdges, [row, col],
  );

  const candidateCombos: (readonly EdgeCandidate[])[] = candidates.map((candidate) => [candidate]);
  if (candidates.length >= 2) {
    for (let first = 0; first < candidates.length; first += 1) {
      for (let second = first + 1; second < candidates.length; second += 1) {
        candidateCombos.push([candidates[first]!, candidates[second]!]);
      }
    }
  }

  let bestCombo: readonly EdgeCandidate[] | null = null;
  let bestScore: Score | null = null;
  const originalEdges = new Map<string, readonly Point[]>();
  for (const candidate of candidates) {
    const edgeMap = candidate.kind === "horizontal" ? horizontalEdges : verticalEdges;
    originalEdges.set(`${candidate.kind}:${candidate.key}`, edgeMap.get(candidate.key)!);
  }

  for (const combo of candidateCombos) {
    const affectedCoords = new Map(baselineCoords);
    for (const candidate of combo) {
      const edgeMap = candidate.kind === "horizontal" ? horizontalEdges : verticalEdges;
      edgeMap.set(candidate.key, [candidate.start, candidate.end]);
      for (const coord of candidate.affected) affectedCoords.set(edgeId(...coord), coord);
    }

    const score = pieceInvalidScore(affectedCoords, rows, cols, vertices, horizontalEdges, verticalEdges, [row, col]);
    for (const candidate of combo) {
      const edgeMap = candidate.kind === "horizontal" ? horizontalEdges : verticalEdges;
      edgeMap.set(candidate.key, originalEdges.get(`${candidate.kind}:${candidate.key}`)!);
    }

    if (bestScore === null || compareScores(score, bestScore) < 0) {
      bestScore = score;
      bestCombo = combo;
    }
  }

  if (bestCombo === null || bestScore === null) return null;
  if (compareScores(bestScore, baselineScore) >= 0) return null;
  return bestCombo;
}

/** Scores a local edge configuration; lower is better. */
function pieceInvalidScore(
  coords: ReadonlyMap<string, readonly [number, number]>, rows: number, cols: number, vertices: Point[][],
  horizontalEdges: EdgeMap, verticalEdges: EdgeMap, focus: readonly [number, number],
): Score {
  let focusInvalid = 1;
  let invalidCount = 0;
  for (const [candidateRow, candidateCol] of coords.values()) {
    if (candidateRow < 0 || candidateCol < 0 || candidateRow >= rows || candidateCol >= cols) continue;
    const isValid = isPieceGeometryValid(
      candidateRow, candidateCol, rows, cols, vertices, horizontalEdges, verticalEdges,
    );
    if (candidateRow === focus[0] && candidateCol === focus[1]) focusInvalid = isValid ? 0 : 1;
    if (!isValid) invalidCount += 1;
  }
  return [focusInvalid, invalidCount, coords.size];
}

function buildPiecePolygon(
  row: number, col: number, rows: number, cols: number, vertices: Point[][],
  horizontalEdges: EdgeMap, verticalEdges: EdgeMap,
): Point[] {
  const topLeft = vertices[row]![col]!;
  const topRight = vertices[row]![col + 1]!;
  const bottomRight = vertices[row + 1]![col + 1]!;
  const bottomLeft = vertices[row + 1]![col]!;

  const top = row === 0 ? [topLeft, topRight] : horizontalEdges.get(edgeId(row, col))!;
  const right = col === cols - 1 ? [topRight, bottomRight] : verticalEdges.get(edgeId(row, col + 1))!;
  const bottom = row === rows - 1 ? [bottomLeft, bottomRight] : horizontalEdges.get(edgeId(row + 1, col))!;
  const left = col === 0 ? [topLeft, bottomLeft] : verticalEdges.get(edgeId(row, col))!;

  return [...top, ...right.slice(1), ...bottom.slice(0, -1).reverse(), ...left.slice(0, -1).reverse()];
}

function polygonBbox(points: readonly Point[], widthPx: number, heightPx: number): BBox {
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  return clampBbox(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), widthPx, heightPx);
}

function polygonCentroid(points: readonly Point[]): Point {
  if (points.length < 3) {
    const xs = points.map((point) => point[0]);
    const ys = points.map((point) => point[1]);
    return [pySum(xs) / Math.max(xs.length, 1), pySum(ys) / Math.max(ys.length, 1)];
  }

  let areaAcc = 0.0;
  let cxAcc = 0.0;
  let cyAcc = 0.0;
  points.forEach((point, index) => {
    const nextPoint = points[(index + 1) % points.length]!;
    const cross = point[0] * nextPoint[1] - nextPoint[0] * point[1];
    areaAcc += cross;
    cxAcc += (point[0] + nextPoint[0]) * cross;
    cyAcc += (point[1] + nextPoint[1]) * cross;
  });

  if (Math.abs(areaAcc) < 1e-6) {
    const xs = points.map((point) => point[0]);
    const ys = points.map((point) => point[1]);
    return [(Math.min(...xs) + Math.max(...xs)) / 2.0, (Math.min(...ys) + Math.max(...ys)) / 2.0];
  }

  const area = areaAcc * 0.5;
  return [cxAcc / (6.0 * area), cyAcc / (6.0 * area)];
}

function minNeckPixels(config: PuzzleLayoutConfig): number {
  const pxPerMmX = config.widthPx / pyMax(config.totalWidthMm, 1e-6);
  const pxPerMmY = config.heightPx / pyMax(config.totalHeightMm, 1e-6);
  const pxPerMm = pyMin(pxPerMmX, pxPerMmY);
  return pyMax(1.0, config.minNeckWidthMm * pxPerMm);
}

export const HIGH_FIDELITY_PIXELS_PER_MM = 10.0;

/** The physical mm/px spacing used when meshing a puzzle piece. */
export function puzzlePiecePixelScale(modelingMode = "high-fidelity", materialSource: string | null = null): number {
  return modelingMode === "pixel" && materialSource !== "material_archive"
    ? PrinterConfig.NOZZLE_WIDTH : 1.0 / HIGH_FIDELITY_PIXELS_PER_MM;
}
