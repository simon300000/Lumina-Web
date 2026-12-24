// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/native_svg_adapter.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Thin, fail-closed adapter for the native SVG geometry engine. */

import { OSError, ParseError, ValueError } from "../engine/errors";
import { readFileBytes } from "../engine/storage";
import { type Element, fromstring, initElementTree } from "../lib/element_tree";
import { isclose } from "../lib/np_math";
import { addReduceat, sum } from "../lib/np_reduce";
import { rint } from "../lib/np_round";
import {
  type Bounds, type Geometry, type MultiPolygon, type Polygon,
  box, geosVersionString, multipolygonsFromRaggedArray, setPrecision, translate, unionAll,
} from "../wasm/geos";
import * as svgCore from "../wasm/svg_core";
import type {
  NativeGeometryCollection, NativeResult, NativeUnprintableFragments, RecorderResult,
} from "../wasm/svg_core";
import { CloisonneBudgetError, NativeSvgInternalError, NativeSvgInvalidError } from "./errors";
import { SvgCoordinateDomain, areaGeometry } from "./svg_coordinate_domain";

export const NATIVE_RESULT_SCHEMA_VERSION = 4;
const VISIBLE_OPACITY_THRESHOLD = 0.01;
const SOURCE_KIND_FILL = 0;
const SOURCE_KIND_STROKE = 1;
const SOURCE_KIND_COMPOSITE = 3;

export type Rgba = [number, number, number, number];
/** `[native_source_index, native_draw_order]`. */
export type NativePaintId = [number, number];

/** The part of `wasm/svg_core.ts` used here; pass the module itself after `initSvgCore()`. */
export interface NativeSvgModule {
  readonly SVG_CORE_VERSION: string;
  readonly RESULT_SCHEMA_VERSION: number;
  svgCoreBuildIdentity(): string;
  analyzeSvg(
    svg: Uint8Array, targetWidthMm: number, toleranceMm: number, allowStrokes: boolean,
  ): NativeResult;
}

/**
 * `_load_native_module()`. In Python, an extension that is not installed selects the legacy parser. The site
 * always contains svg-core, so here every failure is an internal error and is passed on. Only an
 * "unsupported" result selects the legacy parser.
 */
export async function loadNativeModule(threads: number): Promise<NativeSvgModule> {
  // expat removes the metadata of SVG editors (see stripNonRenderingAuthoringElements).
  await Promise.all([svgCore.initSvgCore({ threads }), initElementTree()]);
  return svgCore;
}

// ---- metadata of SVG editors ----

const NON_RENDERING_AUTHORING_NAMESPACES: ReadonlySet<string> = new Set([
  "http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd",
  "http://www.inkscape.org/namespaces/inkscape",
  "http://ns.adobe.com/AdobeIllustrator/10.0/",
  "http://ns.adobe.com/Extensibility/1.0/",
  "http://ns.adobe.com/Variables/1.0/",
  "http://ns.adobe.com/SaveForWeb/1.0/",
  "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  "http://creativecommons.org/ns#",
  "http://purl.org/dc/elements/1.1/",
]);
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const XML_NS = "http://www.w3.org/XML/1998/namespace";

/** Whether a well-formed document has a document type. Only one is allowed, before the root element. */
function hasDocumentType(raw: Uint8Array): boolean {
  const wide = raw[0] === 0 || raw[1] === 0 || raw[0] === 0xfe || raw[0] === 0xff;
  const encoding = !wide ? "latin1" : raw[0] === 0xfe || raw[0] === 0 ? "utf-16be" : "utf-16le";
  const text = new TextDecoder(encoding).decode(raw);
  for (let position = text.indexOf("<"); position >= 0; position = text.indexOf("<", position)) {
    let end: string;
    if (text.startsWith("<?", position)) end = "?>";
    else if (text.startsWith("<!--", position)) end = "-->";
    else return text.startsWith("<!DOCTYPE", position);
    position = text.indexOf(end, position + end.length) + end.length;
  }
  return false;
}

/** `_parse_svg_without_dtd`: null for a damaged document and for one that declares a DTD or entities. */
function parseSvgWithoutDtd(raw: Uint8Array): Element | null {
  try {
    const root = fromstring(raw);
    return hasDocumentType(raw) ? null : root;
  } catch (error) {
    if (error instanceof ParseError) return null;
    throw error;
  }
}

const TEXT_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "\n": "&#10;", "\r": "&#13;", "\t": "&#9;",
};
/** `xml.sax.saxutils.escape` */
const xmlEscape = (text: string): string => text.replace(/[&<>]/g, (char) => TEXT_ESCAPES[char]!);
/** `xml.sax.saxutils.quoteattr` */
function xmlQuoteAttribute(value: string): string {
  const text = value.replace(/[&<>\n\r\t]/g, (char) => TEXT_ESCAPES[char]!);
  if (!text.includes('"')) return `"${text}"`;
  return text.includes("'") ? `"${text.replaceAll('"', "&quot;")}"` : `'${text}'`;
}

/**
 * `_serialize_svg_without_global_namespaces`: SVG is the default namespace, and the prefixes registered in
 * element_tree.ts are neither used nor changed.
 */
function serializeSvg(root: Element): string {
  const prefixes = new Map([[SVG_NS, ""], [XLINK_NS, "xlink"], [XML_NS, "xml"]]);
  const attributePrefixes = new Map<string, string>();
  const used = new Set<string>();
  const ensureNamespace = (namespace: string, isAttribute: boolean): string => {
    if (namespace === XML_NS) return "xml";
    const known = isAttribute && namespace === SVG_NS ? attributePrefixes : prefixes;
    if (!known.has(namespace)) known.set(namespace, `ns${prefixes.size + attributePrefixes.size}`);
    if (known === prefixes) used.add(namespace);
    return known.get(namespace)!;
  };
  const qualified = (name: string, isAttribute: boolean): string => {
    if (!name.startsWith("{")) return name;
    const end = name.indexOf("}");
    const prefix = ensureNamespace(name.slice(1, end), isAttribute);
    return prefix ? `${prefix}:${name.slice(end + 1)}` : name.slice(end + 1);
  };
  for (const element of root.iter()) {
    qualified(element.tag, false);
    for (const name of element.attrib.keys()) qualified(name, true);
  }

  const parts = ['<?xml version="1.0" encoding="utf-8"?>'];
  const open: { element: Element; tag: string; children: Iterator<Element> }[] = [];
  const start = (element: Element): void => {
    const tag = qualified(element.tag, false);
    let text = `<${tag}`;
    if (open.length === 0) {
      for (const namespace of used) {
        const prefix = prefixes.get(namespace)!;
        text += ` ${prefix ? `xmlns:${prefix}` : "xmlns"}=${xmlQuoteAttribute(namespace)}`;
      }
      for (const [namespace, prefix] of attributePrefixes) text += ` xmlns:${prefix}=${xmlQuoteAttribute(namespace)}`;
    }
    for (const [name, value] of element.attrib) text += ` ${qualified(name, true)}=${xmlQuoteAttribute(value)}`;
    if (element.length === 0 && !element.text) {
      parts.push(`${text}/>`, xmlEscape(element.tail ?? ""));
      return;
    }
    parts.push(`${text}>`, xmlEscape(element.text ?? ""));
    open.push({ element, tag, children: element[Symbol.iterator]() });
  };
  start(root);
  while (open.length > 0) {
    const { element, tag, children } = open.at(-1)!;
    const next = children.next();
    if (!next.done) {
      start(next.value);
      continue;
    }
    open.pop();
    parts.push(`</${tag}>`, xmlEscape(element.tail ?? ""));
  }
  return parts.join("");
}

/**
 * `_strip_non_rendering_authoring_elements`: a copy of the SVG without the elements that drawing programs add for
 * themselves (such as sodipodi:namedview), or null when there are none or the document cannot be read safely.
 * Attributes, unknown namespaces and the original file stay as they are. Requires `initElementTree()`.
 */
export function stripNonRenderingAuthoringElements(svg: Uint8Array): string | null {
  const root = parseSvgWithoutDtd(svg);
  if (root === null) return null;
  let removed = 0;
  const pending = [root];
  while (pending.length > 0) {
    const parent = pending.pop()!;
    for (const child of [...parent]) {
      const { tag } = child;
      if (tag.startsWith("{") && NON_RENDERING_AUTHORING_NAMESPACES.has(tag.slice(1, tag.indexOf("}")))) {
        parent.remove(child);
        removed += 1;
      } else pending.push(child);
    }
  }
  return removed === 0 ? null : serializeSvg(root);
}

// ---- the choice between the vector engine and the SVG rasterizer ----

// As for bytes in Python: \s is ASCII only. \w and \b are ASCII only in JavaScript too.
const RASTER_PAINT_TAG = /<(?:[\w.-]+:)?(?:linearGradient|radialGradient|pattern|filter|mask)\b/;
const RASTER_PAINT_HINT = new RegExp(
  `${RASTER_PAINT_TAG.source}|url[ \\t-\\r]*\\(`
  + "|(?<![\\w-])(?:filter|mix-blend-mode|isolation|stop-opacity)[ \\t-\\r]*[:=]",
  "i",
);
const RASTER_PAINT_REASONS: ReadonlySet<string> = new Set([
  "unsupported_paint_server", "unsupported_partial_alpha",
  "unsupported_filter", "unsupported_mask", "unsupported_blend_mode",
]);

/** The functions of `wasm/svg_core.ts` that `svgVectorRequiresRasterCompositing` uses. */
export interface PaintRecorder {
  recordPaintCommands(svg: Uint8Array): Pick<RecorderResult, "status" | "reasonCode">;
  recordPaintCommandsSvg(svg: string): Pick<RecorderResult, "status" | "reasonCode">;
}

/**
 * `svg_vector_requires_raster_compositing`: whether a file in vector mode has paint effects that the native
 * recorder cannot composite (gradients, patterns, filters, masks, blend modes), so that the SVG rasterizer must
 * draw it. Solid translucent colours stay in the vector engine. False for other files and modes and for a file
 * that cannot be read.
 *
 * Most files are decided by a text search. Only the others load svg-core: pass the `threads` of the task, because
 * a later load with another number starts a new instance.
 */
export async function svgVectorRequiresRasterCompositing(
  imagePath: unknown, modelingMode: unknown,
  { threads = 1, loadRecorder = async () => (await loadNativeModule(threads), svgCore) }: {
    threads?: number; loadRecorder?: () => Promise<PaintRecorder>;
  } = {},
): Promise<boolean> {
  if (modelingMode !== "vector" || typeof imagePath !== "string" || !/[^/]\.svg$/i.test(imagePath)) return false;
  let source: Uint8Array;
  try {
    source = await readFileBytes(imagePath);
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError) return false;
    throw error;
  }
  const isUtf16 = (source[0] === 0xff && source[1] === 0xfe) || (source[0] === 0xfe && source[1] === 0xff);
  const decoded = isUtf16
    ? new TextDecoder(source[0] === 0xff ? "utf-16le" : "utf-16be").decode(source.subarray(0, source.length & ~1))
    : null;
  const text = decoded ?? new TextDecoder("latin1").decode(source);
  if (!RASTER_PAINT_HINT.test(text)) return false;
  const hasEffectElement = RASTER_PAINT_TAG.test(text);

  const recorder = await loadRecorder();
  let recorded = recorder.recordPaintCommands(source);
  if (
    decoded !== null && recorded.status === "unsupported" && !RASTER_PAINT_REASONS.has(recorded.reasonCode)
    && !hasEffectElement
  ) {
    recorded = recorder.recordPaintCommandsSvg(decoded);
  }
  if (recorded.status === "unsupported" && recorded.reasonCode === "unsupported_namespace") {
    await initElementTree();
    const sanitized = stripNonRenderingAuthoringElements(source);
    if (sanitized !== null) recorded = recorder.recordPaintCommandsSvg(sanitized);
  }
  // Some effect elements (for example filter primitives) have a generic unsupported reason.
  return recorded.status === "unsupported" && (hasEffectElement || RASTER_PAINT_REASONS.has(recorded.reasonCode));
}

/** Request one whole-document execution of Lumina's legacy SVG path. */
export class NativeSvgFallback {
  readonly reasonCode: string;
  readonly nativeVersion: string;

  constructor(fields: { reasonCode: string; nativeVersion: string }) {
    this.reasonCode = fields.reasonCode;
    this.nativeVersion = fields.nativeVersion;
  }
}

/** One exact SVG paint contribution to a visible composite region. */
export interface NativeSvgPaintContributor {
  native_draw_order: number;
  native_source_index: number;
  source_kind: string;
  weight: number;
}

/** Return the stable source/draw identity for this paint operation. */
export function contributorPaintId(contributor: NativeSvgPaintContributor): NativePaintId {
  return [contributor.native_source_index, contributor.native_draw_order];
}

/**
 * One non-area SVG fragment excluded from polygon collections. A composite-only diagnostic has
 * no single paint owner and therefore uses `native_paint_id: null`.
 */
export interface NativeSvgUnprintableFragment {
  reason_code: string;
  rgba: Rgba;
  rgba_f64: Rgba;
  source_kind: string;
  native_draw_order: number;
  native_source_index: number;
  native_paint_id: NativePaintId | null;
  subpath_index: number;
}

interface NativePaintRecord extends Record<string, unknown> {
  color: [number, number, number];
  rgba: Rgba;
  rgba_f64: Rgba;
  source_kind: string;
  native_draw_order: number;
  native_paint_index: number;
  native_source_index: number;
  native_paint_id: NativePaintId | null;
  native_paint_contributors: NativeSvgPaintContributor[];
}

export interface NativeShapeRecord extends NativePaintRecord {
  poly: Geometry;
  geometry_normalized: true;
}

export interface NativeVisibleRecord extends NativePaintRecord {
  geometry: Geometry;
  draw_order: number;
  native_component_index: number;
  geometry_normalized: true;
}

export interface NativeSvgGeometryFields {
  shapeData: NativeShapeRecord[];
  clippedShapes: NativeVisibleRecord[];
  silhouette: Geometry;
  scaleFactor: number;
  bbox: Bounds;
  stageTimings: Record<string, unknown>;
  nativeVersion: string;
  nativeSchemaVersion: number;
  unprintableFragments?: NativeSvgUnprintableFragment[];
  imageVectorizerBounds?: Polygon | null;
  svgCoordinateDomain?: SvgCoordinateDomain | null;
}

/** Lumina-compatible parse/clip payload built from native arrays. */
export class NativeSvgGeometry {
  readonly geometryBackend = "native";
  shapeData: NativeShapeRecord[];
  clippedShapes: NativeVisibleRecord[];
  silhouette: Geometry;
  scaleFactor: number;
  bbox: Bounds;
  stageTimings: Record<string, unknown>;
  nativeVersion: string;
  nativeSchemaVersion: number;
  unprintableFragments: NativeSvgUnprintableFragment[];
  imageVectorizerBounds: Polygon | null;
  svgCoordinateDomain: SvgCoordinateDomain | null;

  constructor(fields: NativeSvgGeometryFields) {
    this.shapeData = fields.shapeData;
    this.clippedShapes = fields.clippedShapes;
    this.silhouette = fields.silhouette;
    this.scaleFactor = fields.scaleFactor;
    this.bbox = fields.bbox;
    this.stageTimings = fields.stageTimings;
    this.nativeVersion = fields.nativeVersion;
    this.nativeSchemaVersion = fields.nativeSchemaVersion;
    this.unprintableFragments = fields.unprintableFragments ?? [];
    this.imageVectorizerBounds = fields.imageVectorizerBounds ?? null;
    this.svgCoordinateDomain = fields.svgCoordinateDomain ?? null;
  }

  /** `__setstate__`: rebuild from deserialized fields and restore the explicit working grid. */
  static restore(fields: NativeSvgGeometryFields): NativeSvgGeometry {
    const restored = new NativeSvgGeometry(fields);
    const domain = restored.svgCoordinateDomain;
    if (domain instanceof SvgCoordinateDomain) {
      restored.shapeData = domain.restoreRecords(restored.shapeData, "poly");
      restored.clippedShapes = domain.restoreRecords(restored.clippedShapes);
      restored.silhouette = domain.restorePrecision(restored.silhouette);
    }
    return restored;
  }
}

/** Return the cache identity for the available native runtime. */
export function nativeRuntimeIdentity(native: NativeSvgModule | null): [string, string, number] {
  if (native === null) return ["legacy", "native_dependency_unavailable", 0];
  return ["native", native.SVG_CORE_VERSION, native.RESULT_SCHEMA_VERSION];
}

/** Identify the loaded native binary, independently of package version. */
export function nativeBuildIdentity(native: NativeSvgModule | null): string {
  return native === null ? "native_dependency_unavailable" : native.svgCoreBuildIdentity();
}

function internalError(detail: string, reasonCode: string): NativeSvgInternalError {
  return new NativeSvgInternalError(detail, reasonCode);
}

type NativeArray = BigInt64Array | BigUint64Array | Float64Array | Int32Array | Uint8Array;

/**
 * Validate one native ABI array. Arrays are flat here, so the (N, columns) shape becomes a check
 * of the length. Typed arrays are always contiguous, and results are private copies.
 */
function nativeArray<T extends NativeArray>(
  value: unknown, type: abstract new (...args: never[]) => T, columns: 1 | 2 | 4, reasonCode: string,
): T {
  if (!(value instanceof type) || value.length % columns !== 0) {
    throw internalError("The native SVG result returned an incompatible NumPy array.", reasonCode);
  }
  return value;
}

/** Convert 64-bit integers to numbers. This is much faster than converting each BigInt. */
function toNumbers(values: BigInt64Array | BigUint64Array): Float64Array {
  const words = new Uint32Array(values.buffer, values.byteOffset, values.length * 2);
  const signed = values instanceof BigInt64Array;
  const result = new Float64Array(values.length);
  for (let i = 0; i < result.length; i += 1) {
    const high = words[2 * i + 1]!;
    result[i] = (signed ? high | 0 : high) * 4294967296 + words[2 * i]!;
  }
  return result;
}

const MAX_EXACT = 2 ** 53;

function collectionGeometries(collection: NativeGeometryCollection, gridSize: number): MultiPolygon[] {
  const integers = nativeArray(collection.coordinates, BigInt64Array, 2, "invalid_coordinate_schema");
  const integerCoordinates = toNumbers(integers);
  const outOfRange = integerCoordinates.some((value, i) =>
    Math.abs(value) > MAX_EXACT
    // 2**53 + 1 rounds to 2**53, so check the exact value there.
    || (Math.abs(value) === MAX_EXACT && integers[i] !== BigInt(value)));
  if (outOfRange) {
    throw internalError(
      "Native SVG coordinates cannot be represented exactly by the working domain.",
      "inexact_coordinate_range",
    );
  }
  const coordinates = integerCoordinates.map((value) => value * gridSize);
  const [rings, polygons, geometries] = [
    collection.ringOffsets, collection.polygonOffsets, collection.geometryOffsets,
  ].map((value) => toNumbers(nativeArray(value, BigUint64Array, 1, "invalid_offset_schema"))) as
    [Float64Array, Float64Array, Float64Array];
  const endpoints = [coordinates.length / 2, Math.max(0, rings.length - 1), Math.max(0, polygons.length - 1)];
  [rings, polygons, geometries].forEach((offset, index) => {
    if (
      offset.length === 0
      || offset[0] !== 0
      || offset[offset.length - 1] !== endpoints[index]
      || offset.some((value, i) => i > 0 && value < offset[i - 1]!)
    ) {
      throw internalError("The native SVG result returned invalid ragged offsets.", "invalid_offset_schema");
    }
  });
  const ringCount = rings.length - 1;
  if (collection.geometryCount !== geometries.length - 1) {
    throw internalError("The native SVG result returned an inconsistent geometry count.", "invalid_offset_schema");
  }
  const holeParent = toNumbers(nativeArray(collection.holeParent, BigInt64Array, 1, "invalid_hole_schema"));
  if (holeParent.length !== ringCount) {
    throw internalError("The native SVG result returned invalid hole metadata.", "invalid_hole_schema");
  }
  for (let ring = 0; ring < ringCount; ring += 1) {
    const first = 2 * rings[ring]!;
    const last = 2 * (rings[ring + 1]! - 1);
    if (
      rings[ring + 1]! - rings[ring]! < 4
      || integerCoordinates[first] !== integerCoordinates[last]
      || integerCoordinates[first + 1] !== integerCoordinates[last + 1]
    ) {
      throw internalError("The native SVG result returned an invalid closed ring.", "invalid_ring_schema");
    }
  }
  if (holeParent.some((parent, ring) => parent < -1 || parent >= ring)) {
    throw internalError("The native SVG result returned invalid hole metadata.", "invalid_hole_schema");
  }
  for (let polygon = 0; polygon + 1 < polygons.length; polygon += 1) {
    const shell = polygons[polygon]!;
    const end = polygons[polygon + 1]!;
    let valid = shell < end;
    for (let ring = shell; ring < end; ring += 1) {
      if (holeParent[ring] !== (ring === shell ? -1 : shell)) valid = false;
    }
    if (!valid) {
      throw internalError("The native SVG result returned invalid component hierarchy.", "invalid_hole_schema");
    }
  }
  return multipolygonsFromRaggedArray(coordinates, [rings, polygons, geometries]);
}

interface CollectionPaintMetadata {
  rgba: Uint8Array;
  rgbaF64: Float64Array;
  drawIndices: Int32Array;
  sourceIndices: Int32Array;
  sourceKinds: Int32Array;
  contributorOffsets: Float64Array;
  contributorDrawIndices: Int32Array;
  contributorSourceIndices: Int32Array;
  contributorSourceKinds: Int32Array;
  contributorWeights: Float64Array;
}

/** False for NaN and infinity. */
const inUnitRange = (value: number): boolean => value >= 0 && value <= 1;

/** `np.array_equal(rgba, np.floor(rgba_f64 * 255.0 + 0.5).astype(np.uint8))` */
function colorsMatch(rgba: Uint8Array, rgbaF64: Float64Array): boolean {
  return rgba.every((value, i) => value === Math.floor(rgbaF64[i]! * 255.0 + 0.5));
}

/** Validate and return the native per-paint metadata arrays. */
function collectionPaintMetadata(
  collection: NativeGeometryCollection, options: { allowComposite: boolean },
): CollectionPaintMetadata {
  const { allowComposite } = options;
  const rgba = nativeArray(collection.rgba, Uint8Array, 4, "invalid_material_schema");
  const rgbaF64 = nativeArray(collection.rgbaF64, Float64Array, 4, "invalid_material_schema");
  const drawIndices = nativeArray(collection.drawIndices, Int32Array, 1, "invalid_draw_schema");
  const sourceIndices = nativeArray(collection.sourceIndices, Int32Array, 1, "invalid_draw_schema");
  const sourceKinds = nativeArray(collection.sourceKinds, Int32Array, 1, "invalid_source_schema");
  const contributorOffsets = toNumbers(
    nativeArray(collection.contributorOffsets, BigUint64Array, 1, "invalid_provenance_schema"));
  const contributorDrawIndices = nativeArray(
    collection.contributorDrawIndices, Int32Array, 1, "invalid_provenance_schema");
  const contributorSourceIndices = nativeArray(
    collection.contributorSourceIndices, Int32Array, 1, "invalid_provenance_schema");
  const contributorSourceKinds = nativeArray(
    collection.contributorSourceKinds, Int32Array, 1, "invalid_provenance_schema");
  const contributorWeights = nativeArray(
    collection.contributorWeights, Float64Array, 1, "invalid_provenance_schema");
  const geometryCount = collection.geometryCount;
  if (rgba.length !== geometryCount * 4 || rgbaF64.length !== geometryCount * 4 || !rgbaF64.every(inUnitRange)) {
    throw internalError("The native SVG result returned invalid material metadata.", "invalid_material_schema");
  }
  if (drawIndices.length !== geometryCount || sourceIndices.length !== geometryCount) {
    throw internalError("The native SVG result returned invalid draw-order metadata.", "invalid_draw_schema");
  }
  const isPaint = (kind: number): boolean => kind === SOURCE_KIND_FILL || kind === SOURCE_KIND_STROKE;
  if (
    sourceKinds.length !== geometryCount
    || !sourceKinds.every((kind) => isPaint(kind) || (allowComposite && kind === SOURCE_KIND_COMPOSITE))
  ) {
    throw internalError("The native SVG result returned invalid source metadata.", "invalid_source_schema");
  }
  if (!colorsMatch(rgba, rgbaF64)) {
    throw internalError("The native SVG result returned inconsistent color metadata.", "invalid_material_schema");
  }

  const contributorCount = contributorDrawIndices.length;
  if (
    contributorOffsets.length !== geometryCount + 1
    || contributorOffsets[0] !== 0
    || contributorOffsets[geometryCount] !== contributorCount
    || contributorOffsets.some((value, i) => i > 0 && value <= contributorOffsets[i - 1]!)
    || contributorSourceIndices.length !== contributorCount
    || contributorSourceKinds.length !== contributorCount
    || contributorWeights.length !== contributorCount
    || contributorDrawIndices.some((value) => value < 0)
    || contributorSourceIndices.some((value) => value < 0)
    || !contributorSourceKinds.every(isPaint)
    || !contributorWeights.every((value) => value > 0 && value <= 1)
  ) {
    throw internalError("The native SVG result returned invalid paint provenance.", "invalid_provenance_schema");
  }
  for (let index = 0; index < geometryCount; index += 1) {
    const start = contributorOffsets[index]!;
    const end = contributorOffsets[index + 1]!;
    const kind = sourceKinds[index]!;
    const drawIndex = drawIndices[index]!;
    const sourceIndex = sourceIndices[index]!;
    for (let i = start; i < end; i += 1) {
      if (i > start && contributorDrawIndices[i]! <= contributorDrawIndices[i - 1]!) {
        throw internalError("The native SVG result returned unordered paint provenance.", "invalid_provenance_schema");
      }
    }
    const identityIsValid = kind === SOURCE_KIND_COMPOSITE
      ? allowComposite && drawIndex === -1 && sourceIndex === -1 && end - start >= 2
      : end - start === 1
        && drawIndex === contributorDrawIndices[start]
        && sourceIndex === contributorSourceIndices[start]
        && kind === contributorSourceKinds[start];
    // NumPy's order of addition decides some cases at the limit. Both values are Python floats there.
    const weightSum = sum(contributorWeights.subarray(start, end));
    const weightTolerance = 1e-12 * Math.max(1, end - start);
    if (
      !identityIsValid
      || !isclose(weightSum, rgbaF64[4 * index + 3]!, { rtol: 0, atol: weightTolerance })[0]
    ) {
      throw internalError("The native SVG result returned inconsistent paint provenance.", "invalid_provenance_schema");
    }
  }
  return {
    rgba, rgbaF64, drawIndices, sourceIndices, sourceKinds, contributorOffsets,
    contributorDrawIndices, contributorSourceIndices, contributorSourceKinds, contributorWeights,
  };
}

function rgbaAt(values: ArrayLike<number>, index: number): Rgba {
  return [values[4 * index]!, values[4 * index + 1]!, values[4 * index + 2]!, values[4 * index + 3]!];
}

function sourceKindName(kind: number): string {
  if (kind === SOURCE_KIND_COMPOSITE) return "composite";
  return kind === SOURCE_KIND_STROKE ? "stroke_only" : "fill";
}

/** Return one stable exact-paint identity record. */
function paintMetadataAt(metadata: CollectionPaintMetadata, index: number): NativePaintRecord {
  const rgba = rgbaAt(metadata.rgba, index);
  const paintIndex = metadata.drawIndices[index]!;
  const sourceIndex = metadata.sourceIndices[index]!;
  const kind = metadata.sourceKinds[index]!;
  const contributors: NativeSvgPaintContributor[] = [];
  for (let i = metadata.contributorOffsets[index]!; i < metadata.contributorOffsets[index + 1]!; i += 1) {
    contributors.push({
      native_draw_order: metadata.contributorDrawIndices[i]!,
      native_source_index: metadata.contributorSourceIndices[i]!,
      source_kind: metadata.contributorSourceKinds[i] === SOURCE_KIND_STROKE ? "stroke_only" : "fill",
      weight: metadata.contributorWeights[i]!,
    });
  }
  return {
    color: [rgba[0], rgba[1], rgba[2]],
    rgba,
    rgba_f64: rgbaAt(metadata.rgbaF64, index),
    source_kind: sourceKindName(kind),
    native_draw_order: paintIndex,
    native_paint_index: paintIndex,
    native_source_index: sourceIndex,
    native_paint_id: kind === SOURCE_KIND_COMPOSITE ? null : [sourceIndex, paintIndex],
    native_paint_contributors: contributors,
  };
}

/** `np.searchsorted(values, target)` for one value. */
function searchSorted(values: Int32Array, target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle]! < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Confirm visible contributions exactly reference raw SVG paints. */
function validateVisibleProvenance(raw: CollectionPaintMetadata, visible: CollectionPaintMetadata): void {
  if (visible.drawIndices.length === 0) return;
  if (
    raw.drawIndices.length === 0
    || raw.drawIndices.some((value, i) => i > 0 && value <= raw.drawIndices[i - 1]!)
  ) {
    throw internalError("The native SVG result returned inconsistent paint provenance.", "invalid_provenance_schema");
  }
  const positions = visible.contributorDrawIndices.map((value) => searchSorted(raw.drawIndices, value));
  if (positions.some((position) => position >= raw.drawIndices.length)) {
    throw internalError("The native SVG result referenced a missing source paint.", "invalid_provenance_schema");
  }
  if (positions.some((position, i) =>
    raw.drawIndices[position] !== visible.contributorDrawIndices[i]
    || raw.sourceIndices[position] !== visible.contributorSourceIndices[i]
    || raw.sourceKinds[position] !== visible.contributorSourceKinds[i])) {
    throw internalError("The native SVG result referenced a mismatched source paint.", "invalid_provenance_schema");
  }
  // The offsets increase strictly from 0 to the number of contributors, and all values are finite (see
  // `collectionPaintMetadata`). NumPy's order of addition decides some cases at the limit.
  const count = visible.drawIndices.length;
  const weightedRgb = Float64Array.from({ length: 3 * positions.length }, (_, i) =>
    raw.rgbaF64[4 * positions[Math.floor(i / 3)]! + (i % 3)]! * visible.contributorWeights[Math.floor(i / 3)]!);
  const reconstructed = addReduceat(weightedRgb, visible.contributorOffsets.slice(0, -1), 3);
  const expected = Float64Array.from({ length: 3 * count }, (_, i) =>
    visible.rgbaF64[4 * Math.floor(i / 3) + (i % 3)]! * visible.rgbaF64[4 * Math.floor(i / 3) + 3]!);
  const atol = Float64Array.from({ length: count }, (_, index) =>
    1e-12 * Math.max(1, visible.contributorOffsets[index + 1]! - visible.contributorOffsets[index]!));
  if (!isclose(reconstructed, expected, { rtol: 0, atol, columns: 3 }).every((value) => value === 1)) {
    throw internalError("The native SVG result returned inconsistent composite color.", "invalid_provenance_schema");
  }
}

const FRAGMENT_REASONS: ReadonlySet<string> = new Set([
  "empty_path",
  "point_only",
  "line_only",
  "area_collapse",
  "fill_rule_cancelled",
  "clipped_out",
  "stroke_collapse",
]);

/** Validate and convert non-area fragment diagnostics. */
function unprintableFragments(collection: NativeUnprintableFragments): NativeSvgUnprintableFragment[] {
  const reason = "invalid_fragment_schema";
  const { count, reasonCodes } = collection;
  if (count < 0) {
    throw internalError("The native SVG result returned an invalid fragment count.", reason);
  }
  const reasonIds = nativeArray(collection.reasonIds, Int32Array, 1, reason);
  const rgba = nativeArray(collection.rgba, Uint8Array, 4, reason);
  const rgbaF64 = nativeArray(collection.rgbaF64, Float64Array, 4, reason);
  const drawIndices = nativeArray(collection.drawIndices, Int32Array, 1, reason);
  const sourceIndices = nativeArray(collection.sourceIndices, Int32Array, 1, reason);
  const sourceKinds = nativeArray(collection.sourceKinds, Int32Array, 1, reason);
  const subpathIndices = nativeArray(collection.subpathIndices, Int32Array, 1, reason);
  if (
    reasonCodes.length !== count
    || reasonIds.length !== count
    || rgba.length !== count * 4
    || rgbaF64.length !== count * 4
    || !rgbaF64.every(inUnitRange)
    || drawIndices.length !== count
    || sourceIndices.length !== count
    || sourceKinds.length !== count
    || subpathIndices.length !== count
    || !sourceKinds.every((kind) =>
      kind === SOURCE_KIND_FILL || kind === SOURCE_KIND_STROKE || kind === SOURCE_KIND_COMPOSITE)
  ) {
    throw internalError("The native SVG result returned invalid fragment metadata.", reason);
  }
  if (!reasonCodes.every((code) => FRAGMENT_REASONS.has(code))) {
    throw internalError("The native SVG result returned an unknown fragment reason.", reason);
  }
  if (!colorsMatch(rgba, rgbaF64)) {
    throw internalError("The native SVG result returned inconsistent fragment colors.", reason);
  }
  return reasonCodes.map((reasonCode, index) => {
    const drawIndex = drawIndices[index]!;
    const sourceIndex = sourceIndices[index]!;
    const kind = sourceKinds[index]!;
    return {
      reason_code: reasonCode,
      rgba: rgbaAt(rgba, index),
      rgba_f64: rgbaAt(rgbaF64, index),
      source_kind: sourceKindName(kind),
      native_draw_order: drawIndex,
      native_source_index: sourceIndex,
      native_paint_id: kind === SOURCE_KIND_COMPOSITE ? null : [sourceIndex, drawIndex],
      subpath_index: subpathIndices[index]!,
    };
  });
}

function shapeRecords(metadata: CollectionPaintMetadata, geometries: readonly Geometry[]): NativeShapeRecord[] {
  const items: NativeShapeRecord[] = [];
  geometries.forEach((geometry, index) => {
    if (geometry.isEmpty) return;
    items.push({ ...paintMetadataAt(metadata, index), poly: geometry, geometry_normalized: true });
  });
  return items;
}

function visibleShapes(metadata: CollectionPaintMetadata, geometries: readonly Geometry[]): NativeVisibleRecord[] {
  const items: NativeVisibleRecord[] = [];
  geometries.forEach((geometry, index) => {
    if (geometry.isEmpty) return;
    const components: readonly Geometry[] =
      geometry.geomType === "MultiPolygon" ? (geometry as MultiPolygon).geoms : [geometry];
    const paint = paintMetadataAt(metadata, index);
    components.forEach((component, componentIndex) => {
      if (component.isEmpty) return;
      items.push({
        ...paint,
        geometry: component,
        draw_order: items.length,
        native_component_index: componentIndex,
        geometry_normalized: true,
      });
    });
  });
  return items;
}

function translateOnGrid(geometry: Geometry, dxWork: number, dyWork: number, gridSize: number): Geometry {
  if (dxWork === 0 && dyWork === 0) return geometry;
  return setPrecision(translate(geometry, -dxWork, -dyWork), gridSize, "pointwise");
}

interface VisibleGeometry {
  shapeData: NativeShapeRecord[];
  clippedShapes: NativeVisibleRecord[];
  silhouette: Geometry;
  domain: SvgCoordinateDomain;
  /** The number of visible paints that are left. */
  paintCount: number;
}

/**
 * `_filter_near_transparent_native_geometry`: drops regions with an effective opacity below 0.01, and rebuilds the
 * silhouette and the canvas bounds. Nothing changes for a file without such regions.
 */
function filterNearTransparent(
  { shapeData, clippedShapes, silhouette, domain, paintCount }: VisibleGeometry,
  targetWidthMm: number, visibleRgba: Float64Array,
): VisibleGeometry {
  let keptPaintCount = 0;
  for (let i = 3; i < visibleRgba.length; i += 4) if (visibleRgba[i]! >= VISIBLE_OPACITY_THRESHOLD) keptPaintCount += 1;
  if (keptPaintCount === visibleRgba.length / 4) return { shapeData, clippedShapes, silhouette, domain, paintCount };

  let keptClipped = clippedShapes
    .filter((item) => item.rgba_f64[3] >= VISIBLE_OPACITY_THRESHOLD)
    .map((item, index) => ({ ...item, draw_order: index }));
  if (keptClipped.length === 0) invalidResult("empty_geometry");
  const referenced = new Set(
    keptClipped.flatMap((item) => item.native_paint_contributors.map((contributor) => contributor.native_draw_order)));
  let keptRaw = shapeData.filter((item) =>
    item.rgba_f64[3] >= VISIBLE_OPACITY_THRESHOLD || referenced.has(item.native_draw_order));
  if (keptRaw.length === 0) invalidResult("empty_geometry");

  const { gridSize } = domain;
  let rebuilt = setPrecision(
    areaGeometry(unionAll(keptClipped.map((item) => item.geometry), gridSize)), gridSize, "pointwise") as Geometry;
  if (rebuilt.isEmpty) invalidResult("empty_geometry");

  const factor = domain.sourceUnitsPerUnit;
  let [x0, y0, x1, y1] = rebuilt.bounds.map((value) => value * factor) as [number, number, number, number];
  const bounds = domain.sourceViewportBounds;
  const viewport = bounds !== null && bounds.length === 4 && bounds.every(Number.isFinite) && bounds[2] > 0 && bounds[3] > 0
    ? bounds : null;
  if (viewport !== null) {
    const [vx, vy, vw, vh] = viewport;
    [x0, y0, x1, y1] = [Math.min(x0, vx), Math.min(y0, vy), Math.max(x1, vx + vw), Math.max(y1, vy + vh)];
  }
  const width = x1 - x0;
  const height = y1 - y0;
  if (!(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) invalidResult("empty_geometry");

  const [sourceX, sourceY, sourceWidth, sourceHeight] = domain.sourceBbox;
  const tolerance = 1e-9 * Math.max(1, sourceWidth, sourceHeight);
  if ([x0, y0, width - sourceWidth, height - sourceHeight].every((change) => Math.abs(change) <= tolerance)) {
    return { shapeData: keptRaw, clippedShapes: keptClipped, silhouette: rebuilt, domain, paintCount: keptPaintCount };
  }

  const dxWork = rint(x0 / factor / gridSize) * gridSize;
  const dyWork = rint(y0 / factor / gridSize) * gridSize;
  const move = (geometry: Geometry): Geometry => translateOnGrid(geometry, dxWork, dyWork, gridSize);
  if (dxWork !== 0 || dyWork !== 0) {
    keptRaw = keptRaw.map((item) => ({ ...item, poly: move(item.poly) }));
    keptClipped = keptClipped.map((item) => ({ ...item, geometry: move(item.geometry) }));
    rebuilt = move(rebuilt);
  }
  const dxSource = dxWork * factor;
  const dySource = dyWork * factor;
  return {
    shapeData: keptRaw,
    clippedShapes: keptClipped,
    silhouette: rebuilt,
    domain: new SvgCoordinateDomain({
      sourceGridSize: domain.sourceGridSize,
      sourceMmPerUnit: targetWidthMm / width,
      sourceBbox: [sourceX + dxSource, sourceY + dySource, width, height],
      sourceViewportBounds: viewport === null
        ? null : [viewport[0] - dxSource, viewport[1] - dySource, viewport[2], viewport[3]],
    }),
    paintCount: keptPaintCount,
  };
}

function invalidResult(reasonCode: string): never {
  if (reasonCode === "empty_geometry") {
    // Preserve VectorProcessor's established public error contract even when the native
    // fill-only policy removes every recorded stroke.
    throw new ValueError("No valid shapes found in SVG");
  }
  if (reasonCode === "invalid_svg") throw new ValueError("Invalid SVG document.");
  if (reasonCode === "invalid_physical_parameters" || reasonCode === "numeric_range_error") {
    const detail = reasonCode === "numeric_range_error"
      ? "Native SVG geometry exceeds the supported numeric range."
      : "Native SVG physical parameters must be positive and finite.";
    throw new NativeSvgInvalidError(detail, reasonCode);
  }
  throw internalError(`The native SVG engine failed (${reasonCode || "unknown_error"}).`, reasonCode || "unknown_error");
}

export interface AnalyzeNativeSvgOptions {
  /** The loaded svg-core module, or null when it is unavailable. */
  native: NativeSvgModule | null;
  /**
   * Preserve Lumina's existing stroke policy. If false, stroke paint operations are ignored just as
   * in the legacy fill-only path; if true, unsupported stroke semantics fail closed.
   */
  expandStrokeToFill?: boolean;
  /** A limit for the coordinates of all geometry together. Cloisonné wires use it. */
  maxCoordinates?: number | null;
}

/**
 * Analyze one SVG with the native engine or request whole-file fallback.
 *
 * `svg` holds the file contents. Upstream passes a path, and a file that cannot be read gives
 * `invalid_svg`; callers must report a missing file with the same `ValueError("Invalid SVG document.")`.
 *
 * Returns geometry on success, or a whole-document fallback request only for explicitly unsupported
 * semantics or when svg-core is unavailable. Invalid documents (`ValueError`), numeric limits
 * (`NativeSvgInvalidError`) and ABI, schema or processing failures (`NativeSvgInternalError`) throw
 * and must never select the legacy parser. Requires `initGeos()` and `initElementTree()`
 * (`loadNativeModule()` does the latter).
 */
export function analyzeNativeSvg(
  svg: Uint8Array, targetWidthMm: number, toleranceMm: number, options: AnalyzeNativeSvgOptions,
): NativeSvgGeometry | NativeSvgFallback {
  const { native, expandStrokeToFill = false, maxCoordinates = null } = options;
  if (native === null) {
    return new NativeSvgFallback({
      reasonCode: "native_dependency_unavailable",
      nativeVersion: "unavailable",
    });
  }
  const nativeVersion = native.SVG_CORE_VERSION;
  const callStarted = performance.now();
  let result = native.analyzeSvg(svg, targetWidthMm, toleranceMm, expandStrokeToFill);
  if (result.status === "unsupported" && result.reasonCode === "unsupported_namespace") {
    const sanitized = stripNonRenderingAuthoringElements(svg);
    if (sanitized !== null) {
      const retried = native.analyzeSvg(
        new TextEncoder().encode(sanitized), targetWidthMm, toleranceMm, expandStrokeToFill);
      if (
        retried.status === "supported"
        || (retried.status === "unsupported" && !["", "unsupported_namespace"].includes(retried.reasonCode))
      ) result = retried;
    }
  }
  const nativeCallSeconds = (performance.now() - callStarted) / 1000;

  if (result.status === "unsupported") {
    return new NativeSvgFallback({
      reasonCode: result.reasonCode || "unsupported_svg_semantics",
      nativeVersion,
    });
  }
  if (result.status !== "supported") invalidResult(result.reasonCode || "unknown_error");
  if (result.schemaVersion !== NATIVE_RESULT_SCHEMA_VERSION) {
    throw internalError("The native SVG result schema is incompatible with Lumina.", "native_schema_mismatch");
  }

  const adapterStarted = performance.now();
  const { gridToSourceUnit, scaleFactor, bbox } = result;
  if (
    !Number.isFinite(gridToSourceUnit)
    || gridToSourceUnit <= 0
    || !Number.isFinite(scaleFactor)
    || scaleFactor <= 0
    || bbox.length !== 4
    || !bbox.every(Number.isFinite)
    || bbox[2]! <= 0
    || bbox[3]! <= 0
  ) {
    throw internalError("The native SVG result returned an invalid coordinate domain.", "invalid_coordinate_domain");
  }
  const viewport = result.viewportBounds;
  let domain = new SvgCoordinateDomain({
    sourceGridSize: gridToSourceUnit,
    sourceMmPerUnit: scaleFactor,
    sourceBbox: bbox as unknown as Bounds,
    sourceViewportBounds:
      viewport.length === 4 && viewport.every(Number.isFinite) ? viewport as unknown as Bounds : null,
  });
  if (maxCoordinates !== null) {
    const values = result.raw.coordinates.length + result.visible.coordinates.length + result.silhouette.coordinates.length;
    if (values / 2 > maxCoordinates) {
      throw new CloisonneBudgetError("Simplify the clipped SVG boundaries before generating wire.");
    }
  }
  const [rawGeometries, visibleGeometries, silhouetteGeometries] =
    [result.raw, result.visible, result.silhouette]
      .map((collection) => collectionGeometries(collection, domain.gridSize))
      .map((geometries) => setPrecision(geometries, domain.gridSize, "pointwise") as Geometry[]) as
      [Geometry[], Geometry[], Geometry[]];
  if (result.inputPaintCount < 0 || result.inputPaintCount < result.raw.geometryCount) {
    throw internalError("The native SVG result returned an invalid paint count.", "invalid_fragment_schema");
  }
  const fragments = unprintableFragments(result.unprintableFragments);
  const reasonCounts: Record<string, number> = {};
  for (const fragment of fragments) {
    reasonCounts[fragment.reason_code] = (reasonCounts[fragment.reason_code] ?? 0) + 1;
  }
  if (
    result.raw.geometryCount === 0
    && result.visible.geometryCount === 0
    && result.silhouette.geometryCount === 0
  ) {
    // The native parser successfully classified the document, but Lumina's product pipeline still
    // has no area-bearing shape to analyze.
    invalidResult("empty_geometry");
  }
  let silhouette = silhouetteGeometries[0];
  if (silhouetteGeometries.length !== 1 || silhouette === undefined || silhouette.isEmpty) {
    throw internalError("The native SVG result returned an invalid silhouette.", "invalid_silhouette_schema");
  }
  const rawMetadata = collectionPaintMetadata(result.raw, { allowComposite: false });
  const visibleMetadata = collectionPaintMetadata(result.visible, { allowComposite: true });
  validateVisibleProvenance(rawMetadata, visibleMetadata);
  let shapeData = shapeRecords(rawMetadata, rawGeometries);
  let clippedShapes = visibleShapes(visibleMetadata, visibleGeometries);
  if (shapeData.length === 0 || clippedShapes.length === 0) invalidResult("empty_geometry");
  let paintCount = result.visible.geometryCount;
  ({ shapeData, clippedShapes, silhouette, domain, paintCount } = filterNearTransparent(
    { shapeData, clippedShapes, silhouette, domain, paintCount }, targetWidthMm, visibleMetadata.rgbaF64));
  const adapterSeconds = (performance.now() - adapterStarted) / 1000;

  let imageVectorizerBounds: Polygon | null = null;
  if (result.imageVectorizerOrigin) {
    const imageBounds = domain.sourceViewportBounds ?? viewport;
    const [x, y, width, height] = imageBounds as [number, number, number, number];
    if (imageBounds.every(Number.isFinite) && width > 0 && height > 0) {
      const factor = domain.sourceUnitsPerUnit;
      imageVectorizerBounds = box(x / factor, y / factor, (x + width) / factor, (y + height) / factor);
    }
  }

  return new NativeSvgGeometry({
    shapeData,
    clippedShapes,
    silhouette,
    scaleFactor: domain.mmPerUnit,
    bbox: domain.bbox,
    svgCoordinateDomain: domain,
    stageTimings: {
      native_svg_s: nativeCallSeconds,
      native_recorder_s: result.recorderSeconds,
      native_kernel_s: result.kernelSeconds,
      native_bounds_s: result.boundsSeconds,
      native_replay_s: result.replaySeconds,
      native_replay_worker_count: result.replayWorkerCount,
      native_topology_s: result.topologySeconds,
      native_normalize_raw_s: result.normalizationRawSeconds,
      native_composite_s: result.compositeSeconds,
      native_normalize_visible_s: result.normalizationVisibleSeconds,
      native_export_s: result.exportSeconds,
      native_result_conversion_s: result.resultConversionSeconds + adapterSeconds,
      native_binding_conversion_s: result.resultConversionSeconds,
      native_adapter_s: adapterSeconds,
      geometry_backend: "native",
      native_version: nativeVersion,
      native_schema_version: result.schemaVersion,
      native_build_identity: nativeBuildIdentity(native),
      native_extension_path: "/wasm/svg-core/svg-core.wasm",
      svg_coordinate_contract_version: domain.version,
      svg_work_grid_size: domain.gridSize,
      svg_source_grid_size: domain.sourceGridSize,
      svg_mm_per_work_unit: domain.mmPerUnit,
      // wasm/geos.ts follows this Shapely version.
      shapely_version: "2.2.0",
      geos_version: geosVersionString(),
      native_fallback_reason: "",
      native_input_paint_count: result.inputPaintCount,
      native_raw_paint_count: shapeData.length,
      native_output_paint_count: paintCount,
      native_component_count: clippedShapes.length,
      native_hole_count: result.visible.holeCount,
      native_unprintable_fragment_count: fragments.length,
      native_unprintable_reasons: reasonCounts,
    },
    nativeVersion,
    nativeSchemaVersion: result.schemaVersion,
    unprintableFragments: fragments,
    imageVectorizerBounds,
  });
}
