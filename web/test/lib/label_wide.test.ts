// SPDX-License-Identifier: AGPL-3.0-only
// The size limits of web/src/lib/label.ts. References: tools/oracle/gen_numerics_label64.py.
//
// Rules, written before label.ts was changed. Everything is level E and nothing may be loosened.
// label() and find_objects() already matched SciPy for the small inputs of label.test.ts.
//
// Type. `dtype` is the type SciPy 1.18.1 chooses: int32 below 2**31 - 2 elements, int64 from there on.
//   The reference is SciPy's own decision, recorded without creating the array. `dtype` does not depend
//   on the type of the JavaScript array, and callers must not use that type to find out `dtype`.
// Values. labels and merge are Int32Array while every working label fits, otherwise Float64Array, which
//   is exact up to 2**53. Working labels start at elements without a selected neighbor before them. No
//   two of those are neighbors, so there are at most ceil(n / 2), and Int32Array is enough exactly when
//   n <= 2**32 - 2. Final labels never exceed working labels. The bounds of find_objects() are
//   Int32Array while every stop coordinate fits, that is while no side is longer than 2**31 - 1.
//   Counts, indices and lengths are Numbers below 2**53; nothing uses 32-bit operators.
// Same code. These tests replace only the module of array types and limits (Int8Array and 127 for
//   Int32Array and 2**31 - 1), so using a narrow array for too long really overflows. The values, order
//   and bounds must be identical to SciPy and to the normal run. The replacement is not part of the API.
// Memory. reserve(bytes) is called before each new labels, merge and bounds array with the full size of
//   that array; a larger merge array counts in full while the old one still exists. If it throws, the
//   error is passed on unchanged, nothing more is allocated and the input is unchanged. A size above
//   2**53 - 1 bytes cannot exist, so it fails like an allocation, before reserve() is called.
// Failed allocations. Only `new` for these arrays turns a RangeError into a memory error; any other error
//   is passed on.
//   - labels: the error of SciPy's label(), recorded from a real failure. Its Python class is
//     numpy._core._exceptions.MemoryError, a subclass of MemoryError whose name is also "MemoryError".
//     The message has the shape, type and size of SciPy's array, even if the port uses another type.
//   - merge and bounds: MemoryError without a message, like SciPy. SciPy does not check for failure when
//     it enlarges merge, and can crash; the port throws MemoryError instead (a deliberate difference).
//   These errors are still MemoryError, with the same name and message, after a Worker round trip.
// Not tested: SciPy and the port have never labeled an array near these limits, and no test creates one.
//   The real allocation limits of browsers are not known.
import { describe, it } from 'vitest';

describe('size limits of scipy.ndimage', () => {
  it.todo('match SciPy');
});
