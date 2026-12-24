# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for GET /api/convert/relief-sidewall-layers, POST /api/convert/outline-frame
(api/routers/converter/relief.py), POST /api/convert/upload-cloisonne-wire-map and
DELETE /api/convert/cloisonne-wire-map (api/routers/converter/preview.py, wire_map_assets.py) @ e31d78c8.

Run: tools/oracle/run.sh python tools/oracle/gen_relief_wire_routes.py

The original router runs under FastAPI's TestClient with its own SessionStore and FileRegistry.

Rules for the comparison (written before the Web results were seen):
  - Status codes, error bodies and the Cache-Control header are equal (E).
  - relief-sidewall-layers: every field is equal; `rgba` and `cell_indices` are compared after decompression (E).
  - outline-frame: every field is equal; positions (float32 of mm) are within 1e-5 mm (N), as for
    core/outline_preview.py.
  - Wire maps: the response, the session fields and the pixels of the thumbnail are equal (E). The thumbnail of an SVG is
    only compared by its size, because svg-core tests compare the pixels.
"""
from __future__ import annotations

import base64
import hashlib
import io
import os
import zlib
from typing import Any

import numpy as np
from PIL import Image

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api.dependencies import get_file_registry, get_session_store  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.preview_cache_artifacts import externalize_preview_cache_to_artifacts  # noqa: E402
from api.routers.converter import router  # noqa: E402
from api.session_store import SessionStore  # noqa: E402

OUT = FIXTURES / "relief-wire-routes"
store = SessionStore()
registry = FileRegistry()
app = FastAPI()
app.include_router(router)
app.dependency_overrides[get_session_store] = lambda: store
app.dependency_overrides[get_file_registry] = lambda: registry
client = TestClient(app, raise_server_exceptions=False)

# ---------------------------------------------------------------- the preview cache

H, W, L = 6, 8, 5
rgb = np.zeros((H, W, 3), dtype=np.uint8)
rgb[:, :4] = (0xE8, 0x4C, 0x73)
rgb[:, 4:] = (0x20, 0xA0, 0x40)
mask = np.ones((H, W), dtype=bool)
mask[0, 0] = mask[3, 3] = False
material = np.ones((H, W, L), dtype=np.int16)
material[:, 4:] = [2, 2, 0, 1, 2]
ARRAYS = {"material_matrix": material, "mask_solid": mask, "matched_rgb": rgb}
METADATA: dict[str, Any] = {
    "layer_height_mm": 0.1, "slot_names": ["White", "Pink", "Green"], "material_source": "material_archive",
    "preview_colors": {"White": [250, 250, 250, 255], "Pink": [230, 80, 120, 255], "Green": [30, 160, 60, 255]},
    "color_conf": {}, "backing_color_id": 0, "pixel_scale": 0.5, "target_width_mm": 4.0, "target_w": W, "target_h": H,
}


def array_spec(array: np.ndarray) -> dict:
    return {"dtype": str(array.dtype), "shape": list(array.shape), "data": array.reshape(-1).astype(int).tolist()}


def session_with(kind: str | None, metadata: dict | None = None, session: dict | None = None) -> str:
    """kind: None (no preview), "artifact" (a manifest) or "memory" (the cache itself)."""
    sid = store.create()
    if kind is not None:
        cache = {**METADATA, **(metadata or {}), **{name: array.copy() for name, array in ARRAYS.items()}}
        if kind == "artifact":
            cache, paths = externalize_preview_cache_to_artifacts(cache)
            for path in paths:
                store.register_temp_file(sid, path)
        store.put(sid, "preview_cache", cache)
    for key, value in (session or {}).items():
        store.put(sid, key, np.array(value["data"], dtype=np.uint8).reshape(value["shape"])
                  if isinstance(value, dict) else value)
    return sid


def inflate(text: str) -> dict:
    data = zlib.decompress(base64.b64decode(text))
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def answer(r, sid: str) -> dict:
    body = r.json()
    if isinstance(body.get("detail"), list):
        body = {"detail": [{key: d[key] for key in ("type", "loc", "msg")} for d in body["detail"]]}
    if body.get("session_id") == sid:
        body["session_id"] = "<session>"
    for key in ("rgba", "cell_indices"):
        if key in body:
            body[key] = inflate(body[key])
    return {"status": r.status_code, "cache_control": r.headers.get("cache-control"), "body": body}


REVISION = {"editor_content_revision": 3}
walls = []
for name, kind, metadata, session, query in [
    ("artifact", "artifact", {}, REVISION, REVISION),
    ("memory", "memory", {}, REVISION, REVISION),
    ("requested_backing", "artifact", {}, {**REVISION, "material_backing_material_index": 1}, {**REVISION, "backing_slot": 2}),
    ("session_backing", "artifact", {}, {**REVISION, "material_backing_material_index": 1}, REVISION),
    ("lut_ignores_requested_backing", "artifact", {"material_source": "lut"}, REVISION, {**REVISION, "backing_slot": 2}),
    ("session_layer_height", "artifact", {"layer_height_mm": None}, {**REVISION, "layer_height_mm": 0.16}, REVISION),
    ("material_layer_height", "artifact", {"layer_height_mm": None},
     {**REVISION, "layer_height_mm": 0.16, "material_layer_height_mm": 0.12}, REVISION),
    ("bad_layer_height", "artifact", {"layer_height_mm": -1.0}, REVISION, REVISION),
    ("no_preview", None, {}, REVISION, REVISION),
    ("other_revision", "artifact", {}, REVISION, {"editor_content_revision": 2}),
    ("no_revision", "artifact", {}, REVISION, {}),
    ("negative_slot", "artifact", {}, REVISION, {**REVISION, "backing_slot": -1}),
    ("unknown_slot", "artifact", {}, REVISION, {**REVISION, "backing_slot": 9}),
]:
    sid = session_with(kind, metadata, session)
    walls.append({"name": name, "kind": kind, "metadata": metadata, "session": session, "query": query,
                  **answer(client.get(f"/api/convert/relief-sidewall-layers/{sid}", params=query), sid)})
walls.append({"name": "missing_session", "kind": "missing", "metadata": {}, "session": {}, "query": REVISION,
              **answer(client.get("/api/convert/relief-sidewall-layers/missing", params=REVISION), "missing")})

GRAY = array_spec((np.arange(H * W, dtype=np.uint8) * 5).reshape(H, W))
BASE = {**REVISION, "width": 1.0, "scale_x": 1.0, "scale_y": 1.0, "pitch": 0.1, "backing": 1.2, "optical": 0.5, "face": "down"}
outlines = []
for name, kind, metadata, session, changes in [
    ("artifact", "artifact", {}, REVISION, {}),
    ("memory", "memory", {}, REVISION, {}),
    ("inner_only", "artifact", {}, REVISION, {"enable_outline": False, "enable_inner_outline": True, "inner_outline_width": 0.5}),
    ("heights", "artifact", {}, REVISION, {"heights": {"#e84c73": 2.0, "#20a040": 1.6}}),
    ("empty_heights", "artifact", {}, REVISION, {"heights": {}}),
    ("heightmap", "memory", {}, {**REVISION, "heightmap_grayscale": GRAY}, {"heightmap_max": 3.0}),
    ("wire_up", "artifact", {}, REVISION, {"wire": 0.6, "face": "up"}),
    ("no_heightmap", "artifact", {}, REVISION, {"heightmap_max": 3.0}),
    ("too_wide", "artifact", {"pixel_scale": 0.005}, REVISION, {"width": 10.0}),
    ("no_preview", None, {}, REVISION, {}),
    ("other_revision", "artifact", {}, REVISION, {"editor_content_revision": 4}),
    ("bad_width", "artifact", {}, REVISION, {"width": 0.4}),
]:
    sid = session_with(kind, metadata, session)
    body = {**BASE, **changes}
    outlines.append({"name": name, "kind": kind, "metadata": metadata, "session": session, "request": body,
                     **answer(client.post(f"/api/convert/outline-frame/{sid}", json=body), sid)})
outlines.append({"name": "missing_session", "kind": "missing", "metadata": {}, "session": {}, "request": BASE,
                 **answer(client.post("/api/convert/outline-frame/missing", json=BASE), "missing")})

# ---------------------------------------------------------------- wire maps


def image_bytes(size: tuple[int, int], fmt: str, mode: str = "RGB") -> bytes:
    w, h = size
    data = (np.arange(w * h * len(mode), dtype=np.uint32) * 37 % 251).astype(np.uint8).reshape(h, w, len(mode))
    buf = io.BytesIO()
    Image.fromarray(data).save(buf, format=fmt)
    return buf.getvalue()


SVG = (b'<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60">'
       b'<path d="M5 5H70V50" fill="none" stroke="#000" stroke-width="2"/></svg>')
PNG = image_bytes((16, 12), "PNG", "RGBA")
FILES: dict[str, tuple[str, bytes, str]] = {
    "png": ("map.png", PNG, "image/png"),
    "upper_case": ("MAP.PNG", PNG, "image/png"),
    "bmp_other_ratio": ("map.bmp", image_bytes((20, 12), "BMP"), "image/bmp"),
    "svg": ("map.svg", SVG, "image/svg+xml"),
    "svg_by_type": ("map", SVG, "image/svg+xml"),
    "svg_external_image": ("map.svg", SVG.replace(b"<path", b'<image href="https://example.invalid/a.png"/><path'), "image/svg+xml"),
    "not_an_image": ("map.png", b"not an image", "image/png"),
    "other_format": ("map.jpg", PNG, "image/jpeg"),
    "gif": ("map.gif", PNG, "image/gif"),
    "no_extension": ("map", PNG, "image/png"),
    "hidden_name": (".png", PNG, "image/png"),
    "trailing_dot": ("map.", PNG, "image/png"),
    "folder": ("a/map.png", PNG, "image/png"),
    "backslash": ("a\\map.png", PNG, "image/png"),
    "transparent": ("map.png", b"", "image/png"),
}
_buf = io.BytesIO()
Image.new("RGBA", (16, 12), (0, 0, 0, 0)).save(_buf, format="PNG")
FILES["transparent"] = ("map.png", _buf.getvalue(), "image/png")

KEYS = ("path", "kind", "size", "filename", "thumbnail_url")


def wire_state(sid: str) -> dict:
    data = store.get(sid) or {}
    state = {}
    for key in KEYS:
        value = data.get(f"cloisonne_wire_map_{key}")
        if value is not None:
            state[key] = "<path>" if key == "path" else "<file>" if key == "thumbnail_url" else list(value) if key == "size" else value
    return state


def upload(sid: str, file: tuple[str, bytes, str]) -> dict:
    r = client.post("/api/convert/upload-cloisonne-wire-map", data={"session_id": sid}, files={"wire_map": file})
    body = r.json()
    result: dict[str, Any] = {"status": r.status_code, "body": body}
    if r.status_code == 200:
        path, filename = registry.resolve(body["thumbnail_url"].rsplit("/", 1)[1])
        with Image.open(path) as thumb:
            result["thumbnail"] = {"filename": filename, "mode": thumb.mode, "size": list(thumb.size),
                                   "sha256": hashlib.sha256(thumb.tobytes()).hexdigest()}
        body["thumbnail_url"] = "<file>"
    result["session"] = wire_state(sid)
    return result


uploads = [{"file": name, **upload(session_with("artifact"), file)} for name, file in FILES.items()]
sources = {}
sources["no_preview"] = upload(session_with(None), FILES["png"])
sources["missing_session"] = upload("missing", FILES["png"])
sources["matched_rgb"] = upload(session_with("artifact", {"target_w": None}), FILES["png"])
sources["too_large"] = upload(session_with("artifact"), ("map.png", bytes(64 * 1024 * 1024 + 1), "image/png"))

sid = session_with("artifact")
upload(sid, FILES["png"])
old = dict(store.get(sid))
upload(sid, FILES["bmp_other_ratio"])
old_thumbnail = old["cloisonne_wire_map_thumbnail_url"].rsplit("/", 1)[1]
now = dict(store.get(sid))
replaced = {"old_file": os.path.exists(old["cloisonne_wire_map_path"]), "old_thumbnail": registry.resolve(old_thumbnail) is not None,
            "session": wire_state(sid)}
r = client.delete(f"/api/convert/cloisonne-wire-map/{sid}")
again = client.delete(f"/api/convert/cloisonne-wire-map/{sid}")
gone = client.delete("/api/convert/cloisonne-wire-map/missing")
removed = {"status": r.status_code, "text": r.text, "again": again.status_code, "session": wire_state(sid),
           "file": os.path.exists(now["cloisonne_wire_map_path"]),
           "missing": {"status": gone.status_code, "body": gone.json()}}

save_json(OUT / "cases.json", {
    "cache": {"arrays": {name: array_spec(array) for name, array in ARRAYS.items()}, "metadata": METADATA},
    "walls": walls, "outlines": outlines,
    "files": {name: {"filename": f, "content_type": c, "bytes": list(b)} for name, (f, b, c) in FILES.items()},
    "uploads": uploads, "sources": sources, "replaced": replaced, "removed": removed,
})
write_manifest(OUT, source="tools/oracle/gen_relief_wire_routes.py: original routes of e31d78c8 under TestClient",
               license="AGPL-3.0-only (generated)")
print([(w["name"], w["status"]) for w in walls + outlines], [(u["file"], u["status"]) for u in uploads],
      {k: v["status"] for k, v in sources.items()}, replaced, removed)
