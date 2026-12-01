# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of api/schemas/lut.py: LutSourceSelection and a subclass of it.

    tools/oracle/run.sh python tools/oracle/gen_lut_schemas.py

All inputs are written by hand. Level E: values, the set fields, error types, locations and messages.
The comparison rules are at the start of web/test/lut_schemas.test.ts.
"""
from __future__ import annotations

import sys
from typing import Any

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

from pydantic import Field, ValidationError

from api.schemas.lut import LutSourceSelection


class Child(LutSourceSelection):
    """Like ConvertPreviewRequest, which inherits the validators of LutSourceSelection."""

    extra_value: int = Field(7)


NATIVE = {"source_kind": "native_bundle", "material_type": "PLA", "vendor": "V", "db_names": ["a.json"]}

NAMES: list[Any] = [
    None, "", "   ", "a", " a , b ,, ", ",", "a,a", "[]", '["a", " b ", ""]', ' ["a"] ', "[1]", "[null]", '["a"', "[a]",
    "[", "]", '{"a": 1}', "[NaN]", '["a", 1]', "[" + "1" * 4301 + "]", "　a ,\u001cb ", "﻿a", "​a",
    [], ["a", " a", "a "], ["", "  "], ["　x　", "﻿x"], [1], [None], [["a"]], ["a", True], 1, 1.5, True, {}, {"a": "b"},
]

CASES: list[dict[str, Any]] = [
    {},
    {"lut_name": "a"},
    {"lut_name": ""},
    {"lut_name": " "},
    {"lut_name": 1},
    {"lut_name": None},
    {"lut_name": "a", "lut_names": ["b"]},
    {"source_kind": "other", "lut_name": "a"},
    {"source_kind": None, "lut_name": "a"},
    {"source_kind": "legacy_multi"},
    {"source_kind": "legacy_multi", "lut_name": "a"},
    {"source_kind": "legacy_multi", "lut_name": " a ", "lut_names": ["a", "b", "a"]},
    {"source_kind": "legacy_multi", "lut_name": " ", "lut_names": []},
    {"source_kind": "legacy_multi", "lut_name": "　", "lut_names": ["b"]},
    {"source_kind": "legacy_multi", "lut_names": ["b", "B", "b "]},
    {"source_kind": "legacy_multi", "lut_name": "﻿a", "lut_names": ["a"]},
    NATIVE,
    {**NATIVE, "material_type": ""},
    {**NATIVE, "vendor": None},
    {**NATIVE, "db_names": []},
    {**NATIVE, "db_names": [""]},
    {**NATIVE, "db_names": "a.json"},
    {**NATIVE, "db_names": None},
    {**NATIVE, "db_names": [1]},
    {**NATIVE, "lut_name": "x", "lut_names": "y,z", "unknown": 1},
]
for names in NAMES:
    for kind in ("legacy_single", "legacy_multi"):
        CASES.append({"source_kind": kind, "lut_name": "n" if kind == "legacy_single" else None, "lut_names": names})

CHILD_CASES: list[dict[str, Any]] = [
    {"lut_name": "a"},
    {},
    {"source_kind": "legacy_multi", "lut_names": " a , b ", "extra_value": "8"},
    {"source_kind": "legacy_multi", "lut_names": [1], "extra_value": "x"},
    {"source_kind": "legacy_multi", "extra_value": 1},
    {**NATIVE, "db_names": []},
]


def run(model: type[LutSourceSelection], value: dict[str, Any]) -> dict[str, Any]:
    case: dict[str, Any] = {"model": model.__name__, "input": value}
    try:
        result = model.model_validate(value)
    except ValidationError as exc:
        case["errors"] = [
            {"type": item["type"], "loc": list(item["loc"]), "msg": item["msg"]}
            for item in exc.errors(include_url=False, include_context=False, include_input=False)
        ]
    else:
        case["output"] = result.model_dump()
        case["fields_set"] = sorted(result.model_fields_set)
    return case


# With --check, write to build/ (DATA) so that the result can be compared with the committed file.
OUT = (DATA if "--check" in sys.argv[1:] else FIXTURES) / "lut"
INPUTS = [(LutSourceSelection, value) for value in CASES] + [(Child, value) for value in CHILD_CASES]
save_json(OUT / "source_selection.json", {"cases": [run(model, value) for model, value in INPUTS]})


def exclude_unset(model: type[LutSourceSelection], value: dict[str, Any]) -> dict[str, Any] | None:
    try:
        return model.model_validate(value).model_dump(exclude_unset=True)
    except ValidationError:
        return None


# model_dump(exclude_unset=True) of the same cases, in the same order. null for rejected inputs.
save_json(OUT / "source_selection_unset.json", {"cases": [exclude_unset(model, value) for model, value in INPUTS]})
