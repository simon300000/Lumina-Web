# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for step E of api/routers/converter/replace.py: GET editor-project/{session_id} and
POST editor-project/{session_id}/restore (api/editor_project.py).

Run: tools/oracle/run.sh python tools/oracle/gen_converter_replace_e.py

Edits are made on the LUT session (as in steps B-D), then exported. Each export is saved as <name>.lumedit, a
ZIP file; the Web test compares the document and the arrays in it, not its bytes. Then the export is restored into fresh sessions made by
the same preview, and the result is compared as in the other steps.

export_old.lumedit and restore_*_old.lumedit are files of upstream ec3df716 (version 1 of the format). They are read
here and must never be written again: projects saved by older versions have to open.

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
import io
import json
import re
import threading
import time
from typing import Any
from zipfile import ZipFile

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

OUT = FIXTURES / "converter-replace-e"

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
EP = "/api/convert/editor-project/{sid}"

call("replace", "/api/convert/replace-color", {"selected_color": "#ff0000", "replacement_color": "#00ff00"}, LUT)
detected = call("detect", "/api/convert/region-detect", {"x": 0, "y": 2}, LUT)
call("region_replace", "/api/convert/region-replace", {"replacement_color": "#123456"}, LUT)
call("free", "/api/convert/free-colors", {"action": "toggle", "color_hexes": ["#123456"]}, LUT)
detected = call("detect_2", "/api/convert/region-detect", {"x": 6, "y": 0}, LUT)
call("apply", "/api/convert/apply-recipe-override", {"recipe": [0, 1, 0, 1, 1], "color_layers": 5, "layer_height_mm": 0.08,
                                                    "region_ids": [detected["region_id"]]}, LUT)
call("select", "/api/convert/selection/mutate", {"operation": "colors-set", "color_hexes": ["#0000ff"],
                                                 "base_selection_revision": "current"}, LUT)


def export(name: str, session: str, query: str = "") -> bytes | None:
    response = client.get(EP.replace("{sid}", session) + query)
    join_threads()
    entry = {"name": name, "session": NAMES[session], "query": query, "status": response.status_code,
             "headers": {k: response.headers.get(k) for k in ("content-type", "cache-control")}}
    if response.status_code == 200:
        entry["file"] = f"{name}.lumedit"
        PAYLOADS[entry["file"]] = response.content
    else:
        entry["response"] = response.json()
    steps.append(entry)
    return response.content if response.status_code == 200 else None


PAYLOADS: dict[str, bytes] = {}
payload = export("export", LUT)
session_doc = client.get(f"/api/convert/selection/{LUT}").json()
export("export_stale_content", LUT, "?editor_content_revision=99")
export("export_stale_selection", LUT, f"?selection_revision={session_doc['selection_revision'] + 3}")
export("export_current_revisions", LUT,
       f"?editor_content_revision={session_doc['editor_content_revision']}&selection_revision={session_doc['selection_revision']}")
export("export_no_cache", EMPTY)


def restore(name: str, session: str, data: bytes | str, operation_id: str) -> None:
    """Upload new bytes, or a saved file of the older upstream."""
    if isinstance(data, str):
        file, data = data, (OUT / data).read_bytes()
    else:
        file = "export.lumedit" if data == payload else f"{name}.lumedit"
        PAYLOADS[file] = data
    response = client.post(EP.replace("{sid}", session) + "/restore", data={"operation_id": operation_id},
                           files={"file": ("edits.lumedit", data, "application/gzip")})
    join_threads()
    try:
        body = response.json()
    except ValueError:
        body = {"$text": response.text}
    steps.append({"name": name, "session": NAMES.get(session, "fresh"), "operation_id": operation_id,
                  "file": file,
                  "status": response.status_code, "response": norm_response(strip_validation(body), session),
                  "images": [], "state": state(session) if session in store._store else None})


FRESH = new_session()
for key, value in LUT_FIELDS.items():
    store.put(FRESH, key, value)
NAMES[FRESH] = "fresh"
join_threads()
restore("restore", FRESH, payload, "restore-1")
restore("restore_again", FRESH, payload, "restore-2")
restore("restore_into_edited", LUT, payload, "restore-3")
FRESH2 = new_session()
for key, value in LUT_FIELDS.items():
    store.put(FRESH2, key, value)
NAMES[FRESH2] = "fresh2"
join_threads()
restore("restore_damaged", FRESH2, payload[: len(payload) // 2], "restore-4")
restore("restore_not_gzip", FRESH2, b"{}", "restore-5")


def changed(change: Any) -> bytes:
    """The export with another manifest."""
    out = io.BytesIO()
    with ZipFile(io.BytesIO(payload)) as source, ZipFile(out, "w") as target:
        for info in source.infolist():
            data = source.read(info)
            if info.filename == "manifest.json":
                document = json.loads(data)
                change(document)
                data = json.dumps(document).encode()
            target.writestr(info, data)
    return out.getvalue()


restore("restore_other_source", FRESH2, changed(lambda d: d["binding"].update(source_sha256="0" * 64)), "restore-6")
restore("restore_other_version", FRESH2, changed(lambda d: d.update(version=3)), "restore-7")
restore("restore_missing_session", MISSING, payload, "restore-8")
for number, name in enumerate(("damaged", "not_gzip", "other_source", "other_version"), 9):
    restore(f"restore_{name}_old", FRESH2, f"restore_{name}_old.lumedit", f"restore-{number}")
restore("restore_old", FRESH2, "export_old.lumedit", "restore-13")
call("undo_restored_old", "/api/convert/replacement-history", {"action": "undo"}, FRESH2)

OUT.mkdir(parents=True, exist_ok=True)
# The exports, and the uploaded bytes of each restore case, for the Web test.
for name, data in PAYLOADS.items():
    (OUT / name).write_bytes(data)
save_json(OUT / "cases.json", {"generator": "tools/oracle/gen_converter_replace_e.py", "inputs": INPUTS,
                               "form": FORM, "lut_fields": {**LUT_FIELDS, "lut_path": "common/luts/rybw4.npy"},
                               "steps": steps})
write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with inputs made here",
               license="AGPL-3.0-only")
print(len(steps), "steps")
for step in steps:
    print(step["name"].ljust(28), step["status"], str(step.get("response", ""))[:140])
