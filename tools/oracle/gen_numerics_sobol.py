# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/sobol.ts, from scipy.stats.qmc.Sobol of SciPy 1.18.1.

    tools/oracle/run.sh python tools/oracle/gen_numerics_sobol.py

Writes tests/fixtures/numerics/sobol/:
  cases.json     engines, the calls made on each and SHA-256 digests of the results
  expected.npz   direction numbers of the first 30 dimensions and the complete small results

Upstream always uses Sobol(d=layer_count, scramble=True, seed=int). Recipes have 1 to 30 layers;
inverse refinement samples the upper and lower halves of a recipe separately, so it uses smaller d.
Upstream calls random_base2(power) once, or random(block) repeatedly with a power of two first.
"""
from __future__ import annotations

import warnings
from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest
from scipy.stats import _sobol, qmc

OUT = FIXTURES / "numerics" / "sobol"
MAX_D = 30
SMALL = 240  # results with at most this many values are stored completely as well

deterministic()
expected: dict[str, np.ndarray] = {
    "poly": _sobol.get_poly_vinit("poly", np.uint32)[:MAX_D].copy(),
    "vinit": _sobol.get_poly_vinit("vinit", np.uint32)[:MAX_D].copy(),
}
cases: list[dict[str, Any]] = []


def add(d: int, seed: int, *calls: tuple[str, int]) -> None:
    """Runs calls on one engine: ("random", n), ("random_base2", m) or ("fast_forward", n)."""
    case: dict[str, Any] = {"d": d, "seed": str(seed), "calls": []}
    cases.append(case)
    try:
        engine = qmc.Sobol(d=d, scramble=True, seed=seed)
    except Exception as exc:  # noqa: BLE001
        case["error"] = [type(exc).__name__, str(exc)]
        return
    for op, n in calls:
        call: dict[str, Any] = {"op": op, "n": n}
        case["calls"].append(call)
        # SciPy warns if the first random() is not a power of two. Upstream never triggers this.
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            try:
                result = getattr(engine, op)(n)
            except Exception as exc:  # noqa: BLE001
                call["error"] = [type(exc).__name__, str(exc)]
                result = None
        if isinstance(result, np.ndarray):
            assert result.dtype == np.float64
            call["shape"] = list(result.shape)
            call["sha256"] = array_digest(result)
            if result.size <= SMALL:
                call["key"] = f"r{len(cases)}_{len(case['calls'])}"
                expected[call["key"]] = result
        call["num_generated"] = int(engine.num_generated)


# Every dimension
for dim in range(1, MAX_D + 1):
    add(dim, 0, ("random_base2", 3), ("random", 1000))
# Seeds: config.seed + chunk, + 10000 + chunk, + 17 and + row count + 1; then the limits of 32-bit words
for value in (1, 2, 17, 10_000, 10_063, 65_537, 2**31 - 1, 2**32 - 1, 2**32, 2**53 + 1, 2**64 - 1, 2**100 + 7):
    for dim in (1, 5, 30):
        add(dim, value, ("random_base2", 4), ("random", 100))
add(5, -1)

# Powers of two, starting with a single point
for power in (0, 1, 2, 5, 9, 12):
    add(7, 3, ("random_base2", power))
# One call and divided calls
add(6, 42, ("random", 4096))
add(6, 42, ("random", 1024), ("random", 1024), ("random", 2048))
add(6, 42, ("random", 1), ("random", 1), ("random", 2), ("random", 4092))
add(6, 42, ("random", 0), ("random", 64), ("random", 0), ("random", 37), ("random", 3995))
add(6, 42, ("random", 100), ("random", 3), ("random", 1))  # not a power of two first
add(6, 42, ("random", 3))
add(6, 42, ("fast_forward", 1), ("random", 63), ("fast_forward", 1000), ("random", 16))
add(6, 42, ("random", 16), ("fast_forward", 0), ("random", 16), ("fast_forward", 5), ("random", 16))

# random_base2() needs a power of two in total, and a refused call changes nothing.
add(4, 9, ("random_base2", 3), ("random_base2", 3), ("random_base2", 4), ("random_base2", 3), ("random", 32))
add(4, 9, ("random", 3), ("random_base2", 0), ("random_base2", 1), ("random", 1))

# The last of the 2**30 points
last = 2**30
add(3, 11, ("fast_forward", last - 4), ("random", 5), ("random", 4), ("random", 0), ("random", 1),
    ("random_base2", 30))
add(30, 11, ("fast_forward", last - 1), ("random", 2), ("random", 1), ("random", 1))

# The default logical batch, and the same batch in execution blocks, with and without a remainder
for dim in (5, 10, 30):
    add(dim, 0, ("random_base2", 19))
add(10, 0, *[("random", 65_536)] * 8)
add(10, 0, *[("random", 65_536)] * 4, ("random", 300_000 - 4 * 65_536))
add(5, 12, *[("random", 1024)] * 4, ("random", 1))

save_json(OUT / "cases.json", cases)
save_npz(OUT / "expected.npz", **expected)
write_manifest(
    OUT,
    source="Results of SciPy 1.18.1 (macOS arm64 wheel); direction numbers by S. Joe and F. Y. Kuo, from SciPy",
    license="AGPL-3.0-only; direction numbers: see THIRD_PARTY_NOTICES.md",
)
