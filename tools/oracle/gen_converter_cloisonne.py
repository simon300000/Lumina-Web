# SPDX-License-Identifier: AGPL-3.0-only
"""Reference files of cloisonné through the routes, with the real workers.

Run: tools/oracle/run.sh python tools/oracle/gen_converter_cloisonne.py [name ...]

Each case is what the interface does: POST /api/convert/preview, for a custom wire map POST
/api/convert/upload-cloisonne-wire-map, then /generate, /generate-large-format or /generate-puzzle. /batch has no
session. The original application runs under FastAPI's TestClient. Only two things are replaced: the worker pool
calls the original worker functions here, and LUTManager.resolve_source_selection knows one LUT, "rybw4"
(tests/fixtures/common/luts/rybw4.npy). The images come from tests/fixtures/cloisonne_pipeline.

Rules for the comparison (written before the Web results were seen):
  - HTTP status codes, error details and responses must be equal after ``/api/files/<id>`` → "<file>",
    performance_timing → its key list, and absolute paths → "<path>".
  - The downloads must have the same entries in the same order. A .3mf in a ZIP is compared in the same way. PNG
    entries: decoded mode, size and pixels (SHA-256). Other entries: text, equal after the masks below. Geometry is
    therefore equal value by value.
  - The preview GLBs of /generate and of the items of /batch must have the same bytes.
With names, only these cases run, and nothing is written.
"""
from __future__ import annotations

import hashlib
import io
import os
import re
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any

from PIL import Image

from oracle_common import FIXTURES, deterministic, save_json, use_python_vector_mesher, write_manifest

deterministic()

from fastapi.testclient import TestClient  # noqa: E402

import api.workers.converter_workers as converter_workers  # noqa: E402
from api.app import create_app  # noqa: E402
from api.dependencies import get_file_registry, get_session_store, get_worker_pool  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from config import TEMP_DIR  # noqa: E402
from utils.lut_manager import LUTManager  # noqa: E402

OUT = FIXTURES / "converter-cloisonne"
IMAGES = FIXTURES / "cloisonne_pipeline"
os.makedirs(TEMP_DIR, exist_ok=True)
use_python_vector_mesher()

MASKS = [
    "the temporary upload names of item N of a batch → <imageN>: basename, stem, and in model names "
    "(\"<name>_Lumina_\") the stem without core.naming's temporary prefix",
    "the `source_file` in Metadata/model_settings.config → <source>",
    "the Title, CreationDate and ModificationDate metadata of a 3MF model → <masked>",
    "UUIDs (8-4-4-4-12 hex) → <uuidN>, numbered in order of first appearance in each 3MF package",
    "ZIP entry date/time fields (not recorded)",
]
TITLE_RE = re.compile(r'(<metadata name="(?:Title|CreationDate|ModificationDate)">)[^<]*')
SOURCE_RE = re.compile(r'(key="source_file" value=")[^"]*"')
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")

# ---------------------------------------------------------------- cases

# 4-colour LUT files without metadata are told apart by name (core/lut_merger._detect_4color_subtype).
LUT, LUT_SUFFIX = "common/luts/rybw4.npy", "_RYBW4.npy"
BASE = {"lut_name": "rybw4", "color_mode": "4-Color (RYBW)", "quantize_colors": 16}
WIRE = {"enable_cloisonne": True, "wire_width_mm": 0.64}
CUSTOM = {**WIRE, "cloisonne_wire_source": "custom"}
SINGLE = {"target_width_mm": 20.0}
TILED = {"target_width_mm": 40.0}
TILES = {"tile_width_mm": 20.0, "tile_height_mm": 20.0}
GRID = {"target_height_mm": 40.0, "sizing_mode": "grid", "rows": 2, "cols": 2}
OUTLINE = {"enable_outline": True, "outline_width": 1.5}
BATCH = {"lut_name": "rybw4", "color_mode": "4-Color (RYBW)", "quantize_colors": "16", "target_width_mm": "16",
         "enable_cloisonne": "true", "cloisonne_wire_width_mm": "0.64"}

LINES_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<path d="M10 50 H90 M50 10 V90 M50 20 L80 50 L50 80 L20 50 Z" fill="none" stroke="#000" stroke-width="2"/></svg>
"""
# route, image, params of the model; optional: wire_map (uploaded file), request (params around those of the model).
CASES: list[dict[str, Any]] = [
    {"name": "single_palette", "route": "generate", "image": "flower.png", "params": {**SINGLE, **WIRE}},
    {"name": "single_lineart_all", "route": "generate", "image": "lined.png", "params": {
        **SINGLE, **WIRE, **OUTLINE, "cloisonne_wire_source": "lineart", "enable_coating": True, "add_loop": True,
        "loop_pos": [10.0, 20.0]}},
    {"name": "single_structural_empty", "route": "generate", "image": "picture.png", "params": {
        **SINGLE, **WIRE, "wire_width_mm": 0.8, "cloisonne_wire_source": "structural", "cloisonne_fill_mode": "empty"}},
    {"name": "single_svg", "route": "generate", "image": "badge.svg", "params": {
        **SINGLE, **WIRE, "cloisonne_wire_source": "svg"}},
    {"name": "single_custom", "route": "generate", "image": "picture.png", "wire_map": "map.png",
     "params": {**SINGLE, **CUSTOM}},
    {"name": "single_custom_inverted", "route": "generate", "image": "flower.png", "wire_map": "map_dark.png",
     "params": {**SINGLE, **CUSTOM, "cloisonne_wire_map_invert": True, "cloisonne_enamel_mode": "flat"}},
    {"name": "single_custom_svg_map", "route": "generate", "image": "flower.png", "wire_map": "lines.svg",
     "params": {**SINGLE, **CUSTOM}},
    {"name": "single_custom_no_chamber", "route": "generate", "image": "flower.png", "wire_map": "badge.svg",
     "params": {**SINGLE, **CUSTOM}},
    {"name": "single_separate_project", "route": "generate", "image": "picture.png", "wire_map": "map.png",
     "params": {**SINGLE, **CUSTOM, "structure_mode": "Single-sided", "separate_backing": True,
                "backing_output": "separate_project"}},
    {"name": "batch_palette", "route": "batch", "images": ["flower.png", "picture.png"], "form": {}},
    {"name": "batch_lineart_outline", "route": "batch", "images": ["lined.png", "flower.png"], "form": {
        "cloisonne_wire_source": "lineart", "enable_outline": "true", "outline_width": "1.5"}},
    {"name": "batch_structural_empty", "route": "batch", "images": ["picture.png"], "form": {
        "cloisonne_wire_source": "structural", "cloisonne_fill_mode": "empty", "cloisonne_wire_width_mm": "0.8"}},
    {"name": "batch_svg", "route": "batch", "images": ["badge.svg"], "form": {"cloisonne_wire_source": "svg"}},
    {"name": "large_palette", "route": "generate-large-format", "image": "flower.png", "request": TILES,
     "params": {**TILED, **WIRE}},
    {"name": "large_lineart_outline_backing", "route": "generate-large-format", "image": "lined.png", "request": TILES,
     "params": {**TILED, **WIRE, **OUTLINE, "cloisonne_wire_source": "lineart", "separate_backing": True}},
    {"name": "large_custom", "route": "generate-large-format", "image": "picture.png", "wire_map": "map.png",
     "request": TILES, "params": {**TILED, **CUSTOM}},
    {"name": "large_custom_svg", "route": "generate-large-format", "image": "badge.svg", "wire_map": "map.png",
     "request": TILES, "params": {**TILED, **CUSTOM, **OUTLINE}},
    {"name": "puzzle_palette", "route": "generate-puzzle", "image": "flower.png", "request": GRID,
     "params": {**TILED, **WIRE}},
    {"name": "puzzle_lineart_backing", "route": "generate-puzzle", "image": "lined.png", "request": GRID,
     "params": {**TILED, **WIRE, "cloisonne_wire_source": "lineart", "separate_backing": True}},
    {"name": "puzzle_custom", "route": "generate-puzzle", "image": "picture.png", "wire_map": "map.png",
     "request": GRID, "params": {**TILED, **CUSTOM}},
    {"name": "puzzle_custom_irregular_outline", "route": "generate-puzzle", "image": "flower.png",
     "wire_map": "map.png", "request": {**GRID, "puzzle_style": "irregular", "seed": 7},
     "params": {**TILED, **CUSTOM, **OUTLINE}},
]

# ---------------------------------------------------------------- the application

upload_names: list[str] = []


class Pool:
    """Calls the worker functions here."""

    max_workers = 2

    async def submit(self, fn, *args, macos_runtime=None):
        if fn is converter_workers.worker_batch_convert_item:
            upload_names.append(os.path.basename(args[0]))
        return fn(*args)

    async def submit_timed(self, fn, *args, macos_runtime=None):
        return await self.submit(fn, *args), {
            "queue_wait_s": 0.0, "worker_execution_s": 0.0, "result_delivery_s": 0.0}


store = SessionStore()
registry = FileRegistry()


def make_client() -> TestClient:
    fd, lut_path = tempfile.mkstemp(suffix=LUT_SUFFIX, dir=TEMP_DIR)
    with os.fdopen(fd, "wb") as handle:
        handle.write((FIXTURES / LUT).read_bytes())
    LUTManager.resolve_source_selection = staticmethod(lambda **_: (lut_path, "rybw4"))
    app = create_app()
    app.dependency_overrides[get_session_store] = lambda: store
    app.dependency_overrides[get_file_registry] = lambda: registry
    app.dependency_overrides[get_worker_pool] = lambda: Pool()
    return TestClient(app, raise_server_exceptions=False)


def upload(name: str) -> tuple:
    data = LINES_SVG.encode() if name == "lines.svg" else (IMAGES / name).read_bytes()
    return name, data, "application/octet-stream"


# ---------------------------------------------------------------- normalisation


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def norm(value: Any, key: str | None = None) -> Any:
    if key == "performance_timing" and isinstance(value, dict):
        return {"$keys": sorted(value)}
    if isinstance(value, str):
        if value.startswith("/api/files/"):
            return "<file>"
        return "<path>" if os.path.isabs(value) else mask_uploads(value)
    if isinstance(value, dict):
        return {k: norm(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [norm(v) for v in value]
    return value


def mask_uploads(text: str) -> str:
    for name in upload_names:
        text = text.replace(name, f"<image{upload_names.index(name)}>")
    for index, name in enumerate(upload_names):
        text = text.replace(os.path.splitext(name)[0], f"<image{index}>")
    for index, name in enumerate(upload_names):
        stripped = re.sub(r"^tmp[a-zA-Z0-9]{4,12}_", "", os.path.splitext(name)[0])
        text = text.replace(f'"{stripped}_Lumina_', f'"<image{index}>_Lumina_')
    return text


def describe_package(data: bytes) -> list:
    uuids: dict[str, str] = {}

    def mask(match: re.Match) -> str:
        return uuids.setdefault(match.group(0).lower(), f"<uuid{len(uuids)}>")

    entries: list[dict[str, Any]] = []
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for info in archive.infolist():
            content, name = archive.read(info.filename), mask_uploads(info.filename)
            if name.endswith(".3mf"):
                entries.append({"name": name, "package": describe_package(content)})
            elif content[:4] == b"\x89PNG":
                with Image.open(io.BytesIO(content)) as image:
                    image.load()
                    entries.append({"name": name, "png": [
                        image.mode, image.width, image.height, digest(image.tobytes())]})
            else:
                text = SOURCE_RE.sub(r'\1<source>"', TITLE_RE.sub(r"\1<masked>", content.decode("utf-8")))
                text = UUID_RE.sub(mask, mask_uploads(text))
                entries.append({"name": name, "size": len(text), "sha256": digest(text.encode()),
                                "text": text if len(text) <= 2000 else None})
    return entries


def read(url: str) -> bytes:
    return Path(registry.resolve(url.rsplit("/", 1)[1])[0]).read_bytes()


# ---------------------------------------------------------------- run


def run(client: TestClient, case: dict[str, Any]) -> dict[str, Any]:
    upload_names.clear()
    record: dict[str, Any] = dict(case)
    if case["route"] == "batch":
        response = client.post("/api/convert/batch", data={**BATCH, **case["form"]},
                               files=[("images", upload(name)) for name in case["images"]])
    else:
        params = {**BASE, **case["params"]}
        form = {key: str(params[key]) for key in ("target_width_mm", *BASE)}
        preview = client.post("/api/convert/preview", data=form, files={"image": upload(case["image"])})
        assert preview.status_code == 200, preview.text
        sid = preview.json()["session_id"]
        if "wire_map" in case:
            wire_map = client.post("/api/convert/upload-cloisonne-wire-map", data={"session_id": sid},
                                   files={"wire_map": upload(case["wire_map"])})
            assert wire_map.status_code == 200, wire_map.text
            record["wire_map_response"] = norm(wire_map.json())
        body = params if case["route"] == "generate" else {**case["request"], "params": params}
        response = client.post(f"/api/convert/{case['route']}", json={"session_id": sid, "params": body})
    result = response.json()
    record.update(status=response.status_code, response=norm(result))
    if response.status_code == 200:
        record["file"] = describe_package(read(result["download_url"]))
        if case["route"] == "generate" and result.get("preview_3d_url"):
            glb = read(result["preview_3d_url"])
            record["glb"] = {"size": len(glb), "sha256": digest(glb)}
        if case["route"] == "batch":
            glbs = [read(item["url"]) for item in result["preview_items"]]
            record["glb"] = [{"size": len(glb), "sha256": digest(glb)} for glb in glbs]
    return record


def main() -> None:
    client = make_client()
    names = sys.argv[1:]
    records = []
    for case in CASES:
        if names and case["name"] not in names:
            continue
        deterministic()
        records.append(run(client, case))
        print(case["name"], records[-1]["status"], str(records[-1]["response"])[:300], flush=True)
    if names:
        return
    OUT.mkdir(parents=True, exist_ok=True)
    save_json(OUT / "cases.json", {
        "lut": LUT, "lut_suffix": LUT_SUFFIX, "base": BASE, "lines_svg": LINES_SVG, "batch": BATCH, "masks": MASKS, "cases": records})
    write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with tests/fixtures/cloisonne_pipeline",
                   license="AGPL-3.0-only")


# The vector branch starts helper processes with spawn, which import this script again.
if __name__ == "__main__":
    main()
