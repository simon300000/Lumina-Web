// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Cases where WebAssembly is outside the comparison rules for the macOS arm64 wheel. The test
 * requires this list to be exact, and requires all of these cases to pass against the Linux
 * x86-64 wheel. So the two official wheels disagree in the same cases.
 */

/**
 * Cause: fused multiply-add. Clang combines a*b+c on arm64, and the macOS wheel contains 713 such
 * instructions. x86-64 wheels and WebAssembly do not use them. In a local macOS arm64 build of the
 * same source with -ffp-contract=off, all 47 cases pass against Linux x86-64.
 * - Most contain a half-circle arc whose radii are too small and are scaled up. PlutoVG computes its
 *   float32 sweep as either just below or just above 180 degrees, so ceil() gives 8 or 9 curves.
 * - A rotated document gets a bounding box that differs by one float32 rounding step (1.3e-7).
 * - The others are nearly singular or microscopic by design, or self-intersecting shapes where an
 *   extra collinear point appears.
 */
export const FMA_CASES: readonly string[] = [
  "analyze:svg-core fixtures:cancel-plus-narrow-nonzero-1e-06/strokes",
  "analyze:svg-core fixtures:cancel-plus-narrow-nonzero-1e-06/strokes/237.3",
  "analyze:svg-core fixtures:cancel-plus-narrow-nonzero-1e-06/fills",
  "analyze:svg-core fixtures:cancel-plus-narrow-nonzero-1e-06/fills/237.3",
  "analyze:generated:curves/viewbox/10.0",
  "analyze:generated:curves/viewbox/100.0",
  "analyze:generated:curves/viewbox/256.0",
  "analyze:generated:curves/viewbox/999.5",
  "analyze:generated:curves/viewbox/fine",
  "analyze:generated:curves/viewbox/coarse",
  "analyze:generated:curves/no-viewbox/10.0",
  "analyze:generated:curves/no-viewbox/100.0",
  "analyze:generated:curves/no-viewbox/256.0",
  "analyze:generated:curves/no-viewbox/999.5",
  "analyze:generated:curves/no-viewbox/fine",
  "analyze:generated:curves/no-viewbox/coarse",
  "analyze:generated:curves/size-mm/10.0",
  "analyze:generated:curves/size-mm/100.0",
  "analyze:generated:curves/size-mm/256.0",
  "analyze:generated:curves/size-mm/999.5",
  "analyze:generated:curves/size-mm/fine",
  "analyze:generated:curves/size-mm/coarse",
  "analyze:generated:curves/slice/10.0",
  "analyze:generated:curves/slice/100.0",
  "analyze:generated:curves/slice/256.0",
  "analyze:generated:curves/slice/999.5",
  "analyze:generated:curves/slice/fine",
  "analyze:generated:curves/slice/coarse",
  "analyze:generated:transform/rotate(17.7)",
  "analyze:generated:transform/skewX(21) scale(.8,1.3)",
  "analyze:generated:transform/matrix(.7 .3 -.4 .9 11 -3)",
  "analyze:generated:transform/scale(-1 1) translate(-100 0)",
  "analyze:generated:transform/scale(1e-3) translate(20000 30000)",
  "analyze:generated:transform/scale(1e3) translate(.01 .01)",
  "analyze:generated:random/19",
  "analyze:generated:parameters/1e-09/0.02",
  "analyze:generated:parameters/1e-300/0.02",
  "analyze:generated:parameters/100/1000000.0",
  "analyze:test_paint_semantics.py::test_nearly_singular_fill_has_nonoverlapping_shell_hierarchy:1",
  "analyze:test_paint_semantics.py::test_nearly_singular_fill_has_nonoverlapping_shell_hierarchy:2",
  "analyze:test_paint_semantics.py::test_nearly_singular_fill_has_nonoverlapping_shell_hierarchy:3",
  "analyze:test_paint_semantics.py::test_clip_sizing_refines_to_a_microscopic_triangular_intersection:3",
  "analyze:test_paint_semantics.py::test_cancelled_large_curve_does_not_consume_a_narrow_intersection_budget:1",
  "holes:generated:random/9",
  "holes:generated:random/25",
  "holes:generated:random/27",
  "holes:generated:random/37",
];

/**
 * Cause: long double has 53 mantissa bits on macOS arm64, 64 on Linux x86-64 and 113 here. These
 * inputs are exact ties in double arithmetic but not with more bits (for example 0.5 / 3 * 3), or
 * hole sizes that equal the threshold after rounding to double. They still fail in the macOS build
 * without FMA. WebAssembly rounds the same way as Linux x86-64.
 */
export const LONG_DOUBLE_CASES: readonly string[] = [
  "regions:generated:half-scaled/0",
  "regions:generated:half-scaled/1",
  "regions:generated:half-scaled/4",
  "regions:generated:shape/nested-islands",
  "holes:generated:threshold/7/0.2499900001/0.0",
  "holes:generated:threshold/7/0.0/0.249995",
];
