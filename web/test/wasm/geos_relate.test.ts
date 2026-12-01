// SPDX-License-Identifier: AGPL-3.0-only
/**
 * relatePattern() against shapely 2.2.0 / GEOS 3.14.1 (tools/oracle/gen_geos_relate.py).
 *
 * Rules, all E (exact):
 * - Every boolean is the same. Every error has the same type name and the same full text.
 * - Every case in the fixture is compared; none is skipped. Null geometries are only passed where
 *   Shapely accepts them.
 * - After every error the next call gives its reference result.
 * - 60 rounds of all cases, including the errors, do not grow the WASM memory after the first round.
 *
 * Order: the code in native/wasm/geos/binding.cpp and web/src/wasm/geos.ts was committed (3f08e251) and
 * built before this file, but it was not called before these rules and the reference data were committed.
 * Upstream only uses the pattern "**F******" (core/vector_structure.py:61-75) on geometries that are not
 * prepared. The other patterns check how a string is passed and the GEOS errors for invalid ones.
 */
