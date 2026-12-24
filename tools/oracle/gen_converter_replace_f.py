# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for step F: POST /api/convert/similar-recipes (api/routers/converter/similar_recipes.py), and the
restore of an editor project into a preview of another size (api/editor_project.py, _project_checkpoint).

Run: tools/oracle/run.sh python tools/oracle/gen_converter_replace_f.py

For the other size, the fixed pipeline result is scaled up two times (np.repeat on both axes; "inputs_x2" in
cases.json), while target_width_mm stays the same.

Edits are made on the LUT session (as in steps B-D), then exported. The export is a gzip file: it is compared as the
JSON document inside it (``document``), not as gzip bytes. Then the export is restored into fresh sessions made by
the same preview, and the result is compared as in the other steps.

Two sessions are made as in gen_converter_replace_a.py (same inputs and seams). "lut" then gets the session fields
of a LUT preview (material_source "lut", lut_path of tests/fixtures/common/luts/rybw4.npy, color_mode
"4-Color (RYBW)"), so the material matrix follows the LUT rows of the new colours. "archive" keeps
material_source "material_archive" with archives that do not exist, so the material matrix is not changed.

A session is made through POST /api/convert/preview with the fixed pipeline result of this script (the same
seams as gen_converter_preview.py: generate_preview_cached returns the cache in inputs, the worker pool runs
worker_generate_preview in this process, generate_segmented_glb raises NotImplementedError). Then a fixed list
of requests runs in order on that session. After each request the threads that the routes started (the visible
region prewarm, the GLB job) are joined, so the order of events does not depend on timing.

Rules for the comparison (written before the Web code):
  - HTTP status codes and error ``detail`` must be equal. Request-validation 422 bodies keep only type, loc and
    msg.
  - Responses must be equal after normalisation: session ids -> "<session>", ``/api/files/<id>`` -> "<file>",
    timings -> their key list.
  - Every preview PNG that a response links to is compared as decoded RGBA pixels (SHA-256), with its file name.
  - After each request, the session fields in STATE_FIELDS are compared after the normalisation of
    gen_converter_preview.py (arrays -> dtype, shape, SHA-256; random revisions -> placeholders). The undo and
    redo stacks are compared as their lists of (kind, label). The preview cache is compared through
    CACHE_FIELDS (arrays as above, color_palette and color_layers as values).
JavaScript cannot tell 1 from 1.0: numbers are compared as values.
"""
from __future__ import annotations

import hashlib
import gzip
import io
import json
import re
import threading
import time
from typing import Any

import numpy as np
from PIL import Image

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import core.converter as core_converter  # noqa: E402
import api.routers.converter.async_glb as async_glb  # noqa: E402
from api.app import create_app  # noqa: E402
from api.dependencies import get_file_registry, get_session_store, get_worker_pool  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.routers.converter import router  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from api.preview_cache_artifacts import (  # noqa: E402
    get_preview_cache_metadata, hydrate_preview_cache, is_preview_cache_artifact_ref,
)

OUT = FIXTURES / "converter-replace-f"

# ---------------------------------------------------------------- inputs shared with the Web test

R, G, B, Wh = (255, 0, 0), (0, 200, 0), (0, 0, 255), (255, 255, 255)
LAYOUT = [
    "RRBBWWGG",
    "RRBBWWGG",
    "WWWWRRBB",
    "GGWWRRBB",
    "..WWGGGG",
    "..WWGGRR",
]
COLORS = {"R": R, "G": G, "B": B, "W": Wh, ".": (0, 0, 0)}
H, W, L = len(LAYOUT), len(LAYOUT[0]), 5
matched = np.array([[COLORS[c] for c in row] for row in LAYOUT], dtype=np.uint8)
mask = np.array([[c != "." for c in row] for row in LAYOUT], dtype=bool)
quantized = matched.astype(np.int16)
for y in range(H):
    for x in range(W):
        quantized[y, x] = np.clip(quantized[y, x] + ((x + y) % 3) * np.array([-3, 2, -1]), 0, 255)
quantized = quantized.astype(np.uint8)
material = np.zeros((H, W, L), dtype=np.int16)
for y in range(H):
    for x in range(W):
        for z in range(L):
            material[y, x, z] = (x + 2 * y + z) % 4 - 1
preview_rgba = np.zeros((H, W, 4), dtype=np.uint8)
preview_rgba[mask, :3] = matched[mask]
preview_rgba[mask, 3] = 255
display = np.zeros((H, W, 4), dtype=np.uint8)
display[..., :3] = matched
display[..., 3] = 200


def palette() -> list[dict]:
    total = int(mask.sum())
    out = []
    for name in "RGBW":
        rgb = COLORS[name]
        count = int((np.all(matched == rgb, axis=-1) & mask).sum())
        out.append({"color": list(rgb), "hex": "#%02x%02x%02x" % rgb, "count": count,
                    "percentage": round(100 * count / total, 2)})
    return out


def spec(array: np.ndarray) -> dict:
    return {"dtype": str(array.dtype), "shape": list(array.shape), "data": array.astype(np.int64).ravel().tolist()}


INPUTS: dict[str, Any] = {
    "arrays": {
        "matched_rgb": spec(matched), "quantized_image": spec(quantized), "mask_solid": spec(mask),
        "material_matrix": spec(material), "preview_rgba": spec(preview_rgba), "display_image": spec(display),
    },
    "metadata": {
        "target_w": W, "target_h": H, "target_width_mm": 40.5, "layer_height_mm": 0.08,
        "modeling_mode": "high-fidelity", "material_source": "material_archive", "color_mode": "4-Color (RYBW)",
        "quantize_colors": 48, "color_palette": palette(),
        "color_conf": {"slots": ["White", "Red", "Blue"],
                       "preview": {"$int_keys": [[0, [250, 250, 250, 255]], [1, [220, 20, 20, 255]],
                                                 [2, [20, 20, 220, 255]]]}},
        "preview_colors": None, "slot_names": None,
        "lut_match_info": {"match_mode": "material_archive", "note": "fixture"},
    },
    "status_msg": "Preview fixture done",
}
# gradient_region_id_map put into the session before the gradient cases: group 1 region 1 is the top-left
# red block, group 1 region 2 has no pixels, group 2 region 1 is the right half of row 4 and 5.
region_ids = np.zeros((H, W), dtype=np.uint32)
region_ids[0:2, 0:2] = 1 * 10000 + 1
region_ids[4:6, 4:8] = 2 * 10000 + 1
INPUTS["gradient_region_id_map"] = spec(region_ids)


def scaled_inputs(inputs: dict, factor: int) -> dict:
    out = __import__("copy").deepcopy(inputs)
    for name, s in inputs["arrays"].items():
        array = np.array(s["data"]).astype(s["dtype"]).reshape(s["shape"])
        out["arrays"][name] = spec(np.repeat(np.repeat(array, factor, axis=0), factor, axis=1))
    out["metadata"]["target_w"] = inputs["metadata"]["target_w"] * factor
    out["metadata"]["target_h"] = inputs["metadata"]["target_h"] * factor
    for entry in out["metadata"]["color_palette"]:
        entry["count"] *= factor * factor
    return out


ACTIVE = {"inputs": INPUTS}


def decode_inputs() -> tuple[dict, np.ndarray, str]:
    inputs = ACTIVE["inputs"]
    arrays = {name: np.array(s["data"]).astype(s["dtype"]).reshape(s["shape"]) for name, s in inputs["arrays"].items()}
    cache: dict[str, Any] = {k: v for k, v in inputs["metadata"].items()}
    cache = __import__("copy").deepcopy(cache)
    cache["color_conf"]["preview"] = {k: v for k, v in inputs["metadata"]["color_conf"]["preview"]["$int_keys"]}
    for name in ("matched_rgb", "quantized_image", "mask_solid", "material_matrix", "preview_rgba"):
        cache[name] = arrays[name]
    return cache, arrays["display_image"], inputs["status_msg"]


def fake_generate_preview_cached(**kwargs):
    cache, display_image, status = decode_inputs()
    return display_image, cache, status


core_converter.generate_preview_cached = fake_generate_preview_cached


def fake_generate_segmented_glb(cache, output_path=None):
    raise NotImplementedError("generate_segmented_glb is not ported yet")


async_glb.generate_segmented_glb = fake_generate_segmented_glb


class Pool:
    async def submit_timed(self, fn, *args):
        return fn(*args), {"queue_wait_s": 0.0, "worker_execution_s": 0.0, "result_delivery_s": 0.0}


store = SessionStore()
registry = FileRegistry()
app = FastAPI()
app.include_router(router)
# The answers to errors, as in the complete application.
app.exception_handlers.update(create_app().exception_handlers)
app.dependency_overrides[get_session_store] = lambda: store
app.dependency_overrides[get_file_registry] = lambda: registry
app.dependency_overrides[get_worker_pool] = lambda: Pool()
client = TestClient(app, raise_server_exceptions=False)

# ---------------------------------------------------------------- normalisation

STATE_FIELDS = [
    "editor_selection_mask", "editor_selection_revision", "editor_selection_content_generation",
    "selected_region_id", "selected_region_mask", "selected_region_masks", "selected_region_component_refs",
    "free_color_set", "editor_content_revision", "editor_commit_receipts", "visible_region_cache_generation",
    "region_replacement_count", "replacement_regions", "recipe_overrides", "preview_url",
    "global_replacement_base_matched_rgb", "global_replacement_base_material_matrix", "merge_map",
    "recipe_override_count",
]
CACHE_FIELDS = ["matched_rgb", "material_matrix", "quantized_image", "preview_rgba", "color_palette", "color_layers",
                "layer_height_mm", "lut_match_info", "preview_colors", "slot_names", "color_conf"]
RANDOM_KEYS = {"preview_cache_revision", "glb_job_token"}
TIME_KEYS = {"glb_started_at", "glb_completed_at", "updated_at", "created_at", "started_at"}


def digest(array: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(array).tobytes()).hexdigest()


GENERATED_IDS: dict[str, str] = {}


def generated_id(value: str) -> str:
    """Operation ids that the server makes (uuid4().hex) -> "<op0>", "<op1>"... in order of appearance."""
    if re.fullmatch(r"[0-9a-f]{32}", value):
        return GENERATED_IDS.setdefault(value, f"<op{len(GENERATED_IDS)}>")
    return value


def norm(value: Any, key: str | None = None) -> Any:
    if isinstance(value, str):
        value = generated_id(value)
    if isinstance(value, np.ndarray):
        return {"$array": str(value.dtype), "shape": list(value.shape), "sha256": digest(value)}
    if key in RANDOM_KEYS and isinstance(value, str):
        return "<random>"
    if key in TIME_KEYS and isinstance(value, (int, float)):
        return "<time>"
    if isinstance(value, str) and value.startswith("/api/files/"):
        return "<file>"
    if isinstance(value, dict):
        if any(not isinstance(k, str) for k in value):
            return {"$int_keys": [[k, norm(v)] for k, v in value.items()]}
        return {generated_id(k): norm(v, k) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [norm(v) for v in value]
    if isinstance(value, set):
        return {"$set": sorted(norm(v) for v in value)}
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, np.floating):
        return float(value)
    return value


def norm_response(body: Any, session_id: str) -> Any:
    def walk(value: Any, key: str | None = None) -> Any:
        if key == "performance_timing" and isinstance(value, dict):
            return {"$keys": sorted(value)}
        if isinstance(value, str):
            if value == session_id:
                return "<session>"
            if value.startswith("/api/files/"):
                return "<file>"
            return generated_id(value)
        if isinstance(value, dict):
            return {generated_id(k): walk(v, k) for k, v in value.items()}
        if isinstance(value, list):
            return [walk(v) for v in value]
        return value
    return walk(body)


def strip_validation(body: Any) -> Any:
    detail = body.get("detail") if isinstance(body, dict) else None
    if isinstance(detail, list):
        return {"detail": [{"type": d["type"], "loc": d["loc"], "msg": d["msg"]} for d in detail]}
    return body


def images(body: Any) -> list[dict]:
    """Decoded RGBA pixels of every /api/files/ URL in the body, in order of appearance."""
    urls: list[str] = []

    def walk(value: Any) -> None:
        if isinstance(value, str) and value.startswith("/api/files/"):
            urls.append(value)
        elif isinstance(value, dict):
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    walk(body)
    out = []
    for url in urls:
        entry = registry.resolve(url.rsplit("/", 1)[1])
        with Image.open(entry[0]) as image:
            out.append({"filename": entry[1], "mode": image.mode, "size": list(image.size),
                        "rgba_sha256": digest(np.asarray(image.convert("RGBA")))})
    return out


def join_threads() -> None:
    """Waits for the visible-region prewarm threads and for the GLB job of the main session."""
    for thread in threading.enumerate():
        if thread.name.startswith("visible-region-prewarm-"):
            thread.join(timeout=20)
    for sid in [globals().get("LUT"), globals().get("ARCH")]:
        deadline = time.time() + 20
        while sid and time.time() < deadline:
            if client.get(f"/api/convert/glb-status/{sid}").json().get("status") != "pending":
                break
            time.sleep(0.01)


def state(session_id: str) -> dict:
    session = store.get(session_id) or {}
    out = {key: norm(session.get(key), key) for key in STATE_FIELDS if key in session}
    for key in ("replacement_undo_stack", "replacement_redo_stack"):
        out[key] = [[entry.get("kind"), entry.get("label")] for entry in session.get(key) or []]
    cache = session.get("preview_cache")
    if isinstance(cache, dict):
        if is_preview_cache_artifact_ref(cache):
            loaded = get_preview_cache_metadata(cache)
            loaded.update(hydrate_preview_cache(cache, fields={f for f in CACHE_FIELDS if f in cache.get("fields", {})}))
            cache = loaded
        out["cache"] = {key: norm(cache.get(key), key) for key in CACHE_FIELDS if key in cache}
    return out


# ---------------------------------------------------------------- the requests

def png_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (2, 2), (10, 20, 30)).save(buf, format="PNG")
    return buf.getvalue()


FORM = {"material_source": "material_archive", "material_backing_material_index": "0",
        "selected_materials": "[\"Mat A\", \"Mat B\", \"Mat C\"]", "target_width_mm": "40.5",
        "quantize_colors": "48", "hue_weight": "0.25", "enable_smooth_vector_preview": "false"}


def new_session() -> str:
    response = TestClient(app).post("/api/convert/preview", data=FORM,
                                    files={"image": ("a.png", png_bytes(), "image/png")})
    assert response.status_code == 200, response.text
    return response.json()["session_id"]


LUT = new_session()
LUT_FIELDS = {"material_source": "lut", "lut_path": str(FIXTURES / "common" / "luts" / "rybw4.npy"),
              "color_mode": "4-Color (RYBW)"}
for key, value in LUT_FIELDS.items():
    store.put(LUT, key, value)
ARCH = new_session()
join_threads()
MISSING = "00000000-0000-0000-0000-000000000000"
EMPTY = store.create()
NAMES = {LUT: "lut", ARCH: "archive", EMPTY: "empty", MISSING: "missing"}
steps: list[dict] = []


def call(name: str, path: str, body: dict, session: str) -> dict:
    if "base_selection_revision" in body and body["base_selection_revision"] == "current":
        doc = client.get(f"/api/convert/selection/{session}").json()
        body = {**body, "base_selection_revision": doc["selection_revision"], "content_revision": doc["content_revision"]}
    response = client.post(path, json={**body, "session_id": session})
    join_threads()
    try:
        payload = response.json()
    except ValueError:
        payload = {"$text": response.text}
    steps.append({"name": name, "path": path, "body": body, "session": NAMES[session],
                  "status": response.status_code, "response": norm_response(strip_validation(payload), session),
                  "images": images(payload) if response.status_code == 200 else [],
                  "state": state(session) if session in (LUT, ARCH) else None})
    return payload


for session in (LUT, ARCH):
    store.put(session, "gradient_region_id_map", region_ids)
SR = "/api/convert/similar-recipes"
# A LUT preview records its layer count; the fixed result has none.
store.put(LUT, "color_layers", 5)

# similar-recipes
for name, body in [("lut_red", {"target_color": "#ff0000"}), ("lut_dark", {"target_color": "203040", "limit": 3}),
                   ("lut_no_predictive", {"target_color": "#00c800", "include_predictive": False, "limit": 48})]:
    call(name, SR, body, LUT)
call("archive_red", SR, {"target_color": "#ff0000"}, ARCH)
call("archive_limit_2", SR, {"target_color": "#7f7f7f", "limit": 2}, ARCH)
call("bad_colour", SR, {"target_color": "#12345"}, LUT)
call("limit_too_large", SR, {"target_color": "#123456", "limit": 49}, LUT)
call("no_cache", SR, {"target_color": "#123456"}, EMPTY)
call("missing_session", SR, {"target_color": "#123456"}, MISSING)
call("lut_after_detect", "/api/convert/region-detect", {"x": 4, "y": 2}, LUT)
call("lut_red_with_regions", SR, {"target_color": "#ff0000"}, LUT)
store.put(ARCH, "material_source", "lut")
call("lut_missing", SR, {"target_color": "#ff0000"}, ARCH)
store.put(ARCH, "material_source", "material_archive")

# editor project restored into a preview of twice the size
call("edit_replace", "/api/convert/replace-color", {"selected_color": "#0000ff", "replacement_color": "#00ff00"}, LUT)
call("edit_region", "/api/convert/region-replace", {"replacement_color": "#123456", "gradient_group_index": 2}, LUT)
detected = call("edit_detect", "/api/convert/region-detect", {"x": 6, "y": 0}, LUT)
call("edit_apply", "/api/convert/apply-recipe-override", {"recipe": [0, 1, 0, 1, 1], "color_layers": 5,
                                                         "layer_height_mm": 0.08, "region_ids": [detected["region_id"]]}, LUT)
call("edit_select", "/api/convert/selection/mutate", {"operation": "colors-set", "color_hexes": ["#123456"],
                                                      "base_selection_revision": "current"}, LUT)
payload = client.get(f"/api/convert/editor-project/{LUT}").content
INPUTS_X2 = scaled_inputs(INPUTS, 2)
ACTIVE["inputs"] = INPUTS_X2
# export_old.lumedit is the export of upstream ec3df716 (version 1 of the format). It is only read here.
for name, file, data in (("big", "export.lumedit", payload),
                         ("big_old", "export_old.lumedit", (OUT / "export_old.lumedit").read_bytes())):
    big = new_session()
    for key, value in LUT_FIELDS.items():
        store.put(big, key, value)
    NAMES[big] = name
    join_threads()
    response = client.post(f"/api/convert/editor-project/{big}/restore", data={"operation_id": f"restore-{name}"},
                           files={"file": ("edits.lumedit", data, "application/gzip")})
    join_threads()
    steps.append({"name": f"restore_resized_{name}", "session": name, "file": file, "status": response.status_code,
                  "response": norm_response(strip_validation(response.json()), big), "images": [], "state": state(big)})
    call(f"{name}_selection", "/api/convert/region-detect", {"x": 9, "y": 5}, big)
    call(f"{name}_undo", "/api/convert/replacement-history", {"action": "undo"}, big)

OUT.mkdir(parents=True, exist_ok=True)
(OUT / "export.lumedit").write_bytes(payload)
save_json(OUT / "cases.json", {"generator": "tools/oracle/gen_converter_replace_f.py", "inputs": INPUTS,
                               "inputs_x2": INPUTS_X2, "form": FORM,
                               "lut_fields": {**LUT_FIELDS, "lut_path": "common/luts/rybw4.npy"}, "steps": steps})
write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with inputs made here",
               license="AGPL-3.0-only")
print(len(steps), "steps")
for step in steps:
    print(step["name"].ljust(26), step["status"], str(step["response"])[:150])
