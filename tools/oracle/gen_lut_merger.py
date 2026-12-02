# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/lut_merger.py (LUTMerger and the module helpers).

    ORACLE_DATA=lut-merger tools/oracle/run.sh python tools/oracle/gen_lut_merger.py

Inputs are made here with formulas, or are files of the LUT library fixtures (tests/fixtures/lut/library, read only).
Files written by the original go to a new folder below the oracle data directory and are read back. Local path
prefixes are removed before anything is saved. Writes tests/fixtures/lut/merger/expected.json. The comparison rules
are in web/test/lut_merger.test.ts.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Callable

import numpy as np

from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json

deterministic()

from config import LUTMetadata
from core import lut_merger
from core.lut_merger import LUTMerger
from utils.lut_manager import LUTManager

LIB = FIXTURES / "lut" / "library"
WORK = DATA / f"work-{os.getpid()}"
WORK.mkdir(parents=True)
os.environ.pop("LUMINA_CUSTOM_LUT_DIR", None)
os.environ.pop("LUMINA_CLOUD_LUT_DIR", None)
LUTManager.LUT_PRESET_DIR = str(LIB / "lut-preset")
LUTManager.invalidate_preset_cache()
rng = np.random.default_rng(1204)


def local(text: str) -> str:
    for root in (WORK.resolve(), WORK, LIB.resolve(), LIB):
        text = text.replace(str(root) + "/", "")
    return text


def lib(relative: str) -> str:
    return str(LIB / "lut-preset" / relative)


def spec(array: np.ndarray) -> dict[str, Any]:
    return {"dtype": array.dtype.name, "shape": list(array.shape), "data": array.reshape(-1).tolist()}


def from_spec(value: dict[str, Any] | None) -> np.ndarray | None:
    if value is None:
        return None
    return np.array(value["data"], dtype=value["dtype"]).reshape(value["shape"])


def summary(array: np.ndarray | None, full: bool = False) -> Any:
    if array is None:
        return None
    array = np.asarray(array)
    if full or array.size <= 60:
        return spec(array)
    return {"dtype": array.dtype.name, "shape": list(array.shape), "digest": array_digest(array)}


def attempt(function: Callable[[], Any]) -> Any:
    try:
        return {"value": function()}
    except Exception as exc:
        return {"error": [type(exc).__name__, local(str(exc))]}


METADATA: dict[str, dict[str, Any]] = {
    "m8": {"palette": {"White": {"material": "PLA Basic"}, "Cyan": {"material": "PLA"}, "Magenta": {"material": "PLA"},
                       "Yellow": {"material": "PLA"}, "Black": {"material": "PLA"}, "Red": {"material": "PETG", "hex_color": "#EE0000"},
                       "Deep Blue": {"material": "PLA"}, "Green": {"material": "PLA"}},
           "manufacturer": "M8", "type": "PLA", "color_mode": "8-Color Max", "max_color_layers": 5, "layer_height_mm": 0.08,
           "line_width_mm": 0.42, "base_layers": 10, "base_channel_idx": 0, "layer_order": "Top2Bottom"},
    "bw_empty": {"palette": {}, "color_mode": "BW (Black & White)", "layer_height_mm": 0.08000001, "line_width_mm": 0.4},
    "m6": {"palette": {"White": {"material": "PLA Basic"}, "Cyan": {"material": "PLA", "hex_color": "#00FFFF"},
                       "Magenta": {"material": "PLA"}, "Green": {"material": "PLA"}, "Yellow": {"material": "PLA"},
                       "Black": {"material": "PLA"}, "Orange": {"material": "PLA"}, "Brown": {"material": "PLA"}},
           "manufacturer": "M6", "color_mode": "6-Color (RYBWGK 1296)", "layer_height_mm": 0.1, "line_width_mm": 0.42,
           "base_layers": 4, "base_channel_idx": 1, "layer_order": "Bottom2Top"},
    "rybw4": {"palette": {"White": {"material": "PLA Basic"}, "Red": {"material": "A"}, "Yellow": {"material": "B"},
                          "Blue": {"material": "C"}}, "color_mode": "4-Color (RYBW)", "layer_height_mm": 0.12},
    "pred_a": {"palette": {"White": {"material": "PLA Basic"}, "Red": {"material": "PLA"}}, "color_mode": "8-Color Max",
               "runtime_package": {"modes": [1, 2.5], "名": "x"}, "schema_version": "2.0", "capabilities": ["z", "custom_recipe"]},
    "pred_b": {"palette": {"White": {"material": "PLA Basic"}, "Red": {"material": "PLA"}}, "color_mode": "BW",
               "runtime_package": {"名": "x", "modes": [1, 2.5]}, "schema_version": "2.0", "capabilities": ["custom_recipe", "z"]},
    "pred_c": {"palette": {"White": {"material": "PLA Basic"}, "Red": {"material": "PLA"}}, "color_mode": "BW",
               "runtime_package": {"modes": [1, 2.6]}, "schema_version": "2.0"},
    "pred_d": {"palette": {"White": {"material": "PLA Basic"}, "Black": {"material": "PLA"}}, "color_mode": "BW",
               "runtime_package": {"modes": [1, 2.5], "名": "x"}, "schema_version": "2.0", "capabilities": ["z", "custom_recipe"]},
    "plain_d": {"palette": {"White": {"material": "PLA Basic"}, "Black": {"material": "PLA"}}, "color_mode": "BW"},
}


def meta(name: str) -> LUTMetadata:
    return LUTMetadata.from_dict(json.loads(json.dumps(METADATA[name])))


def meta_text(metadata: LUTMetadata | None) -> str | None:
    return None if metadata is None else json.dumps(metadata.to_dict(), ensure_ascii=False)


# ---- detect_color_mode and load_lut_with_stacks on library files ----
DETECT = ["BW 黑白.npy", "RYBW top.npy", "sub/dir/CMYW 6-color.npy", "Custom/flat8色.npy", "sub/5COLOR.npy",
          "Custom/merged.npz", "Custom/no_rgb.npz", "Custom/plain.npz", "Cloud/merged3d.npz", "Custom/keyed.json",
          "Custom/a.json", "Custom/keyed_count.json", "Custom/keyed_mode.json", "Custom/nested_mode.json",
          "Custom/keyed6.json", "Custom/flat.json", "Custom/keyed_missing.json", "Custom/keyed.msgpack", "Custom/pkg.msgpack",
          "Custom/a.npy", "Custom/int64.npy", "Custom/one_dim.npy", "Custom/empty.npy", "Custom/uint16.npy", "UPPER.NPY",
          "Custom/missing.npy", "ab-BW-cd.npy"]
detect_results = [[name, attempt(lambda: list(LUTMerger.detect_color_mode(lib(name))))] for name in DETECT]

LOAD: list[list[str]] = [[name, r["value"][0]] for name, r in detect_results
                         if "value" in r and isinstance(r["value"][0], str)]
LOAD += [["sub/dir/CMYW 6-color.npy", "6-Color"], ["Custom/a.npy", "4-Color"], ["BW 黑白.npy", "Merged"],
         ["BW 黑白.npy", "6-Color"], ["BW 黑白.npy", "8-Color"], ["BW 黑白.npy", "5-Color Extended"], ["BW 黑白.npy", "BW"],
         ["Custom/keyed.json", "6-Color"], ["Custom/a.json", "4-Color"], ["Custom/keyed_nopalette.json", "4-Color"],
         ["Custom/flat.json", "8-Color"], ["Custom/keyed.msgpack", "4-Color"], ["Custom/empty.npy", "BW"],
         ["Custom/empty.npy", "6-Color"], ["Custom/keyed_count.json", "6-Color (RYBWGK 1296)"], ["Custom/one_dim.npy", "4-Color"],
         ["Custom/merged.npz", "BW"]]


def load(name: str, mode: str) -> Any:
    rgb, stacks = LUTMerger.load_lut_with_stacks(lib(name), mode)
    return {"rgb": summary(rgb), "stacks": summary(stacks)}


load_results = [[case, attempt(lambda: load(*case))] for case in LOAD]

# ---- _rebuild_stacks_from_index called directly ----
rgb6 = np.array([[0, 0, 0], [255, 255, 255], [12, 200, 7], [128, 128, 128], [255, 0, 0], [1, 2, 3]], dtype=np.uint8)
REBUILD: list[list[Any]] = [
    [spec(rgb6), 0, "BW", "x.npy"], [spec(rgb6), 6, "4-Color", None], [spec(rgb6), 6, "4-Color", "a-CMYW.npy"],
    [spec(rgb6), 1296, "6-Color", None], [spec(rgb6), 3, "6-Color", "x-rybw.npy"], [spec(rgb6), 2468, "5-Color Extended", "x.json"],
    [spec(rgb6), 3, "5-Color Extended", "lut-preset/Custom/merged.npz"], [spec(rgb6), 6, "Unknown", "x.npy"],
    [spec(rgb6), 6, "5-Color Extended", "y.npy"],
]


def rebuild(rgb: dict[str, Any], count: int, mode: str, path: str | None) -> Any:
    real = path if path is None or not path.startswith("lut-preset/") else str(LIB / path)
    out_rgb, stacks = LUTMerger._rebuild_stacks_from_index(from_spec(rgb), count, mode, real)
    return {"rgb": summary(out_rgb), "stacks": summary(stacks)}


rebuild_results = [[case, attempt(lambda: rebuild(*case))] for case in REBUILD]

# ---- simple functions ----
COMPAT = [[], ["6-Color"], ["BW", "4-Color"], ["6-Color", "BW", "4-Color"], ["6-Color", "Merged"],
          ["8-Color", "Merged", "5-Color Extended"], ["8-Color", "6-Color", "BW"], ["6-Color", "8-Color"],
          ["6-Color", "5-Color Extended", "x"], ["4-Color", "BW"]]
compat_results = [[case, list(LUTMerger.validate_compatibility(case))] for case in COMPAT]

PRINT = [[], ["m8"], ["m8", "m8"], ["m8", "bw_empty"], ["m8", "bw_empty", "m6", "rybw4"], ["rybw4", "m6"]]
print_results = [[case, list(LUTMerger.validate_print_params([meta(n) for n in case]))] for case in PRINT]

stacks_small = np.array([[0, 1, 1, 0, 1], [1, 1, 1, 1, 1], [0, 0, 0, 0, 0]], dtype=np.int64)
NORMALIZE: list[list[Any]] = [
    [None, "BW", None, None], [spec(stacks_small), "BW", "x.npy", None],
    [spec(np.array([[0, 1, 2, 3, 3], [3, 2, 1, 0, 0]], dtype=np.float64) + 0.5), "4-Color", "my CMYW.npy", None],
    [spec(np.array([[0, 1, 2, 3, 3]], dtype=np.int32)), "4-Color", "x.npy", "rybw4"],
    [spec(np.array([0, 1], dtype=np.int32)), "BW", None, None], [spec(np.zeros((0, 5), dtype=np.int32)), "BW", None, None],
    [spec(np.array([[0, 1, 2, 3, 4, 5]], dtype=np.int32)), "6-Color", "x.npy", "m6"],
    [spec(np.array([[0, 1, 2, 3, 4, 5]], dtype=np.int32)), "6-Color", "x.npy", None],
    [spec(np.array([[0, 1, 2, 3, 4, 7]], dtype=np.int32)), "5-Color Extended", None, None],
    [spec(np.array([[0, 1, 2, 3, 4, 7]], dtype=np.int32)), "8-Color", None, None],
    [spec(np.array([[0, 1, 2, 3, 4, 7]], dtype=np.int32)), "Odd", "x.npy", None],
]


def normalize(stacks: Any, mode: str, path: str | None, metadata: str | None) -> Any:
    result = LUTMerger.normalize_stacks_for_compare(from_spec(stacks), mode, path, None if metadata is None else meta(metadata))
    return spec(result)


normalize_results = [[case, attempt(lambda: normalize(*case))] for case in NORMALIZE]
labels = LUTMerger._recipe_labels_from_key((-1, 0, 7, 8, -2, 3))

# ---- compare_luts_by_recipe ----
cmp_rgb_a = np.array([[10, 20, 30], [200, 100, 50], [0, 0, 0], [255, 255, 255], [90, 90, 90], [10, 20, 31], [5, 5, 5]], dtype=np.uint8)
cmp_st_a = np.array([[0, 1, 2, 3, 4], [1, 1, 1, 1, 1], [0, 0, 0, 0, 0], [4, 4, 4, 4, 4], [1, 1, 1, 1, 1], [2, 2, 2, 2, 2],
                     [0, 1, 2, 3, 5]], dtype=np.int32)
cmp_rgb_b = np.array([[10, 20, 30], [180, 110, 60], [3, 1, 0], [250, 250, 250], [0, 0, 255], [11, 21, 30]], dtype=np.uint8)
cmp_st_b = np.array([[0, 1, 2, 3, 4], [1, 1, 1, 1, 1], [0, 0, 0, 0, 0], [4, 4, 4, 4, 4], [7, 7, 7, 7, 7]], dtype=np.int64)
COMPARE: list[list[Any]] = [
    [spec(cmp_rgb_a), spec(cmp_st_a), spec(cmp_rgb_b), spec(cmp_st_b), 3],
    [spec(cmp_rgb_a), spec(cmp_st_a), spec(cmp_rgb_b), spec(cmp_st_b), 10],
    [spec(cmp_rgb_a[:2]), spec(cmp_st_a[:2]), spec(cmp_rgb_b[2:4]), spec(cmp_st_b[2:4]), 10],
    [spec(cmp_rgb_a[:0]), spec(cmp_st_a[:0]), spec(cmp_rgb_b), spec(cmp_st_b), 10],
    [spec(cmp_rgb_a[:, :2]), spec(cmp_st_a), spec(cmp_rgb_b), spec(cmp_st_b), 10],
    [spec(cmp_rgb_a), spec(cmp_st_a), spec(cmp_rgb_b[:, :2]), spec(cmp_st_b), 10],
    [spec(cmp_rgb_a), spec(cmp_st_a[0]), spec(cmp_rgb_b), spec(cmp_st_b), 10],
    [spec(cmp_rgb_a), spec(cmp_st_a.astype(np.float64) + 0.25), spec(cmp_rgb_b), spec(np.zeros((6, 6), dtype=np.int32)), 10],
]


def compare(rgb_a: Any, st_a: Any, rgb_b: Any, st_b: Any, top_n: int) -> Any:
    return LUTMerger.compare_luts_by_recipe(from_spec(rgb_a), from_spec(st_a), from_spec(rgb_b), from_spec(st_b), top_n=top_n)


compare_results = [[case, attempt(lambda: compare(*case))] for case in COMPARE]

# Library LUTs: load, normalize and compare, as the /compare route does.
COMPARE_FILES = [["RYBW top.npy", "Custom/a.npy"], ["sub/dir/CMYW 6-color.npy", "sub/dir/CMYW 6-color.npy"],
                 ["BW 黑白.npy", "RYBW top.npy"], ["Custom/keyed.json", "Custom/a.json"]]


def compare_files(name_a: str, name_b: str) -> Any:
    out = []
    for name in (name_a, name_b):
        mode, _ = LUTMerger.detect_color_mode(lib(name))
        rgb, stacks = LUTMerger.load_lut_with_stacks(lib(name), mode)
        _, _, metadata = LUTManager.load_lut_with_metadata(lib(name))
        out.append((rgb, LUTMerger.normalize_stacks_for_compare(stacks, mode, lib(name), metadata=metadata)))
    return LUTMerger.compare_luts_by_recipe(out[0][0], out[0][1], out[1][0], out[1][1], top_n=10)


compare_file_results = [[case, attempt(lambda: compare_files(*case))] for case in COMPARE_FILES]

# ---- palettes ----
PALETTES = [[["m8", "m6", "rybw4"], [3, 2, 1]], [["m6", "m8"], [2, 2]], [["rybw4", "m6", "pred_d"], [1, 1, 5]], [["m8"], [0, 1, 2]], [[], []]]
palette_results = [[case, [[e.color, e.material, e.hex_color, e.color_name]
                           for e in LUTMerger.merge_palettes([meta(n) for n in case[0]], case[1])]] for case in PALETTES]
REMAPS = [["m8", "m6"], ["m6", "rybw4"], ["rybw4", "rybw4"], ["bw_empty", "m8"]]
remap_results = [[case, sorted(LUTMerger.build_channel_remap_by_name(meta(case[0]).palette, meta(case[1]).palette).items())]
                 for case in REMAPS]
REINDEX: list[list[Any]] = [
    [spec(np.array([[0, 5, 3, 6, -1], [0, 0, 0, 0, 0]], dtype=np.int32)), "rybw4"],
    [spec(np.array([[0, 5, 3, 6, -1]], dtype=np.int64)), "m8"],
    [spec(np.array([[0, 1, 9, 4, -1]], dtype=np.int32)), "rybw4"],
    [spec(np.array([[0, 7, 4, 1, 2]], dtype=np.int32)), "m6"],
    [None, "m8"],
]


def reindex(stacks: Any, palette: str) -> Any:
    result = LUTMerger.reindex_canonical_stacks_for_palette(from_spec(stacks), meta(palette).palette)
    return None if result is None else spec(result)


reindex_results = [[case, attempt(lambda: reindex(*case))] for case in REINDEX]

# ---- merge_luts ----
rgb_8 = np.array([[100, 100, 100], [101, 100, 100], [0, 0, 0], [250, 10, 10], [10, 250, 10], [10, 10, 250]], dtype=np.uint8)
st_8 = np.array([[0, 1, 2, 3, 4], [1, 1, 1, 1, 1], [4, 4, 4, 4, 4], [5, 5, 5, 5, 5], [7, 7, 7, 7, 7], [6, 6, 6, 6, 6]], dtype=np.int64)
rgb_bw = np.array([[0, 0, 0], [255, 255, 255], [128, 128, 128], [99, 100, 100]], dtype=np.uint8)
st_bw = np.array([[4, 4, 4, 4, 4], [0, 0, 0, 0, 0], [0, 4, 0, 4, 0], [4, 0, 4, 0, 4]], dtype=np.int64)
rgb_6 = np.array([[129, 128, 128], [255, 255, 254], [30, 200, 30], [10, 251, 10], [60, 60, 200]], dtype=np.uint8)
st_6 = np.array([[0, 1, 2, 3, 4], [0, 0, 0, 0, 0], [7, 7, 7, 7, 3], [7, 7, 7, 7, 7], [1, 2, 1, 2, 1]], dtype=np.int64)
E8, EBW, E6 = [spec(rgb_8), spec(st_8), "8-Color"], [spec(rgb_bw), spec(st_bw), "BW"], [spec(rgb_6), spec(st_6), "6-Color"]
MERGE: list[dict[str, Any]] = [
    {"entries": [EBW, E8, E6], "threshold": 3.0, "metadata": ["bw_empty", "m8", "m6"], "names": ["bw", "eight", "six"]},
    {"entries": [EBW, E8, E6], "threshold": 0, "metadata": None, "names": None},
    {"entries": [EBW, E8, E6], "threshold": 10.0, "metadata": [], "names": []},
    {"entries": [E6, EBW], "threshold": 1.5, "metadata": ["m6", "bw_empty"], "names": ["a", "b"]},
    {"entries": [E8, EBW], "threshold": 3.0, "metadata": ["pred_a", "pred_b"], "names": None},
    {"entries": [E8, EBW], "threshold": 3.0, "metadata": ["pred_a", "pred_c"], "names": None},
    {"entries": [E8, EBW], "threshold": 3.0, "metadata": ["pred_a", "pred_d"], "names": None},
    {"entries": [E8, EBW], "threshold": 3.0, "metadata": ["pred_d", "plain_d"], "names": None},
    {"entries": [], "threshold": 3.0, "metadata": None, "names": None},
    {"entries": [E8, [spec(rgb_6), spec(np.zeros((5, 6), dtype=np.int32)), "5-Color Extended"]], "threshold": 3.0,
     "metadata": None, "names": None},
    {"entries": [E8, [spec(rgb_8[:0]), spec(st_8[:0]), "BW"]], "threshold": 3.0, "metadata": None, "names": None},
    {"entries": [[spec(rgb_8[:0]), spec(st_8[:0]), "BW"]], "threshold": 3.0, "metadata": None, "names": None},
    {"entries": [E8, EBW], "threshold": 3.0, "metadata": ["m8", "bw_empty"], "names": None, "output": "Merged_out.npz"},
    {"entries": [E8, EBW], "threshold": 3.0, "metadata": None, "names": None, "output": "Merged_none.npz"},
    {"library": [["BW 黑白.npy", "BW"], ["sub/dir/CMYW 6-color.npy", "6-Color"], ["RYBW top.npy", "4-Color"]], "threshold": 3.0,
     "metadata": None, "names": ["BW 黑白", "CMYW 6-color", "RYBW top"]},
]


def merge(case: dict[str, Any]) -> Any:
    if "library" in case:
        entries = [(*LUTMerger.load_lut_with_stacks(lib(name), mode), mode) for name, mode in case["library"]]
    else:
        entries = [(from_spec(rgb), from_spec(stacks), mode) for rgb, stacks, mode in case["entries"]]
    metadata = None if case["metadata"] is None else [meta(name) for name in case["metadata"]]
    output = str(WORK / case["output"]) if "output" in case else None
    rgb, stacks, stats = LUTMerger.merge_luts(entries, dedup_threshold=case["threshold"], metadata_list=metadata,
                                              output_path=output, source_names=case["names"])
    saved = None
    if output is not None and Path(output).exists():
        with np.load(output) as data:
            saved = {key: spec(data[key]) if key != "metadata_json" else str(data[key]) for key in data.files}
    sources = stats["entry_sources"]
    return {
        "rgb": summary(rgb), "stacks": summary(stacks),
        "stats": {key: stats[key] for key in ("total_before", "total_after", "exact_dupes", "similar_removed", "warnings")},
        "merged_metadata": meta_text(stats["merged_metadata"]),
        "entry_sources": sources if len(sources) <= 60 else {"count": len(sources), "joined": "\n".join(sources)},
        "saved": saved,
        "inputs_unchanged": None if metadata is None else [meta_text(m) == meta_text(meta(n)) for m, n in zip(metadata, case["metadata"])],
    }


merge_results = [[case, attempt(lambda: merge(case))] for case in MERGE]

# ---- save_merged_lut ----
SAVE = [["Merged_x.npz", spec(rgb_8), spec(st_8)], ["Merged_y.json", spec(rgb_8.astype(np.int64) + 200), spec(st_8.astype(np.float64))],
        ["noext", spec(rgb_8[:1]), spec(st_8[:1])]]


def save(name: str, rgb: Any, stacks: Any) -> Any:
    path = LUTMerger.save_merged_lut(from_spec(rgb), from_spec(stacks), str(WORK / name))
    with np.load(path) as data:
        arrays = {key: spec(data[key]) for key in data.files}
    return {"path": local(path), "arrays": arrays}


save_results = [[case, attempt(lambda: save(*case))] for case in SAVE]

out = {
    "metadata": METADATA,
    "detect": detect_results,
    "load": load_results,
    "rebuild": rebuild_results,
    "compat": compat_results,
    "print_params": print_results,
    "normalize": normalize_results,
    "labels": labels,
    "compare": compare_results,
    "compare_files": compare_file_results,
    "palettes": palette_results,
    "remaps": remap_results,
    "reindex": reindex_results,
    "merge": merge_results,
    "save_merged": save_results,
    "constants": {
        "size_to_mode": sorted(lut_merger._SIZE_TO_MODE.items()),
        "mode_priority": list(lut_merger._MODE_PRIORITY.items()),
        "mode_max_material": list(lut_merger._MODE_MAX_MATERIAL.items()),
        "detect_by_size": [[n, lut_merger._detect_mode_by_size(n)] for n in (0, 29, 30, 32, 36, 37, 1024, 1296, 2468, 2738, 5)],
    },
}
text = json.dumps(out, ensure_ascii=False, default=str)
for marker in ("/Users/", "/private/", "/var/folders/"):
    at = text.find(marker)
    assert at < 0, f"a local path is left near: {text[max(0, at - 80):at].encode('ascii', 'replace')!r}"
save_json(FIXTURES / "lut" / "merger" / "expected.json", out)
print(len(DETECT), "detect;", len(LOAD), "load;", len(MERGE), "merge;",
      sum("error" in r for _, r in merge_results), "merge errors")
