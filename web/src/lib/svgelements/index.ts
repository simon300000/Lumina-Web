// SPDX-License-Identifier: AGPL-3.0-only
// Ported from svgelements 1.9.6 (MIT, see LICENSE.svgelements)
// https://github.com/meerk40t/svgelements

/** The parts of svgelements that Lumina uses. `reify()`, `segments()` and the others behave as in Python. */

export { Color } from "./color.ts";
export { Matrix, Point, Viewbox, pointsEqual } from "./geometry.ts";
export {
  Length, type Num, abs, add, div, eq, gt, le, lt, max, min, mul, neg, pyFloat, pyStr, sub, toReal,
} from "./length.ts";
export { Arc, Close, CubicBezier, Line, Move, PathSegment, QuadraticBezier } from "./segments.ts";
export {
  Circle, Ellipse, Path, Polygon, Polyline, Rect, SVGElement, Shape, SimpleLine, Subpath, type Values, pyTypeName,
  registerClassNames,
} from "./shapes.ts";
export {
  ClipPath, Desc, Group, Image, type ParseOptions, Pattern, SVG, Text, Title, Use, type XmlEvent, parseEvents,
} from "./svg.ts";
