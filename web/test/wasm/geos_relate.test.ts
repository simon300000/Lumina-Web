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
 * Order: the implementation (3f08e251, geos.wasm SHA-256 165abd4b...) was committed and built BEFORE this
 * file, so these rules did not come before the implementation. Its author did not call the new function
 * or see a Web result before committing the rules and then the reference data, but Git cannot prove that.
 * Upstream only uses the pattern "**F******" (core/vector_structure.py:61-75). The only other patterns
 * here are invalid strings, for their errors. They were narrowed to this before the data was committed
 * and before the first run.
 */
