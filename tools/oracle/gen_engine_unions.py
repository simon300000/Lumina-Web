# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results for unions (Pydantic), mainly the names of union members in error locations.

    tools/oracle/run.sh python tools/oracle/gen_engine_unions.py

It does not import upstream code. The same schemas are defined in ``web/test/engine_schema_unions.test.ts``.

Comparison rules (written before any web result existed): values, error types, locations and messages must be
equal, in the same order. The groups tell which schemas may depend on limits of a member:
- ``plain``: no member has a limit.
- ``string``: a string member has a length limit or a pattern.
- ``number``: a number member has a limit, and no string member has one.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Any, Literal, Optional, Union

import pydantic
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

from oracle_common import FIXTURES

Short = Annotated[str, Field(min_length=2, max_length=4)]
Min = Annotated[str, Field(min_length=2)]
MinZero = Annotated[str, Field(min_length=0)]
Max = Annotated[str, Field(max_length=3)]
Pattern = Annotated[str, Field(pattern=r"^[ab]+$")]
Described = Annotated[str, Field(description="text")]
Positive = Annotated[int, Field(ge=1)]
Ratio = Annotated[float, Field(gt=0, lt=1.5)]


class Point(BaseModel):
    x: int
    y: int = 0


class Photo(BaseModel):
    model_config = ConfigDict(extra="forbid")

    role: str = Field(min_length=1, max_length=4)
    data: str


class Nested(BaseModel):
    value: Short | int
    items: list[Pattern | Point] = Field(default_factory=list, max_length=2)


SCHEMAS: dict[str, tuple[str, Any]] = {
    "int_str": ("plain", int | str),
    "str_int": ("plain", str | int),
    "str_bool": ("plain", str | bool),
    "float_list": ("plain", float | list[int]),
    "int_bool_list": ("plain", int | bool | list[str]),
    "list_str": ("plain", list[str] | str),
    "str_point": ("plain", str | Point),
    "point_photo": ("plain", Point | Photo),
    "described_int": ("plain", Described | int),
    "dict_list": ("plain", dict[str, int] | list[int]),
    "tuple_int": ("plain", tuple[str, int] | int),
    "names_int": ("plain", tuple[str, ...] | int),
    "literal_int": ("plain", Literal["a", "b"] | int),
    "list_of_union": ("plain", list[str | int]),
    "optional_union": ("plain", Optional[str | int]),
    "nested_photo": ("plain", Photo | int),
    "short_int": ("string", Short | int),
    "int_short": ("string", int | Short),
    "min_int": ("string", Min | int),
    "min_zero_int": ("string", MinZero | int),
    "max_point": ("string", Max | Point),
    "pattern_list": ("string", Pattern | list[int]),
    "pattern_max": ("string", Pattern | Max),
    "str_short": ("string", str | Short),
    "short_photo": ("string", Short | Photo),
    "short_positive": ("string", Short | Positive),
    "list_short_int": ("string", list[Short] | int),
    "dict_short_int": ("string", dict[str, Short] | int),
    "tuple_short_int": ("string", tuple[Short, int] | int),
    "names_short_int": ("string", tuple[Short, ...] | int),
    "short_list_short": ("string", Short | list[Short]),
    "inner_union": ("string", list[Short | int] | int),
    "list_of_short_photo": ("string", Annotated[list[Short | Photo], Field(max_length=2)]),
    "dict_of_short_int": ("string", dict[str, Short | int]),
    "optional_short_int": ("string", Optional[Short | int]),
    "nested": ("string", Nested),
    "short_alone": ("string", Short),
    "list_of_short": ("string", list[Short]),
    "positive_str": ("number", Positive | str),
    "str_positive": ("number", str | Positive),
    "ratio_list": ("number", Ratio | list[int]),
    "positive_ratio": ("number", Positive | Ratio),
    "list_positive_int": ("number", Union[list[Positive], int]),
    "positive_alone": ("number", Positive),
}

VALUES: list[Any] = [
    None, True, False, 0, 1, 2, -1, 1.5, 2.0, "", "a", "ab", "abc", "abcd", "abcde", "zz", "12", "é😀", "ab\n",
    [], [1], ["1"], ["a"], ["ab"], ["abcde"], ["ab", 1], ["a", "x"], [1.5], [None], [["ab"]], [{"x": 1}],
    ["ab", {"role": "r", "data": "d"}], [{"role": "", "data": 1}, "a"], ["ab", "ab", "ab"],
    {}, {"x": 1}, {"x": "q"}, {"x": "ab"}, {"x": "abcde", "y": 1.5}, {"role": "r", "data": "d"},
    {"role": "", "data": "d", "other": 1}, {"role": "abcde"},
    {"value": "a"}, {"value": "ab"}, {"value": 3.5}, {"value": "7"}, {"value": None, "items": ["c", {"x": "q"}]},
    {"value": 1, "items": ["ab", {"x": 1}]}, {"value": 1, "items": ["c"]}, {"value": 1, "items": ["a", "b", "a"]},
]


def main() -> None:
    schemas = {}
    for name, (group, schema) in SCHEMAS.items():
        adapter = TypeAdapter(schema)
        cases = []
        for value in VALUES:
            try:
                result = adapter.dump_python(adapter.validate_python(value, from_attributes=True), mode="json")
                cases.append({"input": value, "output": result})
            except ValidationError as error:
                cases.append({"input": value, "errors": [
                    {"loc": list(item["loc"]), "msg": item["msg"], "type": item["type"]} for item in error.errors()]})
        schemas[name] = {"group": group, "cases": cases}
    data = {"generator": Path(__file__).name, "pydantic": pydantic.VERSION, "schemas": schemas}
    (FIXTURES / "engine" / "schema_unions.json").write_text(
        json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n", encoding="utf-8")


main()
