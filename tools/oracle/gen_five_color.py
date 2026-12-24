# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data of the original five-color query and recipe swatch.

    tools/oracle/run.sh python tools/oracle/gen_five_color.py

Covers core/five_color_combination.py, api/schemas/five_color.py, api/routers/five_color.py and
core/recipe_swatch.py. Writes tests/fixtures/five_color/expected.json.gz and the small LUT files made here
(tests/fixtures/five_color/library/lut-preset/Custom). LUTs shipped with upstream
(tests/fixtures/lut_regression) are copied into the oracle data directory only; the Web test reads them from
upstream/ too.

ImageFont.truetype is replaced by a function that raises OSError. recipe_swatch.py first tries
`ImageFont.truetype("arial.ttf")` and falls back to `ImageFont.load_default()` on OSError; the Web version
only has that fallback (Pillow's bundled default font), and the oracle must not look up system fonts.
So these references cover the load_default branch only. With Arial installed (common on macOS and Windows)
the original legend uses another font; that only changes the legend PNG, not the 3MF.

Requests go to an in-process FastAPI test client with only the five-color router, in a fixed order (the
router keeps an engine cache). The comparison rules are in web/test/five_color_combination.test.ts and
web/test/five_color_router.test.ts.
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import logging
import os
import re
import shutil
from dataclasses import asdict
from pathlib import Path
from typing import Any

import numpy as np

from oracle_common import DATA, FIXTURES, UPSTREAM, array_digest, deterministic
from threemf_common import describe, fix_metadata_date, fixed_uuids

deterministic()

os.environ.pop("LUMINA_CUSTOM_LUT_DIR", None)
os.environ.pop("LUMINA_CLOUD_LUT_DIR", None)

from PIL import ImageFont  # noqa: E402


_truetype = ImageFont.truetype


def _no_font_files(font: Any, *args: Any, **kwargs: Any) -> Any:
    # load_default() itself calls truetype() with the bundled font as a file object; only font names and paths
    # (such as "arial.ttf") fail.
    if isinstance(font, (str, bytes, os.PathLike)):
        raise OSError("cannot open resource")
    return _truetype(font, *args, **kwargs)


ImageFont.truetype = _no_font_files

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import config  # noqa: E402
import utils.bambu_3mf_writer as bambu_writer  # noqa: E402
from api.dependencies import get_file_registry, get_session_store  # noqa: E402
from api.routers import five_color as router_module  # noqa: E402
from core import five_color_combination as fcc  # noqa: E402
from core import recipe_swatch  # noqa: E402
from utils.lut_manager import LUTManager  # noqa: E402

# The 3MF name ("RecipeSwatch_<n>x_<timestamp>") is written into the package (model_settings.config), so the
# time is fixed: the Web test sets its clock to 2026-01-02 03:04:05 local time.
recipe_swatch.time = type("FixedTime", (), {"strftime": staticmethod(lambda _format: "20260102_030405")})

OUT =FIXTURES / "five_color"
fix_metadata_date()
LIB = OUT / "library" / "lut-preset" / "Custom"
WORK = DATA / "five_color"
shutil.rmtree(WORK, ignore_errors=True)
(WORK / "lut-preset" / "Custom").mkdir(parents=True)
REGRESSION = "tests/fixtures/lut_regression"

# ------------------------------------------------------------------------------------------- LUT files made here
if LIB.exists():
    shutil.rmtree(LIB)
LIB.mkdir(parents=True)
rng = np.random.default_rng(20261202)


def rgb_rows(n: int) -> np.ndarray:
    return rng.integers(0, 256, size=(n, 3), dtype=np.uint8)


def product_rows(colors: int, width: int = 5) -> np.ndarray:
    grids = np.meshgrid(*[np.arange(colors)] * width, indexing="ij")
    return np.stack([g.ravel() for g in grids], axis=1).astype(np.int64)


def metadata_json(names: list[str], hexes: list[str | None] | None = None) -> np.ndarray:
    palette = {}
    for index, name in enumerate(names):
        entry: dict[str, Any] = {"material": "PLA Basic" if index % 2 == 0 else "PETG"}
        if hexes and hexes[index]:
            entry["hex_color"] = hexes[index]
        palette[name] = entry
    return np.array(json.dumps({"palette": palette, "max_color_layers": 5}, ensure_ascii=False))


def save_npz(name: str, **arrays: Any) -> None:
    with open(LIB / name, "wb") as handle:
        np.savez(handle, **arrays)


def save_npy(name: str, array: np.ndarray) -> None:
    with open(LIB / name, "wb") as handle:
        np.save(handle, array, allow_pickle=False)


def save_json_file(name: str, value: Any) -> None:
    (LIB / name).write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


stack4 = product_rows(4)
save_npz("npz_stack4.npz", rgb=rgb_rows(1024), stacks=stack4,
         sources=np.array([f"src-{i % 7}" for i in range(1024)]))
mixed6 = np.array([[0, 1, 2, 3, 0, 1], [3, 3, 2, 1, 0, 0], [0, 1, 2, 3, 0, -1], [9, 1, 2, 3, 0, 1],
                   [1, 1, 1, 1, 1, 1], [2, 2, 2, 2, 2, 2]], dtype=np.int64)
save_npz("npz_stack6.npz", rgb=rgb_rows(6), stacks=mixed6)
save_npz("npz_meta.npz", rgb=rgb_rows(243), stacks=product_rows(3),
         metadata_json=metadata_json(["Cyan", "Magenta", "Yellow"], ["#00FFFF", None, "#FFFF00"]))
save_npz("npz_meta_object.npz", rgb=rgb_rows(32), stacks=np.array([[0, 1, 0, 1, "x"]] * 32, dtype=object),
         metadata_json=metadata_json(["White", "Black"]))
save_npz("npz_nostack.npz", rgb=rgb_rows(243))
save_npz("npz_emptystack.npz", rgb=rgb_rows(32), stacks=np.zeros((0, 5), dtype=np.int64))
save_npz("npz_emptycols.npz", rgb=rgb_rows(32), stacks=np.zeros((32, 0), dtype=np.int64))
save_npz("npz_float.npz", rgb=rgb_rows(32).astype(np.float64) + 0.5, stacks=product_rows(2))
save_npz("npz_badshape.npz", rgb=rng.integers(0, 256, size=(10, 4), dtype=np.uint8))
save_npz("npz_norgb.npz", stacks=product_rows(2))
save_npz("npz_textstack.npz", rgb=rgb_rows(5), stacks=np.array(
    [[" 1", "+2", "0", "1", "2"], ["٣", "1", "0", "0", "0"], ["1.5", "1", "1", "1", "1"],
     ["99999999999", "0", "0", "0", "0"], ["2", "2", "2", "2", "-0"]]))
save_npz("npz_boolstack.npz", rgb=rgb_rows(3), stacks=np.array([[True, False, True, False, True]] * 3))
save_npz("npz_mismatch.npz", rgb=rgb_rows(10), stacks=product_rows(2)[:9])
save_npz("npz_range.npz", rgb=np.full((4, 3), 300, dtype=np.uint16), stacks=product_rows(2)[:4])
save_npz("npz_badstackshape.npz", rgb=rgb_rows(4), stacks=np.zeros((4, 4), dtype=np.int64))
save_npz("npz_unsupported.npz", rgb=rgb_rows(7), stacks=np.full((7, 5), 9, dtype=np.int64))
save_npy("npy_unknown.npy", rgb_rows(10))
save_npy("npy_onedim.npy", np.arange(7, dtype=np.uint8))
save_npy("npy_cube.npy", rgb_rows(32).reshape(4, 8, 3))
save_npy("npy_bw32.npy", rgb_rows(32))
save_json_file("npy_bw32.json", [{"source": f"bw-{i}"} if i % 3 else "plain" for i in range(32)])
(LIB / "npz_corrupt.npz").write_bytes(b"PK\x03\x04 not a zip")
save_json_file("keyed5.json", {
    "palette": {"White": {"material": "PLA Basic", "hex_color": "#FFFFFF"},
                "Red": {"material": "PETG", "hex_color": "#DC143C"},
                "Blue": {"material": "PLA Basic", "hex_color": "#0064F0"}},
    "max_color_layers": 5,
    "entries": [{"rgb": [int(v) for v in rgb_rows(1)[0]], "recipe": [int(x) for x in row], "source": f"k{i}"}
                for i, row in enumerate(product_rows(3)[:40])],
})
save_json_file("keyed6.json", {
    "palette": {"White": {"material": "PLA Basic"}, "Red": {"material": "PLA Basic", "hex_color": "#FF0000"},
                "Yellow": {"material": "PLA Basic", "hex_color": "#FFFF0"},
                "Blue": {"material": "PLA Basic", "hex_color": "#0000FF"}},
    "max_color_layers": 6,
    "entries": [
        {"rgb": [1, 2, 3], "recipe": [0, 1, 2, 3, 0, 1], "source": "six"},
        {"rgb": [20, 30, 40], "recipe": [0, 1, 2, 3, 0]},
        {"rgb": [200, 100, 50], "recipe": [3, 2, 1, 0, 3, 2], "source": "six-b"},
        {"rgb": [90, 90, 90], "recipe": [0, 1, 2, 3]},
    ],
})
save_json_file("keyed_nopalette.json", {"entries": [{"rgb": [5, 5, 5], "recipe": [0, 0, 0, 0, 0]}]})
save_json_file("keyed_empty.json", {"palette": {"White": {"material": "PLA Basic"}}, "entries": []})

UPSTREAM_LUTS = {
    "4色RYBW.npy": f"{REGRESSION}/快造&4色PLA&RYBW.npy",
    "必趣&PLAGO&6色RYBWGK.npy": f"{REGRESSION}/必趣&PLAGO&6色RYBWGK.npy",
    "赛纳&8色PLA-红-黄-蓝-品红-青-白-绿-黑.npy": f"{REGRESSION}/赛纳&8色PLA-红-黄-蓝-品红-青-白-绿-黑.npy",
    "Aliz5色.npy": f"{REGRESSION}/Aliz/PETG/5色/Aliz&PETG&5color&红-黄-蓝-白-黑-20260304.npy",
    "BW2色.npy": f"{REGRESSION}/赛纳/赛纳&2色PLA&BW-白-黑.npy",
    "lumina_lut.json": f"{REGRESSION}/Custom/lumina_lut.json",
}

LIBRARY: dict[str, str] = {}
for path in sorted(LIB.iterdir()):
    shutil.copyfile(path, WORK / "lut-preset" / "Custom" / path.name)
    LIBRARY[f"lut-preset/Custom/{path.name}"] = f"fixture:five_color/library/lut-preset/Custom/{path.name}"
for name, source in UPSTREAM_LUTS.items():
    shutil.copyfile(UPSTREAM / source, WORK / "lut-preset" / "Custom" / name)
    LIBRARY[f"lut-preset/Custom/{name}"] = f"upstream:{source}"

LUTManager.LUT_PRESET_DIR = str(WORK / "lut-preset")
ROOTS = sorted({str(WORK), str(WORK.resolve())}, key=len, reverse=True)
MODELS = str(Path(config.MODELS_DIR).resolve())


def local(text: str) -> str:
    for root in ROOTS:
        text = text.replace(root + "/", "")
    text = text.replace(MODELS + "/", "<models>/").replace(config.MODELS_DIR + "/", "<models>/")
    text = re.sub(r"RecipeSwatch_(\d+)x_\d{8}_\d{6}\.3mf", r"RecipeSwatch_\1x_<timestamp>.3mf", text)
    return text


def absolute(relative: str) -> str:
    return str(WORK / relative)


NAMES = {name: local(path) for name, path in LUTManager.get_all_lut_files().items()}
NAME_OF = {path: name for name, path in NAMES.items()}


# ------------------------------------------------------------------------------------------- values
def pyval(value: Any) -> Any:
    """JSON value that keeps Python's int/float/bool/str/bytes distinction."""
    if isinstance(value, np.generic):
        value = value.item()
    if isinstance(value, bool):
        return {"bool": value}
    if isinstance(value, float):
        return {"float": value}
    if isinstance(value, bytes):
        return {"bytes": base64.b64encode(value).decode()}
    if isinstance(value, (list, tuple)):
        return [pyval(v) for v in value]
    return value


def array_spec(array: np.ndarray, *, full: bool = True) -> dict[str, Any]:
    array = np.asarray(array)
    spec: dict[str, Any] = {"dtype": array.dtype.str, "shape": list(array.shape), "digest": array_digest(array)}
    if full and array.dtype.kind in "biuf":
        spec["data"] = array.ravel().tolist()
    elif full and array.dtype.kind == "U":
        spec["data"] = array.ravel().tolist()
    return spec


def make_array(spec: dict[str, Any]) -> np.ndarray:
    if spec.get("zeros"):
        return np.zeros(spec["shape"], dtype=np.dtype(spec["dtype"]))
    return np.array(spec["data"], dtype=np.dtype(spec["dtype"])).reshape(spec["shape"])


def error(exc: BaseException) -> dict[str, Any]:
    return {"error": [type(exc).__name__, local(str(exc))]}


def outcome(fn: Any) -> Any:
    try:
        return {"value": fn()}
    except Exception as exc:  # noqa: BLE001
        return error(exc)


# ------------------------------------------------------------------------------------------- core
CORE: dict[str, Any] = {}

detect_cases = []
for shape in ([0, 3], [1, 3], [10, 3], [32, 3], [243, 3], [1024, 3], [1296, 3], [2468, 3], [2738, 3],
              [3125, 3], [7776, 3], [16807, 3], [32768, 3], [6, 6, 3], [7], [3]):
    spec = {"dtype": "|u1", "shape": shape, "zeros": True}
    detect_cases.append({"input": spec, **outcome(lambda: list(fcc.ColorCountDetector.detect_color_count(
        make_array(spec))))})
CORE["detect"] = detect_cases

CORE["find_stack_file"] = {str(n): fcc.StackFileManager.find_stack_file(n) for n in range(2, 10)}
CORE["validate_stack_format"] = [
    {"input": array_spec(a), "color_count": c, "value": bool(fcc.StackFileManager.validate_stack_format(a, c))}
    for a, c in [(product_rows(2), 2), (product_rows(2), 1), (np.zeros((3, 6), dtype=np.int64), 4),
                 (np.zeros(5, dtype=np.int64), 4), (np.full((2, 5), -1, dtype=np.int64), 4)]]


def loader_result(result: tuple) -> list[Any]:
    out = []
    for item in result:
        if isinstance(item, np.ndarray):
            out.append(array_spec(item, full=item.size <= 64))
        else:
            out.append(item)
    return out


LOADER_FILES = sorted(LIBRARY) + ["assets/smart_6color_stacks.npy", "assets/smart_8color_stacks.npy",
                                  "lut-preset/Custom/missing.npz"]
loaders = []
for rel in LOADER_FILES:
    path = rel if rel.startswith("assets/") else absolute(rel)
    loaders.append({
        "path": rel,
        "load_stack_lut": loader_result(fcc.StackLUTLoader.load_stack_lut(path)),
        "load_npz_file": loader_result(fcc.StackLUTLoader.load_npz_file(path)),
        "load_lut_rgb": loader_result(fcc.StackLUTLoader.load_lut_rgb(path)),
        "load_sources_from_json": fcc.StackLUTLoader.load_sources_from_json(path),
    })
CORE["loaders"] = json.loads(local(json.dumps(loaders, ensure_ascii=False)))


def describe_engine(engine: fcc.ColorQueryEngine) -> dict[str, Any]:
    stack = engine.stack_lut
    return {
        "color_count": engine.color_count,
        "stack_lut": None if stack is None else {"shape": list(np.asarray(stack).shape),
                                                 "data": np.asarray(stack).ravel().tolist()},
        "base_colors": pyval(engine.get_base_colors()),
        "color_names": outcome(engine.get_color_names),
        "combinations": engine.get_combinations(),
        "accepted": list(engine.accepted_selection_lengths()),
        "expected": engine.expected_selection_length(),
        "dynamic": engine._supports_dynamic_five_layer_row_decoding(),
    }


def query_result(result: Any) -> Any:
    data = asdict(result)
    return pyval(data) if not isinstance(data, dict) else {k: pyval(v) if k in ("result_rgb", "selected_indices")
                                                         else v for k, v in data.items()}


def match_result(result: fcc.ColorMatchResult) -> Any:
    data = asdict(result)
    data["result_rgb"] = pyval(data["result_rgb"])
    return data


def stack_spec(array: np.ndarray) -> dict[str, Any]:
    return array_spec(array)


ENGINE_INPUTS: list[dict[str, Any]] = []


def engine_case(case_id: str, stack: np.ndarray | None, rgb: np.ndarray, *, color_count: int | None = None,
                sources: list[str] | None = None, widths: list[int] | None = None,
                queries: list[list[int]] = (), matches: list[tuple[list[int], int]] = ()) -> None:
    case: dict[str, Any] = {
        "id": case_id,
        "stack": None if stack is None else stack_spec(stack),
        "rgb": array_spec(rgb),
        "color_count": color_count, "sources": sources, "widths": widths,
    }
    try:
        engine = fcc.ColorQueryEngine(stack, rgb, color_count=color_count, sources=sources,
                                      stack_recipe_widths=widths)
    except Exception as exc:  # noqa: BLE001
        case.update(error(exc))
        ENGINE_INPUTS.append(case)
        return
    case["engine"] = describe_engine(engine)
    case["queries"] = [{"indices": q, **outcome(lambda: query_result(engine.query(q)))} for q in queries]
    case["matches"] = [{"target": t, "radius": r, **outcome(lambda: match_result(
        engine.match_color(tuple(t), neighborhood_radius=r)))} for t, r in matches]
    case["reverse"] = [engine.reverse_selection(q) for q in queries[:2]]
    ENGINE_INPUTS.append(case)


rgb1024 = rgb_rows(1024)
TARGETS = [([255, 128, 64], 2), ([0, 0, 0], 0), ([255, 255, 255], 4), ([12, 34, 56], 1), ([128, 128, 128], 10),
           ([200, 10, 10], -3)]
engine_case("upstream example", np.array([[0, 1, 2, 3, 4], [1, 2, 3, 4, 0], [0, 0, 0, 0, 0]], dtype=np.int64),
            np.array([[255, 128, 64], [100, 200, 50], [10, 20, 30]], dtype=np.int64),
            queries=[[0, 1, 2, 3, 4], [0, 0, 0, 0, 0], [4, 4, 4, 4, 4], [0, 1, 2, 3], [0, 1, 2, 3, 4, 0]],
            matches=TARGETS[:3])
engine_case("dynamic 4", None, rgb1024, sources=["a", "b"],
            queries=[[0, 0, 0, 0, 0], [0, 0, 0, 0, 1], [3, 3, 3, 3, 3], [1, 2, 3, 0, 1], [4, 0, 0, 0, 0],
                     [0, 0, 0, 0, 0, 0]], matches=TARGETS)
engine_case("stack 4 product", stack4, rgb1024, queries=[[1, 2, 3, 0, 1], [3, 3, 3, 3, 3], [0, 0, 0, 0, 5]],
            matches=TARGETS[:4])
engine_case("stack 6 mixed", mixed6, rgb_rows(6), color_count=4,
            queries=[[0, 1, 2, 3, 0, 1], [0, 1, 2, 3, 0], [1, 1, 1, 1, 1, 1], [9, 1, 2, 3, 0, 1]],
            matches=TARGETS[:3])
engine_case("stack 6 with widths", mixed6, rgb_rows(6), color_count=4, widths=[6, 6, 5, 6, 6, 5],
            queries=[[0, 1, 2, 3, 0], [0, 1, 2, 3, 0, -1], [2, 2, 2, 2, 2, 2]], matches=TARGETS[:3])
engine_case("stack 6 widths length mismatch", mixed6, rgb_rows(6), color_count=4, widths=[5, 5],
            queries=[[0, 1, 2, 3, 0]])
engine_case("stack 6 all padded", np.array([[0, 1, 0, 1, 0, -1], [1, 1, 1, 1, 1, -1]], dtype=np.int64),
            rgb_rows(2), widths=[5, 5], queries=[[0, 1, 0, 1, 0], [1, 1, 1, 1, 1, -1]], matches=TARGETS[:2])
engine_case("stack 6 padded no widths", np.array([[0, 1, 0, 1, 0, -1], [1, 1, 1, 1, 1, -1]], dtype=np.int64),
            rgb_rows(2), queries=[[0, 1, 0, 1, 0]], matches=TARGETS[:1])
engine_case("text stack", np.array([[" 1", "+2", "0", "1", "2"], ["٣", "1", "0", "0", "0"],
                                    ["1.5", "1", "1", "1", "1"], ["99999999999", "0", "0", "0", "0"]]),
            rgb_rows(4), queries=[[1, 2, 0, 1, 2], [3, 1, 0, 0, 0]], matches=TARGETS[:2])
engine_case("bool stack", np.array([[True, False, True, False, True]] * 3), rgb_rows(3),
            queries=[[1, 0, 1, 0, 1]], matches=TARGETS[:1])
engine_case("float stack", np.array([[1.0, 0.0, 1.0, 0.0, 1.0]] * 3), rgb_rows(3), queries=[[1, 0, 1, 0, 1]],
            matches=TARGETS[:1])
engine_case("big int stack", np.array([[2**40, 0, 0, 0, 0], [0, 1, 0, 1, 1]], dtype=np.int64), rgb_rows(2),
            queries=[[0, 1, 0, 1, 1]])
engine_case("uint64 stack", np.array([[2**63, 0, 0, 0, 0], [0, 1, 2, 1, 1]], dtype=np.uint64), rgb_rows(2),
            queries=[[0, 1, 2, 1, 1]])
engine_case("empty rows stack", np.zeros((0, 5), dtype=np.int64), rgb_rows(32), queries=[[1, 0, 0, 1, 1]],
            matches=TARGETS[:2])
engine_case("empty cols stack", np.zeros((32, 0), dtype=np.int64), rgb_rows(32), queries=[[1, 0, 0, 1, 1]],
            matches=TARGETS[:2])
engine_case("one-dim stack", np.zeros(1024, dtype=np.int64), rgb1024, queries=[[0, 0, 0, 0, 0]],
            matches=TARGETS[:1])
engine_case("length mismatch", product_rows(2)[:5], rgb_rows(6))
engine_case("unsupported width", np.zeros((3, 4), dtype=np.int64), rgb_rows(3), queries=[[0, 0, 0, 0]],
            matches=TARGETS[:1])
engine_case("out of range stack", np.full((7, 5), 9, dtype=np.int64), rgb_rows(7), queries=[[0, 0, 0, 0, 0]],
            matches=TARGETS[:1])
engine_case("dynamic 2", None, rgb_rows(32), queries=[[1, 0, 1, 1, 0]], matches=TARGETS)
engine_case("dynamic unknown rows", None, rgb_rows(50), queries=[[0, 0, 0, 0, 0]], matches=TARGETS[:2])
engine_case("dynamic color count 3", None, rgb_rows(243), color_count=3, queries=[[2, 2, 2, 2, 2]],
            matches=TARGETS[:2])
engine_case("dynamic color count mismatch", None, rgb_rows(243), color_count=4, queries=[[2, 2, 2, 2, 2]],
            matches=TARGETS[:2])
engine_case("int64 wrap rgb", None, np.array([[300, -1, 5]] * 32, dtype=np.int64), matches=TARGETS[:2])
engine_case("float rgb", None, rgb_rows(32).astype(np.float64) + 0.75, matches=TARGETS[:2])
engine_case("empty rgb", None, np.zeros((0, 3), dtype=np.uint8), matches=TARGETS[:1])
eight_rgb = np.load(UPSTREAM / f"{REGRESSION}/赛纳&8色PLA-红-黄-蓝-品红-青-白-绿-黑.npy").reshape(-1, 3)
eight_stack = np.load(UPSTREAM / "assets/smart_8color_stacks.npy")
engine_case("8 color smart", eight_stack, eight_rgb, color_count=8,
            queries=[[0, 1, 2, 3, 4], [7, 7, 7, 7, 7], [0, 0, 0, 0, 0]],
            matches=[([255, 128, 64], 2), ([30, 60, 90], 4), ([250, 250, 250], 1)])
CORE["engines"] = ENGINE_INPUTS
for case in ENGINE_INPUTS:
    for match in case.get("matches", []):
        target = match["target"]
        if "error" in match and target is not None:
            continue
CORE["target_errors"] = [
    {"target": t, **outcome(lambda: match_result(fcc.ColorQueryEngine(None, rgb_rows(32)).match_color(tuple(t))))}
    for t in ([-1, 0, 0], [256, 0, 0], [0, 0, 1000])]

grid = [0, 39, 40, 41, 59, 60, 61, 99, 100, 101, 119, 120, 121, 149, 150, 151, 154, 155, 156, 200, 255]
CORE["color_names"] = {"values": grid, "names": [fcc.get_color_name_from_rgb((r, g, b))
                                                 for r in grid for g in grid for b in grid]}
CORE["hex"] = [{"rgb": rgb, "value": fcc.rgb_to_hex(tuple(rgb))}
               for rgb in ([0, 0, 0], [255, 255, 255], [1, 2, 3], [-1, 0, 300], [171, 205, 239])]
CORE["format_selection_sequence"] = [
    {"indices": i, "names": n, "value": fcc.format_selection_sequence(i, n)}
    for i, n in [([], None), ([], ["a"]), ([0, 1, 0, 3, 2], None), ([0, 1, 0, 3, 2], ["红", "黄", "蓝", "白"]),
                 ([0, 5], ["a", "b"]), ([1], [])]]
CORE["parse_integer"] = [{"value": pyval(v), "result": fcc._parse_stack_recipe_integer(v)} for v in [
    0, -1, 7, 2**31 - 1, 2**31, -(2**31), -(2**31) - 1, True, False, 1.0, "3", " 4 ", "+5", "-6", "٣",
    "1.5", "", " ", "1_0", "99999999999", b"3", None]]

# ------------------------------------------------------------------------------------------- recipe swatch
EXPORTS: list[dict[str, Any]] = []
_export = bambu_writer.export_scene_with_bambu_metadata


def describe_scene(scene: Any) -> list[Any]:
    out = []
    for name, mesh in scene.geometry.items():
        out.append({
            "name": name,
            "vertices": base64.b64encode(np.ascontiguousarray(mesh.vertices, dtype=np.float64).tobytes()).decode(),
            "faces": base64.b64encode(np.ascontiguousarray(mesh.faces, dtype=np.int32).tobytes()).decode(),
            "face_colors": np.unique(np.asarray(mesh.visual.face_colors), axis=0).tolist(),
            "metadata": {k: v for k, v in mesh.metadata.items() if isinstance(v, (str, int, float))},
        })
    return out


def recording_export(**kwargs: Any) -> Any:
    record: dict[str, Any] = {"scene": describe_scene(kwargs["scene"])}
    args = {}
    for key, value in kwargs.items():
        if key == "scene":
            continue
        if key == "output_path":
            value = local(value)
        if key == "preview_colors":
            value = {str(k): list(v) for k, v in value.items()}
        args[key] = value
    record["kwargs"] = args
    EXPORTS.append(record)
    with fixed_uuids():
        result = _export(**kwargs)
    record["package"] = describe(Path(kwargs["output_path"]).read_bytes())
    return result


bambu_writer.export_scene_with_bambu_metadata = recording_export


def legend_description(image: Any) -> Any:
    if image is None:
        return None
    return [image.mode, *image.size, hashlib.sha256(image.tobytes()).hexdigest()]


NAMES4 = ["Red", "Yellow", "Blue", "White"]
HEX4 = ["#DC143C", "#FFE600", "#0064F0", "#FFFFFF"]


def item(indices: list[int], result_hex: str, names: list[str] = NAMES4, hexes: list[str] = HEX4,
         types: list[str | None] | None = None) -> dict[str, Any]:
    return {"selected_indices": indices, "result_hex": result_hex, "base_color_names": names,
            "base_color_hexes": hexes, "material_types": types}


SWATCH_CASES = [
    ("single 3", [item([0, 1, 2, 3, 0], "#112233"), item([3, 3, 3, 3, 3], "#ABCDEF"),
                  item([1, 1, 2, 2, 0], "#808080", types=["PLA Basic", None, "PETG", "PLA Basic"])], {}),
    ("double 5 cols 2", [item([0, 1, 2, 3, 0], "#112233"), item([1, 2, 3, 0, 1], "#00FF00"),
                         item([2, 2, 2, 2, 2], "#0000FF"), item([3, 2, 1, 0, 3], "#FF0000"),
                         item([0, 0, 0, 0, 0], "#FFFFFF")],
     {"cols": 2, "structure_mode": "Double-sided", "block_size_mm": 10.0, "gap_mm": 1.5}),
    ("six layers 双面", [item([0, 1, 2, 3, 0, 1], "#102030"), item([3, 2, 1, 0, 3, 2], "#405060")],
     {"structure_mode": "双面模式", "cols": 7}),
    ("missing names", [item([0, 1, 5, 3, 0], "#123456", names=["Red", "Yellow"], hexes=["#FF0000"])], {}),
    ("one recipe", [item([2, 2, 2, 2, 2], "#0064F0", types=["PETG"])], {"printer_id": "bambu-a1",
                                                                      "nozzle_size": "0.2"}),
    ("empty", [], {}),
    ("bad slicer", [item([0, 0, 0, 0, 0], "#FFFFFF")], {"slicer": "NoSuchSlicer"}),
]
SWATCH = []
for case_id, items, kwargs in SWATCH_CASES:
    EXPORTS.clear()
    recipes = [recipe_swatch.RecipeSwatchItem(**i) for i in items]
    entry: dict[str, Any] = {"id": case_id, "recipes": items, "kwargs": kwargs}
    try:
        path, legend, message = recipe_swatch.generate_recipe_swatch(recipes, **kwargs)
        entry["result"] = {"path": None if path is None else local(path), "legend": legend_description(legend),
                           "message": local(message)}
    except Exception as exc:  # noqa: BLE001
        entry.update(error(exc))
    entry["exports"] = [{k: v for k, v in e.items()} for e in EXPORTS]
    SWATCH.append(entry)

# ------------------------------------------------------------------------------------------- routes
EVENTS: list[list[Any]] = []


class Capture(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        EVENTS.append([record.levelname.lower(), record.getMessage(), getattr(record, "event", None)])


route_logger = logging.getLogger("lumina.api.routers.five_color")
route_logger.setLevel(logging.DEBUG)
route_logger.addHandler(Capture())
route_logger.propagate = False

app = FastAPI()
app.include_router(router_module.router)
client = TestClient(app, base_url="http://127.0.0.1:8000")
store = get_session_store()
SESSIONS = {
    "ctx-five": {"project_luts": {"Project LUT": "lut-preset/Custom/keyed5.json",
                                  "Custom - npz_stack4": "lut-preset/Custom/npz_meta.npz"}},
    "ctx-noluts": {"other": 1},
}
for session_id, data in SESSIONS.items():
    store.create(session_id)
    for key, value in data.items():
        store.put(session_id, key, {k: absolute(v) for k, v in value.items()} if key == "project_luts" else value)

ROUTE_CASES: list[dict[str, Any]] = []


def reduce_422(body: Any) -> Any:
    if isinstance(body, dict) and isinstance(body.get("detail"), list):
        return {"detail": [{"loc": d["loc"], "msg": d["msg"], "type": d["type"]}
                           if isinstance(d, dict) and "loc" in d else d for d in body["detail"]]}
    return body


def mask_files(text: str) -> str:
    return re.sub(r"/api/files/[0-9a-f-]{32,36}", "/api/files/<id>", text)


def route(case_id: str, method: str, path: str, *, query: dict[str, str] | None = None,
          headers: dict[str, str] | None = None, json_body: Any = None) -> dict[str, Any]:
    EVENTS.clear()
    unhandled = None
    try:
        response = client.request(method, "/api/five-color" + path, params=query, headers=headers, json=json_body)
    except Exception as exc:  # noqa: BLE001
        unhandled = [type(exc).__name__, local(str(exc))]
    case: dict[str, Any] = {"id": case_id, "method": method, "path": "/api/five-color" + path}
    if query:
        case["query"] = query
    if headers:
        case["headers"] = headers
    if json_body is not None:
        case["json"] = json_body
    if unhandled is not None:
        case["status"] = 500
        case["body"] = {"detail": "Internal server error"}
        case["unhandled"] = unhandled
    else:
        case["status"] = response.status_code
        case["body"] = json.loads(mask_files(local(json.dumps(reduce_422(response.json()), ensure_ascii=False))))
    case["events"] = [[level, event] for level, _message, event in EVENTS]
    ROUTE_CASES.append(case)
    return case


ALL_NAMES = sorted(NAMES)
route("base-colors missing name", "GET", "/base-colors")
route("base-colors unknown", "GET", "/base-colors", query={"lut_name": "No such LUT"})
for name in ALL_NAMES:
    route(f"base-colors {name}", "GET", "/base-colors", query={"lut_name": name})
route("base-colors cached", "GET", "/base-colors", query={"lut_name": NAME_OF["lut-preset/Custom/npz_stack4.npz"]})
route("base-colors project", "GET", "/base-colors", query={"lut_name": "Project LUT"},
      headers={"X-Lumina-Project-Context": "ctx-five"})
route("base-colors project shadow", "GET", "/base-colors", query={"lut_name": "Custom - npz_stack4"},
      headers={"X-Lumina-Project-Context": "ctx-five"})
route("base-colors project library", "GET", "/base-colors", query={"lut_name": NAME_OF["lut-preset/Custom/keyed6.json"]},
      headers={"X-Lumina-Project-Context": "ctx-five"})
route("base-colors project expired", "GET", "/base-colors", query={"lut_name": "Project LUT"},
      headers={"X-Lumina-Project-Context": "ctx-gone"})
route("base-colors project no luts", "GET", "/base-colors", query={"lut_name": "Project LUT"},
      headers={"X-Lumina-Project-Context": "ctx-noluts"})

QUERY_SETS = [[0, 0, 0, 0, 0], [0, 1, 2, 3, 0], [1, 1, 1, 1, 1], [0, 1, 2, 3, 0, 1], [2, 2, 2, 2, 2, 2],
              [7, 0, 0, 0, 0], [-1, 0, 0, 0, 0], [3, 3, 3, 3, 3]]
for name in ALL_NAMES:
    for indices in QUERY_SETS:
        route(f"query {name} {indices}", "POST", "/query", json_body={"lut_name": name, "selected_indices": indices})
route("query 4 indices", "POST", "/query", json_body={"lut_name": "x", "selected_indices": [0, 0, 0, 0]})
route("query 7 indices", "POST", "/query", json_body={"lut_name": "x", "selected_indices": [0] * 7})
route("query strings", "POST", "/query", json_body={"lut_name": "x", "selected_indices": ["1", "a", 2.0, 2.5, True]})
route("query missing", "POST", "/query", json_body={"selected_indices": [0, 0, 0, 0, 0]})
route("query unknown", "POST", "/query", json_body={"lut_name": "No such LUT", "selected_indices": [0, 0, 0, 0, 0]})
route("query project", "POST", "/query", json_body={"lut_name": "Project LUT", "selected_indices": [0, 0, 0, 1, 2]},
      headers={"X-Lumina-Project-Context": "ctx-five"})

TARGET_HEXES = ["#FF8040", "ff8040", "  #abcdef  ", "#000000", "#FFFFFF", "#12345", "#GGGGGG", "#-12345",
                "0x1234", "# 12345", "#1_2345", "#ＡＢＣＤＥＦ", "", "#ß12345"]
MATCH_NAMES = [n for n in ALL_NAMES if NAMES[n] in {
    "lut-preset/Custom/npz_stack4.npz", "lut-preset/Custom/npz_meta.npz", "lut-preset/Custom/keyed6.json",
    "lut-preset/Custom/npy_bw32.npy", "lut-preset/Custom/4色RYBW.npy", "lut-preset/Custom/Aliz5色.npy"}]
for name in ALL_NAMES:
    for target in ("#FF8040", "#123456"):
        route(f"match {name} {target}", "POST", "/match-color", json_body={"lut_name": name, "target_hex": target})
for target in TARGET_HEXES:
    route(f"match target {target!r}", "POST", "/match-color",
          json_body={"lut_name": MATCH_NAMES[0], "target_hex": target})
for radius in (0, 1, 4, 5, -1, 2.0, "3"):
    route(f"match radius {radius!r}", "POST", "/match-color",
          json_body={"lut_name": MATCH_NAMES[1], "target_hex": "#808080", "neighborhood_radius": radius})
route("match missing target", "POST", "/match-color", json_body={"lut_name": MATCH_NAMES[0]})
route("match target number", "POST", "/match-color", json_body={"lut_name": MATCH_NAMES[0], "target_hex": 123456})

route("clear cache", "POST", "/clear-cache")
route("clear cache GET", "GET", "/clear-cache")


def swatch_body(name: str, recipes: list[list[int]], **extra: Any) -> dict[str, Any]:
    return {"lut_name": name, "recipes": [{"selected_indices": r, "result_hex": "#000000"} for r in recipes], **extra}


name4 = NAME_OF["lut-preset/Custom/4色RYBW.npy"]
name6 = NAME_OF["lut-preset/Custom/keyed6.json"]
name_npz = NAME_OF["lut-preset/Custom/npz_stack4.npz"]
name_meta = NAME_OF["lut-preset/Custom/npz_meta.npz"]
name_8 = NAME_OF["lut-preset/Custom/赛纳&8色PLA-红-黄-蓝-品红-青-白-绿-黑.npy"]
SWATCH_ROUTES = [
    ("swatch npy 4", swatch_body(name4, [[0, 1, 2, 3, 0], [3, 3, 3, 3, 3], [1, 0, 1, 0, 1]])),
    ("swatch npz double", swatch_body(name_npz, [[0, 1, 2, 3, 0], [2, 2, 1, 1, 0]], structure_mode="Double-sided",
                                      cols=1, block_size_mm=8, gap_mm=1)),
    ("swatch npz meta", swatch_body(name_meta, [[0, 1, 2, 0, 1]])),
    ("swatch keyed6", swatch_body(name6, [[0, 1, 2, 3, 0, 1], [3, 2, 1, 0, 3, 2]])),
    ("swatch keyed6 five", swatch_body(name6, [[0, 1, 2, 3, 0]])),
    ("swatch 8 color", swatch_body(name_8, [eight_stack[5].tolist(), eight_stack[2000].tolist()])),
    ("swatch with names", {**swatch_body(name4, [[0, 1, 2, 3, 0]]),
                           "recipes": [{"selected_indices": [0, 1, 2, 3, 0], "result_hex": "#000000",
                                        "base_color_names": ["x"], "base_color_hexes": ["#123456"]}]}),
    ("swatch no match", swatch_body(name6, [[0, 0, 0, 0, 0, 0]])),
    ("swatch out of range", swatch_body(name4, [[0, 1, 2, 3, 4]])),
    ("swatch width mismatch", swatch_body(name4, [[0, 1, 2, 3, 0], [0, 1, 2, 3, 0, 1]])),
    ("swatch empty", swatch_body(name4, [])),
    ("swatch 101", swatch_body(name4, [[0, 0, 0, 0, 0]] * 101)),
    ("swatch block small", swatch_body(name4, [[0, 0, 0, 0, 0]], block_size_mm=4.9)),
    ("swatch gap big", swatch_body(name4, [[0, 0, 0, 0, 0]], gap_mm=10.5)),
    ("swatch cols 21", swatch_body(name4, [[0, 0, 0, 0, 0]], cols=21)),
    ("swatch template", swatch_body(name4, [[0, 0, 0, 0, 0]], custom_3mf_template_id="tpl")),
    ("swatch bad device", swatch_body(name4, [[0, 0, 0, 0, 0]], device_profile_id="nope")),
    ("swatch bad slicer", swatch_body(name4, [[0, 0, 0, 0, 0]], slicer="NoSuchSlicer")),
    ("swatch unknown lut", swatch_body("No such LUT", [[0, 0, 0, 0, 0]])),
    ("swatch project", swatch_body("Project LUT", [[0, 1, 0, 1, 0]])),
]
for case_id, body in SWATCH_ROUTES:
    EXPORTS.clear()
    headers = {"X-Lumina-Project-Context": "ctx-five"} if case_id == "swatch project" else None
    case = route(case_id, "POST", "/generate-swatch", json_body=body, headers=headers)
    case["exports"] = [{"kwargs": e["kwargs"], "scene": e["scene"]} for e in EXPORTS]
    if case["status"] == 200:
        # The download and the preview are the last two registrations.
        names = {Path(entry["path"]).suffix: entry for entry in list(get_file_registry()._registry.values())[-2:]}
        case["download_filename"] = local(names[".3mf"]["filename"])
        from PIL import Image  # noqa: PLC0415
        with Image.open(names[".png"]["path"]) as preview:
            preview.load()
            case["preview"] = [preview.mode, *preview.size, hashlib.sha256(preview.tobytes()).hexdigest()]

out = {
    "library": LIBRARY,
    "names": NAMES,
    "sessions": SESSIONS,
    "core": CORE,
    "swatch": SWATCH,
    "routes": ROUTE_CASES,
}
text = json.dumps(out, ensure_ascii=False, allow_nan=False)
for marker in ("/Users/", "/private/", "/var/folders/"):
    assert marker not in text, f"a local path is left: {marker}"
(OUT / "expected.json.gz").write_bytes(gzip.compress((json.dumps(
    out, ensure_ascii=False, indent=1, allow_nan=False) + "\n").encode("utf-8"), compresslevel=9, mtime=0))
print(len(ROUTE_CASES), "route cases;", len(ENGINE_INPUTS), "engines;", len(SWATCH), "swatches;", len(text), "bytes")
