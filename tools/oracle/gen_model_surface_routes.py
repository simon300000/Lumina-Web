# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the model-surface routes (api/routers/converter/model_surface.py), the surface
fields of /api/convert/preview and /api/convert/generate with worker_generate_model_surface_overlay.

Run: tools/oracle/run.sh python tools/oracle/gen_model_surface_routes.py
Needs tests/fixtures/model_surface/core and tests/fixtures/common. Writes
tests/fixtures/model_surface/routes/routes.json.

The original converter router runs under FastAPI's TestClient with its own SessionStore and
FileRegistry; the worker pool calls the original workers in this process. The only replacement is
LUTManager.resolve_source_selection, which returns tests/fixtures/common/luts/rybw4.npy (there is no
LUT library here); the Web test replaces the same function.

Rules for the comparison (written before the Web results were seen):
  - status codes are equal; error details are equal;
  - responses are equal after normalisation: uploaded model ids -> "<model>", selection ids ->
    "<selection>", session ids -> "<session>", "/api/files/<id>" -> "<file>", timing objects -> their
    sorted keys, and the preview's large arrays/palette fields as listed in NORMALISED_KEYS;
  - the generated 3MF: level N for every mesh object (volume relative 1e-9, bounds 1e-9 mm,
    watertight, is_volume, face components, cavities, genus), and exactly equal object names,
    extruders, filament colours, filament types and the layer height.
"""
from __future__ import annotations

import io
import json
import re
import time
import xml.etree.ElementTree as ET
import zipfile
from typing import Any

import manifold3d as m3d
import numpy as np
import trimesh

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api.dependencies import get_file_registry, get_session_store, get_worker_pool  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.routers.converter import router  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from utils.lut_manager import LUTManager  # noqa: E402

OUT = FIXTURES / "model_surface" / "routes"
MODELS = FIXTURES / "model_surface" / "core" / "models"
LUT = FIXTURES / "common" / "luts" / "rybw4.npy"
COLOR_MODE = "4-Color (RYBW)"


@classmethod  # type: ignore[misc]
def fixed_source_selection(cls, **_kwargs):
    return str(LUT), "Test LUT"


LUTManager.resolve_source_selection = fixed_source_selection


class Pool:
    async def submit_timed(self, fn, *args):
        return fn(*args), {"queue_wait_s": 0.0, "worker_execution_s": 0.0, "result_delivery_s": 0.0}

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

# Large preview fields that belong to the raster preview (compared by rasterpipe/converterapi).
NORMALISED_KEYS = {"preview_url", "preview_3d_url", "glb_url", "layer_images", "color_palette",
                   "palette", "gradient_groups", "lut_colors"}


class Ids:
    def __init__(self) -> None:
        self.models: list[str] = []
        self.selections: list[str] = []
        self.sessions: list[str] = []


ids = Ids()


def norm(value: Any, key: str | None = None) -> Any:
    if key in {"performance_timing", "timing", "timings"} and isinstance(value, dict):
        return {"$keys": sorted(value)}
    if key in NORMALISED_KEYS and value is not None:
        return "<normalised>"
    if isinstance(value, str):
        if value in ids.models:
            return "<model>"
        if value in ids.selections:
            return "<selection>"
        if value in ids.sessions:
            return "<session>"
        if value.startswith("/api/files/"):
            return "<file>"
        return value
    if isinstance(value, dict):
        return {k: norm(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [norm(v) for v in value]
    return value


def record(response) -> dict:
    try:
        body = response.json()
    except ValueError:
        body = {"$text": response.text}
    if isinstance(body, dict):
        for key, bucket in (("model_file_id", ids.models), ("selection_id", ids.selections),
                            ("session_id", ids.sessions)):
            if isinstance(body.get(key), str) and body[key] not in bucket:
                bucket.append(body[key])
    detail = body.get("detail") if isinstance(body, dict) else None
    if isinstance(detail, list):
        # Request-validation 422 bodies keep type, loc and msg (as web/src/api/app.ts does).
        body = {"detail": [{"type": d["type"], "loc": d["loc"], "msg": d["msg"]} for d in detail]}
    return {"status": response.status_code, "body": norm(body)}


def upload(name: str, data: bytes | None = None) -> dict:
    payload = data if data is not None else (MODELS / name).read_bytes()
    return record(client.post("/api/convert/model-surface/upload",
                              files={"model": (name, payload, "application/octet-stream")}))


def stripes_png() -> bytes:
    from PIL import Image

    image = Image.new("RGB", (24, 16))
    for index, color in enumerate([(224, 48, 48), (48, 160, 64), (32, 64, 208), (240, 240, 240)]):
        for x in range(index * 6, index * 6 + 6):
            for y in range(16):
                image.putpixel((x, y), color)
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


# ---------------------------------------------------------------- 3MF summary (level N)

def manifold_genus(vertices, faces):
    solid = m3d.Manifold(m3d.Mesh64(np.array(vertices, np.float64), np.array(faces, np.uint64)))
    return int(solid.genus()) if solid.status() == m3d.Error.NoError else None, solid.status().name


def mesh_metrics(vertices, faces):
    mesh = trimesh.Trimesh(vertices, faces, process=False)
    parts = mesh.split(only_watertight=False)
    genus, status = manifold_genus(vertices, faces)
    return {
        "volume": float(mesh.volume),
        "is_watertight": bool(mesh.is_watertight),
        "is_volume": bool(mesh.is_volume),
        "bounds": np.asarray(mesh.bounds, dtype=np.float64).reshape(-1).tolist(),
        "components": len(parts),
        "cavities": int(sum(1 for part in parts if part.volume < 0)),
        "genus": genus,
        "manifold_status": status,
    }


VERTEX = re.compile(r'<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"\s*/>')
TRIANGLE = re.compile(r'<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"')
OBJECT = re.compile(r'<object id="(\d+)"[^>]*>(.*?)</object>', re.S)


def summarize_3mf(data: bytes) -> dict:
    archive = zipfile.ZipFile(io.BytesIO(data))
    meshes = []
    for name in sorted(n for n in archive.namelist() if n.endswith(".model")):
        text = archive.read(name).decode("utf-8")
        for object_id, body in OBJECT.findall(text):
            if "<mesh" not in body:
                continue
            vertices = np.array([[float(x), float(y), float(z)] for x, y, z in VERTEX.findall(body)])
            faces = np.array([[int(a), int(b), int(c)] for a, b, c in TRIANGLE.findall(body)], dtype=np.int64)
            meshes.append({"file": name, "id": int(object_id), **mesh_metrics(vertices, faces)})
    settings = ET.fromstring(archive.read("Metadata/model_settings.config"))
    objects = []
    for obj in settings.iter("object"):
        meta = {m.get("key"): m.get("value") for m in obj.findall("metadata")}
        parts = [{m.get("key"): m.get("value") for m in part.findall("metadata")
                  if m.get("key") in {"name", "extruder"}} for part in obj.findall("part")]
        objects.append({"name": meta.get("name"), "extruder": meta.get("extruder"), "parts": parts})
    project = json.loads(archive.read("Metadata/project_settings.config"))
    return {
        "meshes": meshes,
        "objects": objects,
        "filament_colour": project.get("filament_colour"),
        "filament_type": project.get("filament_type"),
        "layer_height": project.get("layer_height"),
    }


# ---------------------------------------------------------------- cases

def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "stripes.png").write_bytes(stripes_png())  # the artwork both sides upload
    cases: dict[str, Any] = {}
    cases["upload_open_box"] = upload("open_box.stl")
    cases["upload_unsupported"] = upload("model.ply", b"ply")
    cases["upload_garbage"] = upload("garbage.stl")
    cases["upload_ok"] = upload("cube_binary.stl")
    model_id = ids.models[0]
    second = client.post("/api/convert/model-surface/upload",
                             files={"model": ("cube.stl", (MODELS / "cube_binary.stl").read_bytes(), "x")}).json()
    del second  # a second upload only checks that ids differ; it is not recorded

    top = next(c for c in cases["upload_ok"]["body"]["surface_candidates"] if c["normal"][2] > 0.99)

    def select(body: dict) -> dict:
        return record(client.post("/api/convert/model-surface/select", json=body))

    cases["select_candidate"] = select({"model_file_id": model_id, "hit": {"candidate_id": top["id"]}})
    cases["select_face"] = select({"model_file_id": model_id, "hit": {"face_index": 3}})
    cases["select_unknown_model"] = select({"model_file_id": "nope", "hit": {"face_index": 0}})
    cases["select_bad_candidate"] = select({"model_file_id": model_id, "hit": {"candidate_id": "surface-x"}})
    cases["select_missing_face"] = select({"model_file_id": model_id, "hit": {}})
    cases["select_unavailable_candidate"] = select({"model_file_id": model_id, "hit": {"candidate_id": "surface-999"}})

    cases["select_tolerances"] = select({"model_file_id": model_id, "hit": {"face_index": 3},
                                         "angle_tolerance_deg": 7.123, "plane_tolerance_mm": 0.5})
    cases["select_disconnected"] = select({"model_file_id": model_id, "hit": {"face_index": 3},
                                           "include_same_plane_disconnected": True})
    cases["select_face_out_of_range"] = select({"model_file_id": model_id, "hit": {"face_index": 12}})
    cases["select_negative_face"] = select({"model_file_id": model_id, "hit": {"face_index": -1}})
    cases["select_not_strict"] = select({"model_file_id": model_id, "hit": {"face_index": "3"}})
    cases["select_bad_tolerances"] = select({"model_file_id": model_id, "hit": {"face_index": 3},
                                             "angle_tolerance_deg": 15.5, "plane_tolerance_mm": 0.0})

    def candidates(body: dict) -> dict:
        return record(client.post("/api/convert/model-surface/candidates", json=body))

    cases["candidates_default"] = candidates({"model_file_id": model_id})
    cases["candidates_unknown_model"] = candidates({"model_file_id": "nope"})
    cases["candidates_bad_tolerance"] = candidates({"model_file_id": model_id, "plane_tolerance_mm": 99.0})
    other = registry.register_path(session_id="other", path=str(MODELS / "cube_binary.stl"), filename="cube.stl")
    cases["candidates_other_purpose"] = candidates({"model_file_id": other})
    cases["select_other_purpose"] = select({"model_file_id": other, "hit": {"face_index": 3}})
    # A curved surface, a file with dropped faces, and shells that are joined for the selection.
    for name, label in (("wavy_small.obj", "wavy"), ("degenerate_faces.obj", "degenerate"),
                        ("overlap_cross.obj", "joined")):
        cases[f"upload_{label}"] = upload(name)
        other_id = ids.models[-1]
        cases[f"candidates_{label}"] = candidates({"model_file_id": other_id, "angle_tolerance_deg": 12.0,
                                                   "plane_tolerance_mm": 0.8})
        first = cases[f"candidates_{label}"]["body"]["surface_candidates"][0]["id"]
        cases[f"select_{label}_candidate"] = select({
            "model_file_id": other_id, "hit": {"candidate_id": first}, "angle_tolerance_deg": 12.0,
            "plane_tolerance_mm": 0.8})
        cases[f"select_{label}_faces"] = {
            str(face): select({"model_file_id": other_id, "hit": {"face_index": face}}) for face in (0, 1, 4, 5)}

    selection = client.post("/api/convert/model-surface/select",
                            json={"model_file_id": model_id, "hit": {"candidate_id": top["id"]}}).json()
    base_form = {
        "source_kind": "legacy_single", "lut_name": "Test LUT", "color_mode": COLOR_MODE,
        "target_width_mm": "12", "modeling_mode": "pixel", "quantize_colors": "8",
    }
    surface = {
        "surface_model_file_id": model_id,
        "surface_selection_json": json.dumps(selection["selection"]),
        "surface_footprint_json": json.dumps(selection["footprint"]),
        "surface_placement_json": json.dumps({"mode": "edge_to_edge"}),
    }

    def preview(form: dict) -> dict:
        return record(client.post("/api/convert/preview", data=form,
                                  files={"image": ("stripes.png", stripes_png(), "image/png")}))

    cases["preview_incomplete"] = preview({**base_form, "surface_model_file_id": model_id})
    cases["preview_unknown_model"] = preview({**base_form, **surface, "surface_model_file_id": "nope"})
    cases["preview_foreign_selection"] = preview({
        **base_form, **surface, "surface_selection_json": json.dumps({"face_indices": [0, 1]})})
    cases["preview_bad_placement"] = preview({**base_form, **surface, "surface_placement_json": "[1]"})
    cases["preview_ok"] = preview({**base_form, **surface,
                                   "surface_model_transform_json": json.dumps({"rotation_deg": {"z": 30}})})
    session_id = ids.sessions[-1]
    # Let the background GLB job settle, as a page would before generating.
    deadline = time.time() + 120
    while time.time() < deadline:
        glb = client.get(f"/api/convert/glb-status/{session_id}").json()
        if glb.get("status") != "pending":
            break
        time.sleep(0.1)
    session = store.get(session_id)
    cases["session_surface"] = norm({
        key: session.get(key) for key in (
            "surface_overlay_enabled", "surface_model_file_id", "surface_selection", "surface_footprint",
            "surface_placement", "surface_model_transform", "surface_target_width_mm", "surface_target_height_mm")
    })

    generated = client.post("/api/convert/generate", json={
        "session_id": session_id,
        "params": {"lut_name": "Test LUT", "target_width_mm": 12, "color_mode": COLOR_MODE, "modeling_mode": "pixel"},
    })
    cases["generate"] = record(generated)
    if generated.status_code == 200:
        file_id = generated.json()["download_url"].rsplit("/", 1)[1]
        path, _filename = registry.resolve(file_id)
        with open(path, "rb") as handle:
            cases["generate_3mf"] = summarize_3mf(handle.read())
    cases["generate_independent_backing"] = record(client.post("/api/convert/generate", json={
        "session_id": session_id,
        "params": {"lut_name": "Test LUT", "target_width_mm": 12, "color_mode": COLOR_MODE, "modeling_mode": "pixel",
                   "backing_output": "separate_project"},
    }))
    save_json(OUT / "routes.json", cases)
    write_manifest(OUT, source="generated by tools/oracle/gen_model_surface_routes.py from upstream e31d78c8",
                   license="AGPL-3.0-only (generated test data)")
    for name, value in cases.items():
        if isinstance(value, dict) and "status" in value:
            print(name, value["status"], json.dumps(value["body"])[:160], flush=True)


main()
