# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for POST /api/convert/batch (api/routers/converter/generate.py)
and the batch worker (api/workers/converter_workers.py worker_batch_convert_item).

Run: tools/oracle/run.sh python tools/oracle/gen_converter_batch.py

The original router runs under FastAPI's TestClient with its own FileRegistry. LUTManager's
resolve_source_selection is replaced by one that knows a single LUT, "rybw4"
(tests/fixtures/common/luts/rybw4.npy in a temporary file whose name ends with the suffix that tells
the 4-colour variant apart), records its arguments and raises "LUT not found: <name>" otherwise.
The worker pool is a fake one (two workers) that records the arguments of every item, by parameter
name, and then, per input image (told apart by the SHA-256 of the uploaded bytes), either calls the
original worker_batch_convert_item ("real"), does that and then overwrites the returned sidecar
with invalid JSON ("bad_sidecar"), returns a result without a 3MF ("none"), or raises.
Native material selection is not replaced. The 3MF files are written by the original pipeline.

Rules for the comparison (written before the Web results were seen):
  - HTTP status codes and error ``detail`` must be equal. Request-validation 422 bodies keep only
    type, loc and msg.
  - Responses are equal after ``/api/files/<id>`` → "<file>" and the temporary upload names in
    preview_items[].filename → "<imageN>" (N = index of the upload).
  - Worker arguments are equal by name after normalisation: the uploaded image and the LUT → their
    aliases "<image>" and "<lut>", artifact_prefix → "batch-<run>-" (it must have that form),
    numbers by value. The uploaded file must hold the same bytes (SHA-256).
  - LUT source resolution must receive the same arguments.
  - Real worker results: the same keys; xy_bbox_mm and status_msg equal; the sidecar JSON equal
    with source_filename → "<imageN>"; the preview GLB present on both sides with the same bytes.
  - Registered downloads: same filename, TTL, lifecycle, public flag and owner kind (the part of
    the registry session id before ":"). 3MF packages: same entry names in the same order; PNG
    entries compared as decoded pixels; every other entry compared as text after masking (masked
    items are listed in MASKS below and in the Web test). Geometry is therefore equal value by
    value. GLB previews: same bytes.
The original route only writes a merged 3MF (and registers the single 3MFs when merging fails); it
has no ZIP output, so none is covered.
JavaScript cannot tell 1 from 1.0: numbers are compared as values.
"""
from __future__ import annotations

import hashlib
import inspect
import io
import json
import os
import re
import tempfile
import zipfile
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from oracle_common import DATA, FIXTURES, deterministic, save_json, use_python_vector_mesher, write_manifest

deterministic()

from fastapi.testclient import TestClient  # noqa: E402

import api.workers.converter_workers as converter_workers  # noqa: E402
from api.app import create_app  # noqa: E402
from api.dependencies import get_file_registry, get_session_store, get_worker_pool  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from config import TEMP_DIR  # noqa: E402
from utils.lut_manager import LUTManager  # noqa: E402

OUT = FIXTURES / "converter-batch"
# Diagnostic only (ORACLE_ENV="LUMINA_GLB_KERNEL=v1"): the GLB kernel of an installation without rasterio, which
# the Web follows. Written to the data directory, never to the fixtures.
if os.environ.get("LUMINA_GLB_KERNEL"):
    OUT = DATA / "converter-batch-glb-v1"
os.makedirs(TEMP_DIR, exist_ok=True)
use_python_vector_mesher()

# ---------------------------------------------------------------- inputs shared with the Web test

PALETTE = np.array([[255, 255, 255], [220, 20, 60], [250, 220, 0], [0, 60, 200]], dtype=np.uint8)


def pattern(h: int, w: int, shift: int, alpha: bool) -> np.ndarray:
    yy, xx = np.mgrid[0:h, 0:w]
    rgb = PALETTE[((xx // 6) + (yy // 5) + shift) % 4]
    if not alpha:
        return rgb
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[..., :3] = rgb
    rgba[..., 3] = 255
    rgba[: h // 3, : w // 3, 3] = 0  # a transparent corner
    return rgba


def png_bytes(array: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(array).save(buf, format="PNG")
    return buf.getvalue()


def svg_bytes(width: int, height: int, colors: list[str]) -> bytes:
    step = width / len(colors)
    rects = "".join(
        f'<rect x="{i * step:g}" y="0" width="{step:g}" height="{height}" fill="{c}"/>'
        for i, c in enumerate(colors)
    )
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}mm" height="{height}mm" '
            f'viewBox="0 0 {width} {height}">{rects}</svg>').encode()


IMAGES: dict[str, bytes] = {
    "a": png_bytes(pattern(18, 24, 0, False)),
    "b": png_bytes(pattern(20, 30, 1, True)),
    "c": png_bytes(pattern(28, 20, 2, False)),
    "v1": svg_bytes(20, 10, ["#ffffff", "#dc143c", "#0040c8"]),
    "v2": svg_bytes(12, 16, ["#fadc00", "#ffffff"]),
    "bad": b"not an image",
}
INPUTS: dict[str, Any] = {
    "images": {name: data.hex() for name, data in IMAGES.items()},
    "lut": "common/luts/rybw4.npy",
    # 4-colour LUT files without metadata are told apart by name (core/lut_merger._detect_4color_subtype).
    "lut_suffix": "_RYBW4.npy",
}
SHA_TO_IMAGE = {hashlib.sha256(data).hexdigest(): name for name, data in IMAGES.items()}
BASE_FORM: dict[str, Any] = {"lut_name": "rybw4", "color_mode": "4-Color (RYBW)", "target_width_mm": "6"}
MASKS = [
    "the temporary upload names of item N → <imageN>: basename, stem, and in model names (\"<name>_Lumina_\") the stem "
    "without core.naming's temporary prefix",
    "the 3MF name of each part (`source_file` in Metadata/model_settings.config), \"model-<random>.3mf\" → <source>",
    "the Title (a temporary name), CreationDate and ModificationDate metadata of a 3MF model → <masked>",
    "UUIDs (8-4-4-4-12 hex) → <uuidN>, numbered in order of first appearance in the package",
    "ZIP entry date/time fields (not recorded)",
]
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
SOURCE_RE = re.compile(r'(key="source_file" value=")[^"]*"')
TITLE_RE = re.compile(r'(<metadata name="(?:Title|CreationDate|ModificationDate)">)[^<]*')


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def temp_file(data: bytes, suffix: str) -> str:
    fd, path = tempfile.mkstemp(suffix=suffix, dir=TEMP_DIR)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    return path


LUT_PATH = temp_file((FIXTURES / INPUTS["lut"]).read_bytes(), INPUTS["lut_suffix"])
lut_calls: list[dict] = []


def fake_resolve_source_selection(**kwargs: Any) -> tuple[str, str]:
    lut_calls.append(kwargs)
    if kwargs.get("source_kind") == "legacy_single" and kwargs.get("lut_name") == "rybw4":
        return LUT_PATH, "rybw4"
    raise ValueError(f"LUT not found: {kwargs.get('lut_name')}")


LUTManager.resolve_source_selection = staticmethod(fake_resolve_source_selection)

# ---------------------------------------------------------------- fake pool

WORKER_SIGNATURE = inspect.signature(converter_workers.worker_batch_convert_item)
worker_calls: list[dict] = []
worker_results: list[dict] = []
upload_names: dict[str, str] = {}  # image key → temporary upload basename
MODES: dict[str, Any] = {}


def fake_worker(*args: Any) -> dict:
    arguments = dict(WORKER_SIGNATURE.bind(*args).arguments)
    image_path = arguments["image_path"]
    data = Path(image_path).read_bytes()
    image = SHA_TO_IMAGE[digest(data)]
    upload_names[image] = os.path.basename(image_path)
    worker_calls.append({"image": image, "image_sha256": digest(data), "args": arguments})
    mode = MODES.get(image, "real")
    if mode in ("real", "bad_sidecar"):
        result = converter_workers.worker_batch_convert_item(*args)
        # The route deletes these files: describe them now.
        glb = result.get("preview_glb_path")
        sidecar = result.get("metadata_sidecar_path")
        worker_results.append({
            "image": image, "result": dict(result),
            "glb": None if not glb else {"sha256": digest(Path(glb).read_bytes())},
            "sidecar_text": None if not sidecar else Path(sidecar).read_text(encoding="utf-8"),
        })
        if mode == "bad_sidecar" and result.get("metadata_sidecar_path"):
            Path(result["metadata_sidecar_path"]).write_text("not json", encoding="utf-8")
        return result
    if mode == "none":
        return {"threemf_path": None, "preview_glb_path": None, "metadata_sidecar_path": None,
                "xy_bbox_mm": (0.0, 0.0), "status_msg": "boom"}
    raise mode


class Pool:
    max_workers = 2

    async def submit(self, fn, *args):
        assert fn is converter_workers.worker_batch_convert_item
        return fake_worker(*args)


registry = FileRegistry()
app = create_app()
app.dependency_overrides[get_session_store] = lambda: SessionStore()
app.dependency_overrides[get_file_registry] = lambda: registry
app.dependency_overrides[get_worker_pool] = lambda: Pool()
client = TestClient(app, raise_server_exceptions=False)

# ---------------------------------------------------------------- normalisation


def image_masks(order: list[str]) -> list[tuple[str, str]]:
    """(temporary name, placeholder) pairs, basenames before stems."""
    pairs = []
    for index, image in enumerate(order):
        name = upload_names.get(image)
        if name:
            pairs.append((name, f"<image{index}>"))
    for index, image in enumerate(order):
        name = upload_names.get(image)
        if name:
            pairs.append((os.path.splitext(name)[0], f"<image{index}>"))
    for index, image in enumerate(order):
        name = upload_names.get(image)
        if name:
            stripped = re.sub(r"^tmp[a-zA-Z0-9]{4,12}_", "", os.path.splitext(name)[0])
            pairs.append((f'"{stripped}_Lumina_', f'"<image{index}>_Lumina_'))
    return pairs


def mask_text(text: str, pairs: list[tuple[str, str]]) -> str:
    for old, new in pairs:
        text = text.replace(old, new)
    return text


def norm_args(arguments: dict) -> dict:
    out: dict[str, Any] = {}
    for key in sorted(arguments):
        value = arguments[key]
        if key == "image_path":
            value = "<image>"
        elif key == "lut_path":
            value = "<lut>" if value == LUT_PATH else value
        elif key == "artifact_prefix":
            value = "batch-<run>-" if re.fullmatch(r"batch-[0-9a-f]{32}-", value) else value
        elif isinstance(value, tuple):
            value = list(value)
        out[key] = value
    return out


def norm_response(body: Any, pairs: list[tuple[str, str]]) -> Any:
    def walk(value: Any, key: str | None = None) -> Any:
        if isinstance(value, str) and value.startswith("/api/files/"):
            return "<file>"
        if key == "filename" and isinstance(value, str):
            return mask_text(value, pairs)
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


def describe_png(data: bytes) -> list:
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        return [image.mode, image.width, image.height, digest(image.tobytes())]


def describe_package(data: bytes, pairs: list[tuple[str, str]]) -> list:
    uuids: dict[str, str] = {}

    def mask(match: re.Match) -> str:
        found = match.group(0).lower()
        if found not in uuids:
            uuids[found] = f"<uuid{len(uuids)}>"
        return uuids[found]

    entries = []
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for info in archive.infolist():
            content = archive.read(info.filename)
            if content[:4] == b"\x89PNG":
                entries.append({"name": info.filename, "png": describe_png(content)})
                continue
            text = TITLE_RE.sub(r"\1<masked>", SOURCE_RE.sub(r'\1<source>"', content.decode("utf-8")))
            text = UUID_RE.sub(mask, mask_text(text, pairs))
            entries.append({"name": info.filename, "size": len(text), "sha256": digest(text.encode()),
                            "text": text if len(text) <= 20000 else None})
    return entries


def file_info(url: str, pairs: list[tuple[str, str]]) -> dict:
    file_id = url.rsplit("/", 1)[1]
    entry = registry.get_entry(file_id)
    data = Path(registry.resolve(file_id)[0]).read_bytes()
    info: dict[str, Any] = {"filename": entry["filename"], "ttl_seconds": entry["ttl_seconds"],
                            "lifecycle": entry["lifecycle"], "is_public": entry["is_public"],
                            "owner": str(entry["session_id"]).split(":", 1)[0]}
    if data[:4] == b"glTF":
        info["glb"] = {"size": len(data), "sha256": digest(data)}
    else:
        info["package"] = describe_package(data, pairs)
    return info


def norm_result(item: dict, pairs: list[tuple[str, str]]) -> dict:
    result = item["result"]
    record: dict[str, Any] = {"image": item["image"], "keys": sorted(result),
                              "xy_bbox_mm": list(result["xy_bbox_mm"]), "status_msg": result["status_msg"],
                              "threemf": bool(result["threemf_path"])}
    record["glb"] = item["glb"]
    text = item["sidecar_text"]
    record["sidecar"] = None if text is None else json.loads(mask_text(text, pairs))
    return record


def form_items(form: dict[str, Any]) -> dict[str, Any]:
    """httpx sends a dict (lists repeat the field) together with files."""
    return {key: [str(v) for v in value] if isinstance(value, list) else str(value) for key, value in form.items()}


# ---------------------------------------------------------------- cases

UPLOAD_NAMES = {"a": "alpha.png", "b": "beta.png", "c": "gamma.png", "v1": "vec_one.svg", "v2": "vec_two.svg",
                "bad": "notes.txt"}
CASES: list[dict[str, Any]] = [
    {"name": "validation_no_images", "images": [], "form": {}},
    {"name": "validation_spacer", "form": {"spacer_thick": "0.1"}},
    {"name": "backing_output", "form": {"backing_output": "separate_project"}},
    {"name": "custom_template", "form": {"custom_3mf_template_id": "tpl"}},
    {"name": "material_source_invalid", "form": {"material_source": "paint"}},
    {"name": "archive_without_materials", "form": {"material_source": "material_archive"}},
    {"name": "source_selection_invalid", "form": {"source_kind": "native_bundle"}},
    {"name": "lut_not_found", "form": {"lut_name": "nope"}},
    {"name": "project_resources_mismatch", "files": {"project_materials": b"x"}},
    {"name": "native_profiles_invalid", "form": {"native_filament_profiles": "[1]"}},
    {"name": "coating_invalid", "form": {"coating_material": "{\"source\": \"x\"}"}},
    {"name": "svg_hole_png", "form": {"svg_hole_compensation_enabled": "true"}},
    {"name": "modeling_mode_invalid", "form": {"modeling_mode": "voxel"}},
    {"name": "color_card", "form": {"modeling_mode": "color-card"}},
    {"name": "svg_pixels_step", "form": {"svg_pixels_per_mm": "10.25"}},
    {"name": "relief_heightmap", "form": {"enable_relief": "true", "height_mode": "heightmap",
                                          "color_height_map": "{\"#ffffff\": 1.5}"}},
    {"name": "relief_without_map", "form": {"enable_relief": "true"}},
    {"name": "relief_map_invalid", "form": {"enable_relief": "true", "color_height_map": "[1]"}},
    {"name": "unsupported_upload", "images": ["a", "bad"], "modes": {"a": "none"}},
    {"name": "worker_broken_pool", "images": ["a", "b"], "modes": {"a": "none", "b": BrokenProcessPool("gone")}},
    {"name": "all_failed", "images": ["a", "b", "c"],
     "modes": {"a": "none", "b": ValueError("bad item"), "c": "none"}},
    {"name": "real_three", "images": ["a", "b", "c"],
     "form": {"spacer_thick": "0.8", "quantize_colors": "8", "enable_wipe_tower_auto_placement": "false"}},
    {"name": "partial_failure", "images": ["a", "b", "c"], "modes": {"b": ValueError("bad item")}},
    {"name": "merge_unavailable", "images": ["a", "c"], "modes": {"c": "bad_sidecar"}},
    {"name": "vector_svg", "images": ["v1", "v2"], "form": {"modeling_mode": "vector", "structure_mode": "Single-sided"}},
    {"name": "worker_out_of_memory", "images": ["a", "b"], "modes": {"a": "none", "b": MemoryError("big")}},
    {"name": "worker_storage_error", "images": ["a", "b"], "modes": {"a": "none", "b": OSError(5, "io")}},
    {"name": "cloisonne", "images": ["a"], "modes": {"a": "none"},
     "form": {"enable_cloisonne": "true", "cloisonne_wire_width_mm": "0.5", "cloisonne_fill_mode": "empty"}},
    {"name": "cloisonne_invalid", "form": {"enable_cloisonne": "true", "cloisonne_wire_width_mm": "3",
                                           "cloisonne_fill_mode": "paint"}},
    {"name": "cloisonne_custom", "form": {"enable_cloisonne": "true", "cloisonne_wire_source": "custom"}},
    {"name": "cloisonne_svg_with_png", "images": ["v1", "a"],
     "form": {"enable_cloisonne": "true", "cloisonne_wire_source": "svg"}},
    {"name": "inner_outline_width_invalid", "form": {"inner_outline_width": "11"}},
    {"name": "outline_options", "images": ["a"], "modes": {"a": "none"},
     "form": {"enable_inner_outline": "true", "inner_outline_width": "1.5", "separate_backing": "true",
              "outline_through_backing": "true", "face_orientation": "up", "material_layer_height_mm": "0.12"}},
    {"name": "through_without_outline", "images": ["a"], "modes": {"a": "none"},
     "form": {"separate_backing": "true", "outline_through_backing": "true", "layer_height_mm": "0.1",
              "material_layer_height_mm": "0.12"}},
    {"name": "real_outline", "images": ["a", "c"],
     "form": {"enable_outline": "true", "outline_width": "1", "enable_inner_outline": "true", "inner_outline_width": "0.5",
              "separate_backing": "true", "enable_wipe_tower_auto_placement": "false"}},
]



def main() -> None:
    cases: dict[str, Any] = {"inputs": INPUTS, "base_form": BASE_FORM, "upload_names": UPLOAD_NAMES, "masks": MASKS,
                             "cases": []}
    for case in CASES:
        worker_calls.clear()
        worker_results.clear()
        lut_calls.clear()
        upload_names.clear()
        MODES.clear()
        MODES.update(case.get("modes", {}))
        order: list[str] = case.get("images", ["a"])
        form = {**BASE_FORM, **case.get("form", {})}
        files = [("images", (UPLOAD_NAMES[name], IMAGES[name], "application/octet-stream")) for name in order]
        for key, data in case.get("files", {}).items():
            files.append((key, (f"{key}.bin", data, "application/octet-stream")))
        deterministic()
        response = client.post("/api/convert/batch", data=form_items(form), files=files or None)
        body = response.json()
        pairs = image_masks(order)
        record: dict[str, Any] = {
            "name": case["name"], "images": order, "form": case.get("form", {}),
            "files": {key: data.hex() for key, data in case.get("files", {}).items()},
            "modes": {k: v if isinstance(v, str) else {"raise": type(v).__name__, "message": str(v)}
                      for k, v in case.get("modes", {}).items()},
            "status": response.status_code,
            "response": norm_response(strip_validation(body), pairs),
            "lut_calls": lut_calls[:],
            "worker_calls": sorted(
                ({"image": c["image"], "image_sha256": c["image_sha256"], "args": norm_args(c["args"])}
                 for c in worker_calls), key=lambda c: order.index(c["image"])),
            "worker_results": sorted((norm_result(r, pairs) for r in worker_results),
                                     key=lambda r: order.index(r["image"])),
        }
        downloads: dict[str, Any] = {}
        if response.status_code == 200:
            if body.get("download_url"):
                downloads["batch"] = file_info(body["download_url"], pairs)
            for index, item in enumerate(body.get("preview_items", [])):
                downloads[f"preview{index}"] = file_info(item["url"], pairs)
            for index, item in enumerate(body.get("results", [])):
                if item.get("download_url"):
                    downloads[f"item{index}"] = file_info(item["download_url"], pairs)
        record["downloads"] = downloads
        cases["cases"].append(record)
        print(case["name"], response.status_code, body.get("status") if isinstance(body, dict) else None, flush=True)

    OUT.mkdir(parents=True, exist_ok=True)
    save_json(OUT / "cases.json", cases)
    write_manifest(OUT, source="generated by calling Lumina-Layers e31d78c8 with inputs made here",
                   license="AGPL-3.0-only")


# The vector branch starts helper processes with spawn, which import this script again.
if __name__ == "__main__":
    main()
