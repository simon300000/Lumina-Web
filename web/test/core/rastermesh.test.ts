// SPDX-License-Identifier: AGPL-3.0-only
// S06 (voxels) and S07 (raster meshes). References: tools/oracle/gen_rastermesh.py and gen_raster.py.
//
// Rules, written before any of the ported code existed. Everything is level E: there is no tolerance,
// and nothing may be loosened. tests/fixtures/tolerances.json allows 1e-9 mm for vertices after the mm
// transform; these tests are stricter. Reference data is never changed to make a test pass.
//
// Stages. Each function gets the saved reference input, so differences cannot add up. The complete
//   S06 -> S07 flow is an additional test and does not replace them.
// Values. Shape, order and every value must be equal; NaN must be at the same positions and -0 equals 0.
//   An array may use a smaller storage type, but the recorded NumPy dtype is part of the result: label
//   volumes carry their dtype, and it is never derived from the type of the JavaScript array. Digests
//   are calculated after converting the values back to NumPy's dtype.
// Voxels. full_matrix, voxel_z_edges, backing_metadata (including both maps), total_layers, structure_mode,
//   spacer_thick and all bambu_* values. Missing keys must be missing.
// Meshes. Vertices, faces and their order, metadata and export ranges. The reference was identical with
//   1 and 6 native threads, three hash seeds, with and without Numba, and with serial and parallel
//   materials, so face indices are E. It was also identical in 1,809 builds with equal segment keys in a
//   random order, and in every order of 2 and 4 equal keys ("tie_order"), so the order of equal keys is
//   not part of the result. This does not prove anything about other uses of argsort.
// Additional checks, which do not replace the comparison: every directed edge occurs once and its
//   reverse once (closed, consistently oriented), the volume is exactly the number of voxels, and no
//   two faces of one export range are the same.
// Integers. Segment keys are below 3 * base**4 (the largest is 3 * base**4 - 1), and are uint64 keys in
//   upstream. Float64Array is exact while 3 * base**4 <= 2**53 (base <= 7402); above that, keys use
//   BigUint64Array. The limit of base is 49796, decided with exact integers. Layer boundaries up to
//   2**62 - 1 are exact. int32 reduceat and sum give int64; int64 prod wraps around.
// Errors. The Python class and the message must be equal. Errors that S06 catches end up in ctx.error;
//   OverflowError is not caught. S07 tries every material, reports the failed ones, returns no partial
//   scene, and does not catch MemoryError, KeyError, cancellation or JavaScript errors. A JavaScript
//   error is never reported as a Python error, except for a failed allocation: only the `new` of
//   that array is converted, to MemoryError. File paths in messages are replaced by a fixed name.
// Workers. Serial and parallel runs, any order of completion and any number of threads give the same
//   result. The number of workers follows upstream's rule for the same memory ("plans"). Unknown
//   memory means one worker. Memory estimates never reject a job.
// Memory accounting. reserve(bytes) gets a non-zero safe integer: positive before an allocation, and the
//   same amount negative, exactly once, after the last reference is gone, on success, error and
//   cancellation alike. If reserve() throws, nothing is allocated and the same error is passed on, but
//   earlier temporary arrays are still released. Afterwards only returned arrays may remain.
// Size limits (2**31, 2**32) are only tested with small simulations. No test creates a huge array.
//
// Not covered until other modules are in main, and to be reported as unfinished: boundary geometry
// (GEOS), Trimesh/Scene and export parts (threemf), source_kind (config.ts), the statistics of
// height maps and validate_output=True (np_reduce, fsum), and the wire mask and image decoding
// (OpenCV/codec WASM). Their references are already in the fixtures.
import { describe, it } from "vitest";

describe("S06 and S07", () => {
  it.todo("match upstream");
});
