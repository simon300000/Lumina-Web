# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/color_merger.py.

    tools/oracle/run.sh python tools/oracle/gen_lut_color_merger.py           # tests/fixtures/lut_color/merger.json
    tools/oracle/run.sh python tools/oracle/gen_lut_color_merger.py --check   # the same below build/, to compare

Palettes are made from fixed seeds. Lab values come from _rgb_to_lab of the /merge-colors route, the only product
code that calculates distances. The comparison rules are in web/test/lut_color_merger.test.ts.
"""
from __future__ import annotations

import logging
import math
import sys
from typing import Any, Callable

import numpy as np

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

from api.routers.converter.replace import _rgb_to_lab
from core.color_merger import ColorMerger

EXTRA = ("event", "palette_count", "low_usage_count", "source_hex")
records: list[list[Any]] = []


class Capture(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        fields = {name: getattr(record, name) for name in EXTRA if hasattr(record, name)}
        records.append([record.levelname, record.getMessage(), fields])


logger = logging.getLogger("core.color_merger")
logger.setLevel(logging.INFO)
logger.handlers = [Capture()]
logger.propagate = False

merger = ColorMerger(_rgb_to_lab)
rng = np.random.default_rng(20261202)


def attempt(function: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"value": function()}
    except Exception as exc:
        return {"error": [type(exc).__name__, str(exc)]}


def number(value: float) -> float | str:
    return value if math.isfinite(value) else str(value)


def entry(color: tuple[int, ...], percentage: float) -> dict[str, Any]:
    return {"hex": "#%02x%02x%02x" % tuple(color), "color": color, "percentage": percentage}


def palette_of(colors: list[tuple[int, ...]], counts: list[int]) -> list[dict[str, Any]]:
    """The same order and rounding as extract_color_palette()."""
    total = sum(counts)
    order = np.argsort(-np.asarray(counts), kind="stable")
    return [entry(colors[i], round(counts[i] / total * 100, 2)) for i in order]


def random_palette(size: int, spread: int) -> list[dict[str, Any]]:
    centers = rng.integers(0, 256, (max(1, size // 4), 3))
    colors: dict[tuple[int, ...], int] = {}
    while len(colors) < size:
        center = centers[rng.integers(len(centers))]
        color = np.clip(center + rng.integers(-spread, spread + 1, 3), 0, 255)
        colors[tuple(int(v) for v in color)] = int(rng.choice([1, 2, 3, 5, 8, 40, 300, 2000, 9000]))
    return palette_of(list(colors), list(colors.values()))


def build(palette: list[dict[str, Any]], threshold: float, max_distance: float) -> dict[str, Any]:
    records.clear()
    merge_map = merger.build_merge_map(palette, threshold, max_distance)
    quality = merger.calculate_quality_metric(palette, [], merge_map)
    return {
        "palette": [f"{e["hex"]} {e["percentage"]!r}" for e in palette],
        "threshold": number(threshold), "max_distance": number(max_distance),
        "map": list(merge_map.items()), "quality": quality, "rounded": round(quality, 2), "logs": list(records),
    }


def exact_distances() -> list[tuple[tuple[int, ...], tuple[int, ...], int]]:
    """Colour pairs whose distance is exactly one of the limits."""
    colors = rng.integers(0, 256, (20000, 3)).astype(np.uint8)
    lab = _rgb_to_lab(colors).astype(np.int64)
    found = []
    for limit in (5, 10, 15, 20, 25, 50):
        count = 0
        for i in range(0, 4000, 7):
            near = np.flatnonzero(((lab - lab[i]) ** 2).sum(axis=1) == limit * limit)
            if len(near):
                found.append((tuple(map(int, colors[i])), tuple(map(int, colors[near[0]])), limit))
                count += 1
                if count == 4:
                    break
    return found


def apply(image: list[Any], merge_map: list[list[str]]) -> dict[str, Any]:
    pixels = np.array(image, dtype=np.uint8)
    before = pixels.copy()

    def run() -> Any:
        result = merger.apply_color_merging(pixels, dict(merge_map))
        assert result is not pixels and np.array_equal(before, pixels) and result.dtype == np.uint8
        return result.tolist()

    return {"image": image, "map": merge_map, "result": attempt(run)}


pairs = [tuple(tuple(int(v) for v in rng.integers(0, 256, 3)) for _ in range(2)) for _ in range(500)]
pairs += [((0, 0, 0), (255, 255, 255)), ((9, 9, 9), (9, 9, 9)), ((0, 0, 0), (0, 0, 1)), ((255, 0, 0), (0, 255, 255))]

builds = []
for number_of_colors in (2, 3, 8, 16, 64):
    for spread in (3, 12, 60):
        for threshold, limit in ((0.5, 20.0), (0.1, 5.0), (5.0, 50.0), (1.25, 12.5)):
            builds.append(build(random_palette(number_of_colors, spread), threshold, limit))
for threshold in (-1.0, 0, 1, 5, 6, math.nan, math.inf, -math.inf):
    builds.append(build(random_palette(20, 10), threshold, 20.0))
for limit in (-1.0, 0, 5, 20, 50, 51, math.nan, math.inf, -math.inf):
    builds.append(build(random_palette(20, 10), 1.0, limit))
for first, second, limit in exact_distances():
    for max_distance in (limit, math.nextafter(limit, 0), math.nextafter(limit, 99)):
        builds.append(build([entry(first, 99.7), entry(second, 0.3)], 0.5, max_distance))
grays = [(v, v, v) for v in (100, 101, 102, 104, 110)]
builds += [
    build([], 0.5, 20.0), build([entry((1, 2, 3), 0.1)], 0.5, 20.0),
    build([entry(c, 0.4) for c in grays], 0.5, 20.0),  # every colour is below the limit
    build([entry(c, 0.5) for c in grays], 0.5, 20.0),  # none is, at exactly the limit
    # Integer and zero percentages.
    build([entry((200, 0, 0), 100), entry((201, 0, 0), 0)], 0.5, 20.0),
    build([entry((200, 0, 0), 99), entry((0, 0, 200), 1), entry((205, 0, 0), 1)], 2, 20),
]
# Equal distances: the higher percentage wins, then the first entry. Candidates with equal Lab values tie exactly.
lab_groups: dict[tuple[int, ...], list[tuple[int, ...]]] = {}
dark = np.stack(np.meshgrid(*[np.arange(64, dtype=np.uint8)] * 3, indexing="ij"), axis=-1).reshape(-1, 3)
for color, lab in zip(dark.tolist(), _rgb_to_lab(dark).tolist()):
    lab_groups.setdefault(tuple(lab), []).append(tuple(color))
groups = [group for group in lab_groups.values() if len(group) >= 4][::40][:12]
for group in groups:
    for shares in ((30.0, 40.0, 29.7), (40.0, 30.0, 29.7), (33.0, 33.0, 33.0), (20.0, 35.5, 35.5)):
        for source_at in (0, 2, 3):
            palette = [entry(color, share) for color, share in zip(group[1:4], shares)]
            palette.insert(source_at, entry(group[0], 0.3))
            builds.append(build(palette, 0.5, 20.0))
assert len(groups) == 12

low = [entry((1, 1, 1), 1.0), entry((2, 2, 2), 2.0), entry((1, 1, 1), 3.0)]
lookups = [
    {"source": source, "excluded": excluded, "target": merger.find_merge_target(source, low, 20.0, set(excluded))}
    for source, excluded in [("#010101", []), ("#010101", ["#020202"]), ("#030303", []), ("#020202", []), ("#020202", ["#020202"])]
]

PIXELS = [[[255, 0, 0], [254, 0, 0], [1, 2, 3]], [[0, 0, 255], [254, 0, 0], [171, 205, 239]]]
applied = [apply(PIXELS, m) for m in (
    [], [["#fe0000", "#ff0000"]], [["#fe0000", "#ff0000"], ["#ff0000", "#0000ff"], ["#0000ff", "#fe0000"]],
    [["ABCDEF", "##010203"], ["#010203ff", "#1_2030"]], [["#000000", "#ffffff"]], [["", "#ffffff"]], [["#fff", "#000000"]],
    [["#ff0000", "#12345"]], [["#ff00", "#000000"]], [["#gg0000", "#000000"]], [["#ff0000", "red"]],
    [["#fe0000", "# 1 2+3"]], [["#fe0000", "#-10000"]], [["#000000", "#-10000"]], [["#-10000", "#ffffff"]],
    [["#fe0000", "#\U0001F60000000"]],
)]
applied += [apply([], []), apply([[[7, 8, 9]]], [["#070809", "#090807"]])]

three = [entry((250, 0, 0), 0.3), entry((255, 0, 0), 50.0), entry((0, 0, 255), 49.7), entry((255, 255, 0), 0.0)]
names = [e["hex"] for e in three]
quality_maps = [
    [], [[names[0], names[1]]], [[names[0], names[2]]], [[names[2], names[1]], [names[0], names[1]]],
    [[names[3], names[2]]], [[names[3], names[2]], [names[0], names[1]]], [[names[1], names[1]]],
    [["#123456", names[1]]], [[names[0], "#123456"]],
]
quality = [
    {"map": m, "result": attempt(lambda: merger.calculate_quality_metric(three, [], dict(m)))} for m in quality_maps
]

save_json((DATA if "--check" in sys.argv[1:] else FIXTURES) / "lut_color" / "merger.json", {
    "distances": [f"{entry(a, 0)["hex"]} {entry(b, 0)["hex"]} {merger.calculate_color_distance(a, b)!r}" for a, b in pairs],
    "distance_errors": [[a, attempt(lambda: merger.calculate_color_distance(a, (0, 0, 0)))]
                        for a in ((256, 0, 0), (0, -1, 0), (0, 0, 1000))],
    "builds": builds,
    "lookups": {"palette": [f"{e["hex"]} {e["percentage"]!r}" for e in low], "cases": lookups},
    "applied": applied,
    "quality": {"palette": [f"{e["hex"]} {e["percentage"]!r}" for e in three], "cases": quality},
})
print(len(pairs), "distances,", len(builds), "merge maps,", len(applied), "images,", len(quality), "quality values")
