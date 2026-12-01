# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results (Pydantic) for fixed-length tuples and for limited numbers in unions.

    tools/oracle/run.sh python tools/oracle/gen_engine_limits.py

The same schemas are defined in ``web/test/engine_schema_limits.test.ts``.

Comparison rules (level E, written before any web result existed): values, error types, locations and messages
must be equal, in the same order. There are no allowed differences and no skipped cases.

What upstream uses (all 366 models and 224 routes were checked):
- Fixed-length tuples: request fields such as ``loop_pos``, ``corner_points``, ``cell_coord`` and the hit
  triangle, and response fields such as RGB colors. The ``upstream`` group uses three of these models.
- Unions with a limited number: none. The ``number`` group keeps the shared rules equal to Pydantic.
Limited strings in unions are covered elsewhere.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Any, Optional

import pydantic
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

from api.schemas.extractor import ExtractorManualFixRequest
from api.schemas.five_color import BaseColorEntry
from api.schemas.model_surface import ModelSurfaceHitTriangle
from oracle_common import FIXTURES

Channel = Annotated[int, Field(ge=0, le=255)]
Finite = Annotated[float, Field(allow_inf_nan=False)]


class FiniteModel(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    value: float | list[int]


UPSTREAM: dict[str, Any] = {
    "hit_triangle": ModelSurfaceHitTriangle,
    "manual_fix": ExtractorManualFixRequest,
    "base_color": BaseColorEntry,
}
TUPLES: dict[str, Any] = {
    "rgb": tuple[int, int, int],
    "channels": tuple[Channel, Channel, Channel],
    "optional_pair": Optional[tuple[float, float]],
    "pairs": list[tuple[int, int]],
    "nested": tuple[tuple[int, int], tuple[int, int]],
    "single": tuple[int],
    "pair_or_int": tuple[str, int] | int,
    "pair_or_triple": tuple[int, int] | tuple[int, int, int],
}
NUMBERS: dict[str, Any] = {
    "int_ge": Annotated[int, Field(ge=1)] | list[int],
    "int_gt": Annotated[int, Field(gt=1)] | list[int],
    "int_le": Annotated[int, Field(le=1)] | list[int],
    "int_lt": Annotated[int, Field(lt=1)] | list[int],
    "int_both": Channel | str,
    "str_int": str | Channel,
    "float_ge": Annotated[float, Field(ge=1)] | list[int],
    "float_range": Annotated[float, Field(gt=0, lt=1.5)] | list[int],
    "float_finite": Finite | list[int],
    "float_finite_range": Annotated[float, Field(ge=0, allow_inf_nan=False)] | list[int],
    "finite_model": FiniteModel,
    "int_float": Channel | Annotated[float, Field(ge=1)],
    "int_description": Annotated[int, Field(description="text")] | list[str],
    "optional_int": Optional[Channel],
    "optional_union": Optional[Channel | str],
    "list_int": list[Channel] | int,
    "dict_int": dict[str, Channel] | int,
    "tuple_int": tuple[Channel, str] | int,
    "names_int": tuple[Channel, ...] | int,
    "nested_union": list[Channel | list[int]] | int,
    "int_alone": Channel,
    "list_alone": list[Channel],
}

PLAIN_VALUES: list[Any] = [
    None, True, 0, 1, 2, 256, -1, 0.5, 1.5, "", "1", "x", {}, {"a": 1}, {"a": 999}, {"a": "x"},
    [], [1], ["x"], [1, 2], [1, "x"], ["x", 1], ["x", "y"], ["ab", 1], [1, 2, 3], [300, -1, 5], [1, "x", 3],
    ["x", 2, 3], [1, 2, "x"], [1, 2, 3, 4], [1, 2, 3, "x"], ["x", 2, 3, 4], ["x", "y", "z", "w"], [1.5, 2, 3, 4],
    [None, None, None, None], [[1, 2], [3, 4]], [[1, 2, 3], [3, "x"]], [[1, "x", 3], [3, 4, "y"]],
    [[1, 2], [3, 4], [5, "x"]], [["x", 2], [3, 4], [5, 6]], [[1], []], [["x"], [1, 2, 3]], [[300], "x"],
]
TRIANGLE = [[0, 0, 0], [1, 0, 0], [0, 1, 0]]
UPSTREAM_VALUES: dict[str, list[Any]] = {
    "hit_triangle": [
        {}, {"point": [1, 2, 3], "normal": [0, 0, "1"], "vertices": TRIANGLE}, {"point": None},
        {"point": [1, 2]}, {"point": [1, 2, 3, 4]}, {"point": ["x", 2, 3, 4]}, {"point": ["x", 2]},
        {"point": "abc"}, {"point": {"x": 1}},
        {"point": ["x", 1, 2, 3], "normal": ["y", 1, 2], "vertices": [*TRIANGLE, ["z"]]},
        {"vertices": [*TRIANGLE, [0, 0, 1]]}, {"vertices": [["x", 0, 0], *TRIANGLE]},
        {"vertices": [["x", 0, 0, 0], [1, 0], [0, 1, "y"]]}, {"vertices": TRIANGLE[:2]},
    ],
    "manual_fix": [
        {"override_color": "#000000"}, {"override_color": "#000000", "cell_coord": [1, "2"]},
        {"override_color": "#000000", "cell_coord": [1]}, {"override_color": "#000000", "cell_coord": [1, 2, 3]},
        {"override_color": "#000000", "cell_coord": ["x", 1.5, 3]}, {"cell_coord": ["x", 1, 2], "row_index": -1},
        {"override_color": 1, "cell_coord": [1.5]},
    ],
    "base_color": [
        {"index": 0, "rgb": [1, 2, 3], "name": "a", "hex": "#010203"},
        {"index": 0, "rgb": [1, 2, 3, 4], "name": "a", "hex": "#010203"},
        {"index": "x", "rgb": ["r", 2, 3, "a"], "name": "a"},
        {"index": 0, "rgb": ["r", 1.5], "name": "a", "hex": 1},
    ],
}


def run(schema: Any, values: list[Any]) -> list[dict[str, Any]]:
    adapter = TypeAdapter(schema)
    cases = []
    for value in values:
        try:
            # FastAPI validates request bodies with from_attributes=True.
            result = adapter.validate_python(value, from_attributes=True)
            cases.append({"input": value, "output": adapter.dump_python(result, mode="json")})
        except ValidationError as error:
            cases.append({"input": value, "errors": [
                {"loc": list(item["loc"]), "msg": item["msg"], "type": item["type"]} for item in error.errors()]})
    return cases


def main() -> None:
    schemas = {name: {"group": "upstream", "cases": run(schema, UPSTREAM_VALUES[name])}
               for name, schema in UPSTREAM.items()}
    for group, members in (("tuple", TUPLES), ("number", NUMBERS)):
        for name, schema in members.items():
            values = [{"value": value} for value in PLAIN_VALUES] if name == "finite_model" else PLAIN_VALUES
            schemas[name] = {"group": group, "cases": run(schema, values)}
    data = {"generator": Path(__file__).name, "pydantic": pydantic.VERSION, "schemas": schemas}
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    (FIXTURES / "engine" / "schema_limits.json").write_text(
        text.replace('},"', '},\n"') + "\n", encoding="utf-8")
    print(len(schemas), "schemas,", sum(len(item["cases"]) for item in schemas.values()), "cases")


main()
