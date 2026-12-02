// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for core/model_surface against upstream (tests/fixtures/model_surface, gen_model_surface*.py).
//
// Written and committed before any Web result was seen. They are not relaxed to make a test pass.
//
// Level N (solids that come out of booleans, unions, export preparation and assembly):
// - closed and manifold exactly as in the original: is_watertight and is_volume are equal;
// - volume: relative difference at most 1e-9 (exactly 0 when the reference is 0);
// - every material part: volume as above, and each bounding-box coordinate within 1e-9 mm;
// - connected components, genus and cavities (inner shells) are equal;
// - material ownership is equal: part names, colours and bambu material names.
// Floating-point coordinates do not have to be bitwise equal.
//
// Level E (compared exactly):
// - surface selection (face indices, normal, plane origin, area, face count), candidate lists,
//   footprints (frame, rings, bounds, area, hole count, face indices), loader summaries;
// - error classes and error texts.

/** Relative volume difference for level N. */
export const RELATIVE_VOLUME = 1e-9;
/** Absolute bounding-box difference in millimetres for level N. */
export const BOUNDS_MM = 1e-9;

/** |actual - expected| / |expected| <= RELATIVE_VOLUME, and exactly 0 for a 0 reference. */
export function volumeMatches(actual: number, expected: number): boolean {
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) / Math.abs(expected) <= RELATIVE_VOLUME;
}

/** Every coordinate of two flattened bounding boxes is within BOUNDS_MM. */
export function boundsMatch(actual: ArrayLike<number>, expected: ArrayLike<number>): boolean {
  if (actual.length !== expected.length) return false;
  for (let index = 0; index < actual.length; index += 1) {
    if (!(Math.abs(actual[index]! - expected[index]!) <= BOUNDS_MM)) return false;
  }
  return true;
}
