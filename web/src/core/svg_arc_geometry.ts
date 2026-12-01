// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/svg_arc_geometry.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Conditioned endpoint-arc parsing for the legacy SVG geometry consumers.
 *
 * Keep svgelements' lexer and document semantics, but avoid its acos(dot) loss of
 * small sweep angles and center-plus-radius cancellation for ill-conditioned arcs.
 */

import { AttributeError, PyTypeError, ValueError } from "../engine/errors.ts";
import {
  TAU, ULP_ONE, asin, atan, ceil, cos, floatDiv, floatMod, hypot, radians, sin, sqrt, tan,
} from "../lib/py_math.ts";
import {
  Arc, ClipPath, CubicBezier, Group, Image, type Num, Path, SVG, type SVGElement, Shape, Text, Use,
  type XmlEvent, div, max, mul, parseEvents, pyFloat, pyTypeName, registerClassNames, sub, toReal,
} from "../lib/svgelements/index.ts";

const MAX_CONDITIONED_ARC_SEGMENTS = 65536;

interface EndpointArc {
  rx: number;
  ry: number;
  rotation: number;
  largeArc: boolean;
  sweep: boolean;
}

/** Retain endpoint parameters until smooth commands have also been parsed. */
class EndpointArcPath extends Path {
  readonly endpointArcs = new Map<number, EndpointArc>();

  constructor(pathData: string, ignoreParseErrors: boolean) {
    super();
    try {
      this.parse(pathData);
    } catch (error) {
      // SVG.parse's default on_error='ignore' keeps a valid prefix.
      // Preserve that boundary while still conditioning its parsed arcs.
      if (!(error instanceof ValueError && ignoreParseErrors)) throw error;
    }
  }

  override arc(...args: Parameters<Path["arc"]>): void {
    const segmentIndex = this.size;
    super.arc(...args);
    const [rx, ry, rotation, largeArc, sweep] = args;
    this.endpointArcs.set(segmentIndex, {
      rx: Math.abs(pyFloat(rx)),
      ry: Math.abs(pyFloat(ry)),
      rotation: pyFloat(rotation),
      largeArc: largeArc ?? false,
      sweep: sweep ?? false,
    });
  }
}
registerClassNames({ _EndpointArcPath: EndpointArcPath });

/** The coordinates of an endpoint. Parsing an arc needs numbers, so they are never None or a Length. */
const endpoint = (point: { x: Num; y: Num } | null): [number, number] => [toReal(point!.x), toReal(point!.y)];

function conditionedArcCubics(segment: Arc, parameters: EndpointArc, tolerance: number): CubicBezier[] | null {
  let { rx, ry } = parameters;
  const { rotation, largeArc, sweep } = parameters;
  const [startX, startY] = endpoint(segment.start);
  const [endX, endY] = endpoint(segment.end);
  if (startX === endX && startY === endY || rx === 0 || ry === 0) {
    // SVG omits coincident-endpoint arcs; zero radii act as a straight line.
    // The existing degenerate Arc sampler already implements both cases.
    return null;
  }

  const angle = radians(floatMod(rotation, 360));
  const cosRotation = cos(angle);
  const sinRotation = sin(angle);
  const dx = (startX - endX) * 0.5;
  const dy = (startY - endY) * 0.5;
  let qx = floatDiv(cosRotation * dx + sinRotation * dy, rx);
  let qy = floatDiv(-sinRotation * dx + cosRotation * dy, ry);
  let halfChord = hypot(qx, qy);
  if (!Number.isFinite(halfChord) || halfChord === 0) {
    throw new ValueError("SVG arc radii exceed the supported floating-point precision");
  }
  if (halfChord > 1) {
    // SVG's mandatory radii correction, without rx² * ry² overflow.
    rx *= halfChord;
    ry *= halfChord;
    qx /= halfChord;
    qy /= halfChord;
    halfChord = 1;
  }

  const minorSweep = 2 * asin(halfChord);
  let arcSweep = largeArc ? TAU - minorSweep : minorSweep;
  if (!sweep) arcSweep = -arcSweep;
  const radius = max(rx, ry);
  // Bound the legacy angle/center conditioning at the requested source scale.
  // Well-conditioned arcs retain their original segment and sampling behavior.
  const conditioningError = radius * (Math.abs(arcSweep - segment.sweep) + 8 * ULP_ONE / halfChord);
  if (conditioningError <= tolerance) return null;

  const centerSign = largeArc === sweep ? -1 : 1;
  const centerDistance = sqrt(max(0, (1 - halfChord) * (1 + halfChord)));
  const cx = centerSign * centerDistance * (qy / halfChord);
  const cy = -centerSign * centerDistance * (qx / halfChord);
  const radialStartX = qx - cx;
  const radialStartY = qy - cy;
  const radialEndX = -qx - cx;
  const radialEndY = -qy - cy;

  // For a unit circular tangent cubic, with u=tan(piece_angle/4), the
  // squared radial error is u^6*v^2*(1-v^2)^2/(1+u^2)^2, v=2t-1.
  // Since v^2*(1-v^2)^2 <= 4/27, radial/Hausdorff error <= 2*u^6/27.
  // Rotation preserves it; the ellipse scales it by at most max(rx, ry).
  const base = floatDiv(tolerance, radius) * 13.5;
  // Python makes the power of a negative number complex.
  if (base < 0) throw new PyTypeError("must be real number, not complex");
  const angleLimit = 4 * atan(base ** (1 / 6));
  const limit = angleLimit < Math.PI / 2 ? angleLimit : Math.PI / 2;
  if (limit === 0) throw new ValueError("SVG arc cannot be represented at the requested precision");
  const pieceCount = Math.max(1, ceil(Math.abs(arcSweep) / limit));
  // Refuse an unbounded allocation explicitly instead of silently relaxing
  // the approximation budget or emitting a truncated arc.
  if (pieceCount > MAX_CONDITIONED_ARC_SEGMENTS) {
    throw new ValueError("SVG arc requires too many segments at the requested precision");
  }
  const pieceSweep = arcSweep / pieceCount;
  const tangentScale = 4 / 3 * tan(pieceSweep / 4);

  const ellipseVector = (x: number, y: number): [number, number] => [
    rx * x * cosRotation - ry * y * sinRotation,
    rx * x * sinRotation + ry * y * cosRotation,
  ];

  const cubics: CubicBezier[] = [];
  let pointStart: readonly [number, number] = [startX, startY];
  let radialX = radialStartX;
  let radialY = radialStartY;
  for (let index = 0; index < pieceCount; index += 1) {
    const theta = pieceSweep * (index + 1);
    const sinTheta = sin(theta);
    const sinHalf = sin(theta * 0.5);
    const cosMinusOne = -2 * (sinHalf * sinHalf);
    const offsetX = cosMinusOne * radialStartX - sinTheta * radialStartY;
    const offsetY = sinTheta * radialStartX + cosMinusOne * radialStartY;
    let nextX = radialStartX + offsetX;
    let nextY = radialStartY + offsetY;
    const offset = ellipseVector(offsetX, offsetY);
    let pointEnd: readonly [number, number] = [startX + offset[0], startY + offset[1]];
    if (index === pieceCount - 1) {
      pointEnd = [endX, endY];
      nextX = radialEndX;
      nextY = radialEndY;
    }
    const derivativeStart = ellipseVector(-radialY, radialX);
    const derivativeEnd = ellipseVector(-nextY, nextX);
    cubics.push(
      new CubicBezier(
        pointStart,
        [pointStart[0] + tangentScale * derivativeStart[0], pointStart[1] + tangentScale * derivativeStart[1]],
        [pointEnd[0] - tangentScale * derivativeEnd[0], pointEnd[1] - tangentScale * derivativeEnd[1]],
        pointEnd,
      ),
    );
    pointStart = pointEnd;
    radialX = nextX;
    radialY = nextY;
  }
  return cubics;
}

/** Cheap conservative preflight; original flags are read only by the lexer. */
function pathNeedsConditioning(path: Path, tolerance: number): boolean {
  for (const segment of path) {
    if (!(segment instanceof Arc)) continue;
    const [startX, startY] = endpoint(segment.start);
    const [endX, endY] = endpoint(segment.end);
    if (startX === endX && startY === endY) continue;
    const radius = max(segment.rx, segment.ry);
    const chord = hypot(startX - endX, startY - endY);
    if (radius === 0) {
      // Point.__eq__ also collapses distinct endpoints <1e-12 apart.
      // Re-read source radii before deciding whether this is degenerate.
      return true;
    }
    if (!Number.isFinite(radius)) return true;
    if (chord / radius < 0.01 && (segment.sweep === 0 || Math.abs(segment.sweep) === TAU)) {
      // acos(dot) may round a nonzero angle to either zero or a full
      // revolution. A lost large-arc flag is a topological error even
      // when the coordinate-scale conditioning estimate is small.
      return true;
    }
    // normalized half chord >= chord / (2 * maximum radius). This
    // overestimates the conditioning error, including eccentric ellipses.
    if (radius * 16 * ULP_ONE / max(chord / radius, ULP_ONE) > tolerance) return true;
  }
  return false;
}

/** Use the original path unless endpoint arcs need conditioned geometry. */
export function parseSvgPath(pathData: string, tolerance: number): Path {
  return conditionSvgPath(new Path(pathData), pathData, tolerance, false);
}

function conditionSvgPath(path: Path, pathData: string, tolerance: number, ignoreParseErrors: boolean): Path {
  if (!/a/i.test(pathData) || !pathNeedsConditioning(path, tolerance)) return path;
  const endpointPath = new EndpointArcPath(pathData, ignoreParseErrors);
  // Parsing must finish first: A followed by S/T must not reflect a generated
  // cubic's control point. Work backwards so the recorded indices stay valid.
  for (const [index, parameters] of [...endpointPath.endpointArcs].reverse()) {
    const cubics = conditionedArcCubics(endpointPath.at(index) as Arc, parameters, tolerance);
    if (cubics !== null) endpointPath.setSlice(index, index + 1, cubics);
  }
  return endpointPath;
}

export interface SvgDocumentOptions {
  /**
   * The number of Python frames on the stack where the original calls `parse_svg_document`, including the
   * caller. The default is for a script that calls `VectorProcessor._parse_svg`.
   */
  callerDepth?: number;
}

/** Preserve document/CSS/use semantics and condition arcs before reifying. */
export function parseSvgDocument(
  source: Uint8Array,
  tolerance: number,
  { callerDepth = 2 }: SvgDocumentOptions = {},
): SVG | null {
  return conditionDocument(SVG.parse(source, { reify: false, callerDepth: callerDepth + 1 }), tolerance);
}

/** {@link parseSvgDocument} for XML events that have already been read. */
export function parseSvgEvents(
  source: Iterable<XmlEvent>,
  tolerance: number,
  { callerDepth = 2 }: SvgDocumentOptions = {},
): SVG | null {
  return conditionDocument(parseEvents(source, { reify: false, callerDepth: callerDepth + 1 }), tolerance);
}

function conditionDocument(document: SVGElement | null, tolerance: number): SVG | null {
  if (document === null) return null;
  if (!(document instanceof SVG)) {
    throw new AttributeError(`'${pyTypeName(document)}' object has no attribute 'objects'`);
  }
  const pending: (SVGElement | null)[] = [document, ...document.objects.values()];
  const visited = new Set<SVGElement | null>();
  while (pending.length > 0) {
    const element = pending.pop()!;
    if (visited.has(element)) continue;
    visited.add(element);
    if (element instanceof Group || element instanceof Use || element instanceof ClipPath) {
      for (const child of element) pending.push(child);
    }
    if (!(element instanceof Shape || element instanceof Image || element instanceof Text)) continue;
    if (element instanceof Path) {
      const pathData = (element.values.get("d") ?? "") as string;
      if (/a/i.test(pathData)) {
        const matrix = element.transform;
        // Exact largest singular value of a 2D affine linear part.
        const scale = hypot(matrix.a + matrix.d, matrix.b - matrix.c) * 0.5 +
          hypot(matrix.a - matrix.d, matrix.b + matrix.c) * 0.5;
        const localTolerance = floatDiv(tolerance, max(scale, ULP_ONE));
        const path = conditionSvgPath(element, pathData, localTolerance, true);
        if (path !== element) element.setSlice(0, element.size, path.segments(false));
      }
    }
    element.reify();
  }
  return document;
}
