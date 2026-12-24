"""Responses of the original /api/vectorize routes: defaults, validation, upload and worker errors, metadata,
and the native options that vectorizer_compat.py makes of the old and new parameters.

The worker is replaced, so this only covers the router. gen_vectorizer_files.py covers the worker.
create_app() is not used: its error handler replaces the text of each 500 answer (tests/fixtures/engine/api_errors.json).
"""
from __future__ import annotations

import json
import types
import zlib

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.dependencies import get_worker_pool
from api.routers.vectorizer import router
from api.schemas.vectorizer import VectorizeParams, VectorizeRequest
from api.workers.vectorizer_compat import build_vectorizer_config
from oracle_common import DATA, FIXTURES, save_json
from PIL import UnidentifiedImageError


class Pool:
    """Returns the validated parameters as an error, or fails like a worker would."""

    error: Exception | None = None
    result: dict | None = None

    async def submit(self, fn, path, params, *, macos_runtime=None):
        if self.error is not None:
            raise self.error
        if self.result is not None:
            svg = DATA / "output.svg"
            svg.write_text("<svg/>", encoding="utf-8")
            return {"svg_path": str(svg), **self.result}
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
    for name, field in VectorizeRequest.model_fields.items():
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
        values += [low, low - 1]
    if high is not None:
        values += [high, high + 1]
    for value in values:
        add(json.dumps({name: value}))
for name, values in {
    "mode": ["auto", "flat_graphic", "illustration", "photo", "grayscale", "black_and_white", "line_art", "pixel"],
    "method": ["auto", "abutting", "overlapping", "layered"],
    "seam_strategy": ["none", "clipped_seam_strokes", "micro_overlap", "stroke"],
    "palette": ["auto", "limited", "full_tone", "fixed"],
    "create_strokes": [False], "create_fills": [False],
}.items():
    for value in values:
        add(json.dumps({name: value}))
add(json.dumps({"create_fills": False, "create_strokes": True}))
add(json.dumps({"create_fills": False, "create_strokes": False, "max_colors": 1}))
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

worker_errors = []
for error in (
    ValueError("v"), TypeError("t"), KeyError("k"), OSError("o"), RuntimeError("r"),
    UnidentifiedImageError("private.png"),
    ValueError("failed to decode image buffer"), RuntimeError(" Failed to decode image buffer"),
    OSError("failed to decode image buffer"), ValueError("failed to decode GIF image buffer"),
    ValueError("empty image buffer"),
    OSError("unrecognized data stream contents when reading image file"),
    OSError("broken data stream when reading image file"), OSError("buffer overrun when reading image file"),
    OSError("image file is truncated (3 bytes not processed)"), OSError("Truncated File Read"),
    OSError(5, "image file is truncated"),
    SyntaxError("broken PNG file (bad header checksum in b'IDAT')"),
    SyntaxError("broken PNG file (bad checksum in b'IDAT')"),
    zlib.error("Error -3 while decompressing data: incorrect data check"),
):
    pool.error = error
    worker_errors.append({
        "error": type(error).__name__, "message": str(error), "errno": getattr(error, "errno", None), **post("{}"),
    })
pool.error = None

# Results of the worker, with and without optional metadata
RESULT = {"width": 32, "height": 24, "num_shapes": 2, "num_colors": 1, "palette": ["#123abc"]}
METADATA = {"resolved_mode": "illustration", "resolved_method": "abutting", "num_regions": 3, "elapsed_ms": 2.25}
results = []
for result in (
    RESULT, RESULT | {"metadata": METADATA},
    RESULT | {"metadata": METADATA | {"num_gradients": 1, "num_anchors": 40, "warnings": ["w"]}},
    RESULT | {"metadata": METADATA | {"resolved_mode": "x"}},
):
    pool.result = result
    response = post("{}")
    response["body"].pop("svg_url", None)
    results.append({"result": result, "status": response["status"], "body": response["body"]})
pool.result = None


# The options that the native library gets
class Config:
    method = seam_strategy = None

    def __init__(self, **options):
        self.options = options


NATIVE = types.SimpleNamespace(VectorizerConfig=Config)
DEFAULTS = VectorizeParams().model_dump()
OLD_ONLY = {
    "svg_enable_stroke": False, "svg_stroke_width": 1, "thin_line_max_radius": 3, "enable_coverage_fix": False,
    "min_coverage_ratio": 0.9, "smoothing_spatial": 12, "smoothing_color": 20, "slic_region_size": 12,
    "edge_sensitivity": 0.5, "refine_passes": 2, "enable_antialias_detect": True, "aa_tolerance": 4,
    "merge_segment_tolerance": 0.1, "max_merge_color_dist": 30, "min_contour_area": 8, "min_hole_area": 2,
}
configs = []
for request in (
    {}, DEFAULTS, {"num_colors": 1}, {"num_colors": 2}, {"num_colors": 256}, {"smoothness": 0}, {"smoothness": 1},
    {"smoothness": 0.35}, {"detail_level": 0}, {"detail_level": 1}, {"detail_level": 0.33}, {"detail_level": -0.5},
    {"curve_fit_error": 0.1}, {"curve_fit_error": 5}, {"curve_fit_error": 1.3, "contour_simplify": 0.7},
    {"contour_simplify": 0}, {"contour_simplify": 2}, {"smoothness": 0, "detail_level": 1}, {"min_region_area": 0},
    {"min_region_area": 1000000}, {"max_working_pixels": 100000}, {"max_working_pixels": 490000},
    {"max_working_pixels": 99999999}, {"max_working_pixels": 100000000}, {"max_colors": 9},
    {"num_colors": 4, "max_colors": 9}, {"num_colors": 1, "max_colors": 9},
    {"num_colors": 4, "palette": "full_tone"}, {"min_region_area": 17, "noise_min_area": 3},
    {"smoothness": 0.2, "path_fidelity": 41}, {"max_working_pixels": 490000, "max_working_dim": -1},
    {"method": "overlapping", "seam_strategy": "micro_overlap", "detect_gradients": True},
    {"num_colors": 8, "smoothness": 0.25, "detail_level": 0.75, "max_working_pixels": 4000000,
     "curve_fit_error": 1.3, "contour_simplify": 0.7, "min_region_area": 25},
    OLD_ONLY, *({name: value} for name, value in OLD_ONLY.items()), {"svg_stroke_width": 1, "num_colors": 5},
    {"svg_stroke_width": 1, "max_colors": 5},
):
    params = VectorizeRequest(**request).model_dump(exclude_none=True)
    try:
        config, _, warnings = build_vectorizer_config(NATIVE, params)
        expected = {"options": config.options, "warnings": warnings}
    except ValueError as error:
        pool.error = error
        expected = {"error": type(error).__name__, "message": str(error), "response": post("{}")}
        pool.error = None
    configs.append({"params": request, **expected})

save_json(FIXTURES / "vectorizer-files" / "api.json", {
    "defaults": client.get("/api/vectorize/defaults").json(),
    "cases": cases,
    "worker_errors": worker_errors,
    "results": results,
    "configs": configs,
})
print(len(cases), "cases,", len(configs), "configs")
