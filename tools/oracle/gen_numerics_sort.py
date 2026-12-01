# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/np_sort.ts and np_round.ts, from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_sort.py
    tools/oracle/run.sh python tools/oracle/gen_numerics_sort.py --isin
    tools/oracle/run.sh python tools/oracle/gen_numerics_sort.py --bench

Every sample is synthetic. Writes tests/fixtures/numerics/sort/:
  inputs.npz   every input array
  cases.json   [operation, input names, arguments, expected results]
Expected integer results of up to 16 values are written out. Other results are a length and
a SHA-256: integers and booleans as int64 (uint64 wraps), floats as float64 with -0 stored as 0
and one NaN pattern, little-endian. ``--isin`` only writes more isin cases, in the same format, to
tests/fixtures/numerics/sort_isin/. ``--bench`` only prints timings.
"""
from __future__ import annotations

import hashlib
import json
import os
import resource
import sys
import time
from typing import Any, Callable

import numpy as np
from oracle_common import FIXTURES, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "sort"
inputs: dict[str, np.ndarray] = {}
cases: list[list[Any]] = []


def expect(value: Any) -> Any:
    a = np.asarray(value)
    if a.dtype.kind == "f":
        a = a.astype("<f8") + 0.0
        a[np.isnan(a)] = np.nan
    else:
        a = a.astype("<i8")
        if a.size <= 16 and np.all(np.abs(a.astype(object)) < 2**53):
            return a.ravel().tolist()
    return {"len": a.size, "sha256": hashlib.sha256(np.ascontiguousarray(a).tobytes()).hexdigest()}


def case(op: str, names: list[str], args: dict[str, Any], run: Callable[[], dict[str, Any]]) -> None:
    try:
        result = {k: expect(v) for k, v in run().items()}
    except ValueError as exc:
        result = {"error": str(exc)}
    cases.append([op, names, args, result])


# --------------------------------------------------------------- adversarial inputs
# Python versions of NumPy's aquicksort_ and introselect_, used only to build inputs and
# to prove that they reach the fallbacks. The expected results always come from NumPy.

def partition_introsort(n: int, less: Callable[[int, int], bool]) -> int:
    """Runs aquicksort_ until it calls aheapsort_; returns that range's size, or 0."""
    t = list(range(n))
    pl, pr, depth = 0, n - 1, (n.bit_length() - 1) * 2
    stack: list[tuple[int, int, int]] = []
    while True:
        if depth < 0:
            return pr - pl + 1
        while pr - pl > 15:
            pm = pl + ((pr - pl) >> 1)
            for a, b in ((pm, pl), (pr, pm), (pm, pl)):
                if less(t[a], t[b]):
                    t[a], t[b] = t[b], t[a]
            vp, pi, pj = t[pm], pl, pr - 1
            t[pm], t[pj] = t[pj], t[pm]
            while True:
                pi += 1
                while less(t[pi], vp):
                    pi += 1
                pj -= 1
                while less(vp, t[pj]):
                    pj -= 1
                if pi >= pj:
                    break
                t[pi], t[pj] = t[pj], t[pi]
            t[pi], t[pr - 1] = t[pr - 1], t[pi]
            depth -= 1
            if pi - pl < pr - pi:
                stack.append((pi + 1, pr, depth))
                pr = pi - 1
            else:
                stack.append((pl, pi - 1, depth))
                pl = pi + 1
        for i in range(pl + 1, pr + 1):
            vi, j = t[i], i
            while j > pl and less(vi, t[j - 1]):
                t[j] = t[j - 1]
                j -= 1
            t[j] = vi
        if not stack:
            return 0
        pl, pr, depth = stack.pop()


def partition_introselect(n: int, kth: int, less: Callable[[int, int], bool]) -> int:
    """Runs introselect_ until it needs median_of_median5_; returns that range's size, or 0."""
    t = list(range(n))
    low, high, depth = 0, n - 1, (n.bit_length() - 1) * 2
    while low + 1 < high:
        ll, hh = low + 1, high
        if not (depth > 0 or hh - ll < 5):
            return hh - ll
        mid = low + (high - low) // 2
        for a, b in ((high, mid), (high, low), (low, mid)):
            if less(t[a], t[b]):
                t[a], t[b] = t[b], t[a]
        t[mid], t[low + 1] = t[low + 1], t[mid]
        depth -= 1
        pivot = t[low]
        while True:
            ll += 1
            while less(t[ll], pivot):
                ll += 1
            hh -= 1
            while less(pivot, t[hh]):
                hh -= 1
            if hh < ll:
                break
            t[ll], t[hh] = t[hh], t[ll]
        t[low], t[hh] = t[hh], t[low]
        if hh >= kth:
            high = hh - 1
        if hh <= kth:
            low = ll
    return 0


def killer(n: int, run: Callable[[Callable[[int, int], bool]], int], rng: np.random.Generator) -> np.ndarray:
    """M. D. McIlroy's adversary ("A Killer Adversary for Quicksort"), stopped at the fallback.

    Values that are still free then get larger values with many ties, which keeps every
    comparison made so far true and gives the fallback ties to order.
    """
    gas = n
    values = [gas] * n
    solid = 0
    candidate = 0

    def less(x: int, y: int) -> bool:
        nonlocal solid, candidate
        if values[x] == gas and values[y] == gas:
            frozen = x if x == candidate else y
            values[frozen] = solid
            solid += 1
        if values[x] == gas:
            candidate = x
        elif values[y] == gas:
            candidate = y
        return values[x] < values[y]

    assert run(less) > 100, "the adversary did not reach the fallback"
    out = np.array(values, dtype=np.int64)
    free = out == gas
    out[free] = n + rng.integers(0, 40, int(free.sum()))
    assert run(lambda x, y: bool(out[x] < out[y])) > 100, "ties changed the path"
    return out


# --------------------------------------------------------------- inputs

def build_inputs() -> list[str]:
    rng = np.random.default_rng(20261202)
    names: list[str] = []

    def add(name: str, array: np.ndarray) -> None:
        inputs[name] = np.ascontiguousarray(array)
        names.append(name)

    for dtype in ("u1", "i2", "u2", "i4", "u4", "i8", "u8", "f4", "f8"):
        for n in (0, 1, 2, 3, 15, 16, 17, 18, 40, 300):
            # Few distinct values, so that most elements are tied.
            values = rng.integers(0, max(2, n // 4), n)
            if dtype[0] in "if":
                values = values - n // 8
            add(f"ties_{dtype}_{n}", values.astype(dtype))
    n = 5000
    base = np.sort(rng.integers(0, 700, n))
    for dtype in ("i4", "f8"):
        add(f"sorted_{dtype}", base.astype(dtype))
        add(f"reversed_{dtype}", base[::-1].astype(dtype))
        add(f"equal_{dtype}", np.full(1000, 7).astype(dtype))
        add(f"organ_{dtype}", np.concatenate([base[::10], base[::-10]]).astype(dtype))
        add(f"rolled_{dtype}", np.roll(base, n // 2).astype(dtype))
    add("rgb_keys", (rng.integers(0, 32, (20000, 3)) * 8).astype(np.uint32) @ np.array([65536, 256, 1], np.uint32))
    add("counts", rng.geometric(0.02, 4000).astype(np.int64))
    add("random_f8", rng.random(4000))
    add("random_f4", rng.random(4000, dtype=np.float32) * 1e-20)
    add("random_i8", rng.integers(-(2**63), 2**63 - 1, 1000, dtype=np.int64))

    # Neighbours above 2**53 that a float64 cannot tell apart, and the limits of each type.
    add("wide_i8", np.concatenate([
        2**53 + rng.integers(-3, 4, 200), -(2**53) + rng.integers(-3, 4, 200),
        2**62 + rng.integers(0, 5, 200), [-(2**63), 2**63 - 1, 0, -(2**63), 2**63 - 1],
    ]).astype(np.int64))
    add("wide_u8", np.concatenate([
        np.uint64(2**64 - 8) + rng.integers(0, 8, 300).astype(np.uint64),
        np.uint64(2**63 - 3) + rng.integers(0, 6, 300).astype(np.uint64),
        np.array([0, 2**64 - 1, 0], dtype=np.uint64),
    ]))
    add("limits_u4", np.array([0, 1, 2**31 - 1, 2**31, 2**32 - 1] * 8, np.uint32))
    add("limits_i4", np.array([0, -1, 2**31 - 1, -(2**31), 1] * 8, np.int32))

    for dtype in ("f4", "f8"):
        tiny = np.finfo(dtype).smallest_subnormal
        pool = np.array([np.nan, np.inf, -np.inf, 0.0, -0.0, 1.5, -1.5, tiny, -tiny,
                         np.finfo(dtype).max, np.finfo(dtype).min], dtype)
        for n in (12, 17, 60, 900):
            add(f"special_{dtype}_{n}", pool[rng.integers(0, len(pool), n)])
        add(f"all_nan_{dtype}", np.full(20, np.nan, dtype))

    for n in (1000, 4096):
        ties = killer(n, lambda less, n=n: partition_introsort(n, less), rng)
        add(f"killer_sort_i8_{n}", ties)
        add(f"killer_sort_f8_{n}", ties.astype(np.float64))
        for kth in (n // 2, n - 10):
            select = killer(n, lambda less, n=n, kth=kth: partition_introselect(n, kth, less), rng)
            inputs[f"killer_select_{n}_{kth}"] = select.astype(np.float64)
    return names


# --------------------------------------------------------------- cases

def unique_result(a: np.ndarray, axis: int | None = None) -> dict[str, np.ndarray]:
    values, index, inverse, counts = np.unique(
        a, return_index=True, return_inverse=True, return_counts=True, axis=axis)
    plain = np.unique(a, axis=axis)
    assert np.array_equal(plain, values, equal_nan=plain.dtype.kind == "f")
    return {"values": values, "index": index, "inverse": inverse, "counts": counts}


def one_dimensional(names: list[str]) -> None:
    for name in names:
        a = inputs[name]
        case("argsort", [name], {}, lambda: {"order": np.argsort(a)})
        case("argsortStable", [name], {}, lambda: {"order": np.argsort(a, kind="stable")})
        case("argsortNegative", [name], {}, lambda: {
            "default": np.argsort(-a), "stable": np.argsort(-a, kind="stable"), "values": -a})
        case("unique", [name], {}, lambda: unique_result(a))
        n = len(a)
        for kth in sorted({k for k in (0, 1, 2, 3, 4, 5, 64, n // 3, n // 2, n - 2, n - 1) if 0 <= k < n}):
            case("argpartition", [name], {"kth": kth}, lambda: {"order": np.argpartition(a, kth)})
        for side in ("left", "right"):
            case("searchsorted", [name], {"side": side}, lambda: {
                "positions": np.searchsorted(np.sort(a), a, side=side)})
    for name, a in inputs.items():
        if name.startswith("killer_select"):
            kth = int(name.rsplit("_", 1)[1])
            case("argpartition", [name], {"kth": kth}, lambda: {"order": np.argpartition(a, kth)})
    for name, kth in (("ties_f8_0", 0), ("ties_f8_1", 1), ("ties_f8_3", 3), ("ties_f8_3", -4), ("ties_f8_18", -5)):
        case("argpartition", [name], {"kth": kth}, lambda: {"order": np.argpartition(inputs[name], kth)})


def more_searches() -> None:
    inputs["edges"] = np.array([0, 1, 4, 4, 9, 30], np.int64)
    inputs["edge_keys"] = np.array([-5, 0, 3, 4, 5, 30, 31, 4, 0], np.int64)
    inputs["edges_f8"] = np.array([-1.0, 0.0, 2.5, 2.5, np.inf, np.nan, np.nan])
    inputs["edge_keys_f8"] = np.array([np.nan, 2.5, -0.0, np.inf, -np.inf, 1e300, np.nan])
    inputs["none_i8"] = np.empty(0, np.int64)
    inputs["none_f8"] = np.empty(0)
    for a, keys in (("edges", "edge_keys"), ("edges_f8", "edge_keys_f8"), ("none_i8", "edge_keys"),
                    ("edges", "none_i8"), ("none_f8", "edge_keys_f8")):
        for side in ("left", "right"):
            case("searchsortedKeys", [a, keys], {"side": side}, lambda: {
                "positions": np.searchsorted(inputs[a], inputs[keys], side=side)})


def rows() -> None:
    rng = np.random.default_rng(7)

    def add(name: str, array: np.ndarray) -> str:
        inputs[name] = np.ascontiguousarray(array)
        return name

    matrix = np.round(rng.random((40, 200)) * 60) / 7
    special = rng.choice(np.array([np.nan, np.inf, -np.inf, 0.0, -0.0, 2.0]), (12, 30))
    shapes = [
        add("rows_f8", matrix), add("rows_special", special), add("rows_f4", matrix[:9].astype(np.float32)),
        add("rows_0x5", np.empty((0, 5))), add("rows_5x0", np.empty((5, 0))),
        add("rows_4x1", np.ones((4, 1))), add("rows_3x2", np.array([[2.0, 1.0], [1.0, 1.0], [0.0, 3.0]])),
        add("rows_i8", rng.integers(0, 12, (20, 90))),
    ]
    for name in shapes:
        a = inputs[name]
        case("argsortRows", [name], {}, lambda: {"order": np.argsort(a, axis=1)})
        case("sortRows", [name], {}, lambda: {"values": np.sort(a, axis=1)})
        case("sortColumns", [name], {}, lambda: {"values": np.sort(a, axis=0)})
        for kth in (0, 1, 2, 5, 16, 64):
            if kth < a.shape[1]:
                case("argpartitionRows", [name], {"kth": kth}, lambda: {
                    "order": np.argpartition(a, kth, axis=1)[:, :kth]})

    unique_rows = [
        add("unique_u1x3", rng.integers(0, 6, (3000, 3)).astype(np.uint8)),
        add("unique_u1x3_wide", rng.integers(0, 256, (2000, 3)).astype(np.uint8)),
        add("unique_i2x3", rng.integers(-4, 4, (600, 3)).astype(np.int16)),
        add("unique_u2x5", rng.integers(0, 3, (900, 5)).astype(np.uint16)),
        add("unique_i4x6", rng.integers(-1, 2, (900, 6)).astype(np.int32)),
        add("unique_i8x2", rng.integers(-9, 9, (500, 2))),
        add("unique_i8x2_wide", 2**53 + rng.integers(-2, 3, (200, 2))),
        add("unique_u8x2_wide", (2**64 - 1 - rng.integers(0, 4, (100, 2)).astype(object)).astype(np.uint64)),
        add("unique_f4x3", rng.choice(np.array([0.0, -0.0, 1.25, -3.5, 1e-40], np.float32), (400, 3))),
        add("unique_f8x2", rng.choice(np.array([0.0, -0.0, 0.1, -0.1, np.inf, -np.inf]), (300, 2))),
        add("unique_f8x2_nan", rng.choice(np.array([0.0, np.nan, 1.0]), (40, 2))),
        add("unique_0x3", np.empty((0, 3), np.uint8)), add("unique_1x3", np.array([[1, 2, 3]], np.int16)),
        add("unique_7x1", rng.integers(0, 3, (7, 1))),
    ]
    for name in unique_rows:
        a = inputs[name]
        case("uniqueRows", [name], {}, lambda: unique_result(a, axis=0))
    # isolated_pixel_cleanup.py: void records are compared as raw bytes.
    for name in ("unique_i2x3", "unique_i4x6"):
        a = inputs[name]
        records = a.view(np.dtype((np.void, a.itemsize * a.shape[1]))).ravel()
        case("uniqueBytes", [name], {}, lambda: {"inverse": np.unique(records, return_inverse=True)[1]})

    # vector_layer_geometry.py:943: default argsort and searchsorted on (x, y) records.
    pair = np.dtype([("x", np.int64), ("y", np.int64)])
    for size, span in ((0, 1), (1, 1), (17, 2), (400, 8), (3000, 12)):
        name = add(f"records_{size}", rng.integers(-span, span, (size, 2)))
        keys = add(f"record_keys_{size}", rng.integers(-span - 1, span + 1, (50, 2)))
        records = inputs[name].view(pair).reshape(-1)
        case("argsortRecords", [name, keys], {}, lambda: {
            "order": np.argsort(records, kind="quicksort"),
            "positions": np.searchsorted(np.sort(records), inputs[keys].view(pair).reshape(-1))})
    wide = inputs["unique_i8x2_wide"]
    records = wide.view(pair).reshape(-1)
    case("argsortRecords", ["unique_i8x2_wide", "unique_i8x2_wide"], {}, lambda: {
        "order": np.argsort(records), "positions": np.searchsorted(np.sort(records), records)})

    # The fallback to heapsort through the generic (record) code path.
    tied = inputs["killer_sort_i8_1000"]
    name = add("records_killer", np.stack([tied // 100, tied % 100], axis=1))
    records = inputs[name].view(pair).reshape(-1)
    case("argsortRecords", [name, name], {}, lambda: {
        "order": np.argsort(records), "positions": np.searchsorted(np.sort(records), records)})


def lexsort() -> None:
    rng = np.random.default_rng(8)
    n = 2500
    inputs["lex_i8"] = np.arange(n)[::-1].copy()
    inputs["lex_i2"] = rng.integers(-5, 5, n).astype(np.int16)
    inputs["lex_u4"] = (rng.integers(0, 20, n) * 1000003).astype(np.uint32)
    inputs["lex_f8"] = rng.choice(np.array([0.0, -0.0, 0.5, -0.5, 1e9, np.nan, np.inf]), n)
    inputs["lex_f4"] = (rng.integers(-6, 6, n) / 4).astype(np.float32)
    inputs["lex_wide"] = 2**60 + rng.integers(0, 6, n)
    for key in ("i8", "i2", "u4", "f8", "f4", "wide"):
        inputs[f"lex_small_{key}"] = inputs[f"lex_{key}"][:23].copy()
        inputs[f"lex_none_{key}"] = inputs[f"lex_{key}"][:0].copy()
    for prefix in ("lex_", "lex_small_", "lex_none_"):
        for keys in (("f8",), ("i2", "u4"), ("i8", "i2", "u4"), ("f4", "f8"), ("f8", "wide", "i2", "f4"),
                     ("i2", "wide")):
            names = [prefix + key for key in keys]
            case("lexsort", names, {}, lambda: {"order": np.lexsort(tuple(inputs[k] for k in names))})


def sets_and_counts() -> None:
    pairs = [
        ("ties_i8_40", "ties_i8_300"), ("ties_u4_0", "ties_u4_40"), ("ties_u4_0", "ties_u4_0"),
        ("wide_i8", "lex_small_wide"), ("special_f8_60", "special_f8_12"), ("ties_f8_17", "ties_f8_40"),
        ("rgb_keys", "limits_u4"), ("wide_u8", "ties_u8_40"),
    ]
    for a, b in pairs:
        x, y = inputs[a], inputs[b]
        case("union1d", [a, b], {}, lambda: {"values": np.union1d(x, y)})
        case("intersect1dUnique", [a, b], {}, lambda: {
            "values": np.intersect1d(np.unique(x), np.unique(y), assume_unique=True)})
        case("isin", [a, b], {}, lambda: {"mask": np.isin(x, y)})
    for name in ("ties_u1_300", "ties_u4_300", "ties_i8_0", "ties_i8_300", "ties_i4_1", "counts", "ties_u2_40"):
        for minlength in (0, 12, 400):
            case("bincount", [name], {"minlength": minlength}, lambda: {
                "counts": np.bincount(inputs[name], minlength=minlength)})


def rounding_and_bits() -> None:
    rng = np.random.default_rng(9)
    halves = np.arange(-12, 13) / 2
    big = np.array([2.0**51 + 0.5, 2.0**52 - 0.5, 2.0**52 + 1, 2.0**53, -(2.0**51) - 1.5, 1e300, np.inf, -np.inf,
                    np.nan, 0.49999999999999994, -0.49999999999999994, 5e-324])
    inputs["round_f8"] = np.concatenate([halves, big, (rng.random(800) - 0.5) * 600])
    inputs["round_f4"] = np.concatenate(
        [halves, [2.0**23 + 1, 8388607.5, np.nan, np.inf, -np.inf, 0.49999997], (rng.random(800) - 0.5) * 600]
    ).astype(np.float32)
    # Decimal halves that are not exact in binary, as in layer_height * n.
    inputs["decimals_f8"] = np.concatenate([
        np.arange(0, 400) * 0.04, np.arange(0, 200) * 0.08 + 0.1, (2 * np.arange(100) + 1) / 2e6,
        (2 * np.arange(100) + 1) / 2e7, -(2 * np.arange(60) + 1) / 2e12, [1e300, np.inf, -np.inf, np.nan, -0.0],
    ])
    inputs["decimals_f4"] = inputs["decimals_f8"].clip(-1e30, 1e30).astype(np.float32)
    for name in ("round_f8", "round_f4"):
        a = inputs[name]
        case("rint", [name], {}, lambda: {"values": np.rint(a), "same": np.round(a)})
        case("rintToUint8", [name], {}, lambda: {"values": np.clip(np.rint(a), 0, 255)[np.isfinite(a)].astype(np.uint8)})
        case("truncToUint8", [name], {}, lambda: {"values": np.clip(a, 0, 255)[np.isfinite(a)].astype(np.uint8)})
    with np.errstate(over="ignore"):
        for name in ("decimals_f8", "decimals_f4", "round_f8", "round_f4"):
            for decimals in (0, 1, 6, 7, 12):
                case("round", [name], {"decimals": decimals}, lambda: {"values": np.round(inputs[name], decimals)})
    for n in (0, 1, 7, 8, 9, 64, 1001):
        name = f"mask_{n}"
        inputs[name] = rng.random(n) < 0.4
        packed = np.packbits(inputs[name])
        inputs[f"packed_{n}"] = packed
        case("packbits", [name], {}, lambda: {"bits": packed})
        case("unpackbits", [f"packed_{n}"], {}, lambda: {"bits": np.unpackbits(packed)})
        for count in (0, n, n + 20):
            case("unpackbits", [f"packed_{n}"], {"count": count}, lambda: {"bits": np.unpackbits(packed, count=count)})


# --------------------------------------------------------------- more isin cases

def isin_cases() -> None:
    """The argument types and sizes of every isin() call in the original, and limits of the types."""
    rng = np.random.default_rng(20261204)
    pool = np.array([np.nan, np.inf, -np.inf, 0.0, -0.0, 5e-324, 1.0, 1.0 + 2**-52, 1e308, -1e308])
    wide = 2**53 + rng.integers(-4, 5, 400)
    inputs.update({
        # visible_region_cache.py: uint32 labels and a sorted int64 list without duplicates.
        "labels_u4": rng.integers(0, 60000, (300, 200)).astype(np.uint32),
        "many_labels_i8": np.unique(rng.integers(1, 60000, 30000)),
        "one_label_i8": np.array([1234]),
        # mesh_generators.py: int32 labels.
        "labels_i4": rng.integers(0, 50, (90, 70)).astype(np.int32),
        "border_i4": np.array([0, 3, 49], np.int32),
        # material_dynamic_match_cache.py: packed colours as uint64.
        "rgb_u8": rng.integers(0, 2**24, 4000).astype(np.uint64),
        "rgb_limits_u8": np.array([0, 2**24 - 1, 2**24, 5, 5], np.uint64),
        # gradient_group_analyzer.py (uint32 and int64), vector_layer_geometry.py, validation.py (faces).
        "codes_u4": (rng.integers(0, 30, 5000) * 70001).astype(np.uint32),
        "codes_i8": rng.integers(0, 30, 12) * 70001,
        "faces_i8": rng.integers(0, 40, (500, 3)),
        "edge_i8": np.array([7, 31]),
        # vector_mesh_spill.py: a float64 diagonal and [-1, 1].
        "diagonal_f8": np.array([-1.0, 1.0, 1.0 + 2**-52]),
        "signs_i8": np.array([-1, 1]),
        # Special values, duplicates, empty arrays and integers that float64 cannot hold.
        "special_f8": pool[rng.integers(0, len(pool), 300)],
        "special_f4": pool[rng.integers(0, 8, 300)].astype(np.float32),
        "special_test_f8": np.array([np.nan, np.nan, -0.0, np.inf, 1.0, 1.0]),
        "only_nan_f8": np.array([np.nan, np.nan]),
        "infinities_f8": np.array([np.inf, -np.inf]),
        "empty_f8": np.empty(0), "empty_i8": np.empty(0, np.int64),
        "wide_i8": np.concatenate([wide, -wide, [2**63 - 1, -(2**63)]]),
        "wide_test_i8": np.array([2**53 + 1, 2**53 + 1, -(2**53) - 1, 2**63 - 1, -(2**63)]),
        "wide_u8": (2**64 - 1 - rng.integers(0, 9, 300).astype(object)).astype(np.uint64),
        "wide_test_u8": np.array([2**64 - 1, 2**64 - 4, 0], np.uint64),
        "limits_i4": np.array([-(2**31), 2**31 - 1, 0], np.int32),
    })
    pairs = [
        ("labels_u4", "many_labels_i8"), ("labels_u4", "one_label_i8"), ("labels_u4", "empty_i8"),
        ("labels_i4", "border_i4"), ("rgb_u8", "rgb_limits_u8"), ("rgb_limits_u8", "rgb_u8"),
        ("rgb_u8", "rgb_u8"), ("codes_u4", "codes_i8"), ("faces_i8", "edge_i8"), ("diagonal_f8", "signs_i8"),
        ("special_f8", "special_test_f8"), ("special_test_f8", "special_f8"), ("special_f8", "only_nan_f8"),
        ("special_f8", "infinities_f8"), ("special_f4", "special_test_f8"), ("special_f8", "special_f4"),
        ("special_f8", "empty_f8"), ("empty_f8", "special_f8"), ("empty_i8", "empty_i8"),
        ("wide_i8", "wide_test_i8"), ("wide_test_i8", "wide_i8"), ("limits_i4", "wide_i8"),
        ("wide_i8", "limits_i4"), ("wide_u8", "wide_test_u8"), ("wide_test_u8", "wide_u8"),
    ]
    for a, b in pairs:
        case("isin", [a, b], {}, lambda: {"mask": np.isin(inputs[a], inputs[b])})


# --------------------------------------------------------------- timings

def bench() -> None:
    """One 2250 x 2250 image of packed RGB keys; the same formula is used by the web benchmark."""
    n = 2250 * 2250
    i = np.arange(n, dtype=np.uint64)
    noise = ((i * np.uint64(2654435761)) & np.uint64(0xFFFFFFFF)) >> np.uint64(8)
    for label, keys in (("24-bit noise", noise.astype(np.uint32)),
                        ("4096 colours", (noise & np.uint64(0xF0F0F0)).astype(np.uint32))):
        for name, run in (
            ("unique", lambda: np.unique(keys)),
            ("unique inverse+counts", lambda: np.unique(keys, return_inverse=True, return_counts=True)),
            ("argsort stable", lambda: np.argsort(keys, kind="stable")),
            ("argsort default", lambda: np.argsort(keys)),
        ):
            times = []
            for _ in range(3):
                start = time.perf_counter()
                result = run()
                times.append(time.perf_counter() - start)
                del result
            print(f"{label:13} {name:22} best {min(times):.3f} s  all {[round(t, 3) for t in times]}")
    print("peak RSS MiB", resource.getrusage(resource.RUSAGE_SELF).ru_maxrss >> 20, "load", os.getloadavg())


if __name__ == "__main__":
    if "--bench" in sys.argv:
        bench()
        raise SystemExit
    if "--isin" in sys.argv:
        OUT = FIXTURES / "numerics" / "sort_isin"
        isin_cases()
    else:
        one_dimensional(build_inputs())
        more_searches()
        rows()
        lexsort()
        sets_and_counts()
        rounding_and_bits()
    save_npz(OUT / "inputs.npz", **inputs)
    # One case per line keeps the file small and readable.
    lines = ",\n".join(json.dumps(c) for c in cases)
    (OUT / "cases.json").write_text(f'{{"numpy": "{np.__version__}", "cases": [\n{lines}\n]}}\n', encoding="utf-8")
    write_manifest(OUT, source="synthetic (gen_numerics_sort.py)", license="AGPL-3.0-only")
    print(len(inputs), "inputs,", len(cases), "cases")
