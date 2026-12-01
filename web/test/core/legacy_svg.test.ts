// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The legacy SVG parser against upstream ec3df716 (core/vector_engine.py) with svgelements 1.9.6, Shapely 2.2.0 /
 * GEOS 3.14.1, NumPy 2.5.5 (Accelerate) and OpenCV 5.1.0.95 on macOS arm64 (tools/oracle/gen_legacysvg.py).
 *
 * These rules and legacy_svg_compare.ts, which applies them, were committed before the reference data, before
 * the port was written and before any result of the port existed. A failure is reported as a failure. It is
 * never a reason to change the rules, the reference data or the list of cases.
 *
 * Steps. Every step gets the saved REFERENCE input of that step, never a result of the port:
 *   1. transform strings, 3x3 products and inverses, lengths, colors, opacity and CSS values
 *   2. the filtered SVG bytes, the percentages of use and nested svg elements, and the surface filter
 *   3. the points of flattened curves and arcs, and polygons from points
 *   4. evenodd and nonzero combinations, strokes
 *   5. gradient definitions; the image, the color indexes, the contours and the shapes of a gradient
 *   6. use, symbol, nested svg and viewBox contexts of every element; clip paths and their application
 *   7. raw shapes -> normalized shapes -> final shapes
 *   8. _clip_occlusion with the silhouette, _postprocess_clipped_shapes and _split_disconnected_shapes
 * Then the complete flow: SVG bytes -> `_parse_svg`, and SVG bytes -> clipped and split shapes, without any
 * saved input. Random documents are a separate group of complete flows. An earlier difference (for example the
 * last bits of a GEOS buffer) can change a later stage of a complete flow. Such failures are reported too;
 * the steps with saved inputs show where they come from. Steps that need OpenCV run only with the real
 * WebAssembly module; without it they are skipped and reported as not verified. Their other parts use the
 * saved contours.
 *
 * E (exact):
 * - success or error, and the type and text of an error. A JavaScript error (TypeError, RangeError,
 *   WebAssembly.RuntimeError and so on) is always a failure, also where upstream has an error;
 * - the path: direct parser or full parser, and whether the document source was filtered;
 * - warnings (text and order), and the event and level of each log record of level WARNING or higher;
 * - the number and the order of shapes, their colors, the names and the order of their fields, and all field
 *   values except coordinates and numbers that depend on math functions: source_kind, same_color_stroke,
 *   same_color_stroke_double_buffer, geometry_normalized, draw_order, stroke_width_svg;
 * - the filtered bytes, gradient definitions, images, color indexes, contours, clip rules and references;
 * - numbers made only with + - * / sqrt, and the 3x3 products and inverses, whose order and fused operations
 *   were measured in the reference (see legacy_matrix.ts): every bit, except that both zeros are equal and NaN
 *   equals NaN;
 * - scale and bbox, when they come from the viewport and the document has no `rotate` or `skew`;
 * - whether each element has a geometry, its type, the number and order of its parts, the number of holes of
 *   each part, emptiness and validity. Also ownership: each reference part has a point inside it that belongs to
 *   the shape with the same index and to no other shape, and points of a grid that are more than
 *   max_hausdorff from a boundary belong to the same shape.
 *
 * float64_math_functions of tests/fixtures/tolerances.json (1e-12, absolute or relative): other values of
 * scale, bbox and stroke_width_svg (GEOS buffers and transforms use sin, cos and atan2), the points of arcs,
 * and matrices with rotate or skew.
 *
 * N: geometry_defaults, in mm (coordinates times the reference scale). Each part is compared with the part at the
 * same position: nothing is summed, sorted or matched by distance. Between the boundaries the distance is at most
 * 1e-4 mm, the areas differ by at most 1e-6 (relative) or 1e-6 mm2, and the symmetric difference is at most 1e-6
 * of the reference area. Where a step ends before the scale is known, width / 100 is used.
 * The number of results whose coordinates are identical is counted separately and does not decide anything.
 *
 * Both stroke settings and at least two widths are tested. Each case has a limit of 60 seconds here too.
 * Documents with text or tspan elements are never run. They are listed, counted and reported as not verified.
 * Damaged documents and deeply nested documents must give the error of upstream, and later calls must still work.
 */
import { test } from "vitest";

test.todo("the cases are added after the reference data");
