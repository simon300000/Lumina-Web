# SPDX-License-Identifier: AGPL-3.0-only
"""References for api/routers/calibration.py and its schemas (upstream e31d78c8).

    tools/oracle/run.sh python tools/oracle/gen_services_calibration_api.py

Writes tests/fixtures/services/calibration/api.json. Runs the complete application
with its own FileRegistry, through TestClient (no network). Fixed as in gen_services_calibration.py:
``uuid.uuid4`` (one sequence per request; it also gives the file ids and the export owner id),
``datetime.now()`` of core/naming.py and core/single_stage/kit.py, ``MODELS_DIR``, ``TEMP_DIR`` of the registry, and ``Stats.increment``
(recorded only).

Comparison rules (fixed before any Web result was seen; exact unless stated):
- status code and JSON body. 422 bodies keep only loc, msg and type of each error (the engine's handler).
  In a 200 body, ``/api/files/<id>`` URLs are compared by role: ``download_url`` must point at the download
  entry, ``preview_url`` at the preview entry, ``layer_urls`` at the layer entries in order; the ids
  themselves are not compared;
- for each registered file: filename, ttl_seconds, lifecycle, is_public, purpose, and the first part of the
  owner id (``calibration`` or ``single-stage-kit``; the rest is a request id and a random suffix);
- the download: a 3MF is described with threemf_common.describe, a ZIP by member names, order, method
  and (for 3MF members) describe, other members by size and SHA-256; previews: decoded mode, size and pixel
  SHA-256 (the PNG bytes may differ);
- Stats.increment calls: same keys, same order;
- the number of registered files after the request (the failed ones must leave none).
"""
from __future__ import annotations

import hashlib
import io
import json
import shutil
import uuid
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

from PIL import Image  # noqa: E402
from threemf_common import describe, fix_metadata_date, fixed_uuids  # noqa: E402

import api.file_registry as file_registry_module  # noqa: E402
import core.calibration as calibration  # noqa: E402
import core.naming as naming  # noqa: E402
from api import dependencies  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.app import create_app  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

OUT = FIXTURES / "services" / "calibration"
fix_metadata_date()
WORK = DATA / "services_calibration_api"
shutil.rmtree(WORK, ignore_errors=True)
(WORK / "models").mkdir(parents=True)
(WORK / "temp").mkdir(parents=True)


class FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):  # noqa: ANN001, ANN206
        return datetime(2026, 1, 2, 3, 4, 5)


naming.datetime = FixedDatetime
calibration.MODELS_DIR = str(WORK / "models")
file_registry_module.TEMP_DIR = str(WORK / "temp")
import core.single_stage.kit as kit  # noqa: E402

kit.datetime = FixedDatetime  # kit.py stamps its file names with its own datetime.now()
kit.MODELS_DIR = str(WORK / "models")
kit.TEMP_DIR = str(WORK / "temp")

stats_calls: list[str] = []
calibration.Stats.increment = staticmethod(lambda key: stats_calls.append(key))  # type: ignore[method-assign]

REGISTRY = FileRegistry()
app = create_app()  # With its answers to errors.
app.dependency_overrides[dependencies.get_file_registry] = lambda: REGISTRY
# With a request id, the application does not take one from the sequence of ``uuid.uuid4``.
client = TestClient(app, base_url="http://127.0.0.1:8000", raise_server_exceptions=False,
                    headers={"X-Request-ID": "test"})


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def reduce_422(body: Any) -> Any:
    if isinstance(body, dict) and isinstance(body.get("detail"), list):
        return {"detail": [{"loc": d["loc"], "msg": d["msg"], "type": d["type"]} for d in body["detail"]]}
    return body


def describe_png(data: bytes) -> list[Any]:
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        return [image.mode, image.width, image.height, sha(image.tobytes())]


def describe_file(name: str, data: bytes) -> Any:
    if data.startswith(b"\x89PNG"):
        return {"png": describe_png(data)}
    if name.lower().endswith(".3mf"):
        return {"package": describe(data)}
    if name.lower().endswith(".zip"):
        members = []
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for info in archive.infolist():
                content = archive.read(info)
                member: dict[str, Any] = {"name": info.filename, "method": info.compress_type}
                if info.filename.lower().endswith(".3mf"):
                    member["package"] = describe(content)
                elif content.startswith(b"\x89PNG"):
                    member["png"] = describe_png(content)
                else:
                    member["size"] = len(content)
                    member["sha256"] = sha(content)
                members.append(member)
        return {"zip": members}
    return {"size": len(data), "sha256": sha(data)}


def describe_entry(file_id: str) -> dict[str, Any]:
    entry = REGISTRY.get_entry(file_id)
    assert entry is not None
    data = Path(entry["path"]).read_bytes()
    return {
        "filename": entry["filename"],
        "ttl_seconds": entry["ttl_seconds"],
        "lifecycle": entry["lifecycle"],
        "is_public": entry["is_public"],
        "purpose": entry["purpose"],
        "owner": entry["session_id"].split(":")[0],
        **describe_file(entry["filename"], data),
    }


def file_id_of(url: str) -> str:
    assert url.startswith("/api/files/")
    return url[len("/api/files/"):]


URL_FIELDS = ("download_url", "preview_url", "kit_download_url", "manifest_url")

cases: list[dict[str, Any]] = []


def run(name: str, path: str, body: Any = None, *, raw: str | None = None, files: bool = True) -> None:
    stats_calls.clear()
    REGISTRY.clear_all()
    for item in (WORK / "models").iterdir():
        item.unlink() if item.is_file() else shutil.rmtree(item)
    with fixed_uuids():
        if raw is not None:
            response = client.post(path, content=raw, headers={"content-type": "application/json"})
        else:
            response = client.post(path, json=body)
    try:
        payload = response.json()
    except ValueError:
        payload = {"_text": response.text}
    case: dict[str, Any] = {"name": name, "path": path, "status": response.status_code}
    if raw is not None:
        case["raw"] = raw
    else:
        case["body"] = body
    if response.status_code == 200 and files:
        entries: dict[str, Any] = {}
        for field in URL_FIELDS:
            if payload.get(field):
                entries[field] = describe_entry(file_id_of(payload[field]))
                payload[field] = f"<{field}>"
        if payload.get("layer_urls"):
            entries["layer_urls"] = [describe_entry(file_id_of(url)) for url in payload["layer_urls"]]
            payload["layer_urls"] = [f"<layer {index}>" for index in range(len(payload["layer_urls"]))]
        case["files"] = entries
    case["response"] = reduce_422(payload)
    case["stats"] = list(stats_calls)
    case["registered"] = len(REGISTRY._registry)
    cases.append(case)
    print(name, response.status_code, json.dumps(case["response"], ensure_ascii=False)[:160], flush=True)


GENERATE = "/api/calibration/generate"
KIT = "/api/calibration/generate-single-stage-kit"
SMALL = {"block_size": 3, "gap": 0.4}

# ---- request validation
for name, body in [
    ("block_size_low", {"block_size": 2.9}),
    ("block_size_high", {"block_size": 10.5}),
    ("block_size_text", {"block_size": "x"}),
    ("block_size_null", {"block_size": None}),
    ("gap_low", {"gap": 0.39}),
    ("gap_high", {"gap": 2.01}),
    ("backing_low", {"backing_thickness": 0.3}),
    ("backing_high", {"backing_thickness": 3.6}),
    ("backing_nan_text", {"backing_thickness": "nan"}),
    ("color_mode_unknown", {"color_mode": "4-Color"}),
    ("color_mode_number", {"color_mode": 3}),
    ("full_export_text", {"eight_color_full_export": "maybe"}),
    ("many_errors", {"block_size": 1, "gap": 9, "backing_thickness": 0, "color_mode": "x"}),
    ("body_array", []),
    ("nozzle_number_list", {"nozzle_size": [0.4]}),
]:
    run(name, GENERATE, body)
run("body_not_json", GENERATE, raw="{")

# ---- export device validation
for name, body in [
    ("device_profile_unknown", {**SMALL, "color_mode": "BW (Black & White)", "device_profile_id": "nope"}),
    ("slicer_unknown", {**SMALL, "color_mode": "BW (Black & White)", "slicer": "NoSuchSlicer"}),
    ("template_id", {**SMALL, "color_mode": "BW (Black & White)", "custom_3mf_template_id": "abc"}),
    ("build_plate_unknown", {**SMALL, "color_mode": "BW (Black & White)",
                             "device_profile_id": "BambuStudio:bbl:bambu-lab-a1:0.2", "build_plate_id": "nope"}),
]:
    run(name, GENERATE, body)

# ---- generation
run("default_request", GENERATE, {})
run("bw", GENERATE, {**SMALL, "color_mode": "BW (Black & White)"})
run("bw_device", GENERATE, {**SMALL, "color_mode": "BW (Black & White)", "printer_id": " Bambu-Lab-A1 ",
                            "slicer": "bambustudio", "nozzle_size": "0.20",
                            "device_profile_id": "BambuStudio:bbl:bambu-lab-a1:0.2"})
run("bw_nozzle", GENERATE, {**SMALL, "color_mode": "BW (Black & White)", "nozzle_size": "0.6", "printer_id": ""})
run("rybw", GENERATE, {**SMALL, "color_mode": "4-Color (RYBW)", "backing_thickness": 0.4})
run("cmyw", GENERATE, {**SMALL, "color_mode": "4-Color (CMYW)", "backing_thickness": 3.5})
run("six_cmyw", GENERATE, {**SMALL, "color_mode": "6-Color (CMYWGK 1296)"})
run("six_rybw", GENERATE, {**SMALL, "color_mode": "6-Color (RYBWGK 1296)", "gap": 2.0})
run("eight", GENERATE, {**SMALL, "color_mode": "8-Color Max"})
run("eight_full", GENERATE, {**SMALL, "color_mode": "8-Color Max", "eight_color_full_export": True})
run("five_extended", GENERATE, {**SMALL, "color_mode": "5-Color Extended (1444)"})

# ---- single-stage kit: validation, and the route's response and registered files for one kit
# (core/single_stage/kit.py itself is compared by the kit module)
for name, body in [
    ("kit_missing_palette", {}),
    ("kit_empty_palette", {"palette": []}),
    ("kit_layer_low", {"palette": [{"color": "White"}], "layer_height_mm": 0.03}),
    ("kit_layer_high", {"palette": [{"color": "White"}], "layer_height_mm": 0.31}),
    ("kit_bad_entry", {"palette": [{"material": "PLA"}]}),
    ("kit_device_unknown", {"palette": [{"color": "White"}], "device_profile_id": "nope"}),
]:
    run(name, KIT, body)
run("kit_two_colors", KIT, {"palette": [
    {"color": "White", "hex_color": "#FFFFFF"},
    {"color": "Red", "material": "PETG", "hex_color": "#DC143C", "color_name": "Crimson"},
]})

save_json(OUT / "api.json", {"cases": cases})
print(json.dumps({"cases": len(cases)}))
