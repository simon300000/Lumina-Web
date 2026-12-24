# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for dynamic layer-count sessions of api/routers/converter/replace.py: replace-color (which
re-solves with rebuild_dynamic_material_after_replacement), apply-recipe-override (which recomputes the benefit
curve), region-recipe and predict-recipe.

Run: tools/oracle/run.sh python tools/oracle/gen_converter_replace_dynamic.py

The archive session of step D (PLA Red, PLA White) is turned into a dynamic session: its preview cache is replaced
by one built here with upstream's rebuild_dynamic_material_after_replacement from the fixed preview (every solid
pixel changed, a matrix of the backing material), 5 to 7 layers. That cache is saved (dynamic_cache.npz and
"dynamic_cache" in cases.json), and the Web test installs the same cache instead of building its own.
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

import os
import shutil

from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz, write_manifest

CACHE_DIR = DATA / "replace-dynamic-cache"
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

OUT = FIXTURES / "converter-replace-dynamic"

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
                "layer_height_mm", "lut_match_info", "preview_colors", "slot_names", "color_conf",
                "material_dynamic_layer_info", "material_solver_info"]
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
                  "state": state(session) if session in (LUT, ARCH, BACK) else None})
    return payload


import core.material_cache as material_cache  # noqa: E402
import core.material_lut_provider as provider  # noqa: E402
import core.material_lut_synthesis as synthesis  # noqa: E402
from core.material_dynamic_replacement import rebuild_dynamic_material_after_replacement  # noqa: E402

synthesis.MATERIALS_DIR = str(MATERIALS)
provider.MATERIALS_DIR = str(MATERIALS)
material_cache.MATERIALS_DIR = str(MATERIALS)
if CACHE_DIR.exists():
    shutil.rmtree(CACHE_DIR)
CACHE_DIR.mkdir(parents=True)

DYNAMIC_FIELDS = {"selected_materials": ["PLA Red", "PLA White"], "material_backing_material_index": 1,
                  "material_dynamic_layer_count_enabled": True, "material_min_layer_count": 5,
                  "material_max_layer_count": 7, "material_delta_e00_tolerance": 0.5,
                  "material_layer_height_mm": 0.08}
for key, value in DYNAMIC_FIELDS.items():
    store.put(ARCH, key, value)

fixed, _display, _status = decode_inputs()
solid = np.asarray(fixed["mask_solid"], dtype=bool)
materials = synthesis.load_multiple_materials(["PLA Red", "PLA White"])
start = rebuild_dynamic_material_after_replacement(
    updated_rgb=np.asarray(fixed["quantized_image"], dtype=np.uint8).copy(), diff_mask=solid.copy(),
    target_rgb_map=np.asarray(fixed["quantized_image"], dtype=np.uint8), solid_mask=solid,
    material_matrix=np.full((H, W, 7), 1, dtype=np.int16), materials=materials, backing_material_index=1,
    layer_height_mm=0.08, substrate="white", min_layer_count=5, max_layer_count=7, delta_e00_tolerance=0.5,
)
DYNAMIC_ARRAYS = {"matched_rgb": start.matched_rgb, "material_matrix": start.material_matrix,
                  "quantized_image": start.target_rgb_map, "mask_solid": solid}
DYNAMIC_META = {"color_layers": 7, "layer_height_mm": 0.08, "material_source": "material_archive",
                "material_dynamic_layer_info": start.dynamic_layer_info, "material_solver_info": start.solver_info}
cache = dict(store.get(ARCH)["preview_cache"]) if not isinstance(store.get(ARCH)["preview_cache"], dict) or \
    "schema" not in store.get(ARCH)["preview_cache"] else None
from api.preview_cache_artifacts import get_preview_cache_metadata  # noqa: E402
base = get_preview_cache_metadata(store.get(ARCH)["preview_cache"]) if cache is None else cache
dynamic_cache = {k: v for k, v in base.items() if not isinstance(v, np.ndarray)}
dynamic_cache.update(DYNAMIC_META)
dynamic_cache.update(DYNAMIC_ARRAYS)
store.put(ARCH, "preview_cache", dynamic_cache)
store.put(ARCH, "gradient_region_id_map", region_ids)
NAMES[ARCH] = "dynamic"

RC, AP, RR, PR = ("/api/convert/replace-color", "/api/convert/apply-recipe-override", "/api/convert/region-recipe",
                  "/api/convert/predict-recipe")
HI, RD = "/api/convert/replacement-history", "/api/convert/region-detect"
call("predict", PR, {"recipe": [0, 1, 1, 0, 1], "color_layers": 5, "layer_height_mm": 0.08}, ARCH)
call("predict_too_long", PR, {"recipe": [0, 1, 1, 0, 1, 0, 1, 1], "color_layers": 8, "layer_height_mm": 0.08}, ARCH)
call("predict_wrong_length", PR, {"recipe": [0, 1, 1, 0, 1], "color_layers": 6, "layer_height_mm": 0.08}, ARCH)
call("replace", RC, {"selected_color": "#" + "".join(f"{v:02x}" for v in start.matched_rgb[0, 0]),
                     "replacement_color": "#808080"}, ARCH)
detected = call("detect", RD, {"x": 4, "y": 2}, ARCH)
call("region_recipe_before", RR, {"region_ids": [detected["region_id"]]}, ARCH)
call("apply", AP, {"recipe": [0, 1, 0, 0, 1, 1], "color_layers": 6, "layer_height_mm": 0.08,
                   "region_ids": [detected["region_id"]]}, ARCH)
call("region_recipe_after", RR, {"region_ids": [detected["region_id"]]}, ARCH)
call("region_recipe_bottom", RR, {"region_ids": [detected["region_id"]], "layer_order": "Bottom2Top"}, ARCH)
call("apply_virtual", AP, {"recipe": [0, 1, 2, 0, 1], "color_layers": 5, "layer_height_mm": 0.08,
                           "region_ids": [detected["region_id"]], "virtual_materials": [{"name": "Teal", "hex": "#008080"}]},
     ARCH)
call("apply_too_short", AP, {"recipe": [0, 1, 0], "color_layers": 3, "layer_height_mm": 0.08,
                             "region_ids": [detected["region_id"]]}, ARCH)
call("replace_after_apply", RC, {"selected_color": "#808080", "replacement_color": "#c0c0c0"}, ARCH)
call("undo", HI, {"action": "undo"}, ARCH)
call("redo", HI, {"action": "redo"}, ARCH)

# The same with a backing of its own material, which is not one of the colour materials.
BACKING_FIELDS = {**DYNAMIC_FIELDS, "material_backing_material_dir_name": "own ids", "material_backing_material_index": 2}
for key, value in BACKING_FIELDS.items():
    store.put(BACK, key, value)
three = synthesis.with_independent_backing(synthesis.load_multiple_materials(["PLA Red", "PLA White", "own ids"]), "own ids")
start = rebuild_dynamic_material_after_replacement(
    updated_rgb=np.asarray(fixed["quantized_image"], dtype=np.uint8).copy(), diff_mask=solid.copy(),
    target_rgb_map=np.asarray(fixed["quantized_image"], dtype=np.uint8), solid_mask=solid,
    material_matrix=np.full((H, W, 7), 2, dtype=np.int16), materials=three, backing_material_index=2,
    layer_height_mm=0.08, substrate="white", min_layer_count=5, max_layer_count=7, delta_e00_tolerance=0.5,
)
BACKING_ARRAYS = {"matched_rgb": start.matched_rgb, "material_matrix": start.material_matrix,
                  "quantized_image": start.target_rgb_map, "mask_solid": solid}
BACKING_META = {**DYNAMIC_META, "material_dynamic_layer_info": start.dynamic_layer_info,
                "material_solver_info": start.solver_info}
base = get_preview_cache_metadata(store.get(BACK)["preview_cache"])
store.put(BACK, "preview_cache", {**{k: v for k, v in base.items() if not isinstance(v, np.ndarray)},
                                  **BACKING_META, **BACKING_ARRAYS})
store.put(BACK, "gradient_region_id_map", region_ids)
NAMES[BACK] = "dynamic_backing"
call("backing_predict", PR, {"recipe": [0, 1, 1, 0, 1], "color_layers": 5, "layer_height_mm": 0.08}, BACK)
call("backing_predict_backing_channel", PR, {"recipe": [0, 1, 2, 0, 1], "color_layers": 5, "layer_height_mm": 0.08}, BACK)
call("backing_replace", RC, {"selected_color": "#" + "".join(f"{v:02x}" for v in start.matched_rgb[0, 0]),
                             "replacement_color": "#808080"}, BACK)
detected = call("backing_detect", RD, {"x": 4, "y": 2}, BACK)
call("backing_region_recipe_before", RR, {"region_ids": [detected["region_id"]]}, BACK)
call("backing_apply", AP, {"recipe": [0, 1, 0, 0, 1, 1], "color_layers": 6, "layer_height_mm": 0.08,
                           "region_ids": [detected["region_id"]]}, BACK)
call("backing_region_recipe_after", RR, {"region_ids": [detected["region_id"]]}, BACK)
call("backing_apply_backing_channel", AP, {"recipe": [0, 1, 2, 0, 1], "color_layers": 5, "layer_height_mm": 0.08,
                                           "region_ids": [detected["region_id"]]}, BACK)
call("backing_replace_after_apply", RC, {"selected_color": "#808080", "replacement_color": "#c0c0c0"}, BACK)
call("backing_undo", HI, {"action": "undo"}, BACK)

OUT.mkdir(parents=True, exist_ok=True)
save_npz(OUT / "dynamic_cache.npz", **DYNAMIC_ARRAYS)
save_npz(OUT / "backing_cache.npz", **BACKING_ARRAYS)
save_json(OUT / "cases.json", {"generator": "tools/oracle/gen_converter_replace_dynamic.py", "inputs": INPUTS,
                               "form": FORM, "lut_fields": {**LUT_FIELDS, "lut_path": "common/luts/rybw4.npy"},
                               "dynamic_fields": DYNAMIC_FIELDS, "dynamic_cache": norm(DYNAMIC_META),
                               "dynamic_cache_raw": DYNAMIC_META,
                               "backing_fields": BACKING_FIELDS, "backing_cache_raw": BACKING_META, "steps": steps})
write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with inputs made here",
               license="AGPL-3.0-only")
print(len(steps), "steps")
for step in steps:
    print(step["name"].ljust(24), step["status"], str(step["response"])[:200])
