// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compares web/src/lib/svgelements and web/src/core/svg_arc_geometry.ts with svgelements 1.9.6 and upstream
 * core/svg_arc_geometry.py, using the reference data in tests/fixtures/svgelements (tools/oracle/gen_svgelements.py).
 *
 * Acceptance rules. They were written and committed before the reference data existed and before any TypeScript
 * result was seen. They must not be loosened, and reference data must not be changed to make a test pass.
 *
 * E (identical): element and segment types, order, counts, strings (including generated transform strings),
 *   integers, colors, Length units, `None`, which elements are the same object, values/attributes with their key
 *   order, and the type and text of every error.
 *
 * N, 0 error (NaN in the same places, -0 equals 0): every float that only comes from decimal parsing and
 *   + - * / sqrt or math.hypot. That is every float not listed below.
 *
 * N, absolute or relative error <= 1e-12 (tests/fixtures/tolerances.json, float64_math_functions): floats that
 *   depend on sin, cos, tan, atan, atan2, asin, acos, log, pow, ellipeinc or quad:
 *   - `center`, `prx`, `pry`, `sweep` and the start t of an Arc, and points on an Arc other than its ends;
 *   - points of a circle or an ellipse, except its center and radii;
 *   - results of length(), and point() on a whole shape, which depends on the segment lengths;
 *   - the cubic curves that replace an arc, except the first start and the last end;
 *   - everything in a case whose input contains rotate or skew, because the matrix then comes from sin/cos/tan.
 *   The relative error of a coordinate is measured against that coordinate.
 *   This tolerance must not change a decision: the number and type of segments, which arcs are replaced,
 *   and errors are always E.
 *
 * A damaged input may only raise one of the Python errors in web/src/engine/errors.ts. Any other error, such as
 * a JavaScript TypeError or RangeError, fails the test, even when the original raises an error too.
 */

export const MATH_TOLERANCE = 1e-12;
