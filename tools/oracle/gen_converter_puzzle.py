# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for POST /api/convert/puzzle-layout-preview and /api/convert/generate-puzzle
(api/routers/converter/puzzle.py) and the puzzle worker path (_submit_puzzle_worker).

Run: tools/oracle/run.sh python tools/oracle/gen_converter_puzzle.py

The original routers run under FastAPI's TestClient with their own SessionStore and FileRegistry.
Sessions are built here from the inputs in cases.json (a small preview cache written with the
original externalize_preview_cache_to_artifacts; the LUT is tests/fixtures/common/luts/rybw4.npy).
The worker pool is a fake one that records the arguments of every piece worker and describes the
files named in them; it then either returns a fixed result or raises, or ("real") calls the
original _submit_puzzle_worker, so the whole piece export and the 3MF assembly run.
Native material selection is not replaced.

Rules for the comparison (written before the Web results were seen):
  - HTTP status codes and error ``detail`` must be equal. Request-validation 422 bodies keep only
    type, loc and msg.
  - Responses are equal after ``/api/files/<id>`` → "<file>".
  - Overlay PNGs: decoded mode, size and pixels (SHA-256) equal.
  - Worker arguments are equal after normalisation: paths → aliases in order of appearance (image,
    LUT, then the parameters in sorted key order), enum members → values, sets → sorted lists.
    ``export_only_3mf_path`` is compared by its file name (the Web passes a name, not a path).
    Files named in them: .npy → dtype, shape, SHA-256 of the bytes; .png → decoded mode, size,
    pixel SHA-256; .json → the parsed value (numbers by value).
  - Download of the real case: same TTL, lifecycle, public flag and session ownership; the
    filename is "<image stem>_puzzle.3mf" on both sides (the stem is a random temporary name and
    is replaced by "<stem>"). Package: same entry names in the same order; PNG entries compared
    as decoded pixels; every other entry compared as text after masking (masked items listed in
    ``MASKS`` below and in the Web test). Geometry is therefore equal value by value.
JavaScript cannot tell 1 from 1.0: numbers are compared as values.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import tempfile
import zipfile
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import api.workers.converter_workers as converter_workers  # noqa: E402
from api.dependencies import get_file_registry, get_session_store, get_worker_pool  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.preview_cache_artifacts import externalize_preview_cache_to_artifacts  # noqa: E402
from api.routers.converter import router  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from config import TEMP_DIR, ColorSystem  # noqa: E402

OUT = FIXTURES / "converter-puzzle"
os.makedirs(TEMP_DIR, exist_ok=True)

# ---------------------------------------------------------------- inputs shared with the Web test

H, W = 72, 96
yy, xx = np.mgrid[0:H, 0:W]
PALETTE = np.array([[255, 255, 255], [220, 20, 60], [250, 220, 0], [0, 60, 200]], dtype=np.uint8)
matched = PALETTE[((xx // 24) + (yy // 18)) % 4]
mask = np.ones((H, W), dtype=bool)
mask[0:30, 66:96] = False  # a transparent corner
preview_rgba = np.zeros((H, W, 4), dtype=np.uint8)
preview_rgba[..., :3] = matched
preview_rgba[mask, 3] = 255
backing = mask.copy()
backing[0:18, 66:84] = True  # backing where no colour was deposited


def spec(array: np.ndarray) -> dict:
    return {"dtype": str(array.dtype), "shape": list(array.shape),
            "data": array.astype(np.uint8 if array.dtype == bool else array.dtype).ravel().tolist()}


COLOR_CONF = ColorSystem.get("4-Color (RYBW)")
METADATA: dict[str, Any] = {
    "target_w": W, "target_h": H, "target_width_mm": 8.0, "layer_height_mm": 0.08, "color_layers": 5,
    "modeling_mode": "high-fidelity", "material_source": "lut", "color_mode": "4-Color (RYBW)",
    "quantize_colors": 48, "enable_cleanup": True, "hue_weight": 0.0, "chroma_gate": 15.0,
    "use_lut_constrained": False, "auto_dynamic_range": False, "model_enable": False, "model_only": False,
    "model_threshold": None, "model_margin": None, "svg_pixels_per_mm": 10.0,
    "svg_hole_compensation_enabled": False, "high_precision_3d_preview": False, "pixel_scale": 0.5,
    "lut_metadata": None,
}
INPUTS: dict[str, Any] = {
    "arrays": {"matched_rgb": spec(matched), "mask_solid": spec(mask), "preview_rgba": spec(preview_rgba),
               "backing_mask": spec(backing), "backing_bad": spec(np.ones((H, W + 1), dtype=bool)),
               "mask_full": spec(np.ones((H, W), dtype=bool))},
    "metadata": METADATA,
    "color_conf": json.loads(json.dumps(COLOR_CONF)),
    "session": {"material_source": "lut", "replacement_regions": [], "free_color_set": []},
    "lut": "common/luts/rybw4.npy",
    # 4-colour LUT files without metadata are told apart by name (core/lut_merger._detect_4color_subtype).
    "lut_suffix": "_RYBW4.npy",
}
BASE_PARAMS: dict[str, Any] = {"lut_name": "rybw4", "color_mode": "4-Color (RYBW)"}
MASKS = [
    "UUIDs (8-4-4-4-12 hex) → <uuidN>, numbered in order of first appearance in the package",
    "ZIP entry date/time fields (not recorded)",
]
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


def make_session(*, fields: list[str] | None = None, mask_field: str = "mask_solid",
                 cache: Any = "artifact", extra: dict | None = None) -> str:
    """A session as /preview leaves it."""
    sid = store.create()
    image_path = temp_file(png_bytes(preview_rgba), ".png")
    lut_path = temp_file((FIXTURES / INPUTS["lut"]).read_bytes(), INPUTS["lut_suffix"])
    store.register_temp_file(sid, image_path)
    store.register_temp_file(sid, lut_path)
    for key, value in INPUTS["session"].items():
        store.put(sid, key, json.loads(json.dumps(value)))
    store.put(sid, "image_path", image_path)
    store.put(sid, "lut_path", lut_path)
    if cache == "artifact":
        data: dict[str, Any] = json.loads(json.dumps(METADATA))
        data["color_conf"] = COLOR_CONF
        for name in fields if fields is not None else ["matched_rgb", "mask_solid", "preview_rgba"]:
            key = "mask_solid" if name == mask_field else name
            if name == "backing_bad":
                key = "backing_mask"
            data[key] = decode(INPUTS["arrays"][name])
        ref, paths = externalize_preview_cache_to_artifacts(data)
        for path in paths:
            store.register_temp_file(sid, path)
        store.put(sid, "preview_cache", ref)
    elif cache is not None:
        store.put(sid, "preview_cache", cache)
    for key, value in (extra or {}).items():
        store.put(sid, key, value)
    return sid


# ---------------------------------------------------------------- fake pool

worker_calls: list[dict] = []
WORKER: dict[str, Any] = {"mode": "real"}


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def describe_png(data: bytes) -> list:
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        return [image.mode, image.width, image.height, digest(image.tobytes())]


def describe_files(params: dict) -> dict:
    files: dict[str, Any] = {}
    for key, value in sorted(params.items()):
        if not isinstance(value, str) or not os.path.isfile(value):
            continue
        if value.endswith(".npy"):
            array = np.load(value, allow_pickle=False)
            files[key] = {"dtype": str(array.dtype), "shape": list(array.shape),
                          "sha256": digest(np.ascontiguousarray(array).tobytes())}
        elif value.endswith(".png"):
            files[key] = {"png": describe_png(Path(value).read_bytes())}
        elif value.endswith(".json"):
            files[key] = {"json": json.loads(Path(value).read_text(encoding="utf-8"))}
    return files


def fake_worker(image_path: str, lut_path: str, params: dict) -> dict:
    worker_calls.append({"args": [image_path, lut_path, params],
                         "files": {"image": {"png": describe_png(Path(image_path).read_bytes())},
                                   **describe_files(params)}})
    mode = WORKER["mode"]
    if mode == "real":
        return converter_workers._submit_puzzle_worker(image_path, lut_path, params)
    if mode == "none":
        return {"threemf_path": None, "glb_path": None, "status_msg": "boom"}
    if mode == "no_transform":
        return {"threemf_path": temp_file(b"PK", ".3mf"), "glb_path": None, "status_msg": "ok"}
    raise mode


class Pool:
    max_workers = 2

    async def submit(self, fn, *args):
        assert fn is converter_workers._submit_puzzle_worker
        return fake_worker(*args)


store = SessionStore()
registry = FileRegistry()
app = FastAPI()
app.include_router(router)
app.dependency_overrides[get_session_store] = lambda: store
app.dependency_overrides[get_file_registry] = lambda: registry
app.dependency_overrides[get_worker_pool] = lambda: Pool()
client = TestClient(app, raise_server_exceptions=False)

# ---------------------------------------------------------------- normalisation


class Aliases:
    def __init__(self) -> None:
        self.names: dict[str, str] = {}

    def __call__(self, path: str) -> str:
        if path not in self.names:
            self.names[path] = f"<path{len(self.names)}>"
        return self.names[path]


def norm(value: Any, aliases: Aliases, key: str | None = None) -> Any:
    value = getattr(value, "value", value) if not isinstance(value, (str, int, float, bool)) else value
    if key == "export_only_3mf_path" and isinstance(value, str):
        return {"$name": os.path.basename(value)}
    if isinstance(value, str) and os.path.isabs(value):
        return aliases(value)
    if isinstance(value, dict):
        return {str(k): norm(value[k], aliases, str(k)) for k in sorted(value, key=str)}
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
    return {"args": [norm(image, aliases), norm(lut, aliases), norm(params, aliases)],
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

    def mask(match: re.Match) -> str:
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
            text = UUID_RE.sub(mask, content.decode("utf-8"))
            entries.append({"name": info.filename, "size": len(text), "sha256": digest(text.encode()),
                            "text": text if len(text) <= 20000 else None})
    return entries


def file_info(file_id: str, sid: str) -> dict:
    entry = registry.get_entry(file_id)
    resolved = registry.resolve(file_id)
    data = Path(resolved[0]).read_bytes()
    info = {"filename": entry["filename"], "ttl_seconds": entry["ttl_seconds"], "lifecycle": entry["lifecycle"],
            "is_public": entry["is_public"], "same_session": entry["session_id"] == sid}
    if data[:4] == b"\x89PNG":
        info["png"] = describe_png(data)
    else:
        info["filename"] = re.sub(r"^.*_puzzle\.3mf$", "<stem>_puzzle.3mf", info["filename"])
        info["package"] = describe_package(data)
    return info


def call(path: str, body: Any, sid: str | None) -> dict:
    response = client.post(path, json=body)
    result = response.json()
    record: dict[str, Any] = {"status": response.status_code, "response": norm_response(strip_validation(result))}
    if response.status_code == 200:
        url = result.get("overlay_url") or result.get("download_url")
        record["file"] = file_info(url.rsplit("/", 1)[1], sid)
        record["file_id"] = url.rsplit("/", 1)[1]
    return record


# ---------------------------------------------------------------- layout-preview cases

MISSING = "00000000-0000-0000-0000-000000000000"
LAYOUT = {"target_height_mm": 36.0, "piece_width_mm": 24.0, "piece_height_mm": 18.0}
LAYOUT_CASES: list[dict[str, Any]] = [
    {"name": "validation", "body": {"session_id": "x", "params": {"target_height_mm": 0}}},
    {"name": "session_missing", "session": None, "params": LAYOUT},
    {"name": "no_cache", "session": {"cache": None}, "params": LAYOUT},
    {"name": "cache_not_dict", "session": {"cache": [1, 2]}, "params": LAYOUT},
    {"name": "footprint_shape", "session": {"fields": ["matched_rgb", "mask_solid", "backing_bad"]},
     "params": LAYOUT},
    {"name": "regular_full_rect", "session": {"fields": ["matched_rgb", "mask_full"], "mask_field": "mask_full"},
     "params": LAYOUT, "repeat": [LAYOUT, {**LAYOUT, "labels_enabled": True}]},
    {"name": "mask_aware_grid_labels", "params": {"target_height_mm": 30.0, "sizing_mode": "grid", "rows": 2,
                                                   "cols": 2, "labels_enabled": True}},
    {"name": "irregular_count_backing", "session": {"fields": ["matched_rgb", "mask_solid", "backing_mask"]},
     "params": {"target_height_mm": 45.0, "puzzle_style": "irregular", "sizing_mode": "piece_count",
                "target_piece_count": 5, "seed": 17, "connector_style": "easy_cut",
                "irregularity_strength": 0.6}},
]

cases: dict[str, Any] = {"inputs": INPUTS, "base_params": BASE_PARAMS, "masks": MASKS, "layout": [], "generate": []}
for case in LAYOUT_CASES:
    session = case.get("session", {})
    sid = None
    if "body" in case:
        body = case["body"]
    else:
        sid = MISSING if session is None else make_session(
            fields=session.get("fields"), mask_field=session.get("mask_field", "mask_solid"),
            cache=session.get("cache", "artifact"))
        body = {"session_id": sid, "params": case["params"]}
    record = {**case, **call("/api/convert/puzzle-layout-preview", body, sid)}
    record["repeats"] = []
    for params in case.get("repeat", []):
        again = call("/api/convert/puzzle-layout-preview", {"session_id": sid, "params": params}, sid)
        again["same_file"] = again.pop("file_id") == record["file_id"]
        record["repeats"].append(again)
    record.pop("file_id", None)
    cases["layout"].append(record)

# ---------------------------------------------------------------- generate-puzzle cases

GRID = {"target_height_mm": 24.0, "sizing_mode": "grid", "rows": 2, "cols": 2}
GENERATE_CASES: list[dict[str, Any]] = [
    {"name": "validation_backing_output", "params": {**GRID, "params": {**BASE_PARAMS, "backing_output": "separate_project"}}},
    {"name": "session_missing", "session": None},
    {"name": "fridge_magnet", "params": {**GRID, "params": {**BASE_PARAMS, "enable_fridge_magnet": True}}},
    {"name": "keychain_loop", "params": {**GRID, "params": {**BASE_PARAMS, "add_loop": True}}},
    {"name": "engrave_labels", "params": {**GRID, "engrave_back_labels": True}},
    {"name": "no_cache", "session": {"cache": None}},
    {"name": "image_missing", "session": {"extra": {"image_path": "/nonexistent/a.png"}}},
    {"name": "lut_missing", "session": {"extra": {"lut_path": "/nonexistent/lut.npy"}}},
    {"name": "worker_no_3mf", "worker": "none",
     "session": {"fields": ["matched_rgb", "mask_solid", "preview_rgba", "backing_mask"]},
     "params": {**GRID, "params": {**BASE_PARAMS, "free_color_set": ["#ff0000"], "enable_relief": True,
                                   "color_height_map": {"#ffffff": 1.2, "#dc143c": 2.5}}}},
    {"name": "worker_value_error", "worker": ValueError("bad piece")},
    {"name": "worker_broken_pool", "worker": BrokenProcessPool("gone")},
    {"name": "worker_no_transform", "worker": "no_transform"},
    {"name": "real", "worker": "real", "params": {**GRID, "labels_enabled": True}},
]

for case in GENERATE_CASES:
    worker_calls.clear()
    WORKER["mode"] = case.get("worker", "none")
    session = case.get("session", {})
    sid = MISSING if session is None else make_session(
        fields=session.get("fields"), cache=session.get("cache", "artifact"), extra=session.get("extra"))
    params = case.get("params", {**GRID})
    body = {"session_id": sid, "params": {**params, "params": params.get("params", BASE_PARAMS)}}
    deterministic()
    record = {**case, **call("/api/convert/generate-puzzle", body, sid if session is not None else None)}
    record.pop("file_id", None)
    worker = case.get("worker")
    record["worker"] = worker if worker is None or isinstance(worker, str) \
        else {"raise": type(worker).__name__, "message": str(worker)}
    record["worker_calls"] = [norm_call(c) for c in worker_calls]
    cases["generate"].append(record)

OUT.mkdir(parents=True, exist_ok=True)
save_json(OUT / "cases.json", cases)
write_manifest(OUT, source="generated by calling Lumina-Layers ec3df716 with inputs made here",
               license="AGPL-3.0-only")
