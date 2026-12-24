# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for POST /api/convert/upload-heightmap and POST /api/convert/keychain-anchor
(api/routers/converter/preview.py, api/workers/keychain.py).

Run: tools/oracle/run.sh python tools/oracle/gen_heightmap_keychain_routes.py

The original router runs under FastAPI's TestClient with its own SessionStore and FileRegistry. The
worker pool runs the worker in this process. Each case writes a small preview cache to artifact files
(externalize_preview_cache_to_artifacts, as the preview route does) and stores the manifest in a session.

Rules for the comparison (written before the Web results were seen):
  - HTTP status codes and error ``detail`` must be equal (E); the temporary upload path in a detail is
    replaced by "<temp>" on both sides.
  - upload-heightmap: the response must be equal after ``/api/files/<id>`` → "<file>" (E, including
    every value of color_height_map); the decoded thumbnail pixels and the session fields
    heightmap_grayscale (SHA-256 of the pixels and the shape), heightmap_original_size,
    heightmap_max_relief_height and heightmap_color_height_map must be equal (E).
  - keychain-anchor: x and y within 1e-9 mm of the reference (N: the loop footprint uses sin/cos).
"""
from __future__ import annotations

import hashlib
import re
import io
from typing import Any

import numpy as np
import shapely
from PIL import Image

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api.dependencies import get_file_registry, get_session_store, get_worker_pool  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.preview_cache_artifacts import externalize_preview_cache_to_artifacts  # noqa: E402
from api.routers.converter import router  # noqa: E402
from api.session_store import SessionStore  # noqa: E402

OUT = FIXTURES / "heightmap-keychain"


class Pool:
    async def submit(self, fn, *args):
        return fn(*args)


store = SessionStore()
registry = FileRegistry()
app = FastAPI()
app.include_router(router)
app.dependency_overrides[get_session_store] = lambda: store
app.dependency_overrides[get_file_registry] = lambda: registry
app.dependency_overrides[get_worker_pool] = lambda: Pool()
client = TestClient(app, raise_server_exceptions=False)


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def array_spec(array: np.ndarray) -> dict:
    return {"dtype": str(array.dtype), "shape": list(array.shape), "data": array.reshape(-1).astype(int).tolist()}


def png(array: np.ndarray, mode: str | None) -> bytes:
    buf = io.BytesIO()
    (Image.fromarray(array) if mode is None else Image.fromarray(array, mode)).save(buf, format="PNG")
    return buf.getvalue()


def session_with(cache_spec: dict | None) -> str:
    """A session whose preview_cache is the artifact manifest of the given arrays and metadata."""
    sid = store.create()
    if cache_spec is None:
        return sid
    cache: dict[str, Any] = dict(cache_spec["metadata"])
    for name, spec in cache_spec["arrays"].items():
        cache[name] = np.array(spec["data"], dtype=spec["dtype"]).reshape(spec["shape"])
    ref, paths = externalize_preview_cache_to_artifacts(cache)
    for path in paths:
        store.register_temp_file(sid, path)
    store.put(sid, "preview_cache", ref)
    return sid


def response(r) -> dict:
    body = r.json()

    def walk(value: Any) -> Any:
        if isinstance(value, str) and value.startswith("/api/files/"):
            return "<file>"
        if isinstance(value, str):
            # The temporary upload path (absolute, random name) → "<temp>".
            return re.sub(r"/\S*/output/temp/\S+", "<temp>", value)
        if isinstance(value, dict):
            return {k: walk(v) for k, v in value.items()}
        if isinstance(value, list):
            return [walk(v) for v in value]
        if isinstance(value, bytes):
            raise TypeError(f"bytes in a response: {value[:40]!r}")
        return value
    return {"status": r.status_code, "body": walk(body)}


# ---------------------------------------------------------------- inputs

H, W = 6, 8
matched = np.zeros((H, W, 3), dtype=np.uint8)
matched[:, :4] = (255, 0, 0)
matched[:, 4:] = (0, 0, 255)
matched[0, :] = (255, 255, 255)
mask = np.ones((H, W), dtype=bool)
mask[5, 6:] = False
palette = [
    {"color": [255, 255, 255], "hex": "#FFFFFF", "count": 8},
    {"color": [255, 0, 0], "hex": "#ff0000", "count": 20},
    {"color": [0, 0, 255], "hex": "#0000ff", "count": 18},
    {"color": [0, 255, 0], "hex": "#00ff00", "count": 0},
]
HEIGHTMAP_CACHE = {
    "arrays": {"matched_rgb": array_spec(matched), "mask_solid": array_spec(mask)},
    "metadata": {"color_palette": palette, "modeling_mode": "high-fidelity"},
}

gray = (np.arange(10 * 13, dtype=np.uint32).reshape(10, 13) * 37 % 256).astype(np.uint8)
gray16 = (np.arange(6 * 8, dtype=np.uint32).reshape(6, 8) * 1361 % 65536).astype(np.uint16)
rgb = np.stack([gray, gray[::-1], np.flip(gray, 1)], axis=2)
big = (np.arange(300 * 220, dtype=np.uint32).reshape(300, 220) % 251).astype(np.uint8)
HEIGHTMAP_FILES = {
    "gray_10x13": ("hm.png", png(gray, "L"), "image/png"),
    "gray16_6x8": ("hm16.png", png(gray16, None), "image/png"),
    "rgb_10x13": ("rgb.png", png(rgb, "RGB"), "image/png"),
    "big_300x220": ("big.png", png(big, "L"), "image/png"),
    "broken": ("broken.png", b"not an image", "image/png"),
}

# Keychain: a raster body with a backing ring, and a vector body.
km = np.zeros((40, 60), dtype=bool)
km[8:32, 10:50] = True
km[14:26, 22:38] = False
backing = np.zeros((40, 60), dtype=bool)
backing[6:34, 8:52] = True
body = shapely.Polygon([(0, 0), (120, 0), (120, -80), (60, -110), (0, -80)], [[(40, -30), (80, -30), (60, -60)]])
wkb = np.frombuffer(shapely.to_wkb(body), dtype=np.uint8).copy()
KEYCHAIN_CACHES = {
    "raster": {
        "arrays": {"mask_solid": array_spec(km), "backing_mask": array_spec(backing)},
        "metadata": {"modeling_mode": "high-fidelity", "pixel_scale": 0.5, "target_width_mm": 30.0, "target_w": 60},
    },
    "raster_no_backing": {
        "arrays": {"mask_solid": array_spec(km)},
        "metadata": {"modeling_mode": "high-fidelity", "pixel_scale": 0, "target_width_mm": 45.0, "target_w": 60},
    },
    "vector": {
        "arrays": {"keychain_vector_body": array_spec(wkb)},
        "metadata": {"modeling_mode": "vector", "keychain_vector_mm_per_unit": 0.25, "pixel_scale": 0.1},
    },
    # A vector body with a raster preview: the centre of the preview mask is the origin.
    "vector_segmented": {
        "arrays": {"keychain_vector_body": array_spec(wkb), "mask_solid": array_spec(np.roll(km, 4, axis=1))},
        "metadata": {"modeling_mode": "vector", "keychain_vector_mm_per_unit": 0.25, "pixel_scale": 0.1,
                     "glb_renderer": "segmented"},
    },
    "vector_not_smooth": {
        "arrays": {"keychain_vector_body": array_spec(wkb), "mask_solid": array_spec(np.roll(km, 4, axis=1))},
        "metadata": {"modeling_mode": "vector", "keychain_vector_mm_per_unit": 0.25, "pixel_scale": 0.1,
                     "enable_smooth_vector_preview": False},
    },
    "raster_missing_field": {
        "arrays": {"backing_mask": array_spec(backing)},
        "metadata": {"modeling_mode": "high-fidelity", "pixel_scale": 0.5},
    },
    "tiny": {
        "arrays": {"mask_solid": array_spec(np.pad(np.ones((1, 1), dtype=bool), 3))},
        "metadata": {"modeling_mode": "high-fidelity", "pixel_scale": 0.01},
    },
}
PRESETS = ["top-center", "top-left", "top-right", "left-center", "right-center", "bottom-center"]
PROFILES = [
    {"width": 4.0, "length": 8.0, "hole": 2.5, "angle": 0.0},
    {"width": 6.5, "length": 12.0, "hole": 3.0, "angle": 37.5},
    {"width": 2.0, "length": 4.0, "hole": 1.0, "angle": -180.0},
    {"width": 4.0, "length": 8.0, "hole": 2.5, "angle": 0.0, "outline_width": 3.0},
]

# ---------------------------------------------------------------- runs

heightmap_runs = []
for name, upload in HEIGHTMAP_FILES.items():
    for relief in (2.0, 5.5, 0.05):
        sid = session_with(HEIGHTMAP_CACHE)
        r = client.post("/api/convert/upload-heightmap", data={"session_id": sid, "max_relief_height": str(relief)},
                        files={"heightmap": upload})
        run: dict[str, Any] = {"file": name, "max_relief_height": relief, **response(r)}
        if r.status_code == 200:
            thumb_url = r.json()["thumbnail_url"]
            path, _filename = registry.resolve(thumb_url.rsplit("/", 1)[1])
            with Image.open(path) as thumb:
                run["thumbnail"] = {"mode": thumb.mode, "size": list(thumb.size), "sha256": digest(thumb.tobytes())}
            data = store.get(sid)
            grid = np.ascontiguousarray(data["heightmap_grayscale"])
            run["session"] = {
                "heightmap_grayscale": {"shape": list(grid.shape), "sha256": digest(grid.tobytes())},
                "heightmap_original_size": list(data["heightmap_original_size"]),
                "heightmap_max_relief_height": data["heightmap_max_relief_height"],
                "heightmap_color_height_map": data["heightmap_color_height_map"],
            }
        heightmap_runs.append(run)

# The base thickness of color_height_map follows the layer height of the session, then the one of the cache.
layer_height_runs = []
for cache_height, session_height in ((None, None), (0.12, None), (0.12, 0.2)):
    metadata = {**HEIGHTMAP_CACHE["metadata"], **({"layer_height_mm": cache_height} if cache_height else {})}
    sid = session_with({**HEIGHTMAP_CACHE, "metadata": metadata})
    if session_height:
        store.put(sid, "layer_height_mm", session_height)
    r = client.post("/api/convert/upload-heightmap", data={"session_id": sid, "max_relief_height": "2.0"},
                    files={"heightmap": HEIGHTMAP_FILES["gray_10x13"]})
    layer_height_runs.append({"cache": cache_height, "session": session_height, **response(r)})

errors = {}
r = client.post("/api/convert/upload-heightmap", data={"session_id": "missing"},
                files={"heightmap": HEIGHTMAP_FILES["gray_10x13"]})
errors["missing_session"] = response(r)
sid = session_with(None)
r = client.post("/api/convert/upload-heightmap", data={"session_id": sid},
                files={"heightmap": HEIGHTMAP_FILES["gray_10x13"]})
errors["no_preview_cache"] = response(r)

keychain_runs = []
for name in KEYCHAIN_CACHES:
    sid = session_with(KEYCHAIN_CACHES[name])
    for profile in PROFILES:
        for preset in PRESETS:
            r = client.post("/api/convert/keychain-anchor", json={"session_id": sid, "preset": preset, **profile})
            keychain_runs.append({"cache": name, "profile": profile, "preset": preset, **response(r)})
sid = session_with(None)
r = client.post("/api/convert/keychain-anchor", json={"session_id": sid, "preset": "top-center", **PROFILES[0]})
errors["keychain_no_preview_cache"] = response(r)
r = client.post("/api/convert/keychain-anchor", json={"session_id": "missing", "preset": "top-center", **PROFILES[0]})
errors["keychain_missing_session"] = response(r)

save_json(OUT / "cases.json", {
    "heightmap_cache": HEIGHTMAP_CACHE,
    "heightmap_files": {name: {"filename": f, "content_type": c, "bytes": list(b)} for name, (f, b, c) in HEIGHTMAP_FILES.items()},
    "keychain_caches": KEYCHAIN_CACHES,
    "heightmap_runs": heightmap_runs,
    "layer_height_runs": layer_height_runs,
    "keychain_runs": keychain_runs,
    "errors": errors,
})
write_manifest(OUT, source="tools/oracle/gen_heightmap_keychain_routes.py: original routes under TestClient", license="AGPL-3.0-only (generated)")
print("heightmap", len(heightmap_runs), "keychain", len(keychain_runs),
      "statuses", sorted({run["status"] for run in heightmap_runs + keychain_runs}))
