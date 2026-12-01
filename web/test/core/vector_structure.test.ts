// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Contour normalization against upstream ec3df716 with Shapely 2.2.0 / GEOS 3.14.1
 * (tools/oracle/gen_vector_structure.py): the normalization functions of core/vector_structure.py and
 * core/vector_engine.py, and the buffers of core/geos_buffer_fast.py.
 *
 * These rules were committed before the reference data and before the functions were written.
 *
 * Each function gets the saved reference input of its own step:
 *   1. try_dense_positive_buffer and try_disconnected_inward_buffer
 *   2. _finish_normalized_contour(geom, inflated, deflated)
 *   3. _normalize_contours(geom, delta), one geometry at a time
 *   4. _normalize_contours_many(geometries, delta), as one batch
 *
 * E (exact):
 * - whether a buffer function ran, in which order, the number of parts of its input, and whether it
 *   returned null. In upstream both checks need a distance of exactly 0.03 and a MultiPolygon with at
 *   least 2048 parts; the second check looks at the INFLATED geometry;
 * - where the result of step 2 comes from: "none" (None), "source" (the input object itself), "deflated"
 *   (the deflated object itself) or "new" (another object). Python `is` becomes `===`. The fixture also
 *   has the line of each return statement, to explain a difference;
 * - the event and level of each log record, and error types and texts;
 * - geometry types, part order, rings per part (so also holes), points per ring, and validity. Part by
 *   part: nothing is summed, sorted or matched by distance, so an area cannot hide a different part;
 * - the standard installation has no dense backend: the positive buffer always returns null.
 *
 * N, stricter than geometry_defaults in tests/fixtures/tolerances.json: each coordinate, at the same
 * position in the same ring, differs by at most 1e-9 (absolute) or 1e-12 (relative). Both zeros are equal.
 * The units are those of the input; the limit does not change with the scale of the model.
 *
 * The input "stars" (2092 irregular parts) must keep showing the difference between the two ways to shrink
 * it: in the reference, shrinking part by part and shrinking everything together give different parts.
 * The Web result must match the reference of the part-by-part path, and not the other one.
 * A failure is reported as a failure. It is never a reason to change this file or the reference data.
 */
