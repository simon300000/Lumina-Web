# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for POST /api/convert/generate-large-format (api/routers/converter/generate.py), the
tile planning of core/vector_large_format.py and the large-format workers
(worker_generate_large_format_svg_native, worker_generate_model on raster tiles).

Run: tools/oracle/run.sh python tools/oracle/gen_converter_large_format.py

The original application runs under FastAPI's TestClient with its own SessionStore and FileRegistry.
Sessions are built here from the inputs in cases.json (a small preview cache written with the
original externalize_preview_cache_to_artifacts; the LUT is tests/fixtures/common/luts/rybw4.npy).
The worker pool is a fake one that records the arguments of every worker call and describes the
files named in them; per task it then returns a fixed result, raises, or ("real") calls the
original worker, so the whole tile export runs.

Rules for the comparison (written before the Web results were seen):
  - HTTP status codes and error ``detail`` must be equal. Request-validation 422 bodies keep only
    type, loc and msg.
  - Responses are equal after ``/api/files/<id>`` → "<file>".
  - Worker arguments are equal after normalisation: paths → aliases in order of appearance (image,
    LUT, then the parameters in sorted key order), enum members → values, sets → sorted lists.
    Files named in them: .npy → dtype, shape, SHA-256 of the bytes; .png → decoded mode, size,
    pixel SHA-256; .svg → SHA-256 of the bytes.
  - Download: same TTL, lifecycle and public flag; the filename is a mkstemp name on both sides
    ("tmp" + 8 random characters + ".zip" → "<mkstemp>.zip"). ZIP: the same entry names in the same
    order; each entry is a 3MF package described entry by entry: PNG entries as decoded pixels,
    every other entry as text after masking. Geometry is therefore equal value by value.
  - Planning functions (axis counts, grid shapes, tile specs, axis boundaries, basename
    normalisation) are compared value by value; errors by type and message.
JavaScript cannot tell 1 from 1.0: numbers are compared as values.
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import tempfile
import zipfile
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from oracle_common import FIXTURES, deterministic, save_json, use_python_vector_mesher, write_manifest

deterministic()

from fastapi.testclient import TestClient  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import api.workers.converter_workers as converter_workers  # noqa: E402
from api.app import create_app  # noqa: E402
from api.dependencies import get_file_registry, get_session_store, get_worker_pool  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.preview_cache_artifacts import externalize_preview_cache_to_artifacts  # noqa: E402
from api.routers.converter import generate as generate_module  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from config import TEMP_DIR, ColorSystem  # noqa: E402
from core import vector_large_format as vlf  # noqa: E402

OUT = FIXTURES / "converter-large-format"
os.makedirs(TEMP_DIR, exist_ok=True)
use_python_vector_mesher()

# ---------------------------------------------------------------- inputs shared with the Web test

H, W = 72, 96
yy, xx = np.mgrid[0:H, 0:W]
PALETTE = np.array([[255, 255, 255], [220, 20, 60], [250, 220, 0], [0, 60, 200]], dtype=np.uint8)
matched = PALETTE[((xx // 24) + (yy // 18)) % 4]
mask = np.ones((H, W), dtype=bool)
mask[0:12, 84:96] = False  # a transparent corner
image_rgba = np.zeros((H, W, 4), dtype=np.uint8)
image_rgba[..., :3] = matched
image_rgba[mask, 3] = 255
material = (((xx // 24) + (yy // 18)) % 4)[..., None].repeat(5, axis=2).astype(np.int32)
material[~mask] = -1
heightmap = ((xx * 2 + yy) % 256).astype(np.uint8)[::2, ::2].copy()  # 36 x 48, another size than the image


def spec(array: np.ndarray) -> dict:
    return {"dtype": str(array.dtype), "shape": list(array.shape),
            "data": array.astype(np.uint8 if array.dtype == bool else array.dtype).ravel().tolist()}


SVG_SIMPLE = (
    '<svg xmlns="http://www.w3.org/2000/svg" width="96mm" height="72mm" viewBox="0 0 96 72">'
    '<rect x="0" y="0" width="48" height="72" fill="#dc143c"/>'
    '<rect x="48" y="0" width="48" height="36" fill="#003cc8"/>'
    '<rect x="48" y="36" width="48" height="36" fill="#fadc00"/>'
    '</svg>'
)
SVG_CLIP = (
    '<svg xmlns="http://www.w3.org/2000/svg" width="96mm" height="72mm" viewBox="0 0 96 72">'
    '<defs><clipPath id="c"><rect x="0" y="0" width="64" height="72"/></clipPath></defs>'
    '<g clip-path="url(#c)">'
    '<rect x="0" y="0" width="48" height="72" fill="#dc143c"/>'
    '<rect x="48" y="0" width="48" height="72" fill="#003cc8"/>'
    '</g></svg>'
)


def tiny_3mf() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        info = zipfile.ZipInfo("3D/3dmodel.model", date_time=(1980, 1, 1, 0, 0, 0))
        archive.writestr(info, '<?xml version="1.0"?><model/>')
    return buf.getvalue()


TINY_3MF = tiny_3mf()

COLOR_CONF = ColorSystem.get("4-Color (RYBW)")
METADATA: dict[str, Any] = {
    "target_w": W, "target_h": H, "target_width_mm": 96.0, "layer_height_mm": 0.08, "color_layers": 5,
    "modeling_mode": "high-fidelity", "material_source": "lut", "color_mode": "4-Color (RYBW)",
    "quantize_colors": 48, "enable_cleanup": True, "hue_weight": 0.0, "chroma_gate": 15.0,
    "use_lut_constrained": False, "auto_dynamic_range": False, "model_enable": False, "model_only": False,
    "model_threshold": None, "model_margin": None, "svg_pixels_per_mm": 10.0,
    "svg_hole_compensation_enabled": False, "high_precision_3d_preview": False, "pixel_scale": 1.0,
    "lut_metadata": None,
}
INPUTS: dict[str, Any] = {
    "arrays": {"matched_rgb": spec(matched), "mask_solid": spec(mask), "image_rgba": spec(image_rgba),
               "material_matrix": spec(material), "heightmap": spec(heightmap)},
    "svgs": {"simple": SVG_SIMPLE, "clip": SVG_CLIP},
    "tiny_3mf": base64.b64encode(TINY_3MF).decode("ascii"),
    "metadata": METADATA,
    "color_conf": json.loads(json.dumps(COLOR_CONF)),
    "session": {"material_source": "lut", "replacement_regions": [], "free_color_set": [],
                "source_basename": "my art"},
    "lut": "common/luts/rybw4.npy",
    # 4-colour LUT files without metadata are told apart by name (core/lut_merger._detect_4color_subtype).
    "lut_suffix": "_RYBW4.npy",
}
BASE_PARAMS: dict[str, Any] = {"lut_name": "rybw4", "color_mode": "4-Color (RYBW)", "target_width_mm": 96.0}
MASKS = [
    "the temporary name of each tile's 3MF (`source_file` in Metadata/model_settings.config) → <source>",
    "the Title (that name again), CreationDate and ModificationDate metadata of a 3MF model → <masked>",
    "UUIDs (8-4-4-4-12 hex) → <uuidN>, numbered in order of first appearance in each 3MF package",
    "ZIP entry date/time fields (not recorded), in the download ZIP and in each 3MF",
    "download filename: tmp + 8 random characters + .zip → <mkstemp>.zip",
]
TITLE_RE = re.compile(r'(<metadata name="(?:Title|CreationDate|ModificationDate)">)[^<]*')
SOURCE_RE = re.compile(r'(key="source_file" value=")[^"]*"')
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


def decode(spec_: dict) -> np.ndarray:
    return np.array(spec_["data"], dtype=spec_["dtype"]).reshape(spec_["shape"])


def temp_file(data: bytes, suffix: str) -> str:
    fd, path = tempfile.mkstemp(suffix=suffix, dir=TEMP_DIR)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    return path


def png_bytes(array: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(array).save(buf, format="PNG")
    return buf.getvalue()


store = SessionStore()
registry = FileRegistry()


def make_session(*, source: str = "png", fields: list[str] | None = None, cache: Any = "artifact",
                 metadata: dict | None = None, extra: dict | None = None) -> str:
    """A session as /preview leaves it."""
    sid = store.create()
    if source == "png":
        image_path = temp_file(png_bytes(image_rgba), ".png")
    else:
        image_path = temp_file(INPUTS["svgs"][source].encode("utf-8"), ".svg")
    lut_path = temp_file((FIXTURES / INPUTS["lut"]).read_bytes(), INPUTS["lut_suffix"])
    store.register_temp_file(sid, image_path)
    store.register_temp_file(sid, lut_path)
    for key, value in INPUTS["session"].items():
        store.put(sid, key, json.loads(json.dumps(value)))
    store.put(sid, "image_path", image_path)
    store.put(sid, "lut_path", lut_path)
    if cache == "artifact":
        data: dict[str, Any] = {**json.loads(json.dumps(METADATA)), **(metadata or {})}
        data["color_conf"] = COLOR_CONF
        for name in fields if fields is not None else ["matched_rgb", "mask_solid"]:
            data[name] = decode(INPUTS["arrays"][name])
        ref, paths = externalize_preview_cache_to_artifacts(data)
        for path in paths:
            store.register_temp_file(sid, path)
        store.put(sid, "preview_cache", ref)
    elif cache is not None:
        store.put(sid, "preview_cache", cache)
    for key, value in (extra or {}).items():
        if isinstance(value, dict) and "$array" in value:
            value = decode(INPUTS["arrays"][value["$array"]])
        elif isinstance(value, dict) and "$png" in value:
            value = temp_file(png_bytes(decode(INPUTS["arrays"][value["$png"]])), ".png")
            store.register_temp_file(sid, value)
        store.put(sid, key, value)
    return sid


# ---------------------------------------------------------------- fake pool

worker_calls: list[dict] = []
WORKER: dict[str, Any] = {"model": "tiny", "native": "tiny"}


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def describe_png(data: bytes) -> list:
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        return [image.mode, image.width, image.height, digest(image.tobytes())]


def describe_file(path: str) -> dict | None:
    data = Path(path).read_bytes()
    if path.endswith(".npy"):
        array = np.load(path, allow_pickle=False)
        return {"dtype": str(array.dtype), "shape": list(array.shape),
                "sha256": digest(np.ascontiguousarray(array).tobytes())}
    if path.endswith(".png"):
        return {"png": describe_png(data)}
    if path.endswith(".svg"):
        return {"svg": digest(data)}
    return None


def describe_files(params: dict) -> dict:
    files: dict[str, Any] = {}
    crop = params.get("frame_crop") or {}
    params = {**params, **{f"frame_crop.{key}": crop.get(key) for key in ("path", "holes_path")}}
    for key, value in sorted(params.items()):
        if isinstance(value, str) and os.path.isfile(value):
            described = describe_file(value)
            if described is not None:
                files[key] = described
    return files


def raise_spec(spec_: dict) -> BaseException:
    kind = spec_["raise"]
    if kind == "ValueError":
        return ValueError(spec_["message"])
    if kind == "BrokenProcessPool":
        return BrokenProcessPool(spec_["message"])
    if kind == "CachedAnalysisError":
        return converter_workers.LargeFormatCachedAnalysisError(spec_["message"])
    raise AssertionError(kind)


def fake_worker(task: str, fn, image_path: str, lut_path: str, params: dict) -> dict:
    worker_calls.append({"task": task, "args": [image_path, lut_path, params],
                         "files": {"image": describe_file(image_path), **describe_files(params)}})
    mode = WORKER[task]
    if isinstance(mode, list):
        mode = mode.pop(0) if len(mode) > 1 else mode[0]
    if mode == "real":
        return fn(image_path, lut_path, params)
    if mode == "none":
        return {"threemf_path": None, "glb_path": None, "status_msg": "boom"}
    if mode == "tiny" and task == "model":
        return {"threemf_path": temp_file(TINY_3MF, ".3mf"), "glb_path": None, "status_msg": "ok"}
    if mode == "tiny" and task == "native":
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("A_R1C1.3mf", TINY_3MF)
            archive.writestr("A_R1C2.3mf", TINY_3MF)
        return {"zip_path": temp_file(buf.getvalue(), ".zip"), "tile_count": 2, "tile_skipped_empty": 1,
                "tile_failed_cover": 0, "grid_cols": 3, "grid_rows": 1, "warnings": ["native-warning"]}
    raise raise_spec(mode)


class Pool:
    max_workers = 2

    async def submit(self, fn, *args, macos_runtime=None):
        if fn is converter_workers.worker_generate_model:
            return fake_worker("model", fn, *args)
        if fn is converter_workers.worker_generate_large_format_svg_native:
            return fake_worker("native", fn, *args)
        raise AssertionError(fn)


def make_client() -> TestClient:
    app = create_app()
    app.dependency_overrides[get_session_store] = lambda: store
    app.dependency_overrides[get_file_registry] = lambda: registry
    app.dependency_overrides[get_worker_pool] = lambda: Pool()
    return TestClient(app, raise_server_exceptions=False)


# Created in main(): the original native worker rasterizes covers in a spawned subprocess, which imports this
# script again, so nothing may run at import time.
CLIENT: dict[str, TestClient] = {}

# ---------------------------------------------------------------- normalisation


class Aliases:
    def __init__(self) -> None:
        self.names: dict[str, str] = {}

    def __call__(self, path: str) -> str:
        if path not in self.names:
            self.names[path] = f"<path{len(self.names)}>"
        return self.names[path]


def norm(value: Any, aliases: Aliases) -> Any:
    value = getattr(value, "value", value) if not isinstance(value, (str, int, float, bool)) else value
    if isinstance(value, str) and os.path.isabs(value):
        return aliases(value)
    if isinstance(value, dict):
        return {str(k): norm(value[k], aliases) for k in sorted(value, key=str)}
    if isinstance(value, (list, tuple)):
        return [norm(v, aliases) for v in value]
    if isinstance(value, (set, frozenset)):
        return {"$set": sorted(norm(v, aliases) for v in value)}
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, np.floating):
        return float(value)
    return value


def norm_call(call: dict) -> dict:
    aliases = Aliases()
    image, lut, params = call["args"]
    return {"task": call["task"], "args": [norm(image, aliases), norm(lut, aliases), norm(params, aliases)],
            "files": norm(call["files"], aliases)}


def norm_response(body: Any) -> Any:
    def walk(value: Any) -> Any:
        if isinstance(value, str) and value.startswith("/api/files/"):
            return "<file>"
        if isinstance(value, dict):
            return {k: walk(v) for k, v in value.items()}
        if isinstance(value, list):
            return [walk(v) for v in value]
        return value
    return walk(body)


def strip_validation(body: Any) -> Any:
    detail = body.get("detail") if isinstance(body, dict) else None
    if isinstance(detail, list):
        return {"detail": [{"type": d["type"], "loc": d["loc"], "msg": d["msg"]} for d in detail]}
    return body


def describe_package(data: bytes) -> list:
    uuids: dict[str, str] = {}

    def mask_uuid(match: re.Match) -> str:
        found = match.group(0).lower()
        if found not in uuids:
            uuids[found] = f"<uuid{len(uuids)}>"
        return uuids[found]

    entries = []
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for info in archive.infolist():
            content = archive.read(info.filename)
            if content[:4] == b"\x89PNG":
                entries.append({"name": info.filename, "png": describe_png(content)})
                continue
            text = UUID_RE.sub(mask_uuid, SOURCE_RE.sub(r'\1<source>"', TITLE_RE.sub(r"\1<masked>", content.decode("utf-8"))))
            entries.append({"name": info.filename, "size": len(text), "sha256": digest(text.encode()),
                            "text": text if len(text) <= 4000 else None})
    return entries


def file_info(file_id: str) -> dict:
    entry = registry.get_entry(file_id)
    resolved = registry.resolve(file_id)
    data = Path(resolved[0]).read_bytes()
    info: dict[str, Any] = {
        "filename": re.sub(r"^tmp[a-z0-9_]{8}\.zip$", "<mkstemp>.zip", entry["filename"]),
        "ttl_seconds": entry["ttl_seconds"], "lifecycle": entry["lifecycle"], "is_public": entry["is_public"],
    }
    entries = []
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for item in archive.infolist():
            entries.append({"name": item.filename, "package": describe_package(archive.read(item.filename))})
    info["zip"] = entries
    return info


def call(body: Any) -> dict:
    response = CLIENT["client"].post("/api/convert/generate-large-format", json=body)
    result = response.json()
    record: dict[str, Any] = {"status": response.status_code, "response": norm_response(strip_validation(result))}
    if response.status_code == 200:
        record["file"] = file_info(result["download_url"].rsplit("/", 1)[1])
    return record


# ---------------------------------------------------------------- planning

def outcome(fn) -> Any:
    try:
        return {"value": norm(fn(), Aliases())}
    except HTTPException as exc:
        return {"http": [exc.status_code, exc.detail]}
    except Exception as exc:  # noqa: BLE001 - recorded
        return {"error": type(exc).__name__, "message": str(exc)}


def tile_specs(*dims: float) -> list:
    return [
        {"row": s.row, "col": s.col, "label": s.label, "x0_mm": s.x0_mm, "y0_mm": s.y0_mm, "x1_mm": s.x1_mm,
         "y1_mm": s.y1_mm, "width_mm": s.width_mm, "height_mm": s.height_mm}
        for s in vlf.build_tile_specs(total_width_mm=dims[0], total_height_mm=dims[1], tile_width_mm=dims[2],
                                      tile_height_mm=dims[3])
    ]


# "inf" and "nan" stand for the special floats (JSON has none).
AXIS = [[100, 50], [100, 30], [0.3, 0.1], [250, 250], [0.001, 250], [1000, 0.7], [255.9, 256], [256, 255.9],
        [0.7, 0.1], [1e9, 1e-3], [10, 0], ["nan", 1], [5, "inf"]]
GRID = [[96, 72, 40, 30], [600, 400, 256, 256], [0.3, 0.3, 0.1, 0.1], [96, 72, 0, 30],
        [96, "inf", 30, 30]]
SPECS = [[96, 72, 40, 30], [600, 400, 256, 256], [0.3, 0.7, 0.1, 0.1], [12.5, 7.25, 5, 5]]
BOUNDARIES = [[96, 40, 96, 96], [96, 40, 960, 48], [72, 30, 7, 72], [10, 3, 3, 100], [0.3, 0.1, 3, 3],
              [100, 1, 7, 100], [96, 40, 0, 96], [10, 3, 2, 1]]
BASENAMES = ["my art", "  tmpabc123_photo.png ", "...", "", None, "a/b\\c:d", "猫 picture", "__x__",
             "tmp_k3j2h1g0_name"]


def axis_tiles(total_mm: float, tile_mm: float, pixels: int, cache_pixels: int) -> list:
    tiles = generate_module._raster_tile_axis(total_mm, tile_mm, pixels)
    return [tiles, generate_module._cache_axis_boundaries(tiles, total_mm, cache_pixels)]


def floats(values: list) -> list:
    return [float(v) if isinstance(v, str) else v for v in values]


def build_planning() -> dict:
    return {
        "axis": [{"in": a, **outcome(lambda a=a: vlf.resolve_large_format_axis_count(*floats(a)))} for a in AXIS],
        "grid": [{"in": g, **outcome(lambda g=floats(g): vlf.resolve_large_format_grid_shape(
            total_width_mm=g[0], total_height_mm=g[1], tile_width_mm=g[2], tile_height_mm=g[3]))} for g in GRID],
        "specs": [{"in": s, **outcome(lambda s=s: tile_specs(*s))} for s in SPECS],
        "boundaries": [{"in": b, **outcome(lambda b=b: axis_tiles(*b))} for b in BOUNDARIES],
        "basenames": [{"in": n, **outcome(lambda n=n: [vlf.normalize_large_format_source_basename(n),
                                                       vlf.format_large_format_tile_label(source_basename=n,
                                                                                          tile_label="R1C2")])}
                      for n in BASENAMES],
    }

# ---------------------------------------------------------------- generate-large-format cases

MISSING = "00000000-0000-0000-0000-000000000000"
TILES = {"tile_width_mm": 40.0, "tile_height_mm": 30.0}
HALVES = {"tile_width_mm": 48.0, "tile_height_mm": 72.0}
CACHED = ["matched_rgb", "mask_solid", "material_matrix"]
OUTLINE = {"enable_outline": True, "outline_width": 2.0}
BOTH = {**OUTLINE, "enable_inner_outline": True, "inner_outline_width": 1.0}
SVG_VECTOR = {**BASE_PARAMS, "modeling_mode": "vector"}
CASES: list[dict[str, Any]] = [
    {"name": "validation_tile_zero", "body": {"session_id": "x", "params": {"tile_width_mm": 0, "params": BASE_PARAMS}}},
    {"name": "validation_backing_output", "params": {**TILES, "params": {**BASE_PARAMS, "backing_output": "separate_project"}}},
    {"name": "keychain_loop", "params": {**TILES, "params": {**BASE_PARAMS, "add_loop": True}}},
    {"name": "session_missing", "session": None},
    {"name": "no_cache", "session": {"cache": None}},
    {"name": "fridge_magnet", "params": {**TILES, "params": {**BASE_PARAMS, "enable_fridge_magnet": True}}},
    {"name": "image_missing", "session": {"extra": {"image_path": "/nonexistent/a.png"}}},
    {"name": "lut_missing", "session": {"extra": {"lut_path": "/nonexistent/lut.npy"}}},
    {"name": "no_dimensions", "params": {**TILES, "params": {**BASE_PARAMS, "target_width_mm": None}}},
    {"name": "aspect_mismatch", "params": {**TILES, "target_height_mm": 10.0, "params": BASE_PARAMS}},
    {"name": "cache_without_aspect", "session": {"cache": {"target_w": 0, "target_h": 72}}},
    {"name": "heightmap_missing", "params": {**TILES, "params": {**BASE_PARAMS, "enable_relief": True,
                                                                   "height_mode": "heightmap"}}},
    {"name": "grid_3x3", "worker": {"model": "tiny"}},
    {"name": "height_only", "worker": {"model": "tiny"},
     "params": {**TILES, "target_height_mm": 50.0, "params": {**BASE_PARAMS, "target_width_mm": None}}},
    {"name": "relief_heightmap", "worker": {"model": "tiny"},
     "session": {"extra": {"heightmap_grayscale": {"$array": "heightmap"}}},
     "params": {**TILES, "params": {**BASE_PARAMS, "enable_relief": True, "height_mode": "heightmap",
                                    "heightmap_max_height": 4.0}}},
    {"name": "relief_color", "worker": {"model": "tiny"},
     "params": {**HALVES, "params": {**BASE_PARAMS, "enable_relief": True, "free_color_set": ["#ff0000"],
                                     "color_height_map": {"#ffffff": 1.2, "#dc143c": 2.5}}}},
    {"name": "worker_none", "worker": {"model": "none"}, "params": HALVES},
    {"name": "worker_value_error", "worker": {"model": {"raise": "ValueError", "message": "bad tile"}},
     "params": HALVES},
    {"name": "worker_partial", "worker": {"model": ["none", {"raise": "ValueError", "message": "bad"}, "tiny"]}},
    {"name": "worker_broken_pool", "worker": {"model": {"raise": "BrokenProcessPool", "message": "gone"}}},
    {"name": "cached_analysis", "worker": {"model": "tiny"}, "session": {"fields": CACHED},
     "params": {**TILES, "params": {**BASE_PARAMS, "use_cached_matched_rgb": True}}},
    {"name": "cached_semantics_mismatch", "session": {"fields": CACHED},
     "params": {**TILES, "params": {**BASE_PARAMS, "use_cached_matched_rgb": True, "quantize_colors": 32}}},
    {"name": "cached_fields_missing", "session": {"fields": ["matched_rgb", "mask_solid"]},
     "params": {**TILES, "params": {**BASE_PARAMS, "use_cached_matched_rgb": True}}},
    {"name": "raster_real", "worker": {"model": "real"}, "params": HALVES},
    {"name": "svg_raster_mode", "worker": {"model": "tiny"}, "session": {"source": "simple"},
     "params": {**HALVES, "params": {**BASE_PARAMS, "svg_pixels_per_mm": 2.0}}},
    {"name": "svg_native_fake", "worker": {"native": "tiny"}, "session": {"source": "simple"},
     "params": {**TILES, "params": SVG_VECTOR}},
    {"name": "svg_native_error_fallback",
     "worker": {"native": {"raise": "ValueError", "message": "native failed"}, "model": "tiny"},
     "session": {"source": "simple"}, "params": {**HALVES, "params": {**SVG_VECTOR, "svg_pixels_per_mm": 2.0}}},
    {"name": "svg_native_broken", "worker": {"native": {"raise": "BrokenProcessPool", "message": "gone"}},
     "session": {"source": "simple"}, "params": {**HALVES, "params": SVG_VECTOR}},
    {"name": "svg_native_cached_error", "worker": {"native": {"raise": "CachedAnalysisError", "message": "stale"}},
     "session": {"source": "simple"}, "params": {**HALVES, "params": SVG_VECTOR}},
    {"name": "svg_unsupported_fallback", "worker": {"model": "tiny"}, "session": {"source": "clip"},
     "params": {**HALVES, "params": {**SVG_VECTOR, "svg_pixels_per_mm": 2.0}}},
    {"name": "svg_unsupported_hole_compensation", "session": {"source": "clip"},
     "params": {**HALVES, "params": {**SVG_VECTOR, "svg_hole_compensation_enabled": True}}},
    {"name": "svg_native_real", "worker": {"native": "real"}, "session": {"source": "simple"},
     "params": {**HALVES, "params": SVG_VECTOR}},
    # Outlines around and inside the whole image, on its tiles.
    {"name": "outline", "worker": {"model": "tiny"}, "params": {**TILES, "params": {**BASE_PARAMS, **OUTLINE}}},
    {"name": "outline_inner", "worker": {"model": "tiny"}, "params": {**TILES, "params": {**BASE_PARAMS, **BOTH}}},
    {"name": "outline_inner_only", "worker": {"model": "tiny"},
     "params": {**HALVES, "params": {**BASE_PARAMS, "enable_inner_outline": True, "inner_outline_width": 1.5}}},
    {"name": "outline_without_mask", "worker": {"model": "tiny"}, "session": {"fields": ["matched_rgb"]},
     "params": {**HALVES, "params": {**BASE_PARAMS, **BOTH}}},
    {"name": "outline_relief_color", "worker": {"model": "tiny"}, "session": {"fields": CACHED},
     "params": {**HALVES, "params": {**BASE_PARAMS, **BOTH, "enable_relief": True, "structure_mode": "Single-sided",
                                     "color_height_map": {"#ffffff": 1.2, "#dc143c": 2.5}}}},
    {"name": "outline_relief_heightmap", "worker": {"model": "tiny"},
     "session": {"fields": CACHED, "extra": {"heightmap_grayscale": {"$array": "heightmap"}}},
     "params": {**HALVES, "params": {**BASE_PARAMS, **OUTLINE, "enable_relief": True, "height_mode": "heightmap",
                                     "heightmap_max_height": 4.0}}},
    {"name": "outline_structure", "worker": {"model": "tiny"},
     "params": {**HALVES, "params": {**BASE_PARAMS, **OUTLINE, "separate_backing": True, "structure_mode": "Single-sided",
                                     "outline_through_backing": True, "face_orientation": "up"}}},
    {"name": "svg_fallback_outline", "worker": {"model": "tiny"}, "session": {"source": "clip"},
     "params": {**HALVES, "params": {**SVG_VECTOR, **OUTLINE, "svg_pixels_per_mm": 2.0}}},
    {"name": "svg_fallback_outline_inner", "worker": {"model": "tiny"}, "session": {"source": "clip"},
     "params": {**HALVES, "params": {**SVG_VECTOR, **BOTH, "svg_pixels_per_mm": 2.0}}},
    {"name": "svg_fallback_outline_too_large", "session": {"source": "clip"},
     "params": {**HALVES, "params": {**SVG_VECTOR, **BOTH, "svg_pixels_per_mm": 50.0}}},
    # Cloisonné on tiles.
    {"name": "cloisonne", "worker": {"model": "tiny"},
     "params": {**HALVES, "params": {**BASE_PARAMS, "enable_cloisonne": True}}},
    {"name": "cloisonne_svg", "worker": {"model": "tiny"}, "session": {"source": "simple"},
     "params": {**HALVES, "params": {**BASE_PARAMS, "enable_cloisonne": True, "svg_pixels_per_mm": 2.0}}},
    {"name": "cloisonne_custom", "worker": {"model": "tiny"},
     "session": {"extra": {"cloisonne_wire_map_path": {"$png": "image_rgba"}}},
     "params": {**HALVES, "params": {**BASE_PARAMS, "enable_cloisonne": True, "cloisonne_wire_source": "custom"}}},
    {"name": "cloisonne_custom_missing",
     "params": {**HALVES, "params": {**BASE_PARAMS, "enable_cloisonne": True, "cloisonne_wire_source": "custom"}}},
    {"name": "cloisonne_svg_source", "session": {"source": "simple"},
     "params": {**HALVES, "params": {**BASE_PARAMS, "enable_cloisonne": True, "cloisonne_wire_source": "svg"}}},
    # Whole exports.
    {"name": "raster_real_outline", "worker": {"model": "real"}, "params": {**HALVES, "params": {**BASE_PARAMS, **BOTH}}},
    {"name": "raster_real_outline_relief", "worker": {"model": "real"}, "session": {"fields": CACHED},
     "params": {**HALVES, "params": {**BASE_PARAMS, **BOTH, "enable_relief": True, "structure_mode": "Single-sided",
                                     "color_height_map": {"#ffffff": 1.2, "#dc143c": 2.5}}}},
    {"name": "svg_native_real_outline", "worker": {"native": "real"}, "session": {"source": "simple"},
     "params": {**HALVES, "params": {**SVG_VECTOR, **BOTH, "separate_backing": True}}},
    {"name": "svg_native_real_relief", "worker": {"native": "real"}, "session": {"source": "simple"},
     "params": {**HALVES, "params": {**SVG_VECTOR, **OUTLINE, "enable_relief": True, "structure_mode": "Single-sided",
                                     "color_height_map": {"#dc143c": 2.5, "#003cc8": 1.6}}}},
]

def main() -> None:
    CLIENT["client"] = make_client()
    cases: dict[str, Any] = {"inputs": INPUTS, "base_params": BASE_PARAMS, "tiles": TILES, "masks": MASKS,
                             "planning": build_planning(), "generate": []}
    for case in CASES:
        worker_calls.clear()
        WORKER.clear()
        WORKER.update({"model": "none", "native": "none"})
        WORKER.update(json.loads(json.dumps(case.get("worker", {}))))
        session = case.get("session", {})
        if "body" in case:
            body = case["body"]
        else:
            sid = MISSING if session is None else make_session(
                source=session.get("source", "png"), fields=session.get("fields"),
                cache=session.get("cache", "artifact"), extra=session.get("extra"))
            params = case.get("params", TILES)
            body = {"session_id": sid, "params": {**params, "params": params.get("params", BASE_PARAMS)}}
        deterministic()
        record = {**case, **call(body)}
        record["worker_calls"] = [norm_call(c) for c in worker_calls]
        cases["generate"].append(record)
        print(case["name"], record["status"], flush=True)

    OUT.mkdir(parents=True, exist_ok=True)
    save_json(OUT / "cases.json", cases)
    write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with inputs made here",
                   license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
