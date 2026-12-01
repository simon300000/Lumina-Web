# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/np_random.ts and python_random.ts (NumPy 2.5.5, CPython 3.12).

    tools/oracle/run.sh python tools/oracle/gen_numerics_random.py

Every sample is synthetic. Writes tests/fixtures/numerics/random/:
  inputs.npz   widths and probabilities
  cases.json   [generator, seed (decimal string), calls]; the calls share one generator
A call is {"op", its arguments, "result"} or {"op", its arguments, "error"}. A result is the
number of values, the first four values and the SHA-256 of all values, as little-endian float64
bytes. Every integer result is below 2**53.
"""
from __future__ import annotations

import hashlib
import json
import random
from typing import Any, Callable

import numpy as np
from oracle_common import FIXTURES, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "random"
inputs: dict[str, np.ndarray] = {}
cases: list[list[Any]] = []


def call(op: str, run: Callable[[], Any], **args: Any) -> dict[str, Any]:
    try:
        a = np.asarray(run())
    except ValueError as exc:
        return {"op": op, **args, "error": str(exc)}
    assert a.dtype.kind == "f" or a.size == 0 or int(a.max()) < 2**53
    data = np.ascontiguousarray(a, dtype="<f8").tobytes()
    return {"op": op, **args, "result": {
        "len": a.size, "first": data[:32].hex(), "sha256": hashlib.sha256(data).hexdigest()}}


def build_inputs() -> None:
    rng = np.random.default_rng(20261203)
    inputs["widths_ones"] = np.ones(9, np.int64)
    inputs["widths_small"] = rng.integers(1, 40, 3001)
    inputs["widths_mixed"] = np.array([
        1, 2, 3, 1, 10, 2**16, 2**31, 3 * 2**30, 2**32 - 1, 2**32, 2**32 + 1, 1, 5, 2**40, 3 * 2**51, 2**53 - 1, 7,
    ] * 20, np.int64)
    # 3 * 2**30 rejects a quarter of the 32-bit draws.
    inputs["widths_reject"] = np.full(500, 3 * 2**30, np.int64)
    inputs["widths_empty"] = np.empty(0, np.int64)
    # kmeans_quantizer.py: the strata of a large image.
    inputs["widths_strata"] = np.diff(np.linspace(0, 1234567, num=20001, dtype=np.int64))
    inputs["widths_zero"] = np.array([4, 0, 4], np.int64)

    counts = np.bincount(rng.integers(0, 60, 5000) ** 2 // 40, minlength=120).astype(np.float64)
    counts[counts == 0] = 1e-9
    inputs["p_lut"] = counts / counts.sum()
    weighted = rng.random(200) * rng.integers(0, 2, 200)
    inputs["p_zeros"] = weighted / weighted.sum()
    inputs["p_uniform"] = np.full(1000, 1 / 1000)
    inputs["p_one"] = np.array([1.0])
    inputs["p_edges"] = np.array([0.0, 0.0, 1.0, 0.0, -0.0])
    # The sum may differ from 1 by at most sqrt(eps) = 2**-26: the limit itself, then one step beyond.
    limit = 2.0**-26
    inputs["p_high_ok"] = np.array([0.5, 0.5 + limit])
    inputs["p_high_bad"] = np.array([0.5, 0.5 + limit + 2.0**-52])
    inputs["p_low_ok"] = np.array([0.5, 0.5 - limit])
    inputs["p_low_bad"] = np.array([0.5, 0.5 - limit - 2.0**-53])
    inputs["p_nan"] = np.array([0.5, np.nan, 0.5])
    inputs["p_inf"] = np.array([0.5, np.inf, 0.5])
    inputs["p_last_inf"] = np.array([0.5, np.inf])
    inputs["p_minus_inf"] = np.array([1.0, -np.inf])
    inputs["p_negative"] = np.array([1.5, -0.5])
    inputs["p_tiny_negative"] = np.array([1.0, -5e-324])
    inputs["p_empty"] = np.empty(0)
    # A plain sum and a compensated sum differ here.
    inputs["p_kahan"] = np.concatenate([[1.0 - 1e-3], np.full(100000, 1e-8)])


def default_rng() -> None:
    names = ("widths_mixed", "widths_ones", "widths_small", "widths_reject", "widths_empty", "widths_strata")
    for seed in (0, 1, 42, 10_000, 2**32 - 1, 2**32, 2**53 + 1, 2**64 - 1, 2**128 + 5, 2**200 + 2**90 + 7):
        rng = np.random.default_rng(seed)
        calls = [call("random", lambda: rng.random(n), n=n) for n in (0, 1, 7)]
        for name in names:
            calls.append(call("integers", lambda: rng.integers(0, inputs[name], dtype=np.int64), widths=name))
            # A float draw must leave the unused half of a 64-bit draw in place.
            calls.append(call("random", lambda: rng.random(5), n=5))
        calls.append(call("integers", lambda: rng.integers(0, inputs["widths_zero"], dtype=np.int64), widths="widths_zero"))
        # material_candidate_sampling.py draws (rows, layers) blocks from one generator.
        calls.append(call("random", lambda: rng.random((400, 5)), n=2000))
        cases.append(["default_rng", str(seed), calls])
    cases.append(["default_rng", "-1", [call("random", lambda: np.random.default_rng(-1).random(1), n=1)]])


def random_state() -> None:
    good = ("p_lut", "p_zeros", "p_uniform", "p_one", "p_edges", "p_high_ok", "p_low_ok", "p_kahan")
    bad = ("p_high_bad", "p_low_bad", "p_nan", "p_inf", "p_last_inf", "p_minus_inf", "p_negative",
           "p_tiny_negative", "p_empty")
    for seed in (0, 1, 42, 123456789, 2**31, 2**32 - 1):
        rng = np.random.RandomState(seed)
        calls = []
        for n in (1, 2, 3, 5, 1024, 1025, 2**31, 2**32 - 1, 2**32, 2**32 + 1, 3 * 2**40):
            calls.append(call("choice", lambda: [rng.choice(n) for _ in range(200)], n=n, repeat=200))
        for name in good:
            p = inputs[name]
            repeat = 5 if name == "p_kahan" else 300
            calls.append(call("choice", lambda: [rng.choice(len(p), p=p) for _ in range(repeat)],
                              n=len(p), p=name, repeat=repeat))
            calls.append(call("choice", lambda: [rng.choice(7)], n=7, repeat=1))
        for name in bad:
            p = inputs[name]
            n = max(1, len(p))
            calls.append(call("choice", lambda: [rng.choice(n, p=p)], n=n, p=name, repeat=1))
        for n, name in ((0, None), (-3, None), (4, "p_one"), (0, "p_empty")):
            p = None if name is None else inputs[name]
            calls.append(call("choice", lambda: [rng.choice(n, p=p)], n=n, **({"p": name} if name else {}), repeat=1))
        # Failed calls must not use random numbers.
        calls.append(call("choice", lambda: [rng.choice(1000) for _ in range(50)], n=1000, repeat=50))
        cases.append(["RandomState", str(seed), calls])
    for seed in (-1, 2**32):
        cases.append(["RandomState", str(seed), [
            call("choice", lambda: [np.random.RandomState(seed).choice(3)], n=3, repeat=1)]])


def python_random() -> None:
    ranges = ((-1.5, 1.5), (0.0, 0.0), (-0.0, 0.0), (3.25, -7.5), (-1e-300, 1e300), (-0.1, 0.1))
    # The API accepts 0 to 999999. The other seeds check the general rule for integers.
    for seed in (0, 1, 42, 999_999, -5, 2**32 - 1, 2**32, 2**53 + 1, 2**64 + 1, 2**100 + 3, 2**20000 + 12345):
        rng = random.Random(seed)
        calls = [call("uniform", lambda: [rng.uniform(a, b) for _ in range(repeat)], a=a, b=b, repeat=repeat)
                 for a, b in ranges for repeat in (1, 250)]
        cases.append(["Random", hex(seed), calls])


if __name__ == "__main__":
    build_inputs()
    default_rng()
    random_state()
    python_random()
    save_npz(OUT / "inputs.npz", **inputs)
    lines = ",\n".join(json.dumps(c, allow_nan=False) for c in cases)
    (OUT / "cases.json").write_text(f'{{"numpy": "{np.__version__}", "cases": [\n{lines}\n]}}\n', encoding="utf-8")
    write_manifest(OUT, source="synthetic (gen_numerics_random.py)", license="AGPL-3.0-only")
    print(len(inputs), "inputs,", len(cases), "generators,", sum(len(c[2]) for c in cases), "calls")
