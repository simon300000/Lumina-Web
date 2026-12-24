// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/wipe_tower_placement.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { ValueError } from "../engine/errors.ts";
/** Geometry-only wipe-tower placement for generated slicer projects. */


export type Point2D = readonly [x: number, y: number];
export type Polygon2D = readonly Point2D[];

const EPSILON = 1e-7;
const EDGE_CLEARANCE_MM = 2.0;
const PREFERRED_EDGE_CLEARANCE_MM = 4.0;
const MIN_LONG_STRIP_MM = 200.0;
const PREFERRED_VERTICAL_TOWER_WIDTH_MM = 30.0;
export const WIPE_TOWER_MANUAL_WARNING_CODE = "wipe_tower_manual_adjustment_required";

/** Python `max(...)`: the first maximal argument wins (also for NaN and signed zero). */
function pyMax(first: number, ...rest: number[]): number {
  let result = first;
  for (const value of rest) if (value > result) result = value;
  return result;
}

/** Python `min(...)`: the first minimal argument wins (also for NaN and signed zero). */
function pyMin(first: number, ...rest: number[]): number {
  let result = first;
  for (const value of rest) if (value < result) result = value;
  return result;
}

/** Python tuple comparison (`left < right`). */
function tupleLess(left: readonly number[], right: readonly number[]): boolean {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index]! < right[index]!;
  }
  return false;
}

/** `sum()` of floats as done by CPython 3.12 (Neumaier compensation). */
function pySum(values: Iterable<number>): number {
  let result = 0;
  let compensation = 0;
  for (const value of values) {
    const total = result + value;
    if (Math.abs(result) >= Math.abs(value)) compensation += (result - total) + value;
    else compensation += (value - total) + result;
    result = total;
  }
  return compensation !== 0 && Number.isFinite(compensation) ? result + compensation : result;
}

const SPLITTER = 134217729; // 2^27 + 1

/** Exact product as `[high, low]` (Dekker/Veltkamp), equal to CPython's fma version. */
function multiplyExact(x: number, y: number): [number, number] {
  const product = x * y;
  let t = x * SPLITTER;
  const xHigh = t - (t - x);
  const xLow = x - xHigh;
  t = y * SPLITTER;
  const yHigh = t - (t - y);
  const yLow = y - yHigh;
  return [product, ((xHigh * yHigh - product) + xHigh * yLow + xLow * yHigh) + xLow * yLow];
}

/**
 * CPython 3.12 `math.hypot(x, y)` (`vector_norm` in mathmodule.c).
 * `Math.hypot` can differ in the last bit, which would change how equal movements tie.
 */
export function pyHypot(x: number, y: number): number {
  const values = [Math.abs(x), Math.abs(y)];
  const max = pyMax(values[0]!, values[1]!);
  if (max === Infinity || values[1] === Infinity) return Infinity;
  if (Number.isNaN(values[0]) || Number.isNaN(values[1])) return NaN;
  if (max === 0) return max;
  if (max < 2 ** -1022) {
    return 2 ** -1022 * pyHypot(values[0]! / 2 ** -1022, values[1]! / 2 ** -1022);
  }
  // frexp(max): 0.5 <= max / 2**exponent < 1
  let exponent = Math.floor(Math.log2(max)) + 1;
  if (exponent > -1022 && max < 2 ** (exponent - 1)) exponent -= 1;
  else if (exponent < 1024 && max >= 2 ** exponent) exponent += 1;
  const scale = 2 ** -exponent;
  let sum = 1.0;
  let fraction1 = 0.0;
  let fraction2 = 0.0;
  const accumulate = (high: number, low: number): void => {
    const total = sum + high;
    fraction1 += low;
    fraction2 += (sum - total) + high;
    sum = total;
  };
  for (const value of values) accumulate(...multiplyExact(value * scale, value * scale));
  let h = Math.sqrt(sum - 1.0 + (fraction1 + fraction2));
  accumulate(...multiplyExact(-h, h));
  h += (sum - 1.0 + (fraction1 + fraction2)) / (2.0 * h);
  return h / scale;
}

/** Axis-aligned rectangle in millimetres. */
export class Rect {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;

  constructor(left: number, bottom: number, right: number, top: number) {
    if (right < left || top < bottom) {
      throw new ValueError("rectangle bounds must be ordered");
    }
    this.left = left;
    this.bottom = bottom;
    this.right = right;
    this.top = top;
  }

  get width(): number {
    return this.right - this.left;
  }

  get height(): number {
    return this.top - this.bottom;
  }

  get center(): Point2D {
    return [(this.left + this.right) / 2.0, (this.bottom + this.top) / 2.0];
  }

  translated(dx: number, dy: number): Rect {
    return new Rect(this.left + dx, this.bottom + dy, this.right + dx, this.top + dy);
  }

  expanded(margin: number): Rect {
    margin = pyMax(0.0, margin);
    return new Rect(this.left - margin, this.bottom - margin, this.right + margin, this.top + margin);
  }

  intersectionArea(other: Rect): number {
    const width = pyMax(0.0, pyMin(this.right, other.right) - pyMax(this.left, other.left));
    const height = pyMax(0.0, pyMin(this.top, other.top) - pyMax(this.bottom, other.bottom));
    return width * height;
  }

  containsPoint([x, y]: Point2D): boolean {
    return (
      this.left - EPSILON <= x && x <= this.right + EPSILON
      && this.bottom - EPSILON <= y && y <= this.top + EPSILON
    );
  }

  samplePoints(): Point2D[] {
    const [centerX, centerY] = this.center;
    return [
      [this.left, this.bottom],
      [this.right, this.bottom],
      [this.right, this.top],
      [this.left, this.top],
      [centerX, this.bottom],
      [this.right, centerY],
      [centerX, this.top],
      [this.left, centerY],
      [centerX, centerY],
    ];
  }
}

/** Inputs required to solve one model-and-tower layout. */
export interface WipeTowerPlacementRequest {
  readonly printableArea: Polygon2D;
  readonly bedExclusions: readonly Polygon2D[];
  readonly extruderPrintableAreas: readonly Polygon2D[];
  readonly modelBounds: Rect;
  readonly modelHeight: number;
  readonly modelBrim: number;
  readonly materialCount: number;
  readonly layerHeight: number;
  readonly nozzleDiameter: number;
  readonly purgeVolume: number;
  readonly towerX: number;
  readonly towerY: number;
  readonly towerWidth: number;
  readonly towerRotation: number;
  readonly towerBrim: number;
  readonly towerInfillSpacingRatio: number;
  readonly extruderCount: number;
  readonly filamentChangeVolume: number;
  readonly modelTowerClearance: number;
  readonly edgeClearance: number;
  readonly preferredEdgeClearance: number;
  readonly preferredTopEdgeClearance: number;
  readonly preferVerticalStrip: boolean;
  readonly modelTranslationLocked: boolean;
  readonly minimumTowerFootprintWidth: number;
  readonly minimumTowerDepth: number;
  readonly towerRibWidth: number;
  readonly towerExtraRibLength: number;
  readonly towerSquareRibBody: boolean;
  readonly towerPreviewXGuardEnabled: boolean;
  readonly towerPreviewXGuardMargin: number;
  readonly cyclicToolchanges: boolean;
  readonly towerWallTypes: readonly string[];
  readonly reserveModelBrimAtBedEdge: boolean;
  readonly nozzleChangeVolume: number;
  readonly separateMaterialBands: boolean;
  readonly toolPurgeVolumes: readonly number[];
}

const REQUEST_DEFAULTS = {
  towerInfillSpacingRatio: 1.0,
  extruderCount: 1,
  filamentChangeVolume: 0.0,
  modelTowerClearance: 8.0,
  edgeClearance: EDGE_CLEARANCE_MM,
  preferredEdgeClearance: PREFERRED_EDGE_CLEARANCE_MM,
  preferredTopEdgeClearance: 0.0,
  preferVerticalStrip: false,
  modelTranslationLocked: false,
  minimumTowerFootprintWidth: 0.0,
  minimumTowerDepth: 0.0,
  towerRibWidth: 0.0,
  towerExtraRibLength: 0.0,
  towerSquareRibBody: false,
  towerPreviewXGuardEnabled: false,
  towerPreviewXGuardMargin: 0.0,
  cyclicToolchanges: false,
  towerWallTypes: [],
  reserveModelBrimAtBedEdge: true,
  nozzleChangeVolume: 0.0,
  separateMaterialBands: false,
  toolPurgeVolumes: [],
} satisfies Partial<WipeTowerPlacementRequest>;

type DefaultedRequestField = keyof typeof REQUEST_DEFAULTS;

/** Constructor arguments of the Python dataclass; optional fields have its defaults. */
export type WipeTowerPlacementRequestInit =
  & Omit<WipeTowerPlacementRequest, DefaultedRequestField>
  & Partial<Pick<WipeTowerPlacementRequest, DefaultedRequestField>>;

/**
 * Build a request with the Python dataclass defaults. Leave a field out to use its
 * default; use object spread (`{ ...request, field }`) like `dataclasses.replace`.
 */
export function createWipeTowerPlacementRequest(
  init: WipeTowerPlacementRequestInit,
): WipeTowerPlacementRequest {
  return { ...REQUEST_DEFAULTS, ...init } as WipeTowerPlacementRequest;
}

/** Data fields of {@link WipeTowerPlacementResult}. */
export interface WipeTowerPlacementResultInit {
  readonly modelTranslation: Point2D;
  readonly modelBounds: Rect;
  readonly modelOuterBounds: Rect;
  readonly towerX: number;
  readonly towerY: number;
  readonly towerWidth: number;
  readonly towerDepth: number;
  readonly towerRotation: number;
  readonly towerBounds: Rect;
  readonly towerOuterBounds: Rect;
  readonly adapted: boolean;
  readonly requiresManualAdjustment: boolean;
  readonly warningCode: string | null;
  readonly reason: string;
  readonly towerWallType?: string | null;
  readonly bedBounds?: Rect | null;
  readonly modelBrimRequiresReview?: boolean;
}

/** Solved build transform, tower settings, and safety state. */
export class WipeTowerPlacementResult implements Required<WipeTowerPlacementResultInit> {
  readonly modelTranslation: Point2D;
  readonly modelBounds: Rect;
  readonly modelOuterBounds: Rect;
  readonly towerX: number;
  readonly towerY: number;
  readonly towerWidth: number;
  readonly towerDepth: number;
  readonly towerRotation: number;
  readonly towerBounds: Rect;
  readonly towerOuterBounds: Rect;
  readonly adapted: boolean;
  readonly requiresManualAdjustment: boolean;
  readonly warningCode: string | null;
  readonly reason: string;
  readonly towerWallType: string | null;
  readonly bedBounds: Rect | null;
  readonly modelBrimRequiresReview: boolean;

  constructor(init: WipeTowerPlacementResultInit) {
    this.modelTranslation = init.modelTranslation;
    this.modelBounds = init.modelBounds;
    this.modelOuterBounds = init.modelOuterBounds;
    this.towerX = init.towerX;
    this.towerY = init.towerY;
    this.towerWidth = init.towerWidth;
    this.towerDepth = init.towerDepth;
    this.towerRotation = init.towerRotation;
    this.towerBounds = init.towerBounds;
    this.towerOuterBounds = init.towerOuterBounds;
    this.adapted = init.adapted;
    this.requiresManualAdjustment = init.requiresManualAdjustment;
    this.warningCode = init.warningCode;
    this.reason = init.reason;
    this.towerWallType = init.towerWallType ?? null;
    this.bedBounds = init.bedBounds ?? null;
    this.modelBrimRequiresReview = init.modelBrimRequiresReview ?? false;
  }

  /** Whether body placement is usable, possibly pending native brim review. */
  get placementAvailable(): boolean {
    return !this.requiresManualAdjustment || this.modelBrimRequiresReview;
  }

  /** `dataclasses.replace(self, **changes)`. */
  replace(changes: Partial<WipeTowerPlacementResultInit>): WipeTowerPlacementResult {
    return new WipeTowerPlacementResult({ ...this, ...changes });
  }
}

/** One safe placement plus deterministic selection ranks. */
interface ScoredPlacement {
  readonly result: WipeTowerPlacementResult;
  readonly clearanceRank: number;
  readonly orientationIndex: number;
  readonly widthRank: number;
  readonly movement: number;
  readonly sideRank: number;
  readonly offsetRank: number;
}

function withinOrientationScore(placement: ScoredPlacement): number[] {
  return [
    placement.widthRank,
    placement.clearanceRank,
    placement.movement,
    placement.sideRank,
    placement.offsetRank,
  ];
}

function overallScore(placement: ScoredPlacement, preferVertical: boolean): number[] {
  const verticalPreferencePenalty = !preferVertical || placement.orientationIndex === 1 ? 0.0 : 1.0;
  const footprintArea = placement.result.towerBounds.width * placement.result.towerBounds.height;
  return [
    verticalPreferencePenalty,
    placement.movement,
    footprintArea,
    placement.widthRank,
    placement.clearanceRank,
    placement.orientationIndex,
    placement.sideRank,
    placement.offsetRank,
  ];
}

function minimumDepthForHeight(modelHeight: number): number {
  const points = [[5.0, 5.0], [100.0, 20.0], [250.0, 40.0], [350.0, 60.0]] as const;
  const height = pyMax(0.0, modelHeight);
  if (height <= points[0][0]) return points[0][1];
  for (let index = 0; index + 1 < points.length; index += 1) {
    const [heightA, depthA] = points[index]!;
    const [heightB, depthB] = points[index + 1]!;
    if (height <= heightB) {
      const ratio = (height - heightA) / (heightB - heightA);
      return depthA + ratio * (depthB - depthA);
    }
  }
  return points[points.length - 1]![1];
}

export interface EstimateWipeTowerDepthOptions {
  width: number;
  modelHeight: number;
  materialCount: number;
  layerHeight: number;
  nozzleDiameter: number;
  purgeVolume: number;
  towerInfillSpacingRatio?: number;
  extruderCount?: number;
  filamentChangeVolume?: number;
  cyclicToolchanges?: boolean;
  /** Purge allowance in mm³ for each destination tool. */
  toolPurgeVolumes?: readonly number[];
}

/** Estimate peak tower depth from native transition-volume facts. */
export function estimateWipeTowerDepth(options: EstimateWipeTowerDepthOptions): number {
  const { cyclicToolchanges = false, toolPurgeVolumes = [] } = options;
  const width = pyMax(2.0, options.width);
  const layerHeight = pyMax(0.01, options.layerHeight);
  const towerLineWidth = pyMax(0.1, options.nozzleDiameter) * 1.25;
  const materialCount = pyMax(1, Math.trunc(options.materialCount));
  const extruderCount = pyMax(1, Math.trunc(options.extruderCount ?? 1));
  let transitionCount = extruderCount === 2 || cyclicToolchanges ? materialCount : materialCount - 1;
  if (cyclicToolchanges && materialCount === 1) transitionCount = 0;
  const purgeVolume = pyMax(0.0, options.purgeVolume);
  const spacingRatio = pyMax(0.01, options.towerInfillSpacingRatio ?? 1.0);
  const usableLineLength = pyMax(towerLineWidth, width - 2.0 * towerLineWidth);
  transitionCount = pyMax(0, transitionCount);

  const purgeLines = (volume: number): number => {
    const lineLength = pyMax(0.0, volume) / (layerHeight * towerLineWidth);
    return lineLength > EPSILON ? Math.ceil(lineLength / usableLineLength) : 0;
  };

  let lineCount = 0;
  if (toolPurgeVolumes.length && toolPurgeVolumes.length >= transitionCount) {
    // A single visit to each destination can have a different native
    // volume. Round each deposited path before adding the largest visits.
    const destinations = [...toolPurgeVolumes].sort((a, b) => b - a).slice(0, transitionCount);
    for (const volume of destinations) lineCount += purgeLines(volume);
  } else {
    const peak = toolPurgeVolumes.length
      ? pyMax(...(toolPurgeVolumes as [number, ...number[]]))
      : purgeVolume;
    lineCount = purgeLines(pyMax(purgeVolume, peak)) * transitionCount;
  }
  let changeDepth = 0.0;
  const changeVolume = pyMax(0.0, options.filamentChangeVolume ?? 0.0);
  if (extruderCount > 1 && changeVolume > EPSILON) {
    // Each transition can activate another physical nozzle. Without the
    // sliced tool sequence, reserve ramming for every possible transition.
    // Native nozzle-change paths use twice the regular line width and a
    // rounded extrusion cross-section; each change rounds its own row count.
    const changeLineWidth = 2.0 * towerLineWidth;
    const changeSection = layerHeight * pyMax(
      0.01,
      changeLineWidth - layerHeight * (1.0 - Math.PI / 4.0),
    );
    const changeLineLength = changeVolume / changeSection;
    const changeUsableLength = pyMax(changeLineWidth, width - 2.0 * changeLineWidth);
    const changeRows = Math.floor(changeLineLength / changeUsableLength) + 1;
    changeDepth = changeRows * changeLineWidth * transitionCount;
  }

  // Native Bambu/Orca-style towers reserve two structural paths around each
  // material-transition block. The generated path depth is therefore
  // discretely larger than the continuous volume/area preview estimate,
  // especially for a narrow (vertical) strip.
  const structuralLines = lineCount ? 2 * transitionCount : 0;
  let purgeDepth = ((lineCount + structuralLines) * towerLineWidth + changeDepth) * spacingRatio;
  if (lineCount) purgeDepth += towerLineWidth;
  return pyMax(minimumDepthForHeight(options.modelHeight), purgeDepth);
}

export function estimateRequestTowerDepth(request: WipeTowerPlacementRequest, width: number): number {
  return pyMax(
    pyMax(0.0, request.minimumTowerDepth),
    estimateWipeTowerDepth({
      width,
      modelHeight: request.modelHeight,
      materialCount: request.materialCount,
      layerHeight: request.layerHeight,
      nozzleDiameter: request.nozzleDiameter,
      // A same-head nozzle exchange can ram the old filament and prime
      // the new one during the same visit.
      purgeVolume: request.purgeVolume + request.nozzleChangeVolume,
      toolPurgeVolumes: request.toolPurgeVolumes.map((volume) => volume + request.nozzleChangeVolume),
      towerInfillSpacingRatio: request.towerInfillSpacingRatio,
      extruderCount: request.extruderCount,
      filamentChangeVolume: request.filamentChangeVolume,
      // Rib towers reserve a separate band for each material family.
      // The bands can reach their peak on different layers: a per-layer
      // count of N-1 switches need not cover their combined depth.
      cyclicToolchanges: request.cyclicToolchanges
        || (request.towerSquareRibBody && request.separateMaterialBands),
    }),
  );
}

/** Reserve brim and the native diagonal rib envelope around the body. */
function towerMargin(
  request: WipeTowerPlacementRequest,
  width: number,
  edgeClearance: number,
): number {
  const margin = pyMax(0.0, request.towerBrim) + pyMax(0.0, edgeClearance);
  if (request.towerRibWidth <= 0.0) return margin;
  // Bambu/Orca WipeTower::plan_tower / generate_rib_polygon: two diagonal
  // rectangles extend beyond the body by half their width and extra length.
  // Native rib length may also reach the height-dependent minimum diagonal.
  // Its unknown sliced body diagonal is >= width; this bounds that extension
  // without assuming our conservative purge-depth estimate is the real depth.
  const halfRibWidth = pyMin(request.towerRibWidth, width / 2.0) / 2.0;
  const minimumDiagonal = minimumDepthForHeight(request.modelHeight) * Math.sqrt(2.0);
  let extension = pyMax(0.0, minimumDiagonal - width);
  extension = pyMax(0.0, extension + request.towerExtraRibLength) / 2.0;
  return margin + halfRibWidth + extension;
}

/** Return the physical envelope reserved around native tower paths. */
export function towerFootprintDimensions(
  request: WipeTowerPlacementRequest,
  width: number,
  depth: number,
): [width: number, depth: number] {
  if (request.towerSquareRibBody) {
    // Bambu-style WipeTower::plan_tower_new (also used by Orca for Bambu
    // printers) squares the purge area, ignoring the requested strip shape.
    // Our depth already includes infill spacing; do not apply it twice.
    const lineWidth = pyMax(0.1, request.nozzleDiameter) * 1.25;
    width = Math.ceil(Math.sqrt(width * depth) / lineWidth) * lineWidth;
    // The area estimate bounds the native squared body in both axes.
    // Its width can exceed the slicer's actual width; recalculating depth
    // at that larger width can then underestimate the real Y extent.
    // Keep the square envelope as well as the recalculated path depth.
    depth = pyMax(width, estimateRequestTowerDepth(request, width));
  }
  return [
    pyMax(width, pyMax(0.0, request.minimumTowerFootprintWidth)),
    pyMax(depth, pyMax(0.0, request.minimumTowerDepth)),
  ];
}

/** Return whether a polygon encloses a non-zero two-dimensional area. */
function polygonHasArea(polygon: Polygon2D): boolean {
  if (polygon.length < 3) return false;
  const areaTwice = pySum(polygon.map((point, index) => {
    const next = polygon[(index + 1) % polygon.length]!;
    return point[0] * next[1] - next[0] * point[1];
  }));
  return Math.abs(areaTwice) > EPSILON;
}

function polygonBounds(polygon: Polygon2D): Rect | null {
  if (!polygonHasArea(polygon)) return null;
  let [left, bottom] = polygon[0]!;
  let [right, top] = polygon[0]!;
  for (const [x, y] of polygon) {
    left = pyMin(left, x);
    bottom = pyMin(bottom, y);
    right = pyMax(right, x);
    top = pyMax(top, y);
  }
  return new Rect(left, bottom, right, top);
}

function pointOnSegment([px, py]: Point2D, [ax, ay]: Point2D, [bx, by]: Point2D): boolean {
  if (ax === bx && ay === by) return Math.abs(px - ax) <= EPSILON && Math.abs(py - ay) <= EPSILON;
  const cross = (px - ax) * (by - ay) - (py - ay) * (bx - ax);
  if (Math.abs(cross) > EPSILON) return false;
  const dot = (px - ax) * (bx - ax) + (py - ay) * (by - ay);
  if (dot < -EPSILON) return false;
  const lengthSquared = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
  return dot <= lengthSquared + EPSILON;
}

function pointInPolygon(point: Point2D, polygon: Polygon2D): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  const [x, y] = point;
  let previous = polygon[polygon.length - 1]!;
  for (const current of polygon) {
    if (pointOnSegment(point, previous, current)) return true;
    const [x1, y1] = previous;
    const [x2, y2] = current;
    if ((y1 > y) !== (y2 > y)) {
      const crossingX = (x2 - x1) * (y - y1) / (y2 - y1) + x1;
      if (x < crossingX) inside = !inside;
    }
    previous = current;
  }
  return inside;
}

function orientation(a: Point2D, b: Point2D, c: Point2D): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsCross(a: Point2D, b: Point2D, c: Point2D, d: Point2D): boolean {
  const abc = orientation(a, b, c);
  const abd = orientation(a, b, d);
  const cda = orientation(c, d, a);
  const cdb = orientation(c, d, b);
  if (abc * abd < -EPSILON && cda * cdb < -EPSILON) return true;
  return (
    (Math.abs(abc) <= EPSILON && pointOnSegment(c, a, b))
    || (Math.abs(abd) <= EPSILON && pointOnSegment(d, a, b))
    || (Math.abs(cda) <= EPSILON && pointOnSegment(a, c, d))
    || (Math.abs(cdb) <= EPSILON && pointOnSegment(b, c, d))
  );
}

/** Closed edges of a polygon, in vertex order, without zero-length edges (a closed ring repeats a point). */
function polygonEdges(polygon: Polygon2D): [Point2D, Point2D][] {
  return polygon
    .map((point, index): [Point2D, Point2D] => [point, polygon[(index + 1) % polygon.length]!])
    .filter(([start, end]) => start[0] !== end[0] || start[1] !== end[1]);
}

function rectEdges(rect: Rect): [Point2D, Point2D][] {
  return polygonEdges([
    [rect.left, rect.bottom],
    [rect.right, rect.bottom],
    [rect.right, rect.top],
    [rect.left, rect.top],
  ]);
}

function rectInsidePolygon(rect: Rect, polygon: Polygon2D): boolean {
  if (!rect.samplePoints().every((point) => pointInPolygon(point, polygon))) return false;
  // A concave printable polygon can contain all four corners while an edge
  // crosses a notch. Midpoints above catch common notches; this intersection
  // guard covers the remaining cases without rejecting shared boundaries.
  for (const [rectStart, rectEnd] of rectEdges(rect)) {
    for (const [polyStart, polyEnd] of polygonEdges(polygon)) {
      if (!segmentsCross(rectStart, rectEnd, polyStart, polyEnd)) continue;
      if (
        pointOnSegment(rectStart, polyStart, polyEnd)
        || pointOnSegment(rectEnd, polyStart, polyEnd)
      ) {
        continue;
      }
      return false;
    }
  }
  return true;
}

function rectIntersectsPolygon(rect: Rect, polygon: Polygon2D): boolean {
  if (polygon.some((point) => rect.containsPoint(point))) return true;
  if (rect.samplePoints().slice(0, 4).some((point) => pointInPolygon(point, polygon))) return true;
  return rectEdges(rect).some(([rectStart, rectEnd]) =>
    polygonEdges(polygon).some(([polyStart, polyEnd]) =>
      segmentsCross(rectStart, rectEnd, polyStart, polyEnd)));
}

interface BedGeometry {
  bounds: Rect | null;
  printable: readonly Polygon2D[];
  exclusions: readonly Polygon2D[];
  exclusionBounds: readonly Rect[];
}

function bedGeometry(request: WipeTowerPlacementRequest): BedGeometry {
  const printable = [
    request.printableArea,
    ...request.extruderPrintableAreas.filter((polygon) => polygon.length >= 3),
  ];
  const areas = printable.map(polygonBounds);
  let bounds = areas[0] ?? null;
  if (bounds !== null) {
    let { left, bottom, right, top } = bounds;
    for (const area of areas) {
      if (area === null) continue;
      left = pyMax(left, area.left);
      bottom = pyMax(bottom, area.bottom);
      right = pyMin(right, area.right);
      top = pyMin(top, area.top);
    }
    bounds = right <= left || top <= bottom ? null : new Rect(left, bottom, right, top);
  }
  const exclusions: Polygon2D[] = [];
  const exclusionBounds: Rect[] = [];
  for (const polygon of request.bedExclusions) {
    const area = polygonBounds(polygon);
    if (area === null) continue;
    exclusions.push(polygon);
    exclusionBounds.push(area);
  }
  // A degenerate tool area forbids placement but contributes no bed bounds.
  return { bounds, printable: areas.includes(null) ? [] : printable, exclusions, exclusionBounds };
}

function rectAllowed(rect: Rect, geometry: BedGeometry): boolean {
  return geometry.printable.length > 0
    && geometry.printable.every((polygon) => rectInsidePolygon(rect, polygon))
    && !geometry.exclusions.some((polygon) => rectIntersectsPolygon(rect, polygon));
}

function rotatedTowerBounds(
  x: number,
  y: number,
  width: number,
  depth: number,
  angleDegrees: number,
): Rect {
  const angle = angleDegrees * (Math.PI / 180.0);
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const points = ([[0.0, 0.0], [width, 0.0], [width, depth], [0.0, depth]] as const).map(
    ([localX, localY]) => [
      x + localX * cosine - localY * sine,
      y + localX * sine + localY * cosine,
    ] as const,
  );
  const xs = points.map((point) => point[0]) as [number, ...number[]];
  const ys = points.map((point) => point[1]) as [number, ...number[]];
  return new Rect(pyMin(...xs), pyMin(...ys), pyMax(...xs), pyMax(...ys));
}

function anchorForBounds(bounds: Rect, width: number, depth: number, angleDegrees: number): Point2D {
  const localBounds = rotatedTowerBounds(0.0, 0.0, width, depth, angleDegrees);
  return [bounds.left - localBounds.left, bounds.bottom - localBounds.bottom];
}

function dedupe(values: Iterable<number>): number[] {
  const result: number[] = [];
  for (const value of values) {
    if (!result.some((current) => Math.abs(value - current) <= 1e-5)) result.push(value);
  }
  return result;
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (maximum < minimum) return minimum;
  return pyMin(maximum, pyMax(minimum, value));
}

function modelPositionCandidates(
  request: WipeTowerPlacementRequest,
  bed: Rect,
  modelMargin: number,
  towerOuter: Rect,
  exclusionBounds: readonly Rect[],
): Point2D[] {
  const model = request.modelBounds;
  const minX = bed.left + modelMargin - model.left;
  const maxX = bed.right - modelMargin - model.right;
  const minY = bed.bottom + modelMargin - model.bottom;
  const maxY = bed.top - modelMargin - model.top;
  const centeredX = bed.center[0] - (model.left + model.right) / 2.0;
  const centeredY = bed.center[1] - (model.bottom + model.top) / 2.0;

  const xValues = [
    centeredX, minX, maxX,
    towerOuter.left - modelMargin - model.right,
    towerOuter.right + modelMargin - model.left,
  ];
  const yValues = [
    centeredY, minY, maxY,
    towerOuter.bottom - modelMargin - model.top,
    towerOuter.top + modelMargin - model.bottom,
  ];
  for (const exclusion of exclusionBounds) {
    xValues.push(
      exclusion.left - modelMargin - model.right,
      exclusion.right + modelMargin - model.left,
    );
    yValues.push(
      exclusion.bottom - modelMargin - model.top,
      exclusion.top + modelMargin - model.bottom,
    );
  }

  for (let fraction = 1; fraction < 8; fraction += 1) {
    if (maxX >= minX) xValues.push(minX + (maxX - minX) * fraction / 8.0);
    if (maxY >= minY) yValues.push(minY + (maxY - minY) * fraction / 8.0);
  }

  const clampedX = dedupe(xValues.map((value) => clamp(value, minX, maxX)));
  const clampedY = dedupe(yValues.map((value) => clamp(value, minY, maxY)));
  const candidates = clampedX.flatMap((x) => clampedY.map((y) => {
    const dx = x - centeredX;
    const dy = y - centeredY;
    return { point: [x, y] as const, distance: dx * dx + dy * dy };
  }));
  // Array.prototype.sort is stable, like list.sort.
  candidates.sort((left, right) => left.distance - right.distance);
  return candidates.map((candidate) => candidate.point);
}

type Side = "top" | "bottom" | "right" | "left";

interface TowerSideOptions {
  bed: Rect;
  footprintWidth: number;
  footprintHeight: number;
  margin: number;
  side: Side;
}

function towerBoundsAtSide(
  options: TowerSideOptions & { perpendicularMargin: number; alongOffset: number },
): Rect {
  const { bed, footprintWidth, footprintHeight, margin, perpendicularMargin, side, alongOffset } = options;
  let left: number;
  let bottom: number;
  if (side === "top" || side === "bottom") {
    left = bed.center[0] - footprintWidth / 2.0 + alongOffset;
    left = clamp(left, bed.left + margin, bed.right - margin - footprintWidth);
    bottom = side === "top"
      ? bed.top - perpendicularMargin - footprintHeight
      : bed.bottom + perpendicularMargin;
  } else {
    bottom = bed.center[1] - footprintHeight / 2.0 + alongOffset;
    bottom = clamp(bottom, bed.bottom + margin, bed.top - margin - footprintHeight);
    left = side === "right"
      ? bed.right - perpendicularMargin - footprintWidth
      : bed.left + perpendicularMargin;
  }
  return new Rect(left, bottom, left + footprintWidth, bottom + footprintHeight);
}

function towerAlongOffsets(exclusionBounds: readonly Rect[], options: TowerSideOptions): number[] {
  const { bed, footprintWidth, footprintHeight, margin, side } = options;
  const offsets = [0.0];
  for (const exclusion of exclusionBounds) {
    if (side === "top" || side === "bottom") {
      const centeredLeft = bed.center[0] - footprintWidth / 2.0;
      offsets.push(
        exclusion.left - margin - footprintWidth - centeredLeft,
        exclusion.right + margin - centeredLeft,
      );
    } else {
      const centeredBottom = bed.center[1] - footprintHeight / 2.0;
      offsets.push(
        exclusion.bottom - margin - footprintHeight - centeredBottom,
        exclusion.top + margin - centeredBottom,
      );
    }
  }
  return dedupe(offsets);
}

/** Return narrow-width candidates whose purge depth forms a vertical strip. */
function verticalStripDimensions(
  request: WipeTowerPlacementRequest,
  bed: Rect,
  margin: number,
): [width: number, depth: number][] {
  const maxWidth = bed.width - 2.0 * margin;
  const maxDepth = bed.height - 2.0 * margin;
  if (maxWidth < 2.0 || maxDepth < 2.0) return [];

  const samples: [number, number][] = [];
  const halfMillimetreSteps = Math.floor(maxWidth * 2.0);
  for (let step = 4; step <= halfMillimetreSteps; step += 1) {
    const width = step / 2.0;
    const depth = estimateRequestTowerDepth(request, width);
    if (depth <= maxDepth + EPSILON && depth > width + EPSILON) samples.push([width, depth]);
  }

  // A zero-degree 30 mm tower is the native slicer idiom for a vertical
  // prime strip. Search outwards in 0.5 mm increments so the first safe
  // result stays as close to that familiar value as the model allows. Equal
  // distances are always one narrower and one wider width: narrower first.
  const preferred = PREFERRED_VERTICAL_TOWER_WIDTH_MM;
  return samples.sort(([a], [b]) =>
    Math.abs(a - preferred) - Math.abs(b - preferred)
    || Number(a > preferred) - Number(b > preferred)
    || a - b);
}

type WidthRank = readonly [widthRank: number, clearanceRank: number];

/**
 * Return whether a tower width can still beat the best safe layout so far.
 *
 * `withinOrientationScore` compares width rank first and clearance rank second,
 * and only the best layout per orientation is ever selected. A width whose
 * `(widthRank, clearanceRank)` is already worse than a proven safe layout in the
 * same orientation can therefore be skipped without changing the result.
 */
export function widthCanStillWin(
  bestRank: WidthRank | null,
  options: { widthRank: number; clearanceRank: number },
): boolean {
  return bestRank === null || !tupleLess(bestRank, [options.widthRank, options.clearanceRank]);
}

function buildResult(
  request: WipeTowerPlacementRequest,
  bed: Rect | null,
  options: Pick<
    WipeTowerPlacementResultInit,
    | "towerX" | "towerY" | "towerWidth" | "towerDepth" | "towerRotation"
    | "adapted" | "requiresManualAdjustment" | "reason"
  > & { translation: Point2D },
): WipeTowerPlacementResult {
  const { translation, ...settings } = options;
  const modelBounds = request.modelBounds.translated(...translation);
  const edgeClearance = pyMax(0.0, request.edgeClearance);
  const modelOuter = modelBounds.expanded(pyMax(0.0, request.modelBrim) + edgeClearance);
  const [footprintWidth, footprintDepth] = towerFootprintDimensions(
    request,
    settings.towerWidth,
    settings.towerDepth,
  );
  const towerBounds = rotatedTowerBounds(
    settings.towerX,
    settings.towerY,
    footprintWidth,
    footprintDepth,
    settings.towerRotation,
  );
  const towerOuter = towerBounds.expanded(towerMargin(request, footprintWidth, edgeClearance));
  return new WipeTowerPlacementResult({
    ...settings,
    modelTranslation: translation,
    modelBounds,
    modelOuterBounds: modelOuter,
    towerBounds,
    towerOuterBounds: towerOuter,
    warningCode: settings.requiresManualAdjustment ? WIPE_TOWER_MANUAL_WARNING_CODE : null,
    bedBounds: bed,
  });
}

type RectAllowance = (rect: Rect) => boolean;

/**
 * Memoize `rectAllowed` for the fixed bed of one solve.
 *
 * The candidate search revisits the same model and tower rectangles many
 * times, and the polygon containment test is the solver's hot path.
 */
function createRectAllowanceCache(geometry: BedGeometry): RectAllowance {
  const results = new Map<string, boolean>();
  return (rect) => {
    const key = `${rect.left},${rect.bottom},${rect.right},${rect.top}`;
    let allowed = results.get(key);
    if (allowed === undefined) {
      allowed = rectAllowed(rect, geometry);
      results.set(key, allowed);
    }
    return allowed;
  };
}

function layoutIsSafe(
  result: WipeTowerPlacementResult,
  request: WipeTowerPlacementRequest,
  isRectAllowed: RectAllowance,
): boolean {
  const edgeClearance = pyMax(0.0, request.edgeClearance);
  const bed = result.bedBounds;
  const previewGuardMargin = pyMax(0.0, request.towerPreviewXGuardMargin);
  const collisionExpansion = pyMax(0.0, request.modelTowerClearance - 2.0 * edgeClearance);
  const modelBedBounds = request.reserveModelBrimAtBedEdge
    ? result.modelOuterBounds
    : result.modelBounds.expanded(edgeClearance);
  // Run the cheap overlap test before the polygon containment tests; all
  // three checks are pure, so the order does not change the answer.
  return (
    (
      !request.towerPreviewXGuardEnabled
      || (
        bed !== null
        && result.towerX >= previewGuardMargin - EPSILON
        && result.towerX + result.towerWidth + previewGuardMargin <= bed.right + EPSILON
      )
    )
    && result.modelOuterBounds.intersectionArea(
      result.towerOuterBounds.expanded(collisionExpansion),
    ) <= EPSILON
    && isRectAllowed(modelBedBounds)
    && isRectAllowed(result.towerOuterBounds)
  );
}

/**
 * Find an automatic horizontal/vertical tower layout for the current model.
 *
 * Automatic placement always solves again for the current model instead of
 * keeping a template layout that happens not to collide. It only translates the
 * model, and never scales it or disables the tower. Without a safe solution it
 * returns an exportable best-effort layout marked for manual adjustment.
 */
function solveTowerBodyPlacement(
  request: WipeTowerPlacementRequest,
  geometry: BedGeometry,
): WipeTowerPlacementResult {
  const bed = geometry.bounds;
  const edgeClearance = pyMax(0.0, request.edgeClearance);
  const originalDepth = estimateRequestTowerDepth(request, request.towerWidth);

  let centeredTranslation: Point2D = [0.0, 0.0];
  if (bed !== null && !request.modelTranslationLocked) {
    centeredTranslation = [
      bed.center[0] - (request.modelBounds.left + request.modelBounds.right) / 2.0,
      bed.center[1] - (request.modelBounds.bottom + request.modelBounds.top) / 2.0,
    ];
  }

  const original = buildResult(request, bed, {
    translation: centeredTranslation,
    towerX: request.towerX,
    towerY: request.towerY,
    towerWidth: pyMax(2.0, request.towerWidth),
    towerDepth: originalDepth,
    towerRotation: request.towerRotation,
    adapted: false,
    requiresManualAdjustment: false,
    reason: "template_layout_safe",
  });
  const isRectAllowed = createRectAllowanceCache(geometry);
  const originalIsSafe = bed !== null && layoutIsSafe(original, request, isRectAllowed);

  if (
    request.modelTranslationLocked
    && bed !== null
    && !isRectAllowed(
      request.reserveModelBrimAtBedEdge
        ? original.modelOuterBounds
        : original.modelBounds.expanded(edgeClearance),
    )
  ) {
    return buildResult(request, bed, {
      translation: [0.0, 0.0],
      towerX: original.towerX,
      towerY: original.towerY,
      towerWidth: original.towerWidth,
      towerDepth: original.towerDepth,
      towerRotation: original.towerRotation,
      adapted: true,
      requiresManualAdjustment: true,
      reason: "no_safe_layout_without_scaling_or_disabling_tower",
    });
  }

  // Snapmaker Orca 2.3.6 clamps the tower's X coordinate in its preview to
  // the bed edges using configured width, brim, and a 1 mm pad. Match that
  // single-axis adjustment before generic placement so opening a generated
  // project does not silently rewrite its tower position.
  const previewGuardEnabled = request.towerPreviewXGuardEnabled;
  const previewGuardMargin = pyMax(0.0, request.towerPreviewXGuardMargin);
  if (bed !== null && previewGuardEnabled) {
    const maximumPreviewGuardedX = bed.right - original.towerWidth - previewGuardMargin;
    const adjustedPreviewGuardedX = pyMin(
      pyMax(original.towerX, previewGuardMargin),
      maximumPreviewGuardedX,
    );
    if (Math.abs(adjustedPreviewGuardedX - original.towerX) > EPSILON) {
      const guardedOriginal = buildResult(request, bed, {
        translation: centeredTranslation,
        towerX: adjustedPreviewGuardedX,
        towerY: original.towerY,
        towerWidth: original.towerWidth,
        towerDepth: original.towerDepth,
        towerRotation: original.towerRotation,
        adapted: true,
        requiresManualAdjustment: false,
        reason: "adapted_native_preview_x_guard",
      });
      if (layoutIsSafe(guardedOriginal, request, isRectAllowed)) return guardedOriginal;
    }
  }

  const safeCandidates: ScoredPlacement[] = [];
  let firstFallback: WipeTowerPlacementResult | null = null;
  const bestRankByOrientation = new Map<number, WidthRank>();
  if (bed !== null) {
    const preferredEdgeClearance = pyMax(edgeClearance, request.preferredEdgeClearance);
    const clearanceCandidates = dedupe([preferredEdgeClearance, edgeClearance]);
    for (const [clearanceIndex, candidateEdgeClearance] of clearanceCandidates.entries()) {
      const modelMargin =
        (request.reserveModelBrimAtBedEdge ? pyMax(0.0, request.modelBrim) : 0.0)
        + candidateEdgeClearance;
      const baseTowerMargin = pyMax(0.0, request.towerBrim) + candidateEdgeClearance;
      const maxHorizontalWidth = bed.width - 2.0 * towerMargin(
        request,
        pyMax(2.0, bed.width - 2.0 * baseTowerMargin),
        candidateEdgeClearance,
      );
      const horizontalDimensions: [number, number][] = [];
      if (maxHorizontalWidth >= 2.0) {
        const preferredWidth = pyMin(
          maxHorizontalWidth,
          pyMax(
            MIN_LONG_STRIP_MM,
            pyMin(maxHorizontalWidth, pyMax(2.0, request.towerWidth)),
          ),
        );
        for (const width of dedupe([preferredWidth, maxHorizontalWidth])) {
          horizontalDimensions.push([width, estimateRequestTowerDepth(request, width)]);
        }
      }

      const orientationSides: Side[][] = [["top", "bottom"], ["right", "left"]];
      for (const [orientationIndex, sides] of orientationSides.entries()) {
        const dimensions = orientationIndex === 0
          ? horizontalDimensions
          : verticalStripDimensions(request, bed, baseTowerMargin);
        for (const [widthIndex, [width, depth]] of dimensions.entries()) {
          if (!widthCanStillWin(bestRankByOrientation.get(orientationIndex) ?? null, {
            widthRank: widthIndex,
            clearanceRank: clearanceIndex,
          })) {
            // Later widths only rank lower, so none of them can win.
            break;
          }
          const [footprintWidth, footprintHeight] = towerFootprintDimensions(request, width, depth);
          const margin = towerMargin(request, footprintWidth, candidateEdgeClearance);
          if (
            footprintWidth + 2.0 * margin > bed.width + EPSILON
            || footprintHeight + 2.0 * margin > bed.height + EPSILON
          ) {
            continue;
          }
          for (const [sideIndex, side] of sides.entries()) {
            let perpendicularMargin = margin;
            if (clearanceIndex === 0 && side === "top") {
              perpendicularMargin = pyMax(
                perpendicularMargin,
                towerMargin(request, footprintWidth, request.preferredTopEdgeClearance),
              );
            }
            if (side === "top" || side === "bottom") {
              if (footprintHeight + perpendicularMargin + margin > bed.height + EPSILON) continue;
            } else if (footprintWidth + perpendicularMargin + margin > bed.width + EPSILON) {
              continue;
            }
            const sideOptions = { bed, footprintWidth, footprintHeight, margin, side };
            const offsets = towerAlongOffsets(geometry.exclusionBounds, sideOptions);
            for (const [offsetIndex, offset] of offsets.entries()) {
              const footprint = towerBoundsAtSide({
                ...sideOptions,
                perpendicularMargin,
                alongOffset: offset,
              });
              const [anchorX, towerY] = anchorForBounds(footprint, width, depth, 0.0);
              let towerX = anchorX;
              let positionReason = `adapted_${side}`;
              if (previewGuardEnabled) {
                const maximumPreviewGuardedX = bed.right - width - previewGuardMargin;
                if (maximumPreviewGuardedX < previewGuardMargin) continue;
                const guardedX = clamp(towerX, previewGuardMargin, maximumPreviewGuardedX);
                if (Math.abs(guardedX - towerX) > EPSILON) {
                  towerX = guardedX;
                  positionReason = "adapted_native_preview_x_guard";
                }
              }
              const tower = {
                towerX,
                towerY,
                towerWidth: width,
                towerDepth: depth,
                towerRotation: 0.0,
                adapted: true,
                requiresManualAdjustment: false,
                reason: positionReason,
              };
              const placeholder = buildResult(request, bed, { ...tower, translation: centeredTranslation });
              firstFallback ??= placeholder;
              if (!isRectAllowed(placeholder.towerOuterBounds)) continue;
              const collisionTowerOuter = placeholder.towerOuterBounds.expanded(
                pyMax(0.0, request.modelTowerClearance - 2.0 * edgeClearance),
              );
              const translations: Point2D[] = request.modelTranslationLocked
                ? [[0.0, 0.0]]
                : modelPositionCandidates(request, bed, modelMargin, collisionTowerOuter, geometry.exclusionBounds);
              for (const translation of translations) {
                const candidate = buildResult(request, bed, { ...tower, translation });
                if (!layoutIsSafe(candidate, request, isRectAllowed)) continue;
                safeCandidates.push({
                  result: candidate,
                  clearanceRank: clearanceIndex,
                  orientationIndex,
                  widthRank: widthIndex,
                  movement: pyHypot(
                    translation[0] - centeredTranslation[0],
                    translation[1] - centeredTranslation[1],
                  ),
                  sideRank: sideIndex,
                  offsetRank: offsetIndex,
                });
                const rank: WidthRank = [widthIndex, clearanceIndex];
                const best = bestRankByOrientation.get(orientationIndex) ?? rank;
                bestRankByOrientation.set(orientationIndex, tupleLess(rank, best) ? rank : best);
                break;
              }
            }
          }
        }
      }
    }
  }

  if (safeCandidates.length) {
    // Preserve the proven width search within each orientation: use the
    // candidate nearest the slicer's stable 30 mm vertical idiom (or the
    // preferred long horizontal width) before considering farther widths.
    // Then choose between the best horizontal and vertical layouts using
    // model movement and physical footprint. This makes normal, already-safe
    // projects visibly auto-plan without regressing tight-bed width choices.
    const bestByOrientation = new Map<number, ScoredPlacement>();
    for (const candidate of safeCandidates) {
      const current = bestByOrientation.get(candidate.orientationIndex);
      if (
        current === undefined
        || tupleLess(withinOrientationScore(candidate), withinOrientationScore(current))
      ) {
        bestByOrientation.set(candidate.orientationIndex, candidate);
      }
    }
    const score = (placement: ScoredPlacement): number[] =>
      overallScore(placement, request.preferVerticalStrip);
    return [...bestByOrientation.values()].reduce((selected, candidate) =>
      tupleLess(score(candidate), score(selected)) ? candidate : selected).result;
  }

  // Irregular vendor beds may admit a safe native template placement while
  // none of the generic edge anchors fit. Preserve that verified-safe layout
  // instead of turning a successful project into a false manual warning.
  if (originalIsSafe) return original;

  const fallback: WipeTowerPlacementResult = firstFallback ?? original;
  return buildResult(request, bed, {
    translation: fallback.modelTranslation,
    towerX: fallback.towerX,
    towerY: fallback.towerY,
    towerWidth: fallback.towerWidth,
    towerDepth: fallback.towerDepth,
    towerRotation: fallback.towerRotation,
    adapted: true,
    requiresManualAdjustment: true,
    reason: "no_safe_layout_without_scaling_or_disabling_tower",
  });
}

function solveSupportedTowerShapes(
  request: WipeTowerPlacementRequest,
  geometry: BedGeometry,
): WipeTowerPlacementResult {
  const current = solveTowerBodyPlacement(request, geometry);
  if (
    !current.requiresManualAdjustment
    || !request.towerSquareRibBody
    || !request.towerWallTypes.includes("rectangle")
  ) {
    return current;
  }

  const rectangular = solveTowerBodyPlacement({
    ...request,
    towerSquareRibBody: false,
    towerRibWidth: 0.0,
  }, geometry);
  if (rectangular.requiresManualAdjustment) return current;
  return rectangular.replace({
    towerWallType: "rectangle",
    reason: `${rectangular.reason}_rectangle`,
  });
}

/** Fit an unlocked group while retaining the native tower's width, rotation and origin. */
export function placeModelAroundFixedTower(request: WipeTowerPlacementRequest): WipeTowerPlacementResult {
  const geometry = bedGeometry(request);
  const bed = geometry.bounds;
  const original = buildResult(request, bed, {
    translation: [0.0, 0.0],
    towerX: request.towerX,
    towerY: request.towerY,
    towerWidth: request.towerWidth,
    towerDepth: estimateRequestTowerDepth(request, request.towerWidth),
    towerRotation: request.towerRotation,
    adapted: false,
    requiresManualAdjustment: false,
    reason: "template_layout_safe",
  });
  if (bed !== null) {
    const isRectAllowed = createRectAllowanceCache(geometry);
    const modelMargin = request.modelBrim + request.edgeClearance;
    for (const [dx, dy] of modelPositionCandidates(
      request, bed, modelMargin, original.towerOuterBounds, geometry.exclusionBounds,
    )) {
      const candidate = original.replace({
        modelTranslation: [dx, dy],
        modelBounds: original.modelBounds.translated(dx, dy),
        modelOuterBounds: original.modelOuterBounds.translated(dx, dy),
      });
      if (layoutIsSafe(candidate, request, isRectAllowed)) return candidate;
    }
  }
  // As upstream: the warning code stays empty, unlike in solveWipeTowerPlacement.
  return original.replace({ requiresManualAdjustment: true, reason: "no_safe_layout_with_fixed_tower" });
}

/**
 * Search supported tower shapes without confusing brim estimates with geometry.
 *
 * A complete brim is reserved first. When only the brim estimate blocks the bed
 * edge, keep the real model/tower bounds and the full brim clearance between
 * them, solve again, and ask for the brim to be checked by native slicing. The
 * model scale, purge volume and brim settings never change.
 */
export function solveWipeTowerPlacement(
  request: WipeTowerPlacementRequest,
): WipeTowerPlacementResult {
  const geometry = bedGeometry(request);
  const current = solveSupportedTowerShapes(request, geometry);
  if (!current.requiresManualAdjustment) return current;
  if (request.modelBrim > 0 && request.reserveModelBrimAtBedEdge) {
    // Auto brim is determined by native slicing, not by a full rectangular
    // offset of the model. Keep that offset for model/tower separation, but
    // do not discard a body-safe layout solely for a possible brim at the
    // bed edge. Explicit brims also retain a warning until native review.
    const bodyLayout = solveSupportedTowerShapes({ ...request, reserveModelBrimAtBedEdge: false }, geometry);
    if (!bodyLayout.requiresManualAdjustment) {
      return bodyLayout.replace({
        modelBrimRequiresReview: true,
        requiresManualAdjustment: true,
        warningCode: WIPE_TOWER_MANUAL_WARNING_CODE,
        reason: "model_brim_requires_native_slice",
      });
    }
  }
  const bed = current.bedBounds;
  if (bed !== null && (
    current.modelOuterBounds.width > bed.width + EPSILON
    || current.modelOuterBounds.height > bed.height + EPSILON
  )) {
    return current.replace({ reason: "model_envelope_exceeds_printable_bounds" });
  }
  return current;
}
