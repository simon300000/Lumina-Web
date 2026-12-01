// SPDX-License-Identifier: AGPL-3.0-only
// numpy.linalg.det of a 3x3 matrix, as trimesh 5.2.2 uses it in transformations.flips_winding().
// References: tools/oracle/gen_numerics_det.py -> tests/fixtures/numerics/det.json
// (NumPy 2.5.5 and trimesh 5.2.2, macOS arm64 wheels; other platforms are not compared).
//
// Rules, written before any TypeScript of this determinant existed. These results of the original had
// been seen: the 120 geos cases, inf_twice and all product cases. It was also known that the cofactor
// formula of geos's flipsWinding() (web/src/lib/trimesh_ops.ts, geos 5e225e03) gives another answer in
// 44 of the 120 cases and in inf_twice ("cofactor_differs"). It is not used here as a reference. No limit
// below is new. Nothing may be loosened later.
//
// Use. Trimesh.apply_transform() (base.py:2618-2636) makes a C-ordered float64 4x4 matrix, returns early
// for an identity and checks the 3x3 part for rotation (atol 1e-6). If it has one, flips_winding()
// (transformations.py:2319-2338) returns det(matrix[:3, :3]) < 0.0. apply_scale() also ends there.
// extrude_triangulation() and revolve() call flips_winding() only for a transform argument; the product's
// three direct extrude_polygon() calls pass none. Other det calls of trimesh, and calls from third-party
// libraries, were not traced completely. Only the sign is used, so a wrong sign reverses all faces.
//
// Seen at run time, in the sandbox, for every recorded product call: an ndarray view, float64
// little-endian, shape (3, 3), strides (32, 8), neither C nor F contiguous, not owning its data; det
// returns float64. Integer matrices have been converted to float64 by then.
//
// What the NumPy source does (_linalg.py:det, umath_linalg.cpp): it copies the view column by column into
// a Fortran-ordered buffer, so LAPACK factors the matrix itself and not its transpose. Then dgetrf(3, 3).
// info == 0: sign is -1 for an odd number of exchanged rows, and changes for every negative U[i][i].
// logdet = ((0 + log(abs(U[0][0]))) + log(abs(U[1][1]))) + log(abs(U[2][2])), and the result is
// sign * exp(logdet). info != 0: sign 0 and logdet -inf, so the result is 0 * exp(-inf) = 0.
// Therefore: an exact zero pivot gives 0; underflow of exp() gives 0 or -0, which is not below 0 (no
// flip); overflow gives -inf or inf, and -inf is below 0 (flip); NaN is not below 0. For NaN and infinite
// input, the pivots and info depend on dgetrf.
//
// dgetrf: NumPy's build information names Accelerate (see "numpy_build"). Which library was loaded at run
// time was not checked. Accelerate is closed source and is neither disassembled nor copied, so a port of
// public code cannot guarantee identical results. That excuses no difference. Where public versions
// differ from each other, or may differ from Accelerate:
// - the column is scaled by the reciprocal of the pivot (LAPACK dgetf2, if it is not below the safe
//   minimum), or divided by the pivot. The reference LAPACK also has a recursive version (dgetrf2);
// - the trailing matrix is updated with or without fused multiply-add;
// - the order of the updates (right-looking, left-looking, recursive or blocked);
// - which row is chosen for equal absolute values (reference idamax: the first) or with NaN;
// - log() and exp() of the C library, in NumPy's code and not in LAPACK.
// All but the last can change the sign of almost singular matrices. The algorithm must come from a
// public source and be named in the code. It must not be chosen or changed to fit single cases.
//
// Source, chosen before any code of it was written or run: LAPACK 3.2 and its reference BLAS as included in
// the NumPy 2.5.5 source archive from PyPI (SHA-256
// 5cddc243c75114ba845f01b1f87aca1572dbf7b6c2d88636ed3e1d2bccd7f1bf), BSD-3-Clause:
// https://github.com/numpy/numpy/tree/v2.5.5/numpy/linalg/lapack_lite
// f2c_d_lapack.c 324cf7772bca516b2910cf60bb4ff969bf6f3405aff116f281f9276f856f7fd4 (dgetrf, dgetf2)
// f2c_blas.c     8e86fc4768ff8ac863589cc53c6c48383985ea840c05f2a3249db7fb0be1333f (idamax, dswap, dscal, dger)
// f2c_lapack.c   467c1d4ff22220f85cd0769ae7aeff2f2332645753ebe5817ad85fb9c5001132 (ilaenv)
// Reason: NumPy includes exactly this public code for this call, for builds without another LAPACK, so
// nothing else has to be chosen. Its version and license are fixed. It was not compared with any case.
// - dgetrf of a 3x3 matrix calls dgetf2, because the block size (64) is larger than 3. There is no
//   recursion: dgetrf2 does not exist in this version.
// - Pivot (idamax): the first largest absolute value. An element replaces the current one unless its
//   absolute value is <= the current one. So NaN replaces every number, and every later element
//   replaces NaN.
// - A pivot that is not 0, also NaN, exchanges the complete rows. The rest of the column is multiplied by
//   1 / pivot, or divided by the pivot if its absolute value is not >= 2^-1022 (also for NaN). For a
//   pivot of 0, info is the first such column, the column is not scaled, and the factorization continues.
// - Update (dger, right-looking): column by column, a += x * (-y), and nothing if y is 0.
// - No fused multiply-add: the source has a separate multiplication and addition, and does not ask for
//   them to be joined. Whether a compiler joins them depends on the build, not on the source.
//
// Limits:
// - det < 0 ("flips"): E for every case, also next to zero, for singular, signed-zero and non-finite input.
//   No tolerance may decide it.
// - det: N float64_math_functions (absolute or relative 1e-12). Each finite reference needs a finite
//   result within that limit. A NaN needs a NaN, and an infinity the same infinity. 0 and -0 are equal.
//   No entry names the LU factorization. Main decided to use this one for the whole result, before any
//   TypeScript of this determinant existed. A value within the limit does not excuse a wrong sign of
//   det < 0. The result has no use in the product apart from that. The absolute limit says nothing about
//   very small values (66 of the 120 geos cases are not 0 but below 1e-12): only the sign checks those.
//   Every run reports the absolute and relative errors, zeros, signs and the largest differences.
// - Product cases with an error, and their errors, are for information: the port of those functions
//   belongs to other modules.
//
// Cases, all run and all counted: 120 from geos (tests/fixtures/vector_edges/cases.json at 2cddb284,
// groups.flips_winding; that file stays unchanged and belongs to geos), inf_twice (vector_limits/
// cases.json at geos 5e225e03), and every call in "product". The generator calculates the geos cases
// again and asserts the same bits of det and the same flips (for inf_twice, the geos file has only the
// flip). Nothing is skipped, expected to fail or left out. Failures and their numbers, starting with the
// 44 and inf_twice of the present formula, are kept and reported. Each remaining failure must be traced
// to see whether the product can reach it. Not finding a way does not mean that there is none. Only the
// user can accept a failure.
//
// Product cases come from product functions, except for three matrices copied from the named lines.
// - Scales are diag(p, p, h) with positive values. Their smallest values were not proven: the API
//   only requires target_width_mm >= 0.5, and 0 < layer_height_mm <= 1. Two cases use tiny layer heights
//   in one function only; no whole request was run with them.
// - Rotations come from euler_matrix(), with any numbers that float() accepts, and from
//   rotation_matrix(pi, y). NaN and infinity were passed to the product function; no whole request ran.
// - The surface transform [u*sx, v*sy, n] comes from a selected face. The HTTP route uses the footprint
//   that the server computed itself (_canonical_surface_footprint). Each of its triangles has an area
//   above 1e-9 mm2, but no smallest or largest scale was proven. surface_small is close to that limit for
//   one pattern size; surface_too_small is the recorded error below it. The worker also accepts a
//   footprint from a payload (surface_footprint_from_payload); other callers were not traced.
// Small samples do not cover these ranges. Values outside them are not covered.
//
// Interface: a determinant for 3x3 matrices only, det3(m) with 9 values in row order, in
// web/src/lib/det3.ts. There is no general det, slogdet or LU. geos's flipsWinding() passes
// matrix[:3, :3] to it and keeps its own checks before that.
import { describe, expect, it } from 'vitest';
import { fixtureJson } from './fixtures.ts';

describe('numpy.linalg.det references', () => {
  it('contain all geos cases and the known differences of the cofactor formula', () => {
    const { geos_120: geos, inf_twice: infTwice, product } = fixtureJson('det.json');
    expect(geos.cases).toHaveLength(120);
    expect(geos.cases.filter((c: any) => c.cofactor_differs)).toHaveLength(44);
    expect(infTwice).toMatchObject({ flips: true, cofactor_differs: true });
    expect(new Set(product.flatMap((p: any) => p.calls.map((c: any) => JSON.stringify(c.seen)))).size).toBe(1);
  });
});

describe('det3', () => {
  it.todo('matches numpy.linalg.det and flips_winding');
});
