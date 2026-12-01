# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the region functions in core/pipeline/s03_color_replacement.py that do not need other
modules: _resize_spatial_nearest, _apply_region_replacement, _apply_regions_to_raster_outputs and
_compute_connected_region_mask_4n.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_s03_regions.py

Runs upstream ec3df716 with synthetic input. Writes tests/fixtures/rasterpipe/s03_regions/: cases.json and
arrays.npz. {"array": key, "dtype": type} refers to an array; bool arrays are stored as 0 and 1.
"""
from __future__ import annotations

from typing import Any, Callable

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from core.pipeline import s03_color_replacement as s03

OUT = FIXTURES / "rasterpipe" / "s03_regions"
arrays: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.asarray(a)
    stored = a.astype(np.uint8) if a.dtype == np.bool_ else a
    key = array_digest(stored)[:16]
    arrays.setdefault(key, np.array(stored))
    return {"array": key, "dtype": a.dtype.name}


def add(fn: str, name: str, args: dict[str, Any], call: Callable[[], dict[str, Any]]) -> None:
    case = {"fn": fn, "name": name, "args": args}
    try:
        case["result"] = call()
    except Exception as error:
        case["error"] = {"type": type(error).__name__, "message": str(error)}
    cases.append(case)


def resize() -> None:
    rng = np.random.default_rng(222)
    for dtype, shape in [(np.uint8, (7, 5, 3)), (np.int32, (7, 5, 6)), (np.int64, (4, 9, 2)), (np.int8, (3, 3, 5)),
                         (np.bool_, (6, 8)), (np.uint8, (1, 1, 3)), (np.int16, (50, 37, 1))]:
        values = rng.integers(0, 2 if dtype == np.bool_ else 100, shape).astype(dtype)
        height, width = shape[:2]
        for target in [(height, width), (1, 1), (height * 2, width * 3), (height + 1, width + 2),
                       (max(1, height // 2), max(1, width // 3)), (11, 13), (113, 97)]:
            def call(values=values, target=target):
                result = s03._resize_spatial_nearest(values, target)
                return {"values": ref(result), "same": result is values}
            add("resize", f"{np.dtype(dtype).name} {shape} to {target}",
                {"values": ref(values), "target": list(target)}, call)
    empty = np.zeros((0, 4, 3), np.uint8)
    small = np.zeros((2, 2, 3), np.uint8)
    for values, target in [(empty, (2, 2)), (small, (0, 2)), (small, (2, 0)), (small, (-1, 2)), (empty, (0, 4))]:
        add("resize", f"{values.shape} to {target}", {"values": ref(values), "target": list(target)},
            lambda: {"values": ref(s03._resize_spatial_nearest(values, target))})


def connected() -> None:
    rng = np.random.default_rng(1027)
    palette = np.array([[0, 0, 0], [255, 0, 0], [255, 0, 1]], dtype=np.uint8)
    noise = palette[(rng.random((30, 40)) * 3).astype(int)]
    y, x = np.mgrid[0:30, 0:40]
    rings = palette[(np.maximum(abs(y - 15), abs(x - 20)) // 3) % 2]
    diagonal = palette[(x == y).astype(int)]
    images = {
        "one colour": (rings * 0, np.ones((30, 40), bool)),
        "noise": (noise, rng.random((30, 40)) < 0.9),
        "rings": (rings, np.ones((30, 40), bool)),
        "diagonal": (diagonal, np.ones((30, 40), bool)),  # only touches at corners
        "split by the mask": (rings * 0, x != 10),
        "one pixel": (noise[:1, :1], np.ones((1, 1), bool)),
    }
    for name, (image, mask) in images.items():
        height, width = mask.shape
        for point in [(0, 0), (width - 1, height - 1), (width // 2, height // 2), (5, 5), (10, 3),
                      (-1, 0), (0, -1), (width, 0), (0, height)]:
            def call(image=image, mask=mask, point=point):
                return {"mask": ref(s03._compute_connected_region_mask_4n(image, mask, *point))}
            add("connected", f"{name} at {point}",
                {"image": ref(image), "mask": ref(mask), "x": point[0], "y": point[1]}, call)


def replace() -> None:
    rng = np.random.default_rng(988)
    rgb = rng.integers(0, 256, (12, 16, 3), dtype=np.uint8)
    y, x = np.mgrid[0:12, 0:16]
    left, top, none = x < 9, y < 5, x < 0
    solid = rng.random((12, 16)) < 0.8
    for name, mask in [("left", left), ("none", none), ("all", ~none)]:
        add("replace", name, {"rgb": ref(rgb), "mask": ref(mask), "color": [1, 200, 255]},
            lambda: {"rgb": ref(s03._apply_region_replacement(rgb, mask, (1, 200, 255)))})

    regions = {
        "none": [], "missing list": None,
        "one": [(left, "#ff8000")],
        "later regions win": [(left, "#ff8000"), (top, "00FF10"), (left & top, " #0000ff ")],
        "skipped": [(None, "#ff8000"), (left, ""), (left, None), (none, "not a colour"), (~solid, "#12345")],
        "bad colour": [(left, "#ff8000"), (top, "#12345")],
        "bad digits": [(left, "#gg0000")],
    }
    for material_dtype, stack_dtype in [(np.int32, np.int32), (np.int64, np.int64), (np.int32, np.int64),
                                        (np.int8, np.int32)]:
        material = rng.integers(0, 4, (12, 16, 5)).astype(material_dtype)
        stacks = (np.arange(30 * 5).reshape(30, 5) % 7 - 1).astype(stack_dtype)
        for name, items in regions.items():
            def call(material=material, stacks=stacks, items=items):
                looked_up: list[list[int]] = []

                def resolver(color):
                    looked_up.append([int(v) for v in color])
                    return np.int64(sum(color) % len(stacks))

                values = None if items is None else [{"mask": m, "replacement": r} for m, r in items]
                out_rgb, out_material = s03._apply_regions_to_raster_outputs(
                    rgb, material, solid, values, resolver, stacks)
                assert out_rgb is not rgb and out_material is not material
                return {"rgb": ref(out_rgb), "material": ref(out_material), "looked_up": looked_up}
            add("regions", f"{name}, {np.dtype(material_dtype).name} from {np.dtype(stack_dtype).name}", {
                "rgb": ref(rgb), "material": ref(material), "solid": ref(solid), "stacks": ref(stacks),
                "regions": None if items is None else [
                    {"mask": None if m is None else ref(m), "replacement": r} for m, r in items]}, call)


def main() -> None:
    resize()
    connected()
    replace()
    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", {"cases": cases})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic input (formulas and fixed seeds)",
                   license="AGPL-3.0-only")
    print(len(cases), "cases,", len(arrays), "arrays,", (OUT / "arrays.npz").stat().st_size, "bytes")
    for text in sorted({f"{c['fn']}: {c['error']['type']}: {c['error']['message']}" for c in cases if "error" in c}):
        print(text)


if __name__ == "__main__":
    main()
