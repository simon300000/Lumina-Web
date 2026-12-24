// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/cloisonne.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Closed, shared enamel cells in physical millimetres. Image rows go down, geometry goes up:
 * `y = (height - row) * pitch`. `buildDesign()` loads GEOS and, without `cv`, OpenCV.
 */

import { normalizeSvgPixelsPerMm } from "../api/schemas/converter.ts";
import { cloisonneWireWidthLimits } from "../config/printer_config.ts";
import { ValueError } from "../engine/errors.ts";
import { fileExists, readFileBytes } from "../engine/storage.ts";
import { distanceTransformIndices } from "../lib/label.ts";
import { uniqueRows } from "../lib/np_sort.ts";
import { medianColumns } from "../lib/np_stats.ts";
import { Image } from "../lib/pillow_image.ts";
import { openImageAsync } from "../lib/pillow_open.ts";
import { quantize, quantizeToPalette } from "../lib/pillow_quantize.ts";
import type { ImageArray, NumberArray } from "../lib/types.ts";
import {
  type Geometry, LineString, Point, Polygon, difference, getParts, initGeos, intersection, intersectsXY,
  maximumInscribedCircle, node, points, polygonize, setPrecision, translate, unionAll, withSTRtree,
} from "../wasm/geos.ts";
import {
  CC_STAT_AREA, CC_STAT_HEIGHT, CC_STAT_WIDTH, COLOR_RGB2LAB, type OpenCV, loadOpenCV,
} from "../wasm/opencv.ts";
import { type LabelImage, frameInterior, paintPoly, sharedFaces, wireMeasure } from "./cloisonne_geometry.ts";
import { pixelFills } from "./cloisonne_optics.ts";
import { deltaE2000Pair } from "./colorchecker/color_metrics.ts";
import { CloisonneBudgetError, CloisonneChamberError, WireMapRequiredError } from "./errors.ts";
import type { RasterMask } from "./outline_geometry.ts";
import { NotPortedError } from "./pipeline/not_ported.ts";
import { SvgRasterBudgetError, rasterizeSvg } from "./pipeline/processing_ops/svg_rasterizer.ts";
import { checkTaskCancelled } from "./task_cancellation.ts";

type Rgb = readonly number[];

/** A region with one print recipe: the material of each optical layer. */
export interface EnamelCell {
  footprint: Geometry;
  readonly recipe: readonly number[];
  readonly rgb: Rgb;
  /** The colour of the original artwork there, if it is known. */
  readonly sourceTone: Rgb | null;
}

export class CloisonneDesign {
  constructor(
    readonly cells: EnamelCell[],
    readonly wire: Geometry,
    readonly width: number,
    readonly nozzle: number,
    readonly maxWireThicknessMm: number,
    readonly maxJunctionDiameterMm: number,
    /** The cells, divided by recipe. The same array as `cells` when there is nothing to divide. */
    public fills: EnamelCell[] = cells,
    public pixelRecipes = false,
    readonly vectorBacking: Geometry | null = null,
  ) {}

  /** Sample the vector at cell centers for legacy voxel-stage consumers. */
  wireMask(height: number, width: number, pitch: number): RasterMask {
    const xs = new Float64Array(height * width);
    const ys = new Float64Array(height * width);
    for (let row = 0, at = 0; row < height; row++) {
      const y = (height - row - 0.5) * pitch;
      for (let column = 0; column < width; column++, at++) {
        xs[at] = (column + 0.5) * pitch;
        ys[at] = y;
      }
    }
    return { data: intersectsXY(this.wire, xs, ys), height, width };
  }
}

/** Drop detached alpha dust while retaining the shape of every printable island. */
export function printableSilhouette(mask: RasterMask, pitch: number, nozzle: number, cv: OpenCV): RasterMask {
  const { height, width } = mask;
  const binary = { data: mask.data.map((value) => (value ? 1 : 0)), height, width, channels: 1 };
  const [count, labels, { data: stats, width: columns }] = cv.connectedComponentsWithStats(binary, 4);
  if (count <= 1) return mask;
  const keep = new Uint8Array(count);
  let dropped = false;
  for (let label = 1; label < count; label++) {
    const at = label * columns;
    const side = Math.min(stats[at + CC_STAT_WIDTH]!, stats[at + CC_STAT_HEIGHT]!) * pitch;
    const area = stats[at + CC_STAT_AREA]! * (pitch * pitch);
    if (side >= nozzle && area >= nozzle * nozzle) keep[label] = 1;
    else dropped = true;
  }
  if (!dropped) return mask;
  return { data: Uint8Array.from(labels.data, (label) => keep[label]!), height, width };
}

const MAX_GUIDE_EDGE = 8192;
const MAX_GUIDE_PIXELS = 8_000_000;
const MAX_PARTITION_BYTES = 256 * 1024 ** 2;

export function checkImageBudget(height: number, width: number): void {
  if (Math.max(height, width) > MAX_GUIDE_EDGE || height * width > MAX_GUIDE_PIXELS) {
    throw new CloisonneBudgetError("Reduce the artwork dimensions or sampling density before generating cloisonné.");
  }
}

/** `rasterize_cloisonne_svg()`: the SVG as RGBA, within the limits of the cloisonné geometry. */
export async function rasterizeCloisonneSvg(
  path: string, widthMm: number, pixelsPerMm: number, { svgBytes }: { svgBytes?: Uint8Array } = {},
): Promise<ImageArray> {
  try {
    return await rasterizeSvg(path, widthMm, pixelsPerMm, {
      _cacheResult: false, _maxLongestPx: MAX_GUIDE_EDGE, _maxTotalPixels: MAX_GUIDE_PIXELS, _strictTargetBudget: true,
      svgBytes,
    });
  } catch (error) {
    if (!(error instanceof SvgRasterBudgetError)) throw error;
    throw new CloisonneBudgetError(
      `Check the SVG viewBox and reduce its dimensions or sampling density. ${error.message}`,
    );
  }
}

/** The keys of the pipeline context that `sourceGuide()` reads. */
export interface SourceGuideContext {
  cloisonne_wire_source?: string | null;
  image_path?: string | null;
  modeling_mode?: string | null;
  svg_pixels_per_mm?: number | null;
  target_width_mm?: number;
}

/** `cloisonne_wire_map.custom_wire_guide()`. */
export type CustomWireGuide = (ctx: any, height: number, width: number) => Promise<ImageArray>;

const customWireGuideNotPorted: CustomWireGuide = async () => {
  throw new NotPortedError("Custom cloisonné wire maps are not available yet.");
};

/** Register the original artwork to the confirmed grid, including cached generation. */
export async function sourceGuide(
  ctx: SourceGuideContext, height: number, width: number, customWireGuide = customWireGuideNotPorted,
): Promise<ImageArray | null> {
  if (ctx.cloisonne_wire_source === "custom") return customWireGuide(ctx, height, width);
  const path = ctx.image_path;
  if (!path || !await fileExists(path)) return null;
  checkImageBudget(height, width);
  const extension = /[^/.](\.[^/.]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  let image: Image;
  if (extension === ".svg") {
    const density = ctx.modeling_mode === "high-fidelity" ? normalizeSvgPixelsPerMm(ctx.svg_pixels_per_mm ?? null) : 10.0;
    image = Image.fromArray(await rasterizeCloisonneSvg(path, ctx.target_width_mm!, density));
  } else {
    image = (await openImageAsync(await readFileBytes(path), { filename: path, extension })).convert("RGBA");
  }
  const { data } = image.resize(width, height, "NEAREST").toUint8Array();
  const rgb = new Uint8Array(height * width * 3);
  for (let at = 0, from = 0; at < rgb.length; from++) {
    rgb[at++] = data[from++]!;
    rgb[at++] = data[from++]!;
    rgb[at++] = data[from++]!;
  }
  return { data: rgb, height, width, channels: 3 };
}

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

const isPolygon = (geometry: Geometry): geometry is Polygon => geometry instanceof Polygon;

/** `a[::max(1, len(a) // most)]` of an array of `size` values. */
function sampled<T extends Int32Array | Uint8Array>(values: T, most: number, size = 1): T {
  const count = values.length / size;
  const stride = Math.max(1, Math.floor(count / most));
  if (stride === 1) return values;
  const out = new (values.constructor as new (length: number) => T)(Math.ceil(count / stride) * size);
  for (let i = 0, from = 0; i < out.length; from += stride * size) {
    for (let c = 0; c < size; c++) out[i++] = values[from + c]!;
  }
  return out;
}

/** `rgb[solid]` */
function solidPixels({ data }: ImageArray, solid: Uint8Array): Uint8Array {
  let count = 0;
  for (let i = 0; i < solid.length; i++) count += solid[i]!;
  const out = new Uint8Array(count * 3);
  for (let i = 0, at = 0; i < solid.length; i++) {
    if (solid[i] === 0) continue;
    out[at++] = data[i * 3]!;
    out[at++] = data[i * 3 + 1]!;
    out[at++] = data[i * 3 + 2]!;
  }
  return out;
}

const pixelRow = (data: Uint8Array): ImageArray => ({ data, height: 1, width: data.length / 3, channels: 3 });

/** The Lab values of a row of colours. */
const labOf = (cv: OpenCV, rgb: ArrayLike<number>): Float32Array =>
  cv.cvtColor({
    data: Float32Array.from(rgb, (value) => value / 255), height: 1, width: rgb.length / 3, channels: 3,
  }, COLOR_RGB2LAB).data;

const labDifference = (a: Float32Array, i: number, b: Float32Array, j: number): number =>
  deltaE2000Pair(a[i * 3]!, a[i * 3 + 1]!, a[i * 3 + 2]!, b[j * 3]!, b[j * 3 + 1]!, b[j * 3 + 2]!);

/** `_print_palette`: combine near-identical matched tones before they turn into duplicate wires. */
function printPalette(cv: OpenCV, rgb: ImageArray, solid: Uint8Array, colors: number, sigma: number): Uint8Array {
  const { height, width } = rgb;
  const { palette } = quantize(pixelRow(sampled(solidPixels(rgb, solid), 120_000, 3)), clamp(colors, 2, 48));
  const codes = quantizeToPalette(rgb, palette);
  const lab = labOf(cv, palette);
  const frequency = new Int32Array(palette.length / 3);
  for (let i = 0; i < codes.length; i++) if (solid[i]) frequency[codes[i]!]! += 1;
  const representatives: number[] = [];
  const aliases = new Uint8Array(256);
  const used = [...frequency.keys()].filter((index) => frequency[index]! > 0)
    .sort((a, b) => frequency[b]! - frequency[a]!);
  for (const index of used) {
    let closest = -1;
    let least = Infinity;
    for (const other of representatives) {
      const distance = labDifference(lab, other, lab, index);
      if (distance < least) [closest, least] = [other, distance];
    }
    if (least < 4) aliases[index] = closest;
    else {
      representatives.push(index);
      aliases[index] = index;
    }
  }
  for (let i = 0; i < codes.length; i++) codes[i] = aliases[codes[i]!]!;
  if (representatives.length === 1) return codes;
  // A vote on categorical labels avoids inventing intermediate RGB recipes.
  const best = new Float32Array(codes.length);
  const result = new Uint8Array(codes.length);
  const mask = new Float32Array(codes.length);
  for (const index of representatives) {
    checkTaskCancelled();
    for (let i = 0; i < codes.length; i++) mask[i] = codes[i] === index && solid[i] ? 1 : 0;
    const { data: votes } = cv.GaussianBlur({ data: mask, height, width, channels: 1 }, [0, 0], sigma);
    for (let i = 0; i < votes.length; i++) {
      if (votes[i]! <= best[i]!) continue;
      result[i] = index;
      best[i] = votes[i]!;
    }
  }
  return result;
}

/** `_connected_regions`: 4-connected regions of one code, numbered from 1 by code. */
function connectedRegions(cv: OpenCV, codes: Uint8Array, solid: RasterMask): LabelImage {
  const { height, width } = solid;
  const regions = new Int32Array(codes.length);
  const present = new Uint8Array(256);
  for (let i = 0; i < codes.length; i++) if (solid.data[i]) present[codes[i]!] = 1;
  const mask = new Uint8Array(codes.length);
  let last = 0;
  for (let code = 0; code < 256; code++) {
    if (!present[code]) continue;
    for (let i = 0; i < codes.length; i++) mask[i] = codes[i] === code && solid.data[i] ? 1 : 0;
    const [count, { data: labels }] = cv.connectedComponents({ data: mask, height, width, channels: 1 }, 4);
    for (let i = 0; i < codes.length; i++) if (mask[i]) regions[i] = labels[i]! + last;
    last += count - 1;
  }
  return { data: regions, height, width };
}

/** `_palette_regions`: label every four-connected tone. Geometry decides which cells survive. */
function paletteRegions(
  cv: OpenCV, rgb: ImageArray, solid: RasterMask, pitch: number, width: number, nozzle: number, colors: number,
): LabelImage {
  const sample = sampled(solidPixels(rgb, solid.data), 60_000, 3);
  const buckets = new Int32Array(1 << 15);
  let largest = 0;
  for (let i = 0; i < sample.length; i += 3) {
    const bucket = ((sample[i]! >> 3) << 10) | ((sample[i + 1]! >> 3) << 5) | (sample[i + 2]! >> 3);
    largest = Math.max(largest, ++buckets[bucket]!);
  }
  const dominant = largest / (sample.length / 3);
  const softDetail = clamp((0.84 - dominant) / 0.5, 0, 1);
  const sigma = Math.min((0.25 + 0.75 * softDetail) * nozzle, 0.7 * width);
  return connectedRegions(cv, printPalette(cv, rgb, solid.data, colors, sigma / pitch), solid);
}

/** `_printable_panes`: keep a full printable septum when opening a pinched face splits it. */
export function printablePanes(inset: Geometry, width: number, nozzle: number, pitch: number): Polygon[] {
  const radius = nozzle / 2;
  const tolerance = Math.min(nozzle / 40, pitch / 8);
  // Fine nozzles can resolve detail that the source grid cannot. The limit of 1.3 beads keeps coarse pixel art usable.
  const minSide = Math.max(1.2 * nozzle, Math.min(1.3 * nozzle, 2.5 * pitch));
  const minArea = minSide * minSide;
  const byArea = (a: Geometry, b: Geometry): number => a.area - b.area;
  const pending = getParts(inset.buffer(-radius, { quadSegs: 4 })).sort(byArea);
  const panes: Polygon[] = [];
  const guards: Geometry[] = [];
  while (pending.length > 0) {
    let core = pending.pop()!;
    for (const guard of guards) if (core.intersects(guard)) core = core.difference(guard);
    const pieces = getParts(core).filter((piece) => piece.area > 0).sort(byArea);
    const largest = pieces.pop();
    if (largest === undefined) continue;
    pending.push(...pieces);
    // Offsetting siblings one by one stops touching rounded beads from closing a narrow neck and leaving a gold
    // partition thinner than the nozzle.
    const shape = largest.buffer(radius, { quadSegs: 4 }).simplify(tolerance);
    for (const pane of getParts(setPrecision(shape, 0.0001))) {
      if (pane.area <= minArea) continue;
      panes.push(pane as Polygon);
      // The polygon of a round buffer is inside its circle.
      if (pending.length > 0) {
        guards.push(pane.buffer((width + radius + tolerance) / Math.cos(Math.PI / 32), { quadSegs: 8 }));
      }
    }
  }
  return panes;
}

const WIRE_SOURCES = ["palette", "lineart", "svg", "structural", "custom"] as const;
const ENAMEL_MODES = ["auto", "optical", "flat"] as const;
export type WireSource = typeof WIRE_SOURCES[number];
export type EnamelMode = typeof ENAMEL_MODES[number];

/** The wire sources of core/cloisonne_structure.py. */
export interface WireLineExtractors {
  structuralLines(rgb: ImageArray, solid: RasterMask, pitch: number, width: number, cv: OpenCV): Geometry | Promise<Geometry>;
  lineartLines(rgb: ImageArray, solid: RasterMask, pitch: number, width: number, cv: OpenCV): Geometry | Promise<Geometry>;
  /** Also gives the silhouette of the SVG. */
  nativeLines(path: string, sizeMm: number, heightMm: number, width: number): Promise<{ lines: Geometry; body: Geometry }>;
}

/** Centre lines for the wire, and the vector silhouette if the source has one. */
export interface WireLines {
  lines: Geometry;
  body: Geometry | null;
}

const linesNotPorted = (): never => {
  throw new NotPortedError("This cloisonné wire source is not available yet.");
};
const NO_WIRE_LINES: WireLineExtractors = {
  structuralLines: linesNotPorted, lineartLines: linesNotPorted, nativeLines: linesNotPorted,
};

export interface DesignOptions {
  /** The matched colours: 3 channels. */
  rgb: ImageArray;
  solid: RasterMask;
  /** The recipe of each pixel, with one channel for each optical layer. */
  stacks: ImageArray<NumberArray>;
  /** Millimetres per pixel. */
  pitch: number;
  requestedWidth: number;
  nozzle: number;
  colors?: number;
  clip?: Geometry | null;
  /** Pixels that keep exactly their own recipe. */
  recipeMask?: RasterMask | null;
  /** The original artwork on the same grid. */
  sourceRgb?: ImageArray | null;
  printedFill?: boolean;
  wireSource?: WireSource;
  enamelMode?: EnamelMode;
  svgPath?: string | null;
  sampledBacking?: boolean;
}

/** What the steps of a design share. */
interface Scene {
  cv: OpenCV;
  rgb: ImageArray;
  solid: RasterMask;
  stacks: ImageArray<NumberArray>;
  pitch: number;
  width: number;
  nozzle: number;
  diameterLimit: number;
  clip: Geometry | null;
  recipeMask: Uint8Array | null;
  /** `_difference()` */
  difference(a: Rgb, b: Rgb): number;
  /** `rgb` with 64 colours. Every body needs the same. */
  swatch?: { codes: Uint8Array; lab: Float32Array };
}

/** `_lab()` and `_difference()`, with caches. */
function colorDifference(cv: OpenCV): Scene["difference"] {
  const labs = new Map<number, Float32Array>();
  const differences = new Map<number, number>();
  const number = ([r, g, b]: Rgb): number => (r! << 16) | (g! << 8) | b!;
  const lab = (color: number, rgb: Rgb): Float32Array => {
    let value = labs.get(color);
    if (value === undefined) labs.set(color, value = labOf(cv, rgb));
    return value;
  };
  return (a, b) => {
    const [first, second] = [number(a), number(b)];
    const key = first * 2 ** 24 + second;
    let value = differences.get(key);
    if (value === undefined) {
      value = labDifference(lab(first, a), 0, lab(second, b), 0);
      differences.set(key, value);
    }
    return value;
  };
}

const tone = (cell: EnamelCell): Rgb => cell.sourceTone ?? cell.rgb;
const colorKey = (rgb: Rgb): string => rgb.join();
const recipeKey = ({ recipe, rgb }: Pick<EnamelCell, "recipe" | "rgb">): string => `${recipe.join()}|${rgb.join()}`;

const sameSize = (a: { height: number; width: number }, b: { height: number; width: number }): boolean =>
  a.height === b.height && a.width === b.width;

/** Build the wire from the image and the flush enamel from actual print recipes. */
export async function buildDesign(
  options: DesignOptions, { cv, wireLines = NO_WIRE_LINES }: { cv?: OpenCV; wireLines?: WireLineExtractors } = {},
): Promise<CloisonneDesign> {
  const {
    stacks, pitch, requestedWidth, nozzle, colors = 24, clip = null, sourceRgb = null, printedFill = true,
    wireSource = "palette", enamelMode = "auto", svgPath = null, sampledBacking = false,
  } = options;
  let { rgb } = options;
  const { height, width: columns } = options.solid;
  if (![pitch, requestedWidth, nozzle].every((value) => Number.isFinite(value) && value > 0)) {
    throw new ValueError("Cloisonné requires positive pixel scale, nozzle and wire width");
  }
  if (rgb.channels !== 3) throw new ValueError("Cloisonné rgb must be an H × W × 3 colour image");
  if (!sameSize(options.solid, rgb)) throw new ValueError("Cloisonné solid mask must match the rgb image size");
  if (!sameSize(stacks, rgb) || stacks.channels === 0) {
    throw new ValueError("Cloisonné stacks must give at least one material layer per pixel");
  }
  if (sourceRgb !== null && !(sameSize(sourceRgb, rgb) && sourceRgb.channels === 3)) {
    throw new ValueError("Cloisonné source_rgb must match the rgb image shape");
  }
  if (options.recipeMask && !sameSize(options.recipeMask, rgb)) {
    throw new ValueError("Cloisonné recipe_mask must match the solid mask");
  }
  checkImageBudget(height, columns);
  const solid: RasterMask = { data: options.solid.data.map((value) => (value ? 1 : 0)), height, width: columns };
  const firstSolid = solid.data.indexOf(1);
  if (firstSolid < 0) {
    throw new CloisonneChamberError(
      "Cloisonné needs solid pixels to form a backing and rim. Enlarge the printable artwork or reduce the wire width.",
    );
  }
  const [width, diameterLimit] = cloisonneWireWidthLimits(requestedWidth, nozzle);
  // Hidden RGB must not consume palette entries during marker growth.
  if (solid.data.includes(0)) {
    const data = rgb.data.slice();
    const visible = data.slice(firstSolid * 3, firstSolid * 3 + 3);
    for (let i = 0; i < solid.data.length; i++) if (!solid.data[i]) data.set(visible, i * 3);
    rgb = { ...rgb, data };
  }
  if (!WIRE_SOURCES.includes(wireSource)) throw new ValueError("Unsupported cloisonné wire source");
  if (!ENAMEL_MODES.includes(enamelMode)) throw new ValueError("Unsupported cloisonné enamel mode");
  await initGeos();
  cv ??= await loadOpenCV();
  const scene: Scene = {
    cv, rgb, solid, stacks, pitch, width, nozzle, diameterLimit, clip, difference: colorDifference(cv),
    recipeMask: options.recipeMask?.data ?? null,
  };
  let design: CloisonneDesign;
  if (wireSource === "palette") {
    const labels = paletteRegions(cv, sourceRgb ?? rgb, solid, pitch, width, nozzle, colors);
    const { faces, isProtected } = sourceFaces(scene, labels, scene.recipeMask, 0, sourceRgb);
    design = makePartition(scene, faces, isProtected);
  } else {
    if (wireSource === "custom" && sourceRgb === null) throw new WireMapRequiredError();
    const guide = sourceRgb ?? rgb;
    let lines: Geometry;
    let body: Geometry | null = null;
    if (wireSource === "svg") {
      if (!svgPath || !/[^/]\.svg$/i.test(svgPath)) throw new ValueError("Native SVG wire source requires an SVG input");
      ({ lines, body } = await wireLines.nativeLines(svgPath, columns * pitch, height * pitch, width));
    } else if (wireSource === "structural") {
      lines = await wireLines.structuralLines(guide, solid, pitch, width, cv);
    } else {
      lines = await wireLines.lineartLines(guide, solid, pitch, width, cv);
    }
    design = directDesign(scene, { lines, body }, sampledBacking, wireSource === "structural");
  }
  if (printedFill && (enamelMode === "optical" || (enamelMode === "auto" && wireSource !== "palette"))) {
    design.fills = await pixelFills(rgb, stacks, solid, pitch, unionAll(design.cells.map((cell) => cell.footprint)));
    design.pixelRecipes = true;
  } else if (printedFill && enamelMode === "auto" && sourceRgb !== null) {
    const labels = connectedRegions(cv, printPalette(cv, rgb, solid.data, colors, (0.25 * nozzle) / pitch), solid);
    const { faces, isProtected } = sourceFaces(
      scene, labels, scene.recipeMask, Math.min(0.2 * pitch, 0.05 * nozzle),
    );
    design.fills = flushFills(scene, design.cells, faces, isProtected);
  }
  return design;
}

/** `_direct_design`: buffer the artwork once. A single pane may contain open wires and many recipes. */
function directDesign(
  scene: Scene, source: WireLines, sampledBacking: boolean, closedPartition: boolean,
): CloisonneDesign {
  const { cv, rgb, solid, stacks, pitch, width, nozzle, clip } = scene;
  const support = unionAll(
    sourceFaces(scene, { ...solid, data: Int32Array.from(solid.data) }, null).faces.map((face) => face.footprint),
  );
  const { body } = source;
  let { lines } = source;
  let footprint = support;
  if (body !== null) {
    // Alpha quantization has up to a pixel of edge uncertainty. Keep the native Bézier silhouette and holes on an
    // ordinary vector floor. Custom backing masks and carved cavities retain their exact support.
    footprint = body.intersection(sampledBacking ? support : support.buffer(pitch));
    if (clip !== null) footprint = footprint.intersection(clip);
  }
  const inner = frameInterior(footprint, width, nozzle);
  // Remove the source's external path; the physical rim already owns it.
  if (body !== null) lines = lines.difference(body.boundary!.buffer(0.001));
  let paths = node(lines.intersection(footprint));
  if (closedPartition) {
    // A watershed ridge must separate two basins. Removing dangling arcs before buffering prevents short
    // disconnected metal spurs in Arachne.
    const graph = unionAll([paths, footprint.boundary]);
    const borders = getParts(polygonize(getParts(graph))).map((face) => face.boundary);
    paths = node(unionAll(borders).difference(footprint.boundary!));
  }
  let walls = paths.buffer(width / 2, { quadSegs: 8 });
  const ends: number[] = [];
  for (const path of getParts(paths)) {
    if (path.geomType !== "LineString" || path.isEmpty) continue;
    const { xy } = path as LineString;
    ends.push(xy[0]!, xy[1]!, xy[xy.length - 2]!, xy[xy.length - 1]!);
  }
  const { values: nodes, counts } = uniqueRows(Float64Array.from(ends), 2, { counts: true });
  const junctions = nodes.filter((_, at) => counts[at >> 1]! >= 3);
  if (junctions.length > 0 && width < 1.3 * nozzle) {
    const landing = unionAll(points(junctions)).buffer(width);
    walls = walls.union(paths.intersection(landing).buffer(0.85 * nozzle));
  }
  const { height, width: columns } = solid;
  const sample = (pane: Geometry): EnamelCell => {
    const point = pane.representativePoint();
    const column = clamp(Math.trunc(point.x / pitch), 0, columns - 1);
    const row = clamp(Math.trunc(height - point.y / pitch), 0, height - 1);
    const at = row * columns + column;
    return {
      footprint: pane, recipe: recipeAt(stacks, at), rgb: Array.from(rgb.data.subarray(at * 3, at * 3 + 3)),
      sourceTone: null,
    };
  };
  let cells = getParts(inner.difference(walls)).flatMap((part) => {
    checkTaskCancelled();
    return printablePanes(part, width, nozzle, pitch).map(sample);
  });
  if (cells.length === 0) {
    throw new CloisonneChamberError(
      "Cloisonné silhouette is too narrow for a printable chamber. Enlarge the printable artwork or reduce the wire width.",
    );
  }
  let [wire, peak, junction] = boundedWire(scene, footprint, cells, junctions, false);
  if (closedPartition) {
    // Peak-diameter repair can leave a thin metal tip in a re-entrant corner. Reconstruct printable wall cores and
    // give the cutback to the surrounding chamber. Keep the exterior exactly as designed.
    const radius = Math.min(0.42 * width, 0.6 * nozzle);
    const cores = getParts(wire.buffer(-radius, { quadSegs: 8 })).filter((core) => core.area > (nozzle * nozzle) / 4);
    const opened = unionAll(cores).buffer(radius, { quadSegs: 8 });
    const rim = footprint.difference(inner);
    wire = setPrecision(wire.intersection(opened.union(rim)), 0.0001);
    const edge = footprint.boundary!;
    wire = unionAll(getParts(wire).filter((part) =>
      isPolygon(part) && (part.interiors.length > 0 || part.intersects(edge))));
    cells = getParts(footprint.difference(wire)).filter((pane) => isPolygon(pane) && pane.area > 1e-7).map(sample);
    [peak, junction] = wireMeasure(cv, wire, width, junctions);
  }
  return new CloisonneDesign(
    cells, wire, width, nozzle, peak, junction, cells, false, body !== null && !sampledBacking ? footprint : null,
  );
}

const recipeAt = ({ data, channels }: ImageArray<NumberArray>, pixel: number): number[] =>
  Array.from(data.subarray(pixel * channels, (pixel + 1) * channels));

/**
 * `_source_faces`: the smooth face of each region, with the most common recipe of its pixels. Changes `labels` where
 * `recipeMask` is set. `guide` gives the source tones. Also returns which recipe keys must not merge.
 */
function sourceFaces(
  { rgb, solid: { data: solid }, stacks, pitch, width, clip }: Scene, labels: LabelImage,
  recipeMask: Uint8Array | null, tolerance = 0, guide: ImageArray | null = null,
): { faces: EnamelCell[]; isProtected: ReadonlySet<string> } {
  const { data, height, width: columns } = labels;
  const layers = stacks.channels;
  let last = 0;
  for (let i = 0; i < data.length; i++) last = Math.max(last, data[i]!);
  if (recipeMask !== null) {
    const masked: number[] = [];
    for (let i = 0; i < data.length; i++) if (solid[i] && recipeMask[i]) masked.push(i);
    if (masked.length > 0) {
      // Manual paint and free materials own their exact stack and observed RGB, including different recipes that
      // happen to match the same visible tone.
      const size = layers + 3;
      const keys = new Int32Array(masked.length * size);
      masked.forEach((pixel, row) => {
        keys.set(stacks.data.subarray(pixel * layers, (pixel + 1) * layers), row * size);
        keys.set(rgb.data.subarray(pixel * 3, pixel * 3 + 3), row * size + layers);
      });
      const { inverse } = uniqueRows(keys, size, { inverse: true });
      let largest = last;
      masked.forEach((pixel, row) => {
        data[pixel] = last + 1 + inverse[row]!;
        largest = Math.max(largest, data[pixel]!);
      });
      last = largest;
    }
  }
  // The solid pixels by label, in row-major order.
  const starts = new Int32Array(last + 2);
  for (let i = 0; i < data.length; i++) if (solid[i]) starts[data[i]! + 1]! += 1;
  for (let label = 0; label <= last; label++) starts[label + 1]! += starts[label]!;
  const order = new Int32Array(starts[last + 1]!);
  const next = starts.slice();
  for (let i = 0; i < data.length; i++) if (solid[i]) order[next[data[i]!]!++] = i;

  // Select the most common *whole stack*, never vote on each layer. Ties go to the first stack in the order of the
  // bytes, as NumPy sorts them.
  const recipes: (Omit<EnamelCell, "footprint"> | undefined)[] = [];
  const layerBytes = layers * stacks.data.BYTES_PER_ELEMENT;
  const stackBytes = new Uint8Array(stacks.data.buffer, stacks.data.byteOffset, stacks.data.byteLength);
  for (let label = 0; label <= last; label++) {
    const group = order.subarray(starts[label]!, starts[label + 1]!);
    if (group.length === 0) continue;
    let chosen = group[0]!;
    if (group.length > 1) {
      const packed = new Uint8Array(group.length * layerBytes);
      group.forEach((pixel, row) =>
        packed.set(stackBytes.subarray(pixel * layerBytes, (pixel + 1) * layerBytes), row * layerBytes));
      const { index, counts } = uniqueRows(packed, layerBytes, { index: true, counts: true });
      let most = 0;
      for (let i = 1; i < counts.length; i++) if (counts[i]! > counts[most]!) most = i;
      chosen = group[index[most]!]!;
    }
    let sourceTone: number[] | null = null;
    if (guide !== null) {
      const sample = sampled(group, 512);
      const colors = new Uint8Array(sample.length * 3);
      sample.forEach((pixel, row) => colors.set(guide.data.subarray(pixel * 3, pixel * 3 + 3), row * 3));
      sourceTone = Array.from(medianColumns(colors, sample.length, 3), Math.trunc);
    }
    recipes[label] = {
      recipe: recipeAt(stacks, chosen), rgb: Array.from(rgb.data.subarray(chosen * 3, chosen * 3 + 3)), sourceTone,
    };
  }
  const faces: EnamelCell[] = [];
  const isProtected = new Set<string>();
  for (const polygon of sharedFaces(labels, pitch, width, tolerance)) {
    const point = polygon.representativePoint();
    const row = clamp(Math.trunc(height - point.y / pitch), 0, height - 1);
    const column = clamp(Math.trunc(point.x / pitch), 0, columns - 1);
    const at = row * columns + column;
    const label = data[at]!;
    if (label === 0) continue;
    const recipe = recipes[label]!;
    if (recipeMask?.[at]) isProtected.add(recipeKey(recipe));
    for (const part of getParts(clip === null ? polygon : polygon.intersection(clip))) {
      if (isPolygon(part) && part.area > 0) faces.push({ footprint: part, ...recipe });
    }
  }
  return { faces, isProtected };
}

/** `_shared_lengths`: for each polygon, its neighbours and the length of the shared border. */
function sharedLengths(polygons: readonly Geometry[]): Map<number, number>[] {
  const graph = polygons.map(() => new Map<number, number>());
  const [left, right] = withSTRtree(polygons, (tree) => tree.query(polygons, "intersects"));
  left.forEach((a, pair) => {
    const b = right[pair]!;
    if (a >= b) return;
    const { length } = polygons[a]!.intersection(polygons[b]!);
    if (length <= 1e-7) return;
    graph[a]!.set(b, length);
    graph[b]!.set(a, length);
  });
  return graph;
}

/** Whether `a` comes before `b` in the order of Python's tuples. */
function isBefore(a: readonly number[], b: readonly number[]): boolean {
  const at = a.findIndex((value, i) => value !== b[i]);
  return at >= 0 && a[at]! < b[at]!;
}

/** `min(items, key=key)` */
function minBy<T>(items: Iterable<T>, key: (item: T) => readonly number[]): T {
  let best: T | undefined;
  let bestKey: readonly number[] | null = null;
  for (const item of items) {
    const itemKey = key(item);
    if (bestKey === null || isBefore(itemKey, bestKey)) [best, bestKey] = [item, itemKey];
  }
  return best!;
}

/** `_merge_faces`: merge over shared edges; only faces with an actual printable interior survive. */
function mergeFaces(
  { width, nozzle, pitch, difference: contrastOf }: Scene, faces: readonly EnamelCell[], interior: Geometry,
  isProtected: ReadonlySet<string>, shadeThreshold: number, flush = false,
): EnamelCell[] {
  const shapes = faces.map((cell) => cell.footprint);
  const areas = shapes.map((shape) => shape.area);
  const graph = sharedLengths(shapes);
  const live = new Set(faces.keys());

  const absorb = (source: number, target: number): void => {
    shapes[target] = shapes[target]!.union(shapes[source]!);
    areas[target] = shapes[target]!.area;
    for (const [neighbor, shared] of graph[source]!) {
      graph[neighbor]!.delete(source);
      if (neighbor === target) continue;
      const length = (graph[target]!.get(neighbor) ?? 0) + shared;
      graph[target]!.set(neighbor, length);
      graph[neighbor]!.set(target, length);
    }
    graph[source]!.clear();
    live.delete(source);
  };
  const contrast = (a: number, b: number): number => contrastOf(tone(faces[a]!), tone(faces[b]!));

  if (shadeThreshold) {
    // The surviving colour is always an original region representative. Recheck adjacency after every merge to prevent
    // transitive hue drift.
    const canMerge = faces.map((face) => !isProtected.has(recipeKey(face)));
    for (const index of [...live].sort((a, b) => areas[a]! - areas[b]! || a - b)) {
      if (!live.has(index) || !canMerge[index]) continue;
      const neighbors = graph[index]!;
      const choices = [...neighbors.keys()].filter((n) => areas[n]! >= areas[index]! && canMerge[n]);
      if (choices.length === 0) continue;
      const target = minBy(choices, (n) => [contrast(index, n), -neighbors.get(n)!, n]);
      // A small enclosed mark (pupil or highlight) has a local surround. Its contrast matters even when the wider
      // picture is continuous-tone.
      const side = 4 * (width + nozzle);
      const isEnclosedMark = neighbors.size === 1 && areas[index]! <= side * side
        && neighbors.get(target)! >= 0.98 * shapes[index]!.length;
      if (contrast(index, target) < (isEnclosedMark ? Math.min(shadeThreshold, 12) : shadeThreshold)) {
        absorb(index, target);
      }
    }
  }

  const panesFor = (index: number): Geometry[] => {
    checkTaskCancelled();
    const shape = shapes[index]!;
    if (flush) return isInk(shape, nozzle) ? [shape] : [];
    return printablePanes(shape.buffer(-width / 2, { quadSegs: 5 }).intersection(interior), width, nozzle, pitch);
  };
  const panes = new Map([...live].map((index) => [index, panesFor(index)]));
  const invalid = new Set([...live].filter((index) => panes.get(index)!.length === 0));
  const dirty = new Set<number>();
  while (invalid.size > 0) {
    // Faces with a valid neighbour first, then the smallest.
    const index = minBy(invalid, (i) => [
      [...graph[i]!.keys()].some((n) => !invalid.has(n)) ? 0 : 1, areas[i]!, i,
    ]);
    invalid.delete(index);
    const neighbors = graph[index]!;
    // A solitary pigment below nozzle resolution belongs to its enamel. An isolated silhouette with no printable
    // interior is rejected later.
    if (neighbors.size === 0) continue;
    const target = minBy(neighbors.keys(), (n) => [
      invalid.has(n) ? 1 : 0, contrast(index, n), -neighbors.get(n)!, n,
    ]);
    absorb(index, target);
    dirty.add(target);
    if (invalid.has(target) && panesFor(target).length > 0) invalid.delete(target);
  }
  return [...live].sort((a, b) => a - b).flatMap((index) =>
    (dirty.has(index) ? panesFor(index) : panes.get(index)!).map((pane) => ({ ...faces[index]!, footprint: pane })));
}

/** Whether a flush colour is large enough to print. */
const isInk = (shape: Geometry, nozzle: number): boolean =>
  shape.area >= nozzle * nozzle && !shape.buffer(-0.45 * nozzle, { quadSegs: 4 }).isEmpty;

/** `_flush_fills`: keep broad changes of recipe within a chamber without outlining them in metal. */
function flushFills(
  scene: Scene, cells: readonly EnamelCell[], pigments: readonly EnamelCell[], isProtected: ReadonlySet<string>,
): EnamelCell[] {
  const keys = pigments.map(recipeKey);
  const [cellIndex, pigmentIndex] = withSTRtree(pigments.map((pigment) => pigment.footprint), (tree) =>
    tree.query(cells.map((cell) => cell.footprint), "intersects"));
  const groups = cells.map(() => new Map<string, EnamelCell[]>());
  const cellKeys = cells.map(recipeKey);
  cellIndex.forEach((cell, pair) => {
    const pigment = pigmentIndex[pair]!;
    const key = keys[pigment]!;
    if (key === cellKeys[cell]) return;
    const members = groups[cell]!.get(key);
    if (members) members.push(pigments[pigment]!);
    else groups[cell]!.set(key, [pigments[pigment]!]);
  });
  return cells.flatMap((cell, index) => {
    if (groups[index]!.size === 0) return [cell];
    checkTaskCancelled();
    const pane = cell.footprint;
    const patches: EnamelCell[] = [];
    const addParts = (shape: Geometry, { recipe, rgb }: EnamelCell): void => {
      for (const part of getParts(shape)) {
        if (isPolygon(part) && part.area > 1e-9) patches.push({ footprint: part, recipe, rgb, sourceTone: null });
      }
    };
    for (const members of groups[index]!.values()) {
      const ink = unionAll(members.map((pigment) => pigment.footprint), 0.0001);
      addParts(intersection(pane, ink, 0.0001), members[0]!);
    }
    addParts(difference(pane, unionAll(patches.map((patch) => patch.footprint)), 0.0001), cell);
    return inlayFills(scene, cell, mergeFaces(scene, patches, pane, isProtected, 0, true));
  });
}

/** `_inlay_fills`: seat flush colour inlays in a continuous ground of the chamber's own recipe. */
function inlayFills({ nozzle, pitch }: Scene, cell: EnamelCell, patches: readonly EnamelCell[]): EnamelCell[] {
  // Point contacts between independent pigments become self-touching shells when two optical recipes share a filament.
  // A subpixel allowance, occupied by the ground recipe, gives each inlay a single closed material interface.
  const margin = Math.min(pitch / 10, nozzle / 40);
  const inlays: EnamelCell[] = [];
  const cellKey = recipeKey(cell);
  for (const { footprint, recipe, rgb } of patches.filter((patch) => recipeKey(patch) !== cellKey)) {
    const ink = footprint.buffer(-margin, { quadSegs: 3 }).simplify(margin / 4);
    for (const shape of getParts(setPrecision(ink, 0.0001))) {
      if (isInk(shape, nozzle)) inlays.push({ footprint: shape, recipe, rgb, sourceTone: null });
    }
  }
  if (inlays.length === 0) return [cell];
  const ground = difference(cell.footprint, unionAll(inlays.map((inlay) => inlay.footprint)), 0.0001);
  for (const part of getParts(ground)) {
    if (isPolygon(part) && !part.isEmpty) {
      inlays.push({ footprint: part, recipe: cell.recipe, rgb: cell.rgb, sourceTone: null });
    }
  }
  return inlays;
}

/**
 * `_repartition`: grow surviving enamel markers into unclaimed limbs before placing any wire. Also returns the points
 * where three regions meet.
 */
function repartition(
  scene: Scene, body: Geometry, seeds: readonly EnamelCell[], attraction: number,
): [regions: EnamelCell[], nodes: number[]] {
  const { cv, rgb, pitch, width } = scene;
  const [x0, y0, x1, y1] = body.bounds;
  const step = Math.min(pitch, width / 8);
  const cols = Math.max(1, Math.ceil((x1 - x0) / step));
  const rows = Math.max(1, Math.ceil((y1 - y0) / step));
  if (rows * cols * 64 > MAX_PARTITION_BYTES) {
    throw new CloisonneBudgetError(
      "The enamel partition exceeds its working-memory budget. Reduce the size or widen the wire.",
    );
  }
  const origin = [x0, y0 + rows * step] as const;
  const size = rows * cols;
  const markers = new Int32Array(size);
  seeds.forEach((seed, index) =>
    paintPoly(cv, seed.footprint, { data: markers, height: rows, width: cols }, index + 1, origin, step));
  // A bounded preference for source colour restores corners of flat motifs without allowing unprintable high-contrast
  // streaks to grow without limit.
  if (scene.swatch === undefined) {
    const { codes, palette } = quantize(rgb, 64);
    scene.swatch = { codes, lab: labOf(cv, palette) };
  }
  const { codes, lab } = scene.swatch;
  const source = new Uint8Array(size);
  const sourceColumns = Int32Array.from({ length: cols }, (_, column) =>
    clamp(Math.trunc((origin[0] + (column + 0.5) * step) / pitch), 0, rgb.width - 1));
  for (let row = 0, at = 0; row < rows; row++) {
    const y = clamp(Math.trunc((rgb.height * pitch - origin[1] + (row + 0.5) * step) / pitch), 0, rgb.height - 1);
    for (let column = 0; column < cols; column++) {
      source[at++] = codes[y * rgb.width + sourceColumns[column]!]!;
    }
  }
  const best = new Float32Array(size).fill(Infinity);
  const owner = new Int32Array(size);
  const colors = new Map<string, number[]>();
  seeds.forEach((seed, index) => {
    const key = colorKey(seed.rgb);
    const members = colors.get(key);
    if (members) members.push(index + 1);
    else colors.set(key, [index + 1]);
  });
  const background = new Uint8Array(size);
  for (const members of colors.values()) {
    checkTaskCancelled();
    const isMember = new Uint8Array(seeds.length + 1);
    for (const member of members) isMember[member] = 1;
    let found = false;
    for (let i = 0; i < size; i++) {
      background[i] = isMember[markers[i]!] ? 0 : 1;
      if (background[i] === 0) found = true;
    }
    if (!found) continue;
    const nearest = distanceTransformIndices(background, rows, cols);
    const color = labOf(cv, seeds[members[0]! - 1]!.rgb);
    const bias = Float64Array.from({ length: lab.length / 3 }, (_, index) =>
      Math.min(1, labDifference(lab, index, color, 0) / 22) * attraction);
    for (let row = 0, at = 0; row < rows; row++) {
      for (let column = 0; column < cols; column++, at++) {
        const y = nearest[at]!;
        const x = nearest[size + at]!;
        const cost = Math.sqrt((row - y) * (row - y) + (column - x) * (column - x)) * step + bias[source[at]!]!;
        if (cost >= best[at]!) continue;
        owner[at] = markers[y * cols + x]!;
        best[at] = cost;
      }
    }
  }
  // A junction needs three distinct incident regions in the actual partition.
  const inside = new Uint8Array(size);
  paintPoly(cv, body, { data: inside, height: rows, width: cols }, 1, origin, step);
  const regionAt = (row: number, column: number): number => {
    if (row < 0 || column < 0 || row >= rows || column >= cols) return 0;
    const at = row * cols + column;
    return inside[at] ? owner[at]! : 0;
  };
  const nodes: number[] = [];
  for (let row = 0; row <= rows; row++) {
    for (let column = 0; column <= cols; column++) {
      const a = regionAt(row - 1, column - 1);
      const b = regionAt(row, column - 1);
      const c = regionAt(row - 1, column);
      const d = regionAt(row, column);
      const distinct = 1 + (b !== a ? 1 : 0) + (c !== a && c !== b ? 1 : 0) + (d !== a && d !== b && d !== c ? 1 : 0);
      if (distinct >= 3) nodes.push(x0 + column * step, origin[1] - row * step);
    }
  }
  const regions: EnamelCell[] = [];
  for (const polygon of sharedFaces({ data: owner, height: rows, width: cols }, step, width)) {
    const point = polygon.representativePoint();
    const row = clamp(Math.trunc(rows - point.y / step), 0, rows - 1);
    const column = clamp(Math.trunc(point.x / step), 0, cols - 1);
    const seed = seeds[owner[row * cols + column]! - 1]!;
    for (const part of getParts(translate(polygon, x0, y0).intersection(body))) {
      if (isPolygon(part) && part.area > 0) regions.push({ ...seed, footprint: part });
    }
  }
  return [regions, nodes];
}

/**
 * `_bounded_wire`: return unused space to adjacent enamel while keeping a full wall between panes. Changes the
 * footprints of `cells`. With `matchColor`, the space goes to the cell nearest in colour rather than in distance.
 */
function boundedWire(
  { cv, rgb, pitch, width, nozzle, diameterLimit, difference: contrast }: Scene, footprint: Geometry,
  cells: readonly EnamelCell[], nodes: Float64Array, matchColor: boolean,
): [wire: Geometry, maximum: number, junction: number] {
  const interior = frameInterior(footprint, width, nozzle);
  const tolerance = width / 80;
  const shapes = cells.map((cell) => cell.footprint);
  const remainder = (): Geometry => setPrecision(footprint.difference(unionAll(shapes)), 0.0001);
  let wire = remainder();
  // A single chamber may wrap a many-pointed motif. Each acute corner can need a separate repair even though they all
  // belong to the same chamber.
  const repairBudget = Math.max(16, 2 * shapes.length, Math.ceil(wire.length / (8 * width)));
  for (let repair = 0; repair < repairBudget; repair++) {
    checkTaskCancelled();
    // An actual circle in the vector geometry catches peaks between sample centres. Aim below the public limit of 2.2,
    // leaving room for 3MF and raster rounding.
    const circle = maximumInscribedCircle(wire, tolerance);
    const radius = circle.length;
    const diameter = 2 * (radius + tolerance);
    if (diameter <= diameterLimit * (2.03 / 2.2)) {
      const [maximum, junction] = wireMeasure(cv, wire, width, nodes);
      if (maximum <= diameterLimit) return [wire, maximum, junction];
    }
    const center = new Point(circle.xy[0]!, circle.xy[1]!);
    const grown = withSTRtree(shapes, (tree) => {
      const local = Array.from(tree.query(center.buffer(radius + 0.85 * width), "intersects"), (index) => ({
        index, distance: center.distance(shapes[index]!), contrast: 0,
      }));
      if (matchColor) {
        const column = clamp(Math.trunc(center.x / pitch), 0, rgb.width - 1);
        const row = clamp(Math.trunc(rgb.height - center.y / pitch), 0, rgb.height - 1);
        const at = (row * rgb.width + column) * 3;
        const color = Array.from(rgb.data.subarray(at, at + 3));
        for (const item of local) item.contrast = contrast(color, cells[item.index]!.rgb);
      }
      local.sort((a, b) => a.contrast - b.contrast || a.distance - b.distance || a.index - b.index);
      for (const { index, distance } of local) {
        const pane = shapes[index]!;
        let patch = center.buffer(radius + 1.7 * width, { quadSegs: 10 }).intersection(interior);
        const guards = Array.from(tree.query(patch.buffer(width + 0.02 * nozzle), "intersects"))
          .filter((other) => other !== index).map((other) => shapes[other]!);
        if (guards.length > 0) {
          patch = patch.difference(unionAll(guards).buffer(width + 0.015 * nozzle, { quadSegs: 10 }));
        }
        // Grow only an existing connected colour. Check nozzle clearance before rejoining its new edge to the
        // unchanged part of the pane.
        const localPane = pane.intersection(center.buffer(radius + 3.5 * width));
        const offered = localPane.union(patch.intersection(pane.buffer(radius)));
        const bead = nozzle / 2;
        const opened = offered.buffer(-bead, { quadSegs: 6 }).buffer(bead, { quadSegs: 6 });
        const connected = getParts(opened).filter((part) => part.intersects(localPane));
        const revised = setPrecision(pane.union(unionAll(connected).intersection(patch)), 0.0001);
        if (!isPolygon(revised) || center.distance(revised) >= distance - 0.04 * width) continue;
        shapes[index] = revised;
        cells[index]!.footprint = revised;
        return true;
      }
      return false;
    });
    if (!grown) {
      if (diameter <= diameterLimit) {
        const [maximum, junction] = wireMeasure(cv, wire, width, nodes);
        if (maximum <= diameterLimit) return [wire, maximum, junction];
      }
      throw new CloisonneChamberError(
        "Cloisonné cannot fit a printable enamel cell at this feature. Enlarge the printable artwork or reduce the wire width.",
      );
    }
    wire = remainder();
  }
  throw new CloisonneChamberError(
    "Cloisonné wire thickness exceeded the 2.2-width print limit. Enlarge the printable artwork or reduce the wire width.",
  );
}

/** `_make_partition` */
function makePartition(scene: Scene, faces: readonly EnamelCell[], isProtected: ReadonlySet<string>): CloisonneDesign {
  const { width, nozzle } = scene;
  if (faces.length === 0) {
    throw new CloisonneChamberError(
      "Cloisonné needs a printable area inside the supplied outline. Enlarge the printable artwork or reduce the wire width.",
    );
  }
  const footprint = unionAll(faces.map((face) => face.footprint));
  const inner = frameInterior(footprint, width, nozzle);
  const areas = new Map<string, number>();
  for (const face of faces) {
    const key = colorKey(face.rgb);
    areas.set(key, (areas.get(key) ?? 0) + face.footprint.area);
  }
  const largest = [...areas.values()].reduce((a, b) => Math.max(a, b));
  const complexity = clamp((0.84 - largest / footprint.area) / 0.5, 0, 1);
  const seeds = mergeFaces(scene, faces, inner, isProtected, 4 + 16 * complexity);
  const bodies = getParts(footprint);
  const groups: number[][] = bodies.map(() => []);
  const [bodyIndex, seedIndex] = withSTRtree(seeds.map((seed) => seed.footprint), (tree) => tree.query(bodies, "covers"));
  bodyIndex.forEach((index, pair) => groups[index]!.push(seedIndex[pair]!));
  const cells: EnamelCell[] = [];
  const vertices: number[] = [];
  bodies.forEach((body, index) => {
    const group = groups[index]!.sort((a, b) => a - b).map((seed) => seeds[seed]!);
    if (group.length === 0) {
      throw new CloisonneChamberError(
        "Cloisonné silhouette is too narrow for a wire frame and an enamel cell. Enlarge the printable artwork or reduce the wire width.",
      );
    }
    if (group.length === 1) {
      cells.push(group[0]!);
      return;
    }
    const [regions, nodes] = repartition(scene, body, group, width * (0.85 - 0.4 * complexity));
    let room = inner;
    if (nodes.length > 0 && width < 1.3 * nozzle) {
      // Give the single-bead branches a printable landing at a junction. Arachne can terminate a narrow branch short
      // of its trunk.
      const junctions = unionAll(points(nodes)).buffer(width);
      const branches = unionAll(regions.map((region) => region.footprint.boundary!.intersection(junctions)));
      room = inner.difference(branches.buffer(0.85 * nozzle));
    }
    for (const cell of mergeFaces(scene, regions, room, isProtected, 0)) cells.push(cell);
    for (const value of nodes) vertices.push(value);
  });
  const [wire, maximum, junction] = boundedWire(scene, footprint, cells, Float64Array.from(vertices), true);
  return new CloisonneDesign(cells, wire, width, nozzle, maximum, junction);
}
