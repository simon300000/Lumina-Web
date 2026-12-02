# SPDX-License-Identifier: AGPL-3.0-only
"""More references for core/export_materials.py: Unicode slot numbers, NumPy colours, and the
pipeline context of configure_coating_material. The first cases are in gen_mesh_export.py.

A colour written as {"np": dtype, "values": [...]} is a NumPy array. Mapping keys keep their type:
a JSON number is an int key, a JSON string is a str key.

Run: tools/oracle/run.sh python tools/oracle/gen_export_materials.py
Writes tests/fixtures/export_materials/cases.json.
"""
from __future__ import annotations

import math
from itertools import product
from typing import Any

import numpy as np

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

from core import export_materials  # noqa: E402

MISSING = "<missing>"


def build(value: Any) -> Any:
    if isinstance(value, dict) and "np" in value:
        return np.array([float(item) if isinstance(item, str) else item for item in value["values"]],
                        dtype=value["np"])
    return value


def encode(value: Any) -> Any:
    """JSON for a result; floats that are not finite become strings."""
    if isinstance(value, float) and not math.isfinite(value):
        return repr(value)
    if isinstance(value, (list, tuple)):
        return [encode(item) for item in value]
    return value


def outcome(function, *args, **kwargs) -> dict[str, Any]:
    try:
        return {"output": encode(function(*args, **kwargs))}
    except Exception as error:  # the type and text are part of the reference
        return {"error": {"type": type(error).__name__, "message": str(error)}}


COLOURS = [[0, [1, 1, 1]], [1, [2, 2, 2]], ["1", [3, 3, 3]], [11, [4, 4, 4]]]
names = [
    "Slot ٢", "Slot ༢", "Slot 𝟚", "Slot ２", "Slot ¹", "Slot Ⅱ", "Slot 2²", "Slot 2́",
    "Slot 2", "Slot 2", "Slot\u001c2", "Slot\u00852", "Slot​2", "Slot 1٢",
    "Slot 12", "Slot 2·", "Slot 2ـ", "Slot 2‍", "Slot 2-",
]
preview = [
    {"name": name, "index": 0, "colors": COLOURS, "authoritative": authoritative,
     "expected": outcome(export_materials.resolve_preview_color_for_slot, name, 0,
                         {key: value for key, value in COLOURS}, palette_index_is_authoritative=authoritative)}
    for name, authoritative in product(names, [False, True])
]

values = [
    {"np": "uint8", "values": [1, 2, 3, 255]},
    {"np": "float32", "values": [1.9, -2.9, 3.5]},
    {"np": "float64", "values": ["nan", 2, 3]},
    {"np": "float64", "values": ["inf", 2, 3]},
    {"np": "float64", "values": [1e300, 2, 3]},
    {"np": "int64", "values": [2**40, -(2**40), 3]},
    {"np": "bool", "values": [True, False, True]},
    {"np": "uint8", "values": [1, 2]},
    {"np": "uint8", "values": []},
    [True, False, 2], [1.5, "2", 3], [None, 1, 2], ["a", 1, 2], [[1], 2, 3], (1, 2, 3, 4, 5),
]
coerce = [{"value": value, "expected": outcome(export_materials.coerce_preview_rgb, build(value))}
          for value in values]


def pairs(mapping: Any) -> Any:
    return [[key, list(value) if isinstance(value, (list, tuple)) else value] for key, value in mapping.items()] \
        if isinstance(mapping, dict) else mapping


contexts = []
for enable, slot_names, preview_colors, material_types in product(
        [True, False, 0, 1, "", "0", [], [0], None, MISSING],
        [["PETG A", "PETG B"], [], MISSING],
        [[[0, [9, 9, 9, 255]], ["Coating", [1, 2, 3, 255]]], [], None, MISSING],
        [[["PETG A", "PETG"], ["Coating", "ABS"]], [], None, MISSING]):
    ctx: dict[str, Any] = {}
    for key, value in (("enable_coating", enable), ("slot_names", slot_names),
                       ("preview_colors", preview_colors), ("material_types", material_types)):
        if value is MISSING:
            continue
        ctx[key] = {k: v for k, v in value} if key in ("preview_colors", "material_types") and value is not None \
            else value
    case = {"ctx": {"enable_coating": enable, "slot_names": slot_names,
                    "preview_colors": preview_colors, "material_types": material_types}}
    result = outcome(export_materials.configure_coating_material, ctx)
    if "output" in result and result["output"] is not None:
        material = result["output"]
        result["output"] = [material.name, material.material_type, list(material.rgb)]
        result["resolved"] = ctx["resolved_coating_material"] is material
    case["expected"] = result
    case["after"] = {key: pairs(value) for key, value in ctx.items() if key != "resolved_coating_material"}
    contexts.append(case)

save_json(FIXTURES / "export_materials" / "cases.json",
          {"missing": MISSING, "preview": preview, "coerce": coerce, "contexts": contexts})
print(len(preview), "preview,", len(coerce), "coerce,", len(contexts), "contexts")
