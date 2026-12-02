# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the parts of core/native_reference.py that do not read files.

    tools/oracle/run.sh python tools/oracle/gen_lut_native_payload.py           # writes tests/fixtures/lut/
    tools/oracle/run.sh python tools/oracle/gen_lut_native_payload.py --check   # writes to build/ to compare

All inputs are written by hand or made with formulas. The bundled ChromaPrint3D data is not used or copied.
JSON inputs and results are stored as JSON text, which keeps the order of keys, 1 / 1.0, big integers, NaN
and infinities. In model packages, {"$bytes": hex} stands for bytes. The comparison rules are in
web/test/lut_native_payload.test.ts.
"""
from __future__ import annotations

import json
import sys
from typing import Any, Callable

import cv2
import numpy as np

from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json, save_npz

deterministic()

from core import native_reference as nr

OUT = (DATA if "--check" in sys.argv[1:] else FIXTURES) / "lut"


def attempt(function: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"json": json.dumps(function(), ensure_ascii=False)}
    except Exception as exc:
        return {"error": [type(exc).__name__, str(exc)]}


# ---- channel keys and colour modes ----

KEYS = ["White|PLA Basic", " White | PLA\tBasic ", "White", "", "|", "a|b|c", "İ|ẞ", "White　x|P L\u001cA",
        "﻿Red|PLA", "Deep Blue|PLA Basic"]
ENTRIES = [
    "[]", '["White|P"]', '["White|P", "Black|P"]', '["a", "b", "c"]',
    '["White", "Cyan|P", "Yellow", "Black"]', '["White", "Red|P", "Yellow", "Blue|P"]', '["a", "b", "c", "d"]',
    '["Red", "Cyan", "x", "y"]', '["deep blue", "b", "c", "d"]', '["a", "b", "c", "d", "e"]',
    '["White", "Magenta", "c", "d", "e", "f"]', '["White", "r e d", "c", "d", "e", "f"]', '["a", "b", "c", "d", "e", "f"]',
    '["a", "b", "c", "d", "e", "f", "g"]', '["a", "b", "c", "d", "e", "f", "g", "h"]',
    '["a", "b", "c", "d", "e", "f", "g", "h", "i"]',
    '[{"color": "Cyan"}, {"color": ""}, {"color_name": "x"}, {"color": null, "color_name": "y"}]',
    '[{"color": 5}, {"color": ["red"]}, null, 5]', '[{"color": "red"}, 1.0, true, {}]', "[null, null]", '{"a": 1, "b": 2}',
    '"abcd"',
]

# ---- payloads ----

PAYLOADS = [
    "null", "[]", "{}", "5",
    '{"entries": [], "palette": []}', '{"entries": [{"recipe": []}], "palette": []}',
    '{"entries": [{"recipe": [0, 1.5, null, true]}], "palette": [{}]}', '{"entries": [{"recipe": ["a"]}], "palette": []}',
    '{"entries": [5, {"recipe": "x"}, {"recipe": [0, "a"]}, {"recipe": [1]}], "palette": []}',
    '{"entries": [{"recipe": [1]}], "palette": {}}', '{"entries": {"recipe": [1]}, "palette": []}',
    '{"parameters": null}', '{"parameters": {"channels": []}}', '{"parameters": {"channels": [0]}}',
    '{"parameters": {"channels": {"a": 1}}}', '{"parameters": [1]}',
    '{"recipes": [1], "predicted_lab_opencv": []}', '{"recipes": [], "predicted_lab_opencv": [1]}',
    '{"recipes": [[]], "predicted_lab_opencv": null}', '{"recipes": "ab", "predicted_lab_opencv": []}',
]

RECIPE_SETS = [
    "{}", '{"recipes": null}', '{"recipes": []}', '{"recipes": {}}', '{"meta": [], "recipes": [[1]]}',
    '{"recipes": [[0, 1, 2, 3, 4]], "predicted_lab_opencv": [[50, 128.5, 1]]}',
    '{"recipes": [[0, 1], [2, 3]], "predicted_lab_opencv": [[1, 2, 3], [0.1, 4e-46, 1e39]]}',
    '{"meta": {"color_layers": 3, "layer_height_mm": 0.1, "layer_order": "Bottom2Top"},'
    ' "recipes": [[0, 1, 2], [1], "x", null, [0, true, 1], [" +3 ", "-1", "٣"], ["1_0", 1, 1], [1.0, 1, 1],'
    ' [2147483647, -2147483648, 0], [2147483648, 0, 0], ["2147483648", 0, 0], ["²", 1, 1], ["", 1, 1]],'
    ' "predicted_lab_opencv": [[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0]]}',
    '{"recipes": [[1, 2, 3], [1, 2, 3], [1, 2], [4, 5]], "predicted_lab_opencv": [[0,0,0],[0,0,0],[0,0,0],[0,0,0]]}',
    '{"recipes": [[1, 2, 3], [1, 2, 3, 4], [1, 2, 3, 4], [1, 2, 3]], "predicted_lab_opencv": [[0,0,0],[0,0,0],[0,0,0],[0,0,0]]}',
    '{"recipes": [["a", "b"], ["a", "b", "c"], []], "predicted_lab_opencv": [[0,0,0],[0,0,0],[0,0,0]]}',
    '{"recipes": [["a"], [1, 2, 3, 4, 5, 6], ["a", "b", "c", "d", "e"]], "predicted_lab_opencv": [[0,0,0],[0,0,0],[0,0,0]]}',
    '{"recipes": [5, null], "predicted_lab_opencv": [[0,0,0],[0,0,0]]}',
    '{"meta": {"color_layers": "2", "layer_height_mm": "0.04"}, "recipes": [[0, 1]], "predicted_lab_opencv": [["1.5", true, null]]}',
    '{"meta": {"color_layers": -1}, "recipes": [[0]], "predicted_lab_opencv": [[0, 0, 0]]}',
    '{"meta": {"color_layers": "x"}, "recipes": [[0]], "predicted_lab_opencv": [[0, 0, 0]]}',
    '{"meta": {"color_layers": Infinity}, "recipes": [[0]], "predicted_lab_opencv": [[0, 0, 0]]}',
    '{"meta": {"layer_height_mm": null}, "recipes": [[0]], "predicted_lab_opencv": [[0, 0, 0]]}',
    '{"meta": {"layer_height_mm": "x"}, "recipes": [[0]], "predicted_lab_opencv": [[0, 0, 0]]}',
    '{"meta": {"layer_height_mm": 0.125, "layer_order": null}, "recipes": [[0]], "predicted_lab_opencv": [[0, 0, 0]]}',
    '{"recipes": [[0]], "predicted_lab_opencv": []}', '{"recipes": [[0]], "predicted_lab_opencv": [[0, 0]]}',
    '{"recipes": [[0]], "predicted_lab_opencv": [[0, 0, 0], [0, 0, 0]]}', '{"recipes": [[0]], "predicted_lab_opencv": [0, 0, 0]}',
    '{"recipes": [[0]], "predicted_lab_opencv": [[[0, 0, 0]]]}', '{"recipes": [[0]], "predicted_lab_opencv": null}',
    '{"recipes": [[0]], "predicted_lab_opencv": [[NaN, Infinity, -Infinity]]}',
    '{"recipes": [[0], [0]], "predicted_lab_opencv": [[0, 0, 0], [0, 0]]}',
    '{"recipes": [[0]], "predicted_lab_opencv": [["x", 0, 0]]}', '{"recipes": [[0]], "predicted_lab_opencv": [[{}, 0, 0]]}',
]

# ---- model packages ----

RECIPES = bytes(range(10))
LAB = np.array([[50, 128.5, 0.1], [255, 1e-40, np.inf]], dtype="<f4").tobytes()
MODE = {"color_layers": 5, "layer_height_mm": 0.08, "num_candidates": 2, "candidate_recipes": RECIPES, "pred_lab": LAB}


def mode(**changes: Any) -> dict[str, Any]:
    result = {**MODE, **changes}
    return {key: value for key, value in result.items() if value != "missing"}


PACKAGES: list[Any] = [
    None, [], {}, {"modes": []}, {"modes": {}}, {"modes": [5, {}]},
    {"modes": [mode()]},
    {"modes": [mode(layer_order="Bottom2Top", threshold=3, margin="0.25"), mode(layer_height_mm=0.04)]},
    {"defaults": {"threshold": 2, "margin": 1}, "modes": [mode(), mode(color_layers=10, num_candidates=1, pred_lab=LAB[:12])]},
    {"defaults": {"threshold": "4", "margin": "x"}, "modes": [mode(threshold=None, margin=0.5)]},
    {"defaults": {"threshold": "x"}, "modes": [mode(threshold=[])]}, {"defaults": [1], "modes": [mode(threshold=None, margin=None)]},
    {"modes": [mode(num_candidates=0), mode(num_candidates=-2), mode(color_layers=0), mode(layer_height_mm=0)]},
    {"modes": [mode(num_candidates="missing")]}, {"modes": [mode(num_candidates="2", layer_order=None)]},
    {"modes": [mode(num_candidates=3)]}, {"modes": [mode(candidate_recipes=RECIPES[:9])]},
    {"modes": [mode(pred_lab=LAB[:23])]}, {"modes": [mode(pred_lab=LAB[:20])]},
    {"modes": [mode(candidate_recipes=b"")]}, {"modes": [mode(candidate_recipes="missing")]},
    {"modes": [mode(candidate_recipes="text")]}, {"modes": [mode(pred_lab=None)]}, {"modes": [mode(pred_lab=[1.0] * 6)]},
    {"modes": [mode(color_layers=None), mode(color_layers="x"), mode(layer_height_mm=[]), mode(threshold=1.5)]},
    {"modes": [mode(layer_height_mm=0.0801), mode(layer_height_mm=0.0849, threshold=9)]},
    {"modes": [mode(color_layers=5.9, num_candidates=2.0, layer_height_mm=float("nan"))]},
    {"modes": [mode(layer_height_mm=float("inf"))]}, {"modes": [mode(num_candidates=float("inf"))]},
]


def encode(value: Any) -> Any:
    if isinstance(value, bytes):
        return {"$bytes": value.hex()}
    if isinstance(value, dict):
        return {key: encode(item) for key, item in value.items()}
    return [encode(item) for item in value] if isinstance(value, list) else value


# ---- OpenCV Lab ----

rng = np.random.default_rng(20261202)
grid = np.stack(np.meshgrid(*[np.arange(0, 256, 17)] * 3, indexing="ij"), axis=-1).reshape(-1, 3).astype(np.uint8)
float_lab = nr.rgb_to_opencv_lab_float_space(grid)
uint8_lab = nr.rgb_to_opencv_lab_uint8_space(grid)
# Integers that fit both encodings. The two mean squared errors decide between them.
ambiguous = list(np.rint(rng.random((64, 12, 3)) * [100, 127, 127]).astype(np.float32))
# Real colours as uint8 Lab values that are also valid as floats, and mixtures with the random ones.
both = uint8_lab[(uint8_lab[:, 0] <= 100) & (uint8_lab[:, 1:] <= 127).all(axis=1)]
ambiguous += [both, *(both[i : i + 1] for i in range(0, len(both), max(1, len(both) // 24)))]
ambiguous += [np.concatenate([both[:n], ambiguous[n][: 13 - n]]) for n in range(1, 13)]
near = [np.array([[l, 60.0, 60.0]], dtype=np.float32) for l in
        (-1e-3, -0.0010001, 100.5, 100.50001, 50.001, 50.0010001, 50.0009, 0.0, 100.0)]
near += [np.array([[50.0, a, 60.0]], dtype=np.float32) for a in (-1e-3, -0.0011, 127.5, 127.50001, 60.5)]
LABS: dict[str, np.ndarray] = {
    "float": float_lab, "uint8": uint8_lab, "random": (rng.random((2000, 3)) * [100, 254, 254] - [0, 127, 127]).astype(np.float32),
    "wide": (rng.random((500, 3)) * 400 - 70).astype(np.float32), "float64": rng.random((200, 3)) * 255,
    "halves": (np.arange(300).reshape(-1, 3) + 0.5).astype(np.float32), "empty": np.zeros((0, 3), dtype=np.float32),
    "nan": np.array([[np.nan, 1, 2], [3, 4, 5]], dtype=np.float32),
    **{f"ambiguous{i}": item for i, item in enumerate(ambiguous)}, **{f"near{i}": item for i, item in enumerate(near)},
}

arrays: dict[str, np.ndarray] = {"rgb": grid, "rgb_float": float_lab}
labs: dict[str, Any] = {"rgb_uint8": array_digest(uint8_lab)}
results: dict[str, Any] = {}
for name, lab in LABS.items():
    arrays[f"lab_{name}"] = lab
    with np.errstate(all="ignore"):
        results[name] = {"encoding": attempt(lambda: nr.detect_opencv_lab_encoding(lab))}
        for key in ("opencv_lab_to_rgb_uint8", "standard_lab_to_rgb_uint8"):
            arrays[f"{key}_{name}"] = getattr(nr, key)(lab)
labs["cases"] = results

# Checked before anything is written.
decided = [results[f"ambiguous{i}"]["encoding"]["json"] for i in range(len(ambiguous))]
print(len(LABS), "Lab arrays;", len(both), "colours valid in both encodings; ambiguous:",
      {value: decided.count(value) for value in sorted(set(decided))})
assert min(decided.count('"float"'), decided.count('"uint8"')) >= 5, "both results are needed"

save_npz(OUT / "native_lab.npz", **arrays)
save_json(OUT / "native_payload.json", {
    "keys": [[key, list(nr.split_channel_key(key)), nr.normalize_channel_key(key)] for key in KEYS],
    "built": [[c, m, nr.build_channel_key(c, m)] for c, m in (("a", "b"), (" a ", "\tb "), ("　", ""), ("﻿x", "y|z"))],
    "modes": [[text, fallback, attempt(lambda: nr.derive_color_mode_from_palette_entries(json.loads(text), fallback))]
              for text in ENTRIES for fallback in ("Merged", "name")],
    "supported": [attempt(lambda: nr.supported_mode_dict(*args, layer_order=order)) for args in
                  ((5, 0.08), (10, 0.125), (0, float("nan")), (-1, 1)) for order in (None, "", "Bottom2Top")],
    "payloads": [[text, *(getattr(nr, f"looks_like_reference_{kind}")(json.loads(text))
                          for kind in ("colordb", "stage_model", "recipe_set"))] for text in PAYLOADS],
    "recipe_sets": [[text, attempt(lambda: nr.build_recipe_runtime_payload(json.loads(text)))] for text in RECIPE_SETS],
    "packages": [[json.dumps(encode(item)), attempt(lambda: nr.build_model_package_runtime_payload("p", payload=item))]
                 for item in PACKAGES if item is not None],
    "labs": labs,
    "cv2": cv2.__version__,
})
