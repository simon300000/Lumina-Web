# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/api/visible_region_cache.ts and selection_state.ts.

    tools/oracle/run.sh python tools/oracle/gen_converter_selection.py [--data]

Every input is made here from formulas. Writes tests/fixtures/converter-selection/ or, with --data,
converter-selection/ in the data directory of the run:
  arrays.npz   input arrays, and expected arrays of up to 2048 elements
  cases.json   images, caches (from upstream), and one list of cases per group
A case has ``fn``, ``args`` and either ``value`` or ``error`` ([class, str(exc)]). In the JSON, an array
is {"array": key} or {"dtype", "shape", "sha256"}, and a float that JSON cannot hold is {"float": text}.
Contours with more than 16 points are stored as counts and a SHA-256.

The ``delta_e`` group has the real results of core.color_similarity and the selections they lead to.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import sys
import threading
from typing import Any, Callable

import numpy as np
from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from api import selection_state as sel  # noqa: E402
from api import visible_region_cache as vrc  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from core import color_similarity as similarity  # noqa: E402
from core.material_color_solver import rgb_to_lab  # noqa: E402

OUT = (DATA if "--data" in sys.argv[1:] else FIXTURES) / "converter-selection"
arrays: dict[str, np.ndarray] = {}
array_keys: dict[str, str] = {}
groups: dict[str, list[dict[str, Any]]] = {}


# ----------------------------------------------------------------------------- encoding

def store_array(value: np.ndarray) -> dict[str, Any]:
    digest = array_digest(value)
    if digest not in array_keys:
        array_keys[digest] = f"a{len(arrays)}"
        arrays[array_keys[digest]] = np.ascontiguousarray(value).reshape(value.shape).copy()
    return {"array": array_keys[digest]}


def enc(value: Any, *, as_input: bool = False) -> Any:
    if isinstance(value, np.ndarray):
        if as_input or value.size <= 2048:
            return store_array(value)
        return {"dtype": str(value.dtype), "shape": list(value.shape), "sha256": array_digest(value)}
    if isinstance(value, float) and not math.isfinite(value):
        return {"float": repr(value)}
    if isinstance(value, dict):
        return {str(k): enc(v, as_input=as_input) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [enc(v, as_input=as_input) for v in value]
    if isinstance(value, np.generic):
        return value.item()
    return value


def enc_contours(contours: list[list[list[float]]]) -> Any:
    points = sum(len(loop) for loop in contours)
    if points <= 16:
        return contours
    digest = hashlib.sha256(np.asarray([len(loop) for loop in contours], dtype="<i8").tobytes())
    for loop in contours:
        digest.update(np.asarray(loop, dtype="<f8").tobytes())
    return {"loops": len(contours), "points": points, "sha256": digest.hexdigest()}


def enc_components(components: dict[int, dict[str, Any]]) -> Any:
    rows = [
        [label, c["region_id"], c["color_hex"], c["pixel_count"], c["bbox"], c["anchor"]]
        for label, c in components.items()
    ]
    if len(rows) <= 12:
        return rows
    text = "\n".join(json.dumps(row, separators=(",", ":")) for row in rows)
    return {"count": len(rows), "sha256": hashlib.sha256(text.encode()).hexdigest()}


def enc_cache(cache: dict[str, Any]) -> dict[str, Any]:
    assert all(c["contours"] is None for c in cache["components"].values())
    return {
        "generation": cache["generation"],
        "width": cache["width"],
        "height": cache["height"],
        "pixel_scale": enc(cache["pixel_scale"]),
        "label_map": enc(cache["label_map"]),
        "components": enc_components(cache["components"]),
        **({"partial": cache["partial"]} if "partial" in cache else {}),
    }


def enc_summary(summary: dict[str, Any]) -> dict[str, Any]:
    result = {**summary, "contours": enc_contours(summary["contours"])}
    if len(summary["components"]) > 6:
        text = json.dumps(summary["components"], separators=(",", ":"))
        result["components"] = {"count": len(summary["components"]),
                                "sha256": hashlib.sha256(text.encode()).hexdigest()}
    return result


def outcome(call: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"value": call()}
    except Exception as exc:  # noqa: BLE001 - the class and text are the reference
        return {"error": [type(exc).__name__, str(exc)]}


def add(group: str, fn: str, args: dict[str, Any], call: Callable[[], Any]) -> dict[str, Any]:
    case = {"fn": fn, "args": enc(args, as_input=True), **outcome(call)}
    groups.setdefault(group, []).append(case)
    return case


# ----------------------------------------------------------------------------- images

PALETTE = {
    "A": (255, 0, 0), "B": (0, 0, 255), "C": (0, 255, 0), "D": (0, 0, 1), "E": (254, 254, 254),
    "F": (128, 0, 0), ".": (0, 0, 255), "Z": (0, 0, 0),
}


def drawing(*rows: str) -> dict[str, Any]:
    """'.' is background with the colour of B; Z is solid black."""
    rgb = np.array([[PALETTE[c] for c in row] for row in rows], dtype=np.uint8)
    solid = np.array([[c != "." for c in row] for row in rows], dtype=bool)
    return {"matched_rgb": rgb, "mask_solid": solid}


def pattern(height: int, width: int, colors: int, background: int = 0) -> dict[str, Any]:
    """Irregular areas of `colors` colours. Every `background`-th value is background."""
    y, x = np.mgrid[0:height, 0:width].astype(np.int64)
    values = (x * x * 7 + y * y * 13 + x * y * 5 + (x // 3) * 11 + (y // 4) * 17) % 1009
    index = values % colors
    rgb = np.stack([(index * 37) % 256, (index * 91 + 5) % 256, (index * 151 + 9) % 256], axis=2)
    solid = np.ones((height, width), dtype=bool) if not background else values % background != 0
    return {"matched_rgb": rgb.astype(np.uint8), "mask_solid": solid}


PAINT = drawing(
    "AAABBBBBCCCCDDDD",
    "AAABEEEBCCCC..DD",
    "AABBEAEBBCCC.D.D",
    "BBBBEEEBBBCC..DD",
    "B.BBBBBBBAACDDDD",
    "BB.BFBFBBAACCCCC",
    "BBBBBFBBBBBCZZZC",
    "ABABABABBBBCZ.ZC",
    "BABABABAB.BCZZZC",
    "EEEEEEEEE..CCCCC",
    "EBBBBBBBE.A.A.A.",
    "EEEEEEEEEA.A.A.A",
)
IMAGES: dict[str, dict[str, Any]] = {
    "paint": {**PAINT, "target_w": 16, "target_width_mm": 40.5},
    "unit": drawing("AABZ", "AABZ", "ZZZA"),
    "one": {**drawing("A"), "target_w": 1, "target_width_mm": 0.1},
    "one_background": drawing("."),
    "row": {**drawing("AAB.BBABA"), "target_width_mm": 3},
    "column": {**drawing(*"AAB.BBABA"), "target_w": 3},
    "diagonal": drawing("A.A.", ".A.A", "A.A.", "AABB"),
    "rings": drawing(
        "AAAAAAAAA", "ABBBBBBBA", "ABAAAAABA", "ABABBBABA", "ABAB.BABA",
        "ABABBBABA", "ABAAAAABA", "ABBBBBBBA", "AAAAAAAAA"),
    "full": drawing("CCCC", "CCCC", "CCCC"),
    "background": drawing("...", "..."),
    "edges": drawing("ABBBA", "BZZZB", "BZ.ZB", "BZZZB", "ABBBA"),
    "holes": drawing(
        "EEEEEEE", "E.E.E.E", "EEEEEEE", "E..E..E", "E.EEE.E", "EE.E.EE", "EEEEEEE"),
    "pattern": {**pattern(40, 53, 5, 11), "target_w": 53, "target_width_mm": 7.77},
    "many_colors": pattern(48, 64, 251, 17),
    "noise": pattern(300, 260, 2),
}
IMAGES["rgba"] = {
    **PAINT,
    "matched_rgb": np.dstack([PAINT["matched_rgb"], (np.arange(192) % 256).reshape(12, 16)]).astype(np.uint8),
}
IMAGES["int16"] = {
    "matched_rgb": (PAINT["matched_rgb"].astype(np.int16) - 512),
    "mask_solid": PAINT["mask_solid"].astype(np.int64) * -7,
}
IMAGES["int64"] = {
    "matched_rgb": PAINT["matched_rgb"].astype(np.int64) + 256 * 2**33,
    "mask_solid": PAINT["mask_solid"].astype(np.uint8) * 128,
}
IMAGES["float64"] = {
    "matched_rgb": np.minimum(PAINT["matched_rgb"] + 0.75, 255.0),
    "mask_solid": np.where(PAINT["mask_solid"], np.nan, -0.0),
}
IMAGES["zero_height"] = {
    "matched_rgb": np.zeros((0, 4, 3), dtype=np.uint8), "mask_solid": np.zeros((0, 4), dtype=bool)}
IMAGES["zero_width"] = {
    "matched_rgb": np.zeros((4, 0, 3), dtype=np.uint8), "mask_solid": np.zeros((4, 0), dtype=bool)}
IMAGES["shades"] = {
    "matched_rgb": np.array([
        [[190 + 3 * (x % 5), 60 + 4 * y, 70 + 5 * ((x * y) % 4)] for x in range(9)] for y in range(8)
    ], dtype=np.uint8),
    "mask_solid": np.array([[(x * 5 + y * 3) % 13 != 0 for x in range(9)] for y in range(8)]),
}
IMAGES["grays"] = {
    "matched_rgb": np.array([
        [[v, v, v] if y == 0 else [v, 255 - v, 128] for v in range(0, 256, 15)] for y in range(2)
    ], dtype=np.uint8),
    "mask_solid": np.ones((2, 18), dtype=bool),
}

CACHES = {name: vrc.build_visible_region_component_cache(image, generation=3) for name, image in IMAGES.items()}
# A damaged cache: one pixel has a label without a component.
GAP = copy.deepcopy(CACHES["unit"])
GAP["label_map"][0, 3] = 99
CACHES["gap"] = GAP


def cache_rows(cache: dict[str, Any]) -> np.ndarray:
    assert list(cache["components"]) == list(range(1, len(cache["components"]) + 1))
    rows = [[int(c["color_hex"][1:], 16), c["pixel_count"], *c["bbox"], *c["anchor"]]
            for c in cache["components"].values()]
    return np.array(rows, dtype=np.int32).reshape(-1, 8)


def mask_of(shape: tuple[int, int], rule: Callable[[int, int], bool]) -> np.ndarray:
    return np.array([[rule(y, x) for x in range(shape[1])] for y in range(shape[0])], dtype=bool).reshape(shape)


# ----------------------------------------------------------------------------- build and detect

for name, image in IMAGES.items():
    add("build", "build", {"image": name, "generation": 3},
        lambda image=image: enc_cache(vrc.build_visible_region_component_cache(image, generation=3)))
    # Fortran order and strides must not matter, and the input must not change.
    for variant in (np.asfortranarray, lambda a: np.repeat(a, 2, axis=0)[::2], lambda a: a[::-1][::-1]):
        views = {**image, "matched_rgb": variant(image["matched_rgb"]), "mask_solid": variant(image["mask_solid"])}
        before = views["matched_rgb"].copy(), views["mask_solid"].copy()
        other = vrc.build_visible_region_component_cache(views, generation=3)
        assert enc_cache(other) == enc_cache(CACHES[name])
        assert np.array_equal(before[0], views["matched_rgb"])
        assert np.array_equal(before[1], views["mask_solid"], equal_nan=views["mask_solid"].dtype.kind == "f")

unit = IMAGES["unit"]
BAD_CACHES: dict[str, dict[str, Any]] = {
    "no_rgb": {"mask_solid": unit["mask_solid"]},
    "null_rgb": {"matched_rgb": None, "mask_solid": unit["mask_solid"]},
    "no_solid": {"matched_rgb": unit["matched_rgb"]},
    "gray": {"matched_rgb": unit["matched_rgb"][:, :, 0], "mask_solid": unit["mask_solid"]},
    "two_channels": {"matched_rgb": unit["matched_rgb"][:, :, :2], "mask_solid": unit["mask_solid"]},
    "four_dimensions": {"matched_rgb": unit["matched_rgb"][None], "mask_solid": unit["mask_solid"]},
    "transposed_solid": {"matched_rgb": unit["matched_rgb"], "mask_solid": unit["mask_solid"].T},
    "flat_solid": {"matched_rgb": unit["matched_rgb"], "mask_solid": unit["mask_solid"].ravel()},
    "scalar_solid": {"matched_rgb": unit["matched_rgb"], "mask_solid": np.array(True)},
    "solid_with_channel": {"matched_rgb": unit["matched_rgb"], "mask_solid": unit["mask_solid"][:, :, None]},
}
for name, bad in BAD_CACHES.items():
    add("build", "build_bad", {"cache": bad, "generation": 0},
        lambda bad=bad: enc_cache(vrc.build_visible_region_component_cache(bad, generation=0)))
    add("detect", "detect_bad", {"cache": bad, "generation": 0, "x": 0, "y": 0},
        lambda bad=bad: enc_cache(vrc.detect_single_component_at_point(bad, generation=0, x=0, y=0)))

for target_w in [None, 0, -3, 7, 2.9, "8", " 1_0 ", "x", "", True, False, [], [1], {}, math.nan, math.inf, -math.inf]:
    for width_mm in [None, 0, -1.5, 5.25, "5.5", "bad", "", math.nan, math.inf, [], True]:
        if target_w not in (None, 7, "8", 0) and width_mm not in (None, 5.25):
            continue
        fields = {"target_w": target_w, "target_width_mm": width_mm}
        image = {**IMAGES["row"], **fields}
        add("scale", "pixel_scale", fields, lambda image=image: enc(
            vrc.build_visible_region_component_cache(image, generation=0)["pixel_scale"]))

for name in ("paint", "unit", "one", "one_background", "row", "column", "diagonal", "rings", "holes", "edges",
             "rgba", "int16", "int64", "float64"):
    height, width = IMAGES[name]["mask_solid"].shape
    step = 1 if height * width <= 12 else 5
    for position in range(0, height * width, step):
        y, x = divmod(position, width)
        add("detect", "detect", {"image": name, "generation": 8, "x": x, "y": y},
            lambda name=name, x=x, y=y: enc_cache(
                vrc.detect_single_component_at_point(IMAGES[name], generation=8, x=x, y=y)))
for name, x, y in [("pattern", 0, 0), ("pattern", 52, 39), ("pattern", 25, 20), ("noise", 0, 0), ("noise", 259, 299),
                   ("unit", -1, 0), ("unit", 0, -1), ("unit", 4, 0), ("unit", 0, 3), ("zero_height", 0, 0)]:
    add("detect", "detect", {"image": name, "generation": 2**31 + 5, "x": x, "y": y},
        lambda name=name, x=x, y=y: enc_cache(
            vrc.detect_single_component_at_point(IMAGES[name], generation=2**31 + 5, x=x, y=y)))


# ----------------------------------------------------------------------------- label queries

def metadata(cache: dict[str, Any], label: int) -> dict[str, Any]:
    return vrc.component_metadata(cache, [label])[0]


for name, x, y in [("unit", 0, 0), ("unit", 3, 2), ("unit", -1, 0), ("unit", 0, -1), ("unit", 4, 1), ("unit", 1, 3),
                   ("paint", 1, 4), ("paint", 5, 2), ("gap", 3, 0), ("zero_width", 0, 0)]:
    add("query", "get_component_at", {"cache": name, "x": x, "y": y},
        lambda name=name, x=x, y=y: metadata(CACHES[name], vrc.get_component_at(CACHES[name], x, y)[0]))
for name, label in [("unit", 1), ("unit", 0), ("unit", 4), ("unit", 99), ("gap", 99), ("unit", -1),
                    ("unit", 2**32 - 1), ("unit", 2**32), ("unit", 2**40), ("paint", 7)]:
    add("query", "component_mask", {"cache": name, "label": label},
        lambda name=name, label=label: enc(vrc.component_mask(CACHES[name], label)))
for name, color in [(n, c) for n in ("paint", "unit", "one_background") for c in (
        "#ff0000", "ff0000", "#FF0000", "FF#00#00", "##0000ff", "", "#", " #ff0000", "#ff000", "#ff00000", "red",
        "#000000", "#123456", "Ｆf0000")]:
    add("query", "component_labels_for_color", {"cache": name, "color_hex": color},
        lambda name=name, color=color: vrc.component_labels_for_color(CACHES[name], color))

QUERY_MASKS: list[tuple[str, np.ndarray]] = []
for name in ("paint", "unit", "diagonal", "pattern", "gap", "one"):
    shape = CACHES[name]["label_map"].shape
    QUERY_MASKS += [
        (name, np.zeros(shape, dtype=bool)),
        (name, np.ones(shape, dtype=bool)),
        (name, mask_of(shape, lambda y, x: (x + 2 * y) % 7 == 0)),
        (name, mask_of(shape, lambda y, x: y == 0 and x == shape[1] - 1)),
    ]
QUERY_MASKS += [
    ("unit", np.array([[0, np.nan, 0, 0], [0, 0, -0.0, 0], [0, 0, 0, 1e-300]])),
    ("unit", np.array([[0, 0, 256, 0], [0, 0, 0, 0], [0, 0, 0, 0]], dtype=np.int32)),
    ("unit", np.array([[0, 0, 0, 0], [2**40, 0, 0, 0], [0, 0, 0, 0]], dtype=np.int64)),
    ("unit", np.ones((4, 3), dtype=bool)),
    ("unit", np.ones((12,), dtype=bool)),
    ("unit", np.ones((3, 4, 1), dtype=bool)),
    ("unit", np.array(True)),
    ("zero_height", np.zeros((0, 4), dtype=bool)),
]
for name, mask in QUERY_MASKS:
    add("query", "component_labels_for_mask", {"cache": name, "mask": mask},
        lambda name=name, mask=mask: vrc.component_labels_for_mask(CACHES[name], mask))

for name, labels in [
    ("unit", []), ("unit", [0, -1, -5]), ("unit", [3, 1, 3, -2, 0, 1]), ("unit", [99]), ("unit", [2**32, 2**40, 2]),
    ("unit", [1, 2, 3, 4, 5]), ("gap", [99]), ("gap", [99, 1]), ("paint", [9, 2, 30, 14, 2]),
    ("paint", list(range(1, 60, 3))), ("zero_width", [1]),
]:
    add("query", "component_union_mask", {"cache": name, "labels": labels},
        lambda name=name, labels=labels: enc(vrc.component_union_mask(CACHES[name], labels)))
    add("query", "component_metadata", {"cache": name, "labels": labels},
        lambda name=name, labels=labels: vrc.component_metadata(CACHES[name], labels))


# ----------------------------------------------------------------------------- contours

def fresh(name: str) -> dict[str, Any]:
    return copy.deepcopy(CACHES[name])


for name in ("paint", "unit", "one", "row", "column", "diagonal", "rings", "holes", "edges", "full"):
    for label in CACHES[name]["components"]:
        add("contours", "ensure_component_contours", {"cache": name, "label": label},
            lambda name=name, label=label: enc_contours(vrc.ensure_component_contours(fresh(name), label)))
for name, label in [("pattern", 1), ("pattern", 40), ("noise", 1), ("noise", 2), ("unit", 0), ("unit", 99),
                    ("gap", 99), ("background", 1)]:
    add("contours", "ensure_component_contours", {"cache": name, "label": label},
        lambda name=name, label=label: enc_contours(vrc.ensure_component_contours(fresh(name), label)))

# Every 3x3 mask, with a scale that does not have an exact binary value.
SMALL = vrc.build_visible_region_component_cache(
    {**drawing("AAA", "AAA", "AAA"), "target_w": 3, "target_width_mm": 1.0}, generation=0)
CACHES["small"] = SMALL
IMAGES["small"] = {**drawing("AAA", "AAA", "AAA"), "target_w": 3, "target_width_mm": 1.0}
all_small = hashlib.sha256()
for bits in range(512):
    mask = np.array([bool(bits >> i & 1) for i in range(9)]).reshape(3, 3)
    all_small.update(json.dumps(enc_contours(vrc.union_mask_contours(SMALL, mask)), separators=(",", ":")).encode())
groups["contours"].append({"fn": "every_3x3_mask", "args": {"cache": "small"}, "value": all_small.hexdigest()})

for name, masks in {
    "paint": [lambda y, x: False, lambda y, x: True, lambda y, x: (x + y) % 2 == 0, lambda y, x: (x * y + x) % 3 == 0,
              lambda y, x: x in (0, 15) or y in (0, 11), lambda y, x: y == 5, lambda y, x: x == 15,
              lambda y, x: (x // 2 + y // 3) % 2 == 0, lambda y, x: not (3 < x < 12 and 2 < y < 9 and (x, y) != (7, 5))],
    "one": [lambda y, x: False, lambda y, x: True],
    "row": [lambda y, x: x % 2 == 0, lambda y, x: x > 3],
    "column": [lambda y, x: y % 2 == 1, lambda y, x: True],
    "pattern": [lambda y, x: (x * x + y * 3 + x * y) % 5 < 3, lambda y, x: (x - 25) ** 2 + (y - 20) ** 2 < 300,
                lambda y, x: (x + 2 * y) % 4 != 0],
    "noise": [lambda y, x: (x * x * 3 + y * y * 7 + x * y) % 11 < 6],
}.items():
    shape = CACHES[name]["label_map"].shape
    for rule in masks:
        mask = mask_of(shape, rule)
        add("contours", "union_mask_contours", {"cache": name, "mask": mask},
            lambda name=name, mask=mask: enc_contours(vrc.union_mask_contours(CACHES[name], mask)))
for mask in (np.ones((4, 3), dtype=bool), np.ones(12, dtype=bool), np.array(True), np.ones((3, 4, 1), dtype=bool),
             np.array([[0, np.nan, 0, 0], [0, 0, -0.0, 0], [0, 0, 0, 2.0]])):
    add("contours", "union_mask_contours", {"cache": "unit", "mask": mask},
        lambda mask=mask: enc_contours(vrc.union_mask_contours(CACHES["unit"], mask)))
add("contours", "union_mask_contours", {"cache": "zero_height", "mask": np.zeros((0, 4), dtype=bool)},
    lambda: enc_contours(vrc.union_mask_contours(CACHES["zero_height"], np.zeros((0, 4), dtype=bool))))


# ----------------------------------------------------------------------------- selection tools

# The first test run had 13 failures. 12 of them showed, after the results were seen, that "FF0000" was
# missing here although the same_color_remove cases use it. Those cases stopped before any comparison.
PARSE_INPUTS = ["#ff0000", "0000FF", " #00Ff00\n", "#ff000", "red", "", "#12345g", "##ff0000", "#ff00000",
                "FF0000", "#fefefe", "#000001", "#123456", "١١١١١١", "None", "#800000"]
PARSED = {text: outcome(lambda text=text: list(similarity.parse_hex_color(text))) for text in PARSE_INPUTS}
for image_cache in CACHES.values():
    if len(image_cache["components"]) <= 400:
        for component in image_cache["components"].values():
            PARSED.setdefault(component["color_hex"],
                              outcome(lambda c=component: list(similarity.parse_hex_color(c["color_hex"]))))


def selections(name: str) -> list[np.ndarray]:
    shape = CACHES[name]["label_map"].shape
    return [
        np.zeros(shape, dtype=bool),
        np.ones(shape, dtype=bool),
        mask_of(shape, lambda y, x: (x + y) % 2 == 0),
    ]


for name, points in {
    "unit": [(0, 0), (2, 1), (3, 2), (3, 0), (4, 0), (0, 3), (-1, 0)],
    "paint": [(5, 2), (4, 1), (1, 4), (0, 7), (15, 0), (10, 10)],
    "one": [(0, 0)], "one_background": [(0, 0)], "gap": [(3, 0)],
}.items():
    for current in selections(name):
        for x, y in points:
            for fn, python in (("point_toggle", sel.mutate_point_toggle), ("point_remove", sel.mutate_point_remove)):
                add("tools", fn, {"cache": name, "current": current, "x": x, "y": y},
                    lambda python=python, name=name, current=current, x=x, y=y: enc(
                        python(CACHES[name], current, x, y)))
for name in ("unit", "paint", "diagonal", "background"):
    for current in selections(name):
        for x, y, color in [(None, None, "#ff0000"), (None, None, "FF0000"), (0, 0, None), (0, 0, ""),
                            (2, 1, "#000000"), (None, 0, None), (0, None, None), (None, None, None), (None, None, ""),
                            (99, 0, None), (99, 0, "#fefefe"), (None, None, "#123456"), (None, None, "red"),
                            (None, None, " #00Ff00\n"), (1, 4, None)]:
            for fn, python in (("same_color_toggle", sel.mutate_same_color_toggle),
                               ("same_color_remove", sel.mutate_same_color_remove)):
                add("tools", fn, {"cache": name, "current": current, "x": x, "y": y, "color_hex": color},
                    lambda python=python, name=name, current=current, x=x, y=y, color=color: enc(
                        python(CACHES[name], current, x=x, y=y, color_hex=color)))
for name in ("unit", "paint", "background"):
    for colors in ([], ["#ff0000"], ["0000FF", "#ff0000", "#ff0000"], ["#123456"], ["#ff0000", "red"],
                   [" #00Ff00\n", "#fefefe", "#000001", "#800000"]):
        add("tools", "colors_set", {"cache": name, "color_hexes": colors},
            lambda name=name, colors=colors: enc(sel.mutate_colors_set(CACHES[name], colors)))
for shape in ((2, 4), (3, 5), (4, 3)):
    for fn, python in (("point_toggle", sel.mutate_point_toggle), ("point_remove", sel.mutate_point_remove)):
        current = np.zeros(shape, dtype=bool)
        add("tools", fn, {"cache": "unit", "current": current, "x": 0, "y": 0},
            lambda python=python, current=current: enc(python(CACHES["unit"], current, 0, 0)))


# ----------------------------------------------------------------------------- brush

BRUSHES: list[tuple[tuple[int, int], list[tuple[float, float]], float]] = []
for radius in (-1.0, 0.0, 0.25, 0.5, 0.74, 0.75, 1.0, 1.24, 1.25, 1.5, 2.0, 2.5, 3.5, 4.75, 9.0, 60.0):
    BRUSHES += [
        ((21, 30), [(10.5, 7.5)], radius),
        ((21, 30), [(11.5, 8.49999)], radius),
        ((21, 30), [(2.0, 3.0), (25.0, 16.0)], radius),
        ((21, 30), [(4.5, 4.5), (4.5, 4.5)], radius),
        ((21, 30), [(1.0, 18.0), (9.5, 2.5), (17.2, 17.7), (28.9, 0.0)], radius),
        ((21, 30), [(-5.0, -5.0), (100.0, 10.0), (3.0, 100.0)], radius),
    ]
for radius in (math.nan, math.inf, -math.inf, 4096.0):
    BRUSHES.append(((21, 30), [(5.0, 5.0), (9.0, 12.0)], radius))
BRUSHES += [
    ((21, 30), [(math.nan, math.nan)], 1.0),
    ((21, 30), [(math.inf, -math.inf), (math.nan, 3.0)], 1.0),
    ((21, 30), [], 1.0), ((0, 4), [(0.0, 0.0)], 1.0), ((4, 0), [(0.0, 0.0)], 1.0), ((0, 0), [], 1.0),
    ((1, 1), [(0.0, 0.0)], 0.5), ((1, 1), [(0.0, 0.0), (1.0, 1.0)], 50.0),
    ((1, 40), [(0.0, 0.0), (39.0, 0.0)], 0.6), ((40, 1), [(0.0, 3.0), (0.0, 20.0)], 2.0),
    ((1, 17000), [(100.0, 0.0)], 17000.0), ((1, 17000), [(100.0, 0.0), (200.0, 0.0)], 17000.0),
    ((1, 17000), [(100.0, 0.0), (200.0, 0.0)], 16383.0), ((1, 17000), [(100.0, 0.0), (200.0, 0.0)], 16383.5),
]
spiral = [(150 + (i / 3) * math.cos(i / 9), 130 + (i / 3) * math.sin(i / 9)) for i in range(0, 360)]
BRUSHES += [((260, 300), spiral, 1.3), ((260, 300), spiral[:150], 6.0)]
for shape, points, radius in BRUSHES:
    add("brush", "rasterize", {"shape": list(shape), "points": points, "radius": radius},
        lambda shape=shape, points=points, radius=radius: enc(sel.rasterize_brush_stroke(shape, points, radius)))


def brush_result(result: tuple[np.ndarray, int]) -> dict[str, Any]:
    return {"mask": enc(result[0]), "hits": result[1]}


for name, strokes, radius in [
    ("unit", [[(2.0, 0.0)]], 0.6), ("unit", [[(2.0, 0.0)]], 0.4), ("unit", [[(0.0, 0.0)], [(3.0, 2.0)]], 0.5),
    ("unit", [], 1.0), ("unit", [[]], 1.0), ("unit", [[(0.0, 0.0)], []], 1.0),
    ("paint", [[(12.0, 1.0), (13.0, 1.0)]], 0.5), ("paint", [[(5.0, 2.0)]], 0.5),
    ("paint", [[(0.0, 0.0), (15.0, 0.0)], [(0.0, 11.0), (8.0, 11.0)]], 0.5),
    ("paint", [[(0.0, 0.0), (15.0, 0.0), (0.0, 11.0), (8.0, 11.0)]], 0.5),
    ("paint", [[(7.5, 6.5)]], 30.0), ("background", [[(0.0, 0.0), (2.0, 1.0)]], 5.0),
    ("pattern", [[(3.0, 3.0), (40.0, 30.0)], [(50.0, 2.0)]], 1.7),
]:
    for current in selections(name)[::2]:
        add("brush", "strokes_add", {"cache": name, "current": current, "strokes": strokes, "radius": radius},
            lambda name=name, current=current, strokes=strokes, radius=radius: brush_result(
                sel.mutate_brush_strokes_add(CACHES[name], current, strokes, radius)))
for name, points, radius in [("unit", [(2.0, 0.0)], 0.6), ("unit", [], 0.6), ("paint", [(1.0, 1.0), (9.0, 9.0)], 1.0)]:
    current = selections(name)[0]
    add("brush", "brush_add", {"cache": name, "current": current, "points": points, "radius": radius},
        lambda name=name, current=current, points=points, radius=radius: brush_result(
            sel.mutate_brush_add(CACHES[name], current, points, radius)))
wrong = np.zeros((4, 3), dtype=bool)
add("brush", "brush_add", {"cache": "unit", "current": wrong, "points": [(0.0, 0.0)], "radius": 1.0},
    lambda: brush_result(sel.mutate_brush_add(CACHES["unit"], wrong, [(0.0, 0.0)], 1.0)))
for counts in ([10000], [10001], [5000, 5001], [5000, 5000]):
    strokes = [[(0.0, 0.0)] * count for count in counts]
    groups["brush"].append({
        "fn": "point_limit", "args": {"cache": "unit", "counts": counts},
        **outcome(lambda strokes=strokes: brush_result(
            sel.mutate_brush_strokes_add(CACHES["unit"], np.zeros((3, 4), dtype=bool), strokes, 0.5)))})


# ----------------------------------------------------------------------------- colour range (real ΔE00)

def range_case(name: str, current: np.ndarray, x: Any, y: Any, color: Any, tolerance: Any) -> None:
    calls: list[dict[str, Any]] = []
    original = sel.colors_within_delta_e

    def record(reference: Any, candidates: np.ndarray, limit: float) -> np.ndarray:
        call: dict[str, Any] = {"reference": list(reference), "candidates": enc(candidates), "tolerance": enc(limit)}
        calls.append(call)
        call.update(outcome(lambda: enc(original(reference, candidates, limit))))
        if "error" in call:
            return original(reference, candidates, limit)
        call["delta_e00"] = enc(similarity.delta_e00_to_reference(reference, candidates))
        call["reference_lab"] = enc(rgb_to_lab(np.asarray([reference], dtype=np.uint8)))
        call["candidate_lab"] = enc(rgb_to_lab(candidates))
        return original(reference, candidates, limit)

    sel.colors_within_delta_e = record
    try:
        case = add("delta_e", "color_range_toggle", {
            "cache": name, "current": current, "x": x, "y": y, "color_hex": color, "tolerance": tolerance,
        }, lambda: enc(sel.mutate_color_range_toggle(
            CACHES[name], current, x=x, y=y, color_hex=color, tolerance=tolerance)))
    finally:
        sel.colors_within_delta_e = original
    assert len(calls) <= 1
    if calls:
        case["colors_within_delta_e"] = calls[0]
    PARSED.setdefault(str(color), outcome(lambda: list(similarity.parse_hex_color(str(color)))))


for name, x, y in (("shades", 3, 4), ("grays", 8, 0), ("grays", 3, 1), ("paint", 5, 2), ("unit", 0, 0)):
    cache = CACHES[name]
    reference = similarity.parse_hex_color(vrc.get_component_at(cache, x, y)[1]["color_hex"])
    candidates = np.array(sorted({similarity.parse_hex_color(c["color_hex"])
                                  for c in cache["components"].values()}), dtype=np.uint8)
    distances = np.unique(similarity.delta_e00_to_reference(reference, candidates))
    limits = [0.0, 1.0, 2.5, 5.0, 10.0, 100.0]
    # Exactly at a distance, and one float below and above it
    for distance in distances[1:8]:
        limits += [float(np.nextafter(distance, 0)), float(distance), float(np.nextafter(distance, 1000))]
    for limit in limits:
        range_case(name, selections(name)[0], x, y, None, limit)
    for current in selections(name):
        range_case(name, current, None, None, "#c83c50", 12.0)
for x, y, color, limit in [
    (None, None, None, 3.0), (0, None, "", 3.0), (None, None, "red", 3.0), (None, None, "#123456", 0.0),
    (0, 0, None, -1.0), (0, 0, None, -0.0), (0, 0, None, math.nan), (0, 0, None, math.inf), (99, 0, None, 3.0),
    (None, None, "00fF00", 100.0), (0, 0, None, 3),
]:
    range_case("unit", selections("unit")[0], x, y, color, limit)
range_case("background", selections("background")[0], None, None, "red", -1.0)
range_case("background", selections("background")[0], 0, 0, None, 1.0)


# ----------------------------------------------------------------------------- session state

class Store:
    """Records every put."""

    def __init__(self, session: dict[str, Any]) -> None:
        self.session = session
        self.puts: list[str] = []
        self.fields: dict[str, Any] = {}

    def put(self, session_id: str, key: str, value: Any) -> None:
        assert session_id == "s"
        self.puts.append(key)
        self.fields[key] = value


def same_fields(session: dict[str, Any], store: Store) -> bool:
    return all(session[key] is value for key, value in store.fields.items())


REVISIONS = [None, 0, 7, -4, "12", " 1_000 ", "x", "", "1.5", 2.9, -0.5, True, False, [], [3], {}, math.nan, 2**40]
for value in REVISIONS:
    add("state", "get_selection_revision", {"value": value},
        lambda value=value: sel.get_selection_revision({sel.SELECTION_REVISION_KEY: value}))
    add("state", "get_visible_region_generation", {"value": value},
        lambda value=value: vrc.get_visible_region_generation({vrc.VISIBLE_REGION_GENERATION_KEY: value}))
add("state", "get_selection_revision", {}, lambda: sel.get_selection_revision({}))
add("state", "get_visible_region_generation", {}, lambda: vrc.get_visible_region_generation({}))
for value in (0, 7, -2, 2**31, "15"):
    add("state", "selection_region_id", {"value": value}, lambda value=value: sel.selection_region_id(value))

for value in (None, 4, "9", "x"):
    session: dict[str, Any] = {vrc.VISIBLE_REGION_GENERATION_KEY: value, vrc.VISIBLE_REGION_CACHE_KEY: {}}
    store = Store(session)
    vrc.invalidate_visible_region_cache("s", store, session)
    groups["state"].append({"fn": "invalidate", "args": {"value": value},
                            "value": {"session": enc(session), "fields": enc(store.fields), "puts": store.puts}})
for value in (0, 12, "8", 3.7, True, None, "x"):
    session = {"editor_selection_revision": 5}
    store = Store(session)

    def sync(value: Any = value, store: Store = store, session: dict[str, Any] = session) -> Any:
        sel.sync_selection_content_generation("s", store, session, value)
        return {"session": session, "fields": store.fields}

    case = add("state", "sync_selection_content_generation", {"value": value}, sync)
    case["after"] = enc(session)

for title, cache, generation in [
    ("valid", CACHES["unit"], 3), ("old", CACHES["unit"], 4), ("missing", None, 3), ("array", np.zeros((3, 4)), 3),
    ("no generation", {k: v for k, v in CACHES["unit"].items() if k != "generation"}, 3),
    ("no generation, -1", {k: v for k, v in CACHES["unit"].items() if k != "generation"}, -1),
    ("no label map", {**CACHES["unit"], "label_map": None}, 3),
    ("no components", {**CACHES["unit"], "components": None}, 3),
    ("text generation", {**CACHES["unit"], "generation": "3"}, 3),
]:
    result = vrc.get_valid_visible_region_cache({
        vrc.VISIBLE_REGION_CACHE_KEY: cache, vrc.VISIBLE_REGION_GENERATION_KEY: generation})
    groups["state"].append({"fn": "get_valid", "args": {"title": title, "generation": generation},
                            "value": result is not None})
    assert result is None or result is cache

MASK = mask_of((3, 4), lambda y, x: x > y)
EMPTY = np.zeros((3, 4), dtype=bool)
STORED_MASKS: list[Any] = [
    MASK, EMPTY, MASK.T, MASK.ravel(), MASK[None], None, [[True]], MASK.astype(np.uint8) * 255,
    np.where(MASK, np.nan, 0.0), MASK.astype(np.int64) << 40,
]
for value in STORED_MASKS:
    for shape in ((3, 4), (4, 3)):
        add("state", "get_selection_mask", {"value": value, "shape": list(shape)},
            lambda value=value, shape=shape: enc(sel.get_selection_mask({sel.SELECTION_MASK_KEY: value}, shape)))
    for revision, expected in ((4, 4), (4, None), (4, 3), (0, 0), (0, 2**40)):
        add("state", "resolve_selection_mask", {"value": value, "revision": revision, "expected": expected},
            lambda value=value, revision=revision, expected=expected: enc(sel.resolve_selection_mask(
                {sel.SELECTION_MASK_KEY: value, sel.SELECTION_REVISION_KEY: revision}, (3, 4), expected)))

OLD = mask_of((3, 4), lambda y, x: x == 0)
OTHER = mask_of((3, 4), lambda y, x: y == 2)
for title, start, mask, options in [
    ("first", {}, MASK, {"content_generation": 5}),
    ("empty", {}, EMPTY, {"content_generation": 5}),
    ("next", {"editor_selection_mask": OLD, "editor_selection_revision": 6,
              "editor_selection_content_generation": 2, "recipe_override_applied_masks": {"r": MASK},
              "selected_region_masks": {
                  "region-1": OTHER, "__editor_selection__:6": OLD, "__editor_selection__:2": OTHER,
                  "__editor_selection__:": OLD, "x__editor_selection__:6": OTHER}},
     MASK, {"content_generation": 9}),
    ("clear", {"editor_selection_revision": 6, "selected_region_masks": {
        "__editor_selection__:6": OLD, "region-1": OTHER}}, EMPTY, {"content_generation": 9}),
    ("same revision", {"editor_selection_revision": 6, "selected_region_masks": {"__editor_selection__:6": OLD}},
     MASK, {"content_generation": 9, "revision": 6}),
    ("older revision", {"editor_selection_revision": 6}, MASK, {"content_generation": 9, "revision": 2}),
    ("negative revision", {"editor_selection_revision": 6}, MASK, {"content_generation": 9, "revision": -2}),
    ("text", {"editor_selection_revision": "6"}, MASK, {"content_generation": "9", "revision": "7"}),
    ("bad start", {"editor_selection_revision": "x", "selected_region_masks": [OLD]}, MASK, {"content_generation": 1}),
    ("array for a dict", {"selected_region_masks": OLD}, MASK, {"content_generation": 1}),
    ("null masks", {"selected_region_masks": None}, MASK, {"content_generation": 1}),
    ("uint8", {}, MASK.astype(np.uint8) * 2, {"content_generation": 1}),
    ("float", {}, np.where(MASK, np.nan, -0.0), {"content_generation": 1}),
    ("one dimension", {}, MASK.ravel(), {"content_generation": 1}),
    ("no elements", {}, np.zeros((0, 4), dtype=bool), {"content_generation": 1}),
]:
    session = {key: dict(value) if isinstance(value, dict) else value for key, value in start.items()}
    masks_before = session.get("selected_region_masks")
    store = Store(session)
    revision = sel.persist_selection_mask("s", store, session, mask, **options)
    saved = session["editor_selection_mask"]
    token = sel.selection_region_id(revision)
    groups["state"].append({
        "fn": "persist", "args": enc({"title": title, "start": start, "mask": mask, "options": options}, as_input=True),
        "value": {
            "revision": revision,
            "session": enc(session),
            "session_keys": list(session),
            "region_ids": list(session["selected_region_masks"]),
            "puts": store.puts,
            "store_has_same_objects": same_fields(session, store),
            "mask_was_copied": not np.shares_memory(saved, mask) if mask.size else True,
            "token_is_saved_mask": session["selected_region_masks"].get(token) is saved,
            "region_masks_is_same_dict": session["selected_region_masks"] is masks_before,
        },
    })
# Invalid options. Upstream has already changed some fields when it raises. The Web version must not.
for title, options in [("content generation", {"content_generation": "x"}),
                       ("content generation is null", {"content_generation": None}),
                       ("revision", {"content_generation": 1, "revision": "x"}),
                       ("infinite revision", {"content_generation": 1, "revision": math.inf})]:
    session = {"editor_selection_mask": OLD, "editor_selection_revision": 6}
    store = Store(session)
    add("state", "persist_error", {"title": title, "options": options},
        lambda session=session, store=store, options=options: sel.persist_selection_mask(
            "s", store, session, MASK, **options))


# ----------------------------------------------------------------------------- packed masks

for mask in [MASK, EMPTY, np.ones((1, 1), dtype=bool), np.ones((1, 8), dtype=bool), np.ones((1, 9), dtype=bool),
             np.ones((7, 1), dtype=bool), mask_of((5, 13), lambda y, x: (x * 3 + y) % 4 == 1),
             MASK.astype(np.int32) * 256, np.where(MASK, np.nan, -0.0), MASK.ravel(), np.array(True),
             np.stack([MASK, ~MASK]), np.zeros((0, 4), dtype=bool), mask_of((90, 77), lambda y, x: (x * y) % 5 == 2)]:
    add("packed", "pack", {"mask": mask}, lambda mask=mask: enc(sel.pack_applied_region_mask(mask)))

packed = sel.pack_applied_region_mask(MASK)
padding = {"shape": [3, 3], "packed": np.array([0, 0x7F], dtype=np.uint8)}
for value, shape in [
    (packed, None), (packed, (3, 4)), (packed, (4, 3)), (packed, (12,)), ({**packed, "shape": (3, 4)}, (3, 4)),
    ({**packed, "shape": ["3", " 4 "]}, (3, 4)), ({**packed, "shape": [3.9, 4.2]}, (3, 4)),
    ({**packed, "shape": [4, 3]}, (4, 3)), ({**packed, "shape": [2, 8]}, None), ({**packed, "shape": [2, 9]}, None),
    ({**packed, "shape": [1, 8]}, None), ({**packed, "shape": [0, 4]}, None), ({**packed, "shape": [3, -4]}, None),
    ({**packed, "shape": [-3, -4]}, None), ({**packed, "shape": [3, 4, 1]}, None), ({**packed, "shape": [12]}, None),
    ({**packed, "shape": ["x", 4]}, None), ({**packed, "shape": [None, 4]}, None),
    ({**packed, "shape": [math.nan, 4]}, None), ({**packed, "shape": [math.inf, 4]}, None),
    ({**packed, "shape": "34"}, None), ({**packed, "shape": None}, None), ({**packed, "shape": [2**40, 2**40]}, None),
    ({"packed": packed["packed"]}, None), ({"shape": [3, 4]}, None), ({}, None),
    ({**packed, "packed": [1, 2]}, None), ({**packed, "packed": packed["packed"].astype(np.int8)}, None),
    ({**packed, "packed": packed["packed"].astype(bool)}, None),
    ({**packed, "packed": packed["packed"].reshape(2, 1)}, (3, 4)), ({**packed, "packed": packed["packed"][:1]}, None),
    ({**packed, "packed": np.append(packed["packed"], 0).astype(np.uint8)}, None),
    ({**packed, "extra": 1}, (3, 4)), (padding, (3, 3)), ({**padding, "packed": np.array([0, 0x80], np.uint8)}, (3, 3)),
    (sel.pack_applied_region_mask(EMPTY), (3, 4)), (MASK, None), (MASK, (3, 4)), (MASK, (4, 3)), (EMPTY, None),
    (MASK.ravel(), None), (MASK.ravel(), (12,)), (MASK.astype(np.uint8) * 3, (3, 4)),
    (np.where(MASK, np.nan, -0.0), (3, 4)), (np.array(True), None), (None, None), ("x", None), ([1], (3, 4)), (5, None),
]:
    args = {"value": value, **({"shape": list(shape)} if shape is not None else {})}
    add("packed", "unpack", args,
        lambda value=value, shape=shape: enc(sel.unpack_applied_region_mask(value, shape)))

LIVE = {"a": MASK, "b": EMPTY, "c": MASK.T, "d": [[True]], "e": MASK.astype(np.uint8) * 9, "f": MASK.ravel()}
SNAPSHOTS = {
    "a": sel.pack_applied_region_mask(OTHER), "b": sel.pack_applied_region_mask(EMPTY), "c": OTHER,
    "d": {"shape": [3, 4], "packed": np.zeros(1, dtype=np.uint8)}, "7": sel.pack_applied_region_mask(OLD),
    "__proto__x": OTHER,
}
KEY = sel.RECIPE_OVERRIDE_APPLIED_MASKS_KEY
FALLBACKS = {"legacy": OLD, "empty": EMPTY, "transposed": OLD.T, "uint8": OLD.astype(np.uint8) * 4, "flat": OLD.ravel()}
RESOLVE: list[tuple[dict[str, Any], Any, tuple[int, int], bool]] = []
for ids in (["a"], ["b"], ["c"], ["d"], ["e"], ["f"], ["missing"], ["toString"], ["legacy"], ["empty"], ["transposed"],
            ["uint8"], ["flat"], ["e", "a", "e"], ["a", "b"], ["legacy", "a"], [7], ["c", "a", "7"]):
    overrides = [{"region_id": region, "recipe": [0, 1]} for region in ids]
    for session in ({"selected_region_masks": LIVE}, {"selected_region_masks": LIVE, KEY: SNAPSHOTS},
                    {"selected_region_masks": LIVE, KEY: {}}):
        RESOLVE += [(session, overrides, (3, 4), False), (session, overrides, (3, 4), True)]
for overrides in (None, [], [{}], [{"region_id": ""}], [{"region_id": None}], [{"region_id": 0}], ["a"], [None],
                  [{"region_id": "a"}, 5], [{"region_id": True}], [{"region_id": 1.5}]):
    RESOLVE.append(({"selected_region_masks": LIVE}, overrides, (3, 4), False))
for shape in ((0, 4), (3, 0), (-1, 4), (4, 3)):
    RESOLVE += [({"selected_region_masks": LIVE}, [{"region_id": "a"}], shape, True),
                ({KEY: SNAPSHOTS}, [{"region_id": "a"}], shape, True), ({}, [], shape, False)]
for session in ({KEY: None, "selected_region_masks": LIVE}, {KEY: [OTHER], "selected_region_masks": LIVE},
                {KEY: OTHER, "selected_region_masks": LIVE}, {"selected_region_masks": None},
                {"selected_region_masks": MASK}, {}):
    RESOLVE += [(session, [{"region_id": "a"}], (3, 4), False), (session, [{"region_id": "legacy"}], (3, 4), True)]
for session, overrides, shape, use_fallback in RESOLVE:
    calls: list[str] = []

    def fallback(region_id: str, calls: list[str] = calls) -> np.ndarray | None:
        calls.append(region_id)
        return FALLBACKS.get(region_id)

    def resolve(session: Any = session, overrides: Any = overrides, shape: Any = shape,
                fallback: Any = fallback if use_fallback else None) -> Any:
        result = sel.resolve_recipe_override_masks(session, overrides, shape, legacy_fallback=fallback)
        for first in result.values():
            assert sum(np.shares_memory(first, other) for other in result.values()) == 1
            for source in (*LIVE.values(), *SNAPSHOTS.values(), *FALLBACKS.values()):
                assert not isinstance(source, np.ndarray) or not np.shares_memory(first, source)
        return [[region, enc(mask)] for region, mask in result.items()]

    case = add("packed", "resolve_overrides", {
        "session": session, "overrides": overrides, "shape": list(shape), "fallback": use_fallback}, resolve)
    case["fallback_calls"] = calls


# ----------------------------------------------------------------------------- summary and sequences

for name in ("paint", "unit", "one", "diagonal", "rings", "pattern", "background", "rgba", "gap", "noise"):
    for mask in (*selections(name), CACHES[name]["label_map"] == 1, CACHES[name]["label_map"] != 0):
        session = {"editor_selection_mask": mask, "editor_selection_revision": 11}
        rgb = IMAGES["unit" if name == "gap" else name]["matched_rgb"]
        add("summary", "summary", {"cache": name, "image": "unit" if name == "gap" else name, "mask": mask},
            lambda session=session, name=name, rgb=rgb: enc_summary(sel.selection_summary(session, CACHES[name], rgb)))
for name, image in (("unit", "paint"), ("unit", "one"), ("paint", "unit"), ("paint", "int16"), ("paint", "float64")):
    for mask in (np.ones(CACHES[name]["label_map"].shape, dtype=bool), None):
        session = {"editor_selection_mask": mask, "editor_selection_revision": "4"}
        add("summary", "summary", {"cache": name, "image": image, "mask": mask, "revision": "4"},
            lambda session=session, name=name, image=image: enc_summary(
                sel.selection_summary(session, CACHES[name], IMAGES[image]["matched_rgb"])))

session = {}
store = Store(session)
steps: list[dict[str, Any]] = []
for i in range(48):
    cache = CACHES["paint"]
    current = sel.get_selection_mask(session, (12, 16))
    x, y = (i * 7 + 3) % 16, (i * 5 + 1) % 12
    op = ("point_toggle", "same_color_toggle", "brush", "point_remove", "colors_set", "same_color_remove",
          "point_toggle", "clear")[i % 8 if i % 8 != 7 or i % 3 == 0 else 2]
    step: dict[str, Any] = {"op": op, "x": x, "y": y}

    def apply(op: str = op, x: int = x, y: int = y, current: np.ndarray = current) -> np.ndarray:
        if op == "point_toggle":
            return sel.mutate_point_toggle(cache, current, x, y)
        if op == "point_remove":
            return sel.mutate_point_remove(cache, current, x, y)
        if op == "same_color_toggle":
            return sel.mutate_same_color_toggle(cache, current, x=x, y=y, color_hex=None)
        if op == "same_color_remove":
            return sel.mutate_same_color_remove(cache, current, x=x, y=y, color_hex=None)
        if op == "colors_set":
            return sel.mutate_colors_set(cache, ["#ff0000", "#fefefe"])
        if op == "brush":
            return sel.mutate_brush_add(cache, current, [(float(x), float(y)), (x / 2, y / 3)], 0.5 + i / 20)[0]
        return np.zeros((12, 16), dtype=bool)

    try:
        next_mask = apply()
    except (IndexError, KeyError, ValueError) as exc:
        step["error"] = [type(exc).__name__, str(exc)]
    else:
        step["changed"] = not np.array_equal(next_mask, current)
        if step["changed"]:
            sel.persist_selection_mask("s", store, session, next_mask, content_generation=3)
        step["region_ids"] = list(session.get("selected_region_masks", {}))
        step["summary"] = enc_summary(sel.selection_summary(session, cache, IMAGES["paint"]["matched_rgb"]))
        step["mask"] = enc(session.get("editor_selection_mask"))
    steps.append(step)
groups["sequence"] = steps


# ----------------------------------------------------------------------------- background build

class Log:
    def __init__(self) -> None:
        self.calls: list[list[Any]] = []

    def debug(self, message: str, extra: dict[str, Any]) -> None:
        self.calls.append([message, {k: v for k, v in extra.items() if k != "elapsed_ms"}])


real_build = vrc.build_visible_region_component_cache


def wait(session_id: str) -> None:
    for thread in threading.enumerate():
        if thread.name == f"visible-region-prewarm-{session_id[:8]}":
            thread.join()


def prewarm(title: str, *, schedules: list[int], start: int = 0, create: bool = True, cached: int | None = None,
            during: Callable[[SessionStore, str], None] | None = None, fail: int = 0, preview: bool = True) -> None:
    store = SessionStore()
    session_id = "prewarm1"
    if create:
        store.create(session_id)
        store.put(session_id, vrc.VISIBLE_REGION_GENERATION_KEY, start)
    if cached is not None:
        store.put(session_id, vrc.VISIBLE_REGION_CACHE_KEY, {**CACHES["unit"], "generation": cached})
    builds: list[int] = []
    log = Log()

    def build(preview_cache: dict[str, Any], *, generation: int) -> dict[str, Any]:
        builds.append(generation)
        result = real_build(preview_cache, generation=generation)
        if during is not None:
            during(store, session_id)
        if len(builds) <= fail:
            raise RuntimeError("build failed")
        return result

    vrc.build_visible_region_component_cache, vrc.log = build, log
    try:
        for generation in schedules:
            vrc.schedule_visible_region_cache_prewarm(
                session_id, store, IMAGES["unit"] if preview else None, generation=generation)
            wait(session_id)
    finally:
        vrc.build_visible_region_component_cache, vrc.log = real_build, real_log
    session = store.get(session_id)
    cache = None if session is None else session.get(vrc.VISIBLE_REGION_CACHE_KEY)
    groups.setdefault("prewarm", []).append({
        "fn": "prewarm", "args": {"title": title},
        "value": {
            "builds": builds,
            "session_exists": session is not None,
            "cache_generation": None if cache is None else cache["generation"],
            "log": log.calls,
        },
    })


real_log = vrc.log
prewarm("once", schedules=[0])
prewarm("no preview cache", schedules=[0], preview=False)
prewarm("no session", schedules=[0], create=False)
prewarm("same request twice", schedules=[2, 2], start=2)
prewarm("cache exists", schedules=[2], start=2, cached=2)
prewarm("older cache exists", schedules=[2], start=2, cached=1)
prewarm("older request", schedules=[1], start=2)
prewarm("content changes during the build", schedules=[0],
        during=lambda store, sid: store.put(sid, vrc.VISIBLE_REGION_GENERATION_KEY, 1))
prewarm("session closes during the build", schedules=[0], during=lambda store, sid: store.close(sid))
prewarm("failure, then retry", schedules=[0, 0], fail=1)

if __name__ == "__main__":
    save_npz(OUT / "arrays.npz", **arrays, **{
        f"image:{name}:{field}": image[field] for name, image in IMAGES.items()
        for field in ("matched_rgb", "mask_solid")
    }, **{f"cache:{name}:label_map": cache["label_map"] for name, cache in CACHES.items()},
        **{f"cache:{name}:components": cache_rows(cache) for name, cache in CACHES.items()})
    save_json(OUT / "cases.json", {
        "images": {name: {k: v for k, v in image.items() if k.startswith("target")} for name, image in IMAGES.items()},
        "caches": {name: {k: enc(cache[k]) for k in ("generation", "width", "height", "pixel_scale")}
                   for name, cache in CACHES.items()},
        "parse_hex_color": PARSED,
        "groups": groups,
    })
    write_manifest(OUT, source="Synthetic inputs made by the generator; results from Lumina-Layers ec3df716",
                   license="AGPL-3.0-only")
    print({name: len(cases) for name, cases in groups.items()}, len(arrays))
