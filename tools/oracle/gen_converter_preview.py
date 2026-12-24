# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the converter preview routes (api/routers/converter/preview.py, async_glb.py,
gradient_groups.py, cleanup.py, common.py) and the preview worker (worker_generate_preview).

Run: tools/oracle/run.sh python tools/oracle/gen_converter_preview.py

The original routers run under FastAPI's TestClient with their own SessionStore and FileRegistry.
The worker pool is replaced by one that calls worker_generate_preview in this process, and
core.converter.generate_preview_cached is replaced by a function that returns the small cache in
inputs.json (the pipeline belongs to rasterpipe and is not compared here). generate_segmented_glb
raises NotImplementedError, as the Web port does until rasterpipe adds it, so glb-status records
the original's error answer. The gradient group analyzer is the original one.

Rules for the comparison (written before the Web results were seen):
  - HTTP status codes and error ``detail`` must be equal. Request-validation 422 bodies keep only
    type, loc and msg (as web/src/api/app.ts does).
  - Successful responses must be equal after this normalisation: session ids → "<session>",
    ``/api/files/<id>`` → "<file>", timings → their key list only.
  - Session state is compared field by field after normalisation: arrays → dtype and shape (and
    SHA-256 of their bytes), temporary paths → aliases in order of appearance, random revisions,
    tokens and times → placeholders. Field names and value types must be equal.
  - Layer images are compared as decoded RGBA pixels (SHA-256), not PNG bytes.
  - Arguments passed to the worker are compared in order (paths → aliases).
JavaScript cannot tell 1 from 1.0: numbers are compared as values; floats in inputs are not integral
where the type matters.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import core.converter as core_converter  # noqa: E402
import api.routers.converter.async_glb as async_glb  # noqa: E402
from api.dependencies import get_file_registry, get_session_store, get_worker_pool  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.preview_response_payload import build_preview_response_palette  # noqa: E402
from api.routers.converter import router  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from api.workers.converter_workers import worker_generate_preview  # noqa: E402

OUT = FIXTURES / "converter-preview"

# ---------------------------------------------------------------- inputs shared with the Web test

H, W, L = 3, 4, 5
matched = np.array([
    [[255, 255, 255], [255, 0, 0], [255, 0, 0], [0, 0, 255]],
    [[255, 255, 255], [255, 0, 0], [0, 0, 255], [0, 0, 255]],
    [[255, 255, 255], [255, 255, 255], [0, 0, 255], [255, 0, 0]],
], dtype=np.uint8)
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
            material[y, x, z] = (x + 2 * y + z) % 4 - 1  # -1 .. 2
preview_rgba = np.zeros((H, W, 4), dtype=np.uint8)
preview_rgba[mask, :3] = matched[mask]
preview_rgba[mask, 3] = 255
# Two solid pixels show another colour than the one that gives their height.
identity = matched.copy()
identity[0, 1] = (18, 52, 86)
identity[2, 2] = (0, 0, 1)
display = np.zeros((H, W, 4), dtype=np.uint8)
display[..., :3] = matched
display[..., 3] = 200

INPUTS: dict[str, Any] = {
    "arrays": {
        "matched_rgb": {"dtype": "uint8", "shape": list(matched.shape), "data": matched.ravel().tolist()},
        "quantized_image": {"dtype": "uint8", "shape": list(quantized.shape), "data": quantized.ravel().tolist()},
        "mask_solid": {"dtype": "bool", "shape": list(mask.shape), "data": mask.astype(np.uint8).ravel().tolist()},
        "material_matrix": {"dtype": "int16", "shape": list(material.shape), "data": material.ravel().tolist()},
        "preview_rgba": {"dtype": "uint8", "shape": list(preview_rgba.shape), "data": preview_rgba.ravel().tolist()},
        "height_identity_rgb": {"dtype": "uint8", "shape": list(identity.shape), "data": identity.ravel().tolist()},
        "display_image": {"dtype": "uint8", "shape": list(display.shape), "data": display.ravel().tolist()},
    },
    "metadata": {
        "target_w": W,
        "target_h": H,
        "target_width_mm": 40.5,
        "layer_height_mm": 0.08,
        "modeling_mode": "high-fidelity",
        "material_source": "material_archive",
        "color_mode": "4-Color (RYBW)",
        "quantize_colors": 48,
        "color_palette": [
            {"color": [255, 255, 255], "hex": "#ffffff", "count": 4, "percentage": 36.36},
            {"color": [255, 0, 0], "hex": "#ff0000", "count": 4, "percentage": 36.36},
            {"color": [0, 0, 255], "hex": "#0000ff", "count": 3, "percentage": 27.27},
        ],
        "color_conf": {
            "slots": ["White", "Red", "Blue"],
            # int keys: a Map in the Web cache
            "preview": {"$int_keys": [[0, [250, 250, 250, 255]], [1, [220, 20, 20, 255]], [2, [20, 20, 220, 255]]]},
        },
        "preview_colors": None,
        "slot_names": None,
        "svg_hole_compensation_enabled": True,
        "selected_material_revisions": [{"directory_name": "Mat A", "revision": "r1"}],
        "lut_match_info": {"match_mode": "material_archive", "note": "fixture"},
    },
    "status_msg": "Preview fixture done",
}


def decode_inputs() -> tuple[dict, np.ndarray, str]:
    arrays = {}
    for name, spec in INPUTS["arrays"].items():
        arrays[name] = np.array(spec["data"], dtype=spec["dtype"]).reshape(spec["shape"])
    cache: dict[str, Any] = {}
    for key, value in INPUTS["metadata"].items():
        cache[key] = json.loads(json.dumps(value))
    cache["color_conf"]["preview"] = {k: v for k, v in INPUTS["metadata"]["color_conf"]["preview"]["$int_keys"]}
    for name in ("matched_rgb", "quantized_image", "mask_solid", "material_matrix", "preview_rgba", "height_identity_rgb"):
        cache[name] = arrays[name]
    return cache, arrays["display_image"], INPUTS["status_msg"]


def fake_generate_preview_cached(**kwargs):
    cache, display_image, status = decode_inputs()
    return display_image, cache, status


core_converter.generate_preview_cached = fake_generate_preview_cached


def fake_generate_segmented_glb(cache, output_path=None):
    raise NotImplementedError("generate_segmented_glb is not ported yet")


async_glb.generate_segmented_glb = fake_generate_segmented_glb

# ---------------------------------------------------------------- app

worker_calls: list[list[Any]] = []


class Pool:
    async def submit_timed(self, fn, *args):
        worker_calls.append(list(args))
        return fn(*args), {"queue_wait_s": 0.0, "worker_execution_s": 0.0, "result_delivery_s": 0.0}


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


def digest(array: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(array).tobytes()).hexdigest()


RANDOM_KEYS = {"preview_cache_revision", "glb_job_token", "request_id"}
TIME_KEYS = {"glb_started_at", "glb_completed_at"}


def norm(value: Any, aliases: Aliases, key: str | None = None) -> Any:
    if isinstance(value, np.ndarray):
        return {"$array": str(value.dtype), "shape": list(value.shape), "sha256": digest(value)}
    if key in RANDOM_KEYS and isinstance(value, str):
        return "<random>"
    if key in TIME_KEYS and isinstance(value, (int, float)):
        return "<time>"
    if isinstance(value, str) and ("/output/temp/" in value or "/output/" in value) and os.path.isabs(value):
        return aliases(value)
    if isinstance(value, str) and value.startswith("/api/files/"):
        return "<file>"
    if isinstance(value, dict):
        if any(not isinstance(k, str) for k in value):
            return {"$int_keys": [[k, norm(v, aliases)] for k, v in value.items()]}
        return {k: norm(v, aliases, k) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [norm(v, aliases) for v in value]
    if isinstance(value, set):
        return {"$set": sorted(norm(v, aliases) for v in value)}
    if isinstance(value, float) and not np.isfinite(value):
        return {"$float": str(value)}
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating,)):
        return float(value)
    return value


def norm_response(body: Any, session_id: str | None) -> Any:
    def walk(value: Any, key: str | None = None) -> Any:
        if key == "performance_timing" and isinstance(value, dict):
            return {"$keys": sorted(value)}
        if key in ("job_token", "request_id") and isinstance(value, str):
            return "<random>"
        if isinstance(value, str):
            if session_id and value == session_id:
                return "<session>"
            if value.startswith("/api/files/"):
                return "<file>"
            return value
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


def png_bytes(color=(10, 20, 30)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (2, 2), color).save(buf, format="PNG")
    return buf.getvalue()


def post_preview(form: dict, files: dict | None = None) -> tuple[int, Any]:
    if files is None:
        files = {"image": ("a.png", png_bytes(), "image/png")}
    response = client.post("/api/convert/preview", data=form, files=files)
    return response.status_code, response.json()


def decoded_layers(body: dict) -> list[dict]:
    out = []
    for layer in body.get("layers", []):
        file_id = layer["url"].rsplit("/", 1)[1]
        entry = registry.resolve(file_id)
        with Image.open(entry[0]) as image:
            rgba = np.asarray(image.convert("RGBA"))
            out.append({
                "layer_index": layer["layer_index"], "name": layer["name"], "mode": image.mode,
                "size": list(image.size), "rgba_sha256": digest(rgba), "filename": entry[1],
            })
    return out


# ---------------------------------------------------------------- cases

ARCHIVE = {"material_source": "material_archive", "material_backing_material_index": "0"}
cases: dict[str, Any] = {"inputs": INPUTS}

errors = []
for name, form, files in [
    ("bad_material_source", {"material_source": "bogus"}, None),
    ("dynamic_with_lut", {"material_dynamic_layer_count_enabled": "true"}, None),
    ("svg_ppm_step", {"svg_pixels_per_mm": "10.05"}, None),
    ("outline_width_low", {"outline_width": "0.1"}, None),
    ("regions_not_json", {"replacement_regions": "{"}, None),
    ("regions_not_list", {"replacement_regions": "{}"}, None),
    ("regions_bad_item", {"replacement_regions": "[{\"a\": 1}]"}, None),
    ("legacy_multi_without_names", {"source_kind": "legacy_multi"}, None),
    ("backing_out_of_range", {**ARCHIVE, "selected_materials": "[\"a\"]", "material_backing_material_index": "5"}, None),
    ("backing_without_materials", {**ARCHIVE, "material_backing_material_index": "2"}, None),
    ("backing_not_int", {**ARCHIVE, "material_backing_material_index": "x"}, None),
    ("dynamic_duplicates", {**ARCHIVE, "material_dynamic_layer_count_enabled": "true",
                            "selected_materials": "[\"A\", \"a \"]"}, None),
    ("unsupported_extension", ARCHIVE, {"image": ("a.txt", b"hello", "text/plain")}),
    ("unreadable_png", ARCHIVE, {"image": ("a.png", b"not a png", "image/png")}),
    ("project_lut_with_archive", ARCHIVE, {"image": ("a.png", png_bytes(), "image/png"),
                                          "project_lut": ("lut.npy", b"x", "application/octet-stream")}),
    ("missing_image", {}, {}),
    ("inner_outline_low", {"inner_outline_width": "0.4"}, None),
    ("inner_outline_inf", {"inner_outline_width": "inf"}, None),
    ("workshop_not_json", {"workshop_form_plan": "{"}, None),
    ("workshop_not_object", {"workshop_form_plan": "[1]"}, None),
    ("independent_backing_other_slot", {**ARCHIVE, "selected_materials": "[\"a\", \"b\"]",
                                        "material_backing_material_dir_name": "c"}, None),
    ("independent_backing_without_materials", {"material_source": "material_archive",
                                               "material_backing_material_dir_name": "c"}, None),
    ("hole_compensation_png", {**ARCHIVE, "svg_hole_compensation_enabled": "true"}, None),
    ("project_editor_damaged", ARCHIVE, {"image": ("a.png", png_bytes(), "image/png"),
                                         "project_editor": ("e.lumedit", b"x", "application/octet-stream")}),
]:
    status, body = post_preview(form, files)
    errors.append({"name": name, "form": form, "files": {k: [v[0], v[2]] for k, v in (files or {}).items()}
                   if files is not None else None, "status": status, "body": strip_validation(body)})
cases["preview_errors"] = errors
assert not store._store, "a failed preview left a session"

# A full preview through the original worker.
form = {**ARCHIVE, "selected_materials": "[\"Mat A\", \"Mat B\", \"Mat C\"]", "target_width_mm": "40.5",
        "quantize_colors": "48", "hue_weight": "0.25", "enable_smooth_vector_preview": "false"}
worker_calls.clear()
status, body = post_preview(form)
assert status == 200, body
session_id = body["session_id"]
aliases = Aliases()


def wait_for_glb(sid: str) -> dict[str, Any]:
    """The first answer that is not pending. The segmented GLB fails here, so it is an error."""
    deadline = time.time() + 20
    while True:
        answer = client.get(f"/api/convert/glb-status/{sid}")
        if answer.json().get("status") != "pending" or time.time() > deadline:
            return {"status": answer.status_code, "body": norm_response(answer.json(), sid)}
        time.sleep(0.05)


glb = wait_for_glb(session_id)
session = store.get(session_id)
cases["preview_ok"] = {
    "form": form,
    "status": status,
    "response": norm_response(body, session_id),
    "worker_args": norm(worker_calls[0], aliases),
    "session": {key: norm(value, aliases, key) for key, value in sorted(session.items())},
    "temp_files": [aliases(p) if os.path.isabs(p) else p for p in store.get_temp_file_paths(session_id)],
    "glb_status": glb,
}
# The backing has its own material, which is not one of the colour materials.
independent_form = {
    "material_source": "material_archive", "selected_materials": "[\"Mat A\", \"Mat B\"]",
    "material_backing_material_dir_name": "Mat C", "material_backing_material_index": "2",
    "enable_inner_outline": "true", "inner_outline_width": "1.5", "target_width_mm": "40.5",
}
worker_calls.clear()
status, body = post_preview(independent_form)
assert status == 200, body
wait_for_glb(body["session_id"])
other = store.get(body["session_id"])
cases["preview_independent_backing"] = {
    "form": independent_form,
    "status": status,
    "worker_args": norm(worker_calls[0], Aliases()),
    "session": {key: norm(other[key], Aliases(), key) for key in (
        "selected_materials", "material_backing_material_index", "material_backing_material_dir_name",
        "selected_material_revisions")},
}
layers = client.get(f"/api/convert/layer-images/{session_id}")
first = layers.json()
again = client.get(f"/api/convert/layer-images/{session_id}").json()
cases["layer_images_preview"] = {
    "status": layers.status_code,
    "response": norm_response(first, session_id),
    "decoded": decoded_layers(first),
    "again": norm_response(again, session_id),
    "again_decoded": decoded_layers(again),
}
groups = client.get(f"/api/convert/gradient-groups/{session_id}")
cases["gradient_groups_preview"] = {"status": groups.status_code, "response": norm_response(groups.json(), session_id)}

# glb-status and layer-images on hand-made sessions.
missing = "00000000-0000-0000-0000-000000000000"
small = {}
sid = store.create()
small["glb_status_unavailable"] = []
for changes in (
    {"glb_url": "/api/files/unknown"},
    {"glb_error": "3D preview cache is unavailable. Re-run preview before updating the 3D preview."},
    {"glb_error": "3D preview could not be updated. Re-run preview and try again."},
):
    store.put(sid, "preview_cache", {"glb_job_token": "token", **changes})
    r = client.get(f"/api/convert/glb-status/{sid}")
    small["glb_status_unavailable"].append({"cache": changes, "status": r.status_code, "body": norm_response(r.json(), sid)})
store.put(sid, "preview_cache", None)
small["glb_status_no_cache"] = norm_response(client.get(f"/api/convert/glb-status/{sid}").json(), sid)
small["glb_status_missing"] = {
    "status": client.get(f"/api/convert/glb-status/{missing}").status_code,
    "body": client.get(f"/api/convert/glb-status/{missing}").json(),
}
r = client.get(f"/api/convert/layer-images/{sid}")
small["layer_images_no_cache"] = {"status": r.status_code, "body": r.json()}
store.put(sid, "preview_cache", [1, 2])
r = client.get(f"/api/convert/layer-images/{sid}")
small["layer_images_not_dict"] = {"status": r.status_code, "body": r.json()}
store.put(sid, "preview_cache", {"target_w": 4})
r = client.get(f"/api/convert/layer-images/{sid}")
small["layer_images_no_color_conf"] = {"status": r.status_code, "body": r.json()}
cache, _display, _status = decode_inputs()
store.put(sid, "preview_cache", {"color_conf": cache["color_conf"], "mask_solid": cache["mask_solid"]})
r = client.get(f"/api/convert/layer-images/{sid}")
# A ValueError in the cache key is not handled: FastAPI answers 500 with a text body.
small["layer_images_no_matrix"] = {"status": r.status_code, "text": r.text}
store.put(sid, "preview_cache", {
    "color_conf": cache["color_conf"], "mask_solid": cache["mask_solid"],
    "material_matrix": cache["material_matrix"],
    "preview_colors": {"White": [1, 2, 3, 255], 2: [4, 5, 6, 255]}, "slot_names": ["White", "Red", "Blue", "Extra"],
})
r = client.get(f"/api/convert/layer-images/{sid}")
small["layer_images_memory"] = {"status": r.status_code, "response": norm_response(r.json(), sid),
                                "decoded": decoded_layers(r.json())}
r = client.get(f"/api/convert/layer-images/{missing}")
small["layer_images_missing"] = {"status": r.status_code, "body": r.json()}
r = client.get(f"/api/convert/gradient-groups/{sid}")
small["gradient_groups_none"] = {"status": r.status_code, "response": norm_response(r.json(), sid)}
cases["small"] = small

# build_preview_response_palette with ties: equal counts pick the smaller quantized colour.
tie_m = np.array([[[1, 1, 1], [1, 1, 1], [2, 2, 2], [2, 2, 2]]], dtype=np.uint8)
tie_q = np.array([[[9, 9, 9], [5, 5, 5], [7, 7, 7], [7, 7, 7]]], dtype=np.uint8)
tie_mask = np.array([[True, True, True, False]])
tie_palette = [
    {"hex": "#010101", "count": 2, "percentage": 50.5},
    {"hex": "#020202", "count": 1, "percentage": 25.25},
    {"hex": "#030303", "count": 0, "percentage": 0.0},
]
identity_palette = [
    {"hex": "#010101", "count": 3, "percentage": 60.0}, {"hex": "#020202", "count": 2, "percentage": 40.0},
]
identity_m = np.array([[[1, 1, 1], [1, 1, 1], [1, 1, 1], [2, 2, 2], [2, 2, 2]]], dtype=np.uint8)
identity_i = np.array([[[255, 0, 0], [0, 0, 9], [255, 0, 0], [2, 2, 2], [7, 7, 7]]], dtype=np.uint8)
identity_mask = np.array([[True, True, True, True, False]])
cases["palette_identity"] = {
    "matched_rgb": identity_m.ravel().tolist(), "height_identity_rgb": identity_i.ravel().tolist(),
    "mask_solid": identity_mask.astype(np.uint8).ravel().tolist(), "shape": list(identity_m.shape),
    "color_palette": identity_palette,
    "output": build_preview_response_palette({
        "matched_rgb": identity_m, "height_identity_rgb": identity_i, "mask_solid": identity_mask,
        "color_palette": identity_palette,
    }),
    "same": build_preview_response_palette({
        "matched_rgb": identity_m, "height_identity_rgb": identity_m.copy(), "mask_solid": identity_mask,
        "color_palette": identity_palette,
    }),
    "other_shape": build_preview_response_palette({
        "matched_rgb": identity_m, "height_identity_rgb": identity_i[:, :3], "mask_solid": identity_mask,
        "color_palette": identity_palette,
    }),
}
cases["palette"] = {
    "input": {
        "matched_rgb": tie_m.ravel().tolist(), "quantized_image": tie_q.ravel().tolist(),
        "mask_solid": tie_mask.astype(np.uint8).ravel().tolist(), "shape": list(tie_m.shape),
        "color_palette": tie_palette,
    },
    "output": build_preview_response_palette({
        "matched_rgb": tie_m, "quantized_image": tie_q, "mask_solid": tie_mask, "color_palette": tie_palette,
    }),
    "without_quantized": build_preview_response_palette({
        "matched_rgb": tie_m, "mask_solid": tie_mask, "color_palette": tie_palette,
    }),
}

# cleanup-session-files keeps the regeneration inputs.
r = client.post("/api/convert/cleanup-session-files", json={"session_id": session_id, "keep_file_ids": []})
cases["cleanup"] = {"status": r.status_code, "response": r.json(),
                    "remaining": [aliases(p) for p in store.get_temp_file_paths(session_id)]}

OUT.mkdir(parents=True, exist_ok=True)
save_json(OUT / "cases.json", cases)
write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with inputs made here",
               license="AGPL-3.0-only")
