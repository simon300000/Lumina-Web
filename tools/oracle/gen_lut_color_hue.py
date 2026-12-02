# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/color_matching_hue_aware.py.

    tools/oracle/run.sh python tools/oracle/gen_lut_color_hue.py           # tests/fixtures/lut_color/hue.{json,npz}
    tools/oracle/run.sh python tools/oracle/gen_lut_color_hue.py --check   # the same below build/, to compare

LUTs are the shared samples in tests/fixtures/common and colours made here. The Lab values of a product LUT come
from OpenCV's uint8 Lab (lut_loader.py:125), so a and b are integers. Then hue differences can only be equal to one
limit, 45 degrees. These differences are all in the data, also as complete searches with real RGB colours. The
comparison rules are in web/test/lut_color_hue.test.ts.
"""
from __future__ import annotations

import hashlib
import math
import sys
from typing import Any, Callable

import numpy as np

from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz

deterministic()

from core.color_matching_hue_aware import HueAwareColorMatcher as Matcher

rng = np.random.default_rng(45)
arrays: dict[str, np.ndarray] = {}


def attempt(function: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"value": function()}
    except Exception as exc:
        return {"error": [type(exc).__name__, str(exc)]}


def hue(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    lab = np.stack([np.zeros(len(a)), a + 128.0, b + 128.0], axis=-1)
    return Matcher._lab_to_lch(lab)[:, 2]


# ---- hue angles of all integer a and b ----

axis = np.arange(-128, 128)
A, B = (v.ravel() for v in np.meshgrid(axis, axis, indexing="ij"))
all_hues = hue(A, B)
divisor = np.maximum(np.gcd(A, B), 1)
primitive = divisor == 1
primitive[(A == 0) & (B == 0)] = False


def at(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    return (a + 128) * 256 + b + 128


same_direction = all_hues == all_hues[at(A // divisor, B // divisor)]

# Limits other than 45 degrees: the smallest distance of any difference to the limit.
distinct = np.unique(all_hues)
nearest = {}
for limit in (20.0, 25.0, 30.0, 45.0, 50.0, 55.0, 80.0):
    targets = (distinct + limit) % 360
    right = np.searchsorted(distinct, targets) % len(distinct)
    gaps = [np.abs(Matcher._hue_diff(distinct, distinct[(right + shift) % len(distinct)]) - limit) for shift in (-2, -1, 0, 1)]
    gap = np.min(gaps, axis=0)
    nearest[str(limit)] = {"below_1e-12": int(np.sum(gap < 1e-12)), "smallest_other": float(np.min(gap[gap >= 1e-12]))}

# Directions that are exactly 45 degrees apart: (a, b) and (a - b, a + b) without its divisor.
pa, pb = A[primitive], B[primitive]
qa, qb = pa - pb, pa + pb
common = np.gcd(qa, qb)
qa, qb = qa // common, qb // common
inside = (np.abs(qa + 0.5) < 128) & (np.abs(qb + 0.5) < 128)
pairs = np.stack([pa, pb, qa, qb], axis=-1)[inside]
first, second = hue(pairs[:, 0], pairs[:, 1]), hue(pairs[:, 2], pairs[:, 3])
below = Matcher._hue_diff(first, second) < 45.0
assert np.array_equal(below, Matcher._hue_diff(second, first) < 45.0)
arrays["pairs"] = pairs.astype(np.int8)
arrays["pairs_below_45"] = below.astype(np.uint8)
sample = np.unique(np.concatenate([rng.choice(len(A), 6000, replace=False), at(axis, 0 * axis), at(0 * axis, axis), at(axis, axis)]))
arrays["angle_index"] = sample.astype(np.int32)
arrays["angle_hue"] = all_hues[sample]

# ---- searches in which one 45 degree comparison decides the result ----

RGB_COUNT = 1 << 24
rgb_of = np.full(RGB_COUNT, -1, np.int64)
for start in range(0, RGB_COUNT, 1 << 20):
    codes = np.arange(start, start + (1 << 20))
    rgb = np.stack([codes >> 16, codes >> 8 & 255, codes & 255], axis=-1).astype(np.uint8)
    lab = Matcher._rgb_to_lab(rgb).astype(np.int64)
    key = lab[:, 0] << 16 | lab[:, 1] << 8 | lab[:, 2]
    unseen = rgb_of[key] < 0
    rgb_of[key[unseen][::-1]] = codes[unseen][::-1]
keys = np.flatnonzero(rgb_of >= 0)
labs = np.stack([keys >> 16, keys >> 8 & 255, keys & 255], axis=-1)
centered = labs[:, 1:] - 128
chroma = np.sqrt((centered.astype(np.float64) ** 2).sum(axis=1))
gcds = np.maximum(np.gcd(centered[:, 0], centered[:, 1]), 1)
direction = at(centered[:, 0] // gcds, centered[:, 1] // gcds)
lch = Matcher._lab_to_lch(labs.astype(np.float64))
pool = rng.choice(len(keys), 4000, replace=False)
by_direction: dict[int, np.ndarray] = {}
order = np.argsort(direction, kind="stable")
for group in np.split(order, np.flatnonzero(np.diff(direction[order])) + 1):
    by_direction[int(direction[group[0]])] = group  # sorted by lightness


def find_search(source: int, target: int) -> tuple[int, int, int] | None:
    """An input, a colour exactly 45 degrees away, and a nearer colour that is not in the 45 degree range."""
    inputs = by_direction.get(source, np.array([], int))
    inputs = inputs[chroma[inputs] > 15.0]
    others = by_direction.get(target, np.array([], int))
    for item in inputs[[0, len(inputs) // 2, -1]] if len(inputs) else []:
        limit = max(1.0, chroma[item] * 0.3) * 0.5
        usable = others[chroma[others] > limit * 1.01]
        if len(usable) == 0:
            continue
        distances = np.sqrt(((labs[usable] - labs[item]) ** 2).sum(axis=1))
        other = usable[np.argmax(distances)]
        outside = pool[(Matcher._hue_diff(lch[pool, 2], lch[item, 2]) > 46.0) | (lch[pool, 1] < limit * 0.99)]
        near = np.sqrt(((labs[outside] - labs[item]) ** 2).sum(axis=1))
        if near.min() < distances.max():
            return int(item), int(other), int(outside[np.argmin(near)])
    return None


searches: list[list[int]] = []
results: list[int] = []
for (a, b, c, d), is_below in zip(pairs.tolist(), below.tolist()):
    p, q = int(at(np.int64(a), np.int64(b))), int(at(np.int64(c), np.int64(d)))
    for source, target in ((p, q), (q, p)):
        found = find_search(source, target)
        if found is None:
            continue
        colors = [int(rgb_of[keys[index]]) for index in found]
        values = np.array([[v >> 16, v >> 8 & 255, v & 255] for v in colors], np.uint8)
        matcher = Matcher(values[1:], Matcher._rgb_to_lab(values[1:]), hue_weight=0.5)
        result = int(matcher.match_colors_batch(values[:1], k=32)[0])
        assert result == (0 if is_below else 1)
        searches.append(values.ravel().tolist())
        results.append(result)
arrays["search_rgb"] = np.array(searches, np.uint8)
arrays["search_result"] = np.array(results, np.uint8)

# ---- complete LUTs ----


def hashed(n: int, seed: int) -> np.ndarray:
    """uint32 values, as in gen_numerics_kdtree.py."""
    x = np.arange(seed, seed + n, dtype=np.uint32)
    x = (x ^ (x >> np.uint32(15))) * np.uint32(0x85EBCA6B)
    x = (x ^ (x >> np.uint32(15))) * np.uint32(0xC2B2AE35)
    return x ^ (x >> np.uint32(16))


def bytes_of(n: int, seed: int) -> np.ndarray:
    return (hashed(n * 3, seed) >> np.uint32(24)).astype(np.uint8).reshape(-1, 3)


grid = np.minimum(np.stack(np.meshgrid(*[np.arange(17) * 16] * 3, indexing="ij"), axis=-1).reshape(-1, 3), 255).astype(np.uint8)
grays = np.repeat(np.arange(256), 3).reshape(-1, 3).astype(np.uint8)
inputs = np.concatenate([grid, grays, bytes_of(2000, 1)])
levels = np.arange(64) * 4 + 2
cube = np.stack(np.meshgrid(levels, levels, levels, indexing="ij"), axis=-1).reshape(-1, 3).astype(np.uint8)

LUTS = {name: np.load(FIXTURES / "common" / "luts" / f"{name}.npy").reshape(-1, 3) for name in ("bw", "rybw4", "cmyw6", "max8")}
made = {
    "one": np.array([[200, 30, 40]]), "two": np.array([[255, 255, 255], [0, 0, 0]]),
    "one_dark": np.array([[10, 10, 10], [250, 10, 10], [10, 250, 10], [10, 10, 250], [250, 250, 10]]),
    "no_dark": np.array([[250, 10, 10], [10, 250, 10], [10, 10, 250], [250, 250, 250]]),
    "repeated": np.repeat(bytes_of(40, 500), 4, axis=0)[rng.permutation(160)],
    "grays": np.repeat(np.arange(0, 256, 5), 3).reshape(-1, 3),
    "random": bytes_of(300, 900),
}
for name, values in made.items():
    LUTS[name] = values.astype(np.uint8)
    arrays[f"lut_{name}"] = LUTS[name]
OPTIONS = [(32, 15.0), (16, 15.0), (32, 0.0), (1, 15.0), (32, 5.0), (5, 200.0)]
matches = []
for name, lut in LUTS.items():
    assert lut.dtype == np.uint8
    for k, gate in OPTIONS if name in ("bw", "rybw4", "repeated", "random") else OPTIONS[:2]:
        matcher = Matcher(lut, Matcher._rgb_to_lab(lut), hue_weight=0.4, chroma_gate=gate)
        key = f"match_{len(matches)}"
        result = matcher.match_colors_batch(inputs, k=k)
        # Dividing the input does not change the result.
        parts = [matcher.match_colors_batch(part, k=k) for part in np.array_split(inputs, 7)]
        assert np.array_equal(result, np.concatenate(parts)) and result.dtype == np.intp
        arrays[key] = result.astype(np.uint16)
        matches.append({"lut": name, "k": k, "gate": gate, "key": key, "dark": len(matcher._dark_indices)})


def blocks(values: np.ndarray) -> str:
    """The first 8 digits of the SHA-256 of each 4096 int32 values."""
    return " ".join(hashlib.sha256(block.astype("<i4").tobytes()).hexdigest()[:8] for block in np.split(values, 64))


cubes = []
for name in ("rybw4", "cmyw6", "max8"):
    matcher = Matcher(LUTS[name], Matcher._rgb_to_lab(LUTS[name]), hue_weight=1.0)
    cubes.append({"lut": name, "blocks": blocks(matcher.match_colors_batch(cube, k=32))})

# Lab values that are not integers do not come from the product. They check the arithmetic.
floats = []
for index, scale in enumerate((1.0, 0.1, 1e-9)):
    values = Matcher._rgb_to_lab(LUTS["random"]) + (rng.random((300, 3)) - 0.5) * scale
    key = f"float_{index}"
    arrays[f"{key}_lab"] = values
    for k, gate in OPTIONS[:3]:
        matcher = Matcher(LUTS["random"], values, hue_weight=0.3, chroma_gate=gate)
        arrays[f"{key}_{len(floats)}"] = matcher.match_colors_batch(inputs[-2000:], k=k).astype(np.uint16)
        floats.append({"lab": f"{key}_lab", "k": k, "gate": gate, "key": f"{key}_{len(floats)}"})

# ---- weights ----

# The hue search and the plain search give different results for this colour.
probe_lut = np.array([[160, 160, 160], [255, 40, 40]], np.uint8)
probe = np.array([[190, 140, 140]], np.uint8)


def weights(**options: Any) -> dict[str, Any]:
    with np.errstate(invalid="ignore"):
        matcher = Matcher(probe_lut, Matcher._rgb_to_lab(probe_lut), **options)
    text = {key: str(value) if isinstance(value, float) and not math.isfinite(value) else value for key, value in options.items()}
    numbers = [float(v) for v in (matcher.w_L, matcher.w_C, matcher.w_H)]
    return {"options": text, "weights": [v if math.isfinite(v) else str(v) for v in numbers],
            "match": int(matcher.match_colors_batch(probe)[0])}


cases = [weights()]
assert cases[0]["match"] == 0 and weights(hue_weight=0.5)["match"] == 1
cases += [weights(hue_weight=float(v)) for v in (*(i / 40 for i in range(41)), -1.0, 1.5, -0.0, math.nan, math.inf, -math.inf, 1e-9)]
cases += [weights(preset=name) for name in ("classic", "mild", "balanced", "strong", "", "other")]
cases += [
    weights(preset="strong", hue_weight=0.0), weights(preset="classic", hue_weight=1.0), weights(preset="other", hue_weight=0.5),
    weights(w_L=2.0, w_C=3.0, w_H=0.5, preset="classic"), weights(w_L=2.0, w_C=3.0, preset="mild"),
    weights(w_L=1.0, w_C=1.0, w_H=1.0, hue_weight=1.0), weights(w_L=1.0, w_C=1.0, w_H=1.0 + 2e-6), weights(w_H=0.2),
    weights(w_L=0.0, w_C=1.0, w_H=1.0),
]
# The smallest hue_weight that is not treated as 0. Its neighbours differ in 1 - hue_weight.
low, high = 1e-8, 1e-6
while high - low > 2.0**-55:
    middle = (low + high) / 2
    low, high = (middle, high) if weights(hue_weight=middle)["match"] == 0 else (low, middle)
edge = 1.0 - round((1.0 - high) * 2**53) / 2**53
switch = [weights(hue_weight=edge + step * 2.0**-53) for step in range(-20, 21)]
assert {item["match"] for item in switch} == {0, 1}

# ---- errors ----

three = made["random"][:3].astype(np.uint8)
good = Matcher._rgb_to_lab(three)
bad = good.copy()
bad[1, 1] = np.nan
empty = np.zeros((0, 3))
errors = {
    "nan": attempt(lambda: Matcher(three, bad, hue_weight=0.5) and None),
    "infinite": attempt(lambda: Matcher(three, np.where(np.isnan(bad), np.inf, bad), hue_weight=0.5) and None),
    "k_0": attempt(lambda: Matcher(three, good, hue_weight=0.5).match_colors_batch(three, k=0).tolist()),
    "empty_lut": attempt(lambda: Matcher(empty, empty, hue_weight=0.5).match_colors_batch(three).tolist()),
    "empty_lut_plain": attempt(lambda: Matcher(empty, empty).match_colors_batch(three).tolist()),
    "empty_input": attempt(lambda: Matcher(three, good, hue_weight=0.5).match_colors_batch(empty.astype(np.uint8)).tolist()),
    "empty_input_plain": attempt(lambda: Matcher(three, good).match_colors_batch(empty.astype(np.uint8)).tolist()),
}

out = (DATA if "--check" in sys.argv[1:] else FIXTURES) / "lut_color"
save_npz(out / "hue.npz", **arrays)
save_json(out / "hue.json", {
    "directions": {"equal": bool(same_direction.all()), "hues": len(distinct), "nearest": nearest},
    "pairs": {"count": len(pairs), "below": int(below.sum())},
    "searches": {"count": len(results), "below": results.count(0)},
    "inputs": len(inputs),
    "matches": matches,
    "cubes": cubes,
    "floats": floats,
    "weights": cases,
    "switch": switch,
    "errors": errors,
    "error_lut": three.tolist(),
})
print(len(pairs), "pairs,", len(results), "searches,", len(matches), "matches;", "same hue for a direction:", same_direction.all())
print(nearest)
