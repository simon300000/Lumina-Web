# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results (FastAPI) for reading JSON request bodies.

    tools/oracle/run.sh python tools/oracle/gen_engine_json_body.py

Why: the Web router read bodies with ``JSON.parse``, which rejects NaN and Infinity and loses large integers, while
FastAPI uses ``json.loads``. Written before ``web/src/engine/router.ts`` was changed. The same routes are defined in
``web/test/engine_json_body.test.ts``.

Comparison rules: the status must be equal. For 200, the response body must be equal. For 422, the error types and
locations must be equal. For 400, the detail text must be equal. Each body is JSON text sent with the content type
``application/json``; ``[prefix, unit, count, suffix]`` is a long text.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import fastapi
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from pydantic import BaseModel

from oracle_common import FIXTURES


class Numbers(BaseModel):
    whole: int = 0
    ratio: float = 0
    flag: bool = False
    text: str = ""
    extra: Any = None


def describe(value: Any) -> Any:
    """Types and values of the body, without non-finite numbers (they are not JSON)."""
    if isinstance(value, float):
        return {"float": repr(value)}
    if isinstance(value, str):
        return {"str": ascii(value)}
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, int):
        return {"int": str(value)}
    if isinstance(value, list):
        return [describe(item) for item in value]
    return {"dict": [[key, describe(item)] for key, item in value.items()]}


app = FastAPI()


@app.exception_handler(RequestValidationError)
async def _validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
    return JSONResponse(status_code=422, content={"detail": [
        {"type": item["type"], "loc": list(item["loc"])} for item in exc.errors()]})


@app.post("/numbers")
def numbers_route(body: Numbers) -> Any:
    return {"whole": str(body.whole), "ratio": repr(body.ratio), "flag": body.flag, "text": ascii(body.text),
            "extra": describe(body.extra)}


@app.post("/any")
def any_route(body: dict[str, Any]) -> Any:
    return describe(body)


BODIES: list[Any] = [
    '{"ratio": NaN}', '{"ratio": Infinity}', '{"ratio": -Infinity}', '{"whole": 9007199254740993}',
    '{"whole": 99999999999999999999}', '{"whole": 1.0}', '{"whole": 1.5}', '{"ratio": 1e400}', '{"flag": 1.0}',
    '{"text": "\\ud800"}', '{"text": "a\\udfff"}', '{"extra": [1, 1.0, 9007199254740993, NaN, -0.0]}',
    '{"extra": {"b": 1, "1": 2, "__proto__": {"x": 1}}}', '{"whole": 1, "whole": "2"}', "﻿{}", "{", '{"a": tru}',
    '{"é": "日本"', "[1, 2", "nan", '{"whole": 01}', ["", "[", 10000, ""], ["{\"whole\": ", "1", 4301, "}"],
    '{"whole": 1} x', " {} ", "null", "[]",
]


def main() -> None:
    client = TestClient(app)
    cases = []
    for route in ("/numbers", "/any"):
        for body in BODIES:
            text = body if isinstance(body, str) else body[0] + body[1] * body[2] + body[3]
            response = client.post(route, content=text.encode("utf-8", "surrogatepass"),
                                   headers={"content-type": "application/json"})
            cases.append({"route": route, "body": body, "status": response.status_code, "response": response.json()})
    data = {"generator": Path(__file__).name, "fastapi": fastapi.__version__, "cases": cases}
    lines = ",\n".join(json.dumps(item, separators=(",", ":"), allow_nan=False) for item in cases)
    text = json.dumps({key: value for key, value in data.items() if key != "cases"})[:-1] + ',"cases":[\n' + lines + "\n]}\n"
    (FIXTURES / "engine" / "json_body.json").write_text(text, encoding="utf-8")
    print(len(cases), "cases")


main()
