// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Viewports (nested svg elements, symbols and viewBox) and clip paths of the legacy SVG parser. */

import { LinAlgError, PyTypeError, ValueError } from "../../engine/errors.ts";
import { Element, deepcopy, subElement, tostring } from "../../lib/element_tree.ts";
import { formatGeneral, pyLower, pyStrip } from "../../lib/py_builtins.ts";
import { hypot } from "../../lib/py_math.ts";
import { floatRepr } from "../../lib/python_json.ts";
import { Length, type Num, Path, type SVG, type SVGElement, Shape, max, min, pyFloat } from "../../lib/svgelements/index.ts";
import { type Geometry, Polygon, affineTransform, box, makeValidIfNeeded, unionAll } from "../../wasm/geos.ts";
import { parseSvgDocument } from "../svg_arc_geometry.ts";
import {
  combineEvenodd, combineNonzero, extractPolygonal, polygonFromCoords, samplePath, subpathItems, subpathsOf,
} from "./legacy_geometry.ts";
import {
  type Matrix3, identity, inverse, multiply, parseSvgTransform, toShapely, transformRows,
} from "./legacy_matrix.ts";
import { isVectorHandledError } from "./legacy_normalize.ts";
import { attributesOf, cssToken, isDisplayNone, isHidden, localName, styleProperty, valueOf } from "./legacy_style.ts";
import { checkStack, finiteFloat, resolvedLength, splitNumbers, splitSpaces } from "./legacy_support.ts";
import type { Size } from "./legacy_filter.ts";

type ViewBox = readonly [minX: number, minY: number, width: number, height: number];
export interface ClipContext {
  id: string;
  /** The group that has the clip-path attribute. */
  target: SVGElement;
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const HREFS = ["href", "{http://www.w3.org/1999/xlink}href"];

/** The id in `url(#id)`, when the text has nothing else. */
const clipReference = (element: SVGElement): string | null =>
  /^url\(#([^)]+)\)$/.exec(pyStrip(valueOf(element, "clip-path") ?? ""))?.[1] ?? null;

const transformOf = (element: SVGElement): Matrix3 => parseSvgTransform(valueOf(element, "transform"));

/** `_view_box_values`. */
function viewBoxValues(raw: string | null | undefined): ViewBox | null {
  const values = splitNumbers(pyStrip(raw ?? "")).map((token) => finiteFloat(token, null));
  if (values.length !== 4 || values.includes(null)) return null;
  const viewBox = values as unknown as ViewBox;
  return viewBox[2] <= 0 || viewBox[3] <= 0 ? null : viewBox;
}

/** `_view_box_viewport_matrix`. */
export function viewBoxMatrix(
  viewBox: ViewBox | null, x: number, y: number, width: number, height: number, aspectRatio: string | null | undefined,
): Matrix3 | null {
  if (viewBox === null) return Float64Array.of(1, 0, x, 0, 1, y, 0, 0, 1);
  const [minX, minY, viewWidth, viewHeight] = viewBox;
  if (width <= 0 || height <= 0) return null;
  const tokens = splitSpaces((aspectRatio || "xMidYMid meet").replaceAll(",", " "))
    .filter((token) => pyLower(token) !== "defer");
  const alignment = pyLower(tokens[0] ?? "xMidYMid");
  const scaleX = width / viewWidth;
  const scaleY = height / viewHeight;
  if (alignment === "none") {
    return Float64Array.of(scaleX, 0, x - minX * scaleX, 0, scaleY, y - minY * scaleY, 0, 0, 1);
  }
  const scale = pyLower(tokens[1] ?? "meet") === "slice" ? max(scaleX, scaleY) : min(scaleX, scaleY);
  const factorX = alignment.startsWith("xmin") ? 0 : alignment.startsWith("xmax") ? 1 : 0.5;
  const factorY = alignment.endsWith("ymin") ? 0 : alignment.endsWith("ymax") ? 1 : 0.5;
  const offsetX = x + (width - viewWidth * scale) * factorX;
  const offsetY = y + (height - viewHeight * scale) * factorY;
  return Float64Array.of(scale, 0, offsetX - minX * scale, 0, scale, offsetY - minY * scale, 0, 0, 1);
}

/** The overflow of an element: the attribute, or the style when it has one. */
const overflowOf = (attribute: string | null | undefined, style: string | null | undefined): string =>
  styleProperty(style ?? null, "overflow") ?? cssToken(attribute ?? null);

const transformBox = (x: number, y: number, width: number, height: number, matrix: Matrix3): Geometry =>
  affineTransform(box(x, y, x + width, y + height), toShapely(matrix));

const intersect = (a: Geometry | null, b: Geometry): Geometry => (a === null ? b : a.intersection(b));

/** The intersection with a clip. Other parts than polygons are left out. */
export function clipGeometry(geometry: Geometry, clip: Geometry): Geometry | null {
  const clipped = geometry.intersection(clip);
  return clipped.isEmpty ? clipped : extractPolygonal(makeValidIfNeeded(clipped));
}

/** The geometry part of `_apply_element_geometry_correction`. */
export function correctGeometry(
  geometry: Geometry, correction: Matrix3 | undefined, viewport: Geometry | undefined,
): Geometry | null {
  const corrected = correction === undefined ? geometry : affineTransform(geometry, toShapely(correction));
  return viewport === undefined ? corrected : clipGeometry(corrected, viewport);
}

/** The last part of `_clip_path_base_geometry`. Null when the clip has no area: it then clips nothing. */
export const unionClips = (polygons: readonly Geometry[]): Geometry | null =>
  polygons.length === 0 ? new Polygon() : extractPolygonal(makeValidIfNeeded(unionAll(polygons)));

/** The smallest and largest coordinates of points [x, y], NaN when one is NaN, as `np.min` and `np.max`. */
export function pointBounds(points: readonly Float64Array[], stride: number): ViewBox {
  const bounds = [Infinity, Infinity, -Infinity, -Infinity] as [number, number, number, number];
  for (const list of points) {
    for (let k = 0; k < list.length; k += stride) {
      for (const axis of [0, 1] as const) {
        const value = list[k + axis]!;
        bounds[axis] = Math.min(bounds[axis], value);
        bounds[axis + 2] = Math.max(bounds[axis + 2]!, value);
      }
    }
  }
  return bounds;
}

const isRule = (rule: string): rule is "evenodd" | "nonzero" => rule === "evenodd" || rule === "nonzero";

/** `_clip_rule_from_definition`. */
function clipRuleOf(definition: Element): string {
  const rule = styleProperty(definition.get("style"), "clip-rule") ?? cssToken(definition.get("clip-rule", "nonzero"));
  return isRule(rule) ? rule : "nonzero";
}

/** `_clip_rule_from_element_values`. */
function elementClipRule(element: SVGElement, inherited: string): string {
  const attributes = attributesOf(element);
  const rule = cssToken(
    styleProperty(attributes.get("style") ?? null, "clip-rule") ?? attributes.get("clip-rule") ??
      valueOf(element, "clip-rule"),
  );
  return isRule(rule) ? rule : inherited;
}

/** `_referenced_document_ids`. */
function referencedIds(element: Element): string[] {
  const ids: string[] = [];
  for (const candidate of element.iter()) {
    for (const key of HREFS) {
      const reference = pyStrip(candidate.get(key) ?? "");
      if (reference.startsWith("#") && reference.length > 1) ids.push(reference.slice(1));
    }
  }
  return ids;
}

/** `_resolve_clip_fragment_percentages`. */
function resolveFragmentPercentages(fragment: Element, [width, height]: Size): void {
  const references = new Map<string, number>();
  for (const name of ["x", "x1", "x2", "cx", "rx", "width"]) references.set(name, width);
  for (const name of ["y", "y1", "y2", "cy", "ry", "height"]) references.set(name, height);
  references.set("r", hypot(width, height) / Math.sqrt(2));
  for (const candidate of fragment.iter()) {
    for (const [name, reference] of references) {
      const raw = pyStrip(candidate.get(name) ?? "");
      if (!raw.endsWith("%")) continue;
      const resolved = resolvedLength(raw, reference, null);
      if (resolved !== null) candidate.set(name, formatGeneral(resolved, 12));
    }
  }
}

/** `_iter_clip_target_shapes`. */
function* shapesIn(target: SVGElement): Generator<Shape> {
  if (target instanceof Shape) yield target;
  else if (isIterable(target)) for (const child of target) yield* shapesIn(child);
}

/** Only the list classes of svgelements can be iterated. The others raise TypeError, which upstream handles. */
const isIterable = (element: SVGElement): element is SVGElement & Iterable<SVGElement> => Symbol.iterator in element;

export interface ViewportOptions {
  /** Null when only the filtered bytes are known. */
  root: Element | null;
  /** The flattening tolerance. */
  tolerance: number;
  arcTolerance: number;
  /** The number of active Python functions in `_parse_svg`, including it. */
  depth: number;
}

/** The viewport and clip path contexts of all elements of one document. Maps use the identity of elements. */
export class ElementContexts {
  readonly groupClips = new Map<SVGElement, readonly ClipContext[]>();
  readonly corrections = new Map<SVGElement, Matrix3>();
  readonly viewportClips = new Map<SVGElement, Geometry>();
  readonly referenceViewports = new Map<SVGElement, Size>();
  readonly clipTransforms = new Map<SVGElement, Matrix3>();
  /** The viewport of the root, after the transform of the root. */
  readonly rootViewport: Geometry | null;
  readonly #rootClip: Geometry | null;
  readonly #rootSize: Size;
  readonly #svg: SVG;
  readonly #options: ViewportOptions;
  /** The first element with each id. */
  readonly #elements = new Map<string, Element>();
  /** The last clipPath with each id. */
  readonly #clipPaths = new Map<string, Element>();
  readonly #clipGeometries = new Map<string, Geometry | null>();
  readonly #targetBounds = new Map<SVGElement, ViewBox>();

  constructor(svg: SVG, options: ViewportOptions) {
    const { root, depth } = options;
    this.#svg = svg;
    this.#options = options;
    if (root !== null) this.#indexDocument(root, depth + 1);

    const viewBox = root && viewBoxValues(root.get("viewBox"));
    this.#rootSize = viewBox ? [viewBox[2], viewBox[3]] : [finiteFloat(svg.width, 100), finiteFloat(svg.height, 100)];
    const width = finiteFloat(svg.width, this.#rootSize[0]);
    const height = finiteFloat(svg.height, this.#rootSize[1]);
    const x = finiteFloat(svg.x, 0);
    const y = finiteFloat(svg.y, 0);
    if (width > 0 && height > 0) {
      const { a, b, c, d, e, f } = svg.transform;
      // A length that cannot be resolved raises the error of the addition to the first coordinate.
      const offset = (value: Num, first: number): number =>
        value instanceof Length ? pyFloat(value.add(first).sub(first)) : pyFloat(value);
      this.rootViewport = affineTransform(box(x, y, x + width, y + height), [
        a, c, b, d, offset(e, a * (x + width) + c * y), offset(f, b * (x + width) + d * y),
      ]);
    } else {
      this.rootViewport = null;
    }
    const overflow = overflowOf(
      valueOf(svg, "overflow") ?? attributesOf(svg).get("overflow"),
      root?.get("style"),
    );
    this.#rootClip = overflow === "visible" ? null : this.rootViewport;
    // Without an explicit overflow, only nested viewports are clipped to the root.
    this.#indexContainer(svg, [], null, overflow === "" ? null : this.#rootClip, [], this.#rootSize, depth + 1);
  }

  /** `_index_document_element`. `frames` includes the current call. */
  #indexDocument(element: Element, frames: number): void {
    checkStack(frames + 1);
    const id = pyStrip(element.get("id") ?? "");
    if (id !== "") {
      if (!this.#elements.has(id)) this.#elements.set(id, element);
      if (localName(element) === "clipPath") this.#clipPaths.set(id, element);
    }
    for (const child of [...element]) this.#indexDocument(child, frames + 1);
  }

  /** Whether Python has another reference to the element, which makes `deepcopy` use the stack. */
  readonly #isHeld = (element: Element): boolean => {
    const id = pyStrip(element.get("id") ?? "");
    return id !== "" && (this.#elements.get(id) === element || this.#clipPaths.get(id) === element);
  };

  // -------------------------------------------------------------- viewports

  /** `_use_viewport_context` with `_symbol_use_viewport_matrix`: a use element that refers to a symbol. */
  #useContext(container: SVGElement, [parentWidth, parentHeight]: Size, frames: number) {
    checkStack(frames + 2);
    if (valueOf(container, "tag") !== "use") return null;
    const attributes = attributesOf(container);
    const href = pyStrip(attributes.get("href") || attributes.get(HREFS[1]!) || valueOf(container, "href") || "");
    if (!href.startsWith("#")) return null;
    const symbol = this.#elements.get(href.slice(1));
    if (symbol === undefined) return null;
    checkStack(frames + 5);
    if (localName(symbol) !== "symbol") return null;
    const viewBox = viewBoxValues(symbol.get("viewBox"));
    if (viewBox === null) return null;

    const x = resolvedLength(attributes.get("x") ?? null, parentWidth, 0);
    const y = resolvedLength(attributes.get("y") ?? null, parentHeight, 0);
    const width = resolvedLength(attributes.get("width") ?? null, parentWidth, parentWidth);
    const height = resolvedLength(attributes.get("height") ?? null, parentHeight, parentHeight);
    if (width <= 0 || height <= 0) return null;
    const aspectRatio = pyStrip(symbol.get("preserveAspectRatio") || "xMidYMid meet");
    const viewportMatrix = viewBoxMatrix(viewBox, x, y, width, height, aspectRatio);
    if (viewportMatrix === null) return null;
    const clips = overflowOf(symbol.get("overflow"), symbol.get("style")) !== "visible";

    const current = transformOf(container);
    const position = identity();
    position[2] = resolvedLength(valueOf(container, "x"), parentWidth, 0);
    position[5] = resolvedLength(valueOf(container, "y"), parentHeight, 0);
    let target: Matrix3;
    let correction: Matrix3;
    try {
      target = multiply(current, inverse(position));
      correction = multiply(multiply(target, viewportMatrix), inverse(current));
    } catch (error) {
      if (error instanceof LinAlgError) return null;
      throw error;
    }
    if (clips) checkStack(frames + 7);
    return {
      correction,
      target,
      clip: clips ? transformBox(x, y, width, height, target) : null,
      childSize: [viewBox[2], viewBox[3]] as Size,
    };
  }

  /** `_nested_svg_viewport_context`. */
  #nestedContext(container: SVGElement, [parentWidth, parentHeight]: Size, frames: number) {
    checkStack(frames + 1);
    if (container === this.#svg || valueOf(container, "tag") !== "svg") return null;
    checkStack(frames + 4);
    const attributes = attributesOf(container);
    const viewBox = viewBoxValues(attributes.get("viewBox"));
    const x = resolvedLength(attributes.get("x") ?? null, parentWidth, 0);
    const y = resolvedLength(attributes.get("y") ?? null, parentHeight, 0);
    const width = resolvedLength(attributes.get("width") ?? null, parentWidth, parentWidth);
    const height = resolvedLength(attributes.get("height") ?? null, parentHeight, parentHeight);
    if (width <= 0 || height <= 0) return null;
    const matrix = viewBoxMatrix(viewBox, x, y, width, height, attributes.get("preserveAspectRatio"));
    if (matrix === null) return null;

    const parent = transformOf(container);
    const target = multiply(parent, matrix);
    let correction: Matrix3 | null = null;
    if (viewBox === null) {
      try {
        correction = multiply(multiply(parent, matrix), inverse(parent));
      } catch (error) {
        if (error instanceof LinAlgError) return null;
        throw error;
      }
    }
    const clips = overflowOf(attributes.get("overflow"), attributes.get("style")) !== "visible";
    if (clips) checkStack(frames + 7);
    const childSize: Size = viewBox === null ? [width, height] : [viewBox[2], viewBox[3]];
    return {
      target,
      clip: clips ? transformBox(x, y, width, height, parent) : null,
      offset: [
        resolvedLength(attributes.get("x") ?? null, childSize[0], 0),
        resolvedLength(attributes.get("y") ?? null, childSize[1], 0),
      ] as const,
      childSize,
      correction,
    };
  }

  /** `_geometry_correction_for_element`. Only the last offset is ever used. */
  #elementCorrection(
    element: SVGElement, correction: Matrix3 | null, offset: readonly [number, number] | undefined, frames: number,
  ): Matrix3 | null {
    checkStack(frames + 1);
    if (offset === undefined) return correction;
    if (!["rect", "image", "use", "svg"].includes(pyStrip(valueOf(element, "tag") ?? ""))) return correction;
    checkStack(frames + 4);
    const attributes = attributesOf(element);
    const current = transformOf(element);
    let inverted: Matrix3;
    try {
      inverted = inverse(current);
    } catch (error) {
      if (error instanceof LinAlgError) return correction;
      throw error;
    }
    const x = attributes.has("x") ? 0 : offset[0];
    const y = attributes.has("y") ? 0 : offset[1];
    if (x === 0 && y === 0) return correction;
    const local = identity();
    local[2] = -x;
    local[5] = -y;
    const moved = multiply(multiply(current, local), inverted);
    return correction === null ? moved : multiply(correction, moved);
  }

  /** `_index_group_clip_contexts`. `frames` includes the current call. */
  #indexContainer(
    container: SVGElement,
    inheritedClips: readonly ClipContext[],
    inheritedCorrection: Matrix3 | null,
    inheritedViewport: Geometry | null,
    inheritedOffsets: readonly (readonly [number, number])[],
    parentSize: Size,
    frames: number,
  ): void {
    checkStack(frames);
    if (container instanceof Shape) return;
    const reference = clipReference(container);
    const clips = reference === null ? inheritedClips : [...inheritedClips, { id: reference, target: container }];
    let correction = inheritedCorrection;
    let viewport = inheritedViewport;
    let offsets = inheritedOffsets;
    let childSize = parentSize;
    if (correction !== null) {
      checkStack(frames + 3);
      this.clipTransforms.set(container, multiply(correction, transformOf(container)));
    }

    /** Moves the viewport of the container to the output and adds it to the clips. */
    const addViewport = (own: Geometry | null, ownCorrection: Matrix3 | null): void => {
      if (own !== null) {
        checkStack(frames + 6);
        const moved = ownCorrection === null ? own : affineTransform(own, toShapely(ownCorrection));
        viewport = intersect(viewport, moved);
      }
      if (this.#rootClip !== null) {
        if (viewport !== null) checkStack(frames + 6);
        viewport = intersect(viewport, this.#rootClip);
      }
    };

    const use = this.#useContext(container, childSize, frames);
    if (use !== null) {
      childSize = use.childSize;
      this.clipTransforms.set(
        container,
        inheritedCorrection === null ? use.target : multiply(inheritedCorrection, use.target),
      );
      correction = correction === null ? use.correction : multiply(correction, use.correction);
      addViewport(use.clip, inheritedCorrection);
    }

    const nested = this.#nestedContext(container, childSize, frames);
    if (nested !== null) {
      childSize = nested.childSize;
      this.referenceViewports.set(container, childSize);
      this.clipTransforms.set(container, correction === null ? nested.target : multiply(correction, nested.target));
      addViewport(nested.clip, correction);
      if (nested.correction !== null) {
        correction = correction === null ? nested.correction : multiply(correction, nested.correction);
      }
      offsets = [...offsets, nested.offset];
    }
    offsets = offsetsForUseChildren(container, offsets, use !== null);

    if (!isIterable(container)) return;
    try {
      for (const child of container) {
        this.groupClips.set(child, clips);
        this.referenceViewports.set(child, childSize);
        const childCorrection = this.#elementCorrection(child, correction, offsets[offsets.length - 1], frames);
        if (childCorrection !== null) this.corrections.set(child, childCorrection);
        if (correction !== null) {
          checkStack(frames + 3);
          this.clipTransforms.set(child, multiply(correction, transformOf(child)));
        }
        if (viewport !== null) this.viewportClips.set(child, viewport);
        if (!(child instanceof Shape)) {
          this.#indexContainer(child, clips, correction, viewport, offsets, childSize, frames + 1);
        }
      }
    } catch (error) {
      if (!(error instanceof PyTypeError)) throw error;
    }
  }

  // -------------------------------------------------------------- clip paths

  /** The document that upstream makes from a clip path. `frames` is for `_clip_path_base_geometry`. */
  clipFragment(id: string, viewport: Size = this.#rootSize, frames = this.#options.depth + 3): Element {
    const definition = this.#clipPaths.get(id)!;
    const fragment = new Element(`{${SVG_NAMESPACE}}svg`);
    fragment.set("width", floatRepr(viewport[0]));
    fragment.set("height", floatRepr(viewport[1]));
    this.#appendDependencies(fragment, definition, frames + 1);
    for (const child of [...definition]) {
      fragment.append(deepcopy(child, { callerDepth: frames, isHeld: this.#isHeld }));
    }
    resolveFragmentPercentages(fragment, viewport);
    return fragment;
  }

  /** `_append_clip_reference_definitions`. */
  #appendDependencies(fragment: Element, definition: Element, frames: number): void {
    const dependencies: Element[] = [];
    const seen = new Set([pyStrip(definition.get("id") ?? "")]);
    const collect = (id: string, depth: number): void => {
      checkStack(depth);
      if (seen.has(id)) return;
      seen.add(id);
      const dependency = this.#elements.get(id);
      if (dependency === undefined) return;
      checkStack(depth + 1);
      for (const nested of referencedIds(dependency)) collect(nested, depth + 1);
      dependencies.push(dependency);
    };
    for (const id of referencedIds(definition)) collect(id, frames + 1);
    if (dependencies.length === 0) return;
    const definitions = subElement(fragment, `{${SVG_NAMESPACE}}defs`);
    for (const dependency of dependencies) {
      definitions.append(deepcopy(dependency, { callerDepth: frames, isHeld: this.#isHeld }));
    }
  }

  /** The polygons of the shapes in a clip path, in document order. */
  clipPolygons(id: string, viewport: Size = this.#rootSize, frames = this.#options.depth + 3): Geometry[] {
    const definition = this.#clipPaths.get(id)!;
    const { tolerance, arcTolerance } = this.#options;
    const fragment = this.clipFragment(id, viewport, frames);
    let svg: SVG | null;
    try {
      svg = parseSvgDocument(tostring(fragment, frames), arcTolerance, { callerDepth: frames });
    } catch (error) {
      if (isVectorHandledError(error)) throw new ValueError("Failed to resolve SVG clip path");
      throw error;
    }
    const polygons: Geometry[] = [];
    const inheritedRule = clipRuleOf(definition);
    // The root of the fragment is always a svg element.
    for (const element of svg!.elements()) {
      if (!(element instanceof Shape) || isHidden(element)) continue;
      let path: Path;
      try {
        path = element instanceof Path ? element : new Path(element);
      } catch (error) {
        if (isVectorHandledError(error)) continue;
        throw error;
      }
      const items = subpathItems(path, tolerance);
      if (items.length === 0) {
        const fallback = polygonFromCoords(samplePath(path, tolerance));
        if (fallback !== null) polygons.push(fallback);
        continue;
      }
      const combined = items.length === 1
        ? items[0]!.poly
        : elementClipRule(path, inheritedRule) === "evenodd"
        ? combineEvenodd(items.map((item) => item.poly))
        : combineNonzero(items);
      if (combined !== null && !combined.isEmpty) polygons.push(combined);
    }
    return polygons;
  }

  /** `_clip_target_local_bounds`: the bounding box in the coordinates of the target. */
  #boundsOf(target: SVGElement): ViewBox {
    const known = this.#targetBounds.get(target);
    if (known !== undefined) return known;
    const transform = this.clipTransforms.get(target) ?? transformOf(target);
    let inverted: Matrix3;
    try {
      inverted = inverse(transform);
    } catch (error) {
      if (error instanceof LinAlgError) throw new ValueError("Invalid transform for SVG clip target");
      throw error;
    }
    const points: Float64Array[] = [];
    for (const shape of shapesIn(target)) {
      if (isDisplayNone(shape)) continue;
      let path: Path;
      try {
        path = shape instanceof Path ? shape : new Path(shape);
      } catch (error) {
        if (isVectorHandledError(error)) continue;
        throw error;
      }
      const correction = this.corrections.get(shape);
      for (const subpath of subpathsOf(path)) {
        let coords;
        try {
          coords = samplePath(new Path(subpath), this.#options.tolerance);
        } catch (error) {
          if (isVectorHandledError(error)) continue;
          throw error;
        }
        if (coords.length === 0) continue;
        // np.asarray makes None NaN.
        const rows = Float64Array.from(
          coords.flatMap(([x, y]) => [pyFloat(x ?? NaN), pyFloat(y ?? NaN), 1]),
        );
        points.push(transformRows(inverted, correction === undefined ? rows : transformRows(correction, rows)));
      }
    }
    if (points.length === 0) throw new ValueError("Failed to resolve SVG clip target bounds");
    const bounds = pointBounds(points, 3);
    this.#targetBounds.set(target, bounds);
    return bounds;
  }

  /** `_apply_clip_reference`. `frames` includes the current call. */
  #applyReference(geometry: Geometry, id: string, target: SVGElement, frames: number): Geometry | null {
    const definition = this.#clipPaths.get(id);
    if (definition === undefined) return geometry;
    const viewport = this.referenceViewports.get(target) ?? this.#rootSize;
    const key = `${viewport[0]} ${viewport[1]} ${id}`;
    let clip = this.#clipGeometries.get(key);
    if (clip === undefined) {
      clip = unionClips(this.clipPolygons(id, viewport, frames + 1));
      this.#clipGeometries.set(key, clip);
    }
    if (clip === null) return geometry;
    if (clip.isEmpty) return clip;

    const targetTransform = this.clipTransforms.get(target) ?? transformOf(target);
    let transform = multiply(targetTransform, parseSvgTransform(definition.get("transform")));
    if (pyStrip(definition.get("clipPathUnits") || "userSpaceOnUse") === "objectBoundingBox") {
      const [minX, minY, maxX, maxY] = this.#boundsOf(target);
      transform = multiply(transform, Float64Array.of(maxX - minX, 0, minX, 0, maxY - minY, minY, 0, 0, 1));
    }
    return clipGeometry(geometry, affineTransform(clip, toShapely(transform)));
  }

  /** `_apply_element_geometry_correction`. */
  correct(geometry: Geometry | null, element: SVGElement): Geometry | null {
    if (geometry === null || geometry.isEmpty) return geometry;
    return correctGeometry(geometry, this.corrections.get(element), this.viewportClips.get(element));
  }

  /** `_apply_element_clip_path`: the clip paths of the groups, then the one of the element. */
  clip(geometry: Geometry | null, element: SVGElement): Geometry | null {
    let result = geometry;
    const frames = this.#options.depth + 2;
    for (const { id, target } of this.groupClips.get(element) ?? []) {
      if (result === null || result.isEmpty) return result;
      result = this.#applyReference(result, id, target, frames);
    }
    if (result === null || result.isEmpty) return result;
    const id = clipReference(element);
    return id === null ? result : this.#applyReference(result, id, element, frames);
  }
}

/** `_coordinate_offsets_for_use_children`. */
function offsetsForUseChildren(
  container: SVGElement, offsets: readonly (readonly [number, number])[], resolved: boolean,
): readonly (readonly [number, number])[] {
  const last = offsets[offsets.length - 1];
  if (last === undefined || valueOf(container, "tag") !== "use") return offsets;
  const attributes = attributesOf(container);
  if (!resolved && !attributes.has("x") && !attributes.has("y")) return offsets;
  return [
    ...offsets.slice(0, -1),
    [resolved || attributes.has("x") ? 0 : last[0], resolved || attributes.has("y") ? 0 : last[1]],
  ];
}
