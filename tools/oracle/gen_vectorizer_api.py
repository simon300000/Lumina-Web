"""Responses of the original /api/vectorize routes: defaults, validation and upload errors.

The worker is replaced, so this only covers the router. gen_vectorizer_files.py covers the worker.
"""
from __future__ import annotations

import json

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.dependencies import get_worker_pool
from api.routers.vectorizer import router
from api.schemas.vectorizer import VectorizeParams
from oracle_common import FIXTURES, save_json


class Pool:
    """Returns the validated parameters as an error, or fails like a worker would."""

    error: Exception | None = None

    async def submit(self, fn, path, params, *, macos_runtime=None):
        if self.error is not None:
            raise self.error
        seen.append(params)
        raise RuntimeError("not run")


seen: list[dict] = []
pool = Pool()
app = FastAPI()
app.include_router(router)
app.dependency_overrides[get_worker_pool] = lambda: pool
client = TestClient(app, raise_server_exceptions=False)


def post(params: str | None, filename: str = "a.png", content_type: str = "image/png") -> dict:
    seen.clear()
    data = {} if params is None else {"params": params}
    r = client.post("/api/vectorize", data=data, files={"image": (filename, b"x", content_type)})
    return {"status": r.status_code, "body": r.json(), "worker_params": seen[0] if seen else None}


def constraints() -> dict[str, tuple[float | None, float | None]]:
    out = {}
    for name, field in VectorizeParams.model_fields.items():
        low = next((m.ge for m in field.metadata if hasattr(m, "ge")), None)
        high = next((m.le for m in field.metadata if hasattr(m, "le")), None)
        out[name] = (low, high)
    return out


cases: list[dict] = []


def add(params: str | None, filename: str = "a.png", content_type: str = "image/png") -> None:
    cases.append({"params": params, "filename": filename, "content_type": content_type,
                  **post(params, filename, content_type)})


for text in (None, "", "{}", "{", "[]", "null", "1", '"x"', '{"unknown": 1}', '{"num_colors": null}'):
    add(text)
for name, (low, high) in constraints().items():
    values: list = ["x", "1", 1.5, True, None, [], 10**12]
    if low is not None:
        values += [low, high, low - 1, high + 1]
    for value in values:
        add(json.dumps({name: value}))
add(json.dumps({"num_colors": -1, "smoothness": 2, "svg_enable_stroke": "maybe"}))
for filename, content_type in (
    ("a.svg", "image/png"), ("A.SVG", "application/octet-stream"), ("a.png", "image/svg+xml"),
    ("a.png", "Image/SVG+XML; charset=utf-8"), ("a", "image/png"), ("a.txt", "text/plain"),
    ("a.PNG", "image/png"), ("a.jfif", "image/jpeg"), ("a.webp", "image/webp"), ("a.bmp", ""),
    ("a.tiff", "image/tiff"), ("a.gif", "image/gif"), (".png", "image/png"), ("a.png.exe", "image/png"),
):
    add("{}", filename, content_type)
# The parameters are checked before the file type.
add("{", "a.svg")
add('{"num_colors": 999}', "a.txt")

worker_errors = {}
for error in (ValueError("v"), TypeError("t"), KeyError("k"), OSError("o"), RuntimeError("r")):
    pool.error = error
    worker_errors[type(error).__name__] = post("{}")
pool.error = None

save_json(FIXTURES / "vectorizer-files" / "api.json", {
    "defaults": client.get("/api/vectorize/defaults").json(),
    "cases": cases,
    "worker_errors": worker_errors,
})
print(len(cases), "cases")
