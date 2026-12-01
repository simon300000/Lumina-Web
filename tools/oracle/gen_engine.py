# SPDX-License-Identifier: AGPL-3.0-only
"""Generate reference results for the web engine from FastAPI, Pydantic and Starlette.

Run with the oracle Python: ``$LUMINA_TOOLCHAIN_DIR/oracle/bin/python tools/oracle/gen_engine.py``.
It does not import any upstream code. The same schemas are defined in ``web/test/engine_schema.test.ts``.
"""

from __future__ import annotations

import json
import tempfile
from enum import Enum
from pathlib import Path
from typing import Annotated, Any, Literal, Optional

import fastapi
import pydantic
import starlette
from fastapi import FastAPI, File, Form, Header, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.testclient import TestClient
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, field_validator, model_validator

OUT = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "engine"


class Shape(str, Enum):
    CIRCLE = "circle"
    SQUARE = "square"


class Point(BaseModel):
    x: int
    y: int = 0


class Inner(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=4)
    tags: list[str] = Field(default_factory=list, max_length=2)
    point: Point | None = None


class Finite(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    value: float


class Outer(BaseModel):
    model_config = ConfigDict(extra="allow")

    count: int = Field(5, ge=1, le=10)
    ratio: float = Field(0.5, gt=0, lt=1.5)
    enabled: bool = False
    strict: StrictBool = False
    color: str | None = Field(None, pattern=r"^#[0-9A-Fa-f]{6}$")
    mode: Literal["a", "b", "c"] = "a"
    single: Literal["only"] = "only"
    size: Literal[64, 128] = 64
    shape: Shape = Shape.CIRCLE
    numbers: list[int] = Field(default_factory=list, min_length=1)
    rgb: Optional[tuple[int, int, int]] = None
    names: tuple[str, ...] = ()
    weights: dict[str, float] = Field(default_factory=dict)
    layers: list[Annotated[int, Field(ge=0)]] | None = None
    text_or_list: list[str] | str | None = None
    number_or_text: int | str = 0
    anything: Any = None
    inner: Inner | None = None
    items: list[Point] = Field(default_factory=list)
    minimum: int = 0
    maximum: int = 100
    alias: str = "x"

    @field_validator("alias", mode="before")
    @classmethod
    def _normalize_alias(cls, value: object) -> object:
        return "normal" if value == "old" else value

    @field_validator("alias")
    @classmethod
    def _check_alias(cls, value: str) -> str:
        if value == "bad":
            raise ValueError("alias is not allowed")
        return value + "!"

    @model_validator(mode="after")
    def _check_range(self) -> "Outer":
        if self.minimum > self.maximum:
            raise ValueError("minimum must not exceed maximum")
        return self


VALUES: list[Any] = [
    None, True, False, 0, 1, 2, 7, 11, -1, 1.5, 1e20, "", " ", "0", "1", "01", "+5", " 5 ", "5.0", "5.", "5.5", "1_0",
    "1__0", "_1", "1e0", ".5", "-0.25", "1e-3", "inf", "-Infinity", "nan", "+nan", "abc", "true", "YES", "off", " no",
    "a", "d", "only", "circle", "#12abEF", "#12345", "#123456\n", "bad", "old", "é😀", "12345",
    [], [1], [1, 2, 3], [1, 2], [1, 2, 3, 4], ["1", True, 2.0], ["a", 1], [-1, 5], [1.5], [None], [{"x": 1}],
    [{"x": "q"}, {}, 3], {}, {"x": 1}, {"a": 1, "b": "2.5"}, {"a": "z", "b": None},
    {"name": " ab "}, {"name": "   "}, {"name": "abcde", "tags": ["1", "2", "3"], "extra": 1, "other": 2},
    {"name": "ok", "tags": [" t "], "point": {"x": "3", "z": 9}}, {"name": "ok", "point": {}},
    {"name": "ok", "point": 5, "tags": "x"}, {"point": {"x": 1}},
]

FIELDS = [name for name in Outer.model_fields if name not in {"minimum", "maximum"}]


def _errors(error: Any) -> list[dict[str, Any]]:
    return [{"loc": list(item["loc"]), "msg": item["msg"], "type": item["type"]} for item in error]


def _encode(value: Any) -> Any:
    """JSON cannot represent non-finite numbers."""
    if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
        return {"$float": repr(value)}
    if isinstance(value, dict):
        return {key: _encode(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_encode(item) for item in value]
    return value


def schema_cases() -> list[dict[str, Any]]:
    inputs: list[tuple[type[BaseModel], Any]] = [(Outer, {name: value}) for name in FIELDS for value in VALUES]
    inputs += [(Finite, {"value": value}) for value in VALUES]
    inputs += [
        (Outer, {}), (Outer, None), (Outer, []), (Outer, "text"), (Outer, {"unknown": [1, {"a": 2}]}),
        (Outer, {"minimum": 5, "maximum": 4}), (Outer, {"minimum": 5, "maximum": "x"}),
        (Outer, {"count": 0, "ratio": 2, "mode": "z", "inner": {}}), (Inner, {}), (Finite, {}),
    ]
    cases = []
    for model, value in inputs:
        case: dict[str, Any] = {"model": model.__name__, "input": value}
        try:
            # FastAPI validates request bodies with from_attributes=True.
            result = model.model_validate(value, from_attributes=True)
            case["output"] = _encode(result.model_dump(mode="python") | {
                key: item.value for key, item in result if isinstance(item, Enum)
            })
            case["fields_set"] = sorted(result.model_fields_set)
        except ValidationError as error:
            case["errors"] = _errors(error.errors())
        cases.append(case)
    return cases


app = FastAPI()


@app.exception_handler(RequestValidationError)
async def _validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
    return JSONResponse(status_code=422, content={"detail": _errors(exc.errors())})


@app.post("/form")
async def form_route(
    file: UploadFile = File(...),
    second: UploadFile | None = File(None),
    title: str = Form("untitled"),
    required: str = Form(...),
    count: int = Form(3, ge=1),
    ratio: Annotated[float, Form(ge=0.0, allow_inf_nan=False)] = 0.1,
    flag: bool = Form(False),
    names: list[str] | None = Form(None),
    mixed: list[str] | str | None = Form(None),
    scale: int = Query(1, ge=1),
) -> dict[str, Any]:
    return {
        "file": [file.filename, (await file.read()).decode()],
        "second": second and second.filename,
        "title": title, "required": required, "count": count, "ratio": ratio, "flag": flag,
        "names": names, "mixed": mixed, "scale": scale,
    }


@app.post("/body/{item_id}")
def body_route(
    item_id: int,
    body: Point,
    q: Annotated[str | None, Query(max_length=3)] = None,
    tags: list[str] = Query(default=[]),
    x_token: Annotated[str | None, Header()] = None,
    context: Annotated[str | None, Header(alias="X-Lumina-Project-Context")] = None,
) -> Point:
    return Point(x=body.x + item_id, y=len(tags) + len(q or "") + len(x_token or "") + len(context or ""))


@app.get("/items/{name}")
def item_route(name: str) -> dict[str, str]:
    return {"item": name}


@app.get("/items/{path:path}/all")
def path_route(path: str) -> dict[str, str]:
    return {"path": path}


@app.delete("/items/{name}")
def delete_item_route(name: str) -> dict[str, str]:
    return {"deleted": name}


def http_cases() -> list[dict[str, Any]]:
    client = TestClient(app)
    upload = {"file": ["a.txt", "hello"]}
    requests: list[dict[str, Any]] = [
        {"method": "POST", "url": "/form", "fields": [["required", "r"]], "files": upload},
        {"method": "POST", "url": "/form", "fields": [], "files": {}},
        {"method": "POST", "url": "/form", "fields": [["required", ""]], "files": upload},
        {"method": "POST", "url": "/form?scale=0", "fields": [
            ["required", "r"], ["title", ""], ["count", "0"], ["ratio", "nan"], ["flag", "maybe"]], "files": upload},
        {"method": "POST", "url": "/form?scale=2", "fields": [
            ["required", "r"], ["title", "t"], ["count", ""], ["ratio", "0.5"], ["flag", "on"],
            ["names", "a"], ["names", ""], ["mixed", "one"], ["title", "last"]],
         "files": {**upload, "second": ["b.txt", ""]}},
        {"method": "POST", "url": "/form", "fields": [["file", "text"], ["required", "r"]], "files": {"second": ["x", "y"]}},
        {"method": "POST", "url": "/body/2?q=ab&tags=a&tags=b", "json": {"x": 5},
         "headers": {"X-Token": "123", "X-Lumina-Project-Context": "1234"}},
        {"method": "POST", "url": "/body/x?q=abcd", "json": {"y": "z"}},
        {"method": "POST", "url": "/body/2", "json": [1]},
        {"method": "POST", "url": "/body/2?q=", "json": {"x": 1}},
        {"method": "POST", "url": "/body/2"},
        {"method": "POST", "url": "/body/2", "content": "", "headers": {"content-type": "application/json"}},
        {"method": "POST", "url": "/body/2", "content": '{"x": 1}', "headers": {"content-type": "text/plain"}},
        {"method": "POST", "url": "/body/2", "content": '{"x": 1}',
         "headers": {"content-type": "application/vnd.test+json; charset=utf-8"}},
        {"method": "POST", "url": "/body/2", "content": "null", "headers": {"content-type": "application/json"}},
        {"method": "GET", "url": "/items/a%20b"},
        {"method": "GET", "url": "/items/a/b/all"},
        {"method": "DELETE", "url": "/items/a"},
        {"method": "PUT", "url": "/items/a"},
        {"method": "HEAD", "url": "/items/a"},
    ]
    cases = []
    for item in requests:
        options: dict[str, Any] = {"headers": item.get("headers")}
        if "fields" in item:
            data: dict[str, list[str]] = {}
            for key, value in item["fields"]:
                data.setdefault(key, []).append(value)
            files = {key: (name, text.encode()) for key, (name, text) in item["files"].items()}
            options |= {"data": data, "files": files}
        elif "json" in item:
            options["json"] = item["json"]
        elif "content" in item:
            options["content"] = item["content"]
        response = client.request(item["method"], item["url"], **options)
        cases.append({
            "request": item,
            "status": response.status_code,
            "allow": response.headers.get("allow"),
            "body": response.json() if response.content else None,
        })
    return cases


def range_cases() -> list[dict[str, Any]]:
    content = bytes(range(48, 58)) * 2
    headers = ["content-range", "content-length", "content-type", "accept-ranges", "content-disposition", "cache-control"]
    ranges = [
        None, "bytes=0-0", "bytes=5-", "bytes=-3", "bytes=0-100", "bytes=18-25", "bytes=20-", "bytes=5-2", "bytes=-30",
        "bytes=-0", "items=0-1", "bytes", "bytes=", "bytes=a-b", "bytes=-", "bytes=0-1,4-5", "bytes=0-5,3-8",
        "bytes=4-5,0-1", "bytes=0-1,x-y", "bytes= 1 - 2 ", "BYTES=1-2", "bytes=0-1,30-31", "bytes=1_0-1_1",
        "bytes=" + ",".join(["0-0"] * 101),
    ]
    cases = []
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "data.bin"
        path.write_bytes(content)
        for filename in ["model.3mf", "a b(1)'~!*.3mf", "模型/x.3mf"]:
            file_app = FastAPI()

            @file_app.get("/file")
            def file_route(name: str = filename) -> FileResponse:
                return FileResponse(path=path, filename=name, media_type="model/test",
                                    headers={"Cache-Control": "no-cache, no-store, must-revalidate"})

            client = TestClient(file_app)
            for value in ranges if filename == "model.3mf" else [None]:
                response = client.get("/file", headers={"Range": value} if value else None)
                body = response.text
                found = {name: response.headers[name] for name in headers if name in response.headers}
                boundary = found.get("content-type", "").partition("boundary=")[2]
                if boundary:
                    body = body.replace(boundary, "BOUNDARY")
                    found["content-type"] = found["content-type"].replace(boundary, "BOUNDARY")
                cases.append({
                    "filename": filename, "range": value, "status": response.status_code,
                    "headers": found, "body": body,
                })
    return cases


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    versions = {
        "fastapi": fastapi.__version__, "pydantic": pydantic.__version__, "starlette": starlette.__version__,
    }
    for name, cases in {
        "schema": schema_cases(), "http": http_cases(), "ranges": range_cases(),
    }.items():
        text = json.dumps({"versions": versions, "cases": cases}, ensure_ascii=False, separators=(",", ":"))
        (OUT / f"{name}.json").write_text(text.replace('},{"', '},\n{"') + "\n", encoding="utf-8")
        print(f"{name}: {len(cases)} cases")


if __name__ == "__main__":
    main()
