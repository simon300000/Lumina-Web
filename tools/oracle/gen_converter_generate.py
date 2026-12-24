# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for POST /api/convert/generate (api/routers/converter/generate.py),
/api/convert/color-card, /api/convert/export-materials and /api/convert/project-export-materials.

Run: tools/oracle/run.sh python tools/oracle/gen_converter_generate.py

The original routers run under FastAPI's TestClient with their own SessionStore and FileRegistry.
Sessions are built here from the inputs in cases.json (a small preview cache written with the
original externalize_preview_cache_to_artifacts). The worker pool is replaced by a fake one that
does not call worker_generate_model: it records its arguments, describes every .npy file and the
override mask file named in them, and then writes a small 3MF, returns no 3MF, or raises, as the
case says. core.export_material_selection.require_export_material_selection and
resolve_export_material_selection are replaced by recorders (they belong to threemf), so the
route's own parameter dump and source context are compared.

Rules for the comparison (written before the Web results were seen):
  - HTTP status codes and error ``detail`` must be equal. Request-validation 422 bodies keep only
    type, loc and msg.
  - Successful responses must be equal after this normalisation: ``/api/files/<id>`` → "<file>",
    performance_timing → its key list only.
  - Worker arguments must be equal after normalisation: paths → aliases in order of appearance
    (image, LUT, then the parameters in sorted key order, nested values depth first), enum members
    → their values, sets → sorted lists. Every .npy file named in them must hold the same dtype,
    shape and bytes (SHA-256); the override masks must be the same region ids with the same masks.
  - The registered download must have the same filename, TTL, lifecycle, public flag and bytes,
    and must not belong to the request's session.
  - The material-selection recorders must receive the same parameters and source context
    (paths → aliases, numbers as values).
JavaScript cannot tell 1 from 1.0: numbers are compared as values.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import pickle
import tempfile
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from fastapi.testclient import TestClient  # noqa: E402

import api.routers.converter.export_materials as export_materials  # noqa: E402
import core.material_lut_provider as material_lut_provider  # noqa: E402
from api.app import create_app  # noqa: E402
from api.dependencies import get_file_registry, get_session_store, get_worker_pool  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.preview_cache_artifacts import externalize_preview_cache_to_artifacts  # noqa: E402
from api.selection_state import pack_applied_region_mask  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from config import TEMP_DIR  # noqa: E402
from core.errors import CachedPreviewAnalysisError  # noqa: E402

OUT = FIXTURES / "converter-generate"
os.makedirs(TEMP_DIR, exist_ok=True)

# ---------------------------------------------------------------- inputs shared with the Web test

H, W, L = 3, 4, 5
matched = np.array([
    [[255, 255, 255], [255, 0, 0], [255, 0, 0], [0, 0, 255]],
    [[255, 255, 255], [255, 0, 0], [0, 0, 255], [0, 0, 255]],
    [[255, 255, 255], [255, 255, 255], [0, 0, 255], [255, 0, 0]],
], dtype=np.uint8)
original = matched.copy()
original[0, 0] = [250, 250, 250]
quantized = np.array([
    [[250, 250, 250], [240, 10, 10], [230, 20, 20], [10, 10, 240]],
    [[250, 250, 250], [240, 10, 10], [10, 10, 240], [10, 10, 240]],
    [[251, 251, 251], [250, 250, 250], [10, 10, 240], [230, 20, 20]],
], dtype=np.uint8)
mask = np.array([[1, 1, 1, 1], [1, 1, 1, 0], [1, 1, 1, 1]], dtype=bool)
material = np.zeros((H, W, L), dtype=np.int16)
for y in range(H):
    for x in range(W):
        for z in range(L):
            material[y, x, z] = (x + 2 * y + z) % 4 - (0 if mask[y, x] else 1)
original_material = material.copy()
original_material[0, 0, 0] = 3
region_mask = np.array([[0, 1, 1, 0], [0, 1, 0, 0], [0, 0, 0, 1]], dtype=bool)


def spec(array: np.ndarray) -> dict:
    return {"dtype": str(array.dtype), "shape": list(array.shape),
            "data": array.astype(np.uint8 if array.dtype == bool else array.dtype).ravel().tolist()}


METADATA: dict[str, Any] = {
    "target_w": W, "target_h": H, "target_width_mm": 60.0, "layer_height_mm": 0.08, "color_layers": 5,
    "modeling_mode": "high-fidelity", "material_source": "lut", "color_mode": "4-Color (RYBW)",
    "quantize_colors": 48, "enable_cleanup": True, "hue_weight": 0.0, "chroma_gate": 15.0,
    "use_lut_constrained": False, "auto_dynamic_range": False, "model_enable": False, "model_only": False,
    "model_threshold": None, "model_margin": None, "svg_pixels_per_mm": 10.0,
    "svg_hole_compensation_enabled": False, "high_precision_3d_preview": False, "pixel_scale": 0.15,
    "lut_metadata": None, "slot_names": ["White", "Red", "Yellow", "Blue"],
    "color_palette": [
        {"color": [255, 255, 255], "hex": "#ffffff", "count": 4, "percentage": 36.36},
        {"color": [255, 0, 0], "hex": "#ff0000", "count": 4, "percentage": 36.36},
        {"color": [0, 0, 255], "hex": "#0000ff", "count": 3, "percentage": 27.27},
    ],
}
INPUTS: dict[str, Any] = {
    "arrays": {
        "matched_rgb": spec(matched), "quantized_image": spec(quantized), "mask_solid": spec(mask),
        "material_matrix": spec(material), "original_matched_rgb": spec(original),
        "original_material_matrix": spec(original_material),
    },
    "region_mask": spec(region_mask),
    "metadata": METADATA,
    "session": {
        "material_source": "lut", "color_layers": None, "layer_height_mm": None, "source_basename": "My Photo",
        "replacement_regions": [], "free_color_set": [],
    },
    "threemf_bytes": "PK fake 3mf",
    "lut_bytes": [1, 2, 3],
}
BASE_PARAMS: dict[str, Any] = {"lut_name": "Test LUT"}


def decode(spec_: dict) -> np.ndarray:
    return np.array(spec_["data"], dtype=spec_["dtype"]).reshape(spec_["shape"])


def png_bytes(color=(10, 20, 30)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (2, 2), color).save(buf, format="PNG")
    return buf.getvalue()


def temp_file(data: bytes, suffix: str) -> str:
    fd, path = tempfile.mkstemp(suffix=suffix, dir=TEMP_DIR)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    return path


def make_session(*, cache_fields: list[str] | None = None, extra: dict | None = None,
                 cache_extra: dict | None = None, image_suffix: str = ".png", cache: Any = "artifact") -> str:
    """A session as /preview leaves it. ``extra`` keys of ``SESSION_BUILDERS`` are built here."""
    sid = store.create()
    image_path = temp_file(png_bytes() if image_suffix == ".png" else b"<svg xmlns='http://www.w3.org/2000/svg'/>",
                           image_suffix)
    lut_path = temp_file(bytes(INPUTS["lut_bytes"]), ".npy")
    store.register_temp_file(sid, image_path)
    store.register_temp_file(sid, lut_path)
    for key, value in INPUTS["session"].items():
        store.put(sid, key, json.loads(json.dumps(value)))
    store.put(sid, "image_path", image_path)
    store.put(sid, "lut_path", lut_path)
    if cache == "artifact":
        data: dict[str, Any] = json.loads(json.dumps(METADATA))
        data.update(cache_extra or {})
        for name in cache_fields or ["matched_rgb", "quantized_image", "mask_solid", "material_matrix"]:
            data[name] = decode(INPUTS["arrays"][name])
        ref, paths = externalize_preview_cache_to_artifacts(data)
        for path in paths:
            store.register_temp_file(sid, path)
        store.put(sid, "preview_cache", ref)
    elif cache is not None:
        store.put(sid, "preview_cache", cache)
    for key, value in (extra or {}).items():
        if key == "applied_masks":
            store.put(sid, "recipe_override_applied_masks",
                      {rid: pack_applied_region_mask(decode(INPUTS["region_mask"])) for rid in value})
        else:
            store.put(sid, key, value)
    return sid


# ---------------------------------------------------------------- fake pool and recorders

worker_calls: list[dict] = []
WORKER = {"mode": "ok"}


def describe_files(params: dict) -> dict:
    files: dict[str, Any] = {}
    for key, value in sorted(params.items()):
        if not isinstance(value, str) or not os.path.isfile(value):
            continue
        if value.endswith(".npy"):
            array = np.load(value, allow_pickle=False)
            files[key] = {"dtype": str(array.dtype), "shape": list(array.shape), "sha256": digest(array)}
        elif key == "recipe_override_masks_path":
            with open(value, "rb") as handle:
                masks = pickle.load(handle)
            files[key] = {rid: {"shape": list(m.shape), "sha256": digest(np.asarray(m, dtype=bool))}
                          for rid, m in masks.items()}
    return files


def fake_worker(image_path: str, lut_path: str, params: dict) -> dict:
    worker_calls.append({"args": [image_path, lut_path, params], "files": describe_files(params)})
    mode = WORKER["mode"]
    if mode == "ok":
        return {"threemf_path": temp_file(INPUTS["threemf_bytes"].encode(), ".3mf"), "glb_path": None,
                "status_msg": "fake done"}
    if isinstance(mode, tuple) and mode[0] == "none":
        return {"threemf_path": None, "glb_path": None, "status_msg": mode[1]}
    raise mode


class Pool:
    async def submit_timed(self, fn, *args):
        return fake_worker(*args), {"queue_wait_s": 0.0, "worker_execution_s": 0.0, "result_delivery_s": 0.0}

    async def submit(self, fn, *args):
        return fake_worker(*args)


selection_calls: list[dict] = []


def fake_require(params, source_context=None):
    selection_calls.append({"fn": "require", "params": params, "source_context": source_context})
    return {"ready": True}


def fake_resolve(params, source_context=None):
    selection_calls.append({"fn": "resolve", "params": params, "source_context": source_context})
    return {"ready": True, "fake": 1}


export_materials.require_export_material_selection = fake_require
export_materials.resolve_export_material_selection = fake_resolve

class FakeMaterial:
    def __init__(self, name: str) -> None:
        self.directory_name = name
        self.content_hash = f"hash-{name}"


def fake_load_materials(names, *args, **kwargs):
    if "gone" in names:
        raise ValueError("no such material: gone")
    return [FakeMaterial(name) for name in names]


material_lut_provider.load_materials = fake_load_materials

store = SessionStore()
registry = FileRegistry()
app = create_app()
app.dependency_overrides[get_session_store] = lambda: store
app.dependency_overrides[get_file_registry] = lambda: registry
app.dependency_overrides[get_worker_pool] = lambda: Pool()
client = TestClient(app, raise_server_exceptions=False)

# ---------------------------------------------------------------- normalisation


def digest(array: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(array).tobytes()).hexdigest()


class Aliases:
    def __init__(self) -> None:
        self.names: dict[str, str] = {}

    def __call__(self, path: str) -> str:
        if path not in self.names:
            self.names[path] = f"<path{len(self.names)}>"
        return self.names[path]


def norm(value: Any, aliases: Aliases) -> Any:
    value = getattr(value, "value", value) if not isinstance(value, (str, int, float, bool)) else value
    if isinstance(value, np.ndarray):
        return {"$array": str(value.dtype), "shape": list(value.shape), "sha256": digest(value)}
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
    return {"args": [norm(image, aliases), norm(lut, aliases), norm(params, aliases)],
            "files": norm(call["files"], aliases)}


def norm_response(body: Any) -> Any:
    def walk(value: Any, key: str | None = None) -> Any:
        if key == "performance_timing" and isinstance(value, dict):
            return {"$keys": sorted(value)}
        if isinstance(value, str) and value.startswith("/api/files/"):
            return "<file>"
        if isinstance(value, dict):
            return {k: walk(v, k) for k, v in value.items()}
        if isinstance(value, list):
            return [walk(v) for v in value]
        return value
    return walk(body)


def strip_validation(body: Any) -> Any:
    detail = body.get("detail") if isinstance(body, dict) else None
    if isinstance(detail, list):
        return {"detail": [{"type": d["type"], "loc": d["loc"], "msg": d["msg"]} for d in detail]}
    return body


def download(body: dict, sid: str) -> dict | None:
    url = body.get("download_url") if isinstance(body, dict) else None
    if not url:
        return None
    file_id = url.rsplit("/", 1)[1]
    entry = registry.get_entry(file_id)
    resolved = registry.resolve(file_id)
    return {
        "filename": entry["filename"], "ttl_seconds": entry["ttl_seconds"], "lifecycle": entry["lifecycle"],
        "is_public": entry["is_public"], "purpose": entry["purpose"],
        "same_session": entry["session_id"] == sid,
        "content": Path(resolved[0]).read_bytes().decode(),
    }


# ---------------------------------------------------------------- cases

ALL_FIELDS = ["matched_rgb", "quantized_image", "mask_solid", "material_matrix", "original_matched_rgb",
              "original_material_matrix"]


def revisions(*names: str) -> dict[str, Any]:
    return {"material_source": "material_archive", "selected_materials": list(names), "selected_material_revisions": [
        {"source_slot_key": name, "content_hash": f"hash-{name}"} for name in names]}


GENERATE_CASES: list[dict[str, Any]] = [
    # request validation and session
    {"name": "missing_session_id", "body": {"params": {}}},
    {"name": "params_invalid", "body": {"session_id": "x", "params": {"target_width_mm": 1}}},
    {"name": "preserve_not_strict_bool",
     "body": {"session_id": "x", "params": BASE_PARAMS, "preserve_upload_filename_for_3mf": "yes"}},
    {"name": "revision_file_unknown", "params": {"project_revision_file_id": "nope"}},
    {"name": "session_missing", "session": None},
    {"name": "content_revision_mismatch", "params": {"editor_content_revision": 5}},
    {"name": "selection_revision_mismatch", "params": {"selection_revision": 3}},
    {"name": "no_preview_cache", "session": {"cache": None}},
    {"name": "preview_cache_not_dict", "session": {"cache": [1, 2]}},
    {"name": "native_vector_relief", "params": {"modeling_mode": "vector", "enable_relief": True}},
    {"name": "source_missing", "session": {"extra": {"image_path": "/nonexistent/a.png"}}},
    {"name": "svg_hole_on_png", "params": {"svg_hole_compensation_enabled": True}},
    {"name": "lut_missing", "session": {"extra": {"lut_path": "/nonexistent/lut.npy"}}},
    {"name": "dynamic_mismatch", "params": {"material_max_layer_count": 12}},
    {"name": "heightmap_missing", "params": {"enable_relief": True, "height_mode": "heightmap"}},
    {"name": "cached_analysis_invalid", "params": {"use_cached_matched_rgb": True},
     "session": {"cache_fields": ["matched_rgb", "mask_solid"]}},
    {"name": "projection_without_originals", "params": {"use_cached_matched_rgb": True, "target_width_mm": 80.0}},
    {"name": "override_reduces_layers",
     "params": {"color_layers": 4, "recipe_overrides": [{"region_id": "r1", "recipe": [0, 1, 2, 3]}]},
     "session": {"extra": {"applied_masks": ["r1"]}}},
    {"name": "override_too_long",
     "params": {"color_layers": 6, "recipe_overrides": [{"region_id": "r1", "recipe": [0, 1, 2, 3, 0, 1, 2]}]},
     "session": {"extra": {"applied_masks": ["r1"]}}},
    {"name": "override_snapshot_missing",
     "params": {"recipe_overrides": [{"region_id": "r2", "recipe": [0, 1, 2, 3, 0]}]},
     "session": {"extra": {"applied_masks": ["r1"]}}},
    {"name": "color_card_mode_palette_missing", "params": {"modeling_mode": "color-card"},
     "session": {"cache_extra": {"color_palette": []}}},
    # worker results
    {"name": "reuse_ok", "params": {}, "worker": "ok"},
    {"name": "reuse_ok_preserve_name", "params": {}, "worker": "ok", "preserve": True},
    {"name": "cached_projection_ok", "params": {"use_cached_matched_rgb": True, "target_width_mm": 80.0},
     "session": {"cache_fields": ALL_FIELDS}, "worker": "ok"},
    {"name": "cached_same_size_ok", "params": {"use_cached_matched_rgb": True, "color_layers": 5},
     "session": {"cache_fields": ALL_FIELDS}, "worker": "ok"},
    {"name": "recipe_override_ok",
     "params": {"color_layers": 6, "recipe_overrides": [{"region_id": "r1", "recipe": [3, 2, 1, 0, 1]}],
                "replacement_regions": [{"quantized_hex": "#fafafa", "matched_hex": "#ffffff",
                                         "replacement_hex": "#ff0000"}]},
     "session": {"extra": {"applied_masks": ["r1"]}}, "worker": "ok"},
    {"name": "recipe_override_from_session",
     "params": {"free_color_set": ["#FF0000"], "enable_outline": True},
     "session": {"extra": {"applied_masks": ["r1"], "recipe_overrides": [
         {"region_id": "r1", "recipe": [1, 1, 2, 2, 0], "layer_order": "Bottom2Top"}]}}, "worker": "ok"},
    {"name": "worker_no_3mf", "worker": ("none", "boom")},
    {"name": "worker_no_3mf_vector_svg", "params": {"modeling_mode": "vector"},
     "session": {"image_suffix": ".svg"}, "worker": ("none", "[VECTOR_PREVIEW] No valid shapes found in SVG")},
    {"name": "worker_value_error", "worker": ValueError("bad")},
    {"name": "worker_cached_analysis", "worker": CachedPreviewAnalysisError("stale")},
    {"name": "worker_broken_pool", "worker": BrokenProcessPool("gone")},
    # material revisions of the preview (load_materials is replaced: the hash of a material is "hash-<name>")
    {"name": "revisions_same", "session": {"extra": revisions("a", "b")}, "worker": "ok"},
    {"name": "revisions_changed", "session": {"extra": {**revisions("a", "b"), "selected_material_revisions": [
        {"source_slot_key": "a", "content_hash": "hash-a"}, {"source_slot_key": "b", "content_hash": "old"}]}}},
    {"name": "revisions_count", "session": {"extra": {**revisions("a", "b"), "selected_materials": ["a"]}}},
    {"name": "revisions_gone", "session": {"extra": revisions("a", "gone")}},
    # options that the worker gets
    {"name": "structure_options", "worker": "ok", "params": {
        "separate_backing": True, "outline_through_backing": True, "enable_outline": True, "enable_inner_outline": True,
        "inner_outline_width": 1.5, "face_orientation": "up", "structure_mode": "Single-sided"}},
    {"name": "cloisonne", "worker": "ok", "params": {"enable_cloisonne": True, "wire_width_mm": 0.6}},
    {"name": "cloisonne_svg_source_png", "params": {"enable_cloisonne": True, "cloisonne_wire_source": "svg"}},
    {"name": "cloisonne_custom_missing", "params": {"enable_cloisonne": True, "cloisonne_wire_source": "custom"}},
    {"name": "worker_out_of_memory", "worker": MemoryError("big")},
    {"name": "worker_storage_error", "worker": OSError(5, "io")},
    # color-card mode through /generate (needs core.color_card)
    {"name": "generate_color_card_mode", "params": {"modeling_mode": "color-card"}, "worker": "ok"},
]

cases: dict[str, Any] = {"inputs": INPUTS, "base_params": BASE_PARAMS, "generate": []}
for case in GENERATE_CASES:
    worker_calls.clear()
    selection_calls.clear()
    WORKER["mode"] = case.get("worker", "ok")
    session = case.get("session", {})
    sid = None
    if "body" in case:
        body = case["body"]
    else:
        if session is None:
            sid = "00000000-0000-0000-0000-000000000000"
        else:
            sid = make_session(
                cache_fields=session.get("cache_fields"), extra=session.get("extra"),
                cache_extra=session.get("cache_extra"), image_suffix=session.get("image_suffix", ".png"),
                cache=session.get("cache", "artifact"),
            )
        body = {"session_id": sid, "params": {**BASE_PARAMS, **case.get("params", {})}}
        if case.get("preserve"):
            body["preserve_upload_filename_for_3mf"] = True
    response = client.post("/api/convert/generate", json=body)
    result = response.json() if response.headers.get("content-type", "").startswith("application/json") \
        else {"$text": response.text}
    worker = case.get("worker")
    record: dict[str, Any] = {
        **{k: v for k, v in case.items() if k not in {"worker"}},
        "worker": worker if worker is None or isinstance(worker, (str, tuple))
        else {"raise": type(worker).__name__, "message": str(worker)},
        "status": response.status_code,
        "response": norm_response(strip_validation(result)),
        "worker_calls": [norm_call(call) for call in worker_calls],
        "selection_calls": [norm(call, Aliases()) for call in selection_calls],
        "download": download(result, sid) if response.status_code == 200 else None,
    }
    if isinstance(record["worker"], tuple):
        record["worker"] = list(record["worker"])
    cases["generate"].append(record)

# ---------------------------------------------------------------- color-card

COLOR_CARD_CASES: list[dict[str, Any]] = [
    {"name": "missing_session", "session": None},
    {"name": "no_cache", "session": {"cache": None}},
    {"name": "no_palette", "session": {"cache_extra": {"color_palette": []}}},
    {"name": "palette_without_hex", "session": {"cache_extra": {"color_palette": [{"color": [1, 2, 3]}]}}},
    {"name": "custom_template_unsupported", "body": {"custom_3mf_template_id": "t1"}},
    {"name": "ok", "body": {"target_width_mm": 80.0}},
]
cases["color_card"] = []
for case in COLOR_CARD_CASES:
    worker_calls.clear()
    WORKER["mode"] = "ok"
    session = case.get("session", {})
    sid = "00000000-0000-0000-0000-000000000000" if session is None else make_session(
        cache_extra=session.get("cache_extra"), cache=session.get("cache", "artifact"))
    response = client.post("/api/convert/color-card", json={"session_id": sid, **case.get("body", {})})
    result = response.json()
    cases["color_card"].append({
        **case, "status": response.status_code, "response": norm_response(strip_validation(result)),
        "worker_calls": [norm_call(call) for call in worker_calls],
    })

# ---------------------------------------------------------------- export-materials

cases["export_materials"] = []
for name, with_session, params in [
    ("with_session", True, {**BASE_PARAMS, "recipe_overrides": [{"region_id": "r1", "recipe": [0, 1, 4]}]}),
    ("without_session", False, {**BASE_PARAMS, "material_source": "material_archive", "selected_materials": ["a"]}),
    ("invalid_params", False, {"lut_name": None}),
]:
    selection_calls.clear()
    sid = make_session() if with_session else None
    body: dict[str, Any] = {"params": params}
    if sid:
        body["session_id"] = sid
    response = client.post("/api/convert/export-materials", json=body)
    cases["export_materials"].append({
        "name": name, "with_session": with_session, "params": params, "status": response.status_code,
        "response": strip_validation(response.json()),
        "selection_calls": [norm(call, Aliases()) for call in selection_calls],
    })
selection_calls.clear()
response = client.post("/api/convert/export-materials",
                       json={"session_id": "00000000-0000-0000-0000-000000000000", "params": BASE_PARAMS})
cases["export_materials"].append({"name": "session_missing", "status": response.status_code,
                                  "response": response.json(), "selection_calls": []})
selection_calls.clear()
response = client.post("/api/convert/project-export-materials",
                       data={"request_json": json.dumps({"params": BASE_PARAMS})})
cases["project_export_materials"] = {
    "status": response.status_code, "response": response.json(),
    "selection_calls": [norm(call, Aliases()) for call in selection_calls],
}

OUT.mkdir(parents=True, exist_ok=True)
save_json(OUT / "cases.json", cases)
write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with inputs made here",
               license="AGPL-3.0-only")
