// SPDX-License-Identifier: AGPL-3.0-only
/**
 * More checks of relatePattern(), asked for by the reviews. These rules were committed before this code
 * first ran. They add to geos_relate.test.ts, which does not change.
 *
 * - Leaks: after 5 warm-up rounds, 200 calls with a 1 MB pattern and, separately, 200 calls with geometries
 *   of 100,000 points (1.6 MB each) do not grow the WASM memory. Half of the geometry calls fail. One leaked
 *   string, geometry or list per call would need at least 200 MB, far more than the free memory.
 * - Errors: GEOSException is a ShapelyError but not a ValueError, PyTypeError or JavaScript TypeError.
 *   UnicodeDecodeError is a ValueError but not a ShapelyError. Both keep their class, name, text and fields
 *   after serializeError/deserializeError and structuredClone. The browser tests use a real Worker for this.
 * - A geometry that is not a geometry gives PyTypeError.
 */
