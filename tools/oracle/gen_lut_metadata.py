# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the LUT classes in config.py: LUTMetadata, its helper functions and ColorSystem.

    tools/oracle/run.sh python tools/oracle/gen_lut_metadata.py           # writes tests/fixtures/lut/metadata.json
    tools/oracle/run.sh python tools/oracle/gen_lut_metadata.py --check   # writes to build/ to compare

All inputs are written by hand. Inputs and results are stored as JSON text, because text keeps the order of
keys, 1 / 1.0, big integers, NaN and infinities. The comparison rules are in web/test/lut_metadata.test.ts.
"""
from __future__ import annotations

import json
import sys
from typing import Any, Callable

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

from config import (
    ColorSystem, LUTMetadata, get_capabilities, get_schema_version, get_source_kind, get_supported_modes,
    is_predictive_lut,
)

INPUTS: list[str] = [
    "{}", "null", "[]", '"text"', "1", "1.5", "true",
    # Integer-like keys: the order of the palette sets the channel numbers of recipes.
    '{"palette": {"2": {"material": "A"}, "10": {}, "1": {"hex_color": "#FFF"}}, "9": 1, "3": {"5": 1, "4": 2}}',
    '{"palette": {"White": {"material": null, "hex_color": 5, "color_name": ["x"]}, "Red": "x", "Blue": {"material": 1.0}}}',
    '{"palette": {"White": {"material": true, "hex_color": null}, "White": {"material": "last"}}}',
    '{"palette": [{"color": "White", "material": "PLA"}, {"color": "Red"}, {"material": "PLA"}, 5, "color", null,'
    ' {"color": null, "material": 1.0, "hex_color": "#000", "color_name": "n"}]}',
    '{"palette": [{"color": "White", "material": "A"}, {"color": "Red", "material": "B"}, {"color": "White", "material": "C"}]}',
    '{"palette": "White"}', '{"palette": null}',
    '{"__proto__": {"a": 1}, "constructor": 2, "palette": {"__proto__": {"material": "P"}}}',
    '{"manufacturer": null, "type": 0, "color_mode": "", "name": "n", "entries": [1]}',
    '{"manufacturer": 12, "type": ["a", 1.0], "color_mode": 5, "layer_order": null}',
    '{"manufacturer": {"b": true, "a": null}, "type": false, "color_mode": null, "layer_order": 1.0}',
    '{"max_color_layers": "6", "layer_height_mm": "0.1", "line_width_mm": 1, "base_layers": 2.9, "base_channel_idx": true}',
    '{"max_color_layers": -0.5, "layer_height_mm": 1, "line_width_mm": -0.0, "base_layers": " 1_0 ", "base_channel_idx": -3}',
    '{"layer_height_mm": NaN, "line_width_mm": Infinity}',
    '{"max_color_layers": 9007199254740993, "base_layers": 123456789012345678901234567890, "base_channel_idx": 1e20}',
    '{"layer_height_mm": 123456789012345678901234567890}', '{"layer_height_mm": 1' + "0" * 400 + "}",
    '{"max_color_layers": null}', '{"max_color_layers": "x"}', '{"max_color_layers": NaN}',
    '{"max_color_layers": Infinity}', '{"max_color_layers": []}', '{"max_color_layers": {}}',
    '{"layer_height_mm": null}', '{"layer_height_mm": "x"}', '{"layer_height_mm": [1]}', '{"base_layers": "1.5"}',
    '{"schema_version": 2.0, "capabilities": ["b", "", null, 1, 1.0, "a", "a", "\\ud83d\\ude00", "\\uffff"], "x": 1}',
    '{"schema_version": "", "capabilities": "legacy"}', '{"schema_version": null, "capabilities": null}',
    '{"schema_version": false, "capabilities": {"dynamic_layer_height": 1}}',
    '{"capabilities": ["dynamic_layer_height"]}', '{"capabilities": "a dynamic_layer_height b"}', '{"capabilities": 5}',
    '{"capabilities": ["predictive_match"]}',
    '{"runtime_package": null, "stage_model": null}', '{"runtime_package": {}, "stage_model": false}',
    '{"stage_model": 1}', '{"source_kind": "predictive_package"}', '{"source_kind": "predictive_stage_model"}',
    '{"source_kind": "colordb_backed"}', '{"source_kind": ""}', '{"source_kind": 5, "runtime_package": 1}',
    '{"custom_recipe_supported": 0.0}', '{"custom_recipe_supported": "x"}',
    '{"supported_modes": []}', '{"supported_modes": "ab"}', '{"supported_modes": {"a": 1}}',
    '{"supported_modes": [{}, 5, {"mode_key": "k", "color_layers": "7", "layer_height_mm": 1, "layer_order": null},'
    ' {"mode_key": "", "color_layers": 5.9, "layer_height_mm": 0.125}, {"mode_key": 0, "layer_height_mm": 0.375},'
    ' {"mode_key": 1.0, "layer_order": 2.0}, {"color_layers": null}, {"layer_height_mm": "x"}, {"color_layers": NaN},'
    ' {"layer_height_mm": NaN}, {"mode_key": ["m"], "color_layers": true}, {"color_layers": 9007199254740993}]}',
    '{"supported_modes": [{"color_layers": Infinity}]}', '{"supported_modes": [{"color_layers": 5, "layer_height_mm": Infinity}]}',
]

MODES: list[Any] = [
    None, "", "  ", "BW", " bw ", "BW (Black & White)", "bw x", "4-Color", "4-Color (CMYW)", "4color rybw", "CMYW", "xRYBWx",
    "5-Color Extended", "5-Color", "5COLOR extended", "6-Color", "6-Color (RYBWGK 1296)", "6-Color (CMYWGK 1296)", "cmywgk",
    "RYBWGK", "8-Color Max", "8color", "Merged", " merged ", "Merged x", "other", "4-Color 8-Color", "6-Color 4-Color",
]


def attempt(function: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"json": json.dumps(function(), ensure_ascii=False)}
    except Exception as exc:
        return {"error": [type(exc).__name__, str(exc)]}


def palette(meta: LUTMetadata) -> list[Any]:
    return [[entry.color, entry.material, entry.hex_color, entry.color_name] for entry in meta.palette]


def run(text: str) -> dict[str, Any]:
    data = json.loads(text)
    case: dict[str, Any] = {"input": text}
    helpers = (get_schema_version, get_capabilities, is_predictive_lut, get_source_kind, get_supported_modes)
    case["raw"] = {helper.__name__: attempt(lambda: helper(data)) for helper in helpers}
    case["to_dict"] = attempt(lambda: LUTMetadata.from_dict(data).to_dict())
    if "error" in case["to_dict"]:
        return case
    meta = LUTMetadata.from_dict(data)
    case["palette"] = attempt(lambda: palette(meta))
    case["fields"] = attempt(lambda: [
        meta.manufacturer, meta.type, meta.color_mode, meta.max_color_layers, meta.layer_height_mm, meta.line_width_mm,
        meta.base_layers, meta.base_channel_idx, meta.layer_order, meta.schema_version, meta.capabilities, meta.extensions,
    ])
    case["meta"] = {helper.__name__: attempt(lambda: helper(meta)) for helper in helpers}
    case["methods"] = {name: attempt(lambda: getattr(meta, name)()) for name in (
        "get_schema_version", "get_capabilities", "supports_predictive_match", "supports_dynamic_layer_height",
        "supports_dynamic_layer_count", "supports_custom_recipe", "get_source_kind", "get_supported_modes")}
    return case


save_json((DATA if "--check" in sys.argv[1:] else FIXTURES) / "lut" / "metadata.json", {
    "cases": [run(text) for text in INPUTS],
    "defaults": attempt(lambda: LUTMetadata().to_dict()),
    "color_systems": [[mode, json.dumps(ColorSystem.get(mode), ensure_ascii=False)] for mode in MODES],
    "color_names": [[name, LUTMetadata.validate_color_name(name)] for name in
                    ["", " ", "　", "﻿", "\u001c", "White", " x ", None, 5]],
})
print(len(INPUTS), "inputs,", len(MODES), "modes")
