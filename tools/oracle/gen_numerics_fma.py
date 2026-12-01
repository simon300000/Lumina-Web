# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/fma.ts: fma() of the C library (macOS arm64, one FMADD instruction).

    tools/oracle/run.sh python tools/oracle/gen_numerics_fma.py

Every sample is synthetic. Writes tests/fixtures/numerics/fma/:
  cases.npz    "args" (n, 3) and "result" (n,): the bits of a, b, c and fma(a, b, c) as uint64
  cases.json   the number of cases in each group (in the order of cases.npz), and for each formula
               (see operands()) the number of cases and the SHA-256 of their result bits
NaN results are stored as 0x7ff8000000000000.
"""
from __future__ import annotations

import ctypes
import hashlib
import itertools

import numpy as np
from oracle_common import FIXTURES, save_json, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "fma"
MASK = (1 << 32) - 1
FORMULA_COUNT = 200_000

_fma = ctypes.CDLL(None).fma
_fma.restype = ctypes.c_double
_fma.argtypes = [ctypes.c_double] * 3


def results(args: np.ndarray) -> np.ndarray:
    values = args.view(np.float64).tolist()
    out = np.array([_fma(a, b, c) for a, b, c in values], np.float64)
    bits = out.view(np.uint64).copy()
    bits[np.isnan(out)] = 0x7FF8000000000000
    return bits


def hashed(n: int, seed: int) -> np.ndarray:
    """n uint32 values. The same function is in web/test/lib/fma.test.ts."""
    x = (np.arange(n, dtype=np.uint64) + seed) & MASK
    x = ((x ^ (x >> 15)) * 0x85EBCA6B) & MASK
    x = ((x ^ (x >> 15)) * 0xC2B2AE35) & MASK
    return x ^ (x >> 16)


def operands(formula: str, n: int) -> np.ndarray:
    """Formula inputs, as (n, 3) uint64. The same function is in web/test/lib/fma.test.ts.

    Each operand is (high << 32 | low) of hashed values. In "any" all bits are random. In "near" the
    exponent of c is the exponent of the product plus -110 to 109, so that the two terms interact. In
    "tiny" the product is near the smallest normal and subnormal numbers, in "huge" near the largest.
    """
    words = [hashed(n, 1_000_000 * (i + 1)).astype(np.uint64) for i in range(6)]
    args = np.stack([(words[2 * i] << np.uint64(32)) | words[2 * i + 1] for i in range(3)], axis=1)
    if formula == "any":
        return args
    sign_fraction = args & np.uint64(0x800FFFFFFFFFFFFF)
    pick = hashed(n, 9_000_000).astype(np.int64)
    ea = 1 + pick % 2046
    if formula == "near":
        total = 1023 + (pick >> 11) % 1800 - 900
    elif formula == "tiny":
        total = -60 + (pick >> 11) % 130
    else:
        total = 2046 - 60 + (pick >> 11) % 64
    eb = np.clip(total - ea + 1023, 0, 2046)
    ec = np.clip(ea + eb - 1023 + (pick >> 23) % 220 - 110, 0, 2046)
    exponents = np.stack([ea, eb, ec], axis=1).astype(np.uint64)
    return sign_fraction | (exponents << np.uint64(52))


def build() -> tuple[dict[str, np.ndarray], list[str]]:
    rng = np.random.default_rng(20261206)
    groups: dict[str, np.ndarray] = {}

    special = [
        0.0, 5e-324, 1e-323, 2.2250738585072009e-308, 2.2250738585072014e-308, 1e-300, 1e-160,
        2.0**-53, 1.0 - 2.0**-53, 1.0, 1.0 + 2.0**-52, 3.0, 2.0**53, 1e160, 1e300, 2.0**1023,
        1.7976931348623157e308, float("inf"), float("nan"),
    ]
    signed = [s * v for v in special for s in (1.0, -1.0)]
    groups["special"] = np.array(list(itertools.product(signed[::2], signed, signed)), np.float64)

    def bits_group(name: str, rows: list[tuple[float, float, float]]) -> None:
        groups[name] = np.array(rows, np.float64)

    # Exact cancellation, and cancellation that leaves only the rounding error of the product.
    rows = []
    for _ in range(600):
        a, b = rng.uniform(1, 2, 2) * 2.0 ** rng.integers(-500, 500, 2)
        rows += [(a, b, -(a * b)), (-a, b, a * b)]
    for _ in range(200):
        a, b = float(rng.integers(1, 2**26)), float(rng.integers(1, 2**26))
        scale = 2.0 ** int(rng.integers(-500, 400))
        rows += [(a * scale, b, -(a * b * scale)), (a, -b * scale, a * b * scale)]
    bits_group("cancel", rows)

    # The same near the underflow limit: the rounding error of the product is subnormal or too small.
    rows = []
    for _ in range(800):
        e = int(rng.integers(-1080, -960))
        ea = int(rng.integers(max(-1000, e - 1000), min(1000, e + 1000)))
        a = float(rng.uniform(1, 2)) * 2.0**ea
        b = float(np.ldexp(rng.uniform(1, 2), e - ea))
        rows += [(a, b, -(a * b)), (a, b, 5e-324), (a, b, -5e-324), (a, -b, float(np.ldexp(1.0, e)))]
    bits_group("cancel_tiny", rows)

    # Results halfway between two neighbours, and next to halfway, for normal and subnormal results.
    rows = []
    for _ in range(500):
        m = float(rng.integers(2**52, 2**53))
        e = int(rng.integers(-1000, 900))
        c = float(np.ldexp(m, e))
        half = float(np.ldexp(1.0, e - 1))
        for tail in (0.0, 2.0**-52, -(2.0**-53)):
            rows += [(half, 1.0 + tail, c), (-half, 1.0 + tail, c)]
    for _ in range(500):
        m = float(rng.integers(1, 2**52))
        c = m * 5e-324
        for tail in (0.0, 2.0**-52, -(2.0**-53)):
            rows += [(2.0**-537, (1.0 + tail) * 2.0**-538, c), (-(2.0**-537), (1.0 + tail) * 2.0**-538, c)]
    bits_group("ties", rows)

    # Around the overflow limit: 2**1024 - 2**970 is the first value that rounds to infinity.
    rows = []
    top = 1.7976931348623157e308
    for tail in (0.0, 2.0**-52, -(2.0**-53), 2.0**-30, -(2.0**-30)):
        for sign in (1.0, -1.0):
            rows += [
                (sign * 2.0**485, (1.0 + tail) * 2.0**485, sign * top),
                (sign * 2.0**600, (1.0 + tail) * 2.0**424, -sign * top),
                (sign * 2.0**600, (1.0 + tail) * 2.0**424, -sign * 2.0**970),
                (sign * 2.0**600, (1.0 + tail) * 2.0**424, -sign * 2.0**971),
                (sign * 2.0**1023, (1.0 + tail) * 2.0, -sign * top),
                (sign * top, 1.0 + tail, -sign * top),
                (sign * top, 2.0, -sign * top),
                (sign * top, top, -sign * top),
            ]
    for _ in range(400):
        ea = int(rng.integers(20, 1004))
        a, b = float(rng.uniform(1, 2)) * 2.0**ea, float(rng.uniform(1, 2)) * 2.0 ** (1023 - ea)
        rows.append((a, b, -float(rng.uniform(1, 2)) * 2.0 ** int(rng.integers(960, 1024))))
    bits_group("overflow", rows)

    return groups, ["any", "near", "tiny", "huge"]


if __name__ == "__main__":
    groups, formulas = build()
    args = np.concatenate(list(groups.values())).view(np.uint64).reshape(-1, 3)
    save_npz(OUT / "cases.npz", args=args, result=results(args))
    save_json(OUT / "cases.json", {
        "groups": {name: int(rows.shape[0]) for name, rows in groups.items()},
        "formulas": {
            name: {
                "count": FORMULA_COUNT,
                "sha256": hashlib.sha256(results(operands(name, FORMULA_COUNT)).astype("<u8").tobytes()).hexdigest(),
            }
            for name in formulas
        },
    })
    write_manifest(OUT, source="synthetic (gen_numerics_fma.py)", license="AGPL-3.0-only")
    print(len(args), "cases")
