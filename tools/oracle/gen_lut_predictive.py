# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/predictive_lut.py.

    tools/oracle/run.sh python tools/oracle/gen_lut_predictive.py

Sources are the LUTs of tests/fixtures/lut/library (made by gen_lut_library.py) and a few small files made here
in tests/fixtures/lut/predictive. The standard installation has no `modeling` package, so stage models always
fail and fall back, as in the Web version. The comparison rules are in web/test/lut_predictive.test.ts.
"""
from __future__ import annotations

import copy
import json
import shutil
from pathlib import Path
from typing import Any, Callable

import numpy as np

from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz

deterministic()

from config import LUTMetadata
from core import predictive_lut as pl
from utils.lut_manager import LUTManager

LIBRARY = FIXTURES / "lut" / "library"
OUT = FIXTURES / "lut" / "predictive"
if OUT.exists():
    shutil.rmtree(OUT)
(OUT / "lut-preset" / "Custom").mkdir(parents=True)
rng = np.random.default_rng(20261203)

# A representative recipe JSON, read through native_recipe_path.
(OUT / "lut-preset/Custom/recipes.json").write_text(json.dumps({
    "palette": [{"color": "White"}, {"color": "Red"}], "meta": {"layer_height_mm": 0.08, "layer_order": "Bottom2Top"},
    "recipes": [[0, 1, 0, 1, 1], [1, 1, 1, 1, 0], [0, 0, 0, 0, 0]],
    "predicted_lab_opencv": [[60, 10, 20], [30.5, -4, 0], [90, 0, 0]]}), encoding="utf-8")


def local(text: str) -> str:
    for root in (LIBRARY, OUT):
        text = text.replace(str(root) + "/", "")
    assert "/Users/" not in text and "/private/" not in text, "a local path is left"
    return text


def runtime(value: pl.PredictiveModeRuntime | None) -> Any:
    if value is None:
        return None
    return {"mode_key": value.mode_key, "layer_height_mm": value.layer_height_mm, "color_layers": value.color_layers,
            "layer_order": value.layer_order, "threshold": value.threshold, "margin": value.margin,
            "substrate_idx": value.substrate_idx, "recipes": array_digest(value.candidate_recipes),
            "pred_lab": array_digest(value.pred_lab)}


def attempt(function: Callable[[], Any]) -> Any:
    try:
        return {"value": function()}
    except Exception as exc:
        return {"error": [type(exc).__name__, local(str(exc))]}


LUTManager.LUT_PRESET_DIR = str(LIBRARY / "lut-preset")
loaded = {name: LUTManager.load_lut_with_metadata(str(LIBRARY / "lut-preset/Custom" / name))[2]
          for name in ("pkg.msgpack", "pkg_bambu_other.msgpack", "recipes.msgpack", "keyed.json", "colordb.msgpack")}


def meta(**extensions: Any) -> LUTMetadata:
    return LUTMetadata(extensions=extensions, base_channel_idx=1)


package = str(LIBRARY / "lut-preset/Custom/pkg_bambu_other.msgpack")
broken_package = str(LIBRARY / "lut-preset/Custom/pkg.msgpack")
recipe_json = str(OUT / "lut-preset/Custom/recipes.json")
SOURCES: dict[str, LUTMetadata] = {
    **{f"loaded:{name}": value for name, value in loaded.items()},
    "package_path": meta(native_model_package_path=package),
    "broken_package_path": meta(native_model_package_path=broken_package),
    "recipe_path": meta(native_recipe_path=recipe_json),
    "recipe_path_bad": meta(native_recipe_path=package),
    "both_paths": meta(native_model_package_path=package, native_recipe_path=recipe_json),
    "stage_only": meta(native_stage_model_path="lut-preset/x_stage_B.json", native_db_paths=["lut-preset/a.json"]),
    "stage_and_package": meta(native_stage_model_path="lut-preset/x.json", native_db_paths=["a"], native_model_package_path=package),
    "supported_modes": meta(supported_modes=[{"color_layers": 7, "layer_height_mm": 0.1}], native_model_package_path=package),
    "empty": meta(),
    "missing_package": meta(native_model_package_path=str(LIBRARY / "lut-preset/Custom/none.msgpack")),
    "runtime_not_dict": LUTMetadata(capabilities=["predictive_match"], extensions={"runtime_package": [1]}),
    "runtime_bad_modes": LUTMetadata(capabilities=["predictive_match"], extensions={"runtime_package": {
        "defaults": {"threshold": 2, "margin": 0.25}, "modes": {
            "a": {"candidate_recipes": [[0, 1], [1, 0]], "pred_lab": [[1, 2, 3], [4, 5, 6]], "layer_height_mm": 0.08, "color_layers": 2},
            "b": {"candidate_recipes": [[0, 1]], "pred_lab": [[1, 2]]}, "c": {"candidate_recipes": "x", "pred_lab": []},
            "d": {"candidate_recipes": [[3, 3]], "pred_lab": [[9, 9, 9]], "layer_order": "Bottom2Top", "substrate_idx": "2",
                  "threshold": 1, "layer_height_mm": 0.04, "color_layers": 2}}}}),
}
PARAMS = [(0.08, 5, "Top2Bottom"), (0.08, 5, "Bottom2Top"), (0.0809, 5, "Top2Bottom"), (0.08, 6, "Top2Bottom"),
          (0.04, 10, "Top2Bottom"), (0.12, 3, "Top2Bottom"), (0.08, 2, "Top2Bottom"), (0.04, 2, "Top2Bottom"),
          (0.1, 5, "Top2Bottom"), (0.08, 5, "other")]

resolved: dict[str, Any] = {}
predictions: dict[str, Any] = {}
for name, metadata in SOURCES.items():
    item: dict[str, Any] = {
        "modes": attempt(lambda: {k: runtime(v) for k, v in pl.load_predictive_modes(metadata).items()}),
        "supported": attempt(lambda: pl.list_predictive_supported_modes(metadata)),
        "runtimes": [attempt(lambda: runtime(pl.resolve_predictive_runtime(metadata, *p))) for p in PARAMS],
    }
    resolved[name] = item
    rows = []
    for params in PARAMS:
        found = pl.resolve_predictive_runtime(metadata, *params) if "error" not in item["runtimes"][0] else None
        recipes = [] if found is None else found.candidate_recipes.tolist()
        candidates = recipes[:2] + [[0] * params[1], [9] * params[1], [0] * (params[1] + 1)]
        for recipe in candidates:
            rows.append([list(params), recipe, attempt(lambda: pl.predict_recipe_color(metadata, recipe, *params))])
    predictions[name] = rows

# ---- match_unique_colors_with_runtime: large candidate sets (more than 8192, so they are cut into blocks) ----
arrays: dict[str, np.ndarray] = {}
matches: dict[str, Any] = {}
colors = np.concatenate([rng.integers(0, 256, (2500, 3)), np.stack(np.meshgrid(*[np.arange(0, 256, 51)] * 3), -1).reshape(-1, 3)]).astype(np.uint8)
arrays["colors"] = colors
float_lab = pl.rgb_to_opencv_lab_float_space(rng.integers(0, 256, (12000, 3)).astype(np.uint8))
float_lab[5000:5100] = float_lab[100:200]  # equal candidates: the first one wins
uint8_lab = pl._rgb_to_opencv_lab(rng.integers(0, 256, (9000, 3)).astype(np.uint8))
RUNTIMES = {
    "float": pl.PredictiveModeRuntime("0.08x5", 0.08, 5, "Top2Bottom", rng.integers(0, 4, (12000, 5)).astype(np.int32), float_lab, 5.0, 0.7),
    "uint8": pl.PredictiveModeRuntime("0.04x6", 0.04, 6, "Bottom2Top", rng.integers(0, 4, (9000, 6)).astype(np.int32), uint8_lab, 3.0, 0.5, 1),
    "small": pl.PredictiveModeRuntime("0.08x2", 0.08, 2, "Top2Bottom", np.array([[0, 1], [1, 0]], np.int32), np.array([[50, 1, 2], [50, 1, 2]], np.float32), 0.0, 0.7),
}
for name, value in RUNTIMES.items():
    arrays[f"{name}_recipes"] = value.candidate_recipes
    arrays[f"{name}_lab"] = value.pred_lab
    result = pl.match_unique_colors_with_runtime(colors, value)
    matches[name] = {key: (array_digest(np.asarray(v)) if isinstance(v, np.ndarray) else v) for key, v in result.items()}
    arrays[f"{name}_matched_rgb"] = result["matched_rgb"]
    arrays[f"{name}_nearest_recipes"] = result["recipes"]
    arrays[f"{name}_distances"] = result["distances"]
empty = pl.PredictiveModeRuntime("k", 0.08, 5, "Top2Bottom", np.zeros((0, 5), np.int32), np.zeros((0, 3), np.float32), 5.0, 0.7)
matches["empty"] = attempt(lambda: pl.match_unique_colors_with_runtime(colors, empty))

save_npz(OUT / "match.npz", **arrays)
save_json(OUT / "expected.json", {
    "params": PARAMS, "sources": list(SOURCES), "resolved": resolved, "predictions": predictions, "matches": matches,
    "select": [[p, attempt(lambda: runtime(pl.select_predictive_mode(
        pl.load_predictive_modes(SOURCES["runtime_bad_modes"]), *p)))] for p in PARAMS],
})
text = (OUT / "expected.json").read_text(encoding="utf-8")
assert "/Users/" not in text and "/private/" not in text, "a local path was written"
print(len(SOURCES), "sources;", sum(len(v) for v in predictions.values()), "predictions")
