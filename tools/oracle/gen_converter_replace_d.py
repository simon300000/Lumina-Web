# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for step D of api/routers/converter/replace.py: predict-recipe, apply-recipe-override and
region-recipe; and the material-archive solver paths of replace-color (steps B) and region-requantize (step C).

Run: tools/oracle/run.sh python tools/oracle/gen_converter_replace_d.py

Material archives: tests/fixtures/material_solver/materials ("PLA Red", "PLA White"; made for the material solver
references), read only. The session "archive" selects them. Solver caches go to LUMINA_RUNTIME_CACHE_DIR in the
data directory of the run; the one cache built here (2 materials, 5 layers, 0.08 mm, white, grid 16) is copied to
tests/fixtures/converter-replace-d/solver_cache/ for the Web test. Dynamic layer-count recipes are not compared
here: their core (material_dynamic_layers) is ported by material-dynamic.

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
import re
import threading
import time
from types import SimpleNamespace
from typing import Any

import numpy as np
from PIL import Image

import os
import shutil

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

CACHE_DIR = DATA / "replace-d-cache"
os.environ["LUMINA_RUNTIME_CACHE_DIR"] = str(CACHE_DIR)
MATERIALS = FIXTURES / "material_solver" / "materials"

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

OUT = FIXTURES / "converter-replace-d"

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
                "layer_height_mm", "lut_match_info", "preview_colors", "slot_names", "color_conf", "glb_max_meshes"]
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
    for sid in [globals().get("LUT"), globals().get("ARCH"), globals().get("BACK")]:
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
BACK = new_session()
join_threads()
MISSING = "00000000-0000-0000-0000-000000000000"
EMPTY = store.create()
NAMES = {LUT: "lut", ARCH: "archive", BACK: "backing", EMPTY: "empty", MISSING: "missing"}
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
                  "state": state(session) if session in (LUT, ARCH, BACK) else None})
    return payload


import core.material_cache as material_cache  # noqa: E402
import core.material_lut_provider as provider  # noqa: E402
import core.material_lut_synthesis as synthesis  # noqa: E402

synthesis.MATERIALS_DIR = str(MATERIALS)
provider.MATERIALS_DIR = str(MATERIALS)
material_cache.MATERIALS_DIR = str(MATERIALS)
if CACHE_DIR.exists():
    shutil.rmtree(CACHE_DIR)
CACHE_DIR.mkdir(parents=True)
ARCHIVE_FIELDS = {"selected_materials": ["PLA Red", "PLA White"], "material_backing_material_index": 1}
for key, value in ARCHIVE_FIELDS.items():
    store.put(ARCH, key, value)
# Two colour materials, and a backing with its own material, which recipes cannot use.
BACKING_FIELDS = {"selected_materials": ["PLA Red", "PLA White"], "material_backing_material_dir_name": "own ids",
                  "material_backing_material_index": 2}
for key, value in BACKING_FIELDS.items():
    store.put(BACK, key, value)
for session in (LUT, ARCH, BACK):
    store.put(session, "gradient_region_id_map", region_ids)

PR, AP, RR = "/api/convert/predict-recipe", "/api/convert/apply-recipe-override", "/api/convert/region-recipe"
RD, HI, RC, RQ = ("/api/convert/region-detect", "/api/convert/replacement-history", "/api/convert/replace-color",
                  "/api/convert/region-requantize")

for session in (LUT, ARCH):
    n = NAMES[session]
    call(f"{n}_predict", PR, {"recipe": [0, 1, 0, 1, 1], "color_layers": 5, "layer_height_mm": 0.08}, session)
    call(f"{n}_predict_bottom", PR, {"recipe": [1, 1, 0, 0, 1], "layer_order": "Bottom2Top", "color_layers": 5,
                                     "layer_height_mm": 0.12}, session)
    call(f"{n}_apply_without_region", AP, {"recipe": [0, 1, 0, 1, 1], "color_layers": 5, "layer_height_mm": 0.08,
                                           "region_ids": ["nothing"]}, session)
    detected = call(f"{n}_detect", RD, {"x": 4, "y": 2}, session)
    rid = detected["region_id"]
    call(f"{n}_apply", AP, {"recipe": [0, 1, 0, 1, 1], "color_layers": 5, "layer_height_mm": 0.08, "region_ids": [rid],
                            "operation_id": f"{n}-ap1"}, session)
    call(f"{n}_region_recipe", RR, {"region_ids": [rid]}, session)
    call(f"{n}_region_recipe_bottom", RR, {"region_ids": [rid], "layer_order": "Bottom2Top"}, session)
    call(f"{n}_apply_out_of_range", AP, {"recipe": [0, 9, 0, 1, 1], "color_layers": 5, "layer_height_mm": 0.08,
                                         "region_ids": [rid]}, session)
    call(f"{n}_apply_virtual", AP, {"recipe": [2, 0, 1, 1, 0], "color_layers": 5, "layer_height_mm": 0.08,
                                    "region_ids": [rid], "virtual_materials": [{"name": "Teal", "hex": "#008080"}]},
         session)
    detected = call(f"{n}_detect_other", RD, {"x": 0, "y": 0}, session)
    call(f"{n}_apply_padded", AP, {"recipe": [1, 0, 1], "color_layers": 7, "layer_height_mm": 0.08,
                                   "region_ids": [detected["region_id"]]}, session)
    call(f"{n}_undo_apply", HI, {"action": "undo"}, session)
    call(f"{n}_redo_apply", HI, {"action": "redo"}, session)

# Material-archive colour replacement: no cache and 5 layers (MITM), then 12 layers (runtime), then a saved cache.
call("archive_replace_mitm", RC, {"selected_color": "#0000ff", "replacement_color": "#808080"}, ARCH)
store.put(ARCH, "material_layer_count", 12)
call("archive_replace_runtime", RC, {"selected_color": "#ffffff", "replacement_color": "#c08040"}, ARCH)
store.put(ARCH, "material_layer_count", 5)
store.put(ARCH, "material_grid_resolution", 16)
materials = synthesis.load_multiple_materials(["PLA Red", "PLA White"])
built = material_cache.build_material_solver_cache(materials, 5, 0.08, "white", grid_resolution=16)
material_cache.save_material_solver_cache(built)
call("archive_replace_cache", RC, {"selected_color": "#00c800", "replacement_color": "#204060"}, ARCH)
call("archive_requantize", RQ, {"targets": [{"gradient_group_index": 1, "gradient_region_index": 1},
                                            {"gradient_group_index": 2, "gradient_region_index": 1}],
                                "local_quantize_colors": 12, "operation_id": "rq-ok"}, ARCH)
call("archive_requantize_widened", RQ, {"targets": [{"gradient_group_index": 2, "gradient_region_index": 5}],
                                        "local_quantize_colors": 16}, ARCH)

# An independent backing takes the physical slot after the colour materials; virtual materials follow it, and regions
# share them. Recipes keep the channels of the editor, in which virtual materials follow the colour materials.
TEAL, CORAL = {"name": "Teal", "hex": "#008080"}, {"name": "Coral", "hex": "#ff7f50"}
SHEET = {"color_layers": 5, "layer_height_mm": 0.08}
call("backing_predict", PR, {"recipe": [0, 1, 0, 1, 1], **SHEET}, BACK)
call("backing_predict_virtual_top", PR, {"recipe": [3, 0, 1, 1, 2], **SHEET, "virtual_materials": [TEAL, CORAL]}, BACK)
call("backing_predict_virtual_below", PR, {"recipe": [1, 0, 2, 1, 1], **SHEET, "virtual_materials": [TEAL]}, BACK)
call("backing_predict_virtual_bottom", PR, {"recipe": [1, 0, 2, 1, 2], "layer_order": "Bottom2Top", **SHEET,
                                            "virtual_materials": [TEAL]}, BACK)
call("backing_predict_unknown_channel", PR, {"recipe": [1, 0, 3, 1, 1], **SHEET, "virtual_materials": [TEAL]}, BACK)
call("backing_predict_undeclared", PR, {"recipe": [2, 0, 0, 1, 1], **SHEET}, BACK)
white = call("backing_detect", RD, {"x": 4, "y": 2}, BACK)["region_id"]
call("backing_recipe_before", RR, {"region_ids": [white]}, BACK)
call("backing_apply", AP, {"recipe": [0, 1, 0, 1, 1], **SHEET, "region_ids": [white]}, BACK)
call("backing_apply_teal", AP, {"recipe": [2, 0, 1, 1, 0], **SHEET, "region_ids": [white], "virtual_materials": [TEAL]}, BACK)
red = call("backing_detect_red", RD, {"x": 0, "y": 0}, BACK)["region_id"]
call("backing_apply_shared", AP, {"recipe": [1, 2, 3], **SHEET, "region_ids": [red], "virtual_materials": [CORAL, TEAL]}, BACK)
call("backing_recipes", RR, {"region_ids": [white, red]}, BACK)
call("backing_recipes_bottom", RR, {"region_ids": [white, red], "layer_order": "Bottom2Top"}, BACK)
call("backing_apply_padded", AP, {"recipe": [1, 0, 1], "color_layers": 7, "layer_height_mm": 0.08,
                                  "region_ids": [red]}, BACK)
call("backing_apply_out_of_range", AP, {"recipe": [0, 2, 0, 1, 1], **SHEET, "region_ids": [red]}, BACK)
call("backing_apply_bad_hex", AP, {"recipe": [0, 2, 0, 1, 1], **SHEET, "region_ids": [red],
                                   "virtual_materials": [{"name": "Bad", "hex": "#12"}]}, BACK)
call("backing_undo", HI, {"action": "undo"}, BACK)
blue = call("lut_detect_blue", RD, {"x": 2, "y": 0}, LUT)["region_id"]
call("lut_apply_shared", AP, {"recipe": [5, 0, 4, 1, 0], **SHEET, "region_ids": [blue],
                              "virtual_materials": [CORAL, TEAL]}, LUT)

# api/recipe_override_resolution.py on these sessions: a client that sends recipes without their virtual materials.
from api.recipe_override_resolution import resolve_recipe_overrides  # noqa: E402

RESOLVED = []
for session in (LUT, ARCH, BACK):
    channels = 4 if session == LUT else 2
    for overrides in (None, [], [{"region_id": "unknown", "recipe": [channels, 0, channels + 1, 1, 0]}],
                      [{"region_id": "unknown", "recipe": [0, 1, 0, 1, 0]}]):
        RESOLVED.append({"session": NAMES[session], "recipe_overrides": overrides, "result": resolve_recipe_overrides(
            store.get(session), SimpleNamespace(recipe_overrides=overrides))})

# Copies of the saved solver cache, and what else the runs wrote to the cache directory.
SOLVER = OUT / "solver_cache"
if SOLVER.exists():
    shutil.rmtree(SOLVER)
SOLVER.mkdir(parents=True)
written = sorted(p.relative_to(CACHE_DIR).as_posix() for p in CACHE_DIR.rglob("*") if p.is_file())
for path in CACHE_DIR.rglob("*"):
    if path.is_file() and path.parent.name == "_solver_cache" and path.name.startswith("solver-"):
        shutil.copy(path, SOLVER / path.name)

OUT.mkdir(parents=True, exist_ok=True)
save_json(OUT / "cases.json", {"generator": "tools/oracle/gen_converter_replace_d.py", "inputs": INPUTS,
                               "form": FORM, "lut_fields": {**LUT_FIELDS, "lut_path": "common/luts/rybw4.npy"},
                               "archive_fields": ARCHIVE_FIELDS, "backing_fields": BACKING_FIELDS, "resolved": RESOLVED, "cache_files_written": written, "steps": steps})
write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with inputs made here",
               license="AGPL-3.0-only")
print(len(steps), "steps", written)
for step in steps:
    print(step["name"].ljust(32), step["status"], str(step["response"])[:120])
