# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for step A of api/routers/converter/replace.py: source-color-pick, color-highlight,
region-detect, GET selection/{session_id}, POST selection/mutate, GET editor-commit/{session_id}/{operation_id},
free-colors and replacement-history.

Run: tools/oracle/run.sh python tools/oracle/gen_converter_replace_a.py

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
    redo stacks are compared as their lists of (kind, label).
JavaScript cannot tell 1 from 1.0: numbers are compared as values.
"""
from __future__ import annotations

import hashlib
import io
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

OUT = FIXTURES / "converter-replace-a"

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


def decode_inputs() -> tuple[dict, np.ndarray, str]:
    arrays = {name: np.array(s["data"]).astype(s["dtype"]).reshape(s["shape"]) for name, s in INPUTS["arrays"].items()}
    cache: dict[str, Any] = {k: v for k, v in INPUTS["metadata"].items()}
    cache = __import__("copy").deepcopy(cache)
    cache["color_conf"]["preview"] = {k: v for k, v in INPUTS["metadata"]["color_conf"]["preview"]["$int_keys"]}
    for name in ("matched_rgb", "quantized_image", "mask_solid", "material_matrix", "preview_rgba"):
        cache[name] = arrays[name]
    return cache, arrays["display_image"], INPUTS["status_msg"]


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
]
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
    sid = globals().get("SID")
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
    return out


# ---------------------------------------------------------------- the requests

def png_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (2, 2), (10, 20, 30)).save(buf, format="PNG")
    return buf.getvalue()


FORM = {"material_source": "material_archive", "material_backing_material_index": "0",
        "selected_materials": "[\"Mat A\", \"Mat B\", \"Mat C\"]", "target_width_mm": "40.5",
        "quantize_colors": "48", "hue_weight": "0.25", "enable_smooth_vector_preview": "false"}
response = TestClient(app).post("/api/convert/preview", data=FORM, files={"image": ("a.png", png_bytes(), "image/png")})
assert response.status_code == 200, response.text
SID = response.json()["session_id"]
join_threads()
MISSING = "00000000-0000-0000-0000-000000000000"
EMPTY = store.create()  # a session without a preview cache

steps: list[dict] = []


def call(name: str, method: str, path: str, body: Any = None, *, session: str = SID) -> dict:
    path = path.replace("{sid}", session)
    if isinstance(body, dict) and body.get("session_id") == "{sid}":
        body = {**body, "session_id": session}
    response = client.request(method, path, json=body) if body is not None else client.request(method, path)
    join_threads()
    try:
        payload = response.json()
    except ValueError:
        payload = {"$text": response.text}
    step = {"name": name, "method": method, "path": path.replace(session, "{sid}"), "body": body,
            "session": "main" if session == SID else "empty" if session == EMPTY else "missing",
            "status": response.status_code, "response": norm_response(strip_validation(payload), session),
            "images": images(payload) if response.status_code == 200 else [],
            "state": state(SID)}
    if isinstance(body, dict) and body.get("session_id") == session:
        step["body"] = {**body, "session_id": "{sid}"}
    steps.append(step)
    return payload


def selection() -> dict:
    return client.get(f"/api/convert/selection/{SID}").json()


# source-color-pick
for name, x, y, session in [("pick", 2, 0, SID), ("pick_background", 0, 5, SID), ("pick_out_of_bounds", 8, 0, SID),
                            ("pick_missing_session", 0, 0, MISSING), ("pick_no_cache", 0, 0, EMPTY)]:
    call(name, "POST", "/api/convert/source-color-pick", {"session_id": "{sid}", "x": x, "y": y}, session=session)
call("pick_negative", "POST", "/api/convert/source-color-pick", {"session_id": "{sid}", "x": -1, "y": 0})

# color-highlight
HL = "/api/convert/color-highlight"
call("highlight_one", "POST", HL, {"session_id": "{sid}", "color_hexes": ["#ff0000"]})
call("highlight_several", "POST", HL, {"session_id": "{sid}", "color_hexes": ["0000ff", "#bad", "#FFFFFF"]})
call("highlight_none_valid", "POST", HL, {"session_id": "{sid}", "color_hexes": ["#12"]})
call("highlight_bbox", "POST", HL, {"session_id": "{sid}", "color_hexes": ["#ff0000"], "region_bbox": [3, 1, 8, 4]})
call("highlight_bbox_outside", "POST", HL, {"session_id": "{sid}", "color_hexes": ["#ff0000"], "region_bbox": [0, 0, 9, 2]})
call("highlight_group_only", "POST", HL, {"session_id": "{sid}", "color_hexes": ["#ff0000"], "gradient_group_index": 1})
store.put(SID, "gradient_region_id_map", None)
call("highlight_no_region_map", "POST", HL,
     {"session_id": "{sid}", "color_hexes": ["#ff0000"], "gradient_group_index": 1, "gradient_region_index": 1})
store.put(SID, "gradient_region_id_map", region_ids)
call("highlight_region", "POST", HL,
     {"session_id": "{sid}", "color_hexes": ["#ff0000"], "gradient_group_index": 1, "gradient_region_index": 1})
call("highlight_region_empty_group_fallback", "POST", HL,
     {"session_id": "{sid}", "color_hexes": ["#ff0000", "#00c800"], "gradient_group_index": 1, "gradient_region_index": 2})
call("highlight_group_missing", "POST", HL,
     {"session_id": "{sid}", "color_hexes": ["#ff0000"], "gradient_group_index": 3, "gradient_region_index": 1})
call("highlight_empty_list", "POST", HL, {"session_id": "{sid}", "color_hexes": []})

# region-detect: the first click builds a single component, later ones use the prewarmed cache
RD = "/api/convert/region-detect"
call("detect_first", "POST", RD, {"session_id": "{sid}", "x": 4, "y": 2})
call("detect_preview", "POST", RD, {"session_id": "{sid}", "x": 1, "y": 3, "include_preview": True})
call("detect_background", "POST", RD, {"session_id": "{sid}", "x": 1, "y": 4})
call("detect_out_of_bounds", "POST", RD, {"session_id": "{sid}", "x": 2, "y": 6})
call("detect_no_cache", "POST", RD, {"session_id": "{sid}", "x": 0, "y": 0}, session=EMPTY)

# selection document and mutations
call("selection_get", "GET", "/api/convert/selection/{sid}")
call("selection_get_missing", "GET", "/api/convert/selection/{sid}", session=MISSING)
MU = "/api/convert/selection/mutate"


def mutate(name: str, **fields: Any) -> dict:
    doc = selection()
    body = {"session_id": "{sid}", "base_selection_revision": doc["selection_revision"],
            "content_revision": doc["content_revision"], **fields}
    return call(name, "POST", MU, body)


mutate("point_toggle", operation="point-toggle", x=0, y=0)
mutate("point_toggle_again_other", operation="point-toggle", x=5, y=2)
mutate("point_remove", operation="point-remove", x=0, y=0)
mutate("point_without_xy", operation="point-toggle")
mutate("point_background", operation="point-toggle", x=0, y=5)
mutate("same_color_toggle", operation="same-color-toggle", x=4, y=0)
mutate("same_color_remove_by_hex", operation="same-color-remove", color_hex="#ffffff")
mutate("colors_set", operation="colors-set", color_hexes=["#0000ff", "#00c800"])
mutate("colors_set_unchanged", operation="colors-set", color_hexes=["#0000ff", "#00c800"])
mutate("colors_set_without_list", operation="colors-set")
mutate("color_range_toggle", operation="color-range-toggle", x=2, y=0, color_tolerance=30.0)
mutate("color_range_without_tolerance", operation="color-range-toggle", x=2, y=0)
mutate("brush_add", operation="brush-add", brush_radius=1.0, brush_points=[{"x": 0, "y": 2}, {"x": 3, "y": 3}])
mutate("brush_strokes", operation="brush-add", brush_radius=0.5,
       brush_strokes=[[{"x": 6, "y": 5}], [{"x": 7, "y": 0}, {"x": 7, "y": 1}]])
mutate("brush_both", operation="brush-add", brush_radius=1.0, brush_points=[{"x": 0, "y": 0}],
       brush_strokes=[[{"x": 1, "y": 1}]])
mutate("gradient_region_set", operation="gradient-region-set", gradient_group_index=2, gradient_region_index=1)
mutate("gradient_group_set", operation="gradient-region-set", gradient_group_index=1)
mutate("gradient_missing_group", operation="gradient-region-set", gradient_group_index=5)
doc = selection()
call("mutate_stale_selection", "POST", MU, {"session_id": "{sid}", "operation": "clear",
                                             "base_selection_revision": doc["selection_revision"] + 1,
                                             "content_revision": doc["content_revision"]})
call("mutate_stale_content", "POST", MU, {"session_id": "{sid}", "operation": "point-toggle", "x": 0, "y": 0,
                                           "base_selection_revision": doc["selection_revision"],
                                           "content_revision": doc["content_revision"] + 1})
call("mutate_bad_operation", "POST", MU, {"session_id": "{sid}", "operation": "invert",
                                           "base_selection_revision": 0, "content_revision": 0})

# history of selections
HI = "/api/convert/replacement-history"
call("undo_selection", "POST", HI, {"session_id": "{sid}", "action": "undo", "operation_id": "undo-1"})
call("undo_selection_2", "POST", HI, {"session_id": "{sid}", "action": "undo"})
call("redo_selection", "POST", HI, {"session_id": "{sid}", "action": "redo"})
mutate("clear", operation="clear")
call("redo_after_new_entry", "POST", HI, {"session_id": "{sid}", "action": "redo", "operation_id": "redo-empty"})

# free colours and commit receipts
FC = "/api/convert/free-colors"
call("free_toggle", "POST", FC, {"session_id": "{sid}", "action": "toggle", "color_hexes": ["#FF0000", "00c800"],
                                 "operation_id": "free-1"})
call("free_toggle_again", "POST", FC, {"session_id": "{sid}", "action": "toggle", "color_hexes": ["ff0000", ""]})
call("free_replace", "POST", FC, {"session_id": "{sid}", "action": "replace", "color_hexes": ["#ABCDEF", "#"]})
call("free_replace_same", "POST", FC, {"session_id": "{sid}", "action": "replace", "color_hexes": ["abcdef"],
                                       "operation_id": "free-same"})
call("free_replay", "POST", FC, {"session_id": "{sid}", "action": "clear", "operation_id": "free-1"})
call("free_clear", "POST", FC, {"session_id": "{sid}", "action": "clear", "operation_id": "free-clear"})
call("free_missing_session", "POST", FC, {"session_id": "{sid}", "action": "clear"}, session=MISSING)
call("commit_status_free", "GET", "/api/convert/editor-commit/{sid}/free-1")
call("commit_status_undo", "GET", "/api/convert/editor-commit/{sid}/undo-1")
call("commit_status_failed", "GET", "/api/convert/editor-commit/{sid}/redo-empty")
call("commit_status_unknown", "GET", "/api/convert/editor-commit/{sid}/nothing")

# history of content edits (free colours): the preview is rendered again
call("undo_content", "POST", HI, {"session_id": "{sid}", "action": "undo", "operation_id": "undo-content"})
call("redo_content", "POST", HI, {"session_id": "{sid}", "action": "redo"})
call("commit_status_undo_content", "GET", "/api/convert/editor-commit/{sid}/undo-content")
undone = 0
for _ in range(40):
    response = client.post(HI, json={"session_id": SID, "action": "undo"})
    join_threads()
    if response.status_code != 200:
        break
    undone += 1
steps.append({"name": "undo_until_empty", "undone": undone, "state": state(SID)})
call("undo_empty", "POST", HI, {"session_id": "{sid}", "action": "undo"})
call("history_no_cache", "POST", HI, {"session_id": "{sid}", "action": "undo"}, session=EMPTY)

OUT.mkdir(parents=True, exist_ok=True)
save_json(OUT / "cases.json", {"generator": "tools/oracle/gen_converter_replace_a.py", "inputs": INPUTS,
                               "form": FORM, "steps": steps})
write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with inputs made here",
               license="AGPL-3.0-only")
print(len(steps), "steps")
for step in steps:
    print(step["name"].ljust(36), step.get("status"), str(step.get("response", step.get("undone")))[:110])
