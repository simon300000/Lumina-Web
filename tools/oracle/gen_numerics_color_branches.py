# SPDX-License-Identifier: AGPL-3.0-only
"""More reference data for web/src/lib/color_diff.ts: hue branches and choices that depend on Delta E 2000.

    tools/oracle/run.sh python tools/oracle/gen_numerics_color_branches.py

Added after the first colour port failed (row 7710 of delta_e, see the history of color_diff.ts) and after the
macOS math library was measured, but before any result of the new port was seen. The older files in
tests/fixtures/numerics/color/ are not changed. Every expected value is from the original code on macOS arm64:
colormath 3.0.0 with NumPy 2.5.5, and Lumina-Layers' own LUT functions.

Writes tests/fixtures/numerics/color_branches/:
  cases.npz   <group>.{in,hues,flags,delta}: two Labs; both hues in degrees (0 to 360); `|h1 - h2| > 180` and
              `h2 > h1`; and Delta E. Also the inputs of the LUT functions and Labs that are close to a rounding
              boundary of `int(round(clamped * 255))`
  cases.json  the results of the LUT functions, and `known_differences`: every row in which the same original code
              takes another branch if only its atan2 is replaced by the correctly rounded one (exact_atan2.py).
              A port with a correctly rounded atan2 must fail in exactly these rows. They are failures, not
              allowed differences.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np

setattr(np, "asscalar", lambda a: a.item())  # the same patch upstream applies

from colormath import color_diff_matrix  # noqa: E402
from colormath.color_conversions import convert_color  # noqa: E402
from colormath.color_diff import delta_e_cie2000  # noqa: E402
from colormath.color_objects import LabColor, sRGBColor  # noqa: E402
from exact_atan2 import exact_atan2  # noqa: E402
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest  # noqa: E402

OUT = FIXTURES / "numerics" / "color_branches"
rng = np.random.default_rng(20261207)
arrays: dict[str, np.ndarray] = {}
known: list[dict[str, Any]] = []
groups: list[dict[str, Any]] = []


class RecordingNumpy:
    """NumPy for colormath's matrix module, which records its two hue angles and can replace atan2."""

    def __init__(self, exact: bool) -> None:
        self.exact = exact
        self.degrees_results: list[float] = []

    def __getattr__(self, name: str) -> Any:
        return getattr(np, name)

    def arctan2(self, y: Any, x: Any) -> Any:
        if not self.exact:
            return np.arctan2(y, x)
        return np.vectorize(exact_atan2, otypes=[np.float64])(y, x)[()]

    def degrees(self, angle: Any) -> Any:
        result = np.degrees(angle)
        self.degrees_results.append(float(np.asarray(result).reshape(-1)[0]))
        return result


def evaluate(row: tuple[float, ...], exact: bool = False) -> tuple[list[float], list[bool], float]:
    recorder = RecordingNumpy(exact)
    color_diff_matrix.numpy = recorder
    try:
        with np.errstate(all="ignore"):
            delta = float(delta_e_cie2000(LabColor(*row[:3]), LabColor(*row[3:])))
    finally:
        color_diff_matrix.numpy = np
    if not exact:
        with np.errstate(all="ignore"):
            plain = float(delta_e_cie2000(LabColor(*row[:3]), LabColor(*row[3:])))
        assert plain == delta or (math.isnan(plain) and math.isnan(delta)), "recording changed the result"
    assert len(recorder.degrees_results) == 2
    h1, h2 = (h + (h < 0) * 360 for h in recorder.degrees_results)
    return [h1, h2], [abs(h1 - h2) > 180, h2 > h1], delta


def add(name: str, rows: list[tuple[float, ...]]) -> None:
    hues, flags, delta = [], [], []
    different = 0
    for index, row in enumerate(rows):
        row = tuple(float(v) for v in row)
        h, f, d = evaluate(row)
        _exact_h, exact_f, exact_d = evaluate(row, exact=True)
        hues.append(h)
        flags.append(f)
        delta.append(d)
        if exact_f != f:
            different += 1
            known.append({"group": name, "row": index, "macos_flags": f, "exact_flags": exact_f,
                          "macos_delta": d, "exact_delta": exact_d})
    arrays[f"{name}.in"] = np.array(rows, np.float64).reshape(-1, 6)
    arrays[f"{name}.hues"] = np.array(hues)
    arrays[f"{name}.flags"] = np.array(flags, np.uint8)
    arrays[f"{name}.delta"] = np.array(delta)
    groups.append({"name": name, "n": len(rows), "over_180": int(sum(f[0] for f in flags)), "known_differences": different})


def opposite(kind: str, step: int) -> tuple[float, ...]:
    while True:
        a, b = (float(v) for v in (rng.integers(-100, 101, 2) if kind == "integers"
                                   else rng.uniform(-100, 100, 2).astype(np.float32)))
        if a and b:
            break
    scale = float(rng.choice([0.25, 0.5, 1.0, 2.0]))
    a2, b2 = -a * scale, -b * scale
    for _ in range(abs(step)):
        b2 = math.nextafter(b2, math.inf if step > 0 else -math.inf)
    l1, l2 = (float(v) for v in rng.uniform(0, 100, 2))
    return (l1, a, b, l2, a2, b2)


def hue_groups() -> None:
    add("row_7710", [(200, 300, 400, -50, -300, -400), (-50, -300, -400, 200, 300, 400),
                     (50, 30, 40, 60, -30, -40), (50, 3, 4, 60, -3, -4), (50, 30, 40, 60, -15, -20),
                     (50, 30, 40, 60, -60, -80), (50, -30, 40, 60, 30, -40), (50, 40, 30, 60, -40, -30)])
    add("integers_opposite", [opposite("integers", 0) for _ in range(600)])
    add("float32_opposite", [opposite("float32", 0) for _ in range(600)])
    add("opposite_steps", [opposite("float32", int(rng.choice([-2, -1, 1, 2]))) for _ in range(600)])
    # Every case in a larger search in which the two kinds of atan2 take different branches.
    found = []
    for i in range(12_000):
        row = opposite("integers" if i % 2 else "float32", (0, 0, -2, -1, 1, 2)[i % 6])
        if evaluate(row)[1][0] != evaluate(row, exact=True)[1][0]:
            found.append(row)
    add("counterexamples", found)
    groups[-1]["searched"] = 12_000

    directions = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)]
    add("exact_angles", [(50, r1 * x1, r1 * y1, 60, r2 * x2, r2 * y2) for x1, y1 in directions for x2, y2 in directions
                         for r1, r2 in ((1, 1), (50, 20))])
    # Hues on both sides of 0 and 360 degrees, with both zeros.
    small = [0.0, -0.0, 5e-324, -5e-324, 1e-300, -1e-300, 1e-17, -1e-17, 1e-9, -1e-9]
    add("around_zero", [(50, 40, b1, 60, a2, b2) for b1 in small for b2 in small for a2 in (25.0, -25.0)])
    zeros = [0.0, -0.0]
    add("zero_chroma", [(50, a1, b1, 60, a2, b2) for a1 in zeros for b1 in zeros for a2 in (*zeros, 20.0, -20.0)
                        for b2 in (*zeros, 20.0, -20.0)]
        + [(50, 1e-300, 0, 50, -1e-300, 0), (50, 5e-324, 5e-324, 50, -5e-324, -5e-324), (0, 0, 0, 100, 0, 0)])
    # The same direction, exactly and one step away: which hue is greater.
    same = []
    for i in range(300):
        l1, a, b, l2, a2, b2 = opposite("integers" if i % 2 else "float32", (0, -1, 1)[i % 3])
        same.append((l1, a, b, l2, -a2, -b2))
    add("same_direction", same)
    add("not_finite", [tuple(v if j == i else base[j] for j in range(6)) for base in ((50, 10, 20, 60, -10, -20),)
                       for i in range(6) for v in (math.nan, math.inf, -math.inf)])


def old_references() -> None:
    """The known differences in delta_e of the older file. Its values are only read, and must still be the same."""
    with np.load(FIXTURES / "numerics" / "color" / "cases.npz", allow_pickle=False) as old:
        rows, expected = old["delta_e_in"], old["delta_e_out"][:, 0]
    different = over = 0
    for index, (row, value) in enumerate(zip(rows.tolist(), expected.tolist())):
        _h, flags, delta = evaluate(tuple(row))
        assert delta == value or (math.isnan(delta) and math.isnan(value)), f"old reference {index} changed"
        _exact_h, exact_flags, exact_delta = evaluate(tuple(row), exact=True)
        over += flags[0]
        if exact_flags != flags:
            different += 1
            known.append({"group": "delta_e", "row": index, "macos_flags": flags, "exact_flags": exact_flags,
                          "macos_delta": delta, "exact_delta": exact_delta})
    groups.append({"name": "delta_e", "n": len(rows), "over_180": over, "known_differences": different,
                   "file": "color/cases.npz"})


def lab_of(rgb: np.ndarray) -> LabColor:
    return convert_color(sRGBColor(*(float(v) / 255.0 for v in rgb)), LabColor)


def lut_functions() -> dict[str, Any]:
    from core.lut_merger import LUTMerger

    folder = FIXTURES / "common" / "luts"
    luts = {}
    for name in ("bw", "rybw4", "cmyw4"):
        path = folder / f"{name}.npy"
        if path.exists():
            luts[name] = np.load(path, allow_pickle=False).reshape(-1, 3).astype(np.uint8)[:240]
    assert len(luts) >= 2, "missing shared LUT samples"
    names = list(luts)
    entries = []
    for index, name in enumerate(names):
        rgb = luts[name]
        rows = np.arange(len(rgb))
        stacks = np.stack([np.full(len(rgb), index), rows // 64, rows // 8 % 8, rows % 8, rows % 2], axis=1).astype(np.int32)
        arrays[f"lut.{name}.rgb"], arrays[f"lut.{name}.stacks"] = rgb, stacks
        entries.append((rgb, stacks, "test"))

    # A Delta E that decides in the first comparison of two different colours, and thresholds on both sides of it.
    # Equality itself is not tested: it depends on the last bit of all functions, not only on atan2.
    all_rgb = np.unique(np.concatenate([e[0] for e in entries]), axis=0)
    labs = [lab_of(rgb) for rgb in all_rgb[:60]]
    values = sorted(delta_e_cie2000(p, q) for i, p in enumerate(labs) for q in labs[:i])
    edges = [v for v in values if 1.0 < v < 8.0]
    edges = [edges[0], edges[len(edges) // 2], edges[-1]]
    thresholds = [0.0, 0.5, 1.0, 2.0, 3.0, 5.0, 10.0] + [e + d for e in edges for d in (-2e-9, 2e-9)]
    merges = []
    for threshold in thresholds:
        rgb, stacks, stats = LUTMerger.merge_luts(entries, dedup_threshold=threshold)
        key = f"merge.{len(merges)}"
        arrays[f"{key}.rgb"], arrays[f"{key}.stacks"] = rgb, stacks
        merges.append({"key": key, "threshold": threshold, "exact_dupes": int(stats["exact_dupes"]),
                       "similar_removed": int(stats["similar_removed"]), "total_after": int(stats["total_after"])})

    # compare_luts_by_recipe() rounds each Delta E to 6 decimals, then sorts. Equal pairs give ties.
    base = luts[names[-1]]
    other = np.clip(base.astype(np.int32) + rng.integers(-12, 13, base.shape), 0, 255).astype(np.uint8)
    other[::5] = base[::5]
    base = base.copy()
    for start in (3, 60, 120):
        base[start + 20:start + 26], other[start + 20:start + 26] = base[start:start + 6], other[start:start + 6]
    # The recipes are in ascending order, so the list is in the order of the rows before it is sorted by Delta E.
    rows = np.arange(len(base))
    stacks = np.stack([rows // 64, rows // 8 % 8, rows % 8], axis=1).astype(np.int32)
    arrays["compare.a"], arrays["compare.b"] = base, other
    compared = LUTMerger.compare_luts_by_recipe(base, stacks, other, stacks, top_n=len(base))
    assert [tuple(d["recipe_key"]) for d in compared["worst_diffs"]] != [tuple(s) for s in stacks.tolist()]
    row_of = {tuple(s): i for i, s in enumerate(stacks.tolist())}
    return {
        "lut_names": names, "merges": merges,
        "compare": {"stats": compared["stats"],
                    "order": [row_of[tuple(d["recipe_key"])] for d in compared["worst_diffs"]],
                    "delta_e00": [d["delta_e00"] for d in compared["worst_diffs"]]},
    }


def rounding_boundaries() -> None:
    """Labs, as float32 like the LUT import, whose colour is closest to a boundary of the rounding to uint8."""
    labs = np.column_stack([rng.uniform(0, 100, 20_000), rng.uniform(-80, 80, 20_000), rng.uniform(-80, 80, 20_000)])
    labs = labs.astype(np.float32)
    closest, result = [], []
    for lab in labs.tolist():
        rgb = convert_color(LabColor(*lab), sRGBColor)
        scaled = [c * 255 for c in (rgb.clamped_rgb_r, rgb.clamped_rgb_g, rgb.clamped_rgb_b)]
        inside = [abs(s - math.floor(s) - 0.5) for s in scaled if 0 < s < 255]
        closest.append(min(inside, default=1.0))
        result.append([max(0, min(255, int(round(s)))) for s in scaled])
    chosen = np.argsort(closest, kind="stable")[:300]
    arrays["rgb8.lab"] = labs[chosen].astype(np.float64)
    arrays["rgb8.rgb"] = np.array(result, np.uint8)[chosen]
    arrays["rgb8.distance"] = np.array(closest)[chosen]


def main() -> None:
    deterministic()
    hue_groups()
    old_references()
    lut = lut_functions()
    rounding_boundaries()
    save_npz(OUT / "cases.npz", **arrays)
    # JSON has no NaN. Non-finite values are stored as text.
    text = [{k: (repr(v) if isinstance(v, float) and not math.isfinite(v) else v) for k, v in item.items()} for item in known]
    save_json(OUT / "cases.json", {"groups": groups, "known_differences": text, **lut})
    write_manifest(OUT, source="synthetic, and tests/fixtures/common/luts (gen_common.py)", license="AGPL-3.0-only")
    for group in groups:
        print(group)
    print(len(known), "known differences;", lut["lut_names"], [(m["threshold"], m["total_after"]) for m in lut["merges"]])
    print("closest to a uint8 boundary:", arrays["rgb8.distance"][0])


if __name__ == "__main__":
    main()
