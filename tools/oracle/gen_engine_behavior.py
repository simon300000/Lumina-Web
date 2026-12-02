# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results (Pydantic) for models, validators, defaults, unions, route types, JSON text and error texts.

    tools/oracle/run.sh python tools/oracle/gen_engine_behavior.py

Why: Web results of the Workshop package checks were different from Pydantic. These rules and cases were written
after those failures were known, but before ``web/src/engine/schema.ts`` was changed. The same schemas are defined in
``web/test/engine_schema_behavior.test.ts``. ``gen_engine_product.py`` covers the field types of upstream.

Comparison rules (level E, no tolerance, no skipped or expected failures). Inputs, values, errors and ``str(error)``
follow the rules of ``gen_engine_product.py``. In addition:
- ``calls`` is the list of validator and default factory calls. The calls, their order and their number must be equal.
- ``fields_set`` of every model in the result must be equal, including nested models.
- ``raises`` is an error that is not a validation error. The Python class and text must be equal.
- Mode ``python`` is ``model_validate``. Mode ``attributes`` is FastAPI's validation of bodies and parameters
  (``from_attributes=True``). Mode ``json`` is ``model_validate_json``; its input is the whole text.
- The title of ``str(error)`` is compared for models, ``dict[str, str]``, ``repr``, ``locations`` and
  ``jsonAny``. Upstream never shows the title of another type.
- ``instances`` are small programs that use models as inputs of other models.
"""
from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Annotated, Any, Literal, Optional

from oracle_common import FIXTURES, deterministic

import pydantic
from pydantic import (
    AfterValidator, BaseModel, BeforeValidator, ConfigDict, Field, StrictBool, TypeAdapter, ValidationError,
    field_validator, model_validator,
)

LINK_VERSION = ".".join(pydantic.VERSION.split(".")[:2])
CALLS: list[Any] = []


def log(name: str) -> Any:
    """A validator that only records its call and value."""
    def record(value: Any) -> Any:
        CALLS.append([name, encode(value)])
        return value
    return record


def encode(value: Any) -> Any:
    """Python values as JSON. The web test makes the same values."""
    if isinstance(value, float) and (value != value or abs(value) == float("inf") or str(value) == "-0.0"):
        return {"$float": repr(value)}
    if isinstance(value, int) and abs(value) > 2**53 - 1:
        return {"$int": str(value)}
    if isinstance(value, dict):
        return {"$dict": [[key, encode(item)] for key, item in value.items()]}
    if isinstance(value, (list, tuple)):
        return [encode(item) for item in value]
    if isinstance(value, set):
        return {"$set": sorted(value)}
    if isinstance(value, BaseModel):
        return {"$model": encode(dict(value)), "set": sorted(value.model_fields_set)}
    return str(value) if isinstance(value, uuid.UUID) else value


# Models -------------------------------------------------------------------------------------------------------------

class Ignore(BaseModel):
    model_config = ConfigDict(extra="ignore")
    a: int = 0
    b: str = "b"


class Allow(BaseModel):
    model_config = ConfigDict(extra="allow")
    a: int = 0
    b: str = "b"


class Forbid(BaseModel):
    model_config = ConfigDict(extra="forbid")
    a: int = 0
    b: str = "b"


class Required(BaseModel):
    """The field order is not the input order."""
    model_config = ConfigDict(extra="forbid")
    z: int
    inner: Forbid
    a: str = Field(max_length=2)
    items: list[Forbid] = Field(default_factory=list)


class Strip(BaseModel):
    """Settings of a model do not apply to models in its fields."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    text: str = ""
    short: str = Field("x", min_length=1, max_length=2)
    matched: str = Field("ab", pattern=r"^[a-z]+$")
    names: list[str] = Field(default_factory=list)
    table: dict[str, str] = Field(default_factory=dict)
    choice: Literal["a", " b"] = "a"
    inner: Ignore | None = None


class Finite(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    value: float = 0
    items: list[float] = Field(default_factory=list)
    table: dict[str, float] = Field(default_factory=dict)
    mixed: int | float = 0


class NotFinite(BaseModel):
    inner: Finite
    value: float = 0


# Validators ---------------------------------------------------------------------------------------------------------

def act(name: str, value: Any) -> Any:
    """Record the call, then do what the text says, for example "after1:value"."""
    CALLS.append([name, encode(value)])
    target, _, action = (value if isinstance(value, str) else "").partition(":")
    if target != name:
        return value
    match action:
        case "value":
            raise ValueError("not allowed")
        case "empty":
            raise ValueError("")
        case "noargs":
            raise ValueError
        case "lines":
            raise ValueError("first\nsecond [type=x] é\x00")
        case "type":
            raise TypeError("wrong type")
        case "key":
            raise KeyError("missing key")
        case "runtime":
            raise RuntimeError("failed")
        case "unicode":
            "a\ud800".encode()
        case "decode":
            b"\xff".decode()
        case "json":
            json.loads("{")
        case "nested":
            Required.model_validate({"z": "x", "inner": {"c": 1}, "a": "abc"})
        case "change":
            return 5
        case "text":
            return "changed"
        case "none":
            return None
    return value


class Fields(BaseModel):
    x: str = Field("d", max_length=14)
    y: Optional[int] = None
    other: int = Field(0, ge=0)

    @field_validator("x", mode="before")
    @classmethod
    def before1(cls, value: Any) -> Any:
        return act("before1", value)

    @field_validator("x", mode="before")
    @classmethod
    def before2(cls, value: Any) -> Any:
        return act("before2", value)

    @field_validator("x")
    @classmethod
    def after1(cls, value: Any) -> Any:
        return act("after1", value)

    @field_validator("x")
    @classmethod
    def after2(cls, value: Any) -> Any:
        return act("after2", value)

    @field_validator("y", mode="before")
    @classmethod
    def y_before(cls, value: Any) -> Any:
        return act("y_before", value)

    @field_validator("y")
    @classmethod
    def y_after(cls, value: Any) -> Any:
        return act("y_after", value)


class Whole(BaseModel):
    model_config = ConfigDict(extra="forbid")
    x: str = "d"
    n: int = 0

    @model_validator(mode="before")
    @classmethod
    def before1(cls, value: Any) -> Any:
        act("before1", value.get("x") if isinstance(value, dict) else value)
        return {"x": "replaced", "n": "7"} if value == {"x": "replace"} else value

    @model_validator(mode="after")
    def after1(self) -> Any:
        act("after1", self.x)
        return self

    @model_validator(mode="after")
    def after2(self) -> Any:
        act("after2", self.x)
        return self


class Holder(BaseModel):
    whole: Whole
    items: list[Whole] = Field(default_factory=list)


class AnnotatedOrder(BaseModel):
    x: Annotated[int, BeforeValidator(log("b1")), AfterValidator(log("a1")), BeforeValidator(log("b2")),
                 AfterValidator(log("a2"))] = 0
    items: Annotated[list[Annotated[int, AfterValidator(log("item"))]], AfterValidator(log("list"))] = []
    optional: Optional[Annotated[int, AfterValidator(log("inner"))]] = None


def factory(name: str, value: Any) -> Any:
    def make() -> Any:
        CALLS.append([name, None])
        return value() if callable(value) else value
    return make


class Defaults(BaseModel):
    a: int = Field(default_factory=factory("a", "not an integer"))
    b: list[int] = Field(default_factory=factory("b", list), max_length=0)
    required: int
    c: Forbid = Field(default_factory=factory("c", Forbid))
    d: int = Field(default="text", ge=5)
    e: Annotated[int, AfterValidator(log("e"))] = 1


class Alias(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=False)
    short_name: int = Field(alias="shortName", ge=1)
    optional: str | None = Field(default=None, alias="zh-CN")


class AliasIgnore(BaseModel):
    short_name: int = Field(default=5, alias="shortName")


# Unions -------------------------------------------------------------------------------------------------------------

class Small(BaseModel):
    a: int = 0


class Large(BaseModel):
    a: int = 0
    b: int = 0
    c: Annotated[str, AfterValidator(log("c"))] = "x"


class Image(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    data_url: str = Field(min_length=1)
    role: Literal["white_card", "finished_print"] = "white_card"


def logged(kind: Any, name: str) -> Any:
    return Annotated[kind, BeforeValidator(log(name + " before")), AfterValidator(log(name + " after"))]


UNIONS: dict[str, Any] = {
    # Used by upstream
    "code": Literal["plate-overflow"] | str,
    "image": Annotated[str, Field(min_length=1, max_length=5)] | Image,
    "names": list[str] | str | None,
    # Other choices. Validators must run as often as in Pydantic.
    "int_float": int | float,
    "float_int": float | int,
    "int_str": logged(int, "int") | logged(str, "str"),
    "str_int": logged(str, "str") | logged(int, "int"),
    "bool_int": bool | int,
    "int_bool": int | bool,
    "float_bool_str": float | bool | str,
    "literal_int": Literal[1, 2] | int,
    "strict_bool_int": StrictBool | int,
    "lists": list[int] | list[str],
    "lists_float": list[float] | list[int],
    "tuples": tuple[int, int] | tuple[str, str],
    "dicts": dict[str, int] | dict[str, float],
    "models": Small | Large,
    "models_reversed": Large | Small,
    "models_lists": list[Small] | list[Large],
    "forbid_allow": Forbid | Allow,
    "nested": Small | dict[str, Any],
    "nullable_choice": Optional[int] | list[int],
    "pattern": Annotated[str, Field(pattern="^a/b$")] | list[str],
    "any": int | Any,
}

UNION_VALUES = [
    "null", "true", "false", "0", "1", "1.0", "2", "1.5", "NaN", '"1"', '"1.0"', '"a"', '"abcdef"', '""', '"true"',
    '"plate-overflow"', '"a/b"', "[]", "[1]", '["1"]', '["a"]', "[1.0]", "[1.5]", '[1,"a"]', '["1","2"]', "[1,2]",
    "[null]", "{}", '{"a":1}', '{"a":"1"}', '{"a":1.5}', '{"b":1}', '{"a":1,"b":"2","c":"y"}', '{"a":1,"b":2,"c":3}',
    '{"a":1,"x":2}', '[{"a":1,"b":2}]', '{"data_url":" x ","role":"finished_print"}', '{"data_url":" ","x":1}',
    '{"data_url":1,"role":"other"}', '"\\ud800"',
]

# Types of route parameters and bodies ---------------------------------------------------------------------------------

ROUTES: dict[str, Any] = {
    "uuid": uuid.UUID,
    "uuid_optional": uuid.UUID | None,
    "dict_any": dict[str, Any],
    "dict_str": dict[str, str],
    "dict_int": dict[str, int],
    "names": Annotated[list[str], Field(min_length=1, max_length=3)],
    "int_range": Annotated[int, Field(ge=0, le=2147483647)],
    "float_range": Annotated[float, Field(ge=0.5, le=10.0, allow_inf_nan=False)],
    "text": Annotated[Optional[str], Field(max_length=3)],
    "kind": Literal["materials", "luts"],
    "model": Forbid,
    "model_optional": Optional[Forbid],
}
ROUTE_VALUES = [
    "null", "1", "1.5", "true", '""', '"a"', '"abcd"', '"5"', '"-1"', '"2147483648"', '"nan"', '"0.5"', '"materials"',
    "[]", '["a"]', '["a","b","c","d"]', "[1]", "{}", '{"a":"1"}', '{"a":null,"b":1}', '{"b":"\\ud800"}', '"\\ud800"',
]
UUID_TEXT = "12345678-1234-5678-9abc-123456789abc"
UUID_VALUES = [
    UUID_TEXT, UUID_TEXT.upper(), UUID_TEXT.replace("-", ""), "{" + UUID_TEXT + "}", "urn:uuid:" + UUID_TEXT,
    "URN:UUID:" + UUID_TEXT, "{" + UUID_TEXT, UUID_TEXT + "}", "{" + UUID_TEXT.replace("-", "") + "}",
    "urn:uuid:" + UUID_TEXT.replace("-", ""), " " + UUID_TEXT, UUID_TEXT + " ", UUID_TEXT + "\n", UUID_TEXT[:-1],
    UUID_TEXT + "0", UUID_TEXT.replace("1", "g"), UUID_TEXT.replace("9abc", "9äbc"), UUID_TEXT.replace("-", "_"),
    "1234567-81234-5678-9abc-123456789abc", "12345678-1234-5678-9abc12-3456789abc", "12345678-1234-56789abc-123456789abc",
    "12345678-1234-5678-9abc-1234-56789abc", "123456781234-5678-9abc-123456789abc", "-" * 36, "--", "-", "x", "{}", "{x}",
    "urn:uuid:", "0" * 31, "0" * 32, "0" * 33, "0" * 31 + "é", "0" * 31 + "x", "00000000-0000-0000-0000-000000000000",
    "١" * 32, "\ud800" * 32, "٣2345678-1234-5678-9abc-123456789abc", "😀" * 9, "0" * 36, "0" * 45,
    "12345678-1234-5678-9abc-12345678９abc",
]

# JSON text ------------------------------------------------------------------------------------------------------------

JSON_TEXTS: list[Any] = [
    "", " ", "{", "}", "[", "]", "[1", "[1,", "[1,]", "[,1]", "[1 2]", "{}x", "{} {}", '{"a"', '{"a":', '{"a":1', '{"a":1,',
    '{"a":1,}', '{"a" 1}', '{"a":1 "b":2}', "{a:1}", "{1:2}", "{'a':1}", "{,}", '"', '"a', '"a\\', '"\\x"', '"\\u12"',
    '"\\u12', '"\\uZZZZ"', '"\\ud800"', '"\\ud800\\n"', '"\\ud800\\u0041"', '"\\ud800x"', '"\\udc00"', '"\\ud83d\\ude00"',
    '"\\ud83d\\ud83d"', '"\\ud800\\u12"', '"\t"', '"\n"', '"\x7f"', '"\x00"', "tru", "true1", "truex", "nul", "None", "fals",
    "NaN", "nan", "Na", "Infinity", "-Infinity", "Inf", "-Inf", "-I", "+1", "-", "--1", "-a", "01", "-01", "00", "1.", "1.x",
    ".5", "1e", "1e+", "1e5", "1E-5", "1.5e+2", "1ee5", "0x1", "1_0", "0.0", "-0", "-0.0", "1e400", "-1e400", "1e-400",
    str(2**53 + 1), str(2**64), "-" + str(2**70), ["", "1", 4300, ""], ["", "1", 4301, ""], ["-", "1", 4301, ""],
    "﻿{}", " {}", "\x0b{}", "{}\x00", "\r\n\t {} \r\n", '{\n "a": 1,\n  "a": tru\n}', '[\n\n"é",\n"日本" x]',
    '{"é":"日本語",}', '["\\/\\b\\f\\n\\r\\t\\"\\\\"]', '{"b":1,"1":2,"a":3,"0":4,"b":5}', '{"__proto__":1,"constructor":{}}',
    '{"a":{"a":1,"a":2},"a":[{"x":1,"x":2}]}', ["", "[", 199, ""], ["", "[", 200, ""], ["", "[", 201, ""], ["", "[", 202, ""],
    ["", "[", 1000, ""], ["", '{"a":', 201, ""], ["", '{"a":', 202, ""], "/* */1", "//\n1", "[1,2", "[1\n,\n2\n", '{"a":1\n', '{"a":1,\n"b"\n',
    '{"a":[1,{"b":}]}', "é", "😀", "\ud800",
]

JSON_MODEL_TEXTS = [
    '{"a":1,"a":"x"}', '{"a":"x","a":1}', '{"b":"1","c":1,"c":2}', '{"c":1,"a":"x","c":2}', '{"1":1,"a":"x","0":2}',
    '{"__proto__":1}', "[]", "1", "null", '"a"', '{"a":1.0}', '{"a":1.5}', '{"a":9007199254740993}', '{"a":1e2}', "{",
    '{"z":"x","inner":{"c":1,"c":2},"a":"abc","items":[{"a":"x"},[],{"b":null}]}',
    '{"z":1,"z":"x","inner":{"a":"x"},"inner":{},"a":""}', '{"shortName":0}', '{"short_name":1}',
    '{"shortName":1,"shortName":0}', '{"x":"replace"}', '{"x":"after1:value"}', '{"x":"before1:value"}',
    '{"x":"a","x":"b"}', '{"text":" a ","names":[" b ","c"],"table":{" k ":" v "}}', '{"value":NaN}', '{"value":1e999}',
]

# Inputs of error texts ------------------------------------------------------------------------------------------------

REPR_TEXTS: list[Any] = [
    '"it\'s"', '"say \\"x\\""', '"it\'s \\"x\\""', '"\\\\"', '"\\n\\r\\t\\u0000\\u001f\\u007f\\u0080\\u00a0\\u00ad"',
    '"\\u2028\\u2029\\u200b\\ue000\\uffff"', '"é日本😀"', '"\\ud800"', '"\\udfff\\ud800"', '"\\ud83d\\ude00"', '"\\u0378"',
    '"\\u1c89"', '"\\u2ffc"', '"\\ud83e\\udedf"', '"\\udb80\\udc00"', '"\\udb40\\udc01"', "1.0", "-0.0", "1e16", "1e15", "1e-5", "1.5e300", "NaN", "-Infinity",
    "123456789012345678901234567890", "true", "null", "[]", "{}", "[[],{}]", '{"b":1,"a":[1.0,2,true,null,"x"]}',
    '{"it\'s":"\\"","__proto__":{"a":1}}', '{"b":1,"1":2,"0":3}', '{"\\ud800":"\\udfff"}',
    *[['"', "x", count, '"'] for count in (46, 47, 48, 49, 50, 51, 52, 100)],
    *[['"', "é", count, '"'] for count in (23, 24, 25, 26, 27, 60)],
    *[['"a', "é", count, '"'] for count in (23, 24, 25, 60)],
    *[['"', "日", count, '"'] for count in (15, 16, 17, 18, 40)],
    *[['"a', "日", count, '"'] for count in (15, 16, 17, 40)],
    *[['"ab', "日", count, '"'] for count in (15, 16, 17, 40)],
    *[['"', "😀", count, '"'] for count in (12, 13, 14, 30)],
    *[['"abc', "😀", count, '"'] for count in (11, 12, 13, 30)],
    ['"', "\\u0000", 30, '"'], ['"', "\\ud800", 30, '"'], ["[1", ",22", 20, "]"], ['{"a":"', "b", 60, '"}'],
    ["", "9", 49, ""], ["", "9", 50, ""], ["", "9", 51, ""], ["", "9", 4300, ""], ["-", "9", 4300, ""],
    ["[", "[", 30, "]" * 31], ["[", "[", 150, "]" * 151], ['"', "\\u00a0", 13, '"'],
]
LOC_KEYS = ["a.b", "", "a\\nb", "1", "-1", "é😀", "\\ud800", "x\\udfffy", "[key]", "__proto__", "constructor"]


def error_text(title: str, errors: list[list[Any]]) -> str:
    parts = [f"{len(errors)} validation error{'' if len(errors) == 1 else 's'} for {title}"]
    for kind, loc, message, value in errors:
        if loc:
            parts.append(".".join(f"`{item}`" if "." in str(item) else str(item) for item in loc))
        parts += [f"  {message} [type={kind}, {value}]",
                  f"    For further information visit https://errors.pydantic.dev/{LINK_VERSION}/v/{kind}"]
    return "\n".join(parts)


def error_list(error: ValidationError) -> dict[str, Any]:
    text = str(error)
    errors = []
    position = 0
    for item in error.errors():
        start = f"  {item['msg']} [type={item['type']}, "
        end = f"]\n    For further information visit https://errors.pydantic.dev/{LINK_VERSION}/v/{item['type']}"
        begin = text.index(start, position) + len(start)
        position = text.index(end, begin)
        errors.append([item["type"], list(item["loc"]), item["msg"], text[begin:position]])
    if error_text(error.title, errors) != text:
        raise RuntimeError("str(error) has another format: " + text[:2000])
    return {"title": error.title, "errors": errors}


def run(call: Any) -> dict[str, Any]:
    CALLS.clear()
    try:
        result = {"value": encode(call())}
    except ValidationError as error:
        result = error_list(error)
    except Exception as error:  # noqa: BLE001
        result = {"raises": type(error).__name__, "text": str(error)}
    return result | ({"calls": list(CALLS)} if CALLS else {})


def expand(text: Any) -> str:
    return text if isinstance(text, str) else text[0] + text[1] * text[2] + text[3]


def check(schema: Any, text: Any, mode: str) -> dict[str, Any]:
    adapter = TypeAdapter(schema)
    body = expand(text)
    if mode == "json":
        return run(lambda: adapter.validate_json(body))
    value = json.loads(body)
    if mode == "attributes":
        return run(lambda: adapter.validate_python(value, from_attributes=True))
    is_model = isinstance(schema, type) and issubclass(schema, BaseModel)
    return run(lambda: schema.model_validate(value) if is_model else adapter.validate_python(value))


SPECIAL_KEYS = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "\\ud800", "", "A", " a", "1"]
EXTRA_TEXTS = [
    "{}", '{"a":"1","b":"x"}', '{"c":1}', '{"c":{"__proto__":{"a":5}}}', '{"c":1,"c":2}', '{"a":"x","a":1}',
    '{"a":1,"a":"x"}', '{"y":1,"a":"x","x":2,"b":3}', '{"b":"c","2":1,"1":2,"x":3}', '{"__proto__":{"a":"x"}}',
    '{"__proto__":null,"constructor":{"prototype":{"a":1}},"a":2}', '{"model_config":1,"__dict__":{"a":1},"model_fields_set":[]}',
    *[f'{{"{key}":{{"a":7}}}}' for key in SPECIAL_KEYS], *[f'{{"{key}":1,"a":null}}' for key in SPECIAL_KEYS],
    "null", "[]", '"a"', "1", "1.0", "true", "[1]", '[["a",1]]',
]
MODELS: dict[str, tuple[Any, list[str]]] = {
    "Ignore": (Ignore, EXTRA_TEXTS), "Allow": (Allow, EXTRA_TEXTS), "Forbid": (Forbid, EXTRA_TEXTS),
    "Required": (Required, [
        "{}", '{"a":1,"z":2}', '{"x":1,"items":[{"a":"x","q":1},{},null],"a":"abc","inner":{"b":1,"z":1},"z":"y"}',
        '{"z":1,"inner":{},"a":"ab"}', '{"z":1,"inner":[],"a":"ab","items":{}}', '{"inner":{"a":1},"items":[[]]}',
    ]),
    "Strip": (Strip, [
        '{"text":" a "}', '{"text":"\\ufeff a\\u0085 "}', '{"text":"\\u001c a\\u001f "}', '{"text":"\\u180e\\u200b"}',
        '{"text":"\\ud800"}', '{"text":" \\ud800 "}', '{"short":"  "}', '{"short":" ab "}', '{"short":" abc "}',
        '{"short":"\\ufeff"}', '{"short":"\\u0085"}', '{"short":"\\u2003"}', '{"matched":" ab\\n"}', '{"matched":" a b "}',
        '{"matched":"\\ufeffab"}', '{"names":[" a ","\\u0085"," "]}', '{"table":{" k ":" v ","k":"w"}}',
        '{"table":{"k":"w"," k ":" v "}}', '{"choice":" a "}', '{"choice":" b"}', '{"choice":"b"}',
        '{"inner":{"b":" x "}}', '{" text":"x"}',
    ]),
    "Finite": (Finite, [
        '{"value":NaN}', '{"value":"inf"}', '{"value":1e400}', '{"items":[1,NaN,"-Infinity"]}',
        '{"table":{"a":NaN,"b":1}}', '{"mixed":NaN}', '{"mixed":1.5}', '{"mixed":"inf"}',
    ]),
    "NotFinite": (NotFinite, ['{"inner":{"value":NaN},"value":NaN}', '{"inner":{},"value":NaN}']),
    "Fields": (Fields, [
        "{}", '{"x":"a"}', '{"x":1}', '{"x":"longer than allowed"}', '{"x":null,"y":null}', '{"y":"1"}', '{"y":"z","other":-1}',
        '{"other":"x","x":"after2:value","y":"y_before:value"}', '{"x":"after1:text","y":"y_before:none"}',
        *[f'{{"x":"{name}:{action}"}}' for name in ("before1", "before2", "after1", "after2")
          for action in ("value", "type", "change", "text", "none", "nested")],
        *[f'{{"x":"after1:{action}"}}' for action in ("empty", "noargs", "lines", "key", "unicode", "decode", "json")],
        '{"x":"before1:runtime","other":"x"}', '{"other":-1,"x":"after2:key"}',
    ]),
    "Whole": (Whole, [
        "{}", '{"x":"a"}', '{"x":"replace"}', '{"x":"a","n":"z"}', '{"x":"a","q":1}', "null", "[]", '"before1:value"', '"a"',
        *[f'{{"x":"{name}:{action}","n":1}}' for name in ("before1", "after1", "after2")
          for action in ("value", "type", "nested", "change")],
    ]),
    "Holder": (Holder, [
        '{"whole":{"x":"a"},"items":[{"x":"b"},{"x":"after1:value"},{"n":"z"}]}', '{"whole":"a"}', "{}",
        '{"whole":{"x":"before1:nested"}}', '{"whole":{"x":"after2:type"},"items":[{"x":"c"}]}',
    ]),
    "AnnotatedOrder": (AnnotatedOrder, [
        "{}", '{"x":"1"}', '{"x":"z"}', '{"items":["1","x",2]}', '{"items":[1,2]}', '{"optional":null}', '{"optional":"3"}',
    ]),
    "Defaults": (Defaults, ["{}", '{"required":1}', '{"required":"x"}', '{"a":"x","required":1}', '{"required":1,"b":[1],"d":1}',
                            '{"required":1,"c":{"z":1},"e":null}', "[]"]),
    "Alias": (Alias, ['{"shortName":1}', '{"short_name":1}', '{"shortName":0,"short_name":1}', '{"shortName":1,"zh-CN":"x"}',
                      '{"shortName":"x","zh-CN":1,"optional":"y"}', "{}"]),
    "AliasIgnore": (AliasIgnore, ['{"shortName":"1"}', '{"short_name":1}', '{"shortName":"x"}']),
}

REPR_MODEL = StrictBool


def instance_cases() -> dict[str, Any]:
    """Models as inputs of other models. Pydantic keeps the same object and does not check its fields again."""
    class Child(Small):
        extra: int = 1

    class Parent(BaseModel):
        child: Small
        items: list[Small] = Field(default_factory=list)
        optional: Small | None = None

    class ParentAfter(BaseModel):
        whole: Whole

    class Strict(BaseModel):
        flag: StrictBool
        child: Small = Field(default_factory=Small)

    def same_object() -> Any:
        child = Small(a=1)
        parent = Parent(child=child, items=[child], optional=child)
        return [parent.child is child, parent.items[0] is child, parent.optional is child, parent]

    def unset_fields() -> Any:
        parent = Parent(child=Small(), items=[Small(a=2)])
        return [parent.model_dump(exclude_unset=True), parent]

    def changed_child() -> Any:
        child = Small(a=1)
        child.a = "not checked"
        return Parent(child=child)

    def subclass() -> Any:
        child = Child(a=1)
        parent = Parent(child=child)
        return [parent.child is child, sorted(dict(parent.child))]

    def parse_instance() -> Any:
        child = Small(a=1)
        return Small.model_validate(child) is child

    def validators_again() -> Any:
        whole = Whole(x="a", n=1)
        CALLS.append(["created", None])
        ParentAfter(whole=whole)
        CALLS.append(["parent", None])
        return Whole.model_validate(whole) is whole

    def error_again() -> Any:
        whole = Whole(x="a", n=1)
        whole.x = "after1:value"
        return ParentAfter(whole=whole)

    def wrong_class() -> Any:
        return Parent(child=Forbid(a=1))

    def wrong_classes() -> Any:
        return Parent(child=Child(a=1), items=[Forbid(a=1, b="x"), Small(a=3)], optional=Large())

    def repr_of_model() -> Any:
        return Strict(flag=Forbid(a=1, b="it's"))

    def repr_of_input() -> Any:
        return Strict.model_validate({"flag": {"model": Small(a=2)}, "child": [Small()]})

    def union_instances() -> Any:
        adapter = TypeAdapter(Small | Large)
        large, small = Large(a=1), Small()
        return [adapter.validate_python(large) is large, adapter.validate_python(small) is small]

    functions = [same_object, unset_fields, changed_child, subclass, parse_instance, validators_again, error_again,
                 wrong_class, wrong_classes, repr_of_model, repr_of_input, union_instances]
    return {function.__name__: run(function) for function in functions}


def loc_cases() -> list[dict[str, Any]]:
    schema = dict[str, int]
    texts = [f'{{"{key}":"x"}}' for key in LOC_KEYS] + [f'{{"a":1,"{key}":null,"z":[]}}' for key in LOC_KEYS[:4]]
    return [{"in": text, "python": check(schema, text, "python")} for text in texts]


def main() -> None:
    deterministic()
    data: dict[str, Any] = {"generator": Path(__file__).name, "pydantic": pydantic.VERSION}
    data["models"] = [
        {"model": name, "in": text, "python": check(model, text, "python"), "attributes": check(model, text, "attributes")}
        for name, (model, texts) in MODELS.items() for text in texts]
    data["unions"] = [{"schema": name, "in": text, "python": check(schema, text, "python")}
                      for name, schema in UNIONS.items() for text in UNION_VALUES]
    data["routes"] = [
        {"schema": name, "in": text, "attributes": check(schema, text, "attributes")}
        for name, schema in ROUTES.items()
        for text in ([json.dumps(item) for item in UUID_VALUES] if name == "uuid" else []) + ROUTE_VALUES]
    data["jsonAny"] = [{"in": text, "json": check(Any, text, "json")} for text in JSON_TEXTS]
    data["jsonModels"] = [
        {"model": name, "in": text, "json": check(MODELS[name][0], text, "json")}
        for name in ("Ignore", "Allow", "Forbid", "Required", "Alias", "Whole", "Strip", "Finite")
        for text in JSON_MODEL_TEXTS]
    data["jsonRoutes"] = [{"schema": "dict_str", "in": text, "json": check(dict[str, str], text, "json")}
                          for text in ['{"a":1,"a":"x"}', '{"a":"x","a":"y","b":"z"}', "[]", "{", '{"1":"x","0":"y"}']]
    data["repr"] = [{"in": text, "python": check(REPR_MODEL, text, "python")} for text in REPR_TEXTS
                    if text not in ("true",)]
    data["locations"] = loc_cases()
    data["instances"] = instance_cases()

    lines = []
    for key, value in data.items():
        if isinstance(value, list):
            items = ",\n".join(json.dumps(item, separators=(",", ":"), allow_nan=False) for item in value)
            lines.append(f"{json.dumps(key)}:[\n{items}\n]")
        else:
            lines.append(f"{json.dumps(key)}:{json.dumps(value, separators=(',', ':'), allow_nan=False)}")
    text = "{" + ",\n".join(lines) + "}\n"
    (FIXTURES / "engine" / "schema_behavior.json").write_text(text, encoding="utf-8")
    print({key: len(value) for key, value in data.items()}, len(text), "bytes")


main()
