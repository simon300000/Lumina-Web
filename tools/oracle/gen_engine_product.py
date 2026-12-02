# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results (Pydantic) for every kind of field in upstream's models and routes.

    tools/oracle/run.sh python tools/oracle/gen_engine_product.py

Why: Web results of the Workshop package checks were different from Pydantic. These rules and cases were written
after those failures were known, but before ``web/src/engine/schema.ts`` was changed.

How the fields are found:
- All models below ``api`` and ``core`` are read (366). ``models`` in the result maps each field to one of ``fields``.
- Equal field types are tested once. Field validators and defaults are removed, and a model inside a field
  becomes ``Nested``. ``gen_engine_behavior.py`` tests validators, defaults, models and route types.
- A setting of the model is kept if it can change the field: ``strip`` for text, and ``finite`` for floats.
- ``excluded`` lists the fields that are not tested here, with the reason.

Comparison rules (level E, no tolerance, no skipped or expected failures):
- Each input is JSON text for the field ``v`` of a model ``M``. Python reads it with ``json.loads``, the Web code
  with ``pyJsonLoads``. ``[prefix, unit, count, suffix]`` is a long text.
- Mode ``python`` is ``model_validate``, mode ``json`` is ``model_validate_json``. ``json`` is only saved if the
  result is different from ``python``.
- JavaScript objects always put names such as "0" first, in number order. The Web test therefore reads an object with
  such a name as a ``Map`` (``objectPairsHook``), so that errors can have the order of Python. Results of the Web code
  are normal objects, so only in values, these names are compared in the order of JavaScript.
- The same inputs must be accepted. Values must be equal, with the same order in objects. For long inputs, only the
  length is compared. JavaScript has one number type, so 1 and 1.0 are equal. An ``int`` field returns a JavaScript
  number, so an integer above 2**53 is compared after it was rounded to a float. ``Any`` must keep it exactly.
- Errors must have the same type, location and message, in the same order. The fourth part is the input in
  ``str(error)``. This script checks that ``str(error)`` is exactly ``error_text(title, errors)``, and the Web text
  must be equal to it, including the input, its type and the link. If there are more than 8 errors, only their number,
  the first 4 and the last 4 are saved and compared.
- Other Python errors must have the same class and text. They must not become validation errors.
"""
from __future__ import annotations

import contextlib
import importlib
import io
import json
import pkgutil
from pathlib import Path
from typing import Annotated, Any

from oracle_common import FIXTURES, deterministic

import pydantic
from pydantic import BaseModel, ConfigDict, ValidationError, create_model


LINK_VERSION = ".".join(pydantic.VERSION.split(".")[:2])


class Nested(BaseModel):
    a: int
    b: str = "x"


def subclasses(cls: type) -> list[type]:
    return [item for child in cls.__subclasses__() for item in (child, *subclasses(child))]


def upstream_models() -> list[type[BaseModel]]:
    with contextlib.redirect_stdout(io.StringIO()):
        for name in ("api", "core.workshop"):
            for item in pkgutil.walk_packages(importlib.import_module(name).__path__, name + "."):
                try:
                    importlib.import_module(item.name)
                except ModuleNotFoundError as error:
                    if error.name != "sqlalchemy":  # only used by the PostgreSQL backends
                        raise
    unique = {f"{m.__module__}.{m.__qualname__}": m for m in subclasses(BaseModel)
              if m.__module__.split(".")[0] in ("api", "core")}
    return [unique[name] for name in sorted(unique)]


class Excluded(Exception):
    pass


LIMITS = {"ge": "ge", "gt": "gt", "le": "le", "lt": "lt", "min_length": "min", "max_length": "max",
          "pattern": "pattern", "strict": "strict"}


def describe(schema: dict[str, Any], definitions: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return a description for the web test and the core schema that is tested."""
    kind = schema["type"]
    inner = lambda item: describe(item, definitions)  # noqa: E731
    if kind in ("function-after", "function-before", "default"):
        return inner(schema["schema"])
    if kind == "definitions":
        return describe(schema["schema"], definitions | {item["ref"]: item for item in schema["definitions"]})
    if kind == "definition-ref":
        return inner(definitions[schema["schema_ref"]])
    if kind == "model":
        return {"t": "model"}, Nested.__pydantic_core_schema__
    if kind == "datetime":
        raise Excluded("datetime is only used by Workshop, which has its own port and references")
    if kind in ("dataclass", "lax-or-strict", "is-instance", "json-or-python"):
        raise Excluded("created by upstream code only, never from a request or a file")
    known = {"type", "metadata", "serialization", "ref", "schema", "choices", "items_schema", "keys_schema",
             "values_schema", "expected", "members", "cls", "sub_type", "missing", "variadic_item_index",
             "allow_inf_nan", *LIMITS}
    if set(schema) - known:
        raise RuntimeError(f"unknown settings {set(schema) - known} of {kind}")
    core = {key: value for key, value in schema.items() if key not in ("metadata", "serialization", "ref")}
    result: dict[str, Any] = {"t": kind} | {short: schema[name] for name, short in LIMITS.items() if name in schema}
    if schema.get("allow_inf_nan") is False:
        result["finite"] = True
    if kind == "literal":
        result["values"] = schema["expected"]
    elif kind == "enum":
        result["values"] = [item.value for item in schema["members"]]
    elif kind == "nullable":
        result["item"], core["schema"] = inner(schema["schema"])
    elif kind in ("list", "set"):
        result["item"], core["items_schema"] = inner(schema.get("items_schema", {"type": "any"}))
    elif kind == "tuple":
        items = [inner(item) for item in schema["items_schema"]]
        core["items_schema"] = [item[1] for item in items]
        if "variadic_item_index" in schema:
            result |= {"t": "tupleOf", "item": items[0][0]}
            if len(items) != 1:
                raise RuntimeError("unknown kind of tuple")
        else:
            result["items"] = [item[0] for item in items]
    elif kind == "dict":
        result["key"], core["keys_schema"] = inner(schema.get("keys_schema", {"type": "any"}))
        result["item"], core["values_schema"] = inner(schema.get("values_schema", {"type": "any"}))
    elif kind == "union":
        choices = [inner(item) for item in schema["choices"]]
        result["choices"], core["choices"] = [item[0] for item in choices], [item[1] for item in choices]
    elif kind not in ("any", "bool", "int", "float", "str"):
        raise RuntimeError(f"unknown type {kind}")
    return result, core


def contains(description: Any, kind: str) -> bool:
    if isinstance(description, dict):
        return description.get("t") == kind or any(contains(item, kind) for item in description.values())
    return isinstance(description, list) and any(contains(item, kind) for item in description)


COMMON = ["null", "true", "0", "1", "1.0", "1.5", '""', '"1"', '"a"', "[]", '["a"]', "{}", '{"a":1}', '"\\ud800"']

BIG = 10**400
EXTRA: dict[str, list[Any]] = {
    "int": [
        "-1", "-0.0", "2.0", "-1.5", "NaN", "Infinity", "-Infinity", "1e15", "9007199254740991", "9007199254740992.0",
        "9007199254740993", "9223372036854775807", "9223372036854775808", "-9223372036854775808",
        "-9223372036854775809", "9223372036854774784.0", "9223372036854775808.0", "-9223372036854775808.0", "1e30",
        str(BIG), str(-BIG), '"1.0"', '"1.5"', '"1."', '".0"', '"1.0_0"', '"-0"', '"+1"', '"+-1"', '"- 1"', '"01"',
        '"00"', '"0_1"', '"_1"', '"1_"', '"1__0"', '"1_000"', '"1e2"', '"0x10"', '" 1 "', '"\\t1\\n"', '"\\u00a01"',
        '"\\u00851"', '"\\u001c1"', '"\\ufeff1"', '"\\u200b1"', '"\\u30001"', '"\\u0661"', '"\\uff11"', '"1\\u0000"',
        '"9007199254740993"', '"9223372036854775808"', '"-9223372036854775809"', '"9007199254740993.0"',
        '"1.00000000000000000000"', '"True"', ['"', "1", 4300, '"'], ['"', "1", 4301, '"'], ['"', "0", 4301, '"'],
        ['"1.', "0", 4300, '"'], ['" ', " ", 4400, '1"'], '"\\ud8001"', '"1\\ud800"',
    ],
    "float": [
        "-1", "-0.0", "NaN", "Infinity", "-Infinity", "1e308", "1e400", "5e-324", "0.1", "9007199254740993",
        "9223372036854775808", str(BIG), str(-BIG), '"1.0"', '"1."', '".5"', '"."', '"+.5"', '"-0"', '"1e5"', '"1E+5"',
        '"1e"', '"e5"', '"1.e5"', '"1_0.5_0"', '"1_.5"', '"1._5"', '"1__0"', '"_1"', '"1e1_0"', '"1e400"', '"1e-400"',
        '"0x10"', '"inf"', '"+inf"', '"-inf"', '"INF"', '"Infinity"', '"-INFINITY"', '"infin"', '"nan"', '"-nan"',
        '"+NaN"', '" 1.5 "', '"\\u00a01"', '"\\u00851"', '"\\u001c1"', '"\\ufeff1"', '"\\u30001"', '"\\u0661"',
        '"1\\u0000"', '"1,5"', '"True"', '"1\\ud800"', '"123456789012345678901234567890"', ['"', "1", 400, '"'],
        ['"0.', "1", 400, '"'],
    ],
    "bool": [
        "false", "2", "-1", "-0.0", "0.0", "2.0", "NaN", "Infinity", "9223372036854775807", "9223372036854775808",
        "-9223372036854775809", str(BIG), "1e30", '"0"', '"2"', '"1.0"', '"01"', '"true"', '"TRUE"', '"tRuE"', '"false"',
        '"t"', '"F"', '"yes"', '"No"', '"y"', '"N"', '"on"', '"OFF"', '" true"', '"true "', '"tru"', '"ye\\u017f"',
        '"o\\ufb00"', '"none"', '"true\\ud800"',
    ],
    "str": [
        "false", "NaN", "-0.0", str(2**70), '" "', '" a "', '"\\ufeffa\\ufeff"', '"\\u0085a\\u0085"',
        '"\\u001ca\\u001c"', '"\\u00a0a\\u3000"', '"\\u200ba"', '"\\u180ea"', '"\\ud83d\\ude00"', '"a\\ude00"',
        '"\\ude00\\ud83d"', '"e\\u0301"', '"\\u0000"', '"a\\n"', '{"__proto__":1}',
    ],
    "any": [
        "NaN", "-0.0", "1e30", str(2**70), '{"b":1,"a":2}', '{"__proto__":{"x":1},"constructor":1}',
        '{"a":1,"a":2,"b":3}', '[{"a":[null,"\\ud800"]}]',
    ],
    "list": [
        "[null]", '["a","b"]', "[1,2]", "[1,1.0,true]", "[[]]", "[{}]", '[{"a":1}]', '[{"a":1},{"a":"x"},{}]',
        '["",null,"",null]', "[null,null,null]", '["\\ud800"]', '{"0":"a","length":1}', '"ab"',
    ],
    "tuple": [
        "[1]", "[1,2]", "[1,2,3]", "[1,2,3,4]", "[1,2,3,4,5]", "[null]", "[null,null]", '["1","2"]', '["x",1.5,3]',
        "[1.0,2.0]", "[1.0,2.0,3.0]", "[[0,0,0],[1,0,0],[0,1,0]]", "[[0,0,0],[1,0],[0,1,0,0]]", '{"0":1,"1":2}',
    ],
    "set": [
        '["a","a"]', '["b","a"]', '["a","b","a","c"]', "[1]", '["a",null,"a",1]', '["\\ud800"]', '{"a":"a"}', '"ab"',
    ],
    "dict": [
        '{"a":null}', '{"a":"b"}', '{"b":"1","a":"2"}', '{"b":1.5}', '{"":""}', '{"a":1,"a":"x"}', '{"a":"x","a":1}',
        '{"a":[]}', '{"a":["b",1]}', '{"__proto__":"1"}', '{"__proto__":{"a":1}}', '{"constructor":"1"}',
        '{"toString":1,"hasOwnProperty":2,"valueOf":null}', '{"\\ud800":"1"}', '{"a":"\\ud800"}', '{"CN":"1"}',
        '{"CN":1,"INTL":2,"XX":3}', '{"CN":"","INTL":"a"}', "[[\"a\",1]]",
        ['{"', "a", 64, '":["https://example.com"]}'], ['{"', "a", 63, '":["x"]}'], ['{"', "a", 60, '":null,"":1}'],
    ],
    "model": [
        '{"a":"1","b":"y"}', '{"b":null}', '{"a":null,"c":1}', '{"A":1}', '{"__proto__":{"a":1}}', '{"a":1,"a":"x"}',
        '{"\\ud800":1}', '{"a":1,"b":"\\ud800"}',
    ],
}

PATTERN_TEXTS = {
    r"^[0-9a-f]{64}$": [["", "a", 64, ""], ["", "0", 63, ""], ["", "f", 65, ""], ["", "A", 64, ""], ["", "a", 64, "\\n"]],
    r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$": ["a.b", "a..b", "a-", "a_b-c.d", "A.b", "a\\n", "\\u017f1"],
    r"^[a-z0-9.:][a-z0-9.:-]{0,252}$": ["a:b.c-d", "-a", "::", "A", "a\\n", ["", "a", 253, ""], ["", "a", 254, ""]],
    r"^#[0-9A-Fa-f]{6}$": ["#12abEF", "12abEF", "#12abE", "#12abEFF", "#12abEG", "#12abEF\\n", " #12abEF"],
    r"^#?[0-9a-fA-F]{6}$": ["#12abEF", "12abEF", "##12abE", "12abEFF", "12abEF\\n"],
    r"^[a-f0-9]{32}$": [["", "a", 32, ""], ["", "a", 31, ""], ["", "a", 33, ""], ["", "F", 32, ""], ["", "0", 32, "\\n"]],
    r"^[a-f0-9]{64}$": [["", "a", 64, ""], ["", "a", 63, ""], ["", "F", 64, ""], ["", "0", 64, "\\n"]],
    r"^(sha256:)?[a-f0-9]{64}$": [["", "a", 64, ""], ["sha256:", "a", 64, ""], ["SHA256:", "a", 64, ""],
                                  ["sha256:sha256:", "a", 64, ""], ["sha256:", "a", 64, "\\n"]],
    r"^[a-z0-9][a-z0-9._-]{0,63}$": ["a._-", ".a", "A", "a\\n", ["", "a", 64, ""], ["", "a", 65, ""]],
    r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$": ["a b", " a", "a/b", "a\\n", "a\\u00a0b", ["", "a", 128, ""],
                                             ["", "a", 129, ""]],
    r"^[0-9a-f]{32}$": [["", "a", 32, ""], ["", "a", 31, ""], ["", "F", 32, ""], ["", "0", 32, "\\n"]],
    r"^backend-code$": ["backend-code", "backend-code\\n", "Backend-code", "xbackend-code"],
    r"^\d{4}-\d{2}-\d{2}$": ["2026-12-02", "2026-12-2", "2026-12-02\\n", "9999-99-99",
                             "\\u0662\\u0660\\u0662\\u0666-12-02", "\\uff12\\uff10\\uff12\\uff16-12-02",
                             "2026-12-\\ud835\\udfce\\ud835\\udfcf", "\\u00b22026-12-02", "\\u00b2026-12-02"],
}


def quoted(text: Any) -> Any:
    """Put quotation marks around a text or a long text."""
    return f'"{text}"' if isinstance(text, str) else ['"' + text[0], *text[1:3], text[3] + '"']


def number_texts(description: dict[str, Any]) -> list[str]:
    result = []
    for name in ("ge", "gt", "le", "lt"):
        if name in description:
            limit = description[name]
            if description["t"] == "int":
                result += [str(limit - 1), str(limit), f"{limit}.0", str(limit + 1), f'"{limit - 1}"', f'"{limit + 1}"']
            else:
                import math
                for value in (math.nextafter(limit, -math.inf), float(limit), math.nextafter(limit, math.inf)):
                    result += [repr(value), f'"{value!r}"']
    if result:
        result += ["-1", "-0.0", "NaN", "Infinity", "-Infinity", "9007199254740993", str(BIG), str(-BIG), '"nan"',
                   '"-inf"', '"x"']
    return result


def texts(description: dict[str, Any], config: dict[str, Any]) -> list[Any]:
    """The inputs of one field. Plain types get all special inputs; limits get the values around them."""
    kind = {"tupleOf": "list"}.get(description["t"], description["t"])
    settings = set(description) - {"t", "item", "items", "key", "choices", "values"}
    result = list(COMMON)
    if not settings - {"strict", "finite"}:
        result += EXTRA.get(kind, [])
    if kind in ("int", "float"):
        result += number_texts(description)
    if kind in ("str", "list") and ("min" in description or "max" in description):
        for limit in {description.get("min", 0), description.get("max", 0)} - {0}:
            for count in (limit - 1, limit, limit + 1):
                if kind == "str":
                    result += [['"', "x", count, '"'], ['"', "\\ud83d\\ude00", count, '"']]
                elif count > 0:
                    result += [["[null", ",null", count - 1, "]"]]
                    item = description["item"]["t"]
                    text = {"str": '"x"', "int": "1", "float": "1.5", "model": '{"a":1}'}.get(item)
                    if text:
                        result += [["[" + text, "," + text, count - 1, "]"], ["[" + text, ",null", count - 1, "]"]]
        result += ['" "', '" \\u0085a\\ufeff"', '"\\ud800\\ud800"', '"' + "\\u001c" * 3 + '"']
    if kind == "list" and "item" in description and settings:
        result += EXTRA["list"]
    if kind == "dict" and settings:
        result += EXTRA["dict"]
        unit = ',"x":["https://example.com"]'
        result += [['{"a":["b"]', unit, 2, "}"]]
        if "max" in description:
            entries = ",".join(f'"{index:064x}":["a"]' for index in range(description["max"] + 1))
            if description["max"] < 10:
                result += ["{" + entries + "}"]
    if "pattern" in description:
        result += [quoted(text) for text in PATTERN_TEXTS[description["pattern"]]]
    if kind in ("literal", "enum"):
        for value in (description["values"][0], description["values"][-1]):
            if isinstance(value, str):
                encoded = json.dumps(value)[1:-1]
                result += [f'"{encoded}"', f'"{encoded} "', f'"{encoded.swapcase()}"', f'["{encoded}"]']
            else:
                number = int(value)
                result += ["true", "false", str(number), f"{number}.0", f"{number}.5", f'"{number}"', f'"{value}"',
                           str(number + 2**64), str(-(2**70)), "NaN"]
        result += ['"__proto__"', '"constructor"', '""']
    if kind == "union":
        for choice in description["choices"]:
            result += texts(choice, config)
    if kind == "nullable":
        result = texts(description["item"], config)
    return list({json.dumps(item): item for item in result}.values())


def expand(text: Any) -> str:
    return text if isinstance(text, str) else text[0] + text[1] * text[2] + text[3]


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
    return value.value if hasattr(value, "value") else value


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
    return {"count": len(errors), "errors": errors[:4] + errors[-4:]} if len(errors) > 8 else {"errors": errors}


def run(call: Any, is_long: bool) -> dict[str, Any]:
    try:
        value = call().v
    except ValidationError as error:
        return error_list(error)
    except Exception as error:  # noqa: BLE001
        return {"raises": type(error).__name__, "text": str(error)}
    return {"length": len(value)} if is_long and hasattr(value, "__len__") else {"value": encode(value)}


class Raw:
    def __init__(self, schema: dict[str, Any]) -> None:
        self.schema = schema

    def __get_pydantic_core_schema__(self, source: Any, handler: Any) -> Any:
        return self.schema


CONFIG = {"strip": {"str_strip_whitespace": True}, "finite": {"allow_inf_nan": False}}


def main() -> None:
    deterministic()
    models = upstream_models()
    fields: dict[str, dict[str, Any]] = {}
    users: dict[str, list[Any]] = {}
    excluded: dict[str, list[str]] = {}
    for model in models:
        name = f"{model.__module__}.{model.__qualname__}"
        users[name] = []
        schema, definitions = model.__pydantic_core_schema__, {}
        while schema["type"] != "model-fields":
            if schema["type"] == "definitions":
                definitions |= {item["ref"]: item for item in schema["definitions"]}
            if schema["type"] == "definition-ref":
                schema = definitions[schema["schema_ref"]]
            else:
                schema = schema["schema"]
        for field, item in schema["fields"].items():
            try:
                description, core = describe(item["schema"], definitions)
            except Excluded as reason:
                excluded.setdefault(str(reason), []).append(f"{name}.{field}")
                continue
            config = {}
            if model.model_config.get("str_strip_whitespace") and contains(description, "str"):
                config["strip"] = True
            if model.model_config.get("allow_inf_nan") is False and contains(description, "float"):
                config["finite"] = True
            key = json.dumps([description, config])
            if key not in fields:
                fields[key] = {"index": len(fields), "used": f"{name}.{field}", "type": description,
                               "config": config, "core": core}
            users[name].append(fields[key]["index"])

    for item in fields.values():
        settings = {name: value for key in item["config"] for name, value in CONFIG[key].items()}
        web_model = create_model("M", __config__=ConfigDict(**settings), v=(Annotated[Any, Raw(item.pop("core"))], ...))
        del item["index"]
        cases = item["cases"] = []
        for text in texts(item["type"], item["config"]):
            body = '{"v":' + expand(text) + "}"
            is_long = not isinstance(text, str)
            python = run(lambda: web_model.model_validate(json.loads(body)), is_long)
            case = {"in": text, "python": python}
            from_json = run(lambda: web_model.model_validate_json(body), is_long)
            if json.dumps(from_json) != json.dumps(python):
                case["json"] = from_json
            cases.append(case)

    head = {"generator": Path(__file__).name, "pydantic": pydantic.VERSION, "models": users, "excluded": excluded}
    lines = ",\n".join(json.dumps(item, separators=(",", ":"), allow_nan=False) for item in fields.values())
    text = json.dumps(head, separators=(",", ":"))[:-1] + ',"fields":[\n' + lines + "\n]}\n"
    (FIXTURES / "engine" / "schema_product.json").write_text(text, encoding="utf-8")
    print(len(models), "models,", sum(map(len, users.values())), "model fields,", len(fields), "field types,",
          sum(len(item["cases"]) for item in fields.values()), "cases,", len(text), "bytes")
    print(json.dumps(excluded, indent=1))


main()
