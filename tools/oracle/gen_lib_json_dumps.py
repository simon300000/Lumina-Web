# SPDX-License-Identifier: AGPL-3.0-only
"""Generate reference results for ``pyJsonDumps`` in ``web/src/lib/python_json.ts``.

Run with ``tools/oracle/run.sh python tools/oracle/gen_lib_json_dumps.py``. All inputs are made here. Only
``json.dumps`` is inside ``try``.
"""

from __future__ import annotations

import json
import platform
from typing import Any

from oracle_common import FIXTURES, deterministic, save_json

NAN, INFINITY = float("nan"), float("inf")

VALUES: dict[str, Any] = {
    "null": None, "true": True, "text": "x", "integer": 1, "float": 1.0,
    "empty array": [], "empty object": {}, "empty text": "",
    "array": [1, 2, 3], "object": {"a": 1, "b": 2}, "one item": [1], "one key": {"a": 1},
    "empty containers inside": [[], {}, [[]], [{}], {"a": [], "b": {}}],
    "nested": {"a": [1, [2, [3, {"b": [4, {"c": {}}]}]], {"d": None}], "e": {"f": {"g": [True, False, None]}}},
    "keys like integers": {"2": "two", "1": "one", "10": "ten", "01": "zero one", "-1": "minus", "": "empty", "a": "a"},
    "nested keys like integers": [{"2": {"1": 0, "0": 1}}, {"b": {"10": [], "9": {}}}],
    "prototype keys": {"__proto__": 1, "constructor": {"toString": []}},
    "keys to sort": {"b": 1, "a": {"z": 1, "y": 2}, "￿": 3, "\U0001f600": 4, "B": 5, "": 6, "é": 7},
    "floats": [
        0.0, -0.0, 1.0, -1.5, 1e16, 1e15, 123456789012345680.0, 1e-5, 0.0001, 0.1, 1e100, 5e-324,
        1.7976931348623157e308,
    ],
    "special floats": [NAN, INFINITY, -INFINITY, {"a": NAN}],
    "integers": [0, -1, 2**53 - 1, 2**53, 2**53 + 1, -(2**63), 2**64, 10**40, -(10**40)],
    "text escapes": ["\"\\/\b\f\n\r\t", "".join(map(chr, range(32))), "\x7f\x80\x9f", "  ", "<a>&"],
    "not ASCII": {"中文": "测试", "é": "é", "😀": ["\U0010ffff", "￿", "﻿"]},
    "lone surrogates": {"\ud800": "\udfff", "a\udc00b": ["\udc00\ud800", "x\ud83d"]},
    "text with separators": [", : ,\n", {", ": ": "}],
}

OPTIONS: list[dict[str, Any]] = [
    {},
    *({"indent": indent} for indent in (None, 0, 1, 2, 4, 8, -1, -4)),
    *({"indent": indent, "ensure_ascii": False} for indent in (None, 0, 2, 4)),
    *({"indent": indent, "sort_keys": True, "ensure_ascii": False} for indent in (None, 2)),
    *(
        {"indent": indent, "separators": separators}
        for indent in (None, 0, 2)
        for separators in ([",", ":"], [", ", ": "], [" ;\n", " = "], ["", ""])
    ),
    *({"indent": indent, "allow_nan": False} for indent in (None, 4)),
]


def text(value: str) -> Any:
    """Lone surrogates cannot be saved as UTF-8."""
    if any(0xD800 <= ord(char) <= 0xDFFF for char in value):
        data = value.encode("utf-16-le", "surrogatepass")
        return {"utf16": [int.from_bytes(data[at:at + 2], "little") for at in range(0, len(data), 2)]}
    return value


def typed(value: Any) -> Any:
    """Keep the type of numbers and the order of keys."""
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, str):
        return text(value)
    if isinstance(value, int):
        return {"int": str(value)}
    if isinstance(value, float):
        return {"float": value.hex()}
    if isinstance(value, list):
        return {"array": [typed(item) for item in value]}
    return {"object": [[text(key), typed(item)] for key, item in value.items()]}


def main() -> None:
    deterministic()
    cases = []
    for name, value in VALUES.items():
        for options in OPTIONS:
            arguments = {key: tuple(item) if key == "separators" else item for key, item in options.items()}
            result: dict[str, Any]
            try:
                output = json.dumps(value, **arguments)
            except ValueError as exc:
                result = {"error": type(exc).__name__, "message": str(exc)}
            else:
                result = {"output": text(output)}
            cases.append({"name": name, "options": options, **result})
    save_json(FIXTURES / "lib" / "python_json_dumps.json", {
        "python": platform.python_version(),
        "values": {name: typed(value) for name, value in VALUES.items()},
        "cases": cases,
    })
    print(json.dumps({
        "values": len(VALUES),
        "options": len(OPTIONS),
        "cases": len(cases),
        "errors": sum("error" in case for case in cases),
        "messages": sorted({case["message"] for case in cases if "error" in case}),
    }))


if __name__ == "__main__":
    main()
