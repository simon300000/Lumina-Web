// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/sobol.ts against scipy.stats.qmc.Sobol of SciPy 1.18.1 (macOS arm64 wheel);
// tools/oracle/gen_numerics_sobol.py.
//
// Limits, set before the port had been written or run. Everything is level E and nothing may be loosened:
// - Direction numbers of the first 30 dimensions: identical integers.
// - Points: identical float64 bits and shapes, for every seed, dimension and division into calls.
// - The number of points generated after every call, including calls that fail.
// - Error classes and messages, including a negative seed and the end of the 2**30 points.
// There is no numeric tolerance. The warning for a first random(n) that is not a power of two is not
// ported: upstream never triggers it. The points of such calls are still compared.
// Only d from 1 to 30, scramble=True, the default 30 bits and integer seeds are supported, because
// upstream uses nothing else. fast_forward() is only needed to test the end of the sequence.
import { describe, it } from 'vitest';

describe('Sobol', () => {
  it.todo('matches SciPy');
});
