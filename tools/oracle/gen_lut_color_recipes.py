# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of utils/color_recipe_logger.py.

    tools/oracle/run.sh python tools/oracle/gen_lut_color_recipes.py           # tests/fixtures/lut_color/recipes.json
    tools/oracle/run.sh python tools/oracle/gen_lut_color_recipes.py --check   # the same below build/, to compare

All arrays are made here. LUTs can have any dtype, because an uploaded .npz is used as it is (lut_manager.py:2821,
lut_loader.py:485), so integers beyond 2**53 and float LUTs are included. Only the clock is replaced. The
comparison rules are in web/test/lut_color_recipes.test.ts.
"""
from __future__ import annotations

import base64
import os
import sys
from datetime import datetime
from types import SimpleNamespace
from typing import Any, Callable

import numpy as np

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

import utils.color_recipe_logger as module
from config import LUTMetadata, PaletteEntry
from utils.color_recipe_logger import ColorRecipeLogger, _count_unique_color_stack_combinations

rng = np.random.default_rng(407)
OUTPUT = DATA / "recipes"
OUTPUT.mkdir(parents=True, exist_ok=True)
I64, U64 = np.iinfo(np.int64), np.iinfo(np.uint64)


def stored(array: np.ndarray) -> dict[str, Any]:
    """float16 is stored as float32, as it is after loading a file in the web version."""
    data = array.astype(np.float32) if array.dtype == np.float16 else array
    return {"dtype": str(array.dtype), "shape": list(array.shape), "data": base64.b64encode(data.tobytes()).decode()}


def attempt(function: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"value": function()}
    except Exception as exc:
        return {"error": [type(exc).__name__, str(exc)]}


# ---- _count_unique_color_stack_combinations ----

counts: list[dict[str, Any]] = []


def count(rgb: np.ndarray, stacks: np.ndarray, mask: np.ndarray) -> None:
    counts.append({
        "rgb": stored(rgb), "stacks": stored(stacks), "mask": stored(mask),
        # Text, because integers can be beyond 2**53.
        "result": attempt(lambda: [repr(item) for item in _count_unique_color_stack_combinations(rgb, stacks, mask)]),
    })


def pick(values: list[Any], shape: tuple[int, ...], dtype: Any) -> np.ndarray:
    return np.array(values, dtype=dtype)[rng.integers(0, len(values), shape)]


H, W = 6, 9
some = rng.random((H, W)) < 0.8
COLOR = {
    "uint8": [0, 1, 255], "int16": [0, 255, 256, -1], "uint16": [1, 255], "int32": [0, 255], "uint32": [0, 2**32 - 1],
    "int64": [0, 255, 2**53, 2**53 + 1, I64.min, I64.max], "uint64": [0, 2**63, 2**53 + 1, U64.max],
    "float16": [0.0, 0.5, 1.0, 255.0], "float32": [0.2, 0.7, 1.0, 255.9, -0.5, -0.0], "float64": [1.5, 1.0, 2.0**60, -1e9],
    "bool": [False, True],
}
STACK = {
    "int8": [-1, 0, 7], "uint8": [0, 255], "int16": [0, 255, 256], "int32": [-1, 0, 3], "int64": [0, 255, 300, I64.min, I64.min + 1],
    "uint64": [0, 1, 2**63, 2**63 + 1], "float32": [0.0, 0.4, 2.9, -0.9], "float64": [0.0, 1.0, 2.0**53], "bool": [False, True],
}
for color_type, colors in COLOR.items():
    count(pick(colors, (H, W, 3), color_type), pick([0, 1], (H, W, 5), "int32"), some)
for stack_type, materials in STACK.items():
    for layers in (2, 5, 6):
        count(pick([3, 9], (H, W, 3), "uint8"), pick(materials, (H, W, layers), stack_type), some)
for layers in (0, 1, 8):
    count(pick([3, 9], (H, W, 3), "uint8"), pick([0, 255], (H, W, layers), "uint8"), some)
for channels in (1, 2, 4):
    count(pick([3, 9], (H, W, channels), "uint8"), pick([0, 1], (H, W, 5), "uint8"), some)
small_rgb, small_stacks = pick([1, 2], (2, 3, 3), "uint8"), pick([1, 2], (2, 3, 5), "int32")
for mask in (np.zeros((2, 3), bool), np.ones((2, 3), bool), np.ones((3, 3), bool), np.ones((2, 4), bool), np.ones((1, 4), bool)):
    count(small_rgb, small_stacks, mask)
count(small_rgb, small_stacks[:, :2], np.ones((2, 3), bool))
count(np.zeros((0, 0, 3), np.uint8), np.zeros((0, 0, 5), np.int32), np.zeros((0, 0), bool))
# NaN and infinities are converted to int64 to find equal rows. The first row of each group is then read as int.
special = np.zeros((1, 4, 3), np.float64)
for values in ([0.0, np.nan, 1.0, np.nan], [np.nan, 0.0, 1.0, 0.0], [1e300, np.inf, 1.0, 9.3e18], [np.inf, 1.0, 1.0, 1.0],
               [-9.3e18, -np.inf, float(I64.min), 0.0]):
    for dtype in (np.float64, np.float32):
        data = special.copy()
        data[0, :, 1] = values
        with np.errstate(all="ignore"):
            count(data.astype(dtype), np.zeros((1, 4, 5), np.int32), np.ones((1, 4), bool))

# ---- colour names ----

NAMES = ["白色/White", "黑色/Black", "红色/Red", "绿色/Green", "青色/Cyan", "蓝色/Blue", "品红/Magenta", "黄色/Yellow",
         "橙色/Orange", "红调/Reddish", "绿调/Greenish", "蓝调/Blueish"]
limits = [0, 14, 15, 49, 50, 51, 99, 100, 101, 119, 120, 121, 149, 150, 151, 179, 180, 181, 199, 200, 201, 239, 240, 241, 255]
name_colors = np.concatenate([pick(limits, (1968, 3), "uint8"), pick([240, 241, 255], (16, 3), "uint8"), pick([0, 14, 15], (16, 3), "uint8")])
found = "".join(
    "0123456789ab"[NAMES.index(name)]
    for at in range(0, len(name_colors), 8)
    for name in ColorRecipeLogger("a.npy", name_colors[at:at + 8], np.zeros((8, 5), int), "x").color_names
)
assert set(found) == set("0123456789ab")

# ---- reports ----


class Clock:
    value = datetime(2026, 1, 2, 3, 4, 5)

    @classmethod
    def now(cls) -> datetime:
        return cls.value


module.datetime = Clock
reports: list[dict[str, Any]] = []


def report(
    lut_rgb: np.ndarray, ref_stacks: np.ndarray, matched_rgb: np.ndarray, mask: np.ndarray | None = None, *,
    lut_path: str | None = "/luts/样例 LUT.npz", model: str = "模型.3mf", mode: str = "8-Color Max",
    palette: list[str] | None = None, time: tuple[int, ...] = (2026, 1, 2, 3, 4, 5),
    material: np.ndarray | None = None,
) -> None:
    Clock.value = datetime(*time)
    if mask is None:
        mask = np.ones(matched_rgb.shape[:2], bool)
    if material is None:
        material = np.zeros((*matched_rgb.shape[:2], 5), np.int32)
    metadata = None if palette is None else LUTMetadata(palette=[PaletteEntry(color=c, material="PLA") for c in palette])
    processor = SimpleNamespace(lut_rgb=lut_rgb, ref_stacks=ref_stacks, color_mode=mode)
    if lut_path is not None:
        processor.lut_path = lut_path

    def run() -> Any:
        path = ColorRecipeLogger.create_from_processor(processor, str(OUTPUT), model, matched_rgb, material, mask, metadata)
        with open(path, encoding="utf-8", newline="") as file:
            return [os.path.relpath(path, OUTPUT), file.read()]

    reports.append({
        "lut_rgb": stored(lut_rgb), "ref_stacks": stored(ref_stacks), "matched_rgb": stored(matched_rgb),
        "material": stored(material), "mask": stored(mask), "lut_path": lut_path, "model": model, "mode": mode,
        "palette": palette, "time": list(time), "result": attempt(run),
    })


BASE = np.array([
    [255, 255, 255], [0, 0, 0], [220, 30, 30], [30, 180, 30], [0, 132, 212], [0, 53, 142], [220, 20, 170], [250, 230, 20],
    [100, 100, 100], [255, 255, 255], [101, 100, 100],
], np.uint8)  # row 9 is the same colour as row 0
PURE = np.array([[i] * 5 for i in range(8)] + [[0, 1, 2, 3, 4], [7, 7, 7, 7, 6], [2] * 5], np.int32)
# 1234 pixels of the first colour, 20 of the next two each, then 1 of each; order and ties matter.
flat = np.concatenate([np.repeat(BASE[[2]], 20, 0), np.repeat(BASE[[0]], 1234, 0), np.repeat(BASE[[8]], 20, 0), BASE[1:8]])
image = flat.reshape(1, -1, 3)
missing = np.array([[[99, 100, 101], [128, 128, 128], [1, 1, 1], [254, 255, 255], [100, 101, 100], [255, 0, 255]]], np.uint8)

report(BASE, PURE, image)
report(BASE, PURE, image, rng.random(image.shape[:2]) < 0.5, time=(999, 12, 31, 23, 59, 59), palette=["White", "红", "😀 face"])
report(BASE, PURE, missing, lut_path=None, model="a.b.3mf", palette=[])
report(BASE, PURE, missing, lut_path="folder/", model="noext", palette=[f"Colour number {i} is long" for i in range(10)])
report(BASE, PURE, missing, np.zeros((1, 6), bool), model=".hidden", mode="")
for model in ("..x", "a.", "", "...", "x y.tar.gz", ".a.b"):
    report(BASE[:1], PURE[:1], BASE[None, :1], model=model, lut_path="x.npy")
report(BASE[:7], PURE[:7], missing)  # fewer than 8 colours: general names
report(BASE, PURE.astype(np.int8) - 1, missing, material=np.full((1, 6, 6), -1, np.int8))  # material -1 has no slot
report(BASE, np.full((11, 5), 12, np.uint8), missing[:, :2])
report(BASE, PURE[:, :1], missing[:, :2])
report(BASE, PURE[:, :0], missing[:, :2])
report(BASE, PURE.astype(np.float32) + np.float32(0.25), missing[:, :2])
report(BASE, PURE.astype(np.float64), missing[:, :2])
report(BASE, np.where(PURE == 1, I64.max, PURE.astype(np.int64)), BASE[None, :3])
report(BASE, np.where(PURE == 1, U64.max, PURE.astype(np.uint64)), BASE[None, :3])
report(np.zeros((0, 3), np.uint8), np.zeros((0, 5), np.int32), missing)  # a model package without measured colours
report(BASE, PURE[:4], BASE[None, 4:6])  # index out of range when adding a mapping
report(BASE[:2], PURE, BASE[None, :2])  # and in the report
report(BASE, PURE, missing, palette=["a", "\ud83d"])
report(BASE, PURE, missing, palette=["a", "\ude00\ud83d\ud83d", "😀"])
report(BASE.astype(np.float32) + np.float32(0.75), PURE, missing)
report(BASE.astype(np.float16) - np.float16(0.5), PURE, BASE.astype(np.float16)[None, :4])
report(BASE.astype(bool), PURE, BASE.astype(bool)[None, :4])
report(BASE.astype(np.int32) * 2 - 100, PURE, BASE.astype(np.int32)[None, :4] * 2 - 100)  # below 0 and above 255
for bad in (np.nan, np.inf, -np.inf):
    for row in (3, 9):
        lut = BASE.astype(np.float64)
        lut[row, 1] = bad
        report(lut, PURE, missing[:, :1])


def extreme(rows: list[list[Any]], dtype: Any, targets: Any = missing) -> None:
    lut = np.concatenate([np.array(rows, dtype=dtype), BASE[: 11 - len(rows)].astype(dtype)])
    with np.errstate(all="ignore"):
        report(lut, PURE, targets, lut_path="x.npz", model="x.3mf")


far = np.array([[[100, 101, 100], [255, 0, 255]]], np.uint8)
high, low = I64.max, I64.min
extreme([[low, 0, 0]], "int64", far)  # the difference is larger than int64: it becomes positive
extreme([[low + 100, 0, 0]], "int64", far)  # abs(int64 min) is negative
extreme([[low + 100, 101, 100], [low + 255, 0, 255]], "int64", far)
extreme([[high, high, 0], [high, high, high], [low + 100, low + 101, 0]], "int64", far)  # the sum is too large
extreme([[2**53 + 1, 0, 0], [2**53, 0, 0]], "int64", np.array([[[2**53 + 1, 0, 0], [2**53 + 2, 0, 0], [2**53 - 1, 0, 0]]]))
extreme([[2**62, 2**53 + 1, 5], [2**62, 2**53, 5]], "int64", np.array([[[2**62, 2**53 + 1, 6], [2**62 + 1, 2**53, 5], [high, low, 0]]]))
extreme([[2**63 + 5, 0, 0], [U64.max, 0, 0], [2**63, 2**63, 2**63]], "uint64", far)
extreme([[U64.max, 0, 0], [2**63, 0, 0]], "uint64", np.array([[[U64.max, 0, 0], [U64.max - 1, 0, 0], [2**63, 1, 0]]], "uint64"))
extreme([[1e19, 0.0, 0.0], [-1e19, 0.0, 0.0], [1e300, 1e300, 0.0], [2.0**63, 0.0, 0.0]], "float64", far)
extreme([[2.0**53, 0.5, 0.0], [9007199254740994.0, 0.0, 0.9]], "float64", far)

# ---- add_mapping() with other values ----

direct = ColorRecipeLogger("/a/b.json", BASE, PURE, "mode")
MAPPINGS = [((0, 1, 2), (3, 4, 5), 8, 0), ((-1, 256, 4096), (255, 16, -300), 1, 1000), ((1, 2, 3), (1, 2, 3), 2, 1234567), ((9, 9, 9), (9, 9, 9), 3, 1000)]
for original, matched, index, pixels in MAPPINGS:
    direct.add_mapping(original, matched, index, pixels)
Clock.value = datetime(2026, 10, 20, 0, 0, 0)
direct.generate_report(str(OUTPUT / "direct.txt"), "model")

save_json((DATA if "--check" in sys.argv[1:] else FIXTURES) / "lut_color" / "recipes.json", {
    "counts": counts,
    "names": {"names": NAMES, "colors": stored(name_colors), "found": found},
    "reports": [{**item, "palette": item["palette"] and [list(map(ord, name)) for name in item["palette"]]} for item in reports],
    "direct": {
        "lut_rgb": stored(BASE), "ref_stacks": stored(PURE), "mappings": MAPPINGS, "records": direct.mappings,
        "text": (OUTPUT / "direct.txt").read_text(encoding="utf-8"),
    },
})
print(len(counts), "counts,", len(name_colors), "names,", len(reports), "reports")
